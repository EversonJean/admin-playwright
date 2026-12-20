import { APIRequestContext, Locator, Page, expect } from '@playwright/test';
import { apiSetAiFeature } from './api-entities';
import { enableFeatureFlagDirect } from './db-helper';
import { fakeOpenAi } from './fake-providers';
import { assertOk, readJson } from './response';

/**
 * Telas da precificação do catálogo (PLANO-PRECIFICACAO-DO-CATALOGO §3 a §11): a
 * atividade com o cartão da seção "Preço", os campos com máscara de moeda, a
 * Tabela de preços, o reajuste em lote, o histórico de preço e os recursos de IA.
 */

export type CatalogCostKind = 'Material' | 'ReusableWear' | 'People';

/** Abre a atividade pela URL e espera o formulário e o cartão do preço já calculado. */
export async function openActivityPrice(page: Page, activityId: string): Promise<void> {
  await page.goto(`/app/activities/${activityId}`);
  await expect(page.getByTestId('activity-form')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('activity-price-card-party')).toBeVisible({ timeout: 30_000 });
}

/** Linha do termo de custo (material, desgaste, pessoas) no bloco "Numa festa de N crianças". */
export function partyTerm(page: Page, kind: CatalogCostKind): Locator {
  return page.getByTestId(`activity-price-card-party-term-${kind}`);
}

/**
 * Valor de um `input` com `appCurrencyMask`, que separa o `R$` por espaço não
 * quebrável: `toHaveValue` compara o texto cru, ao contrário do `toHaveText`.
 */
export async function expectMaskedMoney(input: Locator, amount: string): Promise<void> {
  const escaped = amount.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(input).toHaveValue(new RegExp(`^R\\$\\s${escaped}$`));
}

/** Escolhe um item no `app-remote-autocomplete`: digita o nome e clica na opção do id. */
export async function pickRemoteOption(page: Page, testId: string, name: string, id: string): Promise<void> {
  await page.getByTestId(testId).fill(name);
  await page.getByTestId(`${testId}-option-${id}`).click();
}

// ───────────────────────── Tabela de preços (§7) ─────────────────────────

export type CatalogItemType = 'Activity' | 'Package';

export const PRICE_TABLE_ROUTE = '/app/catalog-pricing/table';
export const PRICE_ADJUSTMENTS_ROUTE = '/app/catalog-pricing/adjustments';

/** Abre a Tabela de preços pela URL e espera as linhas. */
export async function openPriceTable(page: Page): Promise<void> {
  await page.goto(PRICE_TABLE_ROUTE);
  await expect(page.getByTestId('price-table-table')).toBeVisible({ timeout: 30_000 });
}

/** Todas as linhas da página atual da tabela. */
export function priceTableRows(page: Page): Locator {
  return page.locator('tr[data-testid^="price-table-row-"]');
}

/** Linha do histórico do painel da tabela com a origem dada ("Formulário", "Tabela de preços", "Reajuste"…). */
export function historyItem(page: Page, sourceLabel: string): Locator {
  return page.locator('[data-testid^="price-history-item-"]').filter({ hasText: sourceLabel });
}

// ───────────────────── Reajuste e histórico (§8) ─────────────────────

export interface PriceChangeRow {
  itemId: string;
  field: string;
  beforeValue: number | null;
  afterValue: number | null;
  source: string;
  batchId: string | null;
  reason: string | null;
}

/** GET /api/catalog-pricing/price-changes, do mais novo para o mais antigo. */
export async function apiListPriceChanges(
  api: APIRequestContext,
  query: { itemId?: string; batchId?: string },
): Promise<PriceChangeRow[]> {
  const params = new URLSearchParams({ pageSize: '100', ...query });
  const res = await api.get(`/api/catalog-pricing/price-changes?${params.toString()}`);
  await assertOk(res, 'GET /api/catalog-pricing/price-changes');
  return (await readJson<{ items: PriceChangeRow[] }>(res)).items;
}

/** Espera o histórico do lote chegar pelo Outbox (a gravação do lote não depende dele). */
export async function waitForBatchHistory(api: APIRequestContext, batchId: string, changes: number): Promise<void> {
  await expect
    .poll(async () => (await apiListPriceChanges(api, { batchId })).length, {
      message: 'o histórico do reajuste chega pelo Outbox',
      timeout: 90_000,
      intervals: [1_000, 2_000, 5_000],
    })
    .toBe(changes);
}

export interface PriceAdjustmentInput {
  percent: number;
  rounding?: 'Cents' | 'HalfReal' | 'Real' | 'TenReais';
  reason?: string;
}

const ROUNDING_LABELS = { Cents: 'centavo', HalfReal: 'R$ 0,50', Real: 'R$ 1,00', TenReais: 'R$ 10,00' } as const;

/** Na tabela já aberta: marca as linhas, abre "Reajustar", preenche e gera a prévia. */
export async function previewAdjustment(page: Page, itemIds: string[], input: PriceAdjustmentInput): Promise<void> {
  for (const id of itemIds) {
    await page.getByTestId(`price-table-select-${id}`).getByRole('checkbox').check();
  }
  await page.getByTestId('price-table-adjust').click();
  await page.getByTestId('price-adjustment-percent').fill(String(input.percent));
  if (input.rounding) {
    await page.getByTestId('price-adjustment-rounding').click();
    await page.getByRole('option', { name: ROUNDING_LABELS[input.rounding], exact: true }).click();
  }
  if (input.reason) await page.getByTestId('price-adjustment-reason').fill(input.reason);
  await page.getByTestId('price-adjustment-preview-button').click();
  await expect(page.getByTestId('price-adjustment-preview')).toBeVisible();
}

/** Com a prévia na tela: confirma, espera o resultado, fecha a janela e devolve o id do lote. */
export async function confirmAdjustment(page: Page): Promise<string> {
  const applied = page.waitForResponse(
    (r) => r.url().endsWith('/api/catalog-pricing/adjustments') && r.request().method() === 'POST',
  );
  await page.getByTestId('price-adjustment-confirm').click();
  const res = await applied;
  expect(res.status(), 'POST /api/catalog-pricing/adjustments').toBe(200);
  const { batchId } = ((await res.json()) as { data: { batchId: string } }).data;
  await expect(page.getByTestId('price-adjustment-success')).toContainText('Reajuste aplicado.');
  await page.getByTestId('price-adjustment-close').click();
  await expect(page.getByTestId('price-adjustment-title')).toHaveCount(0);
  return batchId;
}

/** Corpo do reajuste pela API: cada item com o campo e o preço de antes (o `expected` da prévia). */
export interface AdjustmentItem {
  kind: CatalogItemType;
  id: string;
  field: 'ActivityPrice' | 'PackageFixedPricePerChild' | 'PackageFlatPrice' | 'PackageExtraPerChildAfterFlat';
  before: number;
}

/** POST /api/catalog-pricing/adjustments sem conferir o status (serve ao caso que recusa). */
export function postAdjustment(api: APIRequestContext, items: AdjustmentItem[], input: PriceAdjustmentInput) {
  return api.post('/api/catalog-pricing/adjustments', {
    data: {
      items: items.map(({ kind, id }) => ({ kind, id })),
      percent: input.percent,
      rounding: input.rounding ?? 'Cents',
      reason: input.reason ?? null,
      expected: items,
    },
  });
}

/** Reajuste aplicado pela API; devolve o id do lote. */
export async function apiApplyAdjustment(
  api: APIRequestContext,
  items: AdjustmentItem[],
  input: PriceAdjustmentInput,
): Promise<string> {
  const res = await postAdjustment(api, items, input);
  await assertOk(res, 'POST /api/catalog-pricing/adjustments');
  return (await readJson<{ batchId: string }>(res)).batchId;
}

/** Preço gravado no cadastro da atividade. */
export async function apiActivityPrice(api: APIRequestContext, activityId: string): Promise<number> {
  const res = await api.get(`/api/activities/${activityId}`);
  await assertOk(res, 'GET /api/activities/{id}');
  return (await readJson<{ price: number }>(res)).price;
}

// ───────────────────── IA do catálogo (§10 e §11) ─────────────────────

/**
 * Liga o add-on de IA e o recurso na Central de IA. O add-on vai por SQL: chame
 * antes de qualquer leitura de plano da empresa (cache de 60 s, `tests/CLAUDE.md`).
 */
export async function enableCatalogAi(
  api: APIRequestContext,
  tenantId: string,
  feature: 'ai_price_table' | 'ai_material_list',
): Promise<void> {
  enableFeatureFlagDirect(tenantId, 'feature_ai');
  await apiSetAiFeature(api, feature, true);
}

/** Quantas chamadas o fake da OpenAI recebeu com `marker` (texto único do teste) no prompt. */
export async function aiCallsWith(marker: string): Promise<number> {
  const inbox = await fakeOpenAi.inbox({ path: '/chat/completions' });
  return inbox.filter((e) => JSON.stringify(e.body).includes(marker)).length;
}

/** Tokens de IA que a empresa gastou no mês (GET /api/ai/usage). */
export async function apiAiTokensUsed(api: APIRequestContext): Promise<number> {
  const res = await api.get('/api/ai/usage');
  await assertOk(res, 'GET /api/ai/usage');
  return (await readJson<{ tokensUsed: number }>(res)).tokensUsed;
}
