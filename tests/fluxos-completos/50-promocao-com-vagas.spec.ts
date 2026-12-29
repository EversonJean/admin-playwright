import { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiGetEvent, apiSendBudget } from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  openBudgetForm,
  saveBudgetForm,
  summaryTotal,
} from '../../helpers/budget-pricing';
import { nextWeekday, numericEventDate } from '../../helpers/event-date-check';
import {
  apiApplyCoupon,
  apiCouponRedemptions,
  apiCreatePerson,
  apiCreatePromotion,
  apiGetBudgetPromotion,
  apiIssueCoupon,
  apiPromotionSlotsUsed,
  applyCouponOnScreen,
  couponStatus,
  openCouponRedemptions,
  openCoupons,
  postBudgetPromotion,
  promotionInput,
  refuseBudgetOnScreen,
  setupPromotionCatalog,
  TUESDAY_TO_THURSDAY,
} from '../../helpers/promotions';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { calendarCard, dragCalendarCard, snack } from '../../helpers/ui';

/**
 * Fluxo completo: promoção com número limitado de vagas
 * Diagrama: docs/fluxos/negocio-19.3-promocao-no-orcamento.mmd
 * Cenário: docs/cenarios-de-teste/19-promocoes/19.3-promocao-no-orcamento.md
 * (CF-04, CF-07, CF-08, CE-02, CE-03, CE-18)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E4, E20, E28 e E90):
 * - §2.3: a vaga é ocupada ao aplicar e volta quando o resgate é liberado;
 * - §2.5, regra 6: a festa cancelada devolve o cupom e a vaga, e reativar não os toma de volta;
 * - §3.3 item 5: a data que a regra não aceita tira a promoção no salvar, com o motivo;
 * - §2.5 `EventDate` (revisão pós-entrega, 2026-12-28): a festa remarcada libera a data antiga e conta na nova.
 */

const RULE_NOT_MET =
  'Este orçamento não cumpre a regra da promoção: a data da festa não está entre as datas da promoção.';

/** Rascunho de R$ 1.000,00 de um cliente novo. */
async function partyBudget(api: APIRequestContext, activityId: string, eventDate = tenantDayPlus(30)) {
  const { id: clientId } = await apiCreatePerson(api);
  return apiCreatePricedBudget(api, { activityIds: [activityId], clientId, eventDate });
}

test.describe('Fluxo completo 50 — promoção com vagas', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E4 @flow with one slot the first budget takes it, the second hears "Promoção esgotada." and refusing the first gives it back', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, promotionInput({ slotsTotal: 1 }));
    await apiIssueCoupon(authApi, promotionId, 'public', { code: 'VAGAUNICA' });
    const [first, second] = [await partyBudget(authApi, activityId), await partyBudget(authApi, activityId)];

    await openBudgetForm(authPage, first.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, 'VAGAUNICA')).toBe(200);
    await expect(authPage.getByTestId('budget-promotion-details')).toHaveText('Aplicada pela equipe · Sem outras vagas');

    await openBudgetForm(authPage, second.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, 'VAGAUNICA')).toBe(409);
    await expect(authPage.getByTestId('budget-promotion-error')).toHaveText('Promoção esgotada.');
    await expect(authPage.getByTestId('budget-promotion-code'), 'o código continua no campo').toHaveValue('VAGAUNICA');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.000,00');

    await apiSendBudget(authApi, first.id);
    await refuseBudgetOnScreen(authPage, first.id, 'Escolheu outra empresa');

    await openBudgetForm(authPage, second.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, 'VAGAUNICA'), 'a vaga voltou').toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 900,00');
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);
  });

  test('E20 @flow canceling the party returns the coupon and the slot; reactivating it does not take them back', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const client = await apiCreatePerson(authApi);
    const promotionId = await apiCreatePromotion(authApi, promotionInput({ kind: 'Manual', slotsTotal: 1 }));
    const coupon = await apiIssueCoupon(authApi, promotionId, 'personal', { clientId: client.id });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id });
    await apiApplyCoupon(authApi, budget.id, coupon.code);
    const accepted = await authApi.post(`/api/budgets/${budget.id}/accept`);
    await assertOk(accepted, 'fechar o orçamento');
    const { anchorEventId: eventId } = await readJson<{ anchorEventId: string }>(accepted);
    expect((await apiCouponRedemptions(authApi, coupon.id)).map((use) => use.status)).toEqual(['Confirmed']);

    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByTestId('event-detail-more-actions').click({ timeout: 45_000 });
    await authPage.getByTestId('event-detail-cancel').click();
    await authPage.getByTestId('cancel-event-reason').fill('A família mudou de cidade');
    await authPage.getByTestId('cancel-event-confirm').click();
    await expect(authPage.getByTestId('event-detail-cancel-reason')).toBeVisible();

    await openCoupons(authPage, coupon.code);
    await expect(couponStatus(authPage, coupon.id)).toHaveText('Disponível');
    const uses = await openCouponRedemptions(authPage, coupon.id);
    await expect(uses).toContainText('Liberado');
    await expect(uses).toContainText('Festa cancelada');
    expect(await apiPromotionSlotsUsed(authApi, promotionId), 'a vaga voltou').toBe(0);

    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByTestId('event-detail-reactivate').click({ timeout: 45_000 });
    await authPage.getByTestId('reactivate-dialog-reason').fill('A família desistiu da mudança');
    await authPage.getByTestId('reactivate-dialog-confirm').click();
    await expect(snack(authPage, 'Evento reativado')).toBeVisible();

    await openCoupons(authPage, coupon.code);
    await expect(couponStatus(authPage, coupon.id), 'reativar não toma o cupom de volta').toHaveText('Disponível');
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(0);
    const party = (await apiGetEvent(authApi, eventId)) as unknown as { status: string; total: number };
    expect(party, 'o total da festa reativada continua o congelado').toMatchObject({ status: 'Scheduled', total: 900 });
  });

  test('E28 @flow moving the date to a day the promotion does not take: the save drops it, says why and returns the slot', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(
      authApi,
      promotionInput({
        name: 'Festa na semana',
        publicTitle: 'Festa de terça a quinta',
        kind: 'EventDateRule',
        benefit: { type: 'Percentage', percent: 15 },
        rule: { daysOfWeek: TUESDAY_TO_THURSDAY },
        slotsTotal: 1,
      }),
    );
    const wednesday = nextWeekday(tenantDayPlus(30), 3);
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], eventDate: wednesday });
    expect((await postBudgetPromotion(authApi, budget.id, { promotionId })).status()).toBe(200);
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);

    await openBudgetForm(authPage, budget.id, 'R$ 850,00');
    await authPage.getByTestId('budget-form-eventDate').fill(nextWeekday(wednesday, 6));
    await expect(authPage.getByTestId('budget-promotion-warning')).toHaveText(
      `Do jeito que está na tela, a promoção sai do orçamento ao salvar. ${RULE_NOT_MET}`,
    );
    await saveBudgetForm(authPage, budget.id);
    await expect(snack(authPage, `Orçamento atualizado. ${RULE_NOT_MET}`)).toBeVisible();

    expect(await apiGetBudgetPromotion(authApi, budget.id)).toMatchObject({ promotion: null, total: 1000 });
    expect(await apiPromotionSlotsUsed(authApi, promotionId), 'a vaga voltou').toBe(0);
    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await expect(authPage.getByTestId('budget-promotion-applied')).toHaveCount(0);
  });

  test('E90 @flow a party with a one-per-date promotion changes day: the old date takes another budget and the new one refuses', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, promotionInput({ maxPerEventDate: 1 }));
    await apiIssueCoupon(authApi, promotionId, 'public', { code: 'UMAPORDIA' });
    // Datas perto de hoje, no quadro que o calendário abre.
    const oldDate = tenantDayPlus(4);
    const newDate = tenantDayPlus(5);
    const client = await apiCreatePerson(authApi);
    const budget = await apiCreatePricedBudget(authApi, {
      activityIds: [activityId],
      clientId: client.id,
      eventDate: oldDate,
    });
    await apiApplyCoupon(authApi, budget.id, 'UMAPORDIA');
    await assertOk(await authApi.post(`/api/budgets/${budget.id}/accept`), 'fechar o orçamento');
    const onOldDate = await partyBudget(authApi, activityId, oldDate);
    const onNewDate = await partyBudget(authApi, activityId, newDate);
    const dayFull = (iso: string) => `Já há 1 festa promocional em ${numericEventDate(iso).slice(0, 5)}.`;

    await openBudgetForm(authPage, onOldDate.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, 'UMAPORDIA')).toBe(409);
    await expect(authPage.getByTestId('budget-promotion-error')).toHaveText(dayFull(oldDate));

    const clientName = String((client as unknown as { name: string }).name);
    await authPage.goto('/app/schedule/calendar');
    await dragCalendarCard(authPage, oldDate, clientName, newDate);
    await expect(snack(authPage, 'Evento reagendado com sucesso.')).toBeVisible();
    await expect(calendarCard(authPage, newDate, clientName)).toBeVisible();

    await openBudgetForm(authPage, onNewDate.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, 'UMAPORDIA')).toBe(409);
    await expect(authPage.getByTestId('budget-promotion-error')).toHaveText(dayFull(newDate));

    await openBudgetForm(authPage, onOldDate.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, 'UMAPORDIA'), 'a data antiga voltou a ter lugar').toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 900,00');
  });
});
