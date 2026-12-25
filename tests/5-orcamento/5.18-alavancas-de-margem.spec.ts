import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import { apiCompleteOnboarding, apiCreateActivity } from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  publicAcceptBody,
} from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiGetBudgetPricing,
  apiListClientEvents,
  applyMarginLever,
  LEVERS_BY_EFFECT,
  marginLever,
  openBudgetForm,
  openEventCost,
  openMarginLevers,
  openPublicBudget,
  percentDiscount,
  postMarginLevers,
  postPreview,
  previewBody,
  readMarginLevers,
  saveBudgetForm,
  setupCostAndLimits,
  setupLeverBudget,
  summaryTotal,
  weeklySeries,
} from '../../helpers/budget-pricing';
import { expectMaskedMoney } from '../../helpers/catalog-pricing';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { loginAsRole, loginWithoutPermissions, withSessionPage } from '../../helpers/setup-flows';
import { apiErrors } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 5.18 — Alavancas de margem do orçamento
 * Diagrama: docs/fluxos/negocio-5.18-alavancas-de-margem.mmd
 *
 * E12, E51, E52 e E53 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§10,
 * PO-J, Etapa 384). A conta de cada número está na tabela do cenário 5.18, CF-01.
 */

test.describe('Fluxo 5.18 — Alavancas de margem do orçamento', () => {
  test.describe.configure({ timeout: 180_000 });

  // E12 — §10 regra 4; cenário 5.18, CF-01 e CF-02.
  test('E12 @flow aplicar uma alavanca muda só o formulário, e a mudança só vale depois de salvar', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { budget } = await setupLeverBudget(authApi);
    const margin = authPage.getByTestId('budget-cost-margin');

    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await expect(margin).toContainText('R$ 597,52');
    await expect(authPage.getByTestId('margin-levers-list'), 'só quando pedido').toHaveCount(0);
    await openMarginLevers(authPage);
    expect(await readMarginLevers(authPage)).toEqual([
      { id: 'removeDiscount', margin: 'margem +R$ 105,28', total: 'total do cliente +R$ 112,00' },
      { id: 'oneLessPerson', margin: 'margem +R$ 100,00', total: 'total do cliente R$ 0,00' },
      { id: 'billOneMorePerson', margin: 'margem +R$ 67,68', total: 'total do cliente +R$ 72,00' },
      { id: 'chargeSuggestedDisplacement', margin: 'margem +R$ 50,76', total: 'total do cliente +R$ 54,00' },
      { id: 'chargePersonAtCost', margin: 'margem +R$ 16,92', total: 'total do cliente +R$ 18,00' },
    ]);
    await expect(authPage.getByTestId('margin-levers-per-party')).toHaveCount(0);

    await applyMarginLever(authPage, 'removeDiscount');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.120,00');
    await expect(margin).toContainText('R$ 702,80');
    await expect(authPage.getByTestId('margin-levers-outdated')).toContainText('O formulário mudou depois deste cálculo.');
    await expect(marginLever(authPage, 'oneLessPerson').getByTestId('margin-lever-apply')).toBeDisabled();
    expect(await apiGetBudgetPricing(authApi, budget.id), 'aplicar não salva').toMatchObject({
      total: 1008,
      discountApplied: 112,
    });

    // Sair sem salvar perde a mudança.
    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await openMarginLevers(authPage);
    await applyMarginLever(authPage, 'removeDiscount');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.120,00');
    await saveBudgetForm(authPage, budget.id);
    expect(await apiGetBudgetPricing(authApi, budget.id)).toMatchObject({ total: 1120, discountApplied: 0 });
  });

  // E51 — §10 back 1 e regra 4.
  test('E51 @flow com desconto percentual, a alavanca aplicada e salva dá a margem e o total prometidos, na proposta do cliente e no evento aceito', async ({
    authApi,
    authPage,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { budget } = await setupLeverBudget(authApi);

    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await openMarginLevers(authPage);
    // 80,00 a mais da equipe, menos os 10% de desconto: +72,00 no total e +67,68 na margem de 597,52.
    const lever = marginLever(authPage, 'billOneMorePerson');
    await expect(lever.getByTestId('margin-lever-margin-effect')).toHaveText('margem +R$ 67,68');
    await expect(lever.getByTestId('margin-lever-total-effect')).toHaveText('total do cliente +R$ 72,00');
    await applyMarginLever(authPage, 'billOneMorePerson');
    await expect(authPage.getByTestId('budget-form-billedTeamSize')).toHaveValue('2');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.080,00');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 665,20');
    await saveBudgetForm(authPage, budget.id);
    await openBudgetForm(authPage, budget.id, 'R$ 1.080,00');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 665,20');

    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);
    const publicPage = await openPublicBudget(browser, token);
    try {
      await expect(publicPage.getByTestId('public-budget-total')).toHaveText('R$ 1.080,00');
    } finally {
      await publicPage.context().close();
    }
    const publicApi = await createPublicApiContext();
    let eventId: string;
    try {
      ({ eventId } = await apiAcceptPublicBudget(publicApi, token, { ...publicAcceptBody(), address: null }));
    } finally {
      await publicApi.dispose();
    }
    expect((await apiListClientEvents(authApi, budget.clientId)).map((e) => e.total)).toEqual([1080]);
    await openEventCost(authPage, eventId);
    await expect(authPage.getByTestId('event-cost-margin')).toContainText('R$ 665,20');
  });

  // E51 — §10 regra 5; cenário 5.18, CE-06.
  test('E51 @flow na série a alavanca mostra os valores de uma festa, e é o que cada data ganha', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(
      authApi,
      { activityIds: [activity.id], teamSize: 1, eventDate, recurrence: weeklySeries(eventDate, 4) },
      percentDiscount(10),
    );

    await openBudgetForm(authPage, budget.id, 'R$ 3.600,00');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 696,00');
    await openMarginLevers(authPage);
    await expect(authPage.getByTestId('margin-levers-per-party')).toHaveText('Valores por festa');
    await expect(marginLever(authPage, 'removeDiscount')).toContainText('O cliente deixa de ter R$ 100,00 de desconto.');
    expect(await readMarginLevers(authPage)).toEqual([
      { id: 'removeDiscount', margin: 'margem +R$ 94,00', total: 'total do cliente +R$ 100,00' },
    ]);

    await applyMarginLever(authPage, 'removeDiscount');
    await expect(summaryTotal(authPage), 'as 4 datas').toHaveText('R$ 4.000,00');
    await expect(authPage.getByTestId('budget-cost-margin'), 'uma data').toContainText('R$ 790,00');
    await saveBudgetForm(authPage, budget.id);
    expect((await apiGetBudgetPricing(authApi, budget.id)).total).toBe(4000);
  });

  // E52 — §10 back 2 e "Front"; cenário 5.18, CF-05.
  test('E52 @flow a alavanca do deslocamento desmarca "Deslocamento incluso" e cobra o sugerido', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { budget } = await setupLeverBudget(authApi, 'Deslocamento da cidade', {});
    const included = authPage.getByTestId('budget-form-displacementIncluded').getByRole('checkbox');

    await openBudgetForm(authPage, budget.id, 'R$ 1.120,00');
    await included.check();
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.080,00');
    await openMarginLevers(authPage);
    const lever = marginLever(authPage, 'chargeSuggestedDisplacement');
    await expect(lever).toContainText('Cobrar o deslocamento sugerido');
    await expect(lever).toContainText('Deslocamento: de R$ 0,00 para R$ 100,00, pela regra Deslocamento da cidade.');
    await expect(lever.getByTestId('margin-lever-margin-effect')).toHaveText('margem +R$ 94,00');
    await expect(lever.getByTestId('margin-lever-total-effect')).toHaveText('total do cliente +R$ 100,00');

    await applyMarginLever(authPage, 'chargeSuggestedDisplacement');
    await expect(included).not.toBeChecked();
    await expectMaskedMoney(authPage.getByTestId('budget-form-displacementFee'), '100,00');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.180,00');
    await saveBudgetForm(authPage, budget.id);
    expect(await apiGetBudgetPricing(authApi, budget.id)).toMatchObject({ displacementFee: 100, total: 1180 });
  });

  // E52 — §10 back 2 (sem `displacement.read`); cenário 5.18, CE-11.
  test('E52 @flow o Financeiro não recebe a alavanca do deslocamento, na tela nem pela API', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { budget, composition } = await setupLeverBudget(authApi);
    const withoutDisplacement = LEVERS_BY_EFFECT.filter((id) => id !== 'chargeSuggestedDisplacement');

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, financial, async (page) => {
      const res = await postMarginLevers(financial.api, composition);
      await assertOk(res, 'POST /api/budgets/margin-levers');
      expect((await readJson<{ levers: Array<{ id: string }> }>(res)).levers.map((l) => l.id)).toEqual(withoutDisplacement);

      await openBudgetForm(page, budget.id, 'R$ 1.008,00');
      await openMarginLevers(page);
      expect((await readMarginLevers(page)).map((l) => l.id)).toEqual(withoutDisplacement);
      await expect(page.getByTestId('budget-form-save'), 'ele só consulta').toBeDisabled();
    });
  });

  // E53 — §10 regra 1; cenário 5.18, CE-03.
  test('E53 @flow sem pricing.viewmargin não há alavancas na tela e o pedido dá 403, como sem budgets.read', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { budget, composition } = await setupLeverBudget(authApi);
    expect((await postMarginLevers(authApi, composition)).status(), 'o Dono recebe').toBe(200);

    const withoutMargin = await loginWithoutPermissions(tenant.tenantId, ['pricing.viewmargin']);
    await withSessionPage(browser, withoutMargin, async (page) => {
      await openBudgetForm(page, budget.id, 'R$ 1.008,00');
      await expect(page.getByTestId('budget-cost-card')).toHaveCount(0);
      await expect(page.getByTestId('margin-levers-panel')).toHaveCount(0);
      const refused = await postMarginLevers(withoutMargin.api, composition);
      expect(refused.status()).toBe(403);
      expect(await apiErrorCodes(refused)).toEqual(['Auth.PermissionDenied']);
    });

    const withoutBudgets = await loginWithoutPermissions(tenant.tenantId, ['budgets.read']);
    try {
      const refused = await postMarginLevers(withoutBudgets.api, composition);
      expect(refused.status()).toBe(403);
      expect(await apiErrorCodes(refused)).toEqual(['Auth.PermissionDenied']);
    } finally {
      await withoutBudgets.api.dispose();
    }
  });
});

// E53 — §10 regra 2; cenário 5.18, CE-05.
twoTenantsTest(
  'E53 @flow Fluxo 5.18 — atividade da empresa B na composição é recusada na A como na prévia',
  async ({ apiA, apiB }) => {
    await setupCostAndLimits(apiA);
    const mine = await apiCreateActivity(apiA, { price: 50 });
    const theirs = await apiCreateActivity(apiB, { price: 50 });

    expect((await postMarginLevers(apiA, previewBody({ activityIds: [mine.id] }))).status()).toBe(200);
    const composition = previewBody({ activityIds: [mine.id, theirs.id] });
    const refused = await postMarginLevers(apiA, composition);
    expect(refused.status()).toBe(400);
    const errors = await apiErrors(refused);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.description).toContain('não existe ou não pertence ao tenant.');
    expect(errors, 'a mesma recusa da prévia').toEqual(await apiErrors(await postPreview(apiA, composition)));
    expect(await refused.text(), 'não revela nada da outra empresa').not.toContain(theirs.name);
  },
);
