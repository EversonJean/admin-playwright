import { APIRequestContext, APIResponse, Page, expect } from '@playwright/test';

import { createApiContext, loginViaApi } from './api-client';
import { apiCreateActivity, apiCreateCollaborator } from './api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator, apiStartEvent } from './api-event-flow';
import { execSql } from './db-helper';
import { type InboxEntry, fakeOpenAi } from './fake-providers';
import { apiSetOpenAirVenue, apiSetShelteredVenue, tenantDayPlus, uniqueSuffix } from './rain-plan';
import { apiErrorCodes, assertOk, readJson } from './response';
import { RoleSession, loginPortalCollaborator, setupAcceptedEvent } from './setup-flows';

/**
 * Pré-condições e leituras dos specs do repertório da festa
 * (`docs/implementar/PLANO-REPERTORIO-DA-FESTA.md`, RP-B e RP-C, Etapas 300 e
 * 301): `tests/6-eventos/6.22`, `6.23` e `tests/13-portal-colaborador/13.11`;
 * e o material com o estoque (RP-D, Etapa 302): `tests/fluxos-completos/39`;
 * e a versão de chuva (RP-E, Etapa 303): `tests/6-eventos/6.24`;
 * e as sugestões pelo banco e pela IA (RP-F, Etapa 304): `tests/6-eventos/6.25`;
 * e o dia da festa e depois (RP-G, Etapa 305): `tests/13-portal-colaborador/13.12`.
 * A forma dos corpos é a dos seeds (`seeds/flows/02-catalog.ts` e
 * `06-events.ts`), que montam a mesma massa para o teste manual.
 */

// ─────────────────────────── contratos (o que o spec lê) ───────────────────────────

export type RepertoireEditMode = 'Open' | 'ManagerBase' | 'Locked';
export type RepertoireStatus = 'Draft' | 'Defined' | 'Approved' | 'ChangesRequested';
export type RepertoireItemRole = 'Main' | 'Reserve' | 'RainSubstitute';
export type RepertoireItemStatus = 'Suggested' | 'Defined' | 'Discarded';
/** O "Local" da brincadeira (`GameIndoorSuitability`). */
export type GameIndoorSuitability = 'Indoor' | 'IndoorAdapted' | 'OutdoorOnly' | 'NotInformed';

export interface RepertoireItem {
  id: string | null;
  /** RP-E (Etapa 303): na substituta de chuva, o `Main` que ela troca. */
  replacesItemId?: string | null;
  templateItemId: string | null;
  gameId: string | null;
  title: string;
  durationMinutes: number;
  slotActivityId: string | null;
  role: RepertoireItemRole;
  indoorSuitability: string;
  status: RepertoireItemStatus;
  isPinned: boolean;
  suggestedByCollaboratorId: string | null;
  source: string;
  sortOrder: number;
  discardReason: string | null;
  changeRequestNote: string | null;
  isFixedForTeam: boolean;
  canModify: boolean;
  voteCount: number;
  votedByMe: boolean;
  canVote: boolean;
  /** RP-D (Etapa 302): o material do item, com o estoque do produto na lista dele. */
  materials?: RepertoireMaterial[];
  /** RP-D: materiais `Partial`/`Missing` do item (o selo do cartão). */
  shortageCount?: number;
  /** RP-G (Etapa 305): `SwappedIn` na reserva que entrou, `NotPlayed` na trocada; `Played`/`NotPlayed` na avaliação. */
  outcome?: RepertoireItemOutcome | null;
  /** RP-G: a nota da avaliação; nula sem nota. */
  rating?: 'Up' | 'Down' | null;
  /** RP-G: só no item `SwappedIn`, a principal que ele substituiu ("Entrou no lugar de …"). */
  swappedForItemId?: string | null;
  /** PLANO-PEDIDOS-DO-CLIENTE §10 (Etapa 539): a brincadeira pedida; no Portal, só com "A equipe vê". */
  requestedByClient?: boolean;
}

export type RepertoireItemOutcome = 'Played' | 'NotPlayed' | 'SwappedIn';

export type RepertoireStockState = 'Covered' | 'CoveredCombined' | 'Partial' | 'Missing' | 'NotTracked';

export interface RepertoireStockSource {
  locationId: string;
  kind: 'Departure' | 'Primary' | 'Collaborator';
  name: string;
  collaboratorFirstName: string | null;
  quantity: number;
}

export interface RepertoireMaterialStock {
  state: RepertoireStockState;
  needed: number | null;
  available: number | null;
  missing: number | null;
  suggestedSource: RepertoireStockSource | null;
  sources: RepertoireStockSource[];
  reservedReason: 'ReservedElsewhere' | 'ReservedThisEvent' | null;
  isInformational: boolean;
  showLinkHint: boolean;
}

export interface RepertoireMaterial {
  id: string | null;
  productId: string | null;
  productName: string | null;
  title: string;
  quantityMode: 'PerChild' | 'Fixed' | 'Reusable';
  quantity: number | null;
  unit: string | null;
  sortOrder: number;
  stock: RepertoireMaterialStock | null;
}

export interface RepertoireAccess {
  myRole: 'Responsible' | 'Contributor' | null;
  canAddDefined: boolean;
  canSuggest: boolean;
  canDecideSuggestions: boolean;
  canDefine: boolean;
  canVote: boolean;
  canMaterialize: boolean;
  canApprove: boolean;
  canRequestChange: boolean;
  readOnlyReason: 'EventLocked' | 'Frozen' | 'ModeLocked' | null;
  /** RP-G (Etapa 305): troca por reserva (festa em andamento e quem pede pode agir). */
  canSwap?: boolean;
  /** RP-G: avaliação (festa encerrada há até 7 dias). */
  canRecordOutcome?: boolean;
  /** RP-G: "Copiar da festa anterior" (série com ocorrência anterior não cancelada). */
  canCopyFromPrevious?: boolean;
}

export interface EventRepertoire {
  eventId: string;
  id: string | null;
  isMaterialized: boolean;
  editMode: RepertoireEditMode;
  acceptsSuggestions: boolean;
  responsibleCollaboratorId: string | null;
  status: RepertoireStatus;
  definedAt: string | null;
  approvedAt: string | null;
  changedAfterApprovalAt: string | null;
  isLocked: boolean;
  canEdit: boolean;
  slots: Array<{
    activityId: string;
    name: string;
    contractedMinutes: number;
    /** Contador da versão principal e o da chuva (RP-E): minutos definidos já com a troca. */
    main?: RepertoireSlotCounter;
    rain?: RepertoireSlotCounter;
  }>;
  items: RepertoireItem[];
  review: {
    defineBy: string;
    isOverdue: boolean;
    freezeEnabled: boolean;
    freezesOn: string | null;
    isFrozen: boolean;
    definedByName: string | null;
    attentionPoints: Array<{ code: string; title?: string | null }>;
  };
  access: RepertoireAccess;
  /** Minutos de troca somados a cada brincadeira do contador. */
  transitionMinutes?: number;
  /** RP-E (Etapa 303, §7 regra 5): `Rain` só com o Plano B `Activated`. */
  activeVersion?: 'Main' | 'Rain';
  rainPlanActivatedAt?: string | null;
  isRainVersionComplete?: boolean;
  rainVersion?: RepertoireRainVersion;
  /** RP-F (Etapa 304, §8): card `ai_repertoire` ligado + `feature_ai`, sem olhar a quota. */
  aiSuggestionsEnabled?: boolean;
  /** RP-G (Etapa 305): `CompletedAt` + 7 dias, só com a festa encerrada. */
  outcomeWindowEndsAt?: string | null;
}

export interface RepertoireSlotCounter {
  definedMinutes: number;
  pendingMinutes: number;
  reserveMinutes: number;
  balanceMinutes: number;
  fill: 'Under' | 'Ok' | 'Over';
}

/** RP-E (§7 regras 1 a 4): a versão de chuva que o GET já devolve composta. */
export interface RepertoireRainVersion {
  availability: 'Open' | 'Collapsed' | 'Absent';
  missingSubstitutes: number;
  slots: Array<{
    activityId: string;
    replacedByRainPlanTitle: string | null;
    itemIds: string[];
    missingSubstituteItemIds: string[];
    missingSubstitutes: number;
  }>;
}

export interface CreatedGame {
  id: string;
  name: string;
  durationMinutes: number;
}

// ─────────────────────────── catálogo ───────────────────────────

/**
 * POST /api/repertoire/games — brincadeira ativa do banco, de local fechado e
 * sem material por padrão (`indoorSuitability` e `materials` trocam). Nome
 * único pelo sufixo.
 */
export async function apiCreateGame(
  api: APIRequestContext,
  input: {
    name?: string;
    durationMinutes?: number;
    minAge?: number;
    maxAge?: number;
    indoorSuitability?: GameIndoorSuitability;
    materials?: MaterialInput[];
  } = {},
): Promise<CreatedGame> {
  const durationMinutes = input.durationMinutes ?? 10;
  const res = await api.post('/api/repertoire/games', {
    data: {
      name: input.name ?? `Brincadeira E2E ${uniqueSuffix()}`,
      rules: 'Regras da brincadeira do teste.',
      minAge: input.minAge ?? 3,
      maxAge: input.maxAge ?? 12,
      minChildren: 2,
      maxChildren: 30,
      durationMinutes,
      indoorSuitability: input.indoorSuitability ?? 'Indoor',
      energy: 'Moderate',
      materials: (input.materials ?? []).map(materialDto),
    },
  });
  await assertOk(res, 'POST /api/repertoire/games');
  const game = await readJson<{ id: string; name: string }>(res);
  return { id: game.id, name: game.name, durationMinutes };
}

/** POST /api/repertoire/games/{id}/deactivate — a brincadeira sai das ativas. */
export async function apiDeactivateGame(api: APIRequestContext, gameId: string): Promise<void> {
  await assertOk(await api.post(`/api/repertoire/games/${gameId}/deactivate`), 'desativar brincadeira');
}

/** Atividade ativa marcada "Preenchida pelo repertório da equipe": o bloco de tempo. */
export function apiCreateRepertoireSlot(
  api: APIRequestContext,
  name = `Brincadeiras dirigidas ${uniqueSuffix()}`,
  durationMinutes = 40,
): Promise<{ id: string; name: string }> {
  return apiCreateActivity(api, { name, durationMinutes, filledByRepertoire: true, status: 'Active' });
}

export interface TemplateItemInput {
  gameId: string;
  slotActivityId: string | null;
  role: 'Main' | 'Reserve';
  isPinned: boolean;
}

/** PUT /api/event-categories/{id}/repertoire-template — estado completo do modelo. */
export function putRepertoireTemplate(
  api: APIRequestContext,
  categoryId: string,
  body: { editMode: RepertoireEditMode; acceptsSuggestions: boolean; items: TemplateItemInput[] },
): Promise<APIResponse> {
  return api.put(`/api/event-categories/${categoryId}/repertoire-template`, { data: body });
}

// ─────────────────────────── festa e equipe ───────────────────────────

/** Festa comercial aceita com os blocos dados (e a categoria, quando há modelo). */
export async function setupRepertoireParty(
  api: APIRequestContext,
  opts: { slotIds: string[]; eventDate?: string; eventCategoryId?: string; childrenCount?: number },
): Promise<string> {
  const { eventId } = await setupAcceptedEvent(api, {
    activityIds: opts.slotIds,
    budget: {
      ...(opts.eventDate ? { eventDate: opts.eventDate } : {}),
      childrenCount: opts.childrenCount ?? 12,
      ...(opts.eventCategoryId ? { eventCategoryId: opts.eventCategoryId } : {}),
    },
  });
  return eventId;
}

/**
 * RP-E (Etapa 303) — festa comercial aceita com os blocos dados, das 14h às 18h
 * (a chuva do fake de clima cai das 12h às 18h de AMANHÃ) e com o local
 * respondido pelo gestor: `OpenAir` (a versão de chuva aberta) ou `Sheltered`
 * (recolhida). A versão de chuva só existe com o Plano B da festa.
 */
export async function setupRainRepertoireParty(
  api: APIRequestContext,
  opts: { slotIds: string[]; eventDate: string; venue: 'OpenAir' | 'Sheltered'; childrenCount?: number },
): Promise<string> {
  const { eventId } = await setupAcceptedEvent(api, {
    activityIds: opts.slotIds,
    budget: {
      eventDate: opts.eventDate,
      startTime: '14:00',
      endTime: '18:00',
      childrenCount: opts.childrenCount ?? 12,
      eventLocation: `Quintal E2E ${uniqueSuffix()}`,
    },
  });
  if (opts.venue === 'OpenAir') {
    await apiSetOpenAirVenue(api, eventId);
  } else {
    await apiSetShelteredVenue(api, eventId);
  }
  return eventId;
}

/** PUT .../repertoire/settings — modo da lista, sugestões e responsável. */
export async function apiPutRepertoireSettings(
  api: APIRequestContext,
  eventId: string,
  body: { editMode: RepertoireEditMode; acceptsSuggestions: boolean; responsibleCollaboratorId: string | null },
): Promise<void> {
  await assertOk(await api.put(`${adminRepertoireUrl(eventId)}/settings`, { data: body }), 'PUT repertoire/settings');
}

/** Colaborador escalado (aguardando confirmação) com usuário `CollaboratorPortal` de verdade. */
export interface TeamMember {
  collaboratorId: string;
  portal: RoleSession;
}

export async function addPortalTeamMember(
  api: APIRequestContext,
  tenantId: string,
  eventId: string,
  opts: { isLeader?: boolean; name?: string } = {},
): Promise<TeamMember> {
  // `name` dá o primeiro nome que a linha de estoque mostra ("Com Ana: 6");
  // sem ele, todos nascem "Recreador …" e o primeiro nome não distingue ninguém.
  const collaborator = await apiCreateCollaborator(api, opts.name ? { name: opts.name } : {});
  await apiAssignCollaborator(api, eventId, collaborator.id, { isLeader: opts.isLeader ?? false });
  const portal = await loginPortalCollaborator(tenantId, collaborator.id);
  return { collaboratorId: collaborator.id, portal };
}

/**
 * Tokens de uma sessão NOVA do mesmo usuário (senha dos usuários semeados por
 * SQL), para abrir a tela de novo: o boot do front gira o refresh token da
 * sessão que abriu, e um segundo contexto com os mesmos tokens cai no login.
 */
export async function freshSessionTokens(email: string): Promise<{ accessToken: string; refreshToken: string }> {
  const anon = await createApiContext();
  try {
    return await loginViaApi(anon, email, 'Dev12345!');
  } finally {
    await anon.dispose();
  }
}

// ─────────────────────────── rotas do repertório ───────────────────────────

/** Base das rotas do gestor. */
export function adminRepertoireUrl(eventId: string): string {
  return `/api/events/${eventId}/repertoire`;
}

/** Base das rotas do Portal. */
export function portalRepertoireUrl(eventId: string): string {
  return `/api/portal/my-events/${eventId}/repertoire`;
}

export async function apiGetRepertoire(api: APIRequestContext, url: string): Promise<EventRepertoire> {
  const res = await api.get(url);
  await assertOk(res, `GET ${url}`);
  return readJson<EventRepertoire>(res);
}

/** Corpo do POST de item (`AddRepertoireItemDto`): do banco, com o resto copiado; ou livre. */
export function addItemBody(input: {
  slotActivityId: string;
  gameId?: string;
  title?: string;
  durationMinutes?: number;
  role?: RepertoireItemRole;
  /** Livre: o local (padrão `Indoor`); do banco, vem da brincadeira. */
  indoorSuitability?: GameIndoorSuitability;
  /** RP-E: só com `role = RainSubstitute`, o `Main` que a substituta troca. */
  replacesItemId?: string;
}): Record<string, unknown> {
  return {
    gameId: input.gameId ?? null,
    title: input.title ?? null,
    notes: null,
    durationMinutes: input.durationMinutes ?? null,
    slotActivityId: input.slotActivityId,
    role: input.role ?? 'Main',
    indoorSuitability: input.indoorSuitability ?? (input.gameId ? null : 'Indoor'),
    materials: input.gameId ? null : [],
    ...(input.replacesItemId ? { replacesItemId: input.replacesItemId } : {}),
  };
}

/** RP-E (§7 regra 2a) — corpo da substituta de chuva de um `Main` (do banco ou livre). */
export function rainSubstituteBody(input: {
  slotActivityId: string;
  replacesItemId: string;
  gameId?: string;
  title?: string;
  durationMinutes?: number;
}): Record<string, unknown> {
  return addItemBody({ ...input, role: 'RainSubstitute' });
}

/** POST de item que deve passar; devolve o repertório e o item novo (pelo título). */
export async function apiAddItem(
  api: APIRequestContext,
  url: string,
  body: Record<string, unknown>,
  title: string,
): Promise<{ repertoire: EventRepertoire; item: RepertoireItem }> {
  const res = await api.post(`${url}/items`, { data: body });
  await assertOk(res, `POST ${url}/items (${title})`);
  const repertoire = await readJson<EventRepertoire>(res);
  return { repertoire, item: itemByTitle(repertoire, title) };
}

/** Corpo do PUT de item (`UpdateRepertoireItemDto`, estado completo) a partir do item lido. */
export function updateItemBody(item: RepertoireItem, changes: Partial<{ durationMinutes: number; title: string }> = {}) {
  return {
    title: changes.title ?? item.title,
    notes: null,
    durationMinutes: changes.durationMinutes ?? item.durationMinutes,
    slotActivityId: item.slotActivityId,
    role: item.role,
    indoorSuitability: item.indoorSuitability,
    materials: [],
  };
}

export function itemByTitle(repertoire: EventRepertoire, title: string): RepertoireItem {
  const item = repertoire.items.find((i) => i.title === title);
  expect(item, `item "${title}" no repertório`).toBeDefined();
  return item!;
}

/** Recusa com o status e o código `Repertoire.*` pedidos. */
export async function expectRefused(res: APIResponse, status: number, code: string, what: string): Promise<void> {
  expect(res.status(), what).toBe(status);
  expect(await apiErrorCodes(res), what).toContain(code);
}

// ─────────────────────────── tela ───────────────────────────

/** A aba "Repertório" do detalhe do evento (o `data-testid` do `<mat-tab>` não chega ao DOM). */
export function repertoireTab(page: Page) {
  return page.getByRole('tab', { name: 'Repertório', exact: true });
}

/** Abre o detalhe da festa direto na aba Repertório (`?tab=repertoire`) e espera ela carregar. */
export async function openRepertoireTab(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}?tab=repertoire`);
  await expect(repertoireTab(page)).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
  await expect(page.getByTestId('repertoire-tab-summary')).toBeVisible({ timeout: 20_000 });
}

/** Abre a página do repertório no Portal e espera ela carregar. */
export async function openPortalRepertoire(page: Page, eventId: string): Promise<void> {
  await page.goto(`/portal/events/${eventId}/repertoire`);
  await expect(page.getByTestId('portal-repertoire-summary')).toBeVisible({ timeout: 20_000 });
}

/** A aba de dentro do quadro (Principal · Reserva · Se chover), pelo começo do rótulo. */
export function boardTab(page: Page, label: 'Principal' | 'Reserva' | 'Se chover') {
  return page.getByTestId('repertoire-board-tabs').getByRole('tab', { name: new RegExp(`^${label}`) });
}

/** A linha de estoque do material `index` do item salvo (admin e Portal: o mesmo quadro). */
export function stockLine(page: Page, itemId: string, index: number) {
  return page.getByTestId(`repertoire-item-material-stock-${itemId}-${index}`);
}

// ─────────────────────────── material (RP-D, Etapa 302) ───────────────────────────

/** Um material do corpo de item (`SaveGameMaterialDto`); sem `productId` é texto livre. */
export interface MaterialInput {
  productId?: string | null;
  title: string;
  quantityMode: 'PerChild' | 'Fixed' | 'Reusable';
  quantity?: number | null;
  unit?: string | null;
}

/** POST de item livre com os materiais dados (o `addItemBody` livre manda lista vazia). */
export function itemWithMaterialsBody(input: {
  slotActivityId: string;
  title: string;
  durationMinutes?: number;
  role?: RepertoireItemRole;
  materials: MaterialInput[];
}): Record<string, unknown> {
  return {
    ...addItemBody({
      slotActivityId: input.slotActivityId,
      title: input.title,
      durationMinutes: input.durationMinutes ?? 10,
      role: input.role,
    }),
    materials: input.materials.map(materialDto),
  };
}

/** PUT de item (estado completo) trocando só a lista de materiais. */
export function updateItemMaterialsBody(item: RepertoireItem, materials: MaterialInput[]) {
  return { ...updateItemBody(item), materials: materials.map(materialDto) };
}

function materialDto(m: MaterialInput) {
  return {
    productId: m.productId ?? null,
    title: m.title,
    quantityMode: m.quantityMode,
    quantity: m.quantity ?? null,
    unit: m.unit ?? 'un',
  };
}

/** O material do item pelo título (o índice dele é o do `data-testid` da linha de estoque). */
export function materialOf(item: RepertoireItem, title: string): { material: RepertoireMaterial; index: number } {
  const materials = item.materials ?? [];
  const index = materials.findIndex((m) => m.title === title);
  expect(index, `material "${title}" no item "${item.title}"`).toBeGreaterThanOrEqual(0);
  return { material: materials[index]!, index };
}

/**
 * Entrada de estoque (compra) do produto. Sem `locationId` cai no Local
 * Principal; com ele, no local dado (a casa de um recreador, por exemplo).
 */
export async function apiStockIn(
  api: APIRequestContext,
  productId: string,
  quantity: number,
  locationId: string | null = null,
): Promise<void> {
  await assertOk(
    await api.post('/api/stock/movements', {
      data: {
        productId,
        type: 'Purchase',
        quantity,
        unitCost: 2,
        supplierName: 'Fornecedor E2E',
        ...(locationId ? { locationId } : {}),
      },
    }),
    'POST /api/stock/movements',
  );
}

/** Local `CollaboratorHome` ativo do colaborador (a casa dele, que o repertório confere). */
export async function apiCreateHomeLocation(
  api: APIRequestContext,
  collaboratorId: string,
  name: string,
): Promise<string> {
  const res = await api.post('/api/stock/locations', {
    data: { name, type: 'CollaboratorHome', collaboratorId, address: null, notes: null },
  });
  await assertOk(res, 'POST /api/stock/locations (casa)');
  return (await readJson<{ id: string }>(res)).id;
}

/** Linha da lista "o que levar" (admin e Portal), com os campos que o repertório mexe. */
export interface RepertoireChecklistItem {
  id: string;
  title: string;
  quantity: number | null;
  productId: string | null;
  source: 'System' | 'Manager' | 'Collaborator' | 'Repertoire';
  scope: 'Main' | 'RainPlan' | 'Reserve';
  status: 'Pending' | 'Checked' | 'Skipped';
  isStale: boolean;
  quantityChangedAt: string | null;
  previousQuantity: number | null;
}

export interface RepertoireChecklist {
  total: number;
  pending: number;
  groups: Array<{ activityId: string; scope: 'Main' | 'RainPlan' | 'Reserve'; items: RepertoireChecklistItem[] }>;
  scopes: Array<{ scope: 'Main' | 'RainPlan' | 'Reserve'; total: number; pending: number }>;
}

export async function apiGetChecklist(api: APIRequestContext, url: string): Promise<RepertoireChecklist> {
  const res = await api.get(url);
  await assertOk(res, `GET ${url}`);
  const dto = await readJson<RepertoireChecklist>(res);
  for (const group of dto.groups) {
    for (const item of group.items) {
      item.quantity = item.quantity === null ? null : Number(item.quantity);
      item.previousQuantity = item.previousQuantity === null ? null : Number(item.previousQuantity);
    }
  }
  return dto;
}

/**
 * Mensagens `RepertoireChangedIntegrationEvent` do Outbox de uma festa, na
 * ordem: o status (`Published` = o handler do Events já rodou, transporte em
 * memória) e o `DefinedItemsChanged` que a escrita gravou. Sem isso o spec não
 * sabe se a lista já foi sincronizada pelo handler ou por outra leitura, nem o
 * que a escrita disse ao roteiro (§6 item 6).
 */
export function repertoireChangedOutboxDirect(
  tenantId: string,
  eventId: string,
): Array<{ status: string; definedItemsChanged: boolean }> {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeEvent = eventId.replace(/'/g, "''").toLowerCase();
  const out = execSql(`
    SELECT "Status" || '|' ||
           CASE WHEN replace(lower("Payload"), ' ', '') LIKE '%"defineditemschanged":true%' THEN 'true' ELSE 'false' END
      FROM "OutboxMessages"
     WHERE "TenantId" = '${safeTenant}'
       AND "MessageType" LIKE '%RepertoireChanged%'
       AND lower("Payload") LIKE '%${safeEvent}%'
     ORDER BY "CreatedAt";`);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, changed] = line.split('|');
      return { status: status!, definedItemsChanged: changed === 'true' };
    });
}

/**
 * Espera a lista "o que levar" chegar ao estado pedido: ela só muda depois que
 * o handler do `RepertoireChangedIntegrationEvent` roda (Outbox). O GET que
 * sincroniza a lista vazia ao mesmo tempo que o handler volta 409
 * `Server.Conflict`, e na espera conta como "ainda não" (o 39 tem a mesma conta).
 */
export async function pollRepertoireChecklist(
  api: APIRequestContext,
  url: string,
  ready: (c: RepertoireChecklist) => boolean,
  what: string,
  timeout = 60_000,
): Promise<RepertoireChecklist> {
  let last: RepertoireChecklist | null = null;
  await expect
    .poll(
      async () => {
        try {
          last = await apiGetChecklist(api, url);
        } catch (err) {
          if (String(err).includes('(409)')) return false;
          throw err;
        }
        return ready(last);
      },
      { message: what, timeout },
    )
    .toBe(true);
  return last!;
}

/** As linhas de uma lista (`scope`) do bloco dado. */
export function checklistLines(
  checklist: RepertoireChecklist,
  slotId: string,
  scope: 'Main' | 'Reserve' | 'RainPlan',
): RepertoireChecklistItem[] {
  return checklist.groups.filter((g) => g.activityId === slotId && g.scope === scope).flatMap((g) => g.items);
}

// ─────────────────────────── sugestões pelo banco e pela IA (RP-F, Etapa 304) ───────────────────────────

/** Card da Central de IA do repertório (nasce desligado). */
export const REPERTOIRE_AI_CARD = 'ai_repertoire';

/** Teto de chamadas à IA por festa (parâmetro do grupo "Repertório da festa", padrão 5). */
export const REPERTOIRE_AI_LIMIT_KEY = 'REPERTOIRE_AI_GENERATIONS_PER_EVENT';

export type GameEnergy = 'Calm' | 'Moderate' | 'Agitated';

/** Uma brincadeira do `RepertoireSuggestionsDto`. */
export interface RepertoireSuggestion {
  gameId: string;
  name: string;
  durationMinutes: number;
  minAge: number;
  maxAge: number;
  indoorSuitability: GameIndoorSuitability;
  energy: GameEnergy;
  fitsRemaining: boolean;
  materialCoverage: RepertoireStockState;
  score: number;
  timesSwappedIn: number;
}

export interface RepertoireSuggestions {
  slotActivityId: string;
  role: RepertoireItemRole;
  remainingMinutes: number;
  suggestions: RepertoireSuggestion[];
  replacesItemId: string | null;
}

export interface RepertoireAiGame {
  gameId: string | null;
  title: string;
  durationMinutes: number;
  notes: string | null;
  slotActivityId: string;
  role: RepertoireItemRole;
  replacesItemId: string | null;
  indoorSuitability: GameIndoorSuitability;
}

export interface RepertoireAiSuggestions {
  mode: 'Games' | 'Materials' | 'RainProof';
  games: RepertoireAiGame[];
  materials: Array<{ itemId: string; title: string; materials: Array<{ title: string; productId: string | null }> }>;
  tips: string[];
  isFallback: boolean;
  warning: string | null;
  bankSuggestions: RepertoireSuggestions | null;
  remainingGenerations: number;
}

/** GET `{base}/suggestions` (admin ou Portal) com a query do bloco e do papel. */
export function getSuggestions(
  api: APIRequestContext,
  base: string,
  query: { slotActivityId?: string; role?: RepertoireItemRole; replacesItemId?: string },
): Promise<APIResponse> {
  const params = new URLSearchParams({ role: query.role ?? 'Main' });
  if (query.slotActivityId) params.set('slotActivityId', query.slotActivityId);
  if (query.replacesItemId) params.set('replacesItemId', query.replacesItemId);
  return api.get(`${base}/suggestions?${params.toString()}`);
}

export async function apiGetSuggestions(
  api: APIRequestContext,
  base: string,
  query: { slotActivityId?: string; role?: RepertoireItemRole; replacesItemId?: string },
): Promise<RepertoireSuggestions> {
  const res = await getSuggestions(api, base, query);
  await assertOk(res, `GET ${base}/suggestions`);
  return readJson<RepertoireSuggestions>(res);
}

/** POST `{base}/suggestions/ai` (admin ou Portal); nada é gravado. */
export function postRepertoireAi(
  api: APIRequestContext,
  base: string,
  body: { mode: 'Games' | 'Materials' | 'RainProof'; slotActivityId?: string | null },
): Promise<APIResponse> {
  return api.post(`${base}/suggestions/ai`, { data: { mode: body.mode, slotActivityId: body.slotActivityId ?? null } });
}

/**
 * Arma a próxima resposta do fake da OpenAI para o prompt do repertório. O
 * `match` é o id do bloco (vai em "# Blocos do repertório" nos três modos), que
 * só a festa do teste tem: o fake é um só para os workers.
 */
export async function scriptRepertoireAi(match: string, payload: unknown): Promise<void> {
  await fakeOpenAi.scriptNext(match, JSON.stringify(payload));
}

/** Requests ao fake da OpenAI desde `since` cujo prompt contém `match`. */
export async function repertoireAiPrompts(match: string, since: string): Promise<InboxEntry[]> {
  return (await fakeOpenAi.inbox({ path: '/chat/completions', since })).filter((e) =>
    JSON.stringify(e.body).includes(match),
  );
}

/** Linhas do `AiUsageLog` da IA do repertório para a festa (o teto conta por elas): o tenant de cada uma. */
export function repertoireAiUsageDirect(eventId: string): string[] {
  const safeEvent = eventId.replace(/'/g, "''");
  const out = execSql(`
    SELECT "TenantId" FROM "AiUsageLogs"
     WHERE "EventId" = '${safeEvent}' AND "Action" = 'SuggestRepertoire'
     ORDER BY "CreatedAt";`);
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** A descrição do primeiro erro do envelope (`errors[0].description`). */
export async function firstErrorDescription(res: APIResponse): Promise<string> {
  const body = (await res.json()) as { errors?: Array<{ description?: string }> };
  return body.errors?.[0]?.description ?? '';
}

// ─────────────────────────── dia da festa e depois (RP-G, Etapa 305) ───────────────────────────

/** Fuso dos tenants de teste (o do signup), em que o back mede a janela de iniciar e encerrar. */
const TENANT_TIME_ZONE = 'America/Sao_Paulo';

/**
 * Horário de hoje que contém o "agora" no fuso do tenant: uma hora antes e uma
 * depois, presas ao dia (molde do `17.12`). Iniciar e encerrar pelo Portal só
 * valem numa janela em torno do horário previsto
 * (`CollaboratorAssistant.OutsideEventWindow`).
 */
export function timesAroundNow(): { startTime: string; endTime: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TENANT_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const minutes =
    Number(parts.find((p) => p.type === 'hour')!.value) * 60 + Number(parts.find((p) => p.type === 'minute')!.value);
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { startTime: hhmm(Math.max(0, minutes - 60)), endTime: hhmm(Math.min(23 * 60 + 59, minutes + 60)) };
}

/**
 * Festa comercial aceita HOJE, no horário em volta de agora, com os blocos
 * dados: a que o líder consegue iniciar e encerrar pelo Portal. O orçamento sai
 * no futuro e a data volta para hoje depois do aceite (`setupAcceptedEvent`).
 * Com `venue`, o local respondido pelo gestor (a versão de chuva).
 */
export async function setupRepertoirePartyToday(
  api: APIRequestContext,
  opts: { slotIds: string[]; venue?: 'OpenAir' | 'Sheltered'; childrenCount?: number },
): Promise<string> {
  const { eventId } = await setupAcceptedEvent(api, {
    activityIds: opts.slotIds,
    budget: {
      eventDate: tenantDayPlus(0),
      ...timesAroundNow(),
      childrenCount: opts.childrenCount ?? 12,
      eventLocation: `Salão E2E ${uniqueSuffix()}`,
    },
  });
  if (opts.venue === 'OpenAir') {
    await apiSetOpenAirVenue(api, eventId);
  } else if (opts.venue === 'Sheltered') {
    await apiSetShelteredVenue(api, eventId);
  }
  return eventId;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Série semanal de duas ocorrências com os blocos (o aceite recorrente cria as
 * duas); devolve a série e os ids na ordem das datas (molde do seed 13.12).
 */
export async function setupRepertoireSeries(
  api: APIRequestContext,
  opts: { slotIds: string[]; anchor: string; childrenCount?: number },
): Promise<{ seriesId: string; previous: string; next: string }> {
  const { eventId } = await setupAcceptedEvent(api, {
    activityIds: opts.slotIds,
    budget: {
      eventDate: opts.anchor,
      childrenCount: opts.childrenCount ?? 12,
      eventLocation: `Salão E2E ${uniqueSuffix()}`,
      recurrence: { daysOfWeek: [DAY_NAMES[new Date(`${opts.anchor}T12:00:00Z`).getUTCDay()]!], occurrenceCount: 2 },
    },
  });
  const anchorRes = await api.get(`/api/events/${eventId}`);
  await assertOk(anchorRes, 'GET da primeira festa da série');
  const { seriesId } = await readJson<{ seriesId: string | null }>(anchorRes);
  expect(seriesId, 'o aceite recorrente criou a série').toBeTruthy();
  const seriesRes = await api.get(`/api/event-series/${seriesId}`);
  await assertOk(seriesRes, 'GET da série');
  const { occurrences } = await readJson<{ occurrences: Array<{ eventId: string; eventDate: string }> }>(seriesRes);
  const ordered = [...occurrences].sort((a, b) => a.eventDate.localeCompare(b.eventDate));
  expect(ordered.length, 'a série tem duas ocorrências').toBeGreaterThanOrEqual(2);
  return { seriesId: seriesId!, previous: ordered[0]!.eventId, next: ordered[1]!.eventId };
}

/** O gestor confirma o líder já escalado e inicia a festa (`Event.Start` pede o líder). */
export async function apiStartWithLeader(api: APIRequestContext, eventId: string, leaderId: string): Promise<void> {
  await apiConfirmCollaborator(api, eventId, leaderId);
  await apiStartEvent(api, eventId);
}

/** POST `/api/portal/my-events/{id}/start|finish` — o líder confirmado inicia ou encerra pelo Portal. */
export async function portalPartyAction(
  portalApi: APIRequestContext,
  eventId: string,
  action: 'start' | 'finish',
): Promise<void> {
  await assertOk(await portalApi.post(`/api/portal/my-events/${eventId}/${action}`), `Portal ${action}`);
}

/** O status da festa (`EventStatus`) pelo painel. */
export async function apiEventStatus(api: APIRequestContext, eventId: string): Promise<string> {
  const res = await api.get(`/api/events/${eventId}`);
  await assertOk(res, `GET /api/events/${eventId}`);
  return (await readJson<{ status: string }>(res)).status;
}

/** POST `{base}/items/{itemId}/swap` (admin ou Portal) — a reserva do bloco entra no lugar da principal. */
export function postSwap(api: APIRequestContext, base: string, itemId: string, reserveItemId: string): Promise<APIResponse> {
  return api.post(`${base}/items/${itemId}/swap`, { data: { reserveItemId } });
}

/** POST `{base}/items/{itemId}/outcome` (admin ou Portal) — "Jogada"/"Não jogada" e a nota. */
export function postOutcome(
  api: APIRequestContext,
  base: string,
  itemId: string,
  body: { outcome: 'Played' | 'NotPlayed' | null; rating: 'Up' | 'Down' | null },
): Promise<APIResponse> {
  return api.post(`${base}/items/${itemId}/outcome`, { data: body });
}

/** POST `{base}/copy-from-previous` (admin ou Portal). */
export function postCopyFromPrevious(api: APIRequestContext, base: string): Promise<APIResponse> {
  return api.post(`${base}/copy-from-previous`);
}

/** O corpo do "Promover ao banco" (`PromoteRepertoireItemDto`): o que o item da festa não tem. */
export function promoteBody(name: string): Record<string, unknown> {
  return { name, rules: 'Regras da brincadeira promovida.', minAge: 4, maxAge: 10, minChildren: null, maxChildren: null, energy: 'Moderate' };
}

/**
 * Recua o `CompletedAt` da festa encerrada (o fim grava a hora de agora): é o
 * relógio da janela de 7 dias da avaliação. `interval` é o literal de um
 * `interval` do Postgres (`8 days`, `6 days 23 hours`).
 */
export function backdateCompletedAtDirect(eventId: string, interval: string): void {
  const safeId = eventId.replace(/'/g, "''");
  const safeInterval = interval.replace(/'/g, "''");
  execSql(`UPDATE "Events" SET "CompletedAt" = "CompletedAt" - interval '${safeInterval}' WHERE "Id" = '${safeId}';`);
}

/** Abre a gaveta "Sugestões" do bloco na aba do quadro que estiver aberta (admin e Portal: o mesmo quadro). */
export async function openSlotSuggestions(
  page: Page,
  slotId: string,
  role: 'main' | 'reserve' = 'main',
): Promise<void> {
  await page.getByTestId(`repertoire-slot-suggestions-${role}-${slotId}`).click();
  await expect(page.getByTestId('repertoire-suggestions-drawer')).toBeVisible();
  await expect(page.getByTestId('repertoire-suggestions-loading')).toHaveCount(0, { timeout: 20_000 });
}
