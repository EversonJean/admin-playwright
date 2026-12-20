import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiFormalizeAddendumManually,
  apiFormalizeContractManually,
  apiListContractAddendums,
  waitForAddendumEffects,
} from '../../helpers/addendums';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateClient } from '../../helpers/api-entities';
import { apiCreateBudget, apiGetBudget, apiPatchEvent } from '../../helpers/api-event-flow';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { apiCreateActiveContractTemplate, setupAcceptedEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Jornada: atividade cobrada por festa no orçamento, no aceite, na festa e no aditivo
 * Diagrama: docs/fluxos/negocio-2.15-atividade-com-valor-por-festa.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §9 (PC-G): E10. O mágico custa
 * R$ 390,00 por festa e a oficina R$ 20,00 por criança: com 20 crianças, 390 + 400;
 * com 30, 390 + 600; com 40, 390 + 800.
 */

interface ActivityLine {
  sourceType: string;
  sourceId: string | null;
  description: string;
  unit: string | null;
  unitPrice: number;
  totalPrice: number;
}

interface PartyTotals {
  itemsTotal: number;
  total: number;
  childrenCount: number;
}

async function setupActivities(api: APIRequestContext) {
  const suffix = uniqueSuffix();
  const common = { status: 'Active', dedicatedPeople: 0, maxChildren: 50 } as const;
  const magician = await apiCreateActivity(api, {
    ...common,
    name: `Mágico de palco ${suffix}`,
    price: 390,
    priceMode: 'PerParty',
  });
  const bracelets = await apiCreateActivity(api, { ...common, name: `Oficina de pulseiras ${suffix}`, price: 20 });
  return { magician, bracelets };
}

async function budgetTotals(api: APIRequestContext, budgetId: string): Promise<PartyTotals> {
  return (await apiGetBudget(api, budgetId)) as unknown as PartyTotals;
}

async function eventTotals(api: APIRequestContext, eventId: string): Promise<PartyTotals> {
  const res = await api.get(`/api/events/${eventId}`);
  await assertOk(res, 'GET /api/events/{id}');
  return readJson<PartyTotals>(res);
}

async function eventLine(api: APIRequestContext, eventId: string, activityId: string): Promise<ActivityLine> {
  const res = await api.get(`/api/events/${eventId}/pricing-items`);
  await assertOk(res, 'GET /api/events/{id}/pricing-items');
  const line = (await unwrapList<ActivityLine>(res)).find(
    (l) => l.sourceType === 'Activity' && l.sourceId === activityId,
  );
  expect(line, 'a festa tem a linha da atividade').toBeDefined();
  return line!;
}

/** As opções de atividade abertas na tela mostram a base de cada preço. */
async function expectPriceBasisInOptions(page: Page, magician: string, bracelets: string): Promise<void> {
  await expect(page.getByRole('option').filter({ hasText: magician })).toContainText(/R\$\s390,00 \/ festa/);
  await expect(page.getByRole('option').filter({ hasText: bracelets })).toContainText(/R\$\s20,00 \/ criança/);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('option')).toHaveCount(0);
}

test.describe('Jornada — atividade cobrada por festa', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E10 — §9, linha avulsa do orçamento [motor]; cenário 2.15, CF-02.
  test('E10 @crud no orçamento, dobrar as crianças dobra só a atividade por criança', async ({ authPage, authApi }) => {
    test.setTimeout(120_000);
    const { magician, bracelets } = await setupActivities(authApi);
    const client = await apiCreateClient(authApi);
    const budget = await apiCreateBudget(authApi, {
      clientId: client.id,
      activityIds: [magician.id, bracelets.id],
      childrenCount: 20,
    });
    const before = await budgetTotals(authApi, budget.id);
    expect(before.itemsTotal).toBe(790);

    await authPage.goto(`/app/budgets/${budget.id}`);
    const items = authPage.getByTestId('budget-summary-items');
    await expect(items).toHaveText('R$ 790,00', { timeout: 30_000 });
    await authPage.getByTestId('budget-form-item-activity-0').click();
    await expectPriceBasisInOptions(authPage, magician.name, bracelets.name);

    await authPage.getByTestId('budget-form-childrenCount').fill('40');
    await expect(items).toHaveText('R$ 1.190,00');
    await authPage.getByTestId('budget-form-save').click();
    await authPage.waitForURL(/\/app\/budgets\/list(\?|$)/);

    const after = await budgetTotals(authApi, budget.id);
    expect(after.childrenCount).toBe(40);
    expect(after.itemsTotal).toBe(1190);
    expect(after.total - before.total, 'só a oficina subiu').toBeCloseTo(400, 2);
  });

  // E10 — §9, aceite e reconstrução da festa [motor]; cenário 2.15, CF-04 (sem contrato).
  // A tela não edita o número de crianças da festa: a mudança entra pelo PATCH do
  // detalhe. A festa veio de um orçamento aceito, então o valor só muda quando o
  // gestor registra o novo aceite do cliente na aba "Financeiro" (Etapa 116, C8).
  test('E10 @flow a festa aceita bate com o orçamento, e de 20 para 30 crianças só a linha por criança sobe 50%', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(120_000);
    const { magician, bracelets } = await setupActivities(authApi);
    const { eventId, orcamentoId } = await setupAcceptedEvent(authApi, {
      activityIds: [magician.id, bracelets.id],
      budget: { childrenCount: 20 },
    });

    const budget = await budgetTotals(authApi, orcamentoId);
    const accepted = await eventTotals(authApi, eventId);
    expect(accepted.itemsTotal).toBe(790);
    expect(accepted.itemsTotal, 'atividades: orçamento = festa').toBe(budget.itemsTotal);
    expect(accepted.total, 'total: orçamento = festa').toBe(budget.total);
    expect(await eventLine(authApi, eventId, magician.id), 'a linha por festa não cita as crianças').toMatchObject({
      description: magician.name,
      unit: 'festa',
      unitPrice: 390,
      totalPrice: 390,
    });
    expect((await eventLine(authApi, eventId, bracelets.id)).totalPrice).toBe(400);

    await apiPatchEvent(authApi, eventId, { childrenCount: 30 });
    expect((await eventTotals(authApi, eventId)).total, 'sem novo aceite, o valor acordado fica').toBe(accepted.total);

    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByRole('tab', { name: 'Financeiro', exact: true }).click({ timeout: 45_000 });
    authPage.once('dialog', (dialog) => void dialog.accept());
    await authPage.getByTestId('event-cost-reprice').click();
    await expect(authPage.getByTestId('event-cost-reprice')).toHaveCount(0, { timeout: 30_000 });

    expect((await eventLine(authApi, eventId, magician.id)).totalPrice).toBe(390);
    expect((await eventLine(authApi, eventId, bracelets.id)).totalPrice).toBe(600);
    const changed = await eventTotals(authApi, eventId);
    expect(changed.childrenCount).toBe(30);
    expect(changed.total - accepted.total).toBeCloseTo(200, 2);

    const rows = authPage.getByTestId('event-detail-finance-items').locator('tr');
    await expect(rows.filter({ hasText: magician.name })).toContainText(/R\$\s390,00/);
    await expect(rows.filter({ hasText: bracelets.name })).toContainText(/R\$\s600,00/);
  });

  // E10 — §9, aditivo que muda o número de crianças [motor]; cenário 2.15, CF-04.
  test('E10 @crud com contrato assinado, o aditivo de 20 para 30 crianças soma só os R$ 200,00 da oficina', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(240_000);
    const { magician, bracelets } = await setupActivities(authApi);
    const { eventId } = await setupAcceptedEvent(authApi, {
      activityIds: [magician.id, bracelets.id],
      budget: { childrenCount: 20 },
    });
    const templateId = await apiCreateActiveContractTemplate(authApi);
    const contractRes = await authApi.post('/api/contracts', { data: { eventId, templateId } });
    await assertOk(contractRes, 'POST /api/contracts');
    const { id: contractId } = await readJson<{ id: string }>(contractRes);
    await apiFormalizeContractManually(authApi, contractId);
    const before = await eventTotals(authApi, eventId);

    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByRole('tab', { name: 'Contrato', exact: true }).click({ timeout: 45_000 });
    await authPage.getByTestId('addendums-section-create').click();
    const children = authPage.getByTestId('addendum-scope-children');
    await expect(children).toHaveValue('20', { timeout: 30_000 });

    await authPage.getByTestId('addendum-scope-items-add').click();
    await authPage.getByTestId('add-pricing-item-mode-from-source').click();
    // O rótulo do mat-select vazio fica por cima do campo: abre pelo teclado.
    await authPage.getByTestId('add-pricing-item-source-id').press('Enter');
    await expectPriceBasisInOptions(authPage, magician.name, bracelets.name);
    await authPage.getByTestId('add-pricing-item-cancel').click();
    await expect(authPage.getByTestId('add-pricing-item-cancel')).toHaveCount(0);

    await children.fill('30');
    await expect(authPage.getByTestId('addendum-scope-preview-difference')).toHaveText(/\+R\$\s200,00/, {
      timeout: 30_000,
    });
    const itemsAfter = authPage.getByTestId('addendum-scope-preview-items');
    await itemsAfter.locator('summary').click();
    await expect(itemsAfter.locator('tr').filter({ hasText: magician.name })).toContainText(/R\$\s390,00/);
    await expect(itemsAfter.locator('tr').filter({ hasText: bracelets.name })).toContainText(/R\$\s600,00/);

    await authPage.getByTestId('addendum-editor-reason').fill('Vão mais 10 crianças');
    await authPage.getByTestId('addendum-editor-submit').click();
    await expect(snack(authPage, 'Aditivo #1 criado')).toBeVisible({ timeout: 30_000 });
    expect(await eventTotals(authApi, eventId), 'a proposta não muda a festa').toMatchObject({
      childrenCount: 20,
      total: before.total,
    });

    const [addendum] = await apiListContractAddendums(authApi, contractId);
    await apiFormalizeAddendumManually(authApi, addendum!.id);
    expect((await waitForAddendumEffects(authApi, addendum!.id)).effectsStatus).toBe('Applied');
    expect((await eventLine(authApi, eventId, magician.id)).totalPrice).toBe(390);
    expect((await eventLine(authApi, eventId, bracelets.id)).totalPrice).toBe(600);
    const after = await eventTotals(authApi, eventId);
    expect(after.childrenCount).toBe(30);
    expect(after.total - before.total).toBeCloseTo(200, 2);
  });
});
