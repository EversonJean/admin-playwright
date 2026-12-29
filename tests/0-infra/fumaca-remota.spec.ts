import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { generateSync } from 'otplib';
import { test, expect } from '@playwright/test';
import { authTest } from '../../fixtures/auth.fixture';
import { createApiContext, createBearerApiContext, loginViaApi, signupAndConfirm } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { enableFeatureFlagDirect, seedUserWithRoleDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { assertOk } from '../../helpers/response';
import { fakeTenant } from '../../helpers/test-data';
import { openArea } from '../../tests-remote/smoke-steps';
import { guardSummary, installWriteGuard } from '../../tests-remote/write-guard';

/**
 * Infra — a fumaça remota (`playwright.remote.config.ts`, PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §7)
 * contra a stack local deste clone.
 *
 * Cada caso prepara a conta pelos helpers e roda a config remota em processo
 * filho, com `SMOKE_URL` no `FRONT_URL` do clone; confere a saída, o código de
 * retorno e que a senha não ficou em `test-results/fumaca-remota/` nem em
 * `playwright-report/fumaca-remota/`. A trava e o 429 se provam no próprio
 * processo, com a trava instalada numa página daqui.
 *
 * A stack local usa os limites do `appsettings.E2E.json`: o 429 real e o
 * bloqueio da conta só existem na HML.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';
const REMOTE_OUTPUT_DIRS = ['test-results/fumaca-remota', 'playwright-report/fumaca-remota'];
/** Add-ons de `ENTITLEMENT_GATES` das rotas da lista (`tests-remote/manager-areas.ts`). */
const AREA_ADD_ONS = ['feature_ai', 'feature_leads', 'feature_whatsapp', 'feature_equipment_rental'];

interface SmokeAccount {
  email: string;
  password: string;
}

/**
 * Empresa com o nome dado, add-ons ligados por SQL antes do primeiro uso (o
 * plano trocado pelo painel invalida o efetivo guardado) e um usuário do perfil pedido.
 */
async function setupAccount(input: {
  companyName: string;
  role: 'Manager' | 'Financial';
  addOns?: string[];
  plan?: string;
}): Promise<SmokeAccount> {
  const fake = fakeTenant();
  const api = await createApiContext();
  try {
    const owner = await signupAndConfirm(api, {
      companyName: input.companyName,
      adminName: fake.adminName,
      adminEmail: fake.adminEmail,
      adminPassword: fake.adminPassword,
    });
    for (const key of input.addOns ?? AREA_ADD_ONS) enableFeatureFlagDirect(owner.tenantId, key);
    await apiChangeTenantPlanBySuperAdmin(owner.tenantId, input.plan ?? 'plan_professional');
    const ownerApi = await createBearerApiContext(owner.accessToken);
    try {
      await apiCompleteOnboarding(ownerApi);
    } finally {
      await ownerApi.dispose();
    }
    return seedUserWithRoleDirect({ tenantId: owner.tenantId, role: input.role, emailPrefix: 'fumaca' });
  } finally {
    await api.dispose();
  }
}

function fumacaName(): string {
  return `Fumaça E2E ${Date.now().toString(36)}`;
}

/** Ambiente da sessão sem a conta de fumaça nem as variáveis do worker do Playwright de fora. */
function childEnv(smoke: Partial<Record<'SMOKE_URL' | 'SMOKE_EMAIL' | 'SMOKE_PASSWORD', string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  for (const key of Object.keys(env)) {
    if (/^(SMOKE_|TEST_WORKER_INDEX|TEST_PARALLEL_INDEX|PW_TEST_)/.test(key)) delete env[key];
  }
  return { ...env, ...smoke };
}

/** Arquivos das pastas da fumaça remota que contêm o texto. */
function filesContaining(text: string): string[] {
  const needle = Buffer.from(text);
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (fs.readFileSync(full).includes(needle)) found.push(full);
    }
  };
  for (const dir of REMOTE_OUTPUT_DIRS) walk(path.join(ROOT, dir));
  return found;
}

/** Roda `playwright.remote.config.ts` em processo filho e confere que a senha não vazou. */
function runRemoteSmoke(smoke: Partial<Record<'SMOKE_URL' | 'SMOKE_EMAIL' | 'SMOKE_PASSWORD', string>>): {
  status: number | null;
  output: string;
} {
  const result = spawnSync(
    process.execPath,
    [require.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.remote.config.ts'],
    { cwd: ROOT, env: childEnv(smoke), encoding: 'utf8', timeout: 14 * 60_000 },
  );
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (smoke.SMOKE_PASSWORD) {
    expect(output.includes(smoke.SMOKE_PASSWORD), 'a senha apareceu na saída da fumaça').toBe(false);
    expect(filesContaining(smoke.SMOKE_PASSWORD), 'a senha ficou em arquivo da fumaça').toEqual([]);
  }
  return { status: result.status, output };
}

function smokeFor(account: SmokeAccount, url = FRONT_URL) {
  return { SMOKE_URL: url, SMOKE_EMAIL: account.email, SMOKE_PASSWORD: account.password };
}

test.describe('Infra — fumaça remota só de leitura', () => {
  // Um processo filho por vez: todos gravam nas mesmas pastas de saída.
  test.describe.configure({ mode: 'default' });

  test('verde: uma entrada, as áreas do Gestor e a saída no fim', async () => {
    test.setTimeout(15 * 60_000);
    const account = await setupAccount({ companyName: fumacaName(), role: 'Manager' });

    const run = runRemoteSmoke(smokeFor(account));

    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain(`Fumaça remota em ${FRONT_URL} com a conta ${account.email}`);
    expect(run.output).toMatch(/Trava: entradas=1, renovações=\d+, saídas=1, barradas=0/);
  });

  test('SMOKE_URL com barra no fim roda igual', async () => {
    test.setTimeout(15 * 60_000);
    const account = await setupAccount({ companyName: fumacaName(), role: 'Manager' });

    const run = runRemoteSmoke(smokeFor(account, `${FRONT_URL}/`));

    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain(`Fumaça remota em ${FRONT_URL} com a conta`);
    expect(run.output).toMatch(/Trava: entradas=1, renovações=\d+, saídas=1, barradas=0/);
  });

  test('cada variável faltando para com o nome dela', async () => {
    test.setTimeout(5 * 60_000);
    const full = { SMOKE_URL: FRONT_URL, SMOKE_EMAIL: 'fumaca@e2e.test', SMOKE_PASSWORD: 'Nao-usada-1' };
    for (const name of ['SMOKE_URL', 'SMOKE_EMAIL', 'SMOKE_PASSWORD'] as const) {
      const { [name]: _removed, ...rest } = full;
      const run = runRemoteSmoke(rest);
      expect(run.status, run.output).not.toBe(0);
      expect(run.output).toContain(`Faltam as variáveis ${name}.`);
      expect(run.output).not.toContain('Trava:');
    }
  });

  test('a trava aborta escrita e deixa leitura e renovação passarem', async ({ page }) => {
    const guard = await installWriteGuard(page.context());
    await page.goto('/auth/login');
    guard.area = '/auth/login';
    const send = (url: string, method: string) =>
      page.evaluate(
        ([u, m]) => fetch(u, { method: m }).then((r) => r.status, () => -1),
        [url, method] as const,
      );

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(await send('/api/_fumaca/trava', method), `${method} saiu`).toBe(-1);
      expect(guard.failures).toContain(
        `A tela /auth/login tentou gravar: ${method} /api/_fumaca/trava. A fumaça só lê.`,
      );
    }
    // Lista por caminho exato, não por prefixo de `/api/auth/`.
    expect(await send('/api/auth/signup', 'POST'), 'signup saiu').toBe(-1);
    expect(guard.failures).toContain('A tela /auth/login tentou gravar: POST /api/auth/signup. A fumaça só lê.');

    const blocked = guard.blocked;
    expect(await send('/api/auth/me', 'GET')).toBeGreaterThan(0);
    expect(await send('/api/auth/refresh', 'POST')).toBeGreaterThan(0);
    expect(guard.blocked).toBe(blocked);
    expect(guardSummary(guard)).toMatch(/renovações=[1-9]/);
  });

  test('conta com segundo fator para com a mensagem', async () => {
    test.setTimeout(5 * 60_000);
    const account = await setupAccount({ companyName: fumacaName(), role: 'Manager' });
    const api = await createApiContext();
    const { accessToken } = await loginViaApi(api, account.email, account.password);
    await api.dispose();
    const userApi = await createBearerApiContext(accessToken);
    try {
      const enroll = await userApi.post('/api/auth/mfa/enroll');
      await assertOk(enroll, 'POST /api/auth/mfa/enroll');
      const { secret } = ((await enroll.json()) as { data: { secret: string } }).data;
      const verify = await userApi.post('/api/auth/mfa/enroll/verify', {
        data: { code: generateSync({ secret, strategy: 'totp' }) },
      });
      await assertOk(verify, 'POST /api/auth/mfa/enroll/verify');
    } finally {
      await userApi.dispose();
    }

    const run = runRemoteSmoke(smokeFor(account));

    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toContain('A conta de fumaça pediu o código do segundo fator');
    expect(run.output).toMatch(/Trava: entradas=1, renovações=\d+, saídas=0/);
  });

  test('conta de perfil Financeiro para com a mensagem', async () => {
    test.setTimeout(5 * 60_000);
    const account = await setupAccount({ companyName: fumacaName(), role: 'Financial' });

    const run = runRemoteSmoke(smokeFor(account));

    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toContain('A conta de fumaça tem de ter o perfil Gestor (veio Financial).');
    expect(run.output).not.toContain('Áreas que falharam');
    expect(run.output).toMatch(/Trava: entradas=1, renovações=\d+, saídas=1/);
  });

  test('empresa cujo nome não começa por Fumaça para com a mensagem', async () => {
    test.setTimeout(5 * 60_000);
    const companyName = `Festa E2E ${Date.now().toString(36)}`;
    const account = await setupAccount({ companyName, role: 'Manager' });

    const run = runRemoteSmoke(smokeFor(account));

    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toContain(`A conta não é de uma empresa só de fumaça (empresa: ${companyName}).`);
    expect(run.output).not.toContain('Áreas que falharam');
  });

  test('senha errada para numa tentativa só', async () => {
    test.setTimeout(5 * 60_000);
    const account = await setupAccount({ companyName: fumacaName(), role: 'Manager' });

    const run = runRemoteSmoke(smokeFor({ email: account.email, password: `Errada-${Date.now()}` }));

    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toContain(`Login recusado em ${FRONT_URL}: a conta de fumaça não existe neste ambiente`);
    expect(run.output).toContain('Trava: entradas=1,');
  });

  test('empresa sem um add-on da lista reprova a área com a mensagem', async () => {
    test.setTimeout(15 * 60_000);
    const account = await setupAccount({
      companyName: fumacaName(),
      role: 'Manager',
      addOns: AREA_ADD_ONS.filter((key) => key !== 'feature_equipment_rental'),
      plan: 'plan_free',
    });

    const run = runRemoteSmoke(smokeFor(account));

    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toContain(
      'A área /app/rentals está bloqueada pelo plano: ligue feature_equipment_rental (Locação de equipamentos) na empresa de fumaça (runbook).',
    );
    expect(run.output).toMatch(/Trava: entradas=1, renovações=\d+, saídas=1/);
  });
});

authTest.describe('Infra — fumaça remota: limite de requisições', () => {
  authTest('429 simulado reprova o passo com a mensagem do limite', async ({ authPage, authApi }) => {
    await apiCompleteOnboarding(authApi);
    const guard = await installWriteGuard(authPage.context());
    await authPage.route('**/api/clients**', (route) => route.fulfill({ status: 429, body: '{}' }));

    const failure = await openArea(authPage, guard, {
      label: 'Clientes',
      route: '/app/clients/list',
      ready: 'clients-list-page',
    });

    expect(failure).toContain(
      'O ambiente recusou por limite de requisições (429 em /app/clients/list): espere 1 minuto e rode de novo.',
    );
  });
});
