import { expect, twoTenantsTest as test } from '../../fixtures/two-tenants.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import {
  apiCompleteMarginParty,
  getMarginEvents,
  marginCells,
  marginGroupKeys,
  openMarginReport,
  openProfitabilityFromReport,
  setupMarginCompany,
} from '../../helpers/margin-report';
import { assertOk, readJson } from '../../helpers/response';
import { openSessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo completo 43 — margem estimada e margem real
 *
 * E9 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§8 itens 1 a 3, PO-F,
 * Etapa 382): orçamento -> festa -> despesa, comissão, gorjeta e material ->
 * relatório -> aba Rentabilidade. Os agrupamentos estão no 12.6.
 * Sem diagrama `.mmd`: a tela é a do `negocio-12.6`.
 */
test.describe('Fluxo completo 43 — margem estimada e margem real', () => {
  test('E9 @flow a margem real do relatório é a mesma da aba Rentabilidade, e a festa da empresa B não aparece', async ({
    apiA,
    apiB,
    tenantA,
    tenantB,
    browser,
  }) => {
    test.setTimeout(240_000);
    await apiCompleteOnboarding(apiA);
    const companyA = await setupMarginCompany(apiA, tenantA.tenantId);
    // 1.000 - 250 - 40 - 60 = 650; menos 80, menos 50 (300 de comissão contra 250),
    // mais 94 (gorjeta sem o imposto) e menos 20 (10 bexigas).
    const party = await apiCompleteMarginParty(
      apiA,
      companyA,
      { activityIds: [companyA.workshopId], daysAhead: 10 },
      { expense: 80, commission: 300, tip: 100, extraUsed: 10 },
    );
    const companyB = await setupMarginCompany(apiB, tenantB.tenantId);
    const theirs = await apiCompleteMarginParty(
      apiB,
      companyB,
      { activityIds: [companyB.workshopId], daysAhead: 10 },
      { extraUsed: 0 },
    );

    const view = await openSessionPage(browser, tenantA);
    const { page } = view;
    try {
      await openMarginReport(page);
      const numbers = ['1', 'R$ 1.100,00', 'R$ 650,00 · 65,0%', 'R$ 594,00 · 54,0%', '-R$ 56,00'];
      expect(await marginGroupKeys(page)).toEqual(['none']);
      await expect(marginCells(page, 'none')).toHaveText(['Sem pacote', ...numbers]);
      await expect(marginCells(page, 'total')).toHaveText(['Total', ...numbers]);
      await expect(page.getByTestId('margin-report-footer')).toContainText(
        'Festas sem estimativa: 0. Festas com conta parcial: 0.',
      );

      await page.getByTestId('margin-group-toggle-none').click();
      const row = page.getByTestId(`margin-event-${party.eventId}`);
      await expect(row).toContainText('R$ 594,00');
      await expect(row).toContainText('R$ 650,00');
      await expect(page.getByTestId(`margin-event-${theirs.eventId}`)).toHaveCount(0);

      await openProfitabilityFromReport(page, party.eventId);
      await expect(page.getByTestId('profitability-frozen')).toContainText('R$ 650,00');
      await expect(page.getByTestId('profitability-line-Expense')).toContainText('− R$ 80,00');
      await expect(page.getByTestId('profitability-line-Commission')).toContainText('− R$ 50,00');
      await expect(page.getByTestId('profitability-line-Adjustment')).toContainText('+ R$ 100,00');
      await expect(page.getByTestId('profitability-line-Tax')).toContainText('− R$ 6,00');
      await expect(page.getByTestId('profitability-line-ConsumptionVariance')).toContainText('− R$ 20,00');
      await expect(page.getByTestId('profitability-real')).toContainText('R$ 594,00');
      await expect(page.getByTestId('profitability-real')).toContainText('54,0%');
      await expect(page.getByTestId('profitability-partial')).toHaveCount(0);
    } finally {
      await view.context.close();
    }

    const listed = async (api: typeof apiA): Promise<string[]> => {
      const res = await getMarginEvents(api, 'none');
      await assertOk(res, 'GET /api/reports/margins/events');
      return (await readJson<{ items: Array<{ eventId: string }> }>(res)).items.map((e) => e.eventId);
    };
    expect(await listed(apiA)).toEqual([party.eventId]);
    expect(await listed(apiB)).toEqual([theirs.eventId]);
  });
});
