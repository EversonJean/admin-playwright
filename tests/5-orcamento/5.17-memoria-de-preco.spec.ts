import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateClient, apiCreatePackage } from '../../helpers/api-entities';
import { apiGetEvent, apiSendBudget, createPublicApiContext, extractTokenFromPublicUrl } from '../../helpers/api-event-flow';
import {
  apiCloseParty,
  apiCreatePricedBudget,
  apiGetBudgetPricing,
  apiListPricedVersions,
  leaveDraftOnScreen,
  openBudgetForm,
  openInNewTab,
  percentDiscount,
  saveBudgetForm,
  saveSentBudgetForm,
  setupCostAndLimits,
  summaryTotal,
} from '../../helpers/budget-pricing';
import {
  completeEventInThePastDirect,
  seedConnectedWhatsappTenantDirect,
  whatsAppTemplateIdByNameDirect,
} from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import { fakeWhatsApp } from '../../helpers/fake-providers';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { loginWithoutPermissions, withSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import { digitsOf, enableWhatsAppFeaturesDirect, fakeMessagesTo, uniquePhoneE164 } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 5.17 — Memória de preço do orçamento
 * Diagrama: docs/fluxos/negocio-5.17-memoria-de-preco.mmd
 *
 * E8, E41, E42, E43 e E64 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§7,
 * PO-E, Etapa 381). R$ 1.000,00 com 2 pessoas (R$ 250,00) e imposto de 6%: margem
 * de R$ 690,00 e piso de R$ 265,96.
 */

const SENT_MARGIN = 'Margem estimada no envio: R$ 690,00 (69,0%) · piso R$ 265,96';

const brDate = (iso: string): string => iso.slice(0, 10).split('-').reverse().join('/');

/** Empresa com o WhatsApp de mentira conectado, e um rascunho de R$ 1.000,00 de um cliente com celular. */
async function setupWhatsAppDraft(authApi: Parameters<typeof apiCreateClient>[0], tenantId: string) {
  enableWhatsAppFeaturesDirect(tenantId);
  seedConnectedWhatsappTenantDirect(tenantId, [whatsAppTemplateIdByNameDirect('orcamento_pronto')]);
  await apiCompleteOnboarding(authApi);
  await setupCostAndLimits(authApi);
  const phone = uniquePhoneE164();
  const client = await apiCreateClient(authApi, { phone: digitsOf(phone).slice(2) });
  const activity = await apiCreateActivity(authApi, { price: 50 });
  const budget = await apiCreatePricedBudget(authApi, { clientId: client.id, activityIds: [activity.id] });
  return { phone, budget };
}

test.describe('Fluxo 5.17 — Memória de preço do orçamento', () => {
  test.describe.configure({ timeout: 180_000 });

  // E8 — §7 back 1 a 3; cenário 5.17, CF-01 e CF-02.
  test('E8 @flow o orçamento mostra as festas anteriores do cliente, e a versão enviada mostra a margem do envio', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const packageName = `Pacote de festa ${uniqueSuffix()}`;
    const pack = await apiCreatePackage(authApi, { name: packageName, activityIds: [activity.id] });
    const client = await apiCreateClient(authApi);
    const past = await apiCloseParty(authApi, {
      clientId: client.id,
      activityIds: [activity.id],
      eventDate: tenantDayPlus(10),
    });
    // A festa não nasce no passado: vai para ontem direto no banco.
    completeEventInThePastDirect(past.eventId, 20);
    const pastDate = ((await apiGetEvent(authApi, past.eventId)) as unknown as { eventDate: string }).eventDate;
    const futureDate = tenantDayPlus(20);
    const future = await apiCloseParty(
      authApi,
      { clientId: client.id, activityIds: [], packageId: pack.id, childrenCount: 30, eventDate: futureDate },
      percentDiscount(10),
    );
    const budget = await apiCreatePricedBudget(authApi, { clientId: client.id, activityIds: [activity.id] });

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    const rows = authPage.getByTestId('price-memory-list').locator('> li');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute('data-testid', `price-memory-event-${future.eventId}`);
    await expect(rows.nth(0)).toContainText(brDate(futureDate));
    await expect(rows.nth(0)).toContainText('30 crianças');
    await expect(rows.nth(0).getByTestId('price-memory-scheduled')).toHaveText('agendada');
    await expect(rows.nth(0).getByTestId('price-memory-package')).toHaveText(packageName);
    await expect(rows.nth(0).getByTestId('price-memory-total')).toHaveText('R$ 1.350,00');
    await expect(rows.nth(0).getByTestId('price-memory-per-child')).toHaveText('R$ 45,00 por criança');
    await expect(rows.nth(0).getByTestId('price-memory-discount')).toHaveText('desconto R$ 150,00 (10%)');

    await expect(rows.nth(1)).toHaveAttribute('data-testid', `price-memory-event-${past.eventId}`);
    await expect(rows.nth(1)).toContainText(brDate(pastDate));
    await expect(rows.nth(1)).toContainText('20 crianças');
    await expect(rows.nth(1).getByTestId('price-memory-scheduled')).toHaveCount(0);
    await expect(rows.nth(1).getByTestId('price-memory-total')).toHaveText('R$ 1.000,00');
    await expect(rows.nth(1).getByTestId('price-memory-discount')).toHaveText('sem desconto');
    await expect(summaryTotal(authPage), 'nenhum preço é sugerido').toHaveText('R$ 1.000,00');

    const eventTab = await openInNewTab(authPage, authPage.getByTestId(`price-memory-open-${future.eventId}`));
    await expect(eventTab).toHaveURL(new RegExp(`/app/events/${future.eventId}$`), { timeout: 45_000 });
    await eventTab.close();

    expect((await leaveDraftOnScreen(authPage, budget.id, 'send')).status).toBe(200);
    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await expect(authPage.getByTestId('budget-version-row-1')).toContainText('Enviado');
    await expect(authPage.getByTestId('budget-version-margin-1')).toHaveText(SENT_MARGIN);
  });

  // E41 — §7 back 4; cenário 5.17, CF-03.
  test('E41 @flow o rascunho enviado por WhatsApp ganha a versão com margem e piso; o envio recusado pelo provedor e o reenvio não gravam versão', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { phone, budget } = await setupWhatsAppDraft(authApi, tenant.tenantId);
    const sendButton = authPage.getByTestId('budget-form-send-whatsapp');
    const sendOnScreen = async (): Promise<number> => {
      const response = authPage.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/budgets/${budget.id}/send-whatsapp`),
      );
      await sendButton.click();
      return (await response).status();
    };

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await expect(authPage.getByTestId('budget-versions-empty')).toContainText('Nenhum envio registrado ainda.');
    await fakeWhatsApp.failMessagesTo(phone, 10, 400);
    try {
      expect(await sendOnScreen(), 'o provedor recusou').toBeGreaterThanOrEqual(400);
    } finally {
      await fakeWhatsApp.failMessagesTo(phone, 0);
    }
    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Draft');
    expect(await apiListPricedVersions(authApi, budget.id), 'recusado não grava versão').toEqual([]);

    const since = new Date().toISOString();
    expect(await sendOnScreen()).toBe(200);
    await expect(snack(authPage, 'Orçamento enviado por template')).toBeVisible();
    await expect(authPage.getByTestId('budget-version-row-1')).toContainText('Enviado');
    await expect(authPage.getByTestId('budget-version-margin-1')).toHaveText(SENT_MARGIN);
    await expect.poll(async () => (await fakeMessagesTo(phone, since)).length).toBe(1);

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    expect(await sendOnScreen(), 'reenvio').toBe(200);
    await expect.poll(async () => (await fakeMessagesTo(phone, since)).length, { message: 'a mensagem sai de novo' }).toBe(2);
    await expect(authPage.getByTestId('budget-version-row-1')).toBeVisible();
    await expect(authPage.getByTestId('budget-version-row-2')).toHaveCount(0);
    const versions = await apiListPricedVersions(authApi, budget.id);
    expect(versions.map((v) => [v.version, v.reason])).toEqual([[1, 'Sent']]);
    expect(versions[0]!.pricingFacts).toMatchObject({ marginAmount: 690, floorPrice: 265.96 });
  });

  // E8 e E42 — §7 back 3; cenário 5.17, CE-03.
  test('E42 @flow sem pricing.viewmargin o histórico de versões vem sem margem nem piso', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] });
    await apiSendBudget(authApi, budget.id);
    expect((await apiListPricedVersions(authApi, budget.id))[0]!.pricingFacts, 'o Dono vê').not.toBeNull();

    const session = await loginWithoutPermissions(tenant.tenantId, ['pricing.viewmargin']);
    await withSessionPage(browser, session, async (page) => {
      const versions = await apiListPricedVersions(session.api, budget.id);
      expect(versions.map((v) => [v.version, v.pricingFacts ?? null])).toEqual([[1, null]]);

      await openBudgetForm(page, budget.id, 'R$ 1.000,00');
      await expect(page.getByTestId('budget-version-row-1')).toContainText('Enviado');
      await expect(page.getByTestId('budget-version-row-1')).toContainText('R$ 1.000,00');
      await expect(page.getByTestId('budget-version-margin-1')).toHaveCount(0);
      await expect(page.getByTestId('budget-versions-timeline')).not.toContainText(/margem|piso/i);
    });
  });

  // E42 — §7 back 2 e regra 4; cenário 5.17, CE-02.
  test('E42 @flow sem events.read as festas anteriores ficam indisponíveis e o orçamento é salvo normalmente', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const { clientId } = await apiCloseParty(authApi, { activityIds: [activity.id], eventDate: tenantDayPlus(20) });
    const budget = await apiCreatePricedBudget(authApi, { clientId, activityIds: [activity.id] });

    const session = await loginWithoutPermissions(tenant.tenantId, ['events.read']);
    await withSessionPage(browser, session, async (page) => {
      await openBudgetForm(page, budget.id, 'R$ 1.000,00');
      await expect(page.getByTestId('price-memory-unavailable')).toHaveText(
        'Indisponível: seu usuário não tem permissão para ver eventos.',
      );
      await expect(page.getByTestId('price-memory-list')).toHaveCount(0);
      await expect(page.getByTestId('price-memory-empty')).toHaveCount(0);

      await page.getByTestId('budget-form-eventLocation').fill('Chácara nova');
      await saveBudgetForm(page, budget.id);
    });
    const saved = await authApi.get(`/api/budgets/${budget.id}`);
    expect((await readJson<{ eventLocation: string }>(saved)).eventLocation).toBe('Chácara nova');
  });

  // E43 — §7 back 1 e 3; cenário 5.17, CF-02.
  test('E43 @flow cada versão enviada guarda a margem do próprio envio, e a editada não tem margem', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] });

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    expect((await leaveDraftOnScreen(authPage, budget.id, 'send')).status).toBe(200);
    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await authPage.getByTestId('budget-form-childrenCount').fill('30');
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.500,00');
    await saveSentBudgetForm(authPage, budget.id);
    await openBudgetForm(authPage, budget.id, 'R$ 1.500,00');
    expect((await leaveDraftOnScreen(authPage, budget.id, 'send')).status).toBe(200);

    await openBudgetForm(authPage, budget.id, 'R$ 1.500,00');
    await expect(authPage.getByTestId('budget-version-row-1')).toContainText('Enviado');
    await expect(authPage.getByTestId('budget-version-row-1')).toContainText('R$ 1.000,00');
    await expect(authPage.getByTestId('budget-version-margin-1')).toHaveText(SENT_MARGIN);
    await expect(authPage.getByTestId('budget-version-row-2')).toContainText('Editado');
    await expect(authPage.getByTestId('budget-version-margin-2')).toHaveCount(0);
    await expect(authPage.getByTestId('budget-version-row-3')).toContainText('Enviado');
    await expect(authPage.getByTestId('budget-version-row-3')).toContainText('R$ 1.500,00');
    await expect(authPage.getByTestId('budget-version-margin-3')).toHaveText(
      'Margem estimada no envio: R$ 1.160,00 (77,3%) · piso R$ 265,96',
    );
  });

  // E43 — §7 back 1 (só não canceladas).
  test('E43 @flow a festa cancelada sai das festas anteriores', async ({ authApi, authPage }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const kept = await apiCloseParty(authApi, { activityIds: [activity.id], eventDate: tenantDayPlus(20) });
    const canceled = await apiCloseParty(authApi, {
      clientId: kept.clientId,
      activityIds: [activity.id],
      eventDate: tenantDayPlus(27),
    });
    const budget = await apiCreatePricedBudget(authApi, { clientId: kept.clientId, activityIds: [activity.id] });
    const rows = authPage.getByTestId('price-memory-list').locator('> li');

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await expect(rows).toHaveCount(2);
    await apiCancelEvent(authApi, canceled.eventId, 'Cliente desistiu');

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute('data-testid', `price-memory-event-${kept.eventId}`);
    await expect(authPage.getByTestId('price-memory-more')).toHaveCount(0);
  });

  // E64 — §7 (revisão pós-entrega); cenário 5.7, CF-04.
  test('E64 @flow reenviar por WhatsApp a partir do rascunho encerra o pedido de ajuste do cliente, e a tela passa a "Enviado" sem recarregar', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { phone, budget } = await setupWhatsAppDraft(authApi, tenant.tenantId);
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);
    const publicApi = await createPublicApiContext();
    try {
      const asked = await publicApi.post(`/api/public/budgets/${token}/change-requests`, {
        data: { clientName: 'Mariana', message: 'Dá para mudar o local?' },
      });
      await assertOk(asked, 'POST /api/public/budgets/{token}/change-requests');
    } finally {
      await publicApi.dispose();
    }

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await authPage.getByTestId('budget-form-eventLocation').fill('Chácara nova');
    await saveSentBudgetForm(authPage, budget.id);
    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    const requests = authPage.getByTestId('budget-change-requests');
    const open = authPage.getByTestId('budget-change-requests-open');
    await expect(open, 'salvar não encerra o pedido').toHaveText('1 aguardando');
    await expect(authPage.getByTestId('budget-form-send')).toBeVisible();
    await expect(authPage.getByTestId('budget-form-reset-warning')).toHaveCount(0);

    const since = new Date().toISOString();
    await authPage.getByTestId('budget-form-send-whatsapp').click();
    await expect(snack(authPage, 'Orçamento enviado por template')).toBeVisible();
    await expect(authPage.getByTestId('budget-form-reset-warning')).toContainText('Este orçamento está em Enviado.');
    await expect(authPage.getByTestId('budget-form-send')).toHaveCount(0);
    await expect(open).toHaveCount(0);
    await expect(requests).toContainText('Dá para mudar o local?');
    await expect(requests).toContainText('Resolvido');
    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Sent');
    await expect.poll(async () => (await fakeMessagesTo(phone, since)).length).toBe(1);
  });
});

// E42 — §7 regra 3; cenário 5.17, CE-05.
twoTenantsTest(
  'E42 @flow Fluxo 5.17 — o cliente da empresa B dá lista vazia na A',
  async ({ apiA, apiB }) => {
    twoTenantsTest.setTimeout(120_000);
    const activity = await apiCreateActivity(apiB, { price: 50 });
    const { clientId } = await apiCloseParty(apiB, { activityIds: [activity.id], eventDate: tenantDayPlus(20) });

    const memoryOf = async (api: typeof apiA) => {
      const res = await api.get(`/api/budgets/price-memory?clientId=${clientId}`);
      await assertOk(res, 'GET /api/budgets/price-memory');
      return readJson<{ available: boolean; totalEvents: number; events: unknown[] }>(res);
    };
    expect(await memoryOf(apiB)).toMatchObject({ available: true, totalEvents: 1 });
    expect(await memoryOf(apiA)).toEqual({ available: true, totalEvents: 0, events: [] });
  },
);
