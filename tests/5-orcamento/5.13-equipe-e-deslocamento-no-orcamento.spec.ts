import { APIRequestContext } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiCreatePackage,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiGetEvent,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from '../../helpers/api-event-flow';
import {
  apiCreateFlatDisplacementRule,
  apiCreatePricedBudget,
  apiCreateTeamLevels,
  apiGetBudgetPricing,
  openBudgetForm,
  openPublicBudget,
  postPreview,
  previewBody,
  saveBudgetForm,
  setupPartyDistance,
  summaryTotal,
} from '../../helpers/budget-pricing';
import { expectMaskedMoney, pickRemoteOption } from '../../helpers/catalog-pricing';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo: 5.13 — Equipe e deslocamento no orçamento
 * Diagrama: docs/fluxos/negocio-5.13-equipe-e-deslocamento-no-orcamento.mmd
 *
 * E1, E2, E3 e E23 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§3, PO-A,
 * Etapa 377).
 */

const TEAM_PRICE_KEY = 'FINANCIAL_TEAM_PRICE_PER_COLLABORATOR';

test.describe('Fluxo 5.13 — Equipe e deslocamento no orçamento', () => {
  test.describe.configure({ timeout: 180_000 });

  test('E1 @flow pacote com pessoas inclusas cobra só as pessoas à parte, a proposta mostra a equipe inteira e o evento nasce com a equipe da festa e a receita das cobradas', async ({
    authApi,
    authPage,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    await apiSetSettingParameter(authApi, TEAM_PRICE_KEY, 150);
    await apiCreateTeamLevels(authApi);
    const clientName = `Cliente Equipe ${uniqueSuffix()}`;
    const client = await apiCreateClient(authApi, { name: clientName });
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const pack = await apiCreatePackage(authApi, {
      activityIds: [activity.id],
      includedCollaborators: 2,
      pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild: 50 },
    });

    // CF-01 e CF-02 — o valor padrão já vem, e "Cobradas à parte" segue o pacote sozinho.
    await authPage.goto('/app/budgets/quick');
    await expect(authPage.getByTestId('budget-form-page')).toBeVisible({ timeout: 45_000 });
    await expectMaskedMoney(authPage.getByTestId('budget-form-teamPrice'), '150,00');
    await pickRemoteOption(authPage, 'budget-form-clientId', clientName, client.id);
    await authPage.getByTestId('budget-form-eventDate').fill(tenantDayPlus(30));
    await authPage.getByTestId('budget-form-eventStartTime').fill('14:00');
    await authPage.getByTestId('budget-form-eventEndTime').fill('18:00');
    await authPage.getByTestId('budget-form-eventLocation').fill('Salão de festas E2E');
    await authPage.getByTestId('budget-form-childrenCount').fill('20');
    await authPage.getByTestId('budget-form-packageId').click();
    await authPage.getByTestId(`budget-form-package-option-${pack.id}`).click();
    await authPage.getByTestId('budget-form-teamSize').fill('3');

    await expect(authPage.getByTestId('budget-form-billedTeamSize')).toHaveValue('1', { timeout: 30_000 });
    await expect(authPage.getByTestId('budget-form-package-included')).toHaveText('O pacote inclui 2 pessoas');
    await expect(authPage.getByTestId('budget-summary-team')).toHaveText('R$ 150,00');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.150,00');
    await expect(authPage.getByTestId('budget-cost-term-Team'), 'o custo conta as 3 pessoas').toHaveText('R$ 350,00');
    await expect(authPage.getByTestId('budget-cost-team-composition')).toHaveText(
      '1 líder (Pleno, R$ 150,00) + 2 x Júnior (R$ 100,00)',
    );

    const created = authPage.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/budgets'),
    );
    await authPage.getByTestId('budget-form-save').click();
    const createdRes = await created;
    expect(createdRes.status(), 'POST /api/budgets').toBe(201);
    const budgetId = ((await createdRes.json()) as { data: { id: string } }).data.id;
    expect(await apiGetBudgetPricing(authApi, budgetId)).toMatchObject({
      teamSize: 3,
      billedTeamSize: 1,
      teamCost: 150,
      total: 1150,
    });

    // CF-07 — o cliente lê a equipe inteira e paga uma pessoa.
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budgetId)).publicUrl);
    const publicPage = await openPublicBudget(browser, token);
    try {
      await expect(publicPage.getByTestId('public-budget-team')).toHaveText('3 profissionais (2 inclusos no pacote)');
      await expect(publicPage.getByTestId('public-budget-team-cost-label')).toHaveText('Profissionais adicionais (1)');
      await expect(publicPage.getByTestId('public-budget-total')).toHaveText('R$ 1.150,00');
    } finally {
      await publicPage.context().close();
    }

    const publicApi = await createPublicApiContext();
    try {
      const { eventId } = await apiAcceptPublicBudget(publicApi, token);
      const event = (await apiGetEvent(authApi, eventId)) as unknown as {
        teamSize: number;
        teamCost: number;
        total: number;
        pricingItems: Array<{ description: string; quantity: number; totalPrice: number }>;
      };
      expect(event).toMatchObject({ teamSize: 3, teamCost: 150, total: 1150 });
      expect(event.pricingItems).toContainEqual(
        expect.objectContaining({ description: 'Equipe cobrada à parte', quantity: 1, totalPrice: 150 }),
      );
    } finally {
      await publicApi.dispose();
    }
  });

  test('E2 @flow com o endereço da festa a sugestão de deslocamento aparece, e o valor só muda com "Usar"', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const address = await setupPartyDistance(authApi);
    await apiCreateFlatDisplacementRule(authApi, { name: 'Deslocamento da cidade', amount: 100, purpose: 'Charge' });
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id], address });

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    const suggestion = authPage.getByTestId('budget-form-displacement-suggestion');
    await expect(suggestion).toContainText('Sugerido: R$ 100,00 (32 km, regra Deslocamento da cidade)');
    await expectMaskedMoney(authPage.getByTestId('budget-form-displacementFee'), '0,00');
    await expect(summaryTotal(authPage), 'a sugestão não entra no total').toHaveText('R$ 1.000,00');

    const use = authPage.getByTestId('budget-form-displacement-suggestion-use');
    await use.click();
    await expectMaskedMoney(authPage.getByTestId('budget-form-displacementFee'), '100,00');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.100,00');
    await expect(use, 'aplicado, o "Usar" some').toHaveCount(0);

    expect((await apiGetBudgetPricing(authApi, budget.id)).displacementFee, 'nada foi salvo ainda').toBe(0);
    await saveBudgetForm(authPage, budget.id);
    expect(await apiGetBudgetPricing(authApi, budget.id)).toMatchObject({ displacementFee: 100, total: 1100 });
  });

  test('E3 @flow orçamento criado sem o campo novo cobra todas as pessoas e mantém o total de antes', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const pack = await apiCreatePackage(authApi, {
      activityIds: [activity.id],
      includedCollaborators: 2,
      pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild: 50 },
    });

    // Mesmo com pacote que inclui 2 pessoas, quem não manda o campo recebe o total de sempre (D18).
    const budget = await apiCreatePricedBudget(authApi, {
      activityIds: [],
      packageId: pack.id,
      teamSize: 3,
      teamPricePerCollaborator: 150,
    });
    expect(budget).toMatchObject({ teamSize: 3, billedTeamSize: 3, teamCost: 450, total: 1450 });

    await openBudgetForm(authPage, budget.id, 'R$ 1.450,00');
    await expect(authPage.getByTestId('budget-form-teamSize')).toHaveValue('3');
    await expect(authPage.getByTestId('budget-form-billedTeamSize')).toHaveValue('3');
    await expect(
      authPage.getByTestId('budget-form-billed-suggestion'),
      'o padrão do pacote é só sugestão no orçamento salvo',
    ).toContainText('Padrão pelo pacote: 1');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.450,00');
  });
});

twoTenantsTest.describe('Fluxo 5.13 — Isolamento e permissão', () => {
  twoTenantsTest.describe.configure({ timeout: 180_000 });

  twoTenantsTest(
    'E23 @flow valor padrão, níveis e regra de deslocamento da empresa B não aparecem na A, e o Financeiro não recebe a sugestão de deslocamento',
    async ({ apiA, apiB, tenantA, tenantB, browser }) => {
      await apiCompleteOnboarding(apiA);
      await apiCompleteOnboarding(apiB);

      // B tem tudo; A só tem a sede no mapa.
      const addressB = await setupPartyDistance(apiB);
      await apiSetSettingParameter(apiB, TEAM_PRICE_KEY, 150);
      await apiCreateTeamLevels(apiB);
      await apiCreateFlatDisplacementRule(apiB, { name: 'Regra da empresa B', amount: 100, purpose: 'Charge' });
      const addressA = await setupPartyDistance(apiA);

      const activityA = await apiCreateActivity(apiA, { price: 50 });
      const defaults = await apiA.get('/api/budgets/form-defaults');
      await assertOk(defaults, 'GET /api/budgets/form-defaults');
      expect(await readJson<{ teamPricePerCollaborator: number }>(defaults)).toEqual({ teamPricePerCollaborator: 0 });

      const budgetA = await apiCreatePricedBudget(apiA, { activityIds: [activityA.id], address: addressA });
      const ownerA = await openSessionPage(browser, tenantA);
      try {
        await openBudgetForm(ownerA.page, budgetA.id, 'R$ 1.000,00');
        await expect(ownerA.page.getByTestId('budget-form-displacement-suggestion')).toHaveText(
          'Sem sugestão: não há regra de cobrança de deslocamento ativa',
        );
        await expect(ownerA.page.getByTestId('budget-cost-unavailable')).toContainText('Equipe: não estimado');
        await expect(ownerA.page.getByTestId('budget-cost-team-composition')).toHaveCount(0);
        await expect(ownerA.page.getByTestId('budget-form-team-person-cost')).toHaveCount(0);

        await ownerA.page.goto('/app/budgets/quick');
        await expect(ownerA.page.getByTestId('budget-form-page')).toBeVisible({ timeout: 45_000 });
        await expectMaskedMoney(ownerA.page.getByTestId('budget-form-teamPrice'), '0,00');
      } finally {
        await ownerA.context.close();
      }

      // Na B, o Dono recebe a sugestão; o Financeiro (sem `displacement.read`), não.
      const activityB = await apiCreateActivity(apiB, { price: 50 });
      const budgetB = await apiCreatePricedBudget(apiB, { activityIds: [activityB.id], address: addressB });
      const composition = previewBody({ activityIds: [activityB.id], address: addressB });
      const suggestionFor = async (api: APIRequestContext) => {
        const res = await postPreview(api, composition);
        await assertOk(res, 'POST /api/budgets/pricing-preview');
        return (await readJson<{ displacementSuggestion: { state: string; fee: number | null; ruleName: string | null } }>(res))
          .displacementSuggestion;
      };
      expect(await suggestionFor(apiB)).toMatchObject({ state: 'Suggested', fee: 100 });

      const financial = await loginAsRole(tenantB.tenantId, 'Financial');
      const financialView = await openSessionPage(browser, financial.tokens);
      try {
        expect(await suggestionFor(financial.api)).toMatchObject({ state: 'NotApplicable', fee: null, ruleName: null });
        await openBudgetForm(financialView.page, budgetB.id, 'R$ 1.000,00');
        await expect(financialView.page.getByTestId('budget-form-teamSize')).toBeVisible();
        await expect(financialView.page.getByTestId('budget-form-billedTeamSize')).toBeVisible();
        await expect(financialView.page.getByTestId('budget-form-displacement-suggestion')).toHaveCount(0);
        await expect(financialView.page.getByTestId('budget-form-calculate-displacement')).toHaveCount(0);
      } finally {
        await financialView.context.close();
        await financial.api.dispose();
      }
    },
  );
});
