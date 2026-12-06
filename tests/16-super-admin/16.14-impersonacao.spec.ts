import { APIRequestContext, Browser, BrowserContext, Page, Response } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateClient } from '../../helpers/api-entities';
import { expireImpersonationHandoffsDirect } from '../../helpers/db-helper';
import { openEventHistoryTab } from '../../helpers/event-history';
import {
  answerPanelStepUp,
  createEnrolledOperator,
  loginOperatorPanelViaUi,
  newPanelContext,
  routeHandoffToThisClone,
  SUPER_ADMIN_URL,
  waitEmails,
} from '../../helpers/platform-operators';
import { apiImpersonationHandoff, apiPlatformTrail, getPlatformTrail, seededPanelApi } from '../../helpers/platform-panel';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 16.14 — Acesso de suporte à conta de uma empresa (Super Admin)
 * Diagrama: docs/fluxos/negocio-16.14-impersonacao.mmd (e
 * docs/fluxos/negocio-14.6-acessos-da-plataforma.mmd, o lado do dono)
 *
 * PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §6 (ISO-D, Etapa 341). Registro e2e:
 * E6 (sem link do formulário nem exportação no acesso; o dono recebe o aviso e
 * vê o acesso; "Encerrar acesso" derruba a sessão; 16.14 CF-01, CF-02, CE-03 e
 * 14.6 CF-01, CF-02), E7 (código de troca reutilizado ou vencido; 16.14 CE-04),
 * E25 (PDF baixado no acesso aparece ao dono e na trilha como "Leitura"; o dono
 * de outra empresa não vê nada; 16.14 CF-03, 14.6 CE-02) e E26 (encerrar numa
 * aba derruba a outra aba do mesmo acesso; 16.14 CE-06).
 *
 * A entrada pela tela do painel (E6) é de um operador criado pelo teste; nos
 * outros casos o acesso é aberto pela API do Super Admin semeado e só a troca do
 * código e o uso da conta da empresa passam pela tela.
 */

const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';
const SECRET_NOT_AVAILABLE = 'Em acesso de suporte, links públicos e arquivos do cliente não são exibidos.';
const ACCESS_STARTED_SUBJECT = 'O suporte da plataforma acessou a conta da sua empresa';
const IMPERSONATION_TOKEN_KEY = 'impersonation_access_token';
const IMPERSONATION_DETAILS_KEY = 'impersonation_session';

interface PlatformAccessNotice {
  id: string;
  kind: 'ImpersonationStarted' | 'ImpersonationDownload';
  reason: string;
  actorDisplay: string;
  occurredAt: string;
  sessionExpiresAt: string | null;
}

/** Contexto limpo no app da empresa (o `baseURL` do clone), sem sessão própria. */
async function tenantContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({
    baseURL: FRONT_URL,
    ignoreHTTPSErrors: true,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
  });
}

/** Abre o app da empresa com o código no fragmento, como o painel faz, e espera a faixa. */
async function exchangeInPage(page: Page, code: string): Promise<void> {
  await page.goto(`${FRONT_URL}/impersonation#code=${encodeURIComponent(code)}`);
  await expect(page.getByTestId('impersonation-banner')).toBeVisible({ timeout: 60_000 });
}

/** O access token da sessão impersonada desta aba (`sessionStorage`). */
async function impersonationToken(page: Page): Promise<string> {
  const token = await page.evaluate((key) => sessionStorage.getItem(key), IMPERSONATION_TOKEN_KEY);
  if (!token) throw new Error('aba sem o token da impersonação no sessionStorage');
  return token;
}

async function platformAccess(api: APIRequestContext): Promise<PlatformAccessNotice[]> {
  const res = await api.get('/api/platform-access?page=1&pageSize=50');
  await assertOk(res, 'GET /api/platform-access');
  return (await readJson<{ items: PlatformAccessNotice[] }>(res)).items;
}

/** A aba "Acessos da plataforma" da Auditoria, logado como o dono. */
async function openPlatformAccessTab(page: Page): Promise<void> {
  await page.goto('/app/settings/audit');
  await page.getByRole('tab', { name: 'Acessos da plataforma', exact: true }).click();
  await expect(page.getByTestId('platform-access-table')).toBeVisible({ timeout: 30_000 });
}

test.describe('Fluxo 16.14 — Acesso de suporte à conta de uma empresa (Super Admin)', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E6 @flow no acesso de suporte o link do formulário e a exportação não aparecem; o dono recebe o aviso e vê o acesso; "Encerrar acesso" derruba a sessão (16.14 CF-01, CF-02, CE-03; 14.6 CF-01, CF-02)', async ({
    browser,
    authApi,
    authPage,
    tenant,
  }) => {
    const reason = `Conferir erro no orçamento ${Date.now()}`;
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(20) } });
    const saApi = await seededPanelApi();
    const operator = await createEnrolledOperator(saApi).finally(() => saApi.dispose());
    const since = Date.now() - 1_000;

    const context = await newPanelContext(browser);
    try {
      await routeHandoffToThisClone(context);
      const page = await context.newPage();
      await loginOperatorPanelViaUi(page, operator);

      // CF-01: ficha da empresa, motivo, confirmação de segurança e o app da empresa.
      await page.goto(`${SUPER_ADMIN_URL}/super-admin/tenants/${tenant.tenantId}`);
      await page.getByTestId('tenant-impersonate').click();
      await expect(page.getByTestId('impersonate-readonly-notice')).toContainText('Sessão somente leitura');
      await page.getByTestId('impersonate-reason').fill(reason);
      await page.getByTestId('impersonate-confirm').click();
      const stepUp = await answerPanelStepUp(page, operator);
      expect(stepUp.ok(), 'confirmação de segurança da impersonação').toBe(true);

      const banner = page.getByTestId('impersonation-banner');
      await expect(banner).toBeVisible({ timeout: 60_000 });
      expect(page.url().startsWith(FRONT_URL), 'o acesso abre no app da empresa').toBe(true);
      await expect(page, 'o código sai do endereço').not.toHaveURL(/code=/);
      await expect(banner).toContainText('Sessão somente leitura');
      await expect(banner).toContainText('Links públicos e de assinatura não são exibidos.');
      const token = await impersonationToken(page);

      // CE-03: o link do formulário do evento não sai no acesso; o dono o vê.
      const impersonated = await createBearerApiContext(token);
      try {
        const formLink = await impersonated.get(`/api/events/${eventId}/form-link`);
        expect(formLink.status(), 'link do formulário no acesso de suporte').toBe(403);
        expect(await apiErrorCodes(formLink)).toContain('Impersonation.SecretNotAvailable');
        const ownerFormLink = await authApi.get(`/api/events/${eventId}/form-link`);
        expect(ownerFormLink.status(), 'o dono lê o link do formulário').toBe(200);

        const exportRes = await impersonated.get('/api/reports/events/export?format=Excel');
        expect(exportRes.status(), 'exportação no acesso de suporte').toBe(403);
        expect(await apiErrorCodes(exportRes)).toContain('Impersonation.SecretNotAvailable');
      } finally {
        await impersonated.dispose();
      }

      // CE-03 na tela: "Excel" dos relatórios explica e não baixa nada.
      await page.goto(`${FRONT_URL}/app/finance/reports`);
      await expect(page.getByTestId('reports-page')).toBeVisible({ timeout: 30_000 });
      let downloaded = false;
      page.on('download', () => {
        downloaded = true;
      });
      await page.getByTestId('btn-export-excel').click();
      await expect(snack(page, SECRET_NOT_AVAILABLE)).toBeVisible({ timeout: 30_000 });
      expect(downloaded, 'nenhuma planilha baixada').toBe(false);

      // 14.6 CF-01: o dono recebe o e-mail, com o motivo e sem quem entrou.
      const [mail] = await waitEmails(tenant.email, ACCESS_STARTED_SUBJECT, since);
      expect(mail!.bodyHtml).toContain(reason);
      expect(mail!.bodyHtml, 'o e-mail não diz quem entrou').not.toContain(operator.email);
      expect(mail!.bodyHtml).not.toContain(operator.name);

      // 14.6 CF-02: a aba "Acessos da plataforma" do dono lista o acesso.
      const notices = await platformAccess(authApi);
      const started = notices.find((n) => n.kind === 'ImpersonationStarted' && n.reason === reason);
      expect(started, 'o aviso do acesso para o dono').toBeTruthy();
      expect(started!.actorDisplay).toBe('Suporte da plataforma');
      expect(started!.sessionExpiresAt).not.toBeNull();
      await openPlatformAccessTab(authPage);
      const row = authPage.getByTestId(`platform-access-row-${started!.id}`);
      await expect(row).toContainText('Acesso de suporte');
      await expect(row).toContainText(reason);
      await expect(authPage.getByTestId('platform-access-table')).not.toContainText(operator.name);

      // CF-02: "Encerrar acesso" leva a "Acesso encerrado" e o token deixa de valer.
      await page.getByTestId('impersonation-banner-exit').click();
      await expect(page.getByTestId('impersonation-ended-page')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('impersonation-ended-page')).toContainText('Acesso encerrado');
      await expect(page.getByTestId('impersonation-ended-page')).toContainText(
        'Você saiu da conta do cliente. Para acessar de novo, inicie outro acesso pelo painel.',
      );
      const afterEnd = await createBearerApiContext(token);
      try {
        const clients = await afterEnd.get('/api/clients');
        expect(clients.status(), 'token do acesso depois de encerrar').toBe(401);
      } finally {
        await afterEnd.dispose();
      }
      await page.goto(`${FRONT_URL}/app`);
      await expect(page).toHaveURL(/\/auth\/login/, { timeout: 30_000 });
      await expect(page.getByTestId('impersonation-banner')).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('E7 @flow código de troca já usado ou vencido não abre a conta: "Acesso não disponível" (16.14 CE-04)', async ({
    browser,
    tenant,
  }) => {
    const saApi = await seededPanelApi();
    try {
      // Reutilizado: a primeira troca abre; a segunda, em outro navegador, não.
      const code = await apiImpersonationHandoff(saApi, tenant.tenantId, 'Suporte E2E: código reutilizado');
      const first = await tenantContext(browser);
      try {
        await exchangeInPage(await first.newPage(), code);
      } finally {
        await first.close();
      }

      const second = await tenantContext(browser);
      try {
        const page = await second.newPage();
        await page.goto(`${FRONT_URL}/impersonation#code=${encodeURIComponent(code)}`);
        await expect(page.getByTestId('impersonation-handoff-error')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId('impersonation-handoff-page')).toContainText('Acesso não disponível');
        await expect(page.getByTestId('impersonation-handoff-error')).toContainText('O link vale uma única vez');
        await expect(page.getByTestId('impersonation-banner')).toHaveCount(0);
        await expect(page, 'o código sai do endereço').not.toHaveURL(/code=/);
      } finally {
        await second.close();
      }

      // Vencido: o código nunca usado, depois do prazo, também não abre.
      const expiring = await apiImpersonationHandoff(saApi, tenant.tenantId, 'Suporte E2E: código vencido');
      expireImpersonationHandoffsDirect(tenant.tenantId);
      const third = await tenantContext(browser);
      try {
        const page = await third.newPage();
        const exchange = page.waitForResponse(
          (r: Response) => r.url().includes('/api/auth/impersonation/exchange') && r.request().method() === 'POST',
        );
        await page.goto(`${FRONT_URL}/impersonation#code=${encodeURIComponent(expiring)}`);
        const res = await exchange;
        expect(res.status(), 'troca de código vencido').toBe(401);
        await expect(page.getByTestId('impersonation-handoff-error')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId('impersonation-banner')).toHaveCount(0);
      } finally {
        await third.close();
      }
    } finally {
      await saApi.dispose();
    }
  });

  test('E25 @flow o PDF do histórico baixado no acesso de suporte aparece ao dono em "Acessos da plataforma" e vira uma "Leitura" na trilha do painel; o dono de outra empresa não vê nenhum dos dois (16.14 CF-03, 14.6 CE-02)', async ({
    browser,
    authApi,
    authPage,
    tenant,
  }) => {
    const reason = `Suporte E2E: conferir o histórico ${Date.now()}`;
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(18) } });
    const saApi = await seededPanelApi();
    try {
      const code = await apiImpersonationHandoff(saApi, tenant.tenantId, reason);
      const context = await tenantContext(browser);
      try {
        const page = await context.newPage();
        await exchangeInPage(page, code);
        await openEventHistoryTab(page, eventId);
        const downloading = page.waitForEvent('download');
        await page.getByTestId('history-tab-download-pdf').click();
        const download = await downloading;
        expect(download.suggestedFilename()).toMatch(/\.pdf$/);
      } finally {
        await context.close();
      }

      // O dono vê o download, com o motivo do acesso.
      const notices = await platformAccess(authApi);
      const downloadNotice = notices.find((n) => n.kind === 'ImpersonationDownload' && n.reason === reason);
      expect(downloadNotice, 'aviso do download para o dono').toBeTruthy();
      await openPlatformAccessTab(authPage);
      const row = authPage.getByTestId(`platform-access-row-${downloadNotice!.id}`);
      await expect(row).toContainText('Download em acesso de suporte');
      await expect(row).toContainText(reason);

      // A trilha do painel ganha uma linha só para o download, do tipo "Leitura".
      const trail = (await apiPlatformTrail(saApi, { tenantId: tenant.tenantId, action: 'tenant.impersonation.download' })).filter(
        (r) => r.action === 'tenant.impersonation.download',
      );
      expect(trail.map((r) => r.kind), 'linha do download na trilha').toEqual(['Read']);
      expect(trail[0]!.targetTenantId).toBe(tenant.tenantId);
      expect(trail[0]!.route).toContain('history/pdf');
    } finally {
      await saApi.dispose();
    }

    // 14.6 CE-02: o dono de outra empresa não vê o aviso nem a trilha.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const otherNotices = await platformAccess(otherApi);
      expect(otherNotices.filter((n) => n.reason === reason), 'aviso da empresa A na B').toEqual([]);
      const otherTrail = await getPlatformTrail(otherApi, { tenantId: tenant.tenantId });
      expect([401, 403], `dono de outra empresa na trilha: ${otherTrail.status()}`).toContain(otherTrail.status());
    } finally {
      await otherApi.dispose();
    }
  });

  test('E26 @flow com "Encerrar acesso" numa aba, a outra aba do mesmo acesso deixa de carregar dados (16.14 CE-06)', async ({
    browser,
    authApi,
    tenant,
  }) => {
    const clientName = `Cliente Suporte ${Date.now()}`;
    await apiCreateClient(authApi, { name: clientName });
    const saApi = await seededPanelApi();
    let code: string;
    try {
      code = await apiImpersonationHandoff(saApi, tenant.tenantId, 'Suporte E2E: duas abas do mesmo acesso');
    } finally {
      await saApi.dispose();
    }

    const context = await tenantContext(browser);
    try {
      const tab1 = await context.newPage();
      await exchangeInPage(tab1, code);
      const token = await impersonationToken(tab1);
      const details = await tab1.evaluate((key) => sessionStorage.getItem(key), IMPERSONATION_DETAILS_KEY);

      // "Duplicar a aba": a cópia leva o sessionStorage da original (o navegador
      // faz isso sozinho; aqui o script grava uma vez, antes do app subir).
      const tab2 = await context.newPage();
      await tab2.addInitScript(
        ({ tokenKey, detailsKey, tokenValue, detailsValue }) => {
          if (sessionStorage.getItem('e2e_duplicated_tab') !== null) return;
          sessionStorage.setItem('e2e_duplicated_tab', '1');
          sessionStorage.setItem(tokenKey, tokenValue);
          if (detailsValue !== null) sessionStorage.setItem(detailsKey, detailsValue);
        },
        { tokenKey: IMPERSONATION_TOKEN_KEY, detailsKey: IMPERSONATION_DETAILS_KEY, tokenValue: token, detailsValue: details },
      );
      await tab2.goto('/app/clients/list');
      await expect(tab2.getByTestId('impersonation-banner')).toBeVisible({ timeout: 30_000 });
      await expect(tab2.getByText(clientName), 'a segunda aba lê os dados antes do fim').toBeVisible({ timeout: 30_000 });

      // Encerrar na primeira aba.
      await tab1.getByTestId('impersonation-banner-exit').click();
      await expect(tab1.getByTestId('impersonation-ended-page')).toBeVisible({ timeout: 30_000 });

      // A segunda aba não carrega mais nada da empresa.
      const statuses: number[] = [];
      tab2.on('response', (r) => {
        if (r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/clients') {
          statuses.push(r.status());
        }
      });
      // O que a aba mostra no lugar (entrada, "Acesso encerrado" ou "Acesso
      // negado") é do app; o cenário pede só que nenhum dado da empresa carregue.
      await tab2.reload();
      await tab2.waitForLoadState('networkidle');
      await expect(tab2.getByTestId('impersonation-banner'), 'a faixa do acesso some').toHaveCount(0, { timeout: 30_000 });
      expect(statuses.filter((s) => s === 200), 'lista de clientes carregada depois do fim').toEqual([]);
      await expect(tab2.getByText(clientName)).toHaveCount(0);

      const afterEnd = await createBearerApiContext(token);
      try {
        expect((await afterEnd.get('/api/clients')).status(), 'token da outra aba depois do fim').toBe(401);
      } finally {
        await afterEnd.dispose();
      }
    } finally {
      await context.close();
    }
  });
});
