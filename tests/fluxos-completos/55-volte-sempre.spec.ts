import { mergeTests } from '@playwright/test';
import { authTest, expect } from '../../fixtures/auth.fixture';
import { superAdminTest } from '../../fixtures/super-admin.fixture';
import { apiCompleteOnboarding, apiListNotifications } from '../../helpers/api-entities';
import { apiCreatePricedBudget, openBudgetForm, summaryTotal } from '../../helpers/budget-pricing';
import {
  apiCouponRedemptions,
  apiCreatePromotion,
  apiListCoupons,
  applyCouponOnScreen,
  openNotice,
  promotionInput,
  setupCompletedParty,
  setupPromotionCatalog,
} from '../../helpers/promotions';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { apiRunWorkerNow } from '../../helpers/workers';

/**
 * Fluxo completo: dias depois da festa, o cliente ganha um cupom para voltar
 * Diagrama: docs/fluxos/negocio-19.6-volte-sempre-e-indicacao.mmd
 * Cenário: docs/cenarios-de-teste/19-promocoes/19.6-volte-sempre-e-indicacao.md (CF-01, CE-13)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E55), §4.2:
 * - item 1: sem emissão automática, a rodada diária avisa "N clientes elegíveis"; uma vez
 *   por festa (`ReferenceEventId`);
 * - item 2: a emissão em lote cria os cupons.
 */

const test = mergeTests(authTest, superAdminTest);

const DAYS_AFTER = 10;

test.describe('Fluxo completo 55 — volte sempre', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E55 @flow parties of N days ago reach the notice, the batch issues the coupons, the client uses one on the next budget, and the same party gets no other', async ({
    authApi,
    authPage,
    superAdminApi,
  }) => {
    test.setTimeout(420_000);
    const { activityId } = await setupPromotionCatalog(authApi);
    const first = await setupCompletedParty(authApi, activityId, { daysAgo: DAYS_AFTER });
    const second = await setupCompletedParty(authApi, activityId, { daysAgo: DAYS_AFTER });
    const recent = await setupCompletedParty(authApi, activityId, { daysAgo: 3 });
    // Depois das festas: a rodada passa uma vez por dia em cada empresa. Com folga no limite
    // por cliente, quem barra o segundo cupom é a festa.
    const promotionId = await apiCreatePromotion(
      authApi,
      promotionInput({
        name: 'Cupom de retorno',
        publicTitle: 'Desconto na sua próxima festa',
        kind: 'PostEventReturn',
        rule: { issueAfterDays: DAYS_AFTER, autoIssue: false },
        validFrom: tenantDayPlus(-60),
        maxPerClient: 5,
      }),
    );

    await apiRunWorkerNow(superAdminApi, 'PostEventPromotionWorker');
    await expect
      .poll(async () => (await apiListNotifications(authApi)).filter((n) => n.type === 'PostEventCouponsEligible').map((n) => n.message), {
        message: 'a rodada diária avisa o gestor',
        timeout: 240_000,
        intervals: [5_000],
      })
      .toEqual(['2 clientes elegíveis à promoção "Cupom de retorno". Abra a promoção para emitir os cupons.']);
    expect(await apiListCoupons(authApi, { promotionId }), 'sem emissão automática, nada sai sozinho').toHaveLength(0);

    await authPage.goto('/app/budgets/list');
    await openNotice(authPage, 'Volte sempre: hora de emitir os cupons');
    await authPage.waitForURL(new RegExp(`/app/promotions/${promotionId}`));
    await expect(authPage.getByTestId(`eligible-events-client-${first.eventId}`)).toBeVisible({ timeout: 45_000 });
    await expect(authPage.getByTestId(`eligible-events-client-${second.eventId}`)).toBeVisible();
    await expect(authPage.getByTestId(`eligible-events-client-${recent.eventId}`), 'recente demais').toHaveCount(0);
    await authPage.getByTestId('eligible-events-select-all').locator('input').check();
    await expect(authPage.getByTestId('eligible-events-issue')).toHaveText('Emitir cupons (2)');
    await authPage.getByTestId('eligible-events-issue').click();
    await expect(authPage.getByTestId('eligible-events-issued')).toContainText('Cupons emitidos: 2');
    await expect(authPage.getByTestId('eligible-events-empty')).toBeVisible();
    const issued = await apiListCoupons(authApi, { promotionId });
    expect(issued).toHaveLength(2);
    const ofFirst = (await apiListCoupons(authApi, { promotionId, clientId: first.client.id }))[0]!;

    await authPage.getByTestId('eligible-events-uninformed').click();
    for (const { id } of issued) {
      await expect(authPage.getByTestId(`coupon-actions-${id}`), 'os dois em "Não informado"').toBeVisible({ timeout: 45_000 });
    }

    // O orçamento seguinte do cliente.
    const next = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: first.client.id });
    await openBudgetForm(authPage, next.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, ofFirst.code)).toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 900,00');
    await assertOk(await authApi.post(`/api/budgets/${next.id}/accept`), 'fechar o orçamento seguinte');
    expect(await apiCouponRedemptions(authApi, ofFirst.id)).toMatchObject([{ status: 'Confirmed', discountAmount: 100 }]);

    // A festa que já deu cupom não dá outro, nem com ele usado.
    await authPage.goto(`/app/promotions/${promotionId}`);
    await expect(authPage.getByTestId('eligible-events-empty')).toHaveText('Nenhum cliente esperando cupom agora.', {
      timeout: 45_000,
    });
    const again = await authApi.post(`/api/promotions/${promotionId}/coupons/personal/batch`, {
      data: { eventIds: [first.eventId], expiresOn: null },
    });
    await assertOk(again, 'emitir de novo para a mesma festa');
    expect(await readJson<{ issued: unknown[]; skipped: unknown[] }>(again)).toMatchObject({
      issued: [],
      skipped: [{ eventId: first.eventId, message: 'Esta festa já tem cupom desta promoção.' }],
    });
    expect(await apiListCoupons(authApi, { promotionId })).toHaveLength(2);
  });
});
