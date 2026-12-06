import type { APIRequestContext, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { superAdminTest } from '../../fixtures/super-admin.fixture';
import { createApiContext } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateClient } from '../../helpers/api-entities';
import { apiCreateBudget } from '../../helpers/api-event-flow';
import {
  answerPanelStepUp,
  createEnrolledOperator,
  loginOperatorPanelViaUi,
  newPanelContext,
  SUPER_ADMIN_URL,
} from '../../helpers/platform-operators';
import { seededPanelApi, signupCompany } from '../../helpers/platform-panel';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import {
  PLATFORM_AUTH_BASE,
  PLATFORM_REFRESH_COOKIE,
  refreshPlatformSession,
} from '../../helpers/super-admin-session';
import { snack } from '../../helpers/ui';

const STEP_UP_LOCKED = 'Excesso de tentativas de confirmação. Faça login novamente.';
const STEP_UP_INVALID = 'Senha ou código MFA inválidos.';

/**
 * Fluxo: 17.3 — Step-up auth
 * Diagrama: docs/fluxos/negocio-17.3-step-up-auth.mmd
 *
 * POST /api/auth/step-up { method, code|password } emite token TTL 5min.
 * Em tenant novo sem MFA ativo, fluxo padrao eh re-confirm password.
 */

test.describe('Fluxo 17.3 — Step-up auth', () => {
  test('@flow POST /api/auth/step-up sem body devolve 400/422', async ({ authApi }) => {
    const res = await authApi.post('/api/auth/step-up', { data: {} });
    expect([400, 422], `status: ${res.status()}`).toContain(res.status());
  });

  test('@crud step-up com senha correta devolve stepUpToken', async ({ authApi, tenant }) => {
    const res = await authApi.post('/api/auth/step-up', {
      data: { method: 'Password', password: tenant.password, action: 'change_plan' },
    });
    await assertOk(res, 'POST step-up senha correta');
    const data = await readJson<{ stepUpToken?: string; token?: string }>(res);
    const token = data.stepUpToken ?? data.token;
    expect(token, 'deveria devolver stepUpToken').toBeTruthy();
    expect(typeof token).toBe('string');
    expect((token ?? '').length).toBeGreaterThan(10);
  });

  test('@crud step-up com senha errada devolve 401', async ({ authApi }) => {
    const res = await authApi.post('/api/auth/step-up', {
      data: { method: 'Password', password: 'senha-errada-12345', action: 'change_plan' },
    });
    expect(res.status(), 'senha errada deve ser 401 estrito').toBe(401);
  });
});

/**
 * E20 (PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §5 ISO-C regra 2, Etapa 340;
 * cenário 17.3 CE-06 e 16.13 CE-02): cinco confirmações de segurança erradas
 * seguidas encerram a sessão do operador do painel. Operador criado pelo teste:
 * a sessão dele cai, a do Super Admin semeado (dos outros specs) não.
 */
superAdminTest.describe('Fluxo 17.3 — Step-up auth no painel', () => {
  superAdminTest(
    'E20 @flow cinco confirmações de segurança erradas seguidas encerram a sessão do operador: o painel volta à entrada com "Excesso de tentativas de confirmação. Faça login novamente." e a sessão antiga não renova (CE-06)',
    async ({ browser, superAdminApi }) => {
      superAdminTest.setTimeout(300_000);
      const operator = await createEnrolledOperator(superAdminApi);
      const company = await signupCompany();

      const context = await newPanelContext(browser);
      try {
        const page = await context.newPage();
        await loginOperatorPanelViaUi(page, operator);
        const refreshCookie = (await context.cookies()).find((c) => c.name === PLATFORM_REFRESH_COOKIE);
        expect(refreshCookie, 'cookie de sessão do painel depois do login').toBeTruthy();

        await page.goto(`${SUPER_ADMIN_URL}/super-admin/tenants/${company.tenantId}`);
        await expect(page.getByTestId('tenant-detail-name')).toHaveText(company.companyName, { timeout: 30_000 });
        await page.getByTestId('tenant-suspend').click();
        await page.getByTestId('suspend-reason-input').fill('Suspensão E2E: confirmação errada');
        await page.getByTestId('suspend-confirm').click();

        // Da primeira à quarta: aviso de senha ou código inválidos e a janela continua.
        for (let attempt = 1; attempt <= 4; attempt++) {
          const refused = await answerPanelStepUp(page, operator, { password: `${operator.password}-errada`, code: '000000' });
          expect(refused.status(), `confirmação errada ${attempt}`).toBe(401);
          await expect(page.getByTestId('step-up-error')).toContainText(STEP_UP_INVALID);
          await expect(page.getByTestId('step-up-password'), 'a janela continua aberta').toBeVisible();
        }

        // Na quinta: a janela fecha e o painel vai à entrada com o aviso.
        const locked = await answerPanelStepUp(page, operator, { password: `${operator.password}-errada`, code: '000000' });
        expect(locked.status(), 'quinta confirmação errada').toBe(401);
        const lockedBody = (await locked.json()) as { errors?: Array<{ code: string; description: string }> };
        expect((lockedBody.errors ?? []).map((e) => e.code)).toContain('Auth.StepUpLocked');
        await page.waitForURL(/\/auth\/login/, { timeout: 30_000 });
        await expect(snack(page, STEP_UP_LOCKED)).toBeVisible();
        await expect(page.getByTestId('step-up-password')).toHaveCount(0);

        // A empresa não mudou.
        const tenantRes = await superAdminApi.get(`/api/super-admin/tenants/${company.tenantId}`);
        await assertOk(tenantRes, 'GET /api/super-admin/tenants/{id}');
        expect((await readJson<{ status: string }>(tenantRes)).status).not.toBe('Suspended');

        // A sessão antiga não volta: recarregar pede a entrada, e o refresh dela é recusado.
        await page.goto(`${SUPER_ADMIN_URL}/super-admin`);
        await expect(page).toHaveURL(/\/auth\/login/, { timeout: 30_000 });
        const api = await createApiContext();
        try {
          expect(
            await refreshPlatformSession(api, refreshCookie!.value),
            `o refresh da sessão encerrada (${PLATFORM_AUTH_BASE}/refresh) é recusado`,
          ).toBeNull();
        } finally {
          await api.dispose();
        }
      } finally {
        await context.close();
      }
    },
  );
});

/**
 * E11 (PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §11 ISO-I regra 2, Etapa 346;
 * cenário 17.3 CF-05 e CE-07): acima do teto de exportações da hora, o "Visualizar
 * PDF" do orçamento abre "Confirmação de segurança"; cancelar avisa e não abre nada,
 * confirmar a senha abre o PDF e zera a contagem, e o painel mostra UM "Exportação
 * em massa" da empresa.
 *
 * [DECISAO] O teto fica o do `appsettings.E2E.json` (1000) e o spec o alcança
 * baixando a planilha de despesas do mês pela API, com o mesmo usuário da tela,
 * até a primeira recusa `Auth.StepUpRequired`. Baixar o teto para este spec
 * (`Security__MassExport__MaxPerHour`) exigiria um back só dele: o `webServer` do
 * Playwright é um só para a suíte, o `reuseExistingServer` reaproveita o back no
 * ar sem as variáveis, e o contador é por usuário, então nenhum outro spec chega
 * perto do teto de 1000 (o comentário do `SecurityOptionsStartupValidationTests`
 * pede o teto no máximo por isso). O spec descobre o teto pela recusa, sem fixar
 * o número.
 */
const EXPORT_FILL_PATH = '/api/reports/expenses/export?format=Csv';
const EXPORT_FILL_BATCH = 25;
const EXPORT_FILL_LIMIT = 1_100;
const MASS_EXPORT_MESSAGE = 'Você baixou muitos arquivos na última hora. Para continuar, confirme sua senha.';
const MASS_EXPORT_CANCELLED = 'Exportação cancelada: confirme sua identidade para continuar.';
const MASS_EXPORT_LABEL = 'Exportação em massa';

/** Baixa arquivos pela API até o back recusar com `Auth.StepUpRequired`; devolve quantos pediu. */
async function exhaustExportQuota(api: APIRequestContext): Promise<number> {
  for (let sent = 0; sent < EXPORT_FILL_LIMIT; sent += EXPORT_FILL_BATCH) {
    const batch = await Promise.all(Array.from({ length: EXPORT_FILL_BATCH }, () => api.get(EXPORT_FILL_PATH)));
    let refused = false;
    for (const res of batch) {
      if (res.status() === 200) continue;
      const codes = res.status() === 403 ? await apiErrorCodes(res) : [];
      if (!codes.includes('Auth.StepUpRequired')) {
        throw new Error(`GET ${EXPORT_FILL_PATH} recusado fora do teto (${res.status()}): ${await res.text()}`);
      }
      refused = true;
    }
    if (refused) return sent + EXPORT_FILL_BATCH;
  }
  throw new Error(`${EXPORT_FILL_LIMIT} exportações sem chegar ao teto da hora`);
}

/** Guarda os endereços que a tela abre com `window.open` (o Chromium headless não mostra o PDF). */
async function spyWindowOpen(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __opened: string[]; open: typeof window.open };
    const original = window.open.bind(window);
    w.__opened = [];
    w.open = ((url?: string | URL, ...rest: unknown[]) => {
      w.__opened.push(String(url));
      return original(url, ...(rest as [string?, string?]));
    }) as typeof window.open;
  });
}

async function openedUrls(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __opened: string[] }).__opened);
}

/** O último `blob:` aberto: tipo e cabeçalho do arquivo. */
async function lastOpenedFile(page: Page): Promise<{ url: string; type: string; head: string }> {
  return page.evaluate(async () => {
    const opened = (window as unknown as { __opened: string[] }).__opened;
    const url = opened[opened.length - 1] ?? '';
    if (!url.startsWith('blob:')) return { url, type: '', head: '' };
    const blob = await (await fetch(url)).blob();
    const head = new TextDecoder().decode(await blob.slice(0, 5).arrayBuffer());
    return { url, type: blob.type, head };
  });
}

test.describe('Fluxo 17.3 — exportação em massa pede confirmação de identidade', () => {
  test('E11 @flow acima do teto da hora o "Visualizar PDF" pede a confirmação: cancelar avisa e não abre nada, confirmar abre o PDF e zera a contagem; o painel mostra um "Exportação em massa" (CF-05, CE-07)', async ({
    authPage,
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(480_000);
    await apiCompleteOnboarding(authApi);
    const client = await apiCreateClient(authApi);
    const activity = await apiCreateActivity(authApi);
    const budget = await apiCreateBudget(authApi, { clientId: client.id, activityIds: [activity.id] });

    const sent = await exhaustExportQuota(authApi);
    expect(sent, 'o teto da hora foi alcançado').toBeGreaterThan(0);

    await authPage.goto(`/app/budgets/${budget.id}`);
    const viewPdf = authPage.getByTestId('budget-form-view-pdf');
    await expect(viewPdf).toBeVisible({ timeout: 30_000 });
    await spyWindowOpen(authPage);
    const dialog = authPage.locator('mat-dialog-container');

    // CE-07 — cancelar: aviso e nenhum PDF.
    await viewPdf.click();
    await expect(dialog.getByText('Confirmação de segurança')).toBeVisible({ timeout: 30_000 });
    await expect(authPage.getByTestId('step-up-message')).toHaveText(MASS_EXPORT_MESSAGE);
    await authPage.getByTestId('step-up-cancel').click();
    await expect(snack(authPage, MASS_EXPORT_CANCELLED)).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await openedUrls(authPage), 'nada abriu ao cancelar').toEqual([]);

    // Cancelar não zera a contagem: a confirmação abre de novo.
    await expect(viewPdf).toBeEnabled({ timeout: 30_000 });
    await viewPdf.click();
    await expect(dialog.getByText('Confirmação de segurança')).toBeVisible({ timeout: 30_000 });

    // CF-05 — confirmar a senha: o PDF abre sozinho.
    await authPage.getByTestId('step-up-password').fill(tenant.password);
    const popup = authPage.context().waitForEvent('page', { timeout: 60_000 });
    await authPage.getByTestId('step-up-submit').click();
    await (await popup).close();
    const confirmed = await lastOpenedFile(authPage);
    expect(confirmed.url, 'o PDF abre por um blob:').toMatch(/^blob:/);
    expect(confirmed.type).toBe('application/pdf');
    expect(confirmed.head).toBe('%PDF-');

    // A confirmação zerou a contagem: o próximo abre sem pedir nada.
    await expect(viewPdf).toBeEnabled({ timeout: 30_000 });
    const second = authPage.context().waitForEvent('page', { timeout: 60_000 });
    await viewPdf.click();
    await (await second).close();
    expect(await openedUrls(authPage), 'dois PDFs abertos').toHaveLength(2);
    await expect(authPage.getByTestId('step-up-password')).toHaveCount(0);

    // Painel: um "Exportação em massa" da empresa, um só na hora.
    const panelApi = await seededPanelApi();
    const operator = await createEnrolledOperator(panelApi).finally(() => panelApi.dispose());
    const context = await newPanelContext(browser);
    try {
      const page = await context.newPage();
      await loginOperatorPanelViaUi(page, operator);
      await page.goto(`${SUPER_ADMIN_URL}/super-admin/security-events`);
      await page.getByTestId('security-events-filter-tenantId').fill(tenant.tenantId);
      const massExport = page.locator('[data-testid^="security-event-type-"]').filter({ hasText: MASS_EXPORT_LABEL });
      await expect(massExport, 'um evento "Exportação em massa" da empresa').toHaveCount(1, { timeout: 30_000 });
    } finally {
      await context.close();
    }
  });
});
