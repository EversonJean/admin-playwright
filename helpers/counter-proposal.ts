import { APIRequestContext, APIResponse, expect, Locator, Page } from '@playwright/test';
import { apiCreateActivity, apiCreatePackage, apiCreateProduct, apiSetAiFeature } from './api-entities';
import { apiSendBudget } from './api-event-flow';
import { apiCreatePricedBudget, BudgetPricingView, setupCostAndLimits, summaryTotal } from './budget-pricing';
import { seedCompletedRefusalAnalysisDirect } from './db-helper';
import { uniqueSuffix } from './rain-plan';
import { assertOk, readJson } from './response';

/**
 * Contraproposta depois da recusa por preço (fluxo 5.20 e fluxo completo 44,
 * PLANO-PRECIFICACAO-DO-ORCAMENTO §12): o orçamento 1 da massa do 5.20, com as
 * cinco trocas da tabela do CF-01 de lá, e os gestos do cartão.
 */

export const COUNTER_PROPOSAL = 'ai_counter_proposal';
export const REFUSAL_XRAY = 'ai_refusal_analysis';

export interface CounterProposalCatalog {
  /** Texto só deste teste, no nome dos pacotes e da oficina: acha o pedido da contraproposta à IA. */
  marker: string;
  clayId: string;
  /** Completa R$ 50,00, Média R$ 45,00, Leve R$ 40,00 e Mini R$ 30,00 por criança. */
  packages: Record<'full' | 'medium' | 'light' | 'mini', { id: string; name: string }>;
}

/** Níveis, imposto de 6%, a oficina de argila avulsa e os quatro pacotes. */
export async function setupCounterProposalCatalog(api: APIRequestContext): Promise<CounterProposalCatalog> {
  const marker = uniqueSuffix();
  await setupCostAndLimits(api);
  const workshop = async (name: string, price: number, materialCost?: number): Promise<string> => {
    const material = materialCost === undefined ? null : await apiCreateProduct(api, { unitCost: materialCost });
    const activity = await apiCreateActivity(api, {
      name: `${name} ${marker}`,
      price,
      activityProducts: material ? [{ productId: material.id, qtyPerChild: 1, isChecklistOnly: false }] : [],
    });
    return activity.id;
  };
  const danceId = await workshop('Oficina de dança', 50);
  const paintingId = await workshop('Oficina de pintura', 20, 6);
  const clayId = await workshop('Oficina de argila', 10, 3);
  const pack = (name: string, fixedPricePerChild: number, activityIds: string[]) =>
    apiCreatePackage(api, {
      name: `${name} ${marker}`,
      activityIds,
      includedCollaborators: 0,
      pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild },
    });
  return {
    marker,
    clayId,
    packages: {
      full: await pack('Festa Completa', 50, [danceId, paintingId]),
      medium: await pack('Festa Média', 45, [danceId]),
      light: await pack('Festa Leve', 40, [danceId]),
      mini: await pack('Festa Mini', 30, [danceId]),
    },
  };
}

/** Rascunho de R$ 1.440,00: Festa Completa, argila e 3 pessoas cobradas a R$ 80,00. Margem de R$ 823,60. */
export function apiCreateFullPartyBudget(
  api: APIRequestContext,
  catalog: CounterProposalCatalog,
): Promise<BudgetPricingView & { clientId: string }> {
  return apiCreatePricedBudget(api, {
    packageId: catalog.packages.full.id,
    activityIds: [catalog.clayId],
    teamSize: 3,
    teamPricePerCollaborator: 80,
  });
}

export async function apiRefuseBudget(api: APIRequestContext, budgetId: string, reason: string): Promise<void> {
  await assertOk(await api.post(`/api/budgets/${budgetId}/refuse`, { data: { reason } }), 'POST /api/budgets/{id}/refuse');
}

/** O orçamento do `apiCreateFullPartyBudget` enviado, recusado e já analisado pelo Raio-X (análise direto no banco). */
export async function setupRefusedBudget(
  api: APIRequestContext,
  catalog: CounterProposalCatalog,
  refusal: { reason?: string; category?: 'Price' | 'DateUnavailable' } = {},
): Promise<BudgetPricingView & { clientId: string }> {
  const budget = await apiCreateFullPartyBudget(api, catalog);
  await apiSendBudget(api, budget.id);
  await apiRefuseBudget(api, budget.id, refusal.reason ?? 'Achou o valor alto');
  seedCompletedRefusalAnalysisDirect(budget.id, {
    category: refusal.category ?? 'Price',
    summary: 'Análise do teste.',
    lostValue: budget.total,
  });
  return budget;
}

/** A função "Contraproposta por escopo" ligada, o catálogo e um orçamento recusado por preço. */
export async function setupPriceRefusal(api: APIRequestContext, reason?: string) {
  await apiSetAiFeature(api, COUNTER_PROPOSAL, true);
  const catalog = await setupCounterProposalCatalog(api);
  return { catalog, budget: await setupRefusedBudget(api, catalog, { reason }) };
}

export interface RefusalAnalysisRow {
  sourceId: string;
  sourceClosedAt: string;
  status: string;
  category: string | null;
}

/** As análises do Raio-X para o orçamento, da recusa mais nova para a mais antiga. */
export async function apiBudgetRefusals(api: APIRequestContext, budgetId: string): Promise<RefusalAnalysisRow[]> {
  const res = await api.get('/api/ai/refusal-analysis?pageSize=50');
  await assertOk(res, 'GET /api/ai/refusal-analysis');
  return (await readJson<{ items: RefusalAnalysisRow[] }>(res)).items
    .filter((i) => i.sourceId === budgetId)
    .sort((a, b) => b.sourceClosedAt.localeCompare(a.sourceClosedAt));
}

/** Espera o worker do Raio-X (um ciclo por minuto) concluir a análise da recusa de número `count`; devolve a categoria. */
export async function waitForRefusalAnalysis(api: APIRequestContext, budgetId: string, count = 1): Promise<string | null> {
  await expect
    .poll(
      async () => {
        const rows = await apiBudgetRefusals(api, budgetId);
        return rows.length === count ? rows[0]!.status : 'absent';
      },
      { message: 'o Raio-X conclui a análise', timeout: 200_000, intervals: [2_000, 5_000, 10_000] },
    )
    .toBe('Completed');
  return (await apiBudgetRefusals(api, budgetId))[0]!.category;
}

export async function apiCounterProposalAvailable(api: APIRequestContext, budgetId: string): Promise<boolean> {
  const res = await api.get(`/api/budgets/${budgetId}`);
  await assertOk(res, 'GET /api/budgets/{id}');
  return (await readJson<{ counterProposalAvailable: boolean }>(res)).counterProposalAvailable;
}

export function postCounterProposal(api: APIRequestContext, budgetId: string): Promise<APIResponse> {
  return api.post(`/api/budgets/${budgetId}/counter-proposal`);
}

/** Os ids das trocas do `apiCreateFullPartyBudget`, da maior para a menor margem. */
export function alternativeIdsByMargin(catalog: CounterProposalCatalog): string[] {
  const { medium, light, mini } = catalog.packages;
  return [
    `swapPackage:${medium.id}`,
    'oneLessPerson',
    `swapPackage:${light.id}`,
    `removeActivity:${catalog.clayId}`,
    `swapPackage:${mini.id}`,
  ];
}

// ───────────────────────── Tela ─────────────────────────

export function counterProposalPanel(page: Page): Locator {
  return page.getByTestId('counter-proposal-panel');
}

/** Abre o orçamento recusado e espera o motivo da recusa. O cartão, se houver, já está na tela. */
export async function openRefusedBudget(page: Page, budgetId: string): Promise<void> {
  await page.goto(`/app/budgets/${budgetId}`);
  await expect(page.getByTestId('budget-form-refusal')).toBeVisible({ timeout: 45_000 });
}

/** "Montar contraproposta" (ou "Montar de novo"), e espera a resposta do back; devolve o status. */
export async function buildCounterProposal(page: Page, budgetId: string): Promise<number> {
  const answered = page.waitForResponse((r) => r.url().endsWith(`/api/budgets/${budgetId}/counter-proposal`), {
    timeout: 60_000,
  });
  await page.getByTestId('counter-proposal-build').click();
  return (await answered).status();
}

export function alternative(page: Page, id: string): Locator {
  return page.getByTestId(`counter-proposal-${id}`);
}

/** As trocas da tela, na ordem em que aparecem, com os dois textos de valor de cada uma. */
export async function readAlternatives(page: Page): Promise<Array<{ id: string; total: string; margin: string }>> {
  return page
    .getByTestId('counter-proposal-list')
    .locator('> li')
    .evaluateAll((items) =>
      items.map((item) => {
        const text = (testId: string) =>
          (item.querySelector(`[data-testid="${testId}"]`)?.textContent ?? '').replace(/\s+/g, ' ').trim();
        return {
          id: (item.getAttribute('data-testid') ?? '').replace('counter-proposal-', ''),
          total: text('counter-proposal-total'),
          margin: text('counter-proposal-margin'),
        };
      }),
    );
}

/** "Usar esta" e "Reabrir": espera o rascunho com a troca no formulário e o "Resumo" no total dado. */
export async function applyAlternative(page: Page, id: string, total: string): Promise<void> {
  await alternative(page, id).getByTestId('counter-proposal-use').click();
  await expect(page.getByTestId('confirm-title')).toHaveText('Reabrir como rascunho');
  await page.getByTestId('confirm-ok').click();
  await expect(page.getByTestId('budget-form-refusal')).toHaveCount(0, { timeout: 30_000 });
  await expect(counterProposalPanel(page)).toHaveCount(0);
  await expect(summaryTotal(page)).toHaveText(total, { timeout: 30_000 });
}
