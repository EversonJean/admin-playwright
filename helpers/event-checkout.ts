import { APIRequestContext, APIResponse, Page, expect } from '@playwright/test';
import { NotificationItem, apiListNotifications, apiSetSettingParameter } from './api-entities';
import { assertOk, readJson, unwrapList } from './response';

/**
 * Checkout da festa (PLANO-CHECKOUT-DA-FESTA, CK-A a CK-D): o modelo da empresa
 * (`/api/checkout/*`), o checkout de cada festa (`/api/events/{id}/checkout/*`),
 * a visão da equipe no Portal (`/api/portal/my-events/{id}/checkout/*`) e a
 * revisão do gestor (`checkout/review`, `/api/event-checkouts/pending-review`,
 * o card do Início e o aviso "Checkout para revisar") e as sugestões da IA
 * (CK-E: `checkout/suggest`, `items/{id}/accept`), para os specs `6.12`,
 * `6.13`, `6.14`, `6.15` e `13.10`. A massa manual (`seeds/lib/checkout.ts`) faz o
 * mesmo pelo `Lot`; aqui é pela API autenticada do teste.
 */

export type CheckoutItemKind = 'Task' | 'ReturnMaterial' | 'ClientTalk' | 'ClientRating';
export type CheckoutItemStatus = 'Suggested' | 'Pending' | 'Done' | 'Partial' | 'NotDone' | 'Dismissed';
export type CheckoutItemSource = 'Template' | 'MaterialRule' | 'ReusableProduct' | 'Rental' | 'Ai' | 'Manual';
export type CheckoutUnavailableReason = 'Disabled' | 'KindNotSupported' | 'EventCanceled';

// ─────────────────────────── modelo (CK-A) ───────────────────────────

export interface CheckoutTemplateItem {
  id: string;
  title: string;
  description: string | null;
  kind: CheckoutItemKind;
  isMandatory: boolean;
  eventCategoryId: string | null;
  eventCategoryName: string | null;
  sortOrder: number;
}

export interface CheckoutSetup {
  enabled: boolean;
  items: CheckoutTemplateItem[];
}

export interface CheckoutMaterialRule {
  id: string;
  targetType: 'Product' | 'EquipmentType';
  targetId: string;
  targetName: string | null;
  title: string;
  description: string | null;
  kind: CheckoutItemKind;
  isMandatory: boolean;
  sortOrder: number;
}

export interface CheckoutTemplateItemInput {
  title: string;
  kind?: CheckoutItemKind;
  isMandatory?: boolean;
  eventCategoryId?: string | null;
}

export interface CheckoutMaterialRuleInput {
  targetType: 'Product' | 'EquipmentType';
  targetId: string;
  title: string;
  kind?: 'Task' | 'ReturnMaterial';
  isMandatory?: boolean;
}

export function templateItemBody(input: CheckoutTemplateItemInput, sortOrder: number | null = null) {
  return {
    title: input.title,
    description: null,
    kind: input.kind ?? 'Task',
    isMandatory: input.isMandatory ?? false,
    eventCategoryId: input.eventCategoryId ?? null,
    sortOrder,
  };
}

export function materialRuleBody(input: CheckoutMaterialRuleInput, sortOrder: number | null = null) {
  return {
    targetType: input.targetType,
    targetId: input.targetId,
    title: input.title,
    description: null,
    kind: input.kind ?? 'Task',
    isMandatory: input.isMandatory ?? false,
    sortOrder,
  };
}

/** Liga "Usar checkout nas festas" e cria os seis itens sugeridos ("Começar com as sugestões"). */
export async function apiTurnOnCheckout(api: APIRequestContext): Promise<CheckoutSetup> {
  await apiSetSettingParameter(api, 'EVENT_CHECKOUT_ENABLED', 'true');
  const res = await api.post('/api/checkout/template-items/starter');
  await assertOk(res, 'POST /api/checkout/template-items/starter');
  return readJson<CheckoutSetup>(res);
}

export async function apiGetCheckoutSetup(api: APIRequestContext): Promise<CheckoutSetup> {
  const res = await api.get('/api/checkout/template-items');
  await assertOk(res, 'GET /api/checkout/template-items');
  return readJson<CheckoutSetup>(res);
}

export async function apiCreateCheckoutTemplateItem(
  api: APIRequestContext,
  input: CheckoutTemplateItemInput,
): Promise<CheckoutTemplateItem> {
  const res = await api.post('/api/checkout/template-items', { data: templateItemBody(input) });
  await assertOk(res, 'POST /api/checkout/template-items');
  return readJson<CheckoutTemplateItem>(res);
}

export async function apiListCheckoutMaterialRules(api: APIRequestContext): Promise<CheckoutMaterialRule[]> {
  const res = await api.get('/api/checkout/material-rules');
  await assertOk(res, 'GET /api/checkout/material-rules');
  return readJson<CheckoutMaterialRule[]>(res);
}

export async function apiCreateCheckoutMaterialRule(
  api: APIRequestContext,
  input: CheckoutMaterialRuleInput,
): Promise<CheckoutMaterialRule> {
  const res = await api.post('/api/checkout/material-rules', { data: materialRuleBody(input) });
  await assertOk(res, 'POST /api/checkout/material-rules');
  return readJson<CheckoutMaterialRule>(res);
}

// ─────────────────────────── checkout da festa (CK-B) ───────────────────────────

export interface EventCheckoutItem {
  id: string;
  source: CheckoutItemSource;
  kind: CheckoutItemKind;
  title: string;
  isMandatory: boolean;
  expectedQuantity: number | null;
  unit: string | null;
  status: CheckoutItemStatus;
  note: string | null;
  rating: number | null;
  resolvedAt: string | null;
  resolvedByName: string | null;
  resolvedByTeam: boolean;
  dismissReason: string | null;
  isStale: boolean;
  /** CK-E (Etapa 297): o motivo da sugestão da IA; nulo nos outros itens. */
  aiReason: string | null;
}

export interface EventCheckout {
  enabled: boolean;
  status: 'Open' | 'Concluded' | 'Reviewed' | null;
  materialChanged: boolean;
  counts: { pending: number; done: number; partial: number; notDone: number; dismissed: number; suggested: number } | null;
  items: EventCheckoutItem[];
  concludedAt: string | null;
  concludedByName: string | null;
  /** CK-D (Etapa 296): concluído pelo ciclo diário, sem autor. */
  autoConcluded: boolean;
  /** CK-D, decisão 11: "Checkout não feito", gerado e concluído pelo ciclo diário. */
  notPerformed: boolean;
  reviewedAt: string | null;
  reviewedByName: string | null;
  reviewNote: string | null;
  /** CK-E (Etapa 297): add-on `feature_ai` e card "Checkout da festa com IA" ligados (sem a cota). */
  aiSuggestionsEnabled: boolean;
  /** CK-E, R-E5: quando o "Sugerir de novo" volta a valer; nulo fora do cooldown. */
  nextAiSuggestAt: string | null;
}

/** O card "Checkout da festa com IA" da Central de IA (`AiFeatureCodes.Checkout`). */
export const CHECKOUT_AI_FEATURE = 'ai_checkout';

export interface EventCheckoutAvailability {
  available: boolean;
  reason: CheckoutUnavailableReason | null;
}

const checkoutBase = (eventId: string) => `/api/events/${eventId}/checkout`;

export function getCheckoutAvailability(api: APIRequestContext, eventId: string): Promise<APIResponse> {
  return api.get(`${checkoutBase(eventId)}/availability`);
}

export async function apiGetCheckoutAvailability(
  api: APIRequestContext,
  eventId: string,
): Promise<EventCheckoutAvailability> {
  const res = await getCheckoutAvailability(api, eventId);
  await assertOk(res, 'GET checkout/availability');
  return readJson<EventCheckoutAvailability>(res);
}

/** GET do checkout sem lançar (o spec afirma a recusa). Gera a lista na primeira leitura (decisão 21). */
export function getCheckout(api: APIRequestContext, eventId: string): Promise<APIResponse> {
  return api.get(checkoutBase(eventId));
}

export async function apiGetCheckout(api: APIRequestContext, eventId: string): Promise<EventCheckout> {
  const res = await getCheckout(api, eventId);
  await assertOk(res, 'GET checkout');
  return readJson<EventCheckout>(res);
}

/** POST num verbo do checkout (`refresh`, `items/{id}/resolve`, `conclude`…) sem lançar. */
export function checkoutPost(api: APIRequestContext, eventId: string, path: string, data?: unknown): Promise<APIResponse> {
  return api.post(`${checkoutBase(eventId)}/${path}`, data === undefined ? undefined : { data });
}

export async function apiCheckoutPost(
  api: APIRequestContext,
  eventId: string,
  path: string,
  data?: unknown,
): Promise<EventCheckout> {
  const res = await checkoutPost(api, eventId, path, data);
  await assertOk(res, `POST checkout/${path}`);
  return readJson<EventCheckout>(res);
}

/**
 * Os verbos de escrita do admin sobre um item, com o corpo mínimo válido: o
 * spec de permissão e de isolamento passa por todos.
 */
export function checkoutWrites(itemId: string): Array<{ path: string; data?: unknown }> {
  return [
    { path: 'refresh' },
    { path: 'items', data: { title: 'Item E2E de fora da tela', description: null, kind: 'Task' } },
    { path: `items/${itemId}/resolve`, data: { status: 'Done', note: null, rating: null } },
    { path: `items/${itemId}/dismiss`, data: { reason: null } },
    { path: `items/${itemId}/restore` },
    { path: 'conclude' },
    { path: 'reopen' },
  ];
}

// ─────────────────────────── revisão do gestor (CK-D) ───────────────────────────

/** "Marcar como revisado" sem lançar (o spec afirma a recusa: RV4, permissão, outra empresa). */
export function reviewCheckout(
  api: APIRequestContext,
  eventId: string,
  body: { note?: string | null; promoteItemIds?: string[] } = {},
): Promise<APIResponse> {
  return checkoutPost(api, eventId, 'review', { note: body.note ?? null, promoteItemIds: body.promoteItemIds ?? [] });
}

/** `EventCheckoutPendingReviewDto`: uma linha de "Checkouts a revisar". */
export interface EventCheckoutPendingReview {
  eventId: string;
  eventLabel: string;
  eventDate: string;
  startTime: string | null;
  concludedAt: string;
  autoConcluded: boolean;
  notPerformed: boolean;
  notDoneCount: number;
  partialCount: number;
  mandatoryNotDoneCount: number;
  dismissedCount: number;
  clientRating: number | null;
}

/** GET /api/event-checkouts/pending-review sem lançar (o Portal leva 403). */
export function getPendingReview(api: APIRequestContext): Promise<APIResponse> {
  return api.get('/api/event-checkouts/pending-review?page=1&pageSize=50');
}

export async function apiListPendingReview(api: APIRequestContext): Promise<EventCheckoutPendingReview[]> {
  const res = await getPendingReview(api);
  await assertOk(res, 'GET /api/event-checkouts/pending-review');
  return unwrapList<EventCheckoutPendingReview>(res);
}

/** A chave do card "Checkouts a revisar" no Início (`HomeSectionKeys.EventCheckoutReview`). */
export const HOME_CHECKOUT_REVIEW_KEY = 'event-checkout-review';

/**
 * O card "Checkouts a revisar" do GET /api/home: `section` nula sem pendência
 * ou sem o card; `allClear` diz se o card se aplica e está em dia (o chip).
 */
export async function apiGetHomeCheckoutReview(
  api: APIRequestContext,
): Promise<{ section: { count: number; route: string } | null; allClear: boolean }> {
  const res = await api.get('/api/home');
  await assertOk(res, 'GET /api/home');
  const home = await readJson<{ eventCheckoutReview: { count: number; route: string } | null; allClear: string[] }>(res);
  return { section: home.eventCheckoutReview, allClear: home.allClear.includes(HOME_CHECKOUT_REVIEW_KEY) };
}

/** Os avisos "Checkout para revisar" (tipo 48) da festa no sino do usuário da API. */
export async function apiListCheckoutToReviewNotices(api: APIRequestContext, eventId: string): Promise<NotificationItem[]> {
  return (await apiListNotifications(api)).filter(
    (n) => n.type === 'EventCheckoutToReview' && n.contextEntityId === eventId,
  );
}

// ─────────────────────────── Portal (CK-C) ───────────────────────────

/** Item como a equipe o vê (`MyEventCheckoutItemDto`): sem origem nem id de usuário. */
export interface MyEventCheckoutItem {
  id: string;
  kind: CheckoutItemKind;
  title: string;
  isMandatory: boolean;
  status: CheckoutItemStatus;
  note: string | null;
  rating: number | null;
  resolvedByName: string | null;
  canChange: boolean;
  dismissReason: string | null;
  dismissedByName: string | null;
  aiReason: string | null;
}

/** `MyEventCheckoutDto`: os `can*` já decididos pelo back (R3, R7, R8). */
export interface MyEventCheckout {
  enabled: boolean;
  available: boolean;
  status: 'Open' | 'Concluded' | 'Reviewed' | null;
  isLeader: boolean;
  canEditList: boolean;
  canConclude: boolean;
  counts: { pending: number; done: number; partial: number; notDone: number; dismissed: number; suggested: number };
  concludedByName: string | null;
  autoConcluded: boolean;
  items: MyEventCheckoutItem[];
}

const portalCheckoutBase = (eventId: string) => `/api/portal/my-events/${eventId}/checkout`;

/** GET do checkout no Portal sem lançar. Gera a lista na primeira leitura do dia da festa. */
export function getPortalCheckout(api: APIRequestContext, eventId: string): Promise<APIResponse> {
  return api.get(portalCheckoutBase(eventId));
}

export async function apiGetPortalCheckout(api: APIRequestContext, eventId: string): Promise<MyEventCheckout> {
  const res = await getPortalCheckout(api, eventId);
  await assertOk(res, 'GET portal checkout');
  return readJson<MyEventCheckout>(res);
}

/** POST num verbo do checkout do Portal (`items/{id}/resolve`, `conclude`…) sem lançar. */
export function portalCheckoutPost(
  api: APIRequestContext,
  eventId: string,
  path: string,
  data?: unknown,
): Promise<APIResponse> {
  return api.post(`${portalCheckoutBase(eventId)}/${path}`, data === undefined ? undefined : { data });
}

export async function apiPortalCheckoutPost(
  api: APIRequestContext,
  eventId: string,
  path: string,
  data?: unknown,
): Promise<MyEventCheckout> {
  const res = await portalCheckoutPost(api, eventId, path, data);
  await assertOk(res, `POST portal checkout/${path}`);
  return readJson<MyEventCheckout>(res);
}

/** Os verbos de escrita do Portal sobre um item, com o corpo mínimo válido (permissão e isolamento). */
export function portalCheckoutWrites(itemId: string): Array<{ path: string; data?: unknown }> {
  return [
    { path: `items/${itemId}/resolve`, data: { status: 'Done', note: null, rating: null } },
    { path: `items/${itemId}/dismiss`, data: { reason: null } },
    { path: `items/${itemId}/restore` },
    { path: `items/${itemId}/accept` },
    { path: 'items', data: { title: 'Item E2E de fora da tela', description: null, kind: 'Task' } },
    { path: 'refresh' },
    { path: 'conclude' },
  ];
}

/** Abre a festa no Portal e espera o card "Checkout da festa". */
export async function openPortalCheckoutCard(page: Page, eventId: string): Promise<void> {
  await page.goto(`/portal/events/${eventId}`);
  await expect(page.getByTestId('portal-event-detail')).toBeVisible({ timeout: EVENT_DETAIL_COLD_LOAD });
  await expect(page.getByTestId('portal-event-detail-checkout')).toBeVisible({ timeout: 20_000 });
}

/**
 * Abre a festa no Portal e espera o GET do checkout responder, para afirmar a
 * ausência do card sem corrida (o card só existe depois da resposta).
 */
export async function openPortalEventAfterCheckout(page: Page, eventId: string): Promise<void> {
  const checkout = page.waitForResponse(
    (r) => r.url().includes(`/api/portal/my-events/${eventId}/checkout`) && r.request().method() === 'GET',
    { timeout: EVENT_DETAIL_COLD_LOAD },
  );
  await page.goto(`/portal/events/${eventId}`);
  await checkout;
  await expect(page.getByTestId('portal-event-detail')).toBeVisible({ timeout: 20_000 });
}

/**
 * Horário da festa de hoje em volta de agora, no fuso do tenant: o "Encerrar
 * festa" do Portal só vale perto do horário previsto (`CollaboratorAssistant.
 * OutsideEventWindow` fora da tolerância), e a suíte roda a qualquer hora.
 */
export function partyHoursAroundNow(): { startTime: string; endTime: string } {
  const [h, m] = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .format(new Date())
    .split(':')
    .map(Number) as [number, number];
  const minutes = h * 60 + m;
  const hhmm = (total: number) =>
    `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  return { startTime: hhmm(Math.max(0, minutes - 60)), endTime: hhmm(Math.min(23 * 60 + 59, minutes + 60)) };
}

// ─────────────────────────── tela ───────────────────────────

/** A aba "Checkout" do detalhe do evento (o `data-testid` do `<mat-tab>` não chega ao DOM). */
export function checkoutTab(page: Page) {
  return page.getByRole('tab', { name: 'Checkout', exact: true });
}

/**
 * Tempo da primeira carga do detalhe do evento num worker: com o `ng serve`
 * recém-compilado ela passou dos 20 s, e a tela abriu logo depois (6.14, 2026-11-28).
 */
const EVENT_DETAIL_COLD_LOAD = 60_000;

/** Abre a festa direto na aba Checkout (`?tab=checkout`) e espera a lista carregar. */
export async function openCheckoutTab(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}?tab=checkout`);
  await expect(page.getByTestId('event-detail-page')).toBeVisible({ timeout: EVENT_DETAIL_COLD_LOAD });
  // A raiz aparece com a barra de carregamento e o conteúdo vem depois: sob a carga
  // do registro inteiro (74 testes) passou dos 20 s (2026-11-29).
  await expect(checkoutTab(page)).toHaveAttribute('aria-selected', 'true', { timeout: EVENT_DETAIL_COLD_LOAD });
  await expect(page.getByTestId('checkout-heading')).toBeVisible({ timeout: 20_000 });
}

/**
 * Abre o detalhe da festa e espera a `availability` responder (decisão 18: é
 * ela que mostra ou esconde a aba), para afirmar a ausência da aba sem corrida.
 */
export async function openEventDetailAfterAvailability(page: Page, eventId: string): Promise<void> {
  const availability = page.waitForResponse(
    (r) => r.url().includes(`/api/events/${eventId}/checkout/availability`),
    { timeout: EVENT_DETAIL_COLD_LOAD },
  );
  await page.goto(`/app/events/${eventId}`);
  await availability;
  await expect(page.getByTestId('event-detail-page')).toBeVisible({ timeout: 20_000 });
}
