import { APIRequestContext, Browser, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, openPageWithTokens, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiCreatePackage,
} from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiGetBudget,
  apiGetEvent,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from '../../helpers/api-event-flow';
import {
  AdjustmentItem,
  apiActivityPrice,
  apiApplyAdjustment,
  apiListPriceChanges,
  confirmAdjustment,
  historyItem,
  openPriceTable,
  postAdjustment,
  previewAdjustment,
  PRICE_ADJUSTMENTS_ROUTE,
  PRICE_TABLE_ROUTE,
  waitForBatchHistory,
} from '../../helpers/catalog-pricing';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { loginAsRole, openSessionPage, setupAcceptedEvent, setupPortalUser } from '../../helpers/setup-flows';
import { fakeCnpj } from '../../helpers/test-data';

/**
 * Jornada: reajuste em lote do catálogo, o histórico de preço e o que não muda
 * Diagrama: docs/fluxos/negocio-2.14-reajuste-e-historico-de-precos.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §8 (PC-F): E7, E8, E9, E22,
 * E31 e E33.
 */

const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';

/**
 * O catálogo da massa do 2.14: slime (R$ 30,00) e maquiagem (R$ 20,00) no "Combo
 * festa" (calculado, 10% de desconto: R$ 45,00 por criança), espuma (R$ 27,00) e
 * o "Pacote espuma" (fixo, R$ 36,00). Com +10% ao R$ 0,50: 33,00, 22,00, 29,50 e
 * 39,50; o combo passa a R$ 49,50.
 */
async function setupCatalog(api: APIRequestContext) {
  const suffix = uniqueSuffix();
  const activity = (name: string, price: number) =>
    apiCreateActivity(api, { name: `${name} ${suffix}`, status: 'Active', price, dedicatedPeople: 0 });
  const slime = await activity('Ateliê de slime', 30);
  const face = await activity('Maquiagem infantil', 20);
  const foam = await activity('Show de espuma', 27);
  const combo = await apiCreatePackage(api, {
    name: `Combo festa ${suffix}`,
    activityIds: [slime.id, face.id],
    pricing: { pricingStrategy: 'Calculated', discountPercentage: 10 },
  });
  const foamPackage = await apiCreatePackage(api, {
    name: `Pacote espuma ${suffix}`,
    activityIds: [foam.id],
    pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild: 36 },
  });
  return { slime, face, foam, combo, foamPackage };
}

/** Parceiro com acordo ativo de preço por criança numa atividade. */
async function createPartnerWithAgreement(api: APIRequestContext, activityId: string, price: number) {
  const name = `Buffet Parceiro ${uniqueSuffix()}`;
  const created = await api.post('/api/clients', {
    data: {
      type: 'PJ',
      name,
      document: fakeCnpj(),
      phone: '41988887777',
      isPartner: true,
      partnerCategory: 'Buffet',
    },
  });
  await assertOk(created, 'POST parceiro');
  const { id } = await readJson<{ id: string }>(created);
  const agreement = await api.post(`/api/partners/${id}/price-agreements`, {
    data: { targetKind: 'Activity', targetId: activityId, mode: 'PerChild', price, isActive: true },
  });
  await assertOk(agreement, 'POST acordo do parceiro');
  return { id, name };
}

async function budgetView(api: APIRequestContext, budgetId: string): Promise<{ total: number; status: string }> {
  return (await apiGetBudget(api, budgetId)) as unknown as { total: number; status: string };
}

async function budgetTotal(api: APIRequestContext, budgetId: string): Promise<number> {
  return (await budgetView(api, budgetId)).total;
}

/** Orçamento só com o pacote: a mesma atividade como linha avulsa congelaria o preço. */
async function packageBudget(
  api: APIRequestContext,
  input: { clientId: string; packageId: string; childrenCount: number; send?: boolean },
): Promise<{ id: string; total: number; token: string }> {
  const budget = await apiCreateBudget(api, {
    clientId: input.clientId,
    activityIds: [],
    packageId: input.packageId,
    childrenCount: input.childrenCount,
  });
  const token = input.send ? extractTokenFromPublicUrl((await apiSendBudget(api, budget.id)).publicUrl) : '';
  return { id: budget.id, total: await budgetTotal(api, budget.id), token };
}

/** Os centavos do valor exibido (`R$ 1.234,50` -> 123450). */
function cents(text: string): number {
  return Number(text.replace(/\D/g, ''));
}

/** O total que o cliente vê na página da proposta, num navegador anônimo. */
async function expectClientTotal(browser: Browser, token: string, total: number): Promise<void> {
  const context = await browser.newContext({ baseURL: FRONT_URL, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.goto(`/budgets/${token}`);
    const shown = page.getByTestId('public-budget-total');
    await expect(shown).toBeVisible({ timeout: 30_000 });
    expect(cents(await shown.innerText()), 'total da página do cliente').toBe(Math.round(total * 100));
  } finally {
    await context.close();
  }
}

/** O cliente aceita pelo link; devolve o total da festa criada. */
async function acceptAndReadEventTotal(api: APIRequestContext, token: string): Promise<number> {
  const publicApi = await createPublicApiContext();
  try {
    const accepted = await apiAcceptPublicBudget(publicApi, token);
    return ((await apiGetEvent(api, accepted.eventId)) as unknown as { total: number }).total;
  } finally {
    await publicApi.dispose();
  }
}

/** Lista de orçamentos pela API, ordenada por Total do menor para o maior. */
async function budgetsByTotal(api: APIRequestContext): Promise<Array<{ id: string; total: number }>> {
  const res = await api.get('/api/budgets?sortBy=Total&sortDescending=false&pageSize=50');
  await assertOk(res, 'GET /api/budgets');
  return (await readJson<{ items: Array<{ id: string; total: number }> }>(res)).items;
}

/** Abre a lista de orçamentos e ordena por "Total", do menor para o maior. */
async function openBudgetsSortedByTotal(page: Page): Promise<void> {
  await page.goto('/app/budgets/list');
  await expect(page.getByTestId('budgets-table')).toBeVisible({ timeout: 30_000 });
  const sorted = page.waitForResponse(
    (r) => /\/api\/budgets\?/.test(r.url()) && r.url().includes('sortBy=Total') && r.request().method() === 'GET',
  );
  await page.locator('th.mat-column-total').click();
  expect((await sorted).ok()).toBe(true);
}

/** Id e centavos do "Total" de cada linha da lista, na ordem da tela. */
async function shownBudgetTotals(page: Page): Promise<Array<{ id: string; cents: number }>> {
  const rows = await page.locator('[data-testid^="budgets-row-total-"]').evaluateAll((cells) =>
    cells.map((cell) => ({
      id: cell.getAttribute('data-testid')!.replace('budgets-row-total-', ''),
      text: cell.textContent ?? '',
    })),
  );
  return rows.map((row) => ({ id: row.id, cents: cents(row.text) }));
}

const inCents = (budgets: Array<{ id: string; total: number }>) =>
  budgets.map(({ id, total }) => ({ id, cents: Math.round(total * 100) }));

const activityItem = (id: string, before: number): AdjustmentItem => ({
  kind: 'Activity',
  id,
  field: 'ActivityPrice',
  before,
});

test.describe('Jornada — reajuste em lote do catálogo', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E7 — §8 itens 2 e 3 e "Front"; cenário 2.14, CF-01 e CF-02.
  test('E7 @crud reajusta atividades e pacote com prévia, e o histórico e "Reajustes feitos" mostram o antes e o depois', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(180_000);
    const { slime, face, foam, combo, foamPackage } = await setupCatalog(authApi);
    await openPriceTable(authPage);
    await expect(authPage.getByTestId('price-table-adjust')).toBeDisabled();
    await previewAdjustment(authPage, [slime.id, face.id, foam.id, foamPackage.id], {
      percent: 10,
      rounding: 'HalfReal',
      reason: 'Reajuste anual',
    });

    await expect(authPage.getByTestId('price-adjustment-title')).toHaveText('Reajustar 4 itens selecionados');
    await expect(authPage.getByTestId('price-adjustment-preview')).toContainText('4 com reajuste · 0 sem reajuste');
    await expect(authPage.getByTestId(`price-adjustment-line-${slime.id}`)).toContainText(
      /Preço da atividade:\s+R\$\s30,00 → R\$\s33,00\s+por criança/,
    );
    await expect(authPage.getByTestId(`price-adjustment-line-${face.id}`)).toContainText(/R\$\s20,00 → R\$\s22,00/);
    await expect(authPage.getByTestId(`price-adjustment-line-${foam.id}`)).toContainText(/R\$\s27,00 → R\$\s29,50/);
    await expect(authPage.getByTestId(`price-adjustment-line-${foamPackage.id}`)).toContainText(
      /Preço fixo por criança:\s+R\$\s36,00 → R\$\s39,50/,
    );
    expect(await apiActivityPrice(authApi, slime.id), 'a prévia não grava nada').toBe(30);

    const batchId = await confirmAdjustment(authPage);
    await expect(authPage.getByTestId('price-table-selection-count')).toHaveText('0 selecionados');
    await expect(authPage.getByTestId(`price-table-price-${slime.id}`)).toContainText(/R\$\s33,00/);
    await expect(authPage.getByTestId(`price-table-price-${face.id}`)).toContainText(/R\$\s22,00/);
    await expect(authPage.getByTestId(`price-table-price-${foam.id}`)).toContainText(/R\$\s29,50/);
    await expect(authPage.getByTestId(`price-table-price-${foamPackage.id}`)).toContainText(/R\$\s39,50/);
    await expect(authPage.getByTestId(`price-table-display-${combo.id}`)).toHaveText('vitrine R$ 49,50/criança');

    await waitForBatchHistory(authApi, batchId, 4);
    await authPage.getByTestId(`price-table-history-${foamPackage.id}`).click();
    const adjusted = historyItem(authPage, 'Motivo: Reajuste anual');
    await expect(adjusted).toHaveCount(1);
    await expect(adjusted).toContainText(/· Reajuste\s+Preço fixo por criança:\s+R\$\s36,00\s+→\s+R\$\s39,50/);
    await expect(historyItem(authPage, 'Formulário')).toContainText(/sem valor\s+→\s+R\$\s36,00/);

    await authPage.getByTestId('price-table-adjustments-link').click();
    const batch = authPage.getByTestId(`price-adjustments-item-${batchId}`);
    await expect(batch).toContainText(/Reajuste\s+de \+10%\s+· arredondado para R\$ 0,50/);
    await expect(batch).toContainText('Motivo: Reajuste anual');
    await expect(batch).toContainText('4 com reajuste · 0 sem reajuste');
    await authPage.getByTestId(`price-adjustments-toggle-${batchId}`).click();
    const changes = authPage.getByTestId(`price-adjustments-detail-${batchId}`).getByRole('listitem');
    await expect(changes).toHaveCount(4);
    for (const [name, before, after] of [
      [slime.name, '30,00', '33,00'],
      [face.name, '20,00', '22,00'],
      [foam.name, '27,00', '29,50'],
      [foamPackage.name, '36,00', '39,50'],
    ] as const) {
      await expect(changes.filter({ hasText: name })).toContainText(
        new RegExp(`R\\$\\s${before}\\s+→\\s+R\\$\\s${after}`),
      );
    }
  });

  // E7 — §8 item 3 (D33) e regra 8; cenário 2.14, CE-08.
  test('E7 @crud o lote é atômico: um preço mudado depois da prévia não deixa nenhum item reajustado', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(120_000);
    const { slime, face, foam } = await setupCatalog(authApi);
    await openPriceTable(authPage);
    await previewAdjustment(authPage, [slime.id, face.id, foam.id], { percent: 10 });

    const changed = await authApi.put(`/api/activities/${foam.id}/price`, { data: { price: 50 } });
    await assertOk(changed, 'PUT /api/activities/{id}/price');
    await authPage.getByTestId('price-adjustment-confirm').click();
    await expect(authPage.getByTestId('price-adjustment-stale')).toContainText(
      'Os preços mudaram desde a prévia. A prévia foi gerada de novo: confira antes de confirmar.',
    );
    await expect(authPage.getByTestId(`price-adjustment-line-${foam.id}`)).toContainText(/R\$\s50,00 → R\$\s55,00/);
    expect(await apiActivityPrice(authApi, slime.id)).toBe(30);
    expect(await apiActivityPrice(authApi, face.id)).toBe(20);
    expect(await apiActivityPrice(authApi, foam.id)).toBe(50);

    await confirmAdjustment(authPage);
    expect(await apiActivityPrice(authApi, slime.id)).toBe(33);
    expect(await apiActivityPrice(authApi, face.id)).toBe(22);
    expect(await apiActivityPrice(authApi, foam.id)).toBe(55);
  });

  // E7 — §8 item 5 e regra 7 (revisão final, 2026-12-20); cenário 2.14, CE-07 e CE-13.
  test('E7 @flow sai do lote a linha que o arredondamento distorce, e a prévia sem nada a mudar mostra os motivos', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(120_000);
    const suffix = uniqueSuffix();
    const activity = (name: string, price: number) =>
      apiCreateActivity(authApi, { name: `${name} ${suffix}`, status: 'Active', price });
    const foam = await activity('Show de espuma', 34);
    const face = await activity('Maquiagem infantil', 36);
    const free = await activity('Mini olimpíada', 0);
    const combo = await apiCreatePackage(authApi, { activityIds: [foam.id, face.id] });
    const distorts = 'o arredondamento inverteria ou zeraria o preço';
    const preview = authPage.getByTestId('price-adjustment-preview');

    // +2% ao R$ 10,00: 34,68 cairia para 30,00 e 36,72 sobe para 40,00.
    await openPriceTable(authPage);
    await previewAdjustment(authPage, [foam.id, face.id], { percent: 2, rounding: 'TenReais' });
    await expect(preview).toContainText('1 com reajuste · 1 sem reajuste');
    await expect(authPage.getByTestId(`price-adjustment-line-${face.id}`)).toContainText(/R\$\s36,00 → R\$\s40,00/);
    await expect(authPage.getByTestId(`price-adjustment-skip-${foam.id}`)).toContainText(distorts);

    // -2%: 33,32 cai para 30,00 e 35,28 subiria para 40,00.
    await authPage.getByTestId('price-adjustment-percent').fill('-2');
    await authPage.getByTestId('price-adjustment-preview-button').click();
    await expect(authPage.getByTestId(`price-adjustment-line-${foam.id}`)).toContainText(/R\$\s34,00 → R\$\s30,00/);
    await expect(authPage.getByTestId(`price-adjustment-skip-${face.id}`)).toContainText(distorts);
    await authPage.getByTestId('price-adjustment-cancel').click();
    await expect(authPage.getByTestId('price-adjustment-title')).toHaveCount(0);

    await openPriceTable(authPage);
    await previewAdjustment(authPage, [free.id, combo.id], { percent: 10 });
    await expect(preview).toContainText('0 com reajuste · 2 sem reajuste');
    await expect(authPage.getByTestId(`price-adjustment-skip-${free.id}`)).toContainText('sem preço, não é reajustado');
    await expect(authPage.getByTestId(`price-adjustment-skip-${combo.id}`)).toContainText('segue as atividades');
    await expect(authPage.getByTestId('price-adjustment-nothing')).toHaveText(
      'Nenhum dos itens selecionados muda de preço.',
    );
    await expect(authPage.getByTestId('price-adjustment-confirm')).toBeDisabled();

    const refused = await postAdjustment(authApi, [activityItem(free.id, 0)], { percent: 10 });
    expect(refused.status(), 'só aplicar recusa').toBe(400);
    expect(await apiErrorCodes(refused)).toContain('CatalogPricing.NothingToAdjust');
  });

  // E8 — §8 itens 5 e 6; cenário 2.14, CF-03 e CE-11.
  test('E8 @flow festa aceita, atividade avulsa do orçamento e acordo de parceiro não mudam com o reajuste', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(240_000);
    const { slime, face, foam, combo } = await setupCatalog(authApi);
    const partner = await createPartnerWithAgreement(authApi, slime.id, 25);
    const client = await apiCreateClient(authApi);
    const party = await setupAcceptedEvent(authApi, {
      clientId: client.id,
      activityIds: [foam.id],
      budget: { packageId: combo.id, childrenCount: 12 },
    });
    const standalone = await apiCreateBudget(authApi, {
      clientId: client.id,
      activityIds: [foam.id],
      childrenCount: 10,
    });
    // Controle: este rascunho segue o catálogo e prova que o reajuste já se propagou.
    const follower = await packageBudget(authApi, { clientId: client.id, packageId: combo.id, childrenCount: 10 });

    const readEvent = async () => {
      const ev = (await apiGetEvent(authApi, party.eventId)) as unknown as {
        total: number;
        packageTotal: number;
        itemsTotal: number;
        pricingItems: Array<{ id: string; unitPrice: number; totalPrice: number }>;
      };
      return {
        total: ev.total,
        packageTotal: ev.packageTotal,
        itemsTotal: ev.itemsTotal,
        items: ev.pricingItems.map(({ id, unitPrice, totalPrice }) => ({ id, unitPrice, totalPrice })),
      };
    };
    const eventBefore = await readEvent();
    expect(eventBefore.packageTotal, 'pré-condição: 12 crianças a R$ 45,00').toBe(540);
    expect(eventBefore.items.length, 'pré-condição: a atividade avulsa foi para a festa').toBeGreaterThan(0);
    const acceptedBudgetBefore = await budgetTotal(authApi, party.orcamentoId);
    const standaloneBefore = await budgetTotal(authApi, standalone.id);

    await openPriceTable(authPage);
    await previewAdjustment(authPage, [slime.id, face.id, foam.id], { percent: 10, rounding: 'HalfReal' });
    await expect(authPage.getByTestId(`price-adjustment-agreement-${slime.id}`)).toContainText(
      `Acordo com ${partner.name} (${slime.name}) continua com o preço combinado.`,
    );
    await expect(authPage.getByTestId(`price-adjustment-agreement-${face.id}`)).toHaveCount(0);
    const batchId = await confirmAdjustment(authPage);

    await waitForBatchHistory(authApi, batchId, 3);
    await expect
      .poll(async () => (await budgetsByTotal(authApi)).find((b) => b.id === follower.id)?.total, {
        message: 'o rascunho de controle segue o catálogo',
        timeout: 90_000,
        intervals: [1_000, 2_000, 5_000],
      })
      .toBeGreaterThan(follower.total);

    expect(await apiActivityPrice(authApi, slime.id)).toBe(33);
    expect(await apiActivityPrice(authApi, foam.id)).toBe(29.5);
    expect(await readEvent(), 'a festa aceita não muda').toEqual(eventBefore);
    expect(await budgetTotal(authApi, party.orcamentoId), 'nem o orçamento aceito').toBe(acceptedBudgetBefore);
    expect(await budgetTotal(authApi, standalone.id), 'a atividade avulsa é snapshot').toBe(standaloneBefore);
    const agreements = await authApi.get(`/api/partners/${partner.id}/price-agreements`);
    await assertOk(agreements, 'GET acordos do parceiro');
    expect(await agreements.text(), 'o acordo continua em R$ 25,00').toMatch(/"price":25(\.0+)?[,}]/);
  });

  // E9 — §8 item 6 (decisão 36); cenários 2.14 CF-04, 5.2 CF-04 e 5.4 CF-04.
  test('E9 @flow o orçamento enviado mantém o total na página do cliente e no aceite; reaberto, segue o catálogo', async ({
    authPage,
    authApi,
    browser,
  }) => {
    test.setTimeout(240_000);
    const { slime, face, combo } = await setupCatalog(authApi);
    const client = await apiCreateClient(authApi);
    const base = { clientId: client.id, packageId: combo.id, childrenCount: 12 };
    const toAccept = await packageBudget(authApi, { ...base, send: true });
    const toReopen = await packageBudget(authApi, { ...base, send: true });
    const draft = await packageBudget(authApi, base);
    await expectClientTotal(browser, toAccept.token, toAccept.total);

    await openPriceTable(authPage);
    await previewAdjustment(authPage, [slime.id, face.id], { percent: 10, rounding: 'HalfReal' });
    await expect(authPage.getByTestId('price-adjustment-budgets')).toContainText(
      '1 rascunho passa a usar o preço novo; 2 enviados mantêm o preço enviado. ' +
        'Para aplicar o preço novo a um enviado, reabra o orçamento.',
    );
    await confirmAdjustment(authPage);

    const followedTotal = await budgetTotal(authApi, draft.id);
    expect(followedTotal, 'o rascunho segue o catálogo').toBeGreaterThan(draft.total);
    await expectClientTotal(browser, toAccept.token, toAccept.total);
    expect(await budgetTotal(authApi, toAccept.id)).toBe(toAccept.total);
    expect(await acceptAndReadEventTotal(authApi, toAccept.token), 'a festa nasce com o total enviado').toBe(
      toAccept.total,
    );

    // Editar o enviado o reabre como rascunho, e ele volta a seguir o catálogo.
    await authPage.goto(`/app/budgets/${toReopen.id}`);
    const total = authPage.getByTestId('budget-summary-total');
    await expect(total).toBeVisible({ timeout: 30_000 });
    await authPage.getByTestId('budget-form-eventLocation').fill('Salão novo E2E, Curitiba');
    await authPage.getByTestId('budget-form-save').click();
    await expect(authPage.getByTestId('confirm-ok')).toHaveText('Salvar e resetar aceite');
    const saved = authPage.waitForResponse(
      (r) => r.url().endsWith(`/api/budgets/${toReopen.id}`) && r.request().method() === 'PUT',
    );
    await authPage.getByTestId('confirm-ok').click();
    expect((await saved).ok()).toBe(true);

    const reopened = await budgetView(authApi, toReopen.id);
    expect(reopened.status).toBe('Draft');
    expect(reopened.total, 'reaberto, o mesmo total do rascunho').toBe(followedTotal);
    await authPage.goto(`/app/budgets/${toReopen.id}`);
    await expect(total).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => cents(await total.innerText())).toBe(Math.round(followedTotal * 100));
  });

  // E22 — §8 item 6 (decisão 36); cenários 2.14 CF-04 e CF-05, 5.12 CF-04.
  test('E22 @flow na lista por "Total" só o rascunho muda de lugar; os enviados mantêm o total até o aceite', async ({
    authPage,
    authApi,
    browser,
  }) => {
    test.setTimeout(240_000);
    const { slime, face, combo, foamPackage } = await setupCatalog(authApi);
    const clientId = (await apiCreateClient(authApi)).id;
    const fixed = { clientId, packageId: foamPackage.id };
    const calculated = { clientId, packageId: combo.id };
    const fixedDraft = await packageBudget(authApi, { ...fixed, childrenCount: 8 });
    const comboDraft = await packageBudget(authApi, { ...calculated, childrenCount: 10 });
    const fixedSent = await packageBudget(authApi, { ...fixed, childrenCount: 13, send: true });
    const comboSent = await packageBudget(authApi, { ...calculated, childrenCount: 12, send: true });

    await openBudgetsSortedByTotal(authPage);
    await expect
      .poll(() => shownBudgetTotals(authPage), 'antes: o rascunho do combo vem antes do enviado da espuma')
      .toEqual(inCents([fixedDraft, comboDraft, fixedSent, comboSent]));

    await openPriceTable(authPage);
    await previewAdjustment(authPage, [slime.id, face.id, foamPackage.id], { percent: 10, rounding: 'HalfReal' });
    await expect(authPage.getByTestId('price-adjustment-budgets')).toContainText(
      '2 rascunhos passam a usar o preço novo; 2 enviados mantêm o preço enviado.',
    );
    await confirmAdjustment(authPage);

    const fixedDraftAfter = await budgetTotal(authApi, fixedDraft.id);
    const comboDraftAfter = await budgetTotal(authApi, comboDraft.id);
    expect(fixedDraftAfter, 'o rascunho acompanha o preço do pacote').toBeGreaterThan(fixedDraft.total);
    expect(comboDraftAfter, 'o rascunho acompanha o preço das atividades').toBeGreaterThan(fixedSent.total);
    const expectedAfter = [
      { id: fixedDraft.id, total: fixedDraftAfter },
      { id: fixedSent.id, total: fixedSent.total },
      { id: comboDraft.id, total: comboDraftAfter },
      { id: comboSent.id, total: comboSent.total },
    ];
    await expect
      .poll(async () => inCents(await budgetsByTotal(authApi)), {
        message: 'a lista reordena depois do handler do Budgets',
        timeout: 90_000,
        intervals: [1_000, 2_000, 5_000],
      })
      .toEqual(inCents(expectedAfter));
    await openBudgetsSortedByTotal(authPage);
    await expect.poll(() => shownBudgetTotals(authPage)).toEqual(inCents(expectedAfter));

    for (const sent of [fixedSent, comboSent]) {
      await expectClientTotal(browser, sent.token, sent.total);
      expect(await acceptAndReadEventTotal(authApi, sent.token), 'a festa nasce com o total enviado').toBe(sent.total);
    }
  });

  // E31 — §8 regra 9 (D34); cenário 2.14, CE-09.
  test('E31 @flow o Financeiro consulta o histórico e os reajustes sem poder reajustar; o recreador volta ao Portal', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(240_000);
    const { slime } = await setupCatalog(authApi);
    const batchId = await apiApplyAdjustment(authApi, [activityItem(slime.id, 30)], {
      percent: 10,
      reason: 'Reajuste anual',
    });
    await waitForBatchHistory(authApi, batchId, 1);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const financialView = await openSessionPage(browser, financial.tokens);
    try {
      const { page } = financialView;
      await openPriceTable(page);
      await expect(page.getByTestId(`price-table-row-${slime.id}`)).toBeVisible();
      await expect(page.getByTestId('price-table-adjust')).toHaveCount(0);
      await expect(page.getByTestId('price-table-select-all-filtered')).toHaveCount(0);
      await expect(page.getByTestId('price-table-page').getByRole('checkbox')).toHaveCount(0);

      await page.getByTestId(`price-table-history-${slime.id}`).click();
      await expect(historyItem(page, 'Motivo: Reajuste anual')).toContainText(/R\$\s30,00\s+→\s+R\$\s33,00/);

      await page.getByTestId('price-table-adjustments-link').click();
      await expect(page.getByTestId(`price-adjustments-item-${batchId}`)).toContainText('Motivo: Reajuste anual');
      await page.getByTestId(`price-adjustments-toggle-${batchId}`).click();
      await expect(page.getByTestId(`price-adjustments-detail-${batchId}`)).toContainText(slime.name);

      const refused = await postAdjustment(financial.api, [activityItem(slime.id, 33)], { percent: 10 });
      expect(refused.status(), 'Financeiro sem activities.update').toBe(403);
      expect(await apiErrorCodes(refused)).toContain('CatalogPricing.MissingPermission');
      expect(await apiActivityPrice(authApi, slime.id)).toBe(33);
    } finally {
      await financialView.context.close();
      await financial.api.dispose();
    }

    const portal = await setupPortalUser(authApi, tenant.tenantId);
    const portalView = await openSessionPage(browser, portal.tokens);
    try {
      await portalView.page.goto(PRICE_ADJUSTMENTS_ROUTE);
      await portalView.page.waitForURL(/\/portal(\/|\?|$)/, { timeout: 30_000 });
      await expect(portalView.page.getByTestId('price-adjustments-page')).toHaveCount(0);
    } finally {
      await portalView.context.close();
      await portal.portalApi.dispose();
    }
  });

  // E33 — §8 regra 10 e "Testes"; cenário 2.14, CE-10.
  test('E33 @flow a empresa B não vê o reajuste nem o histórico da A, e não reajusta item da A', async ({
    authApi,
    browser,
  }) => {
    test.setTimeout(240_000);
    const a = await setupCatalog(authApi);
    const batchId = await apiApplyAdjustment(authApi, [activityItem(a.slime.id, 30)], { percent: 10 });
    await waitForBatchHistory(authApi, batchId, 1);

    const tenantB = await signupNewTenant();
    const apiB = await createBearerApiContext(tenantB.accessToken);
    const pageB = await openPageWithTokens(browser, tenantB);
    try {
      await apiCompleteOnboarding(apiB);
      const b = await setupCatalog(apiB);
      await expect
        .poll(async () => (await apiListPriceChanges(apiB, { itemId: b.slime.id })).length, {
          message: 'o histórico da criação chega pelo Outbox',
          timeout: 90_000,
          intervals: [1_000, 2_000, 5_000],
        })
        .toBe(1);

      await pageB.goto(PRICE_ADJUSTMENTS_ROUTE);
      await expect(pageB.getByTestId('price-adjustments-empty')).toContainText('Nenhum reajuste feito ainda.', {
        timeout: 30_000,
      });
      await pageB.getByTestId('price-adjustments-back').click();
      await expect(pageB).toHaveURL(new RegExp(`${PRICE_TABLE_ROUTE}(\\?|$)`));
      await pageB.getByTestId(`price-table-history-${b.slime.id}`).click();
      await expect(pageB.locator('[data-testid^="price-history-item-"]')).toHaveCount(1);
      await expect(historyItem(pageB, 'Formulário')).toContainText(/sem valor\s+→\s+R\$\s30,00/);

      expect(await apiListPriceChanges(apiB, { itemId: a.slime.id }), 'histórico do item de A').toEqual([]);
      expect(await apiListPriceChanges(apiB, { batchId }), 'mudanças do lote de A').toEqual([]);

      const refused = await postAdjustment(apiB, [activityItem(b.slime.id, 30), activityItem(a.slime.id, 33)], {
        percent: 10,
      });
      expect(refused.status()).toBe(404);
      expect(await apiErrorCodes(refused)).toContain('CatalogPricing.ItemNotFound');
      expect(await apiActivityPrice(apiB, b.slime.id), 'nem o item de B muda').toBe(30);
      expect(await apiActivityPrice(authApi, a.slime.id), 'o item de A não muda').toBe(33);
    } finally {
      await pageB.context().close();
      await apiB.dispose();
    }
  });
});
