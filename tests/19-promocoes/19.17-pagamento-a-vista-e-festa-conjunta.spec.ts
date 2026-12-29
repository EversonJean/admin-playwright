import { APIRequestContext, Browser, Locator, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { extractTokenFromPublicUrl } from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiListClientEvents,
  leaveDraftOnScreen,
  openBudgetForm,
  openPublicBudget,
  saveBudgetForm,
  summaryTotal,
} from '../../helpers/budget-pricing';
import { acceptOnThePublicPage } from '../../helpers/event-date-check';
import { pdfContains } from '../../helpers/pdf-text';
import {
  apiCreatePaymentTemplate,
  apiCreatePerson,
  apiCreatePromotion,
  apiGetBudgetPromotion,
  apiPromotionSlotsUsed,
  createPublicUploadContext,
  PAYMENT_TEMPLATES,
  postBudgetPromotion,
  postPromotion,
  promotionInput,
  setupPromotionCatalog,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk } from '../../helpers/response';
import { loginAsRole, withSessionPage } from '../../helpers/setup-flows';
import { fakeCpf } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 19.17 — Pagamento à vista e festa conjunta
 * Diagrama: docs/fluxos/negocio-19.17-pagamento-a-vista-e-festa-conjunta.mmd
 * Cenário: docs/cenarios-de-teste/19-promocoes/19.17-pagamento-a-vista-e-festa-conjunta.md
 * (CF-01, CF-02, CF-03, CE-01, CE-02, CE-08, CE-09)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E74 a E77), §4.5:
 * - item 1: vale o modelo do orçamento, ou o padrão da empresa sem nenhum; a proposta enviada
 *   mantém desconto e parcelas, mesmo com o modelo desativado ou o padrão trocado;
 * - item 2: a festa conjunta mostra os dois responsáveis na proposta, no PDF e na festa;
 * - trocar o modelo ou desligar a marca tira a promoção ao salvar, com o motivo.
 */

const ONLY_CASH = 'Esta promoção vale só para: À vista no Pix.';
const NEEDS_JOINT_PARTY = "Marque 'Festa conjunta' no orçamento para usar esta promoção.";
const LEAVES_ON_SAVE = 'Do jeito que está na tela, a promoção sai do orçamento ao salvar.';
const SECOND_RESPONSIBLE = 'Marina Souza';

function cashPromotion(templateId: string) {
  return promotionInput({
    name: 'Pague à vista',
    publicTitle: 'Desconto no Pix à vista',
    kind: 'PaymentCondition',
    rule: { paymentTermsTemplateIds: [templateId] },
    slotsTotal: 1,
  });
}

const JOINT_PARTY_PROMOTION = promotionInput({
  name: 'Festa em dupla',
  publicTitle: 'Desconto para duas famílias',
  kind: 'JointParty',
  benefit: { type: 'Percentage', percent: 10 },
  slotsTotal: 1,
});

function promotionChip(page: Page, promotionId: string): Locator {
  return page.getByTestId(`budget-promotion-chip-${promotionId}`);
}

/** Abre o rascunho e espera a resposta das promoções que servem para ele. */
async function openWithPromotions(page: Page, budgetId: string, total: string): Promise<void> {
  const answered = page.waitForResponse((r) => r.url().includes(`/api/budgets/${budgetId}/applicable-promotions`), {
    timeout: 45_000,
  });
  await openBudgetForm(page, budgetId, total);
  expect((await answered).status(), 'GET /api/budgets/{id}/applicable-promotions').toBe(200);
}

/** "Aplicar" na promoção oferecida; o "Resumo" passa ao total dado. */
async function applyOnScreen(page: Page, promotionId: string, total: string): Promise<void> {
  await page.getByTestId(`budget-promotion-apply-${promotionId}`).click();
  await expect(page.getByTestId('budget-promotion-applied')).toBeVisible();
  await expect(summaryTotal(page)).toHaveText(total);
}

async function choosePaymentTemplate(page: Page, name: RegExp): Promise<void> {
  await page.getByTestId('budget-form-paymentTermsTemplateId').click();
  await page.getByRole('option', { name }).click();
}

function jointPartySwitch(page: Page): Locator {
  return page.getByTestId('budget-form-isJointParty').getByRole('switch');
}

/** "Enviar" na tela; devolve o token da proposta. */
async function sendOnScreen(page: Page, budgetId: string): Promise<string> {
  const sent = await leaveDraftOnScreen(page, budgetId, 'send');
  expect(sent.status, 'POST /api/budgets/{id}/send').toBe(200);
  return extractTokenFromPublicUrl(String(sent.body.data?.publicUrl));
}

/** O cliente abre a proposta, confere o total e aceita; `check` olha a proposta antes do aceite. */
async function acceptAsClient(
  browser: Browser,
  token: string,
  client: { cpf: string; eventDate: string },
  check: (proposal: Page) => Promise<void> = async () => {},
): Promise<void> {
  const proposal = await openPublicBudget(browser, token);
  try {
    await expect(proposal.getByTestId('public-budget-total')).toHaveText('R$ 900,00');
    await check(proposal);
    await acceptOnThePublicPage(proposal, client.cpf, client.eventDate);
  } finally {
    await proposal.context().close();
  }
}

/** A festa que o aceite criou tem o total de R$ 900,00; devolve o id. */
async function partyOf(api: APIRequestContext, clientId: string): Promise<string> {
  const parties = await apiListClientEvents(api, clientId);
  expect(parties.map((party) => party.total), 'uma festa, com o total da proposta').toEqual([900]);
  return parties[0]!.id;
}

/** Na aba "Financeiro", o plano de pagamento é o da proposta: uma parcela só, do total. */
async function expectSingleInstallment(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}`);
  await page.getByRole('tab', { name: 'Financeiro', exact: true }).click({ timeout: 45_000 });
  const rows = page.getByTestId('installments-view-table').locator('tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('À vista');
  await expect(rows).toContainText('R$ 900,00');
}

test.describe('Fluxo 19.17 — Pagamento à vista e festa conjunta', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E74 @flow the budget in the template of the promotion gets the discount, and the party keeps the total and the installment of the proposal with the template turned off after the send', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    await apiCreatePaymentTemplate(authApi, PAYMENT_TEMPLATES.threeTimes);
    const cashId = await apiCreatePaymentTemplate(authApi, PAYMENT_TEMPLATES.cash);
    const promotionId = await apiCreatePromotion(authApi, cashPromotion(cashId));
    const cpf = fakeCpf();
    const client = await apiCreatePerson(authApi, { document: cpf });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id, eventDate });

    // No padrão, "Em 3 vezes", ela não serve; com o modelo dela na tela, serve antes de salvar.
    await openWithPromotions(authPage, budget.id, 'R$ 1.000,00');
    await expect(promotionChip(authPage, promotionId)).toHaveCount(0);
    await choosePaymentTemplate(authPage, /^À vista no Pix/);
    await expect(promotionChip(authPage, promotionId)).toContainText('Desconto no Pix à vista');
    await saveBudgetForm(authPage, budget.id);
    await openWithPromotions(authPage, budget.id, 'R$ 1.000,00');
    await applyOnScreen(authPage, promotionId, 'R$ 900,00');
    await expect(authPage.getByTestId('budget-summary-promotion')).toHaveText('− R$ 100,00');
    const token = await sendOnScreen(authPage, budget.id);

    await assertOk(await authApi.post(`/api/payment-terms-templates/${cashId}/deactivate`), 'desativar o modelo');
    await acceptAsClient(browser, token, { cpf, eventDate }, async (proposal) => {
      await expect(proposal.getByText('Promoção Desconto no Pix à vista')).toBeVisible();
    });
    await expectSingleInstallment(authPage, await partyOf(authApi, client.id));
  });

  test('E74 @flow without a chosen template the default of the company counts, and changing the default after the send changes nothing on the proposal', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const cashId = await apiCreatePaymentTemplate(authApi, { ...PAYMENT_TEMPLATES.cash, isDefault: true });
    const promotionId = await apiCreatePromotion(authApi, cashPromotion(cashId));
    const cpf = fakeCpf();
    const client = await apiCreatePerson(authApi, { document: cpf });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id, eventDate });

    await openWithPromotions(authPage, budget.id, 'R$ 1.000,00');
    await applyOnScreen(authPage, promotionId, 'R$ 900,00');
    const token = await sendOnScreen(authPage, budget.id);

    await apiCreatePaymentTemplate(authApi, PAYMENT_TEMPLATES.threeTimes);
    await acceptAsClient(browser, token, { cpf, eventDate });
    await expectSingleInstallment(authPage, await partyOf(authApi, client.id));
  });

  test('E75 @flow the joint party gets the promotion, and both names show on the proposal, on the PDF and on the party', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, JOINT_PARTY_PROMOTION);
    const cpf = fakeCpf();
    const clientName = `Clara Dupla ${uniqueSuffix()}`;
    const client = await apiCreatePerson(authApi, { name: clientName, document: cpf });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id, eventDate });
    const bothNames = `${clientName} e ${SECOND_RESPONSIBLE}`;

    await openWithPromotions(authPage, budget.id, 'R$ 1.000,00');
    await expect(promotionChip(authPage, promotionId)).toHaveCount(0);
    await jointPartySwitch(authPage).click();
    await authPage.getByTestId('budget-form-secondResponsibleName').fill(SECOND_RESPONSIBLE);
    await expect(authPage.getByTestId('budget-form-responsibles')).toHaveText(`Responsáveis: ${bothNames}`);
    await saveBudgetForm(authPage, budget.id);
    await openWithPromotions(authPage, budget.id, 'R$ 1.000,00');
    await applyOnScreen(authPage, promotionId, 'R$ 900,00');
    const token = await sendOnScreen(authPage, budget.id);

    await acceptAsClient(browser, token, { cpf, eventDate }, async (proposal) => {
      await expect(proposal.getByTestId('public-budget-responsibles')).toHaveText(bothNames);
      const pdfUrl = await proposal.getByTestId('public-budget-pdf').getAttribute('href');
      const publicApi = await createPublicUploadContext();
      try {
        const pdf = await publicApi.get(new URL(pdfUrl!, proposal.url()).pathname);
        await assertOk(pdf, 'baixar o PDF da proposta');
        expect(pdfContains(await pdf.body(), `Responsáveis: ${bothNames}`), 'os dois nomes no PDF').toBe(true);
      } finally {
        await publicApi.dispose();
      }
    });
    await authPage.goto(`/app/events/${await partyOf(authApi, client.id)}`);
    await expect(authPage.getByTestId('event-detail-responsibles')).toHaveText(`Responsáveis: ${bothNames}`, {
      timeout: 45_000,
    });
  });

  test('E76 @flow changing the template or turning "Festa conjunta" off takes the promotion out on save, says why and gives the slot back', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    await apiCreatePaymentTemplate(authApi, PAYMENT_TEMPLATES.threeTimes);
    const cashId = await apiCreatePaymentTemplate(authApi, PAYMENT_TEMPLATES.cash);
    const cases = [
      {
        promotionId: await apiCreatePromotion(authApi, cashPromotion(cashId)),
        budgetFields: { paymentTermsTemplateId: cashId },
        undo: () => choosePaymentTemplate(authPage, /Padrão da empresa \(Em 3 vezes\)/),
        reason: ONLY_CASH,
      },
      {
        promotionId: await apiCreatePromotion(authApi, JOINT_PARTY_PROMOTION),
        budgetFields: { isJointParty: true, secondResponsibleName: SECOND_RESPONSIBLE },
        undo: () => jointPartySwitch(authPage).click(),
        reason: NEEDS_JOINT_PARTY,
      },
    ];

    for (const { promotionId, budgetFields, undo, reason } of cases) {
      const { id: clientId } = await apiCreatePerson(authApi);
      const { id } = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId }, budgetFields);
      await assertOk(await postBudgetPromotion(authApi, id, { promotionId }), 'aplicar a promoção');
      expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(1);

      await openBudgetForm(authPage, id, 'R$ 900,00');
      await undo();
      await expect(authPage.getByTestId('budget-promotion-warning')).toHaveText(`${LEAVES_ON_SAVE} ${reason}`);
      await saveBudgetForm(authPage, id);
      await expect(snack(authPage, `Orçamento atualizado. ${reason}`)).toBeVisible();

      expect(await apiGetBudgetPromotion(authApi, id)).toMatchObject({ promotion: null, total: 1000 });
      expect(await apiPromotionSlotsUsed(authApi, promotionId), 'a vaga voltou').toBe(0);
      await openWithPromotions(authPage, id, 'R$ 1.000,00');
      await expect(authPage.getByTestId('budget-promotion-applied')).toHaveCount(0);
      await expect(promotionChip(authPage, promotionId)).toHaveCount(0);
    }

    // O último é o da festa conjunta: o nome saiu com a marca.
    await jointPartySwitch(authPage).click();
    await expect(authPage.getByTestId('budget-form-secondResponsibleName')).toHaveValue('');
  });

  test('E77 @flow who cannot edit budgets does not apply the promotion', async ({ authApi, browser, tenant }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const cashId = await apiCreatePaymentTemplate(authApi, PAYMENT_TEMPLATES.cash);
    const cashPromotionId = await apiCreatePromotion(authApi, cashPromotion(cashId));
    const jointPromotionId = await apiCreatePromotion(authApi, JOINT_PARTY_PROMOTION);
    // O orçamento cumpre as duas condições: só a permissão barra.
    const budget = await apiCreatePricedBudget(
      authApi,
      { activityIds: [activityId] },
      { paymentTermsTemplateId: cashId, isJointParty: true, secondResponsibleName: SECOND_RESPONSIBLE },
    );

    const reader = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, reader, async (page) => {
      await openWithPromotions(page, budget.id, 'R$ 1.000,00');
      await expect(page.getByTestId('budget-promotion-none')).toHaveText(
        'Nenhuma promoção aplicada. Só dá para aplicar em rascunho, por quem edita o orçamento.',
      );
      for (const promotionId of [cashPromotionId, jointPromotionId]) {
        await expect(promotionChip(page, promotionId), 'ela serve para o orçamento').toBeVisible();
        await expect(page.getByTestId(`budget-promotion-apply-${promotionId}`)).toHaveCount(0);
        expect((await postBudgetPromotion(reader.api, budget.id, { promotionId })).status()).toBe(403);
      }
    });
    expect(await apiGetBudgetPromotion(authApi, budget.id)).toMatchObject({ promotion: null, total: 1000 });
  });

  test('E77 @flow the budget, the promotion and the payment template of another company do not answer', async ({
    authApi,
    authPage,
  }) => {
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const otherCatalog = await setupPromotionCatalog(otherApi);
      const otherCashId = await apiCreatePaymentTemplate(otherApi, { ...PAYMENT_TEMPLATES.cash, isDefault: true });
      const otherPromotionId = await apiCreatePromotion(otherApi, cashPromotion(otherCashId));
      const otherBudget = await apiCreatePricedBudget(otherApi, { activityIds: [otherCatalog.activityId] });

      const { activityId } = await setupPromotionCatalog(authApi);
      const cashId = await apiCreatePaymentTemplate(authApi, { ...PAYMENT_TEMPLATES.cash, isDefault: true });
      const promotionId = await apiCreatePromotion(authApi, cashPromotion(cashId));
      const budget = await apiCreatePricedBudget(authApi, { activityIds: [activityId] });

      await authPage.goto(`/app/budgets/${otherBudget.id}`);
      await expect(authPage.getByTestId('budget-form-load-error')).toContainText('Orçamento não encontrado.', {
        timeout: 45_000,
      });
      await authPage.goto(`/app/promotions/${otherPromotionId}`);
      await expect(authPage.getByTestId('promotion-detail-error')).toContainText('Promoção não encontrada.', {
        timeout: 45_000,
      });

      // Pela API: a própria promoção no orçamento alheio, e a alheia no próprio.
      expect((await postBudgetPromotion(authApi, otherBudget.id, { promotionId })).status()).toBe(404);
      expect((await postBudgetPromotion(authApi, budget.id, { promotionId: otherPromotionId })).status()).toBe(404);
      const refused = await postPromotion(authApi, cashPromotion(otherCashId));
      expect(refused.status(), 'a regra com o modelo de outra empresa').toBe(400);
      expect(await apiErrorCodes(refused)).toEqual(['Promotion.InvalidRestrictions']);

      expect((await apiGetBudgetPromotion(authApi, budget.id)).promotion).toBeNull();
      expect((await apiGetBudgetPromotion(otherApi, otherBudget.id)).promotion).toBeNull();
    } finally {
      await otherApi.dispose();
    }
  });
});
