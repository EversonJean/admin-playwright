import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { createPublicApiContext } from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiListClientEvents,
  leaveDraftOnScreen,
  openBudgetForm,
  weeklySeries,
} from '../../helpers/budget-pricing';
import { apiSetCompanySubdomain, uniqueCompanyAddress } from '../../helpers/company-address';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import {
  apiCreatePerson,
  apiCreatePromotion,
  apiCreateReferredClient,
  apiCreateReferredLead,
  apiGetReferralCode,
  apiLeadIdByName,
  apiListCoupons,
  apiListReferrals,
  openReferrals,
  promotionInput,
  referralInput,
  setupCompletedParty,
  setupPromotionCatalog,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, unwrapList } from '../../helpers/response';
import { loginAsRole, withSessionPage } from '../../helpers/setup-flows';
import { uniqueMobilePhone } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 18.6 — Volte sempre e indicação
 * Diagrama: docs/fluxos/negocio-18.6-volte-sempre-e-indicacao.mmd
 * Cenário: docs/cenarios-de-teste/18-promocoes/18.6-volte-sempre-e-indicacao.md
 * (CE-04, CE-05, CE-06, CE-15)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E56 e E57), §4.2:
 * - item 5: ler elegíveis e indicações pede `Promotions.Read`; emitir, `Promotions.Manage`;
 * - item 4 e CE-04: limite atingido não impede o aceite, e a indicação fica "Convertida"
 *   com o motivo; orçamento recorrente não consome a indicação;
 * - `Referral.CodeNotFound`: código de outra empresa é inexistente (o pedido público o
 *   ignora em silêncio).
 */

/** Um amigo de telefone novo. */
function newFriend(label: string): { name: string; phone: string } {
  return { name: `${label} ${uniqueSuffix()}`, phone: uniqueMobilePhone() };
}

test.describe('Fluxo 18.6 — Volte sempre e indicação', () => {
  test.describe.configure({ timeout: 300_000 });

  // O add-on antes de qualquer leitura da empresa (cache de entitlements, `tests/CLAUDE.md`).
  test.beforeEach(async ({ authApi, tenant }) => {
    enableFeatureFlagDirect(tenant.tenantId, 'feature_leads');
    await apiCompleteOnboarding(authApi);
  });

  test('E56 @flow who only reads promotions sees the eligible parties and the referrals without issuing, and the referral code of another company does not exist', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const party = await setupCompletedParty(authApi, activityId, { daysAgo: 10 });
    const returnId = await apiCreatePromotion(
      authApi,
      promotionInput({
        name: 'Cupom de retorno',
        kind: 'PostEventReturn',
        rule: { issueAfterDays: 10, autoIssue: false },
        validFrom: tenantDayPlus(-60),
      }),
    );
    await apiCreatePromotion(authApi, referralInput());
    const { code } = await apiGetReferralCode(authApi, party.client.id);
    const friend = newFriend('Amigo');
    await apiCreateReferredLead(authApi, friend, code);
    const [referral] = await apiListReferrals(authApi);

    const reader = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, reader, async (page) => {
      await page.goto(`/app/promotions/${returnId}`);
      await expect(page.getByTestId(`eligible-events-client-${party.eventId}`)).toBeVisible({ timeout: 45_000 });
      for (const control of ['eligible-events-issue', 'eligible-events-expires-on', 'eligible-events-select-all']) {
        await expect(page.getByTestId(control), `${control} não aparece`).toHaveCount(0);
      }
      const batch = await reader.api.post(`/api/promotions/${returnId}/coupons/personal/batch`, {
        data: { eventIds: [party.eventId], expiresOn: null },
      });
      expect(batch.status()).toBe(403);

      await openReferrals(page);
      await expect(page.getByTestId(`referral-referred-${referral!.id}`)).toContainText(friend.name);
      await expect(page.getByTestId(`referral-status-${referral!.id}`)).toContainText('Registrada');
    });
    expect(await apiListCoupons(authApi, { promotionId: returnId })).toHaveLength(0);

    // A outra empresa também tem "Indique e ganhe" ativa: só o código é que não é dela.
    const other = await signupNewTenant();
    enableFeatureFlagDirect(other.tenantId, 'feature_leads');
    const otherApi = await createBearerApiContext(other.accessToken);
    let foreignCode: string;
    try {
      await apiCreatePromotion(otherApi, referralInput());
      foreignCode = (await apiGetReferralCode(otherApi, (await apiCreatePerson(otherApi)).id)).code;
    } finally {
      await otherApi.dispose();
    }

    const refused = newFriend('Recusado');
    await authPage.goto('/app/leads');
    await authPage.getByTestId('leads-kanban-quick-capture').click({ timeout: 45_000 });
    await authPage.getByTestId('quick-capture-name').fill(refused.name);
    await authPage.getByTestId('quick-capture-phone').fill(refused.phone);
    await authPage.getByTestId('quick-capture-referral-code').fill(foreignCode);
    const captured = authPage.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/leads'));
    await authPage.getByTestId('quick-capture-submit').click();
    const answer = await captured;
    expect(answer.status()).toBe(404);
    expect(await apiErrorCodes(answer)).toEqual(['Referral.CodeNotFound']);
    await expect(snack(authPage, 'Código de indicação não encontrado.')).toBeVisible();
    await expect(authPage.getByTestId('quick-capture-name'), 'a janela continua aberta').toHaveValue(refused.name);
    const leads = await unwrapList<{ name: string }>(await authApi.get('/api/leads?pageSize=100'));
    expect(leads.map((lead) => lead.name)).toEqual([friend.name]);

    // No link público, o pedido entra sem a indicação.
    const slug = uniqueCompanyAddress('codigo');
    await apiSetCompanySubdomain(authApi, slug);
    const visitor = newFriend('Pedido');
    const publicApi = await createPublicApiContext();
    try {
      const sent = await publicApi.post(`/api/public/leads/by-slug/${slug}`, {
        data: {
          name: visitor.name,
          whatsAppPhone: visitor.phone,
          desiredDate: tenantDayPlus(30),
          estimatedChildrenCount: 20,
          referralCode: foreignCode,
          website: '',
          captchaToken: null,
        },
      });
      await assertOk(sent, 'enviar o pedido com o código de outra empresa');
    } finally {
      await publicApi.dispose();
    }
    await authPage.goto(`/app/leads/${await apiLeadIdByName(authApi, visitor.name)}`);
    await expect(authPage.getByTestId('lead-form-referral-code'), 'sem quem indicou, o campo segue livre').toHaveValue('', {
      timeout: 45_000,
    });
    await expect(authPage.getByTestId('lead-form-referred-by')).toHaveCount(0);
    expect(await apiListReferrals(authApi)).toHaveLength(1);
  });

  test('E57 @flow the friend closes the party with the limit of who referred reached: the referral is converted with the reason; a recurring budget leaves it registered', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const referrer = await apiCreatePerson(authApi);
    // Um cupom por cliente: o primeiro amigo gasta o limite de quem indicou.
    const promotionId = await apiCreatePromotion(authApi, referralInput({ maxPerClient: 1 }));
    const { code } = await apiGetReferralCode(authApi, referrer.id);
    const [rewarded, overLimit, weekly] = [newFriend('Primeiro'), newFriend('Segundo'), newFriend('Semanal')];

    const firstBudget = await apiCreatePricedBudget(authApi, {
      activityIds: [activityId],
      clientId: await apiCreateReferredClient(authApi, rewarded, code),
    });
    await assertOk(await authApi.post(`/api/budgets/${firstBudget.id}/accept`), 'fechar a festa do primeiro amigo');

    const secondClient = await apiCreateReferredClient(authApi, overLimit, code);
    const secondBudget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: secondClient });
    await openBudgetForm(authPage, secondBudget.id, 'R$ 1.000,00');
    expect((await leaveDraftOnScreen(authPage, secondBudget.id, 'accept')).status, 'o aceite segue').toBe(200);
    expect(await apiListClientEvents(authApi, secondClient)).toHaveLength(1);

    const weeklyClient = await apiCreateReferredClient(authApi, weekly, code);
    const eventDate = tenantDayPlus(30);
    const weeklyBudget = await apiCreatePricedBudget(authApi, {
      activityIds: [activityId],
      clientId: weeklyClient,
      eventDate,
      recurrence: weeklySeries(eventDate, 3),
    });
    await assertOk(await authApi.post(`/api/budgets/${weeklyBudget.id}/accept`), 'fechar a festa semanal');
    expect(await apiListClientEvents(authApi, weeklyClient)).toHaveLength(3);

    await openReferrals(authPage);
    const row = (name: string) => authPage.getByTestId('referrals-table').locator('tr').filter({ hasText: name });
    const [reward] = await apiListCoupons(authApi, { promotionId });
    await expect(row(rewarded.name)).toContainText('Recompensada');
    await expect(row(rewarded.name)).toContainText(reward!.code);
    await expect(row(overLimit.name)).toContainText('Convertida');
    await expect(row(overLimit.name)).toContainText('Este cliente já atingiu o limite desta promoção.');
    await expect(row(weekly.name)).toContainText('Registrada');
    expect(await apiListCoupons(authApi, { promotionId }), 'só o primeiro amigo rendeu cupom').toHaveLength(1);
  });
});
