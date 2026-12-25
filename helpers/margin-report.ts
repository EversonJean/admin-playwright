import { APIRequestContext, APIResponse, expect, Locator, Page } from '@playwright/test';
import { apiCreateActivity, apiCreateCollaborator, apiCreateProduct, apiSetCompanyAddress } from './api-entities';
import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiCreatePaymentPlan,
  apiGetPaymentSummary,
  apiRegisterPayment,
  apiReversePaymentEntry,
  apiStartEvent,
} from './api-event-flow';
import { apiCloseParty, setupCostAndLimits } from './budget-pricing';
import { completeEventInThePastDirect } from './db-helper';
import { apiPurchase } from './material-margin';
import { addEventExpense } from './monthly-expenses';
import { tenantDayPlus, uniqueSuffix } from './rain-plan';
import { confirmConsumptionReview } from './rental-preparation';
import { assertOk, readJson } from './response';
import { loginPortalCollaborator } from './setup-flows';
import { addressAt } from './week-staffing';

/**
 * Margem estimada contra a real das festas concluídas (12.6 e fluxo completo 43,
 * PLANO-PRECIFICACAO-DO-ORCAMENTO §8). Estimada = preço - equipe (R$ 250,00) -
 * bexigas (R$ 2,00 por criança) - imposto (6% do preço).
 */

export const MARGIN_REPORT_ROUTE = '/app/finance/reports/margins';

/** A 2,7 km e a 16,0 km, em linha reta, da sede do `setupMarginCompany`. */
export const VENUE_3_KM = addressAt({ lat: -25.44, lng: -49.25 }, 'Jardim Botânico');
export const VENUE_16_KM = addressAt({ lat: -25.2917, lng: -49.2242 }, 'Centro');

export interface MarginCompany {
  tenantId: string;
  leaderId: string;
  /** R$ 50,00 por criança, gasta uma bexiga de R$ 2,00 por criança. */
  workshopId: string;
  /** R$ 10,00 por criança e a mesma bexiga: a avulsa que leva material à festa de pacote. */
  balloonKitId: string;
}

/** Sede no mapa, níveis, imposto de 6%, a oficina com material em estoque e o líder das festas. */
export async function setupMarginCompany(api: APIRequestContext, tenantId: string): Promise<MarginCompany> {
  await setupCostAndLimits(api);
  await apiSetCompanyAddress(api, addressAt({ lat: -25.4284, lng: -49.2733 }, 'Centro'));
  const balloon = await apiCreateProduct(api, { name: `Bexiga ${uniqueSuffix()}`, unitCost: 2 });
  await apiPurchase(api, balloon.id, 500, 2);
  const withBalloon = (price: number) =>
    apiCreateActivity(api, {
      name: `Bexigas ${price} ${uniqueSuffix()}`,
      price,
      activityProducts: [{ productId: balloon.id, qtyPerChild: 1, isChecklistOnly: false }],
    });
  const workshop = await withBalloon(50);
  const balloonKit = await withBalloon(10);
  const leader = await apiCreateCollaborator(api);
  return { tenantId, leaderId: leader.id, workshopId: workshop.id, balloonKitId: balloonKit.id };
}

/** O que aconteceu na festa além do previsto. */
export interface PartyFacts {
  expense?: number;
  /** Comissão combinada do líder; a diferença para os R$ 250,00 previstos entra na margem real. */
  commission?: number;
  tip?: number;
  /** A gorjeta é estornada depois de recebida. */
  tipReversed?: boolean;
  /** Bexigas além do previsto na conferência confirmada; omitido = sem conferência. */
  extraUsed?: number;
}

/**
 * Festa fechada pela empresa, concluída pela API (a baixa do material sai daí) e
 * passada para ontem no banco. `daysAhead` separa as festas do mesmo líder.
 */
export async function apiCompleteMarginParty(
  api: APIRequestContext,
  company: MarginCompany,
  party: Omit<Parameters<typeof apiCloseParty>[1], 'eventDate'> & { daysAhead: number },
  facts: PartyFacts = {},
): Promise<{ eventId: string; clientId: string }> {
  const { daysAhead, ...budget } = party;
  const closed = await apiCloseParty(api, { ...budget, eventDate: tenantDayPlus(daysAhead) });
  const { eventId } = closed;
  await apiAssignCollaborator(api, eventId, company.leaderId, { isLeader: true });
  await apiConfirmCollaborator(api, eventId, company.leaderId);
  if (facts.commission) {
    const res = await api.post(`/api/events/${eventId}/commissions`, {
      data: { collaboratorId: company.leaderId, kind: 'FixedAmount', value: facts.commission, notes: null },
    });
    await assertOk(res, 'POST /api/events/{id}/commissions');
  }
  if (facts.expense) await addEventExpense(api, eventId, facts.expense, 'Transporte', tenantDayPlus(0));
  if (facts.tip) {
    if (facts.tipReversed) {
      // O estorno só existe na festa com plano de pagamento.
      const { eventTotal } = await apiGetPaymentSummary(api, eventId);
      await apiCreatePaymentPlan(api, eventId, [
        { order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate: tenantDayPlus(daysAhead) },
      ]);
    }
    const paid = await apiRegisterPayment(api, eventId, {
      amount: facts.tip,
      method: 'Pix',
      extraKind: 'Tip',
      entireAmountIsExtra: true,
      note: 'Gorjeta da equipe',
    });
    if (facts.tipReversed) await apiReversePaymentEntry(api, eventId, paid.entries[0]!.id);
  }
  await apiStartEvent(api, eventId);
  await apiCompleteEvent(api, eventId);
  if (facts.extraUsed !== undefined) await reviewPartyMaterial(api, company, eventId, facts.extraUsed);
  completeEventInThePastDirect(eventId, 20);
  return closed;
}

/** O líder lança o material usado pelo Portal e o gestor confirma a conferência. */
async function reviewPartyMaterial(
  api: APIRequestContext,
  company: MarginCompany,
  eventId: string,
  extraUsed: number,
): Promise<void> {
  const url = `/api/portal/my-events/${eventId}/material-consumption`;
  const portal = await loginPortalCollaborator(company.tenantId, company.leaderId);
  try {
    const review = await portal.api.get(url);
    await assertOk(review, 'GET material-consumption (portal)');
    const { records } = await readJson<{ records: Array<{ id: string; predictedQuantity: number }> }>(review);
    expect(records.length, 'há material a conferir').toBeGreaterThan(0);
    const lines = records.map((r) => ({
      recordId: r.id,
      actualQuantity: Number(r.predictedQuantity) + extraUsed,
      reason: extraUsed ? 'Estouraram na montagem' : null,
    }));
    await assertOk(await portal.api.post(url, { data: { lines } }), 'POST material-consumption (portal)');
  } finally {
    await portal.api.dispose();
  }
  await assertOk(await confirmConsumptionReview(api, eventId, []), 'POST consumption-reviews confirm');
}

export function getMargins(api: APIRequestContext, groupBy = 'package'): Promise<APIResponse> {
  return api.get(`/api/reports/margins?groupBy=${groupBy}`);
}

export function getMarginEvents(api: APIRequestContext, key: string, groupBy = 'package'): Promise<APIResponse> {
  return api.get(`/api/reports/margins/events?groupBy=${groupBy}&key=${key}`);
}

// ───────────────────────── Tela ─────────────────────────

/** Abre "Onde ganho e onde perco" pelo link de "Relatórios" e espera a tabela. */
export async function openMarginReport(page: Page): Promise<void> {
  await page.goto('/app/finance/reports');
  await page.getByTestId('reports-link-margins').click({ timeout: 45_000 });
  await expect(page).toHaveURL(new RegExp(`${MARGIN_REPORT_ROUTE}$`));
  await expect(page.getByTestId('margin-report-table')).toBeVisible({ timeout: 30_000 });
}

/** As colunas de uma linha: grupo, festas, receita, margem estimada, margem real e diferença. */
export function marginCells(page: Page, key: string): Locator {
  return page.getByTestId(key === 'total' ? 'margin-report-total' : `margin-group-${key}`).locator('td');
}

/** Os grupos da tabela, na ordem em que aparecem. */
export function marginGroupKeys(page: Page): Promise<string[]> {
  return page
    .locator('[data-testid^="margin-group-toggle-"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')!.replace('margin-group-toggle-', '')));
}

/** Clica na festa da lista do grupo aberto e espera a aba "Rentabilidade" do evento. */
export async function openProfitabilityFromReport(page: Page, eventId: string): Promise<void> {
  await page.getByTestId(`margin-event-link-${eventId}`).click();
  await expect(page).toHaveURL(new RegExp(`/app/events/${eventId}\\?tab=profitability$`));
  await expectProfitabilityTab(page);
}

/** Abre a festa pelo endereço, na aba "Rentabilidade". */
export async function openProfitability(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}?tab=profitability`);
  await expectProfitabilityTab(page);
}

async function expectProfitabilityTab(page: Page): Promise<void> {
  await expect(page.getByRole('tab', { name: 'Rentabilidade', exact: true })).toHaveAttribute('aria-selected', 'true', {
    timeout: 45_000,
  });
  await expect(page.getByTestId('profitability-real')).toBeVisible({ timeout: 30_000 });
}
