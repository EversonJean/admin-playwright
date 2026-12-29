import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from '../../helpers/api-event-flow';
import { saveBudgetForm } from '../../helpers/budget-pricing';
import { apiSetCompanySubdomain, uniqueCompanyAddress } from '../../helpers/company-address';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import {
  apiCreatePerson,
  apiCreatePromotion,
  apiGetBudgetPromotion,
  apiGetReferralCode,
  apiLeadIdByName,
  apiListCoupons,
  apiListReferrals,
  convertLeadOnScreen,
  couponStatus,
  openClientPage,
  openNotice,
  referralInput,
  setupPromotionCatalog,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { uniqueMobilePhone } from '../../helpers/test-data';

/**
 * Fluxo completo: o cliente indica um amigo, o amigo fecha a festa, e quem indicou ganha
 * Diagrama: docs/fluxos/negocio-18.6-volte-sempre-e-indicacao.mmd
 * Cenário: docs/cenarios-de-teste/18-promocoes/18.6-volte-sempre-e-indicacao.md (CF-03)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E14), §4.2:
 * - item 3: o código e o link com `?ref=` ficam na ficha do cliente;
 * - item 4: o indicado tem a boas-vindas no orçamento, e o aceite leva a indicação a
 *   "Recompensada", com o cupom pessoal de quem indicou e o aviso ao gestor.
 */

test.describe('Fluxo completo 50 — indique e ganhe', () => {
  test.describe.configure({ timeout: 300_000 });

  // O add-on antes de qualquer leitura da empresa (cache de entitlements, `tests/CLAUDE.md`).
  test.beforeEach(async ({ authApi, tenant }) => {
    enableFeatureFlagDirect(tenant.tenantId, 'feature_leads');
    await apiCompleteOnboarding(authApi);
  });

  test('E14 @flow a friend arrives by the referral link, gets the welcome discount, accepts, and who referred receives the coupon', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityName } = await setupPromotionCatalog(authApi);
    await apiSetCompanySubdomain(authApi, uniqueCompanyAddress('indique'));
    const referrerName = `Helena Indica ${uniqueSuffix()}`;
    const friendName = `Amigo Indicado ${uniqueSuffix()}`;
    const referrer = await apiCreatePerson(authApi, { name: referrerName });
    const promotionId = await apiCreatePromotion(authApi, referralInput());

    // O link está na ficha de quem indica.
    await authPage.goto(`/app/clients/${referrer.id}`);
    await authPage.getByRole('tab', { name: 'Cupons e indicações', exact: true }).click({ timeout: 45_000 });
    const { code } = await apiGetReferralCode(authApi, referrer.id);
    await expect(authPage.getByTestId('client-referral-code')).toHaveText(code);
    const url = (await authPage.getByTestId('client-referral-url').innerText()).trim();
    expect(new URL(url).searchParams.get('ref')).toBe(code);

    const friend = await openClientPage(browser, url);
    try {
      await friend.getByTestId('public-lead-name').fill(friendName, { timeout: 45_000 });
      await friend.getByTestId('public-lead-phone').fill(uniqueMobilePhone());
      await friend.getByTestId('public-lead-date').fill(tenantDayPlus(30));
      await friend.getByTestId('public-lead-time').fill('14:00');
      await friend.getByTestId('public-lead-children').fill('20');
      await friend.getByTestId('public-lead-location').fill('Salão do bairro');
      await friend.getByTestId('public-lead-submit').click();
      await expect(friend.getByTestId('public-lead-submitted')).toBeVisible();
    } finally {
      await friend.context().close();
    }
    const leadId = await apiLeadIdByName(authApi, friendName);
    await authPage.goto('/app/leads');
    await expect(authPage.getByTestId(`lead-card-referred-by-${leadId}`)).toContainText(`Indicado por ${referrerName}`, {
      timeout: 45_000,
    });
    expect(await apiListReferrals(authApi)).toMatchObject([{ status: 'Registered', referrerName }]);

    // O orçamento do amigo oferece a boas-vindas.
    const budgetId = await convertLeadOnScreen(authPage, leadId);
    await authPage.getByTestId('budget-form-add-item').click();
    await authPage.getByTestId('budget-form-item-activity-0').click();
    await authPage.getByRole('option', { name: activityName }).click();
    await expect(authPage.getByTestId('budget-summary-items')).toHaveText('R$ 1.000,00');
    await saveBudgetForm(authPage, budgetId);
    await authPage.goto(`/app/budgets/${budgetId}`);
    await expect(authPage.getByTestId(`budget-promotion-chip-${promotionId}`)).toContainText('Boas-vindas de quem foi indicado', {
      timeout: 45_000,
    });
    await authPage.getByTestId(`budget-promotion-apply-${promotionId}`).click();
    await expect(authPage.getByTestId('budget-promotion-value')).toContainText('R$ 80,00');
    const budget = await apiGetBudgetPromotion(authApi, budgetId);
    expect(budget.promotion).toMatchObject({ promotionId, discountAmount: 80, couponCode: null });
    expect(budget.total).toBeCloseTo(budget.subtotal - 80, 2);

    // O amigo aceita pelo link da proposta.
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budgetId)).publicUrl);
    const publicApi = await createPublicApiContext();
    try {
      await apiAcceptPublicBudget(publicApi, token);
    } finally {
      await publicApi.dispose();
    }

    // O sino leva à aba "Indicações", e o código abre o cupom de quem indicou.
    const [referral] = await apiListReferrals(authApi);
    expect(referral).toMatchObject({ status: 'Rewarded' });
    await authPage.goto('/app/budgets/list');
    await openNotice(authPage, 'Indicação recompensada');
    await authPage.waitForURL(/\/app\/promotions\?.*tab=referrals/);
    await expect(authPage.getByTestId(`referral-referred-${referral!.id}`)).toContainText(friendName, { timeout: 45_000 });
    await expect(authPage.getByTestId(`referral-status-${referral!.id}`)).toHaveText('Recompensada');
    const reward = authPage.getByTestId(`referral-coupon-${referral!.id}`);
    await expect(reward).toHaveText(referral!.rewardCouponCode!);
    await reward.getByRole('link').click();
    await expect(authPage.getByTestId('coupons-search')).toHaveValue(referral!.rewardCouponCode!);

    const [coupon] = await apiListCoupons(authApi, { clientId: referrer.id });
    expect(coupon!.code, 'o cupom é de quem indicou').toBe(referral!.rewardCouponCode);
    await expect(couponStatus(authPage, coupon!.id)).toHaveText('Disponível');
    await expect(authPage.locator('tr').filter({ has: couponStatus(authPage, coupon!.id) })).toContainText('R$ 100,00');
  });
});
