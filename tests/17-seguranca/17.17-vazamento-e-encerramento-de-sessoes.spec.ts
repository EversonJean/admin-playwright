import type { Browser, Page, Response } from '@playwright/test';

import { superAdminTest as test, expect } from '../../fixtures/super-admin.fixture';
import { createBearerApiContext } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import {
  canaryTenantDirect,
  processedMessageExistsDirect,
  securityEventIdsDirect,
} from '../../helpers/db-helper';
import { STEP_UP_HEADER } from '../../helpers/external-calendar';
import { fakeEmail, FakeEmailEntry } from '../../helpers/fake-providers';
import {
  answerPanelStepUp,
  createEnrolledOperator,
  EnrolledOperator,
  loginAttempt,
  loginOperatorPanelViaUi,
  newPanelContext,
  superAdminStepUp,
  SUPER_ADMIN_URL,
} from '../../helpers/platform-operators';
import { signupCompany } from '../../helpers/platform-panel';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { openSessionPage, SessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo: 17.17 — Alerta de vazamento e encerramento de sessões em incidente
 * Diagrama: docs/fluxos/negocio-17.17-vazamento-e-encerramento-de-sessoes.mmd
 *
 * PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §11 ISO-I (Etapa 346):
 * - E14 (regra 4 e endpoint; cenário CF-01, CF-02, CE-01 a CE-03): o operador encerra
 *   as sessões de uma empresa com motivo, senha e código; o usuário dela cai no login
 *   em até 1 minuto e o de outra empresa segue; "Encerrar todas as sessões" derruba
 *   todas as empresas e deixa o painel conectado; motivo curto e confirmação
 *   cancelada não encerram nada.
 * - E40 (regras 1 e 3; cenário CF-03 e CE-04): o login com o e-mail do dono da
 *   empresa-isca grava "Vazamento detectado (empresa-isca)", o alerta chega por e-mail
 *   em `alertas-seguranca@e2e.test` em até 1 minuto, e o segundo do mesmo tipo e
 *   empresa na mesma janela de 15 minutos não gera outro e-mail.
 *
 * [ALERTA] O último teste ("Encerrar todas as sessões") derruba a sessão de TODA
 * empresa do banco, inclusive a de um spec que esteja rodando no outro worker. O
 * arquivo roda em ordem (`mode: 'default'`, que desliga o `fullyParallel` aqui) para
 * não derrubar os próprios testes; na suíte inteira, rode este arquivo sozinho
 * (`run-tests.js e2e tests/17-seguranca/17.17-*.spec.ts`).
 */
test.describe.configure({ mode: 'default' });

const REVOKE_ROUTE = '/api/super-admin/security/revoke-all-sessions';
const REVOKE_STEP_UP = 'revoke_all_sessions';
const REASON_INVALID = 'Informe o motivo (10 a 500 caracteres).';
const ALERT_INBOX = 'alertas-seguranca@e2e.test';
const ALERT_SUBJECT_CANARY = '[Alerta de segurança] CanaryLeak';
const ALERT_EVENT_CONSUMER = 'Send:SecurityAlert';
/** Janela fixa do anti-enxurrada (`Security:Alerts:MinIntervalMinutes` do E2E). */
const ALERT_WINDOW_MS = 15 * 60_000;
/** O `SecurityAlertWorker` lê a cada 1 min; 100 s cobre o ciclo e o envio ao fake. */
const ALERT_DEADLINE_MS = 100_000;
/** O access token cai em até 60 s (cache do validador); a folga é do polling. */
const SESSION_DROP_DEADLINE_MS = 90_000;

interface Company {
  tenantId: string;
  companyName: string;
  accessToken: string;
  session: SessionPage;
}

/** Empresa nova, com o guia de configuração concluído e o dono logado num navegador próprio. */
async function companyLoggedIn(browser: Browser): Promise<Company> {
  const company = await signupCompany();
  const api = await createBearerApiContext(company.accessToken);
  try {
    await apiCompleteOnboarding(api);
  } finally {
    await api.dispose();
  }
  const session = await openSessionPage(browser, company);
  await expectInsideTheApp(session.page);
  return { tenantId: company.tenantId, companyName: company.companyName, accessToken: company.accessToken, session };
}

/** Abre uma tela do app e espera a raiz dela: a sessão segue de pé. */
async function expectInsideTheApp(page: Page): Promise<void> {
  await page.goto('/app/activities/list');
  await expect(page.getByTestId('activities-list-page')).toBeVisible({ timeout: 30_000 });
}

/** Abre uma tela do app e cai na tela de entrada: a sessão foi encerrada. */
async function expectBackAtLogin(page: Page): Promise<void> {
  await page.goto('/app/activities/list');
  await page.waitForURL(/\/auth\/login/, { timeout: 30_000 });
  await expect(page.getByTestId('login-email')).toBeVisible();
}

/** Status do `GET /api/auth/me` com o Bearer dado. */
async function meStatus(accessToken: string): Promise<number> {
  const api = await createBearerApiContext(accessToken);
  try {
    return (await api.get('/api/auth/me')).status();
  } finally {
    await api.dispose();
  }
}

/** O access token do dono deixa de valer em até 1 minuto. */
async function expectSessionDropped(company: Company): Promise<void> {
  await expect
    .poll(() => meStatus(company.accessToken), {
      timeout: SESSION_DROP_DEADLINE_MS,
      intervals: [5_000],
      message: `sessão de "${company.companyName}" encerrada`,
    })
    .toBe(401);
}

async function openTenantDetail(page: Page, company: { tenantId: string; companyName: string }): Promise<void> {
  await page.goto(`${SUPER_ADMIN_URL}/super-admin/tenants/${company.tenantId}`);
  await expect(page.getByTestId('tenant-detail-name')).toHaveText(company.companyName, { timeout: 30_000 });
}

/** Clica em "Encerrar sessões…", confere o aviso da janela e manda o motivo. */
async function fillRevokeReason(page: Page, reason: string, expectedMessage: string): Promise<void> {
  await page.getByTestId('revoke-sessions-button').click();
  const dialog = page.locator('mat-dialog-container');
  await expect(dialog).toContainText(expectedMessage);
  await page.getByTestId('override-reason-input').fill(reason);
  await page.getByTestId('override-reason-confirm').click();
}

/**
 * Resposta do POST de encerramento, que o painel manda depois da confirmação de
 * segurança. O prazo cobre a espera do `answerPanelStepUp` pelo próximo período do
 * código TOTP (até 30 s, quando o login do operador já gastou o atual).
 */
function waitForRevoke(page: Page): Promise<Response> {
  return page.waitForResponse((r) => r.url().includes(REVOKE_ROUTE) && r.request().method() === 'POST', {
    timeout: 60_000,
  });
}

async function withOperatorPanel<T>(
  browser: Browser,
  operator: EnrolledOperator,
  fn: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await newPanelContext(browser);
  try {
    const page = await context.newPage();
    await loginOperatorPanelViaUi(page, operator);
    return await fn(page);
  } finally {
    await context.close();
  }
}

/** O painel continua conectado: recarregar não volta à entrada. */
async function expectPanelStillConnected(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByTestId('super-admin-sidebar')).toBeVisible({ timeout: 30_000 });
  await expect(page).not.toHaveURL(/\/auth\/login/);
}

test.describe('Fluxo 17.17 — encerramento de sessões em incidente (E14)', () => {
  // Com o token da empresa, a rota do painel recusa já na autenticação (401, §4 ISO-B
  // regra 3, Etapa 339); o 403 da permission (§11 "Regras do endpoint") é a segunda
  // barreira, coberta no back (`Revoke_OwnerWithAPanelToken_Returns403PermissionDenied`).
  test('E14 @flow usuário de empresa não encerra sessões: a rota do painel recusa o token dele e nada muda (CE-03)', async () => {
    const company = await signupCompany();
    const api = await createBearerApiContext(company.accessToken);
    try {
      const res = await api.post(REVOKE_ROUTE, {
        data: { tenantId: company.tenantId, reason: 'Tentativa da própria empresa' },
      });
      expect(res.status()).toBe(401);
      expect(await meStatus(company.accessToken), 'a sessão do dono segue').toBe(200);
    } finally {
      await api.dispose();
    }
  });

  test('E14 @flow motivo curto e confirmação cancelada não encerram nada; com motivo, senha e código o dono da empresa cai no login e o de outra empresa segue (CF-01, CE-01, CE-02)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(420_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const target = await companyLoggedIn(browser);
    const other = await companyLoggedIn(browser);
    const oneCompanyMessage = `Todos os usuários de "${target.companyName}" saem do sistema em até 1 minuto e precisam entrar de novo.`;

    try {
      await withOperatorPanel(browser, operator, async (page) => {
        await openTenantDetail(page, target);

        // CE-01 — motivo curto: a janela avisa e não segue para a confirmação (o botão
        // de confirmar fica desabilitado; o aviso aparece ao sair do campo).
        await page.getByTestId('revoke-sessions-button').click();
        await expect(page.locator('mat-dialog-container')).toContainText(oneCompanyMessage);
        await page.getByTestId('override-reason-input').fill('teste');
        await page.getByTestId('override-reason-input').blur();
        await expect(page.getByTestId('override-reason-error')).toHaveText(REASON_INVALID);
        await expect(page.getByTestId('override-reason-confirm')).toBeDisabled();
        await expect(page.locator('mat-dialog-container')).toHaveCount(1);
        await expect(page.getByTestId('step-up-password')).toHaveCount(0);
        await page.getByTestId('override-reason-cancel').click();
        await expect(page.locator('mat-dialog-container')).toHaveCount(0);

        // CE-02 — desistir na confirmação de segurança: nada é encerrado.
        await fillRevokeReason(page, 'Suspeita de senha vazada (teste E2E)', oneCompanyMessage);
        await expect(page.getByTestId('step-up-password')).toBeVisible();
        await page.getByTestId('step-up-cancel').click();
        await expect(page.locator('mat-dialog-container')).toHaveCount(0);
        await expect(page.getByTestId('revoke-sessions-success')).toHaveCount(0);
        await expect(page.getByTestId('revoke-sessions-button')).toBeEnabled();
        await expectInsideTheApp(target.session.page);

        // CF-01 — motivo, senha e código: as sessões da empresa caem.
        await fillRevokeReason(page, 'Suspeita de senha vazada, relatada pelo dono', oneCompanyMessage);
        await expect(page.getByTestId('step-up-message')).toContainText(
          `Para encerrar as sessões de "${target.companyName}"`,
        );
        const revoked = waitForRevoke(page);
        const stepUp = await answerPanelStepUp(page, operator);
        expect(stepUp.status(), 'confirmação de segurança').toBe(200);
        const response = await revoked;
        expect(response.status(), 'encerrar as sessões da empresa').toBe(200);
        const result = (await response.json()) as { data: { usersAffected: number; sessionsRevoked: number } };
        expect(result.data.usersAffected, 'o dono da empresa entra na conta').toBeGreaterThanOrEqual(1);
        await expect(page.getByTestId('revoke-sessions-success')).toHaveText(
          /^\d+ (sessão encerrada|sessões encerradas) em \d+ (usuário|usuários)$/,
        );

        await expectSessionDropped(target);
        await expectBackAtLogin(target.session.page);

        // A outra empresa segue trabalhando, e o painel também.
        expect(await meStatus(other.accessToken), 'o dono da outra empresa segue conectado').toBe(200);
        await expectInsideTheApp(other.session.page);
        await expectPanelStillConnected(page);
      });
    } finally {
      await target.session.context.close();
      await other.session.context.close();
    }
  });

  test('E14 @flow a API recusa motivo curto (400 "Informe o motivo.") e o pedido sem confirmação de segurança (403), sem encerrar nada (CE-01, CE-02)', async ({
    superAdminApi,
  }) => {
    const company = await signupCompany();

    const withoutStepUp = await superAdminApi.post(REVOKE_ROUTE, {
      data: { tenantId: company.tenantId, reason: 'Motivo válido para o teste E2E' },
    });
    expect(withoutStepUp.status()).toBe(403);
    expect(await apiErrorCodes(withoutStepUp)).toContain('Auth.StepUpRequired');

    const shortReason = await superAdminApi.post(REVOKE_ROUTE, {
      data: { tenantId: company.tenantId, reason: 'curto' },
      headers: { [STEP_UP_HEADER]: await superAdminStepUp(superAdminApi, REVOKE_STEP_UP) },
    });
    expect(shortReason.status()).toBe(400);
    const body = (await shortReason.json()) as { errors?: Array<{ code: string; description: string }> };
    expect(body.errors?.[0]?.code).toBe('Security.ReasonRequired');
    expect(body.errors?.[0]?.description).toBe('Informe o motivo.');

    expect(await meStatus(company.accessToken), 'nenhuma sessão encerrada').toBe(200);
  });
});

test.describe('Fluxo 17.17 — alerta de vazamento pela empresa-isca (E40)', () => {
  test('E40 @flow login com o e-mail do dono da isca grava "Vazamento detectado (empresa-isca)" e o alerta chega em até 1 minuto; o segundo na mesma janela de 15 minutos não gera outro e-mail (CF-03, CE-04)', async ({
    superAdminApi,
  }) => {
    test.setTimeout(25 * 60_000);
    const canary = canaryTenantDirect();
    expect(canary, 'a empresa-isca existe no banco do E2E (E2ECanaryTenantSeeder no boot)').toBeDefined();
    const { tenantId, ownerEmail } = canary!;

    const windowStart = await freshAlertWindow(tenantId);
    const since = Date.now() - 1_000;

    // 1ª tentativa: o evento Critical e o e-mail de alerta.
    const first = await loginAttempt('/api/auth', ownerEmail, 'Senha-Qualquer-123!');
    expect(first.status, 'a isca não entra').toBe(401);
    const firstEventId = await waitCanaryEvents(tenantId, windowStart, 1);

    const alerts = await waitCanaryAlerts(tenantId, since, 1);
    expect(alerts[0]!.subject).toBe(ALERT_SUBJECT_CANARY);
    expect(alerts[0]!.bodyHtml, 'o alerta não leva o e-mail da isca adiante').not.toContain(ownerEmail);
    expect(processedMessageExistsDirect(firstEventId, ALERT_EVENT_CONSUMER)).toBe(true);

    // O painel mostra o tipo novo.
    const listed = await superAdminApi.get(
      `/api/super-admin/security-events?type=CanaryLeak&tenantId=${tenantId}&page=1&pageSize=50`,
    );
    await assertOk(listed, 'GET /api/super-admin/security-events');
    const page = await readJson<{ items: Array<{ id: string; type: string }> }>(listed);
    expect(page.items.map((e) => e.id)).toContain(firstEventId);

    // 2ª tentativa na mesma janela: o evento entra, o e-mail não.
    const second = await loginAttempt('/api/auth', ownerEmail, 'Outra-Senha-456!');
    expect(second.status).toBe(401);
    const secondEventId = await waitCanaryEvents(tenantId, windowStart, 2);
    await expect
      .poll(() => processedMessageExistsDirect(secondEventId, ALERT_EVENT_CONSUMER), {
        timeout: ALERT_DEADLINE_MS,
        intervals: [2_000],
        message: 'o worker de alerta processou o segundo evento',
      })
      .toBe(true);
    expect(await canaryAlerts(tenantId, since), 'nenhum segundo e-mail na mesma janela').toHaveLength(1);
  });
});

/**
 * Início de uma janela de 15 minutos (a do `SecurityAlertWorker`, alinhada ao
 * relógio UTC) em que a isca ainda não tem evento e que dura ao menos 3 minutos:
 * outra execução recente do spec já teria gasto o e-mail da janela. Espera a
 * próxima janela quando precisa (até 15 minutos).
 */
async function freshAlertWindow(tenantId: string): Promise<string> {
  for (;;) {
    const now = Date.now();
    const start = Math.floor(now / ALERT_WINDOW_MS) * ALERT_WINDOW_MS;
    const end = start + ALERT_WINDOW_MS;
    const startIso = new Date(start).toISOString();
    if (end - now >= 3 * 60_000 && securityEventIdsDirect(tenantId, 'CanaryLeak', startIso).length === 0) {
      return startIso;
    }
    // Espera de relógio, não de estado: a janela do anti-enxurrada é fixa.
    await new Promise((resolve) => setTimeout(resolve, end - now + 2_000));
  }
}

async function waitCanaryEvents(tenantId: string, sinceIso: string, count: number): Promise<string> {
  let ids: string[] = [];
  await expect
    .poll(
      () => {
        ids = securityEventIdsDirect(tenantId, 'CanaryLeak', sinceIso);
        return ids.length;
      },
      { timeout: 30_000, message: `evento "Vazamento detectado (empresa-isca)" nº ${count}` },
    )
    .toBe(count);
  return ids[count - 1]!;
}

/** Alertas da isca na caixa de alerta, a partir de um instante (o corpo traz o id da empresa). */
async function canaryAlerts(tenantId: string, sinceMs: number): Promise<FakeEmailEntry[]> {
  const items = await fakeEmail.emails({ to: ALERT_INBOX });
  return items.filter(
    (e) =>
      Date.parse(e.receivedAt) >= sinceMs && e.subject === ALERT_SUBJECT_CANARY && e.bodyHtml.includes(tenantId),
  );
}

async function waitCanaryAlerts(tenantId: string, sinceMs: number, count: number): Promise<FakeEmailEntry[]> {
  let found: FakeEmailEntry[] = [];
  await expect
    .poll(
      async () => {
        found = await canaryAlerts(tenantId, sinceMs);
        return found.length;
      },
      { timeout: ALERT_DEADLINE_MS, intervals: [2_000], message: `alerta "${ALERT_SUBJECT_CANARY}" em ${ALERT_INBOX}` },
    )
    .toBeGreaterThanOrEqual(count);
  return found;
}

test.describe('Fluxo 17.17 — encerrar as sessões de todas as empresas (E14, CF-02)', () => {
  test('E14 @flow "Encerrar todas as sessões" derruba os usuários de todas as empresas e deixa o painel conectado (CF-02)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(420_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const first = await companyLoggedIn(browser);
    const second = await companyLoggedIn(browser);

    try {
      await withOperatorPanel(browser, operator, async (page) => {
        await page.goto(`${SUPER_ADMIN_URL}/super-admin/security-events`);
        await expect(page.getByTestId('revoke-sessions-button')).toHaveText(/Encerrar todas as sessões/, {
          timeout: 30_000,
        });
        await fillRevokeReason(
          page,
          'Incidente de segurança na plataforma (teste E2E)',
          'Todos os usuários de todas as empresas saem do sistema em até 1 minuto e precisam entrar de novo. As contas da plataforma continuam conectadas.',
        );
        const revoked = waitForRevoke(page);
        const stepUp = await answerPanelStepUp(page, operator);
        expect(stepUp.status(), 'confirmação de segurança').toBe(200);
        expect((await revoked).status(), 'encerrar as sessões de todas as empresas').toBe(200);
        await expect(page.getByTestId('revoke-sessions-success')).toHaveText(
          /^\d+ (sessão encerrada|sessões encerradas) em \d+ (usuário|usuários)$/,
        );

        await expectSessionDropped(first);
        await expectSessionDropped(second);
        await expectBackAtLogin(first.session.page);
        await expectBackAtLogin(second.session.page);

        // As contas da plataforma ficam de fora: o painel do operador e a sessão semeada seguem.
        await expectPanelStillConnected(page);
        await assertOk(await superAdminApi.get('/api/super-admin/tenants'), 'GET /api/super-admin/tenants');
      });
    } finally {
      await first.session.context.close();
      await second.session.context.close();
    }
  });
});
