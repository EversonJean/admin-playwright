import { APIRequestContext, APIResponse, Browser, expect, Locator, Page } from '@playwright/test';
import {
  apiCreateActivity,
  apiCreateClient,
  apiCreateCollaboratorLevel,
  apiSetCompanyAddress,
  apiSetSettingParameter,
} from './api-entities';
import { AcceptBudgetResult, budgetRequestBody, CreateBudgetInput } from './api-event-flow';
import { systemUrl } from './company-address';
import { fakeGoogleMaps, uniquePointNear } from './fake-providers';
import { tenantDayPlus } from './rain-plan';
import { assertOk, readJson } from './response';
import { snack } from './ui';
import { addressAt } from './week-staffing';

/**
 * Preço do orçamento (PLANO-PRECIFICACAO-DO-ORCAMENTO, fluxos 5.14 a 5.19, 5.21 e 5.22):
 * massa por API com números fixos (R$ por criança x 20 crianças), leitura dos
 * totais e os gestos da tela do orçamento.
 */

export const PRICING_CHILDREN = 20;

/** O que os specs de preço leem do `GET /api/budgets/{id}`. */
export interface BudgetPricingView {
  id: string;
  status: string;
  teamSize: number;
  billedTeamSize: number;
  teamCost: number;
  displacementFee: number;
  discountApplied: number;
  subtotal: number;
  total: number;
  totalPerOccurrence: number;
}

export async function apiGetBudgetPricing(api: APIRequestContext, budgetId: string): Promise<BudgetPricingView> {
  const res = await api.get(`/api/budgets/${budgetId}`);
  await assertOk(res, 'GET /api/budgets/{id}');
  return readJson<BudgetPricingView>(res);
}

/** Níveis do `apiCreateTeamLevels`: `leadId` = "Pleno", `supportId` = "Júnior". */
export interface TeamLevels {
  leadId: string;
  supportId: string;
}

/** "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, apoio): 2 pessoas custam R$ 250,00; 3, R$ 350,00. */
export async function apiCreateTeamLevels(api: APIRequestContext): Promise<TeamLevels> {
  const support = await apiCreateCollaboratorLevel(api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
  const lead = await apiCreateCollaboratorLevel(api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
  return { leadId: lead.id, supportId: support.id };
}

/** POST /api/displacement-rules — regra ativa de valor fixo em qualquer distância. `Charge` cobra do cliente; `Cost` é custo da empresa. */
export async function apiCreateFlatDisplacementRule(
  api: APIRequestContext,
  input: { name: string; amount: number; purpose: 'Charge' | 'Cost' },
): Promise<string> {
  const res = await api.post('/api/displacement-rules', {
    data: {
      name: input.name,
      roundTrip: false,
      perCollaborator: false,
      minimumCharge: 0,
      bands: [{ fromKm: 0, toKm: null, mode: 'FixedAmount', amount: input.amount }],
      purpose: input.purpose,
    },
  });
  await assertOk(res, 'POST /api/displacement-rules');
  return (await readJson<{ id: string }>(res)).id;
}

/** Níveis, imposto de 6% e limite de desconto de 20%: com 2 pessoas e sem outro custo, o piso é R$ 265,96. */
export async function setupCostAndLimits(api: APIRequestContext): Promise<TeamLevels> {
  const levels = await apiCreateTeamLevels(api);
  await apiSetSettingParameter(api, 'FINANCIAL_TAX_PERCENT', 6);
  await apiSetSettingParameter(api, 'FINANCIAL_MAX_DISCOUNT_PERCENT', 20);
  return levels;
}

/**
 * POST /api/budgets de um rascunho com 20 crianças, 2 pessoas na festa e equipe
 * sem cobrança (o total é só o das atividades). `extra` leva o que o
 * `budgetRequestBody` não monta: desconto, `billedTeamSize`, linha por distância.
 */
export async function apiCreatePricedBudget(
  api: APIRequestContext,
  input: Partial<CreateBudgetInput> & { activityIds: string[] },
  extra: Record<string, unknown> = {},
): Promise<BudgetPricingView & { clientId: string }> {
  const clientId = input.clientId ?? (await apiCreateClient(api)).id;
  const body = budgetRequestBody({
    eventDate: tenantDayPlus(30),
    childrenCount: PRICING_CHILDREN,
    teamSize: 2,
    teamPricePerCollaborator: 0,
    ...input,
    clientId,
  });
  const res = await api.post('/api/budgets', { data: { ...body, ...extra } });
  await assertOk(res, 'POST /api/budgets');
  const { id } = await readJson<{ id: string }>(res);
  return { ...(await apiGetBudgetPricing(api, id)), clientId };
}

/** Sede e festa em pontos só deste teste, a 32 km no fake do Google; devolve o endereço da festa. */
export async function setupPartyDistance(api: APIRequestContext): Promise<Record<string, unknown>> {
  const headquarters = uniquePointNear({ lat: -25.4284, lng: -49.2733 });
  const venue = uniquePointNear({ lat: -25.2917, lng: -49.2242 });
  await fakeGoogleMaps.putDistances([{ from: headquarters, to: venue, minutes: 40, km: 32 }]);
  await apiSetCompanyAddress(api, addressAt(headquarters, 'Centro'));
  return addressAt(venue, 'Centro');
}

/** Festa fechada pela empresa (rascunho e "Fechar orçamento"), com os defaults do `apiCreatePricedBudget`. */
export async function apiCloseParty(
  api: APIRequestContext,
  input: Parameters<typeof apiCreatePricedBudget>[1],
  extra: Record<string, unknown> = {},
): Promise<{ eventId: string; clientId: string }> {
  const budget = await apiCreatePricedBudget(api, input, extra);
  const res = await api.post(`/api/budgets/${budget.id}/accept`);
  await assertOk(res, 'POST /api/budgets/{id}/accept');
  return { eventId: (await readJson<AcceptBudgetResult>(res)).anchorEventId, clientId: budget.clientId };
}

/** O que os specs de preço leem do `GET /api/budgets/{id}/versions`; `pricingFacts` é o do momento do envio. */
export interface BudgetVersionView {
  version: number;
  reason: 'Sent' | 'Edited';
  pricingFacts: { marginAmount: number; floorPrice: number | null } | null;
}

/** As versões do orçamento, da primeira para a última. */
export async function apiListPricedVersions(api: APIRequestContext, budgetId: string): Promise<BudgetVersionView[]> {
  const res = await api.get(`/api/budgets/${budgetId}/versions`);
  await assertOk(res, 'GET /api/budgets/{id}/versions');
  return (await readJson<BudgetVersionView[]>(res)).sort((a, b) => a.version - b.version);
}

/** Desconto percentual do corpo do orçamento, com o motivo. */
export function percentDiscount(percent: number): Record<string, unknown> {
  return { discountPercentage: percent, discountReason: 'Negociação' };
}

/** Repetição semanal a partir de `eventDate`, terminando depois de `occurrenceCount` datas. */
export function weeklySeries(eventDate: string, occurrenceCount: number): NonNullable<CreateBudgetInput['recurrence']> {
  const weekday = new Date(`${eventDate}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  return { daysOfWeek: [weekday], occurrenceCount };
}

/** Os eventos do cliente (`GET /api/events?clientId=`): o que o aceite criou. */
export async function apiListClientEvents(
  api: APIRequestContext,
  clientId: string,
): Promise<Array<{ id: string; total: number }>> {
  const res = await api.get(`/api/events?clientId=${clientId}&pageSize=100`);
  await assertOk(res, 'GET /api/events?clientId=');
  return (await readJson<{ items: Array<{ id: string; total: number }> }>(res)).items;
}

// ───────────────────────── Tela do orçamento ─────────────────────────

export function summaryTotal(page: Page): Locator {
  return page.getByTestId('budget-summary-total');
}

/** Abre o orçamento salvo e espera o "Resumo" calcular o total dado (ex.: `'R$ 1.890,00'`). */
export async function openBudgetForm(page: Page, budgetId: string, total: string): Promise<void> {
  await page.goto(`/app/budgets/${budgetId}`);
  await expect(page.getByTestId('budget-form-page')).toBeVisible({ timeout: 45_000 });
  await expect(summaryTotal(page)).toHaveText(total, { timeout: 45_000 });
}

/** "Salvar alterações": espera o PUT dar certo e a volta para a lista. */
export async function saveBudgetForm(page: Page, budgetId: string): Promise<void> {
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().endsWith(`/api/budgets/${budgetId}`),
  );
  await page.getByTestId('budget-form-save').click();
  expect((await saved).status(), 'PUT /api/budgets/{id}').toBe(200);
  await page.waitForURL(/\/app\/budgets\/list(\?|$)/);
}

/** "Enviar" ou "Fechar orçamento" na tela, com a confirmação; devolve o status e o corpo da resposta do back. */
export async function leaveDraftOnScreen(
  page: Page,
  budgetId: string,
  action: 'send' | 'accept',
): Promise<{ status: number; body: { data?: Record<string, unknown>; errors?: Array<{ code: string; description: string }> } }> {
  await page.getByTestId(`budget-form-${action}`).click();
  const response = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/budgets/${budgetId}/${action}`),
  );
  await page.getByTestId('confirm-ok').click();
  const res = await response;
  const body = (await res.json()) as Awaited<ReturnType<typeof leaveDraftOnScreen>>['body'];
  await expect(page.getByTestId('confirm-ok')).toHaveCount(0);
  return { status: res.status(), body };
}

/** "Salvar alterações" num orçamento enviado, com "Salvar e resetar aceite": ele volta para rascunho. */
export async function saveSentBudgetForm(page: Page, budgetId: string): Promise<void> {
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().endsWith(`/api/budgets/${budgetId}`),
  );
  await page.getByTestId('budget-form-save').click();
  await page.getByTestId('confirm-ok').click();
  expect((await saved).status(), 'PUT /api/budgets/{id}').toBe(200);
  await page.waitForURL(/\/app\/budgets\/list(\?|$)/);
}

/** Abre a festa na aba "Financeiro" e espera o quadro "Custo e margem". */
export async function openEventCost(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}`);
  await page.getByRole('tab', { name: 'Financeiro', exact: true }).click({ timeout: 45_000 });
  await expect(page.getByTestId('event-cost-card')).toBeVisible({ timeout: 30_000 });
}

/** Clica num link que abre em outra aba do navegador e devolve a aba nova; a original continua aberta. */
export async function openInNewTab(page: Page, link: Locator): Promise<Page> {
  const opened = page.context().waitForEvent('page');
  await link.click();
  return opened;
}

/** Abre a janela "Fechar por valor" e digita o total em centavos (`180000` = R$ 1.800,00). */
export async function askCloseByTotal(page: Page, cents: number): Promise<void> {
  await expect(page.getByTestId('budget-form-close-by-total')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('budget-form-close-by-total').click();
  await page.getByTestId('close-by-total-target').fill(String(cents));
}

/** "Aplicar" na janela "Fechar por valor", que fecha e leva o desconto ao formulário. */
export async function applyCloseByTotal(page: Page): Promise<void> {
  await page.getByTestId('close-by-total-apply').click();
  await expect(page.getByTestId('close-by-total-apply')).toHaveCount(0);
}

/** A proposta do link público no navegador do cliente (contexto sem sessão). Quem chama fecha com `page.context().close()`. */
export async function openPublicBudget(browser: Browser, token: string): Promise<Page> {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
  });
  const page = await context.newPage();
  await page.goto(systemUrl(`/budgets/${token}`));
  await expect(page.getByTestId('public-budget-header')).toBeVisible({ timeout: 45_000 });
  return page;
}

// ───────────────────────── Prévia e fechar por valor pela API ─────────────────────────

/** Corpo do `POST /api/budgets/pricing-preview` com os defaults do `apiCreatePricedBudget`. */
export function previewBody(input: {
  activityIds?: string[];
  packageId?: string;
  teamSize?: number;
  address?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    packageId: input.packageId ?? null,
    childrenCount: PRICING_CHILDREN,
    teamSize: input.teamSize ?? 2,
    teamPricePerCollaborator: 0,
    displacementFee: 0,
    items: (input.activityIds ?? []).map((activityId) => ({ activityId, quantity: 1 })),
    ...(input.address ? { address: input.address } : {}),
  };
}

export function postPreview(api: APIRequestContext, composition: Record<string, unknown>): Promise<APIResponse> {
  return api.post('/api/budgets/pricing-preview', { data: composition });
}

export function postDiscountForTotal(
  api: APIRequestContext,
  targetTotal: number,
  composition: Record<string, unknown>,
): Promise<APIResponse> {
  return api.post('/api/budgets/discount-for-total', { data: { targetTotal, composition } });
}

// ───────────────────────── Alavancas de margem (5.18 e 5.19) ─────────────────────────

/** Os ids das alavancas do `setupLeverBudget`, na ordem do efeito na margem. */
export const LEVERS_BY_EFFECT = [
  'removeDiscount',
  'oneLessPerson',
  'billOneMorePerson',
  'chargeSuggestedDisplacement',
  'chargePersonAtCost',
] as const;

export type LeverId = (typeof LEVERS_BY_EFFECT)[number];

/**
 * Orçamento com as cinco alavancas (o orçamento 1 da massa do 5.18): 20 crianças a
 * R$ 50,00, 3 pessoas na festa e 1 cobrada a R$ 80,00, deslocamento de R$ 40,00 com
 * R$ 100,00 sugerido, e 10% de desconto. Total de R$ 1.008,00 e margem de R$ 597,52.
 * `ruleName` vai no texto de uma alavanca, e por ele o teste acha o próprio pedido à IA.
 */
export async function setupLeverBudget(
  api: APIRequestContext,
  ruleName = 'Deslocamento da cidade',
  extra: Record<string, unknown> = percentDiscount(10),
) {
  await setupCostAndLimits(api);
  const address = await setupPartyDistance(api);
  await apiCreateFlatDisplacementRule(api, { name: ruleName, amount: 100, purpose: 'Charge' });
  const activity = await apiCreateActivity(api, { price: 50 });
  const budget = await apiCreatePricedBudget(
    api,
    { activityIds: [activity.id], address, teamSize: 3, teamPricePerCollaborator: 80, displacementFee: 40 },
    { billedTeamSize: 1, ...extra },
  );
  /** O mesmo orçamento, como a tela o manda para a prévia, as alavancas e a IA. */
  const composition = {
    ...previewBody({ activityIds: [activity.id], teamSize: 3, address }),
    teamPricePerCollaborator: 80,
    displacementFee: 40,
    billedTeamSize: 1,
    ...extra,
  };
  return { budget, activity, address, composition };
}

/** "Ver alavancas", e espera a lista. */
export async function openMarginLevers(page: Page): Promise<void> {
  await expect(page.getByTestId('margin-levers-open')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('margin-levers-open').click();
  await expect(page.getByTestId('margin-levers-list')).toBeVisible({ timeout: 30_000 });
}

export function marginLever(page: Page, id: string): Locator {
  return page.getByTestId(`margin-lever-${id}`);
}

/** As alavancas da tela, na ordem em que aparecem, com os dois efeitos de cada uma. */
export async function readMarginLevers(page: Page): Promise<Array<{ id: string; margin: string; total: string }>> {
  return page.getByTestId('margin-levers-list').locator('> li').evaluateAll((items) =>
    items.map((item) => {
      const text = (testId: string) =>
        (item.querySelector(`[data-testid="${testId}"]`)?.textContent ?? '').replace(/\s+/g, ' ').trim();
      return {
        id: (item.getAttribute('data-testid') ?? '').replace('margin-lever-', ''),
        margin: text('margin-lever-margin-effect'),
        total: text('margin-lever-total-effect'),
      };
    }),
  );
}

/** "Aplicar no formulário" da alavanca, com o aviso de que ainda falta salvar. */
export async function applyMarginLever(page: Page, id: string): Promise<void> {
  await marginLever(page, id).getByTestId('margin-lever-apply').click();
  await expect(snack(page, 'Aplicado no formulário. Salve o orçamento para valer.')).toBeVisible();
}

export function postMarginLevers(api: APIRequestContext, composition: Record<string, unknown>): Promise<APIResponse> {
  return api.post('/api/budgets/margin-levers', { data: composition });
}

export function postMarginAdvisor(api: APIRequestContext, composition: Record<string, unknown>): Promise<APIResponse> {
  return api.post('/api/budgets/margin-advisor', { data: composition });
}
