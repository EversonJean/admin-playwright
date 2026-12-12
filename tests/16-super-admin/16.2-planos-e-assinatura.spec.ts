import { APIRequestContext, APIResponse, Page } from '@playwright/test';

import { authTest as test } from '../../fixtures/auth.fixture';
import { smokeRoute } from '../../helpers/smoke';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { superAdminTest, expect } from '../../fixtures/super-admin.fixture';
import { addSessionToContext, createBearerApiContext } from '../../helpers/api-client';
import { STEP_UP_HEADER } from '../../helpers/external-calendar';
import { superAdminStepUp } from '../../helpers/platform-operators';
import { signupCompany } from '../../helpers/platform-panel';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { clickNavSub, markPageLoad, pageWasNotReloaded } from '../../helpers/ui';

/**
 * Fluxo: 16.2 — Planos e assinatura
 * Diagrama: docs/fluxos/negocio-16.2-planos-e-assinatura.mmd
 *
 * E1 (PLANO-PERFORMANCE §3, regras 2a e 5; cenário 16.2 CF-04 e CE-08, como
 * ajustados na conferência pós-implementação de 2026-12-12): o add-on ligado
 * ou desligado pelo Super Admin na ficha da empresa A vale no servidor na
 * chamada seguinte (o cache de entitlements é invalidado pela gravação) e na
 * tela da função, com o dono de A logado e sem recarregar a página, na
 * navegação seguinte à releitura das funções (até 60 s da troca). O menu não
 * filtra por plano: o item continua lá e quem barra é a rota com
 * `entitlementGuard`. A empresa B não muda.
 */

/** Add-on do catálogo semeado (`AddonsSeeder`) com rota própria no app da empresa. */
const AI_CONVERSATIONS_KEY = 'feature_ai_conversations';
const AI_CONVERSATIONS_ROUTE = '/app/conversation-intelligence';
const AI_CONVERSATIONS_NAME = 'Inteligência de Conversas';
/** Rota do back com `[RequiresEntitlement(FeatureAiConversations)]` e nada mais. */
const AI_CONVERSATIONS_PROBE = '/api/conversation-intelligence/extractions/pending-count';
/**
 * Idade máxima da leitura das funções no front (`ACTIVE_FEATURES_TTL_MS` do
 * `BillingService`). O spec avança o relógio do navegador (`page.clock`) em
 * vez de esperar 60 s de verdade: a releitura compara com `Date.now()`.
 */
const ACTIVE_FEATURES_TTL_MS = 60_000;

interface TenantAddonRow {
  addonId: string;
  code: string;
  name: string;
  addonStatus: string;
  isActiveForTenant: boolean;
  entitlementKeys: string[];
}

async function tenantAddonWith(
  superAdminApi: APIRequestContext,
  tenantId: string,
  key: string,
): Promise<TenantAddonRow> {
  const res = await superAdminApi.get(`/api/super-admin/tenants/${tenantId}/addons`);
  await assertOk(res, 'GET /api/super-admin/tenants/{id}/addons');
  const addon = (await readJson<TenantAddonRow[]>(res)).find(
    (a) => a.addonStatus === 'Active' && a.entitlementKeys.includes(key),
  );
  if (!addon) throw new Error(`o catálogo do e2e não tem add-on ativo com ${key} (AddonsSeeder)`);
  return addon;
}

async function toggleTenantAddon(
  superAdminApi: APIRequestContext,
  input: { tenantId: string; addonId: string; action: 'activate' | 'deactivate'; stepUpToken: string },
): Promise<void> {
  const res = await superAdminApi.post(
    `/api/super-admin/tenants/${input.tenantId}/addons/${input.addonId}/${input.action}`,
    {
      data: { reason: `E2E: ${input.action} do add-on pela ficha da empresa` },
      headers: { [STEP_UP_HEADER]: input.stepUpToken },
    },
  );
  await assertOk(res, `POST /api/super-admin/tenants/{id}/addons/{addonId}/${input.action}`);
}

/** Recusa do `[RequiresEntitlement]`: 403 `Entitlement.NotIncludedInPlan` com a frase do plano. */
async function expectNotIncludedInPlan(
  res: Pick<APIResponse, 'status' | 'json'>,
  label: string,
): Promise<void> {
  expect(res.status(), label).toBe(403);
  expect(await apiErrorCodes(res), label).toContain('Entitlement.NotIncludedInPlan');
  const body = (await res.json()) as { errors?: Array<{ description: string }> };
  expect(body.errors?.[0]?.description, label).toBe(
    `Funcionalidade '${AI_CONVERSATIONS_KEY}' não está incluída no seu plano. Faça upgrade para liberar.`,
  );
}

async function expectModuleBlocked(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/app\/billing\/blocked\?/, { timeout: 30_000 });
  await expect(page.getByTestId('module-blocked-title')).toHaveText(
    `${AI_CONVERSATIONS_NAME} não está disponível`,
  );
  await expect(page.getByTestId('module-blocked-feature-key')).toContainText(AI_CONVERSATIONS_KEY);
}

test.describe('Fluxo 16.2 — Planos e assinatura (tenant view)', () => {
  test('@flow tela "meu plano" carrega autenticada', async ({ authPage, authApi }) => {
    await apiCompleteOnboarding(authApi);
    await smokeRoute(authPage, '/app/billing/my-plan', { ready: 'my-plan-page' });
  });

  test('@flow tela de comparação de planos carrega autenticada', async ({ authPage, authApi }) => {
    await apiCompleteOnboarding(authApi);
    await smokeRoute(authPage, '/app/billing/plans', { ready: 'plans-comparison-page' });
  });

  test('@flow GET /api/billing/plans devolve catalogo publico', async ({ authApi }) => {
    const res = await authApi.get('/api/billing/plans');
    await assertOk(res, 'GET /api/billing/plans');
    const arr = await readJson<Array<{ code: string }>>(res);
    expect(Array.isArray(arr)).toBe(true);
    expect(arr.length).toBeGreaterThanOrEqual(1);
    expect(arr[0]!.code).toBeTruthy();
  });
});

superAdminTest.describe('Fluxo 16.2 — Planos (SuperAdmin CRUD)', () => {
  superAdminTest('@flow GET /api/super-admin/plans lista catalogo', async ({ superAdminApi }) => {
    const res = await superAdminApi.get('/api/super-admin/plans');
    await assertOk(res, 'GET /api/super-admin/plans');
    const arr = await unwrapList<{ code: string }>(res);
    expect(arr.length, 'seed do back deve ter ao menos 1 plano').toBeGreaterThanOrEqual(1);
  });
});

superAdminTest.describe('Fluxo 16.2 — Add-on pela ficha vale sem sair e entrar (PLANO-PERFORMANCE E1)', () => {
  superAdminTest(
    'E1 @flow add-on ligado e desligado na empresa A pelo Super Admin vale no servidor na chamada seguinte e na tela da função na navegação seguinte, sem recarregar; a empresa B não muda (CF-04, CE-08)',
    async ({ superAdminApi, page }) => {
      superAdminTest.setTimeout(300_000);
      const companyA = await signupCompany();
      const companyB = await signupCompany();
      const apiA = await createBearerApiContext(companyA.accessToken);
      const apiB = await createBearerApiContext(companyB.accessToken);
      try {
        await apiCompleteOnboarding(apiA);
        await apiCompleteOnboarding(apiB);
        const addon = await tenantAddonWith(superAdminApi, companyA.tenantId, AI_CONVERSATIONS_KEY);
        expect(addon.isActiveForTenant, 'empresa nova nasce sem o add-on').toBe(false);

        // Os três pedidos de confirmação saem antes de abrir a tela: cada um
        // reserva um código do app autenticador e pode esperar o período
        // seguinte, e o relógio do navegador corre de verdade entre os passos.
        const activateB = await superAdminStepUp(superAdminApi, 'tenant.addon.activate');
        const activateA = await superAdminStepUp(superAdminApi, 'tenant.addon.activate');
        const deactivateA = await superAdminStepUp(superAdminApi, 'tenant.addon.deactivate');

        // B fica com o add-on do começo ao fim: nada feito em A pode mudá-la.
        await toggleTenantAddon(superAdminApi, {
          tenantId: companyB.tenantId,
          addonId: addon.addonId,
          action: 'activate',
          stepUpToken: activateB,
        });
        await assertOk(await apiB.get(AI_CONVERSATIONS_PROBE), 'B com o add-on');

        // A sem o add-on: o servidor recusa e a tela da função leva ao bloqueio.
        await expectNotIncludedInPlan(await apiA.get(AI_CONVERSATIONS_PROBE), 'A antes de ligar');
        await addSessionToContext(page.context(), companyA.refreshToken);
        await page.clock.install();
        await page.goto(AI_CONVERSATIONS_ROUTE);
        await expectModuleBlocked(page);
        // Marca da página: some se qualquer passo seguinte recarregar.
        await markPageLoad(page);

        // CF-04: liga em A. O servidor responde pela troca na chamada seguinte.
        await toggleTenantAddon(superAdminApi, {
          tenantId: companyA.tenantId,
          addonId: addon.addonId,
          action: 'activate',
          stepUpToken: activateA,
        });
        await assertOk(await apiA.get(AI_CONVERSATIONS_PROBE), 'A logo depois de ligar');
        await assertOk(await apiB.get(AI_CONVERSATIONS_PROBE), 'B depois de ligar em A');

        // Passados 60 s da leitura, a tela da função abre na navegação seguinte,
        // pelo menu, que já mostrava o item.
        await page.clock.fastForward(ACTIVE_FEATURES_TTL_MS + 1_000);
        await clickNavSub(page, 'Conversas', AI_CONVERSATIONS_ROUTE);
        await expect(page).toHaveURL(new RegExp(`${AI_CONVERSATIONS_ROUTE}$`), { timeout: 30_000 });
        await expect(page.getByTestId('ci-empty')).toBeVisible({ timeout: 30_000 });

        // CE-08: desliga em A. Antes da releitura das funções, a tela ainda
        // abre, mas o uso é recusado pelo servidor na chamada seguinte.
        await toggleTenantAddon(superAdminApi, {
          tenantId: companyA.tenantId,
          addonId: addon.addonId,
          action: 'deactivate',
          stepUpToken: deactivateA,
        });
        await expectNotIncludedInPlan(await apiA.get(AI_CONVERSATIONS_PROBE), 'A logo depois de desligar');
        await assertOk(await apiB.get(AI_CONVERSATIONS_PROBE), 'B depois de desligar em A');

        await clickNavSub(page, 'Painel', '/app/dashboard');
        await expect(page).toHaveURL(/\/app\/dashboard$/, { timeout: 30_000 });
        const refusedList = page.waitForResponse(
          (r) =>
            /\/api\/conversation-intelligence\/extractions(\?|$)/.test(r.url()) && r.request().method() === 'GET',
        );
        await clickNavSub(page, 'Conversas', AI_CONVERSATIONS_ROUTE);
        await expectNotIncludedInPlan(await refusedList, 'a lista da tela antes da releitura');
        await expect(page.getByTestId('ci-error')).toBeVisible({ timeout: 30_000 });

        // Depois de 60 s, a navegação seguinte relê as funções; a próxima
        // abertura da tela leva ao bloqueio, com o item ainda no menu.
        await page.clock.fastForward(ACTIVE_FEATURES_TTL_MS + 1_000);
        const reread = page.waitForResponse(
          (r) => r.url().includes('/api/me/features') && r.request().method() === 'GET',
        );
        await clickNavSub(page, 'Painel', '/app/dashboard');
        await expect(page).toHaveURL(/\/app\/dashboard$/, { timeout: 30_000 });
        expect((await reread).ok(), 'releitura das funções').toBe(true);
        await clickNavSub(page, 'Conversas', AI_CONVERSATIONS_ROUTE);
        await expectModuleBlocked(page);
        await expect(page.getByTestId(`nav-sub-${AI_CONVERSATIONS_ROUTE}`), 'o menu não filtra por plano').toHaveCount(1);

        expect(await pageWasNotReloaded(page), 'nenhum passo recarregou a página').toBe(true);

        // B segue com o add-on.
        await assertOk(await apiB.get(AI_CONVERSATIONS_PROBE), 'B no fim');
        const addonB = await tenantAddonWith(superAdminApi, companyB.tenantId, AI_CONVERSATIONS_KEY);
        expect(addonB.isActiveForTenant, 'add-on de B continua ativo').toBe(true);
      } finally {
        await apiA.dispose();
        await apiB.dispose();
      }
    },
  );
});
