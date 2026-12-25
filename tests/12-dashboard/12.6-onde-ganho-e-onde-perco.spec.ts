import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateActivity, apiCreatePackage } from '../../helpers/api-entities';
import { apiCloseParty } from '../../helpers/budget-pricing';
import { completeEventInThePastDirect, execSql } from '../../helpers/db-helper';
import {
  apiCompleteMarginParty,
  getMarginEvents,
  getMargins,
  MARGIN_REPORT_ROUTE,
  marginCells,
  marginGroupKeys,
  openMarginReport,
  openProfitability,
  setupMarginCompany,
  VENUE_16_KM,
  VENUE_3_KM,
} from '../../helpers/margin-report';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { loginWithoutPermissions, withSessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo: 12.6 — Onde ganho e onde perco
 * Diagrama: docs/fluxos/negocio-12.6-onde-ganho-e-onde-perco.mmd
 *
 * E10 e E45 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§8, PO-F, Etapa
 * 382). A margem real igual à da aba Rentabilidade e o isolamento entre empresas
 * (E9) estão em `fluxos-completos/43-margem-estimada-e-real.spec.ts`.
 */

test.describe('Fluxo 12.6 — Onde ganho e onde perco', () => {
  test.describe.configure({ timeout: 240_000 });

  // E45 — §8 back 3, 4 e 6; cenário 12.6, CF-01, CF-02, CE-04 e CE-05.
  test('E45 @flow pacote, tamanho e distância reagrupam as mesmas festas com o mesmo total; a festa sem estimativa fica fora e é contada, a sem conferência é parcial, e a gorjeta estornada não conta', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    await apiCompleteOnboarding(authApi);
    const company = await setupMarginCompany(authApi, tenant.tenantId);
    const suffix = uniqueSuffix();
    // O estoque só enxerga o material das atividades avulsas: a do pacote não gasta nada, e as bexigas vêm do kit.
    const dance = await apiCreateActivity(authApi, { price: 50 });
    const pack = (name: string, fixedPricePerChild: number) =>
      apiCreatePackage(authApi, {
        name: `${name} ${suffix}`,
        activityIds: [dance.id],
        pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild },
      });
    const essential = await pack('Pacote Essencial', 40);
    const complete = await pack('Pacote Completo', 70);

    // 600 - 250 - 24 - 36 = 290, e nada além do previsto: a gorjeta voltou para o cliente.
    const reversedTip = await apiCompleteMarginParty(
      authApi,
      company,
      { activityIds: [company.balloonKitId], packageId: essential.id, childrenCount: 12, address: VENUE_3_KM, daysAhead: 10 },
      { tip: 100, tipReversed: true, extraUsed: 0 },
    );
    // 2.400 - 250 - 60 - 144 = 1.946; mais 100 de gorjeta, menos 6 de imposto e 20 de bexigas.
    await apiCompleteMarginParty(
      authApi,
      company,
      { activityIds: [company.balloonKitId], packageId: complete.id, childrenCount: 30, address: VENUE_16_KM, daysAhead: 13 },
      { tip: 100, extraUsed: 10 },
    );
    // 1.600 - 250 - 40 - 96 = 1.214; menos 120 de despesa. Sem conferência e sem ponto no mapa.
    const notReviewed = await apiCompleteMarginParty(
      authApi,
      company,
      { activityIds: [company.balloonKitId], packageId: complete.id, childrenCount: 20, daysAhead: 16 },
      { expense: 120 },
    );
    // Todo aceite congela a estimativa: a festa sem ela só existe tirando a linha do banco.
    const unfrozen = await apiCloseParty(authApi, { activityIds: [company.workshopId], eventDate: tenantDayPlus(19) });
    completeEventInThePastDirect(unfrozen.eventId, 20);
    execSql(`DELETE FROM "EventCostSnapshots" WHERE "EventId" = '${unfrozen.eventId}';`);

    const total = ['Total', '3', 'R$ 4.700,00', 'R$ 3.450,00 · 75,0%', 'R$ 3.404,00 · 72,4%', '-R$ 46,00'];
    const expectSameTotal = async (): Promise<void> => {
      await expect(marginCells(authPage, 'total')).toHaveText(total);
      await expect(authPage.getByTestId('margin-report-footer')).toContainText(
        'Festas sem estimativa: 1. Festas com conta parcial: 1.',
      );
    };

    await openMarginReport(authPage);
    await expectSameTotal();
    expect(await marginGroupKeys(authPage), 'sem a linha "Sem pacote" da festa sem estimativa').toEqual([
      complete.id,
      essential.id,
    ]);
    await expect(marginCells(authPage, complete.id)).toHaveText([
      new RegExp(`^\\s*Pacote Completo ${suffix}\\s*1 festa com conta parcial\\s*$`),
      '2',
      'R$ 4.100,00',
      'R$ 3.160,00 · 79,0%',
      'R$ 3.114,00 · 76,0%',
      '-R$ 46,00',
    ]);
    await expect(marginCells(authPage, essential.id)).toHaveText([
      `Pacote Essencial ${suffix}`,
      '1',
      'R$ 600,00',
      'R$ 290,00 · 48,3%',
      'R$ 290,00 · 48,3%',
      'R$ 0,00',
    ]);

    await authPage.getByTestId(`margin-group-toggle-${complete.id}`).click();
    await expect(authPage.getByTestId(`margin-event-partial-${notReviewed.eventId}`)).toHaveText('Conta parcial');
    await expect(authPage.locator('[data-testid^="margin-event-partial-"]')).toHaveCount(1);

    await authPage.getByTestId('margin-report-group-by-size').click();
    await expect(authPage.getByTestId('margin-group-upTo15')).toBeVisible();
    await expectSameTotal();
    expect(await marginGroupKeys(authPage)).toEqual(['upTo15', '16to25', '26to40']);
    await expect(marginCells(authPage, 'upTo15')).toHaveText([
      'Até 15 crianças',
      '1',
      'R$ 600,00',
      'R$ 290,00 · 48,3%',
      'R$ 290,00 · 48,3%',
      'R$ 0,00',
    ]);
    await expect(marginCells(authPage, '16to25')).toHaveText([
      /16 a 25 crianças/,
      '1',
      'R$ 1.600,00',
      'R$ 1.214,00 · 75,9%',
      'R$ 1.094,00 · 68,4%',
      '-R$ 120,00',
    ]);
    await expect(marginCells(authPage, '26to40')).toHaveText([
      '26 a 40 crianças',
      '1',
      'R$ 2.500,00',
      'R$ 1.946,00 · 81,1%',
      'R$ 2.020,00 · 80,8%',
      '+R$ 74,00',
    ]);

    await authPage.getByTestId('margin-report-group-by-distance').click();
    await expect(authPage.getByTestId('margin-group-upTo10')).toBeVisible();
    await expectSameTotal();
    expect(await marginGroupKeys(authPage)).toEqual(['upTo10', '10to25', 'noLocation']);
    await expect(marginCells(authPage, 'upTo10')).toContainText(['Até 10 km', '1', 'R$ 600,00']);
    await expect(marginCells(authPage, '10to25')).toContainText(['10 a 25 km', '1', 'R$ 2.500,00']);
    await expect(marginCells(authPage, 'noLocation')).toContainText(['Sem localização', '1', 'R$ 1.600,00']);

    await openProfitability(authPage, reversedTip.eventId);
    await expect(authPage.getByTestId('profitability-real')).toContainText('R$ 290,00');
    await expect(authPage.getByTestId('profitability-bridge')).not.toContainText('Gorjeta');
  });

  // E10 — §8 regra 4; cenário 12.6, CE-06.
  for (const { missing, opensReports } of [
    { missing: 'pricing.viewmargin', opensReports: true },
    { missing: 'reports.read', opensReports: false },
  ]) {
    test(`E10 @flow sem ${missing} o link do relatório de margem não aparece, o endereço dá acesso negado e a API responde 403`, async ({
      authApi,
      authPage,
      tenant,
      browser,
    }) => {
      await apiCompleteOnboarding(authApi);
      await authPage.goto('/app/finance/reports');
      await expect(authPage.getByTestId('reports-link-margins'), 'o Dono vê').toBeVisible({ timeout: 45_000 });

      const session = await loginWithoutPermissions(tenant.tenantId, [missing]);
      await withSessionPage(browser, session, async (page) => {
        await page.goto('/app/finance/reports');
        if (opensReports) {
          await expect(page.getByTestId('reports-link-monthly-expenses')).toBeVisible({ timeout: 45_000 });
        } else {
          await expect(page).toHaveURL(/\/auth\/403/, { timeout: 45_000 });
        }
        await expect(page.getByTestId('reports-link-margins')).toHaveCount(0);

        await page.goto(MARGIN_REPORT_ROUTE);
        await expect(page).toHaveURL(/\/auth\/403/, { timeout: 45_000 });
        await expect(page.getByTestId('margin-report-page')).toHaveCount(0);

        for (const refused of [await getMargins(session.api), await getMarginEvents(session.api, 'none')]) {
          expect(refused.status()).toBe(403);
          expect(await apiErrorCodes(refused)).toEqual(['Auth.PermissionDenied']);
        }
      });
      expect((await getMargins(authApi)).status(), 'o Dono consulta').toBe(200);
    });
  }
});
