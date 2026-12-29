import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiCreatePricedBudget, openBudgetForm, summaryTotal } from '../../helpers/budget-pricing';
import { apiSetCompanySubdomain, uniqueCompanyAddress } from '../../helpers/company-address';
import { numericEventDate, shiftIso } from '../../helpers/event-date-check';
import {
  ageCouponDirect,
  apiCreatePerson,
  apiCreatePromotion,
  apiGetCoupon,
  apiInformCoupon,
  apiIssueCoupon,
  apiIssueCouponBatch,
  apiListCoupons,
  applyCouponOnScreen,
  couponStatus,
  openCouponActions,
  openCoupons,
  pickRemoteOption,
  promotionInput,
  setupPromotionCatalog,
  showInformedCoupons,
} from '../../helpers/promotions';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { loginAsRole, withSessionPage } from '../../helpers/setup-flows';
import { uniqueMobilePhone } from '../../helpers/test-data';

/**
 * Fluxo completo: cupom informado ao cliente e a validade dele
 * Diagrama: docs/fluxos/negocio-19.2-cupons.mmd
 * Cenário: docs/cenarios-de-teste/19-promocoes/19.2-cupons.md
 * (CF-03, CF-04, CE-07, CE-13, CE-14) e 19.3/CE-10
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E7a, E7b e E23):
 * - §2.2.1: validade escolhida na emissão, prorrogar, reativar o vencido, e encurtar
 *   nunca abaixo do que o cliente ouviu;
 * - §2.2.2: "Abrir no WhatsApp" só vira informe no "Sim, enviei";
 * - §3.2 item 2: ler e testar pedem `promotions.read`; todo o resto, `promotions.manage`;
 *   cupom e lote de outra empresa não respondem.
 */

const GIFT_TO_CLIENT = promotionInput({
  name: 'Pedido de desculpas',
  publicTitle: 'Um desconto para a próxima festa',
  kind: 'Manual',
  benefit: { type: 'FixedAmount', amount: 150 },
});

test.describe('Fluxo completo 52 — cupom informado e validade', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E7a @flow a personal coupon with a chosen validity is told by WhatsApp and shows in "Informados"; it cannot be shortened below that and can be extended', async ({
    authApi,
    authPage,
  }) => {
    await apiSetCompanySubdomain(authApi, uniqueCompanyAddress('cupons'));
    const phone = uniqueMobilePhone();
    const clientName = `Marina Cupom ${Date.now().toString(36)}`;
    const client = await apiCreatePerson(authApi, { name: clientName, phone });
    const promotionId = await apiCreatePromotion(authApi, GIFT_TO_CLIENT);
    const chosen = tenantDayPlus(60);
    // O WhatsApp abre em outra aba: a página de fora é respondida aqui mesmo.
    await authPage.context().route('https://wa.me/**', (route) => route.fulfill({ body: 'WhatsApp' }));

    await openCoupons(authPage);
    await authPage.getByTestId('coupons-issue').click();
    await authPage.getByTestId('coupons-issue-personal').click();
    await pickRemoteOption(authPage, 'coupon-issue-client', clientName, client.id);
    await pickRemoteOption(authPage, 'coupon-issue-promotion', 'Pedido de desculpas', promotionId);
    // O padrão da promoção (365 dias) chega depois da escolha dela e preenche o campo.
    await expect(authPage.getByTestId('coupon-issue-expires-on')).toHaveValue(tenantDayPlus(365));
    await authPage.getByTestId('coupon-issue-expires-on').fill(chosen);
    await authPage.getByTestId('coupon-issue-submit').click();

    const message = authPage.getByTestId('coupon-notice-text');
    await expect(message).toBeVisible();
    const [coupon] = await apiListCoupons(authApi, { promotionId });
    await expect(message).toContainText('Marina');
    await expect(message).toContainText(coupon!.code);
    await expect(message).toContainText(`válido até ${numericEventDate(chosen)}`);
    await expect(message, 'o link do pedido de orçamento').toContainText(`cupom=${coupon!.code}`);

    const opened = authPage.context().waitForEvent('page');
    await authPage.getByTestId('coupon-notice-whatsapp').click();
    const whatsapp = await opened;
    await whatsapp.waitForURL(/wa\.me/);
    const link = new URL(whatsapp.url());
    expect(link.pathname.endsWith(phone), `o número do cliente em ${link.pathname}`).toBe(true);
    expect(link.searchParams.get('text')).toContain(coupon!.code);
    await whatsapp.close();

    // "Ainda não" não registra nada; só o "Sim, enviei" vira informe.
    await expect(authPage.getByTestId('coupon-notice-confirm')).toContainText('Enviou?');
    await authPage.getByTestId('coupon-notice-not-sent').click();
    await expect(authPage.getByTestId('coupon-notice-whatsapp')).toBeVisible();
    expect((await apiGetCoupon(authApi, coupon!.code)).informedExpiresOn).toBeNull();
    const openedAgain = authPage.context().waitForEvent('page');
    await authPage.getByTestId('coupon-notice-whatsapp').click();
    await (await openedAgain).close();
    await authPage.getByTestId('coupon-notice-sent').click();
    await expect(authPage.getByTestId('coupon-notice-text')).toHaveCount(0);

    await showInformedCoupons(authPage);
    await expect(authPage.getByTestId(`coupon-validity-${coupon!.id}`)).toHaveText(numericEventDate(chosen));
    await expect(authPage.getByTestId(`coupon-informed-${coupon!.id}`)).toHaveText(numericEventDate(chosen));
    await expect(authPage.getByTestId(`coupon-notice-${coupon!.id}`)).toContainText('WhatsApp');

    // Encurtar abaixo da validade informada é recusado; prorrogar funciona.
    await openCouponActions(authPage, coupon!.id);
    await authPage.getByTestId('coupon-extend').click();
    await expect(authPage.getByTestId('coupon-expiry-target')).toContainText(
      `O cliente foi informado de ${numericEventDate(chosen)}.`,
    );
    await authPage.getByTestId('coupon-expiry-date').fill(shiftIso(chosen, -10));
    await authPage.getByTestId('coupon-expiry-submit').click();
    await expect(authPage.getByTestId('coupon-expiry-error')).toHaveText(
      `O cliente foi informado de validade até ${numericEventDate(chosen).slice(0, 5)}; só é possível prorrogar.`,
    );
    expect((await apiGetCoupon(authApi, coupon!.code)).expiresOn).toBe(chosen);

    const later = shiftIso(chosen, 30);
    await authPage.getByTestId('coupon-expiry-date').fill(later);
    await authPage.getByTestId('coupon-expiry-submit').click();
    await expect(authPage.getByTestId(`coupon-validity-${coupon!.id}`)).toHaveText(numericEventDate(later));
    await expect(authPage.getByTestId(`coupon-informed-${coupon!.id}`), 'o que o cliente ouviu não muda').toHaveText(
      numericEventDate(chosen),
    );
  });

  test('E7b @flow an expired coupon is refused in the budget; reactivated with a new date, it applies', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const client = await apiCreatePerson(authApi);
    const promotionId = await apiCreatePromotion(authApi, GIFT_TO_CLIENT);
    const coupon = await apiIssueCoupon(authApi, promotionId, 'personal', { clientId: client.id });
    const yesterday = tenantDayPlus(-1);
    ageCouponDirect(coupon.id, 20, yesterday);
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id });

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, coupon.code)).toBe(409);
    await expect(authPage.getByTestId('budget-promotion-error')).toHaveText(
      `Cupom vencido em ${numericEventDate(yesterday)}.`,
    );
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.000,00');

    await openCoupons(authPage, coupon.code);
    await expect(couponStatus(authPage, coupon.id)).toHaveText('Vencido');
    await openCouponActions(authPage, coupon.id);
    await expect(authPage.getByTestId('coupon-extend')).toContainText('Reativar');
    await authPage.getByTestId('coupon-extend').click();
    await expect(authPage.getByRole('heading', { name: 'Reativar cupom' })).toBeVisible();
    await authPage.getByTestId('coupon-expiry-date').fill(tenantDayPlus(30));
    await authPage.getByTestId('coupon-expiry-submit').click();
    await expect(couponStatus(authPage, coupon.id)).toHaveText('Disponível');

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, coupon.code)).toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 850,00');
  });

  test('E23 @flow without promotions.manage both views and the test of a code work, and nothing is issued nor changed', async ({
    authApi,
    tenant,
    browser,
  }) => {
    const client = await apiCreatePerson(authApi);
    const adId = await apiCreatePromotion(authApi, promotionInput());
    const ad = await apiIssueCoupon(authApi, adId, 'public', { code: 'FESTA100' });
    const personalId = await apiCreatePromotion(authApi, GIFT_TO_CLIENT);
    const personal = await apiIssueCoupon(authApi, personalId, 'personal', { clientId: client.id });
    await apiInformCoupon(authApi, personal);

    const session = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, session, async (page) => {
      await openCoupons(page);
      await expect(couponStatus(page, ad.id)).toHaveText('Disponível');
      await expect(couponStatus(page, personal.id)).toBeVisible();
      await expect(page.getByTestId('coupons-issue')).toHaveCount(0);
      await expect(page.getByTestId('coupons-select-all')).toHaveCount(0);
      await openCouponActions(page, ad.id);
      for (const action of ['coupon-notify', 'coupon-extend', 'coupon-pause', 'coupon-cancel']) {
        await expect(page.getByTestId(action), action).toHaveCount(0);
      }
      await page.keyboard.press('Escape');

      await showInformedCoupons(page);
      await expect(page.getByTestId(`coupon-informed-${personal.id}`)).toHaveText(numericEventDate(personal.expiresOn));
      await expect(couponStatus(page, ad.id)).toHaveCount(0);

      await page.getByTestId('coupons-simulator-toggle').click();
      await page.getByTestId('coupon-simulator-code').fill('FESTA100');
      await page.getByTestId('coupon-simulator-event-date').fill(tenantDayPlus(30));
      await page.getByTestId('coupon-simulator-subtotal').fill('100000');
      await page.getByTestId('coupon-simulator-submit').click();
      const result = page.getByTestId('coupon-simulator-result');
      await expect(result).toContainText('O cupom FESTA100 vale: R$ 100,00 de desconto');
      await expect(result).toContainText(`Válido até ${numericEventDate(ad.expiresOn)}.`);

      const writes: Array<[string, Record<string, unknown>]> = [
        [`/api/promotions/${adId}/coupons/public`, { code: 'OUTRO100' }],
        [`/api/promotions/${adId}/coupons/batch`, { quantity: 1 }],
        [`/api/promotions/${personalId}/coupons/personal`, { clientId: client.id }],
        [`/api/coupons/${personal.id}/expiry`, { expiresOn: tenantDayPlus(400) }],
        [`/api/coupons/${ad.id}/pause`, {}],
        [`/api/coupons/${ad.id}/cancel`, { reason: 'Teste' }],
        [`/api/coupons/${personal.id}/notices`, { channel: 'InPerson', kind: 'Delivery', messageText: 'Oi' }],
      ];
      for (const [path, data] of writes) {
        expect((await session.api.post(path, { data })).status(), path).toBe(403);
      }
    });
    expect(await apiListCoupons(authApi, {}), 'nada foi emitido').toHaveLength(2);
    expect(await apiGetCoupon(authApi, 'FESTA100')).toMatchObject({ status: 'Active' });
    expect((await apiGetCoupon(authApi, personal.code)).expiresOn).toBe(personal.expiresOn);
  });

  test('E23 @flow the coupon and the batch of another company neither show nor answer', async ({ authApi, authPage }) => {
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const otherPromotion = await apiCreatePromotion(otherApi, promotionInput());
      const { batchId, coupons } = await apiIssueCouponBatch(otherApi, otherPromotion, 1);
      const foreign = coupons[0]!;
      const ownPromotion = await apiCreatePromotion(authApi, promotionInput());
      const own = await apiIssueCoupon(authApi, ownPromotion, 'public', { code: 'FESTA100' });

      await openCoupons(authPage);
      await expect(couponStatus(authPage, own.id)).toBeVisible();
      await expect(couponStatus(authPage, foreign.id)).toHaveCount(0);
      await openCoupons(authPage, foreign.code);
      await expect(authPage.getByTestId('coupons-empty')).toContainText('Nenhum cupom encontrado.');
      await authPage.getByTestId('coupons-simulator-toggle').click();
      await authPage.getByTestId('coupon-simulator-code').fill(foreign.code);
      await authPage.getByTestId('coupon-simulator-event-date').fill(tenantDayPlus(30));
      await authPage.getByTestId('coupon-simulator-subtotal').fill('100000');
      await authPage.getByTestId('coupon-simulator-submit').click();
      await expect(authPage.getByTestId('coupon-simulator-result')).toContainText('Cupom não encontrado.');

      for (const path of [
        `/api/coupons/${foreign.id}/redemptions`,
        `/api/coupons/${foreign.id}/notices`,
        `/api/coupons/${foreign.id}/expiry-history`,
        `/api/coupon-batches/${batchId}/pdf`,
        `/api/coupon-batches/${batchId}/csv`,
      ]) {
        expect((await authApi.get(path)).status(), path).toBe(404);
      }
      const extended = await authApi.post(`/api/coupons/${foreign.id}/expiry`, {
        data: { expiresOn: shiftIso(foreign.expiresOn, 10) },
      });
      expect(extended.status()).toBe(404);
      expect(await apiErrorCodes(extended)).toEqual(['Coupon.NotFound']);
      expect((await authApi.post(`/api/coupons/${foreign.id}/pause`)).status()).toBe(404);
      expect(await apiGetCoupon(otherApi, foreign.code)).toMatchObject({
        status: 'Active',
        expiresOn: foreign.expiresOn,
      });
    } finally {
      await otherApi.dispose();
    }
  });
});
