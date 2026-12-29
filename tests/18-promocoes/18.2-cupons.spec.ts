import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiSendBudget, extractTokenFromPublicUrl } from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiListClientEvents,
  openBudgetForm,
  openPublicBudget,
  summaryTotal,
} from '../../helpers/budget-pricing';
import { acceptOnThePublicPage, numericEventDate, shiftIso } from '../../helpers/event-date-check';
import {
  apiCreatePerson,
  apiCreatePromotion,
  apiIssueCoupon,
  applyCouponOnScreen,
  couponStatus,
  openCouponActions,
  openCouponRedemptions,
  openCoupons,
  promotionInput,
  setupPromotionCatalog,
} from '../../helpers/promotions';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { fakeCpf } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 18.2 — Cupons
 * Diagrama: docs/fluxos/negocio-18.2-cupons.mmd
 * Cenário: docs/cenarios-de-teste/18-promocoes/18.2-cupons.md (CF-08)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E87, revisão pós-entrega):
 * - §2.5, invariante 4 do cupom e regra 1 do resgate: prorrogar, pausar e cancelar o
 *   cupom reservado só barram reserva nova; a proposta mantém o desconto até o aceite.
 */

test.describe('Fluxo 18.2 — Cupons', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E87 @crud a coupon reserved by a budget is extended, paused and canceled; another budget is refused, and the proposal is accepted with the discount', async ({
    authApi,
    authPage,
    browser,
  }) => {
    test.setTimeout(300_000);
    const { activityId } = await setupPromotionCatalog(authApi);
    const cpf = fakeCpf();
    const client = await apiCreatePerson(authApi, { document: cpf });
    // Folga no limite por cliente: quem recusa o outro orçamento é o cupom.
    const promotionId = await apiCreatePromotion(
      authApi,
      promotionInput({ kind: 'Manual', benefit: { type: 'FixedAmount', amount: 150 }, maxPerClient: 5 }),
    );
    const validity = tenantDayPlus(60);
    const coupon = await apiIssueCoupon(authApi, promotionId, 'personal', { clientId: client.id, expiresOn: validity });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id, eventDate });
    const another = await apiCreatePricedBudget(authApi, {
      activityIds: [activityId],
      clientId: client.id,
      eventDate: tenantDayPlus(37),
    });

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, coupon.code)).toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 850,00');
    await openBudgetForm(authPage, another.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, coupon.code)).toBe(409);
    await expect(authPage.getByTestId('budget-promotion-error')).toHaveText('Este cupom já foi usado.');

    // Prorrogar: o filtro "Reservado" o acha, e nada oferece avisar o cliente.
    const status = couponStatus(authPage, coupon.id);
    await openCoupons(authPage);
    await authPage.getByTestId('coupons-filter-status').click();
    // A lista filtrada substitui a tabela: abrir "Ações" antes fecha o menu.
    const filtered = authPage.waitForResponse((r) => r.url().includes('/api/coupons?') && r.url().includes('reserved=true'));
    await authPage.getByRole('option', { name: 'Reservado', exact: true }).click();
    expect((await filtered).status()).toBe(200);
    await expect(status).toHaveText('Reservado');
    await openCouponActions(authPage, coupon.id);
    await expect(authPage.getByTestId('coupon-notify')).toHaveCount(0);
    await expect(authPage.getByTestId('coupon-link')).toHaveCount(0);
    await authPage.getByTestId('coupon-extend').click();
    await expect(authPage.getByTestId('coupon-expiry-target')).toContainText(coupon.code);
    await expect(authPage.getByTestId('coupon-expiry-notify')).toHaveCount(0);
    await authPage.getByTestId('coupon-expiry-mode').getByText('Somar dias').click();
    await authPage.getByTestId('coupon-expiry-days').fill('30');
    await authPage.getByTestId('coupon-expiry-submit').click();
    await expect(authPage.getByTestId(`coupon-validity-${coupon.id}`)).toHaveText(numericEventDate(shiftIso(validity, 30)));

    // Pausar e retomar.
    await openCoupons(authPage, coupon.code);
    await openCouponActions(authPage, coupon.id);
    await authPage.getByTestId('coupon-pause').click();
    await expect(snack(authPage, 'Cupom pausado. O orçamento que já o reservou mantém o benefício.')).toBeVisible();
    await expect(status).toHaveText('Pausado (reservado)');
    await openCouponActions(authPage, coupon.id);
    await authPage.getByTestId('coupon-resume').click();
    await expect(status).toHaveText('Reservado');

    // Cancelar.
    await openCouponActions(authPage, coupon.id);
    await authPage.getByTestId('coupon-cancel').click();
    await expect(authPage.getByTestId('coupon-cancel-reserved')).toHaveText(
      'O orçamento que já reservou este cupom mantém o benefício.',
    );
    await authPage.getByTestId('coupon-cancel-reason').fill('Emitido por engano');
    await authPage.getByTestId('coupon-cancel-confirm').click();
    await expect(status).toHaveText('Cancelado (reservado)');

    // A proposta honra o desconto, e o uso fica confirmado.
    const { publicUrl } = await apiSendBudget(authApi, budget.id);
    const proposal = await openPublicBudget(browser, extractTokenFromPublicUrl(publicUrl));
    try {
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 850,00');
      await acceptOnThePublicPage(proposal, cpf, eventDate);
    } finally {
      await proposal.context().close();
    }
    const [party] = await apiListClientEvents(authApi, client.id);
    expect(party?.total).toBe(850);
    await openCoupons(authPage, coupon.code);
    await expect(status).toHaveText('Cancelado');
    const uses = await openCouponRedemptions(authPage, coupon.id);
    await expect(uses).toContainText('Confirmado');
    await expect(uses).toContainText('Desconto de R$ 150,00');
  });
});
