import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiCreatePackage,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiGetEvent,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiGetBudgetPricing,
  apiListClientEvents,
  applyCloseByTotal,
  askCloseByTotal,
  leaveDraftOnScreen,
  openBudgetForm,
  openPublicBudget,
  postDiscountForTotal,
  postPreview,
  previewBody,
  saveBudgetForm,
  summaryTotal,
  weeklySeries,
} from '../../helpers/budget-pricing';
import { expectMaskedMoney, pickRemoteOption } from '../../helpers/catalog-pricing';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { setupPortalUser } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import { apiErrors } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 5.15 — Fechar o orçamento por valor
 * Diagrama: docs/fluxos/negocio-5.15-fechar-por-valor.mmd
 *
 * E6, E32, E33, E34 e E63 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§5,
 * PO-C, Etapa 379). R$ 94,50 por criança x 20 = R$ 1.890,00.
 */

const PARKING = { name: 'Estacionamento', amount: 110, passThroughToClient: true };
const UNSAVED_NOTICE = 'Há alterações não salvas';

test.describe('Fluxo 5.15 — Fechar o orçamento por valor', () => {
  test.describe.configure({ timeout: 180_000 });

  test('E6 @flow fechar por valor dá exatamente o total pedido na proposta do cliente e no evento aceito', async ({
    authApi,
    authPage,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    const activity = await apiCreateActivity(authApi, { price: 94.5 });
    const budget = await apiCreatePricedBudget(authApi, {
      activityIds: [activity.id],
      additionalCostLines: [PARKING],
    });

    await openBudgetForm(authPage, budget.id, 'R$ 2.000,00');
    await askCloseByTotal(authPage, 180_000);
    await expect(authPage.getByTestId('close-by-total-result')).toHaveText(
      'Vira um desconto de R$ 200,00 (10,58% do subtotal)',
    );
    await applyCloseByTotal(authPage);
    await expect(snack(authPage, 'Aplicado no formulário. Salve o orçamento para valer.')).toBeVisible();
    await expectMaskedMoney(authPage.getByTestId('budget-form-discountAmount'), '200,00');
    await expect(authPage.getByTestId('budget-form-discountReason')).toHaveValue('Valor fechado com o cliente');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.800,00');
    expect((await apiGetBudgetPricing(authApi, budget.id)).total, 'aplicar não salva').toBe(2000);
    await saveBudgetForm(authPage, budget.id);
    expect(await apiGetBudgetPricing(authApi, budget.id)).toMatchObject({ discountApplied: 200, total: 1800 });

    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);
    const publicPage = await openPublicBudget(browser, token);
    try {
      await expect(publicPage.getByTestId('public-budget-total')).toHaveText('R$ 1.800,00');
    } finally {
      await publicPage.context().close();
    }
    const publicApi = await createPublicApiContext();
    try {
      const { eventId } = await apiAcceptPublicBudget(publicApi, token);
      expect((await apiGetEvent(authApi, eventId)) as unknown as { total: number }).toMatchObject({ total: 1800 });
    } finally {
      await publicApi.dispose();
    }
  });

  test('E32 @flow série com término e custo repassado: o valor fechado é o da série inteira, e a soma dos eventos do aceite é exatamente ele', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const activity = await apiCreateActivity(authApi, { price: 94.5 });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(authApi, {
      activityIds: [activity.id],
      eventDate,
      recurrence: weeklySeries(eventDate, 3),
      additionalCostLines: [PARKING],
    });

    // 3 x (1.890 + 110). R$ 5.500,00 não divide por 3 em centavos: a sobra do rateio não pode se perder.
    await openBudgetForm(authPage, budget.id, 'R$ 6.000,00');
    await askCloseByTotal(authPage, 550_000);
    await expect(authPage.getByTestId('close-by-total-series')).toHaveText(
      'Este orçamento se repete: informe o total da série inteira, somando as 3 datas.',
    );
    await expect(authPage.getByTestId('close-by-total-result')).toHaveText(
      'Vira um desconto de R$ 500,00 (8,82% do subtotal)',
    );
    await applyCloseByTotal(authPage);
    await expect(summaryTotal(authPage)).toHaveText('R$ 5.500,00');
    await saveBudgetForm(authPage, budget.id);
    expect((await apiGetBudgetPricing(authApi, budget.id)).total).toBe(5500);

    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);
    const publicApi = await createPublicApiContext();
    try {
      await apiAcceptPublicBudget(publicApi, token);
    } finally {
      await publicApi.dispose();
    }
    const events = await apiListClientEvents(authApi, budget.clientId);
    expect(events, 'uma festa por data').toHaveLength(3);
    const cents = events.reduce((sum, e) => sum + Math.round(e.total * 100), 0);
    expect(cents, 'a soma das festas é o valor fechado').toBe(550_000);
  });

  test('E33 @flow orçamento novo com pacote que inclui pessoas: "Fechar por valor" só libera depois da prévia que reduz "Cobradas à parte", e o total salvo é o pedido', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await apiSetSettingParameter(authApi, 'FINANCIAL_TEAM_PRICE_PER_COLLABORATOR', 150);
    const clientName = `Cliente Valor ${uniqueSuffix()}`;
    const client = await apiCreateClient(authApi, { name: clientName });
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const pack = await apiCreatePackage(authApi, {
      activityIds: [activity.id],
      includedCollaborators: 2,
      pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild: 50 },
    });

    // As prévias com 3 pessoas ficam retidas até o teste soltar: é a janela em que o botão tem de esperar.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await authPage.route('**/api/budgets/pricing-preview', async (route) => {
      const body = route.request().postDataJSON() as { teamSize?: number };
      if (body.teamSize === 3) await gate;
      // O formulário cancela a prévia velha ao pedir outra; a rota dela já não existe.
      await route.continue().catch(() => undefined);
    });

    await authPage.goto('/app/budgets/quick');
    await expect(authPage.getByTestId('budget-form-page')).toBeVisible({ timeout: 45_000 });
    const closeByTotal = authPage.getByTestId('budget-form-close-by-total');
    await expect(closeByTotal, 'sem crianças não há preço').toBeDisabled();
    await expectMaskedMoney(authPage.getByTestId('budget-form-teamPrice'), '150,00');
    await pickRemoteOption(authPage, 'budget-form-clientId', clientName, client.id);
    await authPage.getByTestId('budget-form-eventDate').fill(tenantDayPlus(30));
    await authPage.getByTestId('budget-form-eventStartTime').fill('14:00');
    await authPage.getByTestId('budget-form-eventEndTime').fill('18:00');
    await authPage.getByTestId('budget-form-eventLocation').fill('Salão de festas E2E');
    await authPage.getByTestId('budget-form-packageId').click();
    await authPage.getByTestId(`budget-form-package-option-${pack.id}`).click();
    await authPage.getByTestId('budget-form-childrenCount').fill('20');
    const held = authPage.waitForRequest(
      (r) =>
        r.url().endsWith('/api/budgets/pricing-preview') &&
        (r.postDataJSON() as { teamSize?: number }).teamSize === 3,
    );
    await authPage.getByTestId('budget-form-teamSize').fill('3');
    await held;
    await expect(authPage.getByTestId('budget-form-billedTeamSize'), 'todas, até a prévia responder').toHaveValue('3');
    await expect(closeByTotal, 'a prévia ainda não respondeu').toBeDisabled();

    release();
    await expect(authPage.getByTestId('budget-form-billedTeamSize')).toHaveValue('1', { timeout: 30_000 });
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.150,00');
    await askCloseByTotal(authPage, 100_000);
    await expect(authPage.getByTestId('close-by-total-result')).toContainText('Vira um desconto de R$ 150,00');
    await applyCloseByTotal(authPage);
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.000,00');

    const created = authPage.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/budgets'),
    );
    await authPage.getByTestId('budget-form-save').click();
    const createdRes = await created;
    expect(createdRes.status(), 'POST /api/budgets').toBe(201);
    const { id } = ((await createdRes.json()) as { data: { id: string } }).data;
    expect(await apiGetBudgetPricing(authApi, id)).toMatchObject({
      teamSize: 3,
      billedTeamSize: 1,
      discountApplied: 150,
      total: 1000,
    });
  });

  test('E63 @flow valor fechado aplicado e não salvo: "Fechar orçamento" avisa; salvo, o aviso some e o evento nasce com o total pedido', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const activity = await apiCreateActivity(authApi, { price: 94.5 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] });

    await openBudgetForm(authPage, budget.id, 'R$ 1.890,00');
    await askCloseByTotal(authPage, 180_000);
    await expect(authPage.getByTestId('close-by-total-result')).toContainText('R$ 90,00');
    await applyCloseByTotal(authPage);
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.800,00');

    await authPage.getByTestId('budget-form-accept').click();
    await expect(authPage.getByTestId('confirm-message')).toContainText(UNSAVED_NOTICE);
    await authPage.getByTestId('confirm-cancel').click();
    await expect(authPage.getByTestId('confirm-ok')).toHaveCount(0);
    expect(await apiListClientEvents(authApi, budget.clientId), 'desistir não cria a festa').toEqual([]);
    await saveBudgetForm(authPage, budget.id);

    await openBudgetForm(authPage, budget.id, 'R$ 1.800,00');
    await authPage.getByTestId('budget-form-accept').click();
    await expect(authPage.getByTestId('confirm-message')).toContainText('Fechar este orçamento e gerar o evento?');
    await expect(authPage.getByTestId('confirm-message')).not.toContainText(UNSAVED_NOTICE);
    await authPage.getByTestId('confirm-cancel').click();
    await expect(authPage.getByTestId('confirm-ok')).toHaveCount(0);

    expect((await leaveDraftOnScreen(authPage, budget.id, 'accept')).status).toBe(200);
    expect((await apiListClientEvents(authApi, budget.clientId)).map((e) => e.total)).toEqual([1800]);
  });
});

twoTenantsTest.describe('Fluxo 5.15 — Isolamento e permissão', () => {
  twoTenantsTest(
    'E34 @flow atividade ou pacote da empresa B na conta é recusado na A como na prévia, e quem não tem budgets.read recebe 403',
    async ({ apiA, apiB, tenantA }) => {
      const mine = await apiCreateActivity(apiA, { price: 94.5 });
      const theirs = await apiCreateActivity(apiB, { price: 94.5 });
      const theirPackage = await apiCreatePackage(apiB, { activityIds: [theirs.id] });

      const own = await postDiscountForTotal(apiA, 1800, previewBody({ activityIds: [mine.id] }));
      expect(own.status(), 'a mesma conta com a atividade própria passa').toBe(200);

      for (const [what, composition] of [
        ['atividade', previewBody({ activityIds: [theirs.id] })],
        ['pacote', previewBody({ packageId: theirPackage.id })],
      ] as const) {
        const refused = await postDiscountForTotal(apiA, 1000, composition);
        expect(refused.status(), what).toBe(400);
        const errors = await apiErrors(refused);
        expect(errors, what).toHaveLength(1);
        expect(errors, `${what}: a mesma recusa da prévia`).toEqual(await apiErrors(await postPreview(apiA, composition)));
        const text = await refused.text();
        expect(text, 'não revela nada da outra empresa').not.toContain(theirs.name);
        expect(text).not.toContain(theirPackage.name);
      }

      const portal = await setupPortalUser(apiA, tenantA.tenantId);
      try {
        const forbidden = await postDiscountForTotal(portal.portalApi, 1800, previewBody({ activityIds: [mine.id] }));
        expect(forbidden.status()).toBe(403);
      } finally {
        await portal.portalApi.dispose();
      }
    },
  );
});
