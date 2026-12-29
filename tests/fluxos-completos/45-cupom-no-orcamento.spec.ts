import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiSendBudget, extractTokenFromPublicUrl } from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiListClientEvents,
  applyCloseByTotal,
  askCloseByTotal,
  leaveDraftOnScreen,
  openBudgetForm,
  openEventCost,
  openPublicBudget,
  saveBudgetForm,
  summaryTotal,
} from '../../helpers/budget-pricing';
import { acceptOnThePublicPage, nextWeekday } from '../../helpers/event-date-check';
import {
  apiApplyCoupon,
  apiCreatePerson,
  apiCreatePromotion,
  apiGetBudgetPromotion,
  apiGetCoupon,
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
import { apiErrorCodes, readJson } from '../../helpers/response';
import { loginWithoutPermissions, withSessionPage } from '../../helpers/setup-flows';
import { fakeCpf } from '../../helpers/test-data';

/**
 * Fluxo completo: promoção e cupom no orçamento, pela equipe
 * Diagrama: docs/fluxos/negocio-18.3-promocao-no-orcamento.mmd
 * Cenário: docs/cenarios-de-teste/18-promocoes/18.3-promocao-no-orcamento.md
 * (CF-01, CF-02, CF-04, CF-05, CE-15, CE-16)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS §3.3 (PI-C; registro e2e E1, E2, E3, E19 e E27):
 * - itens 1, 5, 6 e 7: o cupom desconta na tela, na proposta e na festa, e o aceite o consome;
 * - §2.5, regra 2: o orçamento recusado devolve o cupom e a vaga;
 * - item 3: a promoção por dia da semana só é oferecida à festa que cumpre a regra;
 * - item 2a: "Fechar por valor" conta a promoção, e o total é o combinado;
 * - item 4: aplicar e remover pedem `budgets.update`; outra empresa não responde.
 */

const COUPON_PROMOTION = promotionInput({
  name: 'Pedido de desculpas',
  publicTitle: 'Um desconto para a próxima festa',
  kind: 'Manual',
  benefit: { type: 'FixedAmount', amount: 150 },
});

const WEEKDAY_PROMOTION = promotionInput({
  name: 'Festa na semana',
  publicTitle: 'Festa de terça a quinta',
  kind: 'EventDateRule',
  benefit: { type: 'Percentage', percent: 15 },
  rule: { daysOfWeek: TUESDAY_TO_THURSDAY },
});

test.describe('Fluxo completo 45 — cupom no orçamento', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E1 @flow the coupon applied by the manager shows on the proposal; accepting uses it up and the party is born with the discounted total', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const cpf = fakeCpf();
    const client = await apiCreatePerson(authApi, { document: cpf });
    const promotionId = await apiCreatePromotion(authApi, COUPON_PROMOTION);
    const coupon = await apiIssueCoupon(authApi, promotionId, 'personal', { clientId: client.id });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id, eventDate });

    // O gestor digita o código: o bloco, o "Resumo" e o total mudam na hora.
    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, coupon.code)).toBe(200);
    const applied = authPage.getByTestId('budget-promotion-applied');
    await expect(applied).toContainText('Um desconto para a próxima festa');
    await expect(applied).toContainText(`Cupom ${coupon.code}`);
    await expect(authPage.getByTestId('budget-promotion-value')).toHaveText('Desconto de R$ 150,00');
    await expect(authPage.getByTestId('budget-promotion-details')).toHaveText('Aplicada pela equipe');
    await expect(authPage.getByTestId('budget-summary-promotion-label')).toHaveText(
      'Promoção Um desconto para a próxima festa',
    );
    await expect(authPage.getByTestId('budget-summary-promotion')).toHaveText('− R$ 150,00');
    await expect(summaryTotal(authPage)).toHaveText('R$ 850,00');

    const sent = await leaveDraftOnScreen(authPage, budget.id, 'send');
    expect(sent.status, 'POST /api/budgets/{id}/send').toBe(200);
    await openCoupons(authPage, coupon.code);
    await expect(couponStatus(authPage, coupon.id), 'antes do aceite o cupom está preso ao orçamento').toHaveText('Reservado');

    // A proposta do cliente traz a mesma linha e o mesmo total, e é aceita por ele.
    const proposal = await openPublicBudget(browser, extractTokenFromPublicUrl(String(sent.body.data?.publicUrl)));
    try {
      await expect(proposal.getByText('Promoção Um desconto para a próxima festa')).toBeVisible();
      await expect(proposal.getByTestId('public-budget-promotion')).toHaveText('− R$ 150,00');
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 850,00');
      await acceptOnThePublicPage(proposal, cpf, eventDate);
    } finally {
      await proposal.context().close();
    }

    const [party] = await apiListClientEvents(authApi, client.id);
    expect(party?.total, 'a festa nasce com o total descontado').toBe(850);
    await openEventCost(authPage, party!.id);
    await expect(authPage.getByTestId('event-detail-applied-promotion')).toHaveText(
      `Promoção aplicada: Um desconto para a próxima festa (cupom ${coupon.code}). ` +
        'O total contratado já tem −R$ 150,00 dela.',
    );

    // O aceite consumiu o cupom.
    await openCoupons(authPage, coupon.code);
    await expect(couponStatus(authPage, coupon.id)).toHaveText('Usado');
    const uses = await openCouponRedemptions(authPage, coupon.id);
    await expect(uses.getByRole('listitem')).toHaveCount(1);
    await expect(uses).toContainText('Confirmado');
    await expect(uses).toContainText('Desconto de R$ 150,00');
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);
  });

  test('E2 @flow a refused budget gives the coupon and the slot back, and another budget takes them', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const client = await apiCreatePerson(authApi);
    const promotionId = await apiCreatePromotion(authApi, { ...COUPON_PROMOTION, slotsTotal: 1 });
    const coupon = await apiIssueCoupon(authApi, promotionId, 'personal', { clientId: client.id });
    const first = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id });
    const second = await apiCreatePricedBudget(authApi, {
      activityIds: [activityId],
      clientId: client.id,
      eventDate: tenantDayPlus(37),
    });
    await apiApplyCoupon(authApi, first.id, coupon.code);
    await apiSendBudget(authApi, first.id);
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);

    await refuseBudgetOnScreen(authPage, first.id, 'O cliente achou caro');

    expect(await apiPromotionSlotsUsed(authApi, promotionId), 'a vaga voltou').toBe(0);
    await openCoupons(authPage, coupon.code);
    await expect(couponStatus(authPage, coupon.id), 'o cupom voltou').toHaveText('Disponível');
    const uses = await openCouponRedemptions(authPage, coupon.id);
    await expect(uses).toContainText('Liberado');

    // O mesmo cupom, da mesma vaga, agora serve ao outro orçamento do cliente.
    await openBudgetForm(authPage, second.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, coupon.code)).toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 850,00');
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);
  });

  test('E3 @flow the Tuesday-to-Thursday promotion is offered on the Wednesday budget and not on the Saturday one', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, WEEKDAY_PROMOTION);
    const from = tenantDayPlus(30);
    const wednesday = await apiCreatePricedBudget(authApi, { activityIds: [activityId], eventDate: nextWeekday(from, 3) });
    const saturday = await apiCreatePricedBudget(authApi, { activityIds: [activityId], eventDate: nextWeekday(from, 6) });

    await openBudgetForm(authPage, wednesday.id, 'R$ 1.000,00');
    await expect(authPage.getByTestId(`budget-promotion-chip-${promotionId}`)).toContainText('Festa de terça a quinta');
    await authPage.getByTestId(`budget-promotion-apply-${promotionId}`).click();
    await expect(authPage.getByTestId('budget-promotion-value')).toHaveText('Desconto de R$ 150,00');
    await expect(summaryTotal(authPage)).toHaveText('R$ 850,00');

    // No sábado a busca responde, e a lista não traz a promoção; só resta o campo do cupom.
    const offered = authPage.waitForResponse((r) => r.url().includes(`/api/budgets/${saturday.id}/applicable-promotions`));
    await openBudgetForm(authPage, saturday.id, 'R$ 1.000,00');
    expect((await offered).status()).toBe(200);
    await expect(authPage.getByTestId('budget-promotion-code')).toBeVisible();
    await expect(authPage.getByTestId('budget-promotion-applicable')).toHaveCount(0);
    await expect(authPage.getByTestId('budget-promotion-applicable-error')).toHaveCount(0);

    // Pedida pelo id, sem passar pela tela, a recusa diz a regra.
    const refused = await postBudgetPromotion(authApi, saturday.id, { promotionId });
    expect(refused.status()).toBe(409);
    expect(await apiErrorCodes(refused)).toContain('Promotion.RuleNotMet');
  });

  test('E19 @flow closing by value with a promotion applied: the total of the proposal is the agreed one', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, WEEKDAY_PROMOTION);
    const budget = await apiCreatePricedBudget(authApi, {
      activityIds: [activityId],
      eventDate: nextWeekday(tenantDayPlus(30), 3),
    });
    expect((await postBudgetPromotion(authApi, budget.id, { promotionId })).status()).toBe(200);

    // T = (S - M) x (1 - 15%): para 765, o desconto manual é 100 e a promoção cai para 135.
    await openBudgetForm(authPage, budget.id, 'R$ 850,00');
    await askCloseByTotal(authPage, 76500);
    await expect(authPage.getByTestId('close-by-total-promotion')).toHaveText(
      'A promoção aplicada já entra na conta: o desconto abaixo é o que falta além dela.',
    );
    await expect(authPage.getByTestId('close-by-total-result')).toHaveText(
      'Vira um desconto de R$ 100,00 (10% do subtotal)',
    );
    await applyCloseByTotal(authPage);
    await expect(summaryTotal(authPage)).toHaveText('R$ 765,00');
    await expect(authPage.getByTestId('budget-summary-discount')).toHaveText('− R$ 100,00');
    await expect(authPage.getByTestId('budget-summary-promotion')).toHaveText('− R$ 135,00');
    await authPage.getByTestId('budget-form-discountReason').fill('Valor combinado por telefone');
    await saveBudgetForm(authPage, budget.id);

    const { publicUrl } = await apiSendBudget(authApi, budget.id);
    const proposal = await openPublicBudget(browser, extractTokenFromPublicUrl(publicUrl));
    try {
      await expect(proposal.getByTestId('public-budget-promotion')).toHaveText('− R$ 135,00');
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 765,00');
    } finally {
      await proposal.context().close();
    }
  });

  test('E27 @flow without budgets.update the promotion is read-only', async ({ authApi, tenant, browser }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, promotionInput());
    await apiIssueCoupon(authApi, promotionId, 'public', { code: 'FESTA100' });
    const withPromotion = await apiCreatePricedBudget(authApi, { activityIds: [activityId] });
    const without = await apiCreatePricedBudget(authApi, { activityIds: [activityId] });
    await apiApplyCoupon(authApi, withPromotion.id, 'FESTA100');

    const session = await loginWithoutPermissions(tenant.tenantId, ['budgets.update']);
    await withSessionPage(browser, session, async (page) => {
      await openBudgetForm(page, withPromotion.id, 'R$ 900,00');
      await expect(page.getByTestId('budget-promotion-applied')).toContainText('R$ 100 na sua festa');
      await expect(page.getByTestId('budget-promotion-value')).toHaveText('Desconto de R$ 100,00');
      await expect(page.getByTestId('budget-promotion-remove')).toHaveCount(0);

      await openBudgetForm(page, without.id, 'R$ 1.000,00');
      await expect(page.getByTestId('budget-promotion-none')).toBeVisible();
      await expect(page.getByTestId('budget-promotion-code')).toHaveCount(0);

      // O back recusa também quem não passa pela tela, e nada muda.
      expect((await postBudgetPromotion(session.api, without.id, { couponCode: 'FESTA100' })).status()).toBe(403);
      expect((await session.api.delete(`/api/budgets/${withPromotion.id}/promotion`)).status()).toBe(403);
    });
    expect((await apiGetBudgetPromotion(authApi, withPromotion.id)).total).toBe(900);
    expect((await apiGetBudgetPromotion(authApi, without.id)).promotion).toBeNull();
  });

  test('E27 @flow the budget and the coupon of another company do not answer', async ({ authApi, authPage }) => {
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const otherCatalog = await setupPromotionCatalog(otherApi);
      const otherClient = await apiCreatePerson(otherApi);
      const otherPromotion = await apiCreatePromotion(otherApi, COUPON_PROMOTION);
      const otherCoupon = await apiIssueCoupon(otherApi, otherPromotion, 'personal', { clientId: otherClient.id });
      const otherBudget = await apiCreatePricedBudget(otherApi, {
        activityIds: [otherCatalog.activityId],
        clientId: otherClient.id,
      });

      const { activityId } = await setupPromotionCatalog(authApi);
      const promotionId = await apiCreatePromotion(authApi, promotionInput());
      await apiIssueCoupon(authApi, promotionId, 'public', { code: 'FESTA100' });
      const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId] });

      // O orçamento da outra empresa, na tela e nas três rotas da promoção.
      await authPage.goto(`/app/budgets/${otherBudget.id}`);
      await expect(authPage.getByTestId('budget-form-load-error')).toContainText('Orçamento não encontrado.', {
        timeout: 45_000,
      });
      const path = `/api/budgets/${otherBudget.id}`;
      expect((await authApi.get(`${path}/applicable-promotions`)).status()).toBe(404);
      expect((await postBudgetPromotion(authApi, otherBudget.id, { couponCode: 'FESTA100' })).status()).toBe(404);
      expect((await authApi.delete(`${path}/promotion`)).status()).toBe(404);

      // O cupom da outra empresa: a mesma resposta do código que não existe.
      await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
      for (const code of [otherCoupon.code, 'NAOEXISTE']) {
        expect(await applyCouponOnScreen(authPage, code)).toBe(404);
        await expect(authPage.getByTestId('budget-promotion-error')).toHaveText('Cupom não encontrado.');
      }
      await expect(summaryTotal(authPage)).toHaveText('R$ 1.000,00');
      const refused = await postBudgetPromotion(authApi, budget.id, { couponCode: otherCoupon.code });
      expect(await apiErrorCodes(refused)).toEqual(['Coupon.NotAvailable']);

      // Nada mudou do outro lado.
      expect((await apiGetCoupon(otherApi, otherCoupon.code)).usesCount).toBe(0);
      expect(await readJson<{ total: number }>(await otherApi.get(path))).toMatchObject({ total: 1000 });
    } finally {
      await otherApi.dispose();
    }
  });
});
