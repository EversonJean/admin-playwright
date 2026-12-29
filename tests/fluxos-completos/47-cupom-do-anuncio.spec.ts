import { APIRequestContext, Browser, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiListNotifications } from '../../helpers/api-entities';
import { apiSendBudget, createPublicApiContext, extractTokenFromPublicUrl } from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiListClientEvents,
  openBudgetForm,
  openPublicBudget,
  saveBudgetForm,
  summaryTotal,
} from '../../helpers/budget-pricing';
import { apiSetCompanySubdomain, systemUrl, uniqueCompanyAddress } from '../../helpers/company-address';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { acceptOnThePublicPage, numericEventDate } from '../../helpers/event-date-check';
import {
  apiApplyCoupon,
  apiCouponRedemptions,
  apiCreatePerson,
  apiCreatePromotion,
  apiGetBudgetPromotion,
  apiIssueCoupon,
  apiIssueCouponBatch,
  apiLeadIdByName,
  apiPromotionSlotsUsed,
  applyCouponOnProposal,
  applyCouponOnScreen,
  convertLeadOnScreen,
  openClientPage,
  promotionInput,
  setupPromotionCatalog,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { fakeCpf, uniqueMobilePhone } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';

/**
 * Fluxo completo: o cliente informa o cupom, no pedido de orçamento e na proposta
 * Diagrama: docs/fluxos/negocio-18.4-cliente-informa-o-cupom.mmd
 * Cenário: docs/cenarios-de-teste/18-promocoes/18.4-cliente-informa-o-cupom.md
 * (CF-01 a CF-04, CE-04, CE-05, CE-06, CE-12); o lote do E7 é o do 18.2
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E5, E6, E7, E21, E40, E41 e E42):
 * - §3.4 item 1: `?cupom=` preenche o pedido; a vaga é ocupada na conversão, e a
 *   promoção esgotada nessa hora não impede o orçamento;
 * - §3.4 item 2: na proposta o cupom baixa o total sem trocar o link, grava a versão
 *   "Cupom do cliente" e avisa o gestor; prejuízo recusa sem dizer o motivo ao cliente;
 *   só sai pela página o que o próprio cliente aplicou;
 * - §2.7 e decisão 35: cupom pessoal de outra pessoa ou de outra empresa é "não encontrado".
 */

const AD = promotionInput({
  name: 'Anúncio do Dia das Crianças',
  publicTitle: 'Festa do Dia das Crianças com desconto',
  benefit: { type: 'Percentage', percent: 15 },
});

const NOT_FOUND = 'Cupom não encontrado.';

/** O pedido de orçamento pelo link público, com o cupom; devolve o id do lead. */
async function requestWithCoupon(api: APIRequestContext, slug: string, couponCode: string): Promise<string> {
  const name = `Pedido com cupom ${uniqueSuffix()}`;
  const publicApi = await createPublicApiContext();
  try {
    const sent = await publicApi.post(`/api/public/leads/by-slug/${slug}`, {
      data: {
        name,
        whatsAppPhone: uniqueMobilePhone(),
        desiredDate: tenantDayPlus(30),
        estimatedChildrenCount: 20,
        couponCode,
        website: '',
        captchaToken: null,
      },
    });
    await assertOk(sent, 'enviar o pedido de orçamento');
  } finally {
    await publicApi.dispose();
  }
  return apiLeadIdByName(api, name);
}

/** Rascunho de R$ 1.000,00 de um cliente novo. */
async function partyBudget(api: APIRequestContext, activityId: string) {
  const { id: clientId } = await apiCreatePerson(api);
  return apiCreatePricedBudget(api, { activityIds: [activityId], clientId });
}

/** Orçamento de R$ 1.000,00 enviado, com o token do link. */
async function sentBudget(api: APIRequestContext, activityId: string, clientId: string) {
  const eventDate = tenantDayPlus(30);
  const { id } = await apiCreatePricedBudget(api, { activityIds: [activityId], clientId, eventDate });
  const { publicUrl } = await apiSendBudget(api, id);
  return { id, eventDate, token: extractTokenFromPublicUrl(publicUrl) };
}

async function onProposal(browser: Browser, token: string, run: (page: Page) => Promise<void>): Promise<void> {
  const page = await openPublicBudget(browser, token);
  try {
    await run(page);
  } finally {
    await page.context().close();
  }
}

/** Preenche um campo do pedido e espera a conferência do cupom que ele dispara. */
async function fillAndCheck(page: Page, testId: string, value: string): Promise<void> {
  const checked = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/by-slug\/[^/]+\/coupon$/.test(r.url()),
  );
  await page.getByTestId(testId).fill(value);
  expect((await checked).status(), 'conferência do cupom').toBe(200);
}

test.describe('Fluxo completo 47 — cupom do anúncio', () => {
  test.describe.configure({ timeout: 300_000 });

  // O add-on antes de qualquer leitura da empresa (cache de entitlements, `tests/CLAUDE.md`).
  test.beforeEach(async ({ authApi, tenant }) => {
    enableFeatureFlagDirect(tenant.tenantId, 'feature_leads');
    await apiCompleteOnboarding(authApi);
  });

  test('E5 @flow the link of the ad brings the coupon filled in, and the budget made from the lead already has the discount', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId, activityName } = await setupPromotionCatalog(authApi);
    await apiSetCompanySubdomain(authApi, uniqueCompanyAddress('anuncio'));
    const promotionId = await apiCreatePromotion(authApi, { ...AD, slotsTotal: 20, showRemainingSlots: true });
    const coupon = await apiIssueCoupon(authApi, promotionId, 'public', { code: 'DIADASCRIANCAS', channel: 'Instagram' });
    expect(coupon.link, 'o link do anúncio leva o cupom').toContain('cupom=DIADASCRIANCAS');
    const leadName = `Pedido do anúncio ${uniqueSuffix()}`;

    const visitor = await openClientPage(browser, coupon.link);
    try {
      await expect(visitor.getByTestId('public-lead-coupon')).toHaveValue('DIADASCRIANCAS', { timeout: 45_000 });
      const check = visitor.getByTestId('public-lead-coupon-check');
      await expect(check).toContainText('Cupom válido.');
      await expect(check).toContainText('Desconto de 15%.');
      await expect(check).toContainText(`Válido até ${numericEventDate(coupon.expiresOn)}`);
      await expect(check).toContainText('Restam 20 vagas');
      await visitor.getByTestId('public-lead-name').fill(leadName);
      await visitor.getByTestId('public-lead-phone').fill(uniqueMobilePhone());
      await visitor.getByTestId('public-lead-date').fill(tenantDayPlus(30));
      await visitor.getByTestId('public-lead-time').fill('14:00');
      await visitor.getByTestId('public-lead-children').fill('20');
      await visitor.getByTestId('public-lead-location').fill('Salão do bairro');
      await visitor.getByTestId('public-lead-submit').click();
      await expect(visitor.getByTestId('public-lead-submitted')).toBeVisible();
    } finally {
      await visitor.context().close();
    }
    expect(await apiPromotionSlotsUsed(authApi, promotionId), 'o pedido não ocupa vaga').toBe(0);

    const leadId = await apiLeadIdByName(authApi, leadName);
    await authPage.goto(`/app/leads/${leadId}`);
    await expect(authPage.getByTestId('lead-form-coupon')).toHaveText('Cupom do cliente: DIADASCRIANCAS · válido', {
      timeout: 45_000,
    });

    // O orçamento nasce com a promoção reservada, e o desconto acompanha os itens.
    const budgetId = await convertLeadOnScreen(authPage, leadId);
    await expect(authPage.getByTestId('budget-promotion-applied')).toContainText('Cupom DIADASCRIANCAS');
    await expect(authPage.getByTestId('budget-promotion-details')).toContainText(
      'Cupom do cliente, informado no pedido de orçamento',
    );
    expect(await apiPromotionSlotsUsed(authApi, promotionId), 'a vaga é de quem tem orçamento').toBe(1);
    await authPage.getByTestId('budget-form-add-item').click();
    await authPage.getByTestId('budget-form-item-activity-0').click();
    await authPage.getByRole('option', { name: activityName }).click();
    await expect(authPage.getByTestId('budget-summary-items')).toHaveText('R$ 1.000,00');
    await expect(authPage.getByTestId('budget-summary-promotion-label')).toHaveText(
      'Promoção Festa do Dia das Crianças com desconto',
    );
    await expect(authPage.getByTestId('budget-summary-promotion')).not.toHaveText('− R$ 0,00');
    await saveBudgetForm(authPage, budgetId);

    const budget = await apiGetBudgetPromotion(authApi, budgetId);
    expect(budget.promotion).toMatchObject({ couponCode: 'DIADASCRIANCAS', appliedBy: 'ClientLeadForm' });
    expect(budget.promotion!.discountAmount, '15% do subtotal').toBeCloseTo(budget.subtotal * 0.15, 2);
    expect(budget.total).toBeCloseTo(budget.subtotal * 0.85, 2);
  });

  test('E6 @flow the client types the coupon on the proposal, the total drops, the client accepts, and the manager is told', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, AD);
    const coupon = await apiIssueCoupon(authApi, promotionId, 'public', { code: 'DIADASCRIANCAS' });
    const cpf = fakeCpf();
    const client = await apiCreatePerson(authApi, { document: cpf });
    const budget = await sentBudget(authApi, activityId, client.id);

    await onProposal(browser, budget.token, async (proposal) => {
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 1.000,00');
      expect(await applyCouponOnProposal(proposal, 'diadascriancas')).toBe(200);
      await expect(snack(proposal, 'Cupom aplicado. O total da proposta foi atualizado.')).toBeVisible();
      await expect(proposal.getByTestId('public-budget-promotion')).toHaveText('− R$ 150,00');
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 850,00');
      // O mesmo link, sem reenvio, aceita a proposta.
      await acceptOnThePublicPage(proposal, cpf, budget.eventDate);
    });
    const [party] = await apiListClientEvents(authApi, client.id);
    expect(party?.total).toBe(850);
    expect((await apiCouponRedemptions(authApi, coupon.id)).map((use) => use.status)).toEqual(['Confirmed']);

    // O sino avisa o gestor e abre o orçamento, com a versão "Cupom do cliente".
    await authPage.goto('/app/budgets/list');
    await authPage.getByTestId('notification-bell').click({ timeout: 45_000 });
    const notice = authPage.locator('[data-testid^="notification-open-"]').filter({
      hasText: 'O cliente aplicou um cupom na proposta',
    });
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText('Cupom DIADASCRIANCAS: desconto de R$ 150,00 no orçamento.');
    await notice.click();
    await authPage.waitForURL(new RegExp(`/app/budgets/${budget.id}`));
    const sentVersion = authPage.getByTestId('budget-version-row-1');
    await expect(sentVersion).toContainText('Enviado', { timeout: 45_000 });
    await expect(sentVersion).toContainText('R$ 1.000,00');
    const couponVersion = authPage.getByTestId('budget-version-row-2');
    await expect(couponVersion).toContainText('Cupom do cliente');
    await expect(couponVersion).toContainText('R$ 850,00');
  });

  test('E7 @flow a code of a batch used in one budget does not apply to another', async ({ authApi, authPage }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, promotionInput());
    const { coupons } = await apiIssueCouponBatch(authApi, promotionId, 2);
    expect(coupons).toHaveLength(2);
    const [used, free] = coupons;
    const [first, second] = [await partyBudget(authApi, activityId), await partyBudget(authApi, activityId)];

    await openBudgetForm(authPage, first.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, used!.code)).toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 900,00');

    await openBudgetForm(authPage, second.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, used!.code)).toBe(409);
    await expect(authPage.getByTestId('budget-promotion-error')).toHaveText('Este cupom já foi usado.');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.000,00');

    expect(await applyCouponOnScreen(authPage, free!.code), 'o outro código do lote vale').toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 900,00');
  });

  test('E21 @flow the conversion of the lead takes the slot; with the promotion sold out by then, the budget is born without the discount', async ({
    authApi,
    authPage,
  }) => {
    await setupPromotionCatalog(authApi);
    const slug = uniqueCompanyAddress('vaga');
    await apiSetCompanySubdomain(authApi, slug);
    const promotionId = await apiCreatePromotion(authApi, promotionInput({ slotsTotal: 1 }));
    await apiIssueCoupon(authApi, promotionId, 'public', { code: 'ULTIMAVAGA' });
    const [firstLead, secondLead] = [
      await requestWithCoupon(authApi, slug, 'ULTIMAVAGA'),
      await requestWithCoupon(authApi, slug, 'ULTIMAVAGA'),
    ];
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(0);

    await convertLeadOnScreen(authPage, firstLead);
    await expect(authPage.getByTestId('budget-promotion-applied')).toContainText('Cupom ULTIMAVAGA');
    expect(await apiPromotionSlotsUsed(authApi, promotionId), 'a conversão ocupa a vaga').toBe(1);

    // O pedido entrou com o cupom válido, e a vaga acabou antes da conversão.
    await authPage.goto(`/app/leads/${secondLead}`);
    await expect(authPage.getByTestId('lead-form-coupon')).toHaveText('Cupom do cliente: ULTIMAVAGA · válido', {
      timeout: 45_000,
    });
    const budgetId = await convertLeadOnScreen(authPage, secondLead);
    const notice = authPage.getByTestId('budget-promotion-client-coupon');
    await expect(notice).toContainText('Cupom do cliente não aplicado: Promoção esgotada.');
    await expect(notice).toContainText('Código informado: ULTIMAVAGA.');
    await expect(authPage.getByTestId('budget-promotion-applied')).toHaveCount(0);
    expect(await apiGetBudgetPromotion(authApi, budgetId)).toMatchObject({ status: 'Draft', promotion: null });
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);
  });

  test('E40 @flow the personal coupon only works for its owner, on the request and on the proposal; the one of another company is never found', async ({
    authApi,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const slug = uniqueCompanyAddress('pessoal');
    await apiSetCompanySubdomain(authApi, slug);
    const ownerPhone = uniqueMobilePhone();
    const owner = await apiCreatePerson(authApi, { phone: ownerPhone });
    const stranger = await apiCreatePerson(authApi, { phone: uniqueMobilePhone() });
    const promotionId = await apiCreatePromotion(
      authApi,
      promotionInput({ kind: 'Manual', benefit: { type: 'FixedAmount', amount: 150 } }),
    );
    const coupon = await apiIssueCoupon(authApi, promotionId, 'personal', { clientId: owner.id });

    // No pedido: outro telefone não acha o cupom; o do dono, sim.
    const visitor = await openClientPage(browser, systemUrl(`/leads/by-slug/${slug}`));
    try {
      const check = visitor.getByTestId('public-lead-coupon-check');
      await expect(visitor.getByTestId('public-lead-form-card')).toBeVisible({ timeout: 45_000 });
      await visitor.getByTestId('public-lead-phone').fill(uniqueMobilePhone());
      await fillAndCheck(visitor, 'public-lead-coupon', coupon.code);
      await expect(check).toContainText(NOT_FOUND);
      await fillAndCheck(visitor, 'public-lead-phone', ownerPhone);
      await expect(check).toContainText('Cupom válido.');
    } finally {
      await visitor.context().close();
    }

    // Na proposta: a de outra pessoa recusa; a do dono aplica.
    const strangerBudget = await sentBudget(authApi, activityId, stranger.id);
    await onProposal(browser, strangerBudget.token, async (proposal) => {
      expect(await applyCouponOnProposal(proposal, coupon.code)).toBe(404);
      await expect(proposal.getByTestId('public-budget-coupon-error')).toHaveText(NOT_FOUND);
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 1.000,00');
    });

    // Na outra empresa, o cupom não existe nem com o telefone do dono.
    const other = await signupNewTenant();
    enableFeatureFlagDirect(other.tenantId, 'feature_leads');
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const otherCatalog = await setupPromotionCatalog(otherApi);
      const otherSlug = uniqueCompanyAddress('outra');
      await apiSetCompanySubdomain(otherApi, otherSlug);
      const samePhone = await apiCreatePerson(otherApi, { phone: ownerPhone });
      const otherBudget = await sentBudget(otherApi, otherCatalog.activityId, samePhone.id);

      const otherVisitor = await openClientPage(browser, systemUrl(`/leads/by-slug/${otherSlug}`));
      try {
        await expect(otherVisitor.getByTestId('public-lead-form-card')).toBeVisible({ timeout: 45_000 });
        await otherVisitor.getByTestId('public-lead-phone').fill(ownerPhone);
        await fillAndCheck(otherVisitor, 'public-lead-coupon', coupon.code);
        await expect(otherVisitor.getByTestId('public-lead-coupon-check')).toContainText(NOT_FOUND);
      } finally {
        await otherVisitor.context().close();
      }
      await onProposal(browser, otherBudget.token, async (proposal) => {
        expect(await applyCouponOnProposal(proposal, coupon.code)).toBe(404);
        await expect(proposal.getByTestId('public-budget-coupon-error')).toHaveText(NOT_FOUND);
      });
    } finally {
      await otherApi.dispose();
    }

    const ownerBudget = await sentBudget(authApi, activityId, owner.id);
    await onProposal(browser, ownerBudget.token, async (proposal) => {
      expect(await applyCouponOnProposal(proposal, coupon.code)).toBe(200);
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 850,00');
    });
  });

  test('E41 @flow a coupon that would lose money: the client is not told why, the manager is, and the proposal is still accepted for the old total', async ({
    authApi,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, promotionInput({ benefit: { type: 'FixedAmount', amount: 900 } }));
    await apiIssueCoupon(authApi, promotionId, 'public', { code: 'QUASEGRATIS' });
    const cpf = fakeCpf();
    const client = await apiCreatePerson(authApi, { document: cpf });
    const budget = await sentBudget(authApi, activityId, client.id);

    await onProposal(browser, budget.token, async (proposal) => {
      // Duas tentativas: o gestor recebe um aviso só.
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await applyCouponOnProposal(proposal, 'QUASEGRATIS')).toBe(409);
        await expect(proposal.getByTestId('public-budget-coupon-error')).toHaveText(
          'Este cupom não pode ser aplicado a este orçamento. Fale com a empresa.',
        );
      }
      await expect(proposal.locator('body'), 'o motivo não aparece ao cliente').not.toContainText(/margem|preju[ií]zo/i);
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 1.000,00');

      const notices = (await apiListNotifications(authApi)).filter((n) => n.type === 'ClientCouponRefused');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        title: 'Cupom do cliente recusado',
        message: 'O cliente tentou usar o cupom QUASEGRATIS, que deixaria o orçamento no prejuízo.',
      });

      await acceptOnThePublicPage(proposal, cpf, budget.eventDate);
    });
    const [party] = await apiListClientEvents(authApi, client.id);
    expect(party?.total).toBe(1000);
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(0);
  });

  test('E42 @flow the client removes the coupon applied by them: total and slot go back in another version; the promotion of the team does not leave through the page', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, { ...AD, slotsTotal: 2 });
    await apiIssueCoupon(authApi, promotionId, 'public', { code: 'DIADASCRIANCAS' });
    const client = await apiCreatePerson(authApi);
    const budget = await sentBudget(authApi, activityId, client.id);

    await onProposal(browser, budget.token, async (proposal) => {
      expect(await applyCouponOnProposal(proposal, 'DIADASCRIANCAS')).toBe(200);
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 850,00');
      expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);
      await proposal.getByTestId('public-budget-coupon-remove').click();
      await expect(snack(proposal, 'Cupom removido. O total da proposta foi atualizado.')).toBeVisible();
      await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 1.000,00');
      await expect(proposal.getByTestId('public-budget-coupon-code'), 'o campo reaparece').toBeVisible();
    });
    expect(await apiPromotionSlotsUsed(authApi, promotionId), 'a vaga voltou').toBe(0);

    await authPage.goto(`/app/budgets/${budget.id}`);
    for (const [version, total] of [[2, 'R$ 850,00'], [3, 'R$ 1.000,00']] as const) {
      const row = authPage.getByTestId(`budget-version-row-${version}`);
      await expect(row).toContainText('Cupom do cliente', { timeout: 45_000 });
      await expect(row).toContainText(total);
    }

    // A promoção que a equipe aplicou: sem botão na página, e a rota pública a mantém.
    const byTeam = await partyBudget(authApi, activityId);
    await apiApplyCoupon(authApi, byTeam.id, 'DIADASCRIANCAS');
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, byTeam.id)).publicUrl);
    await onProposal(browser, token, async (proposal) => {
      await expect(proposal.getByTestId('public-budget-coupon')).toContainText('Promoção aplicada');
      await expect(proposal.getByTestId('public-budget-coupon-remove')).toHaveCount(0);
    });
    const publicApi = await createPublicApiContext();
    try {
      const refused = await publicApi.delete(`/api/public/budgets/${token}/coupon`);
      expect(refused.status()).toBe(409);
      expect(await apiErrorCodes(refused)).toEqual(['PublicBudget.CouponNotAllowed']);
      const kept = await publicApi.get(`/api/public/budgets/${token}`);
      expect((await readJson<{ total: number }>(kept)).total).toBe(850);
    } finally {
      await publicApi.dispose();
    }
  });
});
