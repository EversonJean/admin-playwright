import { Browser, BrowserContext, Page } from '@playwright/test';

import { superAdminTest as test, expect } from '../../fixtures/super-admin.fixture';
import { createApiContext, signupNewTenant } from '../../helpers/api-client';
import { seedSuperAdminDirect, seedUserWithRoleDirect } from '../../helpers/db-helper';
import {
  createEnrolledOperator,
  emailsTo,
  EnrolledOperator,
  linkFrom,
  fragmentToken,
  loginAttempt,
  nextOperatorTotp,
  PLATFORM_NEW_ACCESS_SUBJECT,
  waitEmails,
} from '../../helpers/platform-operators';
import { apiErrorCodes, unwrapList } from '../../helpers/response';
import {
  PLATFORM_AUTH_BASE,
  PLATFORM_REFRESH_COOKIE,
  refreshPlatformSession,
  SUPER_ADMIN_EMAIL,
  SUPER_ADMIN_PASSWORD,
} from '../../helpers/super-admin-session';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 17.16 — Acesso ao painel Super Admin com sessão própria
 * Diagrama: docs/fluxos/negocio-17.16-acesso-do-painel.mmd
 *
 * PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §4 (ISO-B, Etapa 339) e §7 regra 2
 * (ISO-E, Etapa 342). Registro e2e: E3 (regras 1 e 2; CE-01, CE-02, CE-07) e
 * E18 (regras 4, 5 e 7; CF-01 a CF-03, CE-03, CE-09).
 *
 * Quem entra no painel pela tela é um operador criado pelo próprio teste
 * (`helpers/platform-operators.ts`): uma sessão por operador, e entrar com o
 * `superadmin@dev.local` derrubaria a sessão que os outros specs dividem.
 */

const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';
const SUPER_ADMIN_URL = process.env.SUPER_ADMIN_URL ?? 'http://localhost:4201';

const INVALID_CREDENTIALS = 'Email ou senha inválidos.';
const ENROLLMENT_REQUIRED =
  'Esta conta ainda não concluiu a inscrição. Use o link enviado por e-mail ou peça um novo a outro operador.';

async function newContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ ignoreHTTPSErrors: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
}

async function fillLogin(page: Page, email: string, password: string): Promise<void> {
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
}

/** Entrada no painel pela tela: senha, desafio do app e o painel aberto. */
async function loginPanelViaUi(page: Page, account: EnrolledOperator): Promise<void> {
  await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
  await fillLogin(page, account.email, account.password);
  await page.waitForURL(/\/auth\/mfa\/challenge/);
  await page.getByTestId('mfa-code').fill(await nextOperatorTotp(account));
  await page.getByTestId('mfa-submit').click();
  await page.waitForURL(/\/super-admin(\/|$)/, { timeout: 30_000 });
}

function postAnon(path: string, data: unknown): Promise<number> {
  return (async () => {
    const api = await createApiContext();
    try {
      return (await api.post(path, { data })).status();
    } finally {
      await api.dispose();
    }
  })();
}

test.describe('Fluxo 17.16 — Acesso ao painel Super Admin com sessão própria', () => {
  test('E3 @flow conta da plataforma no login das empresas: "Email ou senha inválidos." e nenhuma sessão (CE-01)', async ({
    browser,
  }) => {
    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(`${FRONT_URL}/auth/login`);
      await fillLogin(page, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD);

      await expect(snack(page, INVALID_CREDENTIALS)).toBeVisible();
      await expect(page).toHaveURL(/\/auth\/login/);
      expect(page.url().startsWith(FRONT_URL), 'não manda para o painel').toBe(true);
      await expect(page.getByTestId('mfa-code')).toHaveCount(0);
    } finally {
      await context.close();
    }

    const api = await loginAttempt('/api/auth', SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD);
    expect(api.status).toBe(401);
    expect(api.codes).toContain('Auth.InvalidCredentials');
    expect(api.setsSessionCookie, 'nenhum cookie de sessão').toBe(false);
  });

  test('E3 @flow conta de empresa no login do painel: "Email ou senha inválidos.", e o dono segue entrando nas empresas (CE-02)', async ({
    browser,
  }) => {
    const owner = await signupNewTenant();
    const internal = seedUserWithRoleDirect({ tenantId: owner.tenantId, role: 'Manager', emailPrefix: 'painel-recusa' });

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
      await fillLogin(page, owner.email, owner.password);

      await expect(snack(page, INVALID_CREDENTIALS)).toBeVisible();
      await expect(page).toHaveURL(/\/auth\/login/);
      await expect(page.getByTestId('mfa-code')).toHaveCount(0);
    } finally {
      await context.close();
    }

    for (const account of [owner, internal]) {
      const refused = await loginAttempt(PLATFORM_AUTH_BASE, account.email, account.password);
      expect(refused.status, `painel recusa ${account.email}`).toBe(401);
      expect(refused.codes).toContain('Auth.InvalidCredentials');
      expect(refused.setsSessionCookie).toBe(false);
    }

    // A recusa no painel não conta como senha errada: o dono entra no app logo depois.
    const tenantLogin = await loginAttempt('/api/auth', owner.email, owner.password);
    expect(tenantLogin.status, 'login do dono no app das empresas').toBe(200);
  });

  test('E3 @flow "Esqueceu a senha?" e link de acesso das empresas com o e-mail da plataforma: resposta neutra e nenhum e-mail (CE-07)', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const since = Date.now() - 1_000;

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(`${FRONT_URL}/auth/forgot-password`);
      await page.getByTestId('forgot-email').fill(SUPER_ADMIN_EMAIL);
      await page.getByTestId('forgot-submit').click();
      await expect(page.getByText('E-mail enviado!')).toBeVisible();
    } finally {
      await context.close();
    }
    expect(await postAnon('/api/auth/magic-link', { email: SUPER_ADMIN_EMAIL }), 'link de acesso: resposta neutra').toBeLessThan(300);

    // Barreira sem espera fixa: o pedido do painel sai pelo mesmo envio fora da
    // resposta. Quando ele chega, o que os dois pedidos acima mandariam já teria chegado.
    expect(await postAnon(`${PLATFORM_AUTH_BASE}/forgot-password`, { email: SUPER_ADMIN_EMAIL })).toBe(200);
    await expect
      .poll(async () => (await emailsTo(SUPER_ADMIN_EMAIL, since)).some((e) => e.bodyHtml.includes('/auth/reset-password#token=')), {
        timeout: 30_000,
        message: 'e-mail de senha do painel (barreira)',
      })
      .toBe(true);

    const mails = await emailsTo(SUPER_ADMIN_EMAIL, since);
    expect(
      mails.filter((e) => /reset-password\?token=|magic-link\/consume/.test(e.bodyHtml)).map((e) => e.subject),
      'nenhum link das empresas para a conta da plataforma',
    ).toEqual([]);
  });

  test('E3 @flow o link de senha do painel não serve no app das empresas (CE-07)', async ({ browser, superAdminApi }) => {
    test.setTimeout(180_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const since = Date.now() - 1_000;

    expect(await postAnon(`${PLATFORM_AUTH_BASE}/forgot-password`, { email: operator.email })).toBe(200);
    const [mail] = await waitEmails(operator.email, 'Redefini', since);
    const link = linkFrom(mail!, '/auth/reset-password');
    expect(link.startsWith(`${SUPER_ADMIN_URL}/auth/reset-password#token=`), `link no endereço do painel: ${link}`).toBe(true);
    const token = fragmentToken(link);

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      // O link como veio, aberto no endereço do app das empresas.
      await page.goto(`${FRONT_URL}/auth/reset-password#token=${encodeURIComponent(token)}`);
      // O `reset-invalid` é o ícone do estado; o título ao lado diz "Link inválido".
      await expect(page.getByTestId('reset-invalid')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Link inválido' })).toBeVisible();

      // Nem com o token no formato das empresas a senha troca.
      await page.goto(`${FRONT_URL}/auth/reset-password?token=${encodeURIComponent(token)}`);
      await page.getByTestId('reset-new-password').fill('Outra-Senha-9x!');
      await page.getByTestId('reset-confirm-password').fill('Outra-Senha-9x!');
      const refused = page.waitForResponse((r) => r.url().includes('/api/auth/reset-password') && r.request().method() === 'POST');
      await page.getByTestId('reset-submit').click();
      const res = await refused;
      expect(res.status(), 'reset das empresas com token do painel').toBeGreaterThanOrEqual(400);
      expect(await apiErrorCodes(res)).toContain('Auth.InvalidResetToken');
      await expect(page.getByTestId('reset-token-error')).toBeVisible();
    } finally {
      await context.close();
    }

    // A senha do operador não mudou.
    const login = await loginAttempt(PLATFORM_AUTH_BASE, operator.email, operator.password);
    expect(login.status, 'senha antiga segue valendo').toBe(200);
    expect(login.data?.mfaRequired).toBe(true);
  });

  test('E18 @flow entrar no painel com senha e código do app: aviso de novo acesso, sessão que se renova e "Sair" que não reabre (CF-01 a CF-03)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(180_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const since = Date.now() - 1_000;

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
      await expect(page.getByTestId('login-email')).toBeVisible();
      await expect(page.getByTestId('login-remember'), 'o painel não tem "Lembrar-me"').toHaveCount(0);

      await fillLogin(page, operator.email, operator.password);
      await page.waitForURL(/\/auth\/mfa\/challenge/);
      await expect(page.getByTestId('mfa-code')).toBeVisible();
      await expect(page.getByTestId('mfa-mode-email-otp'), 'sem código por e-mail no painel').toHaveCount(0);
      await expect(page.getByTestId('mfa-send-email')).toHaveCount(0);
      await page.getByTestId('mfa-code').fill(await nextOperatorTotp(operator));
      await page.getByTestId('mfa-submit').click();
      await page.waitForURL(/\/super-admin(\/|$)/, { timeout: 30_000 });
      await expect(page.getByTestId('super-admin-sidebar')).toBeVisible();

      // CF-01: o aviso de novo acesso, com IP e horário.
      const [notice] = await waitEmails(operator.email, PLATFORM_NEW_ACCESS_SUBJECT, since);
      expect(notice!.bodyHtml).toContain('Endereço IP:');
      expect(notice!.bodyHtml).toMatch(/Data\/hora:<\/strong>\s*\S/);
      expect(notice!.bodyHtml).toContain('encerrou qualquer outra sessão');

      // O cookie do painel fica no caminho do painel e não chega à renovação das empresas.
      const cookies = await context.cookies();
      const platform = cookies.find((c) => c.name === PLATFORM_REFRESH_COOKIE);
      expect(platform, 'cookie de sessão do painel').toBeTruthy();
      expect(platform!.path).toBe('/api/super-admin/auth');
      expect(cookies.some((c) => c.name === 'recreativo_refresh'), 'nenhum cookie das empresas').toBe(false);
      const sentToTenantRefresh = await context.cookies(`${FRONT_URL}/api/auth/refresh`);
      expect(sentToTenantRefresh.map((c) => c.name)).not.toContain(PLATFORM_REFRESH_COOKIE);

      // CF-02: recarregar renova a sessão pelo cookie e mantém o painel aberto.
      const renewed = page.waitForResponse(
        (r) => r.url().includes(`${PLATFORM_AUTH_BASE}/refresh`) && r.request().method() === 'POST',
      );
      await page.reload();
      expect((await renewed).status(), 'refresh do painel ao recarregar').toBe(200);
      await expect(page.getByTestId('super-admin-sidebar')).toBeVisible();
      await expect(page).toHaveURL(/\/super-admin(\/|$)/);
      const cookieBeforeLogout = (await context.cookies()).find((c) => c.name === PLATFORM_REFRESH_COOKIE)!.value;

      // CF-03: "Sair" volta à entrada; recarregar e abrir o painel não reabrem.
      await page.getByTestId('super-admin-logout').click();
      await page.waitForURL(/\/auth\/login/);
      await page.reload();
      await expect(page.getByTestId('login-email')).toBeVisible();
      await expect(page).toHaveURL(/\/auth\/login/);
      await page.goto(`${SUPER_ADMIN_URL}/super-admin/tenants`);
      await page.waitForURL(/\/auth\/login/);
      await page.goBack();
      await expect(page).not.toHaveURL(/\/super-admin\/tenants/);

      const api = await createApiContext();
      try {
        expect(await refreshPlatformSession(api, cookieBeforeLogout), 'a sessão encerrada não renova').toBeNull();
      } finally {
        await api.dispose();
      }
    } finally {
      await context.close();
    }
  });

  test('E18 @flow entrar de novo em outro navegador derruba a primeira sessão em até 1 minuto (CE-03)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(240_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const since = Date.now() - 1_000;

    const first = await newContext(browser);
    const second = await newContext(browser);
    try {
      const pageA = await first.newPage();
      await loginPanelViaUi(pageA, operator);
      const pageB = await second.newPage();
      await loginPanelViaUi(pageB, operator);

      // O navegador A volta à entrada em até 1 minuto, navegando pelo menu.
      const items = ['super-admin-nav-Empresas', 'super-admin-nav-Planos'];
      let click = 0;
      await expect
        .poll(
          async () => {
            if (!/\/auth\/login/.test(pageA.url())) {
              await pageA.getByTestId(items[click++ % items.length]!).click({ timeout: 5_000 }).catch(() => undefined);
            }
            return /\/auth\/login/.test(pageA.url());
          },
          { timeout: 90_000, intervals: [5_000], message: 'a primeira sessão volta à entrada' },
        )
        .toBe(true);

      // O navegador B segue no painel.
      await pageB.goto(`${SUPER_ADMIN_URL}/super-admin/tenants`);
      await expect(pageB.getByTestId('super-admin-sidebar')).toBeVisible();
      await expect(pageB).toHaveURL(/\/super-admin\/tenants/);

      // Um aviso de novo acesso por entrada.
      await waitEmails(operator.email, PLATFORM_NEW_ACCESS_SUBJECT, since, 2);

      // Fica o registro da sessão encerrada.
      const events = await superAdminApi.get(
        `/api/super-admin/security-events?type=SessionRevoked&userId=${operator.id}&pageSize=50`,
      );
      expect(events.ok(), `GET security-events ${events.status()}`).toBe(true);
      const revoked = await unwrapList<{ type: string }>(events);
      expect(revoked.length, 'evento "Sessão revogada" do operador').toBeGreaterThan(0);
    } finally {
      await first.close();
      await second.close();
    }
  });

  test('E18 @flow conta da plataforma sem a inscrição concluída é recusada com a mensagem da inscrição (CE-09)', async ({
    browser,
  }) => {
    const pending = seedSuperAdminDirect('painel-sem-mfa');

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
      await fillLogin(page, pending.email, pending.password);

      await expect(snack(page, ENROLLMENT_REQUIRED)).toBeVisible();
      await expect(page).toHaveURL(/\/auth\/login/);
      await expect(page.getByTestId('mfa-code')).toHaveCount(0);
      await expect(page.getByTestId('super-admin-sidebar')).toHaveCount(0);
    } finally {
      await context.close();
    }

    const api = await loginAttempt(PLATFORM_AUTH_BASE, pending.email, pending.password);
    expect(api.status).toBe(403);
    expect(api.codes).toContain('Auth.PlatformEnrollmentRequired');
    expect(api.setsSessionCookie).toBe(false);
  });
});
