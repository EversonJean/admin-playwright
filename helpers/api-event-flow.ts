import { APIRequestContext, APIResponse, request as playwrightRequest } from '@playwright/test';
import { CreatedEntity, apiCreateActivity, apiCreateClient } from './api-entities';

/**
 * Primitivas de API para o fluxo de evento (orçamento → aceite → evento →
 * escalação → pagamento → fechamento). Usado pelos specs de
 * `tests/fluxos-completos/`.
 *
 * Convenção: cada função recebe `authApi` (Bearer setado) e devolve o `data`
 * desempacotado da Result envelope. Falhas lançam erro com status + body.
 */

async function expectOk(
  res: { ok: () => boolean; status: () => number; text: () => Promise<string> },
  op: string,
) {
  if (!res.ok()) {
    throw new Error(`${op} falhou (${res.status()}): ${await res.text()}`);
  }
}

function unwrap<T = unknown>(body: { data?: T } | T): T {
  return (body as { data?: T }).data ?? (body as T);
}

// ───────────────────────────── Budget ─────────────────────────────

export interface CreateBudgetInput {
  clientId: string;
  activityIds: string[]; // 1+ atividade(s) cobradas por quantidade
  eventDate?: string; // ISO date (YYYY-MM-DD); default = hoje + 30
  /** Data de término (multi-dia/vira-noite). Omitida = mesmo dia. */
  eventEndDate?: string;
  startTime?: string; // HH:mm
  endTime?: string;
  childrenCount?: number;
  validUntilDate?: string; // default = hoje + 14
  /** Local do evento; default fixo. Distinto por orçamento quando o teste lê a linha da lista. */
  eventLocation?: string;
  /**
   * Orçamento recorrente (Etapa 118): o aceite gera uma ocorrência por data da
   * regra, com a `eventDate` como âncora. `untilDate` XOR `occurrenceCount`.
   * Dias pelo nome do `DayOfWeek` (`'Saturday'`). Omitida = evento único.
   */
  recurrence?: { daysOfWeek: string[]; untilDate?: string; occurrenceCount?: number };
  /** Pacote do orçamento (o evento herda; `{pacote}` do espelho de agenda). Omitido = sem pacote. */
  packageId?: string;
  /**
   * Venda via parceiro (Etapa 184): o `clientId` é o SALÃO (cliente com
   * `isPartner`) e a família vai em `partnerSaleCustomer`. Omitido = venda direta.
   */
  partnerSale?: { endCustomerName?: string; celebrantName?: string; celebrantAge?: number };
  /**
   * Endereço estruturado (`AddressDto`, com `latitude`/`longitude` quando o
   * teste mede deslocamento). Vai para o evento no aceite se o corpo do aceite
   * mandar `address: null` ("manter o do orçamento").
   */
  address?: Record<string, unknown>;
  /** Equipe contratada; vira o `TeamSize` do evento no aceite. Default 2. */
  teamSize?: number;
  /**
   * Categoria do evento (`EventCategory`): escolhe o modelo de contrato default
   * da minuta no aceite e o checklist que o evento herda. Omitida = sem categoria.
   */
  eventCategoryId?: string;
  /**
   * Etapa 247 — modo de cobrança. `Community` = ação comunitária (total zero,
   * valor de referência no subtotal); exige `budgets.community`. Omitido = `Charged`.
   */
  chargeMode?: 'Charged' | 'Community';
  /** Taxa de deslocamento cobrada; default 0. */
  displacementFee?: number;
  /** Preço por colaborador da equipe; default 200. */
  teamPricePerCollaborator?: number;
  /**
   * Linhas de custo adicional do orçamento (`AdditionalCostLineDto`, Etapa 120);
   * o aceite as copia para o evento. `passThroughToClient` = "Repassar ao
   * cliente" (soma no total cobrado). Omitidas = nenhuma linha.
   */
  additionalCostLines?: AdditionalCostLineInput[];
  /**
   * Etapa 325 (CB-A) — equipamentos para locação, por tipo e quantidade (o
   * servidor congela o preço e a caução). Exigem o add-on
   * `feature_equipment_rental` e, para sair de `Draft`, o `address`.
   * Omitidas = nenhuma linha.
   */
  equipmentLines?: Array<{ equipmentTypeId: string; quantity: number }>;
  /**
   * Etapa 307 (CD-B) — ciência dos avisos da data do evento. Default
   * `['FarFromUsual', 'UnusualWeekday']`: o tenant de e2e acumula festas de
   * antecedência curta, o p95 dele fica baixo e uma data de semanas à frente
   * já pediria a confirmação (409 `Budget.EventDateNeedsConfirmation`); e,
   * desde a Etapa 311 (CD-F), um lote de massa com 30 festas ou mais
   * concentradas em poucos dias (a `5.11`) pede a do dia da semana raro. O
   * back grava só a interseção com os avisos que ele mesmo gerou, então a
   * ciência por padrão não polui nada. `null` omite o campo (o teste que quer
   * ver o 409).
   */
  acknowledgedEventDateWarnings?: string[] | null;
}

/** Etapas 307 e 311 — a ciência que o `budgetRequestBody` manda quando o teste não diz outra. */
export const DEFAULT_EVENT_DATE_ACKNOWLEDGEMENT: readonly string[] = ['FarFromUsual', 'UnusualWeekday'];

/** Uma linha de custo adicional do orçamento; `kind` default `Fixed`, `amount` default 0. */
export interface AdditionalCostLineInput {
  name: string;
  kind?: 'Fixed' | 'ByDistance';
  amount?: number;
  passThroughToClient?: boolean;
}

function todayPlus(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Validade padrão: hoje + 14, mas nunca depois da véspera da festa
 * (`Budget.ValidUntilAfterEventDate`: no máximo 1 dia antes). Festa desta
 * semana (escalação da semana) cairia fora com o +14 fixo.
 *
 * Festa de hoje (ou de amanhã, quando a véspera já passou no relógio do back)
 * não tem validade possível: a véspera fica antes de hoje. Quem precisa dela
 * passa pelo `setupAcceptedEvent`, que cria no futuro e move a data depois do
 * aceite (`apiPatchEvent`).
 */
function defaultValidUntil(eventDate: string): string {
  const standard = todayPlus(14);
  const eve = new Date(`${eventDate}T00:00:00Z`);
  eve.setUTCDate(eve.getUTCDate() - 1);
  const dayBefore = eve.toISOString().slice(0, 10);
  const chosen = dayBefore < standard ? dayBefore : standard;
  // O back recusa validade mais de 365 dias antes da festa (`Budget.ValidUntilTooEarly`);
  // a carga de todos os fluxos põe festas além de um ano (um dia livre por festa, `lot.freeDay`).
  const floorDate = new Date(`${eventDate}T00:00:00Z`);
  floorDate.setUTCDate(floorDate.getUTCDate() - 365);
  const floor = floorDate.toISOString().slice(0, 10);
  return chosen < floor ? floor : chosen;
}

/**
 * Corpo do `POST /api/budgets` com os defaults do `apiCreateBudget`. O `PUT
 * /api/budgets/{id}` é estado completo e recebe o mesmo corpo sem o `clientId`
 * (`apiUpdateBudget`).
 */
export function budgetRequestBody(input: CreateBudgetInput): Record<string, unknown> {
  const eventDate = input.eventDate ?? todayPlus(30);
  return {
    clientId: input.clientId,
    eventDate,
    // Omitida no payload = evento de um dia (retrocompat do contrato).
    ...(input.eventEndDate ? { eventEndDate: input.eventEndDate } : {}),
    eventStartTime: input.startTime ?? '14:00',
    eventEndTime: input.endTime ?? '18:00',
    eventLocation: input.eventLocation ?? 'Salão de festas E2E, Curitiba',
    childrenCount: input.childrenCount ?? 15,
    validUntil: input.validUntilDate ?? defaultValidUntil(eventDate),
    ...(input.address ? { address: input.address } : {}),
    teamSize: input.teamSize ?? 2,
    teamPricePerCollaborator: input.teamPricePerCollaborator ?? 200,
    displacementFee: input.displacementFee ?? 0,
    ...(input.chargeMode ? { chargeMode: input.chargeMode } : {}),
    items: input.activityIds.map((id) => ({ activityId: id, quantity: 1 })),
    ...(input.recurrence
      ? {
          recurrence: {
            daysOfWeek: input.recurrence.daysOfWeek,
            untilDate: input.recurrence.untilDate ?? null,
            occurrenceCount: input.recurrence.occurrenceCount ?? null,
          },
        }
      : {}),
    ...(input.equipmentLines ? { equipmentLines: input.equipmentLines } : {}),
    ...(input.packageId ? { packageId: input.packageId } : {}),
    ...(input.eventCategoryId ? { eventCategoryId: input.eventCategoryId } : {}),
    ...(input.additionalCostLines
      ? {
          additionalCostLines: input.additionalCostLines.map((l) => ({
            name: l.name,
            kind: l.kind ?? 'Fixed',
            amount: l.amount ?? 0,
            passThroughToClient: l.passThroughToClient ?? false,
          })),
        }
      : {}),
    ...(input.partnerSale
      ? {
          isPartnerSale: true,
          partnerSaleCustomer: {
            endCustomerName: input.partnerSale.endCustomerName ?? null,
            celebrantName: input.partnerSale.celebrantName ?? null,
            celebrantAge: input.partnerSale.celebrantAge ?? null,
          },
        }
      : {}),
    // Etapa 307 — vai no POST e no PUT (o PUT também recalcula os avisos).
    ...(input.acknowledgedEventDateWarnings === null
      ? {}
      : {
          acknowledgedEventDateWarnings: [
            ...(input.acknowledgedEventDateWarnings ?? DEFAULT_EVENT_DATE_ACKNOWLEDGEMENT),
          ],
        }),
  };
}

export async function apiCreateBudget(
  api: APIRequestContext,
  input: CreateBudgetInput,
): Promise<CreatedEntity> {
  const res = await api.post('/api/budgets', { data: budgetRequestBody(input) });
  await expectOk(res, 'apiCreateBudget');
  return unwrap(await res.json());
}

/**
 * PUT /api/budgets/{id} — estado completo, com os mesmos defaults do
 * `apiCreateBudget` (passe o MESMO `input` da criação mais o que muda).
 */
export async function apiUpdateBudget(
  api: APIRequestContext,
  budgetId: string,
  input: CreateBudgetInput,
): Promise<CreatedEntity> {
  const body = budgetRequestBody(input);
  delete body.clientId;
  const res = await api.put(`/api/budgets/${budgetId}`, { data: body });
  await expectOk(res, 'apiUpdateBudget');
  return unwrap(await res.json());
}

/** Resposta do aceite pelo gestor e da confirmação da ação comunitária (`AcceptBudgetResultDto`). */
export interface AcceptBudgetResult {
  anchorEventId: string;
  seriesId: string | null;
  eventsCreated: number;
}

/**
 * POST /api/budgets/{id}/confirm-community (Etapa 247) — confirma a ação
 * comunitária de `Draft` ou `Sent`, sem envio ao cliente; cria o evento sem
 * parcelas. Exige `budgets.community`.
 */
export async function apiConfirmCommunityBudget(
  api: APIRequestContext,
  budgetId: string,
): Promise<AcceptBudgetResult> {
  const res = await api.post(`/api/budgets/${budgetId}/confirm-community`);
  await expectOk(res, 'apiConfirmCommunityBudget');
  return unwrap(await res.json()) as AcceptBudgetResult;
}

/**
 * Ação comunitária confirmada pelo gestor (o `confirm-community` real, molde do
 * `setupCommunityAction` do `fluxos-completos/11`): orçamento `Community` em
 * rascunho para a escola e confirmação sem envio. O evento nasce sem plano de
 * pagamento. `additionalCostLines` vão no orçamento e o confirm as copia para o
 * evento (marcadas "repassar" ou não; na ação comunitária a marca é ignorada).
 */
export async function setupCommunityEvent(
  api: APIRequestContext,
  input: {
    eventDate: string;
    activityIds?: string[];
    childrenCount?: number;
    additionalCostLines?: AdditionalCostLineInput[];
  },
): Promise<{ eventId: string; budgetId: string; clientId: string }> {
  const suffix = Math.random().toString(36).slice(2, 8);
  const client = await apiCreateClient(api, { name: `Escola E2E ${suffix}` });
  const activityIds = input.activityIds ?? [(await apiCreateActivity(api)).id];
  const budget = await apiCreateBudget(api, {
    clientId: client.id,
    activityIds,
    eventDate: input.eventDate,
    childrenCount: input.childrenCount ?? 10,
    chargeMode: 'Community',
    ...(input.additionalCostLines ? { additionalCostLines: input.additionalCostLines } : {}),
  });
  const confirmed = await apiConfirmCommunityBudget(api, budget.id);
  return { eventId: confirmed.anchorEventId, budgetId: budget.id, clientId: client.id };
}

export interface BudgetSendResult {
  budgetId: string;
  publicUrl: string;
  pdfDownloadUrl: string;
  expiresAt: string;
}

export async function apiSendBudget(
  api: APIRequestContext,
  budgetId: string,
): Promise<BudgetSendResult> {
  const res = await api.post(`/api/budgets/${budgetId}/send`);
  await expectOk(res, 'apiSendBudget');
  return unwrap(await res.json()) as BudgetSendResult;
}

/** Extrai o `token` raw da `PublicUrl` devolvida pelo /send. */
export function extractTokenFromPublicUrl(publicUrl: string): string {
  const marker = '/budgets/';
  const idx = publicUrl.indexOf(marker);
  if (idx < 0) {
    throw new Error(`PublicUrl não contém /budgets/: ${publicUrl}`);
  }
  return publicUrl.substring(idx + marker.length);
}

export async function apiCancelBudget(
  api: APIRequestContext,
  budgetId: string,
): Promise<void> {
  const res = await api.post(`/api/budgets/${budgetId}/cancel`);
  await expectOk(res, 'apiCancelBudget');
}

/** Reabre o orçamento como Draft (versionamento — Etapa 38). */
export async function apiRestartBudgetAsDraft(
  api: APIRequestContext,
  budgetId: string,
): Promise<void> {
  const res = await api.post(`/api/budgets/${budgetId}/restart-as-draft`);
  await expectOk(res, 'apiRestartBudgetAsDraft');
}

export async function apiGetBudget(
  api: APIRequestContext,
  budgetId: string,
): Promise<CreatedEntity> {
  const res = await api.get(`/api/budgets/${budgetId}`);
  await expectOk(res, 'apiGetBudget');
  return unwrap(await res.json());
}

export async function apiListBudgetVersions(
  api: APIRequestContext,
  budgetId: string,
): Promise<CreatedEntity[]> {
  const res = await api.get(`/api/budgets/${budgetId}/versions`);
  await expectOk(res, 'apiListBudgetVersions');
  const data = unwrap<CreatedEntity[] | { items?: CreatedEntity[] }>(await res.json());
  return Array.isArray(data) ? data : data.items ?? [];
}

// ───────────────────────── Public budget (anônimo) ─────────────────────────

/** Cria um APIRequestContext SEM Authorization (simula cliente público). */
export async function createPublicApiContext(): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    baseURL: process.env.BACK_URL ?? 'https://localhost:1501',
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { 'Content-Type': 'application/json' },
  });
}

export async function apiGetPublicBudget(
  publicApi: APIRequestContext,
  token: string,
): Promise<CreatedEntity & { eventId?: string | null; status: string }> {
  const res = await publicApi.get(`/api/public/budgets/${token}`);
  await expectOk(res, 'apiGetPublicBudget');
  return unwrap(await res.json());
}

/**
 * Etapa 188 — o aceite exige corpo: a residência do cliente é obrigatória, e o
 * endereço do evento também quando o ORÇAMENTO não tem um estruturado (que é o
 * caso de todo orçamento criado por `apiCreateBudget`).
 *
 * `data` permite ao teste mandar outro corpo — inclusive um incompleto, para
 * provar a recusa.
 */
export function publicAcceptBody(): Record<string, unknown> {
  return {
    address: {
      zipCode: '80010-000',
      street: 'Rua XV de Novembro',
      number: '1000',
      complement: null,
      neighborhood: 'Centro',
      city: 'Curitiba',
      state: 'PR',
    },
    clientAddress: {
      zipCode: '80000-000',
      street: 'Rua das Flores',
      number: '123',
      complement: null,
      neighborhood: 'Centro',
      city: 'Curitiba',
      state: 'PR',
    },
  };
}

/**
 * Etapa 308 (CD-C) — o aceite de um orçamento `Sent` exige `confirmedEventDate`
 * igual à data do orçamento (ausente: 400 `PublicBudget.EventDateNotConfirmed`;
 * outra: 409 `PublicBudget.EventDateChanged`). O helper lê a data na própria
 * página pública (`GET /api/public/budgets/{token}`), como o passo "Data do
 * evento" do front faz, e a acrescenta ao corpo quando o teste não a mandou.
 * O teste que quer provar a recusa passa `confirmedEventDate` (inclusive
 * `null`) e o helper não troca o que veio.
 */
export async function withConfirmedEventDate(
  publicApi: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if ('confirmedEventDate' in data) return data;
  const budget = (await apiGetPublicBudget(publicApi, token)) as { eventDate?: string | null };
  return { ...data, confirmedEventDate: budget.eventDate ?? null };
}

export async function apiAcceptPublicBudget(
  publicApi: APIRequestContext,
  token: string,
  data: Record<string, unknown> = publicAcceptBody(),
): Promise<CreatedEntity & { eventId: string; status: string }> {
  const body = await withConfirmedEventDate(publicApi, token, data);
  const res = await publicApi.post(`/api/public/budgets/${token}/accept`, { data: body });
  await expectOk(res, 'apiAcceptPublicBudget');
  return unwrap(await res.json()) as CreatedEntity & { eventId: string; status: string };
}

/**
 * Tenta aceitar — não lança em status 4xx; usado em cenários negativos.
 *
 * `data` omitido = corpo VAZIO, que desde a Etapa 188 é recusado com
 * `PublicBudget.ClientAddressRequired` quando o token é válido. Em cenário de
 * token inválido o corpo nem é olhado (404 vem antes).
 */
export async function apiTryAcceptPublicBudget(
  publicApi: APIRequestContext,
  token: string,
  data?: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await publicApi.post(
    `/api/public/budgets/${token}/accept`,
    data === undefined ? {} : { data },
  );
  return { ok: res.ok(), status: res.status(), body: await res.json().catch(() => null) };
}

// ───────────────────────────── Event ─────────────────────────────

/**
 * POST /api/events/public — evento aberto ao público (Etapa 150). Exige o
 * entitlement `feature_ticketing` no tenant (`enableFeatureFlagDirect`).
 * Nasce `Scheduled` e usa a máquina de estados completa (Start -> Complete).
 */
export async function apiCreatePublicEvent(
  api: APIRequestContext,
  input: { title?: string; eventDate?: string; startTime?: string; endTime?: string } = {},
): Promise<CreatedEntity & { kind: string; status: string }> {
  const res = await api.post('/api/events/public', {
    data: {
      title: input.title ?? `Evento público E2E ${Date.now()}`,
      eventDate: input.eventDate ?? todayPlus(7),
      startTime: input.startTime ?? '10:00',
      endTime: input.endTime ?? '16:00',
      location: 'Praça E2E, Curitiba',
    },
  });
  await expectOk(res, 'apiCreatePublicEvent');
  return unwrap(await res.json());
}

// ───────────────────────────── Ingressos (evento público) ─────────────────────────────

/** POST /api/events/{id}/ticketing/types — lote ativo, sem teto. */
export async function apiCreateTicketType(
  api: APIRequestContext,
  eventId: string,
  input: { name?: string; price?: number } = {},
): Promise<CreatedEntity & { name: string; price: number }> {
  const res = await api.post(`/api/events/${eventId}/ticketing/types`, {
    data: { name: input.name ?? `Pulseira E2E ${Date.now()}`, price: input.price ?? 30 },
  });
  await expectOk(res, 'apiCreateTicketType');
  return unwrap(await res.json());
}

/**
 * POST /api/events/{id}/ticketing/link — o link de venda do evento. Devolve a
 * URL e o token do link (o trecho depois de `/tickets/`).
 */
export async function apiCreateTicketSaleLink(
  api: APIRequestContext,
  eventId: string,
): Promise<{ url: string; token: string }> {
  const res = await api.post(`/api/events/${eventId}/ticketing/link`);
  await expectOk(res, 'apiCreateTicketSaleLink');
  const link = unwrap<{ url: string }>(await res.json());
  const marker = '/tickets/';
  const idx = link.url.indexOf(marker);
  if (idx < 0) throw new Error(`URL do link de venda sem /tickets/: ${link.url}`);
  return { url: link.url, token: link.url.substring(idx + marker.length).split(/[?#]/)[0]! };
}

/** O pedido como a página pública o vê (`PublicOrderStatusDto`). */
export interface PublicTicketOrder {
  shortCode: string;
  status: string;
  /** Token CRU da página do pedido; só na resposta da criação (Etapa 233). */
  statusToken: string | null;
  tickets: Array<{ shortCode: string; qrToken: string; childName: string | null }>;
}

/**
 * POST /api/public/tickets/{token}/orders — compra anônima pelo link. Default
 * "pagar na entrada", que não exige chave Pix.
 */
export async function apiCreatePublicTicketOrder(
  publicApi: APIRequestContext,
  saleToken: string,
  typeId: string,
  input: { intent?: 'PixNow' | 'PayOnArrival'; responsibleName?: string; quantity?: number } = {},
): Promise<PublicTicketOrder> {
  const res = await publicApi.post(`/api/public/tickets/${saleToken}/orders`, {
    data: {
      buyer: {
        responsibleName: input.responsibleName ?? `Comprador E2E ${Date.now()}`,
        childrenNames: ['Criança E2E'],
        primaryPhone: '41999990000',
        marketingConsent: false,
      },
      lines: [{ ticketTypeId: typeId, quantity: input.quantity ?? 1 }],
      intent: input.intent ?? 'PayOnArrival',
      idempotencyKey: `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    },
  });
  await expectOk(res, 'apiCreatePublicTicketOrder');
  return unwrap(await res.json()) as PublicTicketOrder;
}

/**
 * POST /api/events/{id}/ticketing/retroactive com uma linha "ficou fiado"
 * (`paidOnTheSpot: false`): o pedido nasce pendente, na fila de cobrança, e
 * não expira sozinho. É a venda fiada do caderno de contingência do PDV.
 */
export async function apiRegisterDeferredTicketSale(
  api: APIRequestContext,
  eventId: string,
  typeId: string,
  responsibleName: string,
): Promise<void> {
  const res = await api.post(`/api/events/${eventId}/ticketing/retroactive`, {
    data: {
      entries: [
        {
          buyer: {
            responsibleName,
            childrenNames: ['Criança E2E'],
            primaryPhone: '41999990000',
            marketingConsent: false,
          },
          lines: [{ ticketTypeId: typeId, quantity: 1 }],
          paidOnTheSpot: false,
          paymentMethod: null,
        },
      ],
    },
  });
  await expectOk(res, 'apiRegisterDeferredTicketSale');
  const result = unwrap<{ created: number; failures: unknown[] }>(await res.json());
  if (result.created !== 1) {
    throw new Error(`apiRegisterDeferredTicketSale: ${JSON.stringify(result)}`);
  }
}

export interface TicketParticipant {
  orderId: string;
  shortCode: string;
  responsibleName: string;
  status: string;
  isDeferredPayment: boolean;
}

/** GET /api/events/{id}/ticketing/participants — os pedidos do evento, para o gestor. */
export async function apiListTicketParticipants(
  api: APIRequestContext,
  eventId: string,
): Promise<TicketParticipant[]> {
  const res = await api.get(`/api/events/${eventId}/ticketing/participants`);
  await expectOk(res, 'apiListTicketParticipants');
  const data = unwrap<TicketParticipant[] | { items?: TicketParticipant[] }>(await res.json());
  return Array.isArray(data) ? data : (data.items ?? []);
}

/**
 * POST /api/events/{id}/ticketing/orders/{orderId}/status-link — o link da
 * página de um pedido para o gestor enviar (cobrança do fiado, recibo). A URL
 * leva o token de status em `?order=` (Etapa 233).
 */
export async function apiCreateTicketOrderStatusLink(
  api: APIRequestContext,
  eventId: string,
  orderId: string,
): Promise<{ url: string; statusToken: string }> {
  const res = await api.post(`/api/events/${eventId}/ticketing/orders/${orderId}/status-link`);
  await expectOk(res, 'apiCreateTicketOrderStatusLink');
  const { url } = unwrap<{ url: string }>(await res.json());
  const statusToken = new URL(url).searchParams.get('order');
  if (!statusToken) throw new Error(`status-link sem ?order=: ${url}`);
  return { url, statusToken };
}

export async function apiGetEvent(
  api: APIRequestContext,
  eventId: string,
): Promise<CreatedEntity & { collaborators?: Array<{ collaboratorId: string }> }> {
  const res = await api.get(`/api/events/${eventId}`);
  await expectOk(res, 'apiGetEvent');
  return unwrap(await res.json());
}

/**
 * Corpo do `PATCH /api/events/{id}` (`PatchEventDto`): só o que vier preenchido
 * é aplicado. Mudando só `eventDate`, o domínio desloca o `endDate` mantendo a
 * diferença de dias.
 */
export interface PatchEventInput {
  eventDate?: string; // YYYY-MM-DD
  startTime?: string; // HH:mm
  endTime?: string; // HH:mm
  location?: string;
  childrenCount?: number;
  endDate?: string; // YYYY-MM-DD
}

/**
 * PATCH /api/events/{id} — o mesmo do arrastar no calendário. É o caminho para
 * uma festa de hoje: o orçamento não aceita data cuja véspera já passou, então
 * a festa nasce no futuro e a data se move depois do aceite.
 */
export async function apiPatchEvent(
  api: APIRequestContext,
  eventId: string,
  input: PatchEventInput,
): Promise<void> {
  const res = await api.patch(`/api/events/${eventId}`, { data: input });
  await expectOk(res, 'apiPatchEvent');
}

/**
 * POST /api/events/{id}/form-link — emite (ou devolve o vigente) o link do
 * formulário pós-aceite. Desde a Etapa 233 o banco guarda só o hash do token
 * (a coluna `FormPublicToken` saiu): o token cru existe apenas na URL que este
 * endpoint devolve, o trecho depois de `/event-form/`.
 */
export async function apiIssueEventFormLink(
  api: APIRequestContext,
  eventId: string,
): Promise<{ url: string; token: string }> {
  const res = await api.post(`/api/events/${eventId}/form-link`);
  await expectOk(res, 'apiIssueEventFormLink');
  const { url } = unwrap<{ url: string | null }>(await res.json());
  const marker = '/event-form/';
  if (!url || !url.includes(marker)) throw new Error(`form-link sem ${marker}: ${url}`);
  return { url, token: url.substring(url.indexOf(marker) + marker.length).split(/[?#]/)[0]! };
}

export async function apiAssignCollaborator(
  api: APIRequestContext,
  eventId: string,
  collaboratorId: string,
  opts: { isLeader?: boolean; overrideReason?: string } = {},
): Promise<CreatedEntity> {
  const res = await api.post(`/api/events/${eventId}/collaborators`, {
    data: {
      collaboratorId,
      isLeader: opts.isLeader ?? false,
      overrideReason: opts.overrideReason,
    },
  });
  await expectOk(res, 'apiAssignCollaborator');
  return unwrap(await res.json());
}

export async function apiConfirmCollaborator(
  api: APIRequestContext,
  eventId: string,
  collaboratorId: string,
): Promise<void> {
  const res = await api.post(
    `/api/events/${eventId}/collaborators/${collaboratorId}/confirm`,
  );
  await expectOk(res, 'apiConfirmCollaborator');
}

export async function apiStartEvent(api: APIRequestContext, eventId: string): Promise<void> {
  const res = await api.post(`/api/events/${eventId}/start`);
  await expectOk(res, 'apiStartEvent');
}

export async function apiCompleteEvent(
  api: APIRequestContext,
  eventId: string,
): Promise<void> {
  const res = await api.post(`/api/events/${eventId}/complete`);
  await expectOk(res, 'apiCompleteEvent');
}

// ───────────────────────────── Payment ─────────────────────────────

/** Etapa 160 — natureza do lançamento. */
export type PaymentEntryKind = 'Regular' | 'Tip' | 'EquipmentReplacement';

export interface PaymentSummary {
  eventId: string;
  eventTotal: number;
  totalPaid: number;
  balance: number;
  financialStatus: string;
  entries: Array<{
    id: string;
    amount: number;
    method: string;
    paidAt: string;
    kind: PaymentEntryKind;
  }>;
  /** Σ gorjetas + reposições, líquido de estorno (Etapa 160). */
  totalExtras: number;
}

export async function apiGetPaymentSummary(
  api: APIRequestContext,
  eventId: string,
): Promise<PaymentSummary> {
  const res = await api.get(`/api/events/${eventId}/payments`);
  await expectOk(res, 'apiGetPaymentSummary');
  return unwrap(await res.json()) as PaymentSummary;
}

/** Etapa 198 — `Credit` paga com o saldo de um crédito do cliente (`creditBalanceId`). */
export type PaymentMethod = 'Pix' | 'Cash' | 'Transfer' | 'Card' | 'Other' | 'Credit';

/**
 * Etapa 160 — o POST devolve a LISTA de lançamentos criados: um valor acima do
 * saldo, com `extraKind`, gera regular + extra no mesmo commit.
 */
export interface RegisterPaymentResult {
  entries: Array<{ id: string; amount: number; kind: PaymentEntryKind }>;
  regularAmount: number;
  extraAmount: number;
}

export async function apiRegisterPayment(
  api: APIRequestContext,
  eventId: string,
  payload: {
    amount: number;
    method: PaymentMethod;
    paidAt?: string;
    note?: string;
    installmentId?: string;
    /** Natureza do dinheiro que NÃO abate a dívida (Etapa 160/163). */
    extraKind?: Exclude<PaymentEntryKind, 'Regular'>;
    /**
     * Etapa 163 — `false` (default) classifica só o EXCEDENTE; `true` marca o
     * valor INTEIRO como extra, deixando a dívida intocada.
     */
    entireAmountIsExtra?: boolean;
    /** Etapa 198 — obrigatório com `method: 'Credit'`, proibido nas outras formas. */
    creditBalanceId?: string;
  },
): Promise<RegisterPaymentResult> {
  const res = await api.post(`/api/events/${eventId}/payments`, {
    data: registerPaymentBody(payload),
  });
  await expectOk(res, 'apiRegisterPayment');
  return unwrap(await res.json()) as RegisterPaymentResult;
}

/**
 * Corpo do `POST /api/events/{id}/payments` com os defaults do
 * `apiRegisterPayment` — para o cenário negativo mandar o mesmo corpo por
 * outro contexto (portal, outro tenant) e ler o status sem lançar.
 */
export function registerPaymentBody(payload: {
  amount: number;
  method: PaymentMethod;
  paidAt?: string;
  note?: string;
  installmentId?: string;
  extraKind?: Exclude<PaymentEntryKind, 'Regular'>;
  entireAmountIsExtra?: boolean;
  creditBalanceId?: string;
}): Record<string, unknown> {
  return {
    paidAt: payload.paidAt ?? todayPlus(0),
    amount: payload.amount,
    method: payload.method,
    note: payload.note ?? null,
    installmentId: payload.installmentId ?? null,
    extraKind: payload.extraKind ?? null,
    entireAmountIsExtra: payload.entireAmountIsExtra ?? false,
    creditBalanceId: payload.creditBalanceId ?? null,
  };
}

// ──────────────────────── Devoluções (FinancialAdjustments) ────────────────────────

/** POST .../financial-adjustments/reversal — anula um lançamento inteiro. */
export async function apiReversePaymentEntry(
  api: APIRequestContext,
  eventId: string,
  paymentEntryId: string,
  reason = 'Estorno E2E',
): Promise<void> {
  const res = await api.post(`/api/events/${eventId}/financial-adjustments/reversal`, {
    data: { paymentEntryId, reason, notes: null },
  });
  await expectOk(res, 'apiReversePaymentEntry');
}

/** POST .../financial-adjustments/refund — devolução (parcial ou total) sobre uma parcela. */
export async function apiRefundInstallment(
  api: APIRequestContext,
  eventId: string,
  installmentId: string,
  amount: number,
  reason = 'Reembolso E2E',
): Promise<void> {
  const res = await api.post(`/api/events/${eventId}/financial-adjustments/refund`, {
    data: { installmentId, amount, reason, notes: null },
  });
  await expectOk(res, 'apiRefundInstallment');
}

// ──────────────────────── Crédito do cliente (Etapa 198) ────────────────────────

/** Espelha `CreditBalanceDto` do back. `expiresAt` é `yyyy-MM-dd` ou null (sem validade). */
export interface CreditBalanceItem {
  id: string;
  clientId: string;
  originEventId: string;
  originAdjustmentId: string;
  originalAmount: number;
  usedAmount: number;
  balance: number;
  status: string;
  expiresAt: string | null;
}

/**
 * POST .../financial-adjustments/credit — devolve ao cliente, como crédito, um
 * valor já pago na parcela. Sem `expiresAt`, a validade sai do parâmetro
 * `CREDIT_DEFAULT_DUE_DAYS` do tenant. Devolve a resposta crua: o teto
 * (`CreditBalance.MaxBalanceExceeded`) é cenário de teste, não de setup.
 */
export async function apiTryIssueCredit(
  api: APIRequestContext,
  eventId: string,
  input: { installmentId: string; amount: number; expiresAt?: string; reason?: string },
): Promise<APIResponse> {
  return api.post(`/api/events/${eventId}/financial-adjustments/credit`, {
    data: {
      installmentId: input.installmentId,
      amount: input.amount,
      reason: input.reason ?? 'Crédito E2E',
      notes: null,
      expiresAt: input.expiresAt ?? null,
    },
  });
}

/** Igual ao `apiTryIssueCredit`, mas lança se o back recusar. */
export async function apiIssueCredit(
  api: APIRequestContext,
  eventId: string,
  input: { installmentId: string; amount: number; expiresAt?: string; reason?: string },
): Promise<CreatedEntity> {
  const res = await apiTryIssueCredit(api, eventId, input);
  await expectOk(res, 'apiIssueCredit');
  return unwrap(await res.json());
}

/** GET /api/clients/{clientId}/credit-balances — `usableOnly` é a lista da forma "Crédito". */
export async function apiListClientCredits(
  api: APIRequestContext,
  clientId: string,
  usableOnly = false,
): Promise<CreditBalanceItem[]> {
  const res = await api.get(
    `/api/clients/${clientId}/credit-balances${usableOnly ? '?usableOnly=true' : ''}`,
  );
  await expectOk(res, 'apiListClientCredits');
  const data = unwrap<CreditBalanceItem[] | { items?: CreditBalanceItem[] }>(await res.json());
  return Array.isArray(data) ? data : data.items ?? [];
}

// ──────────────────────── Payment plan (parcelas) ────────────────────────

export interface EventInstallment {
  id: string;
  order: number;
  label: string;
  expectedAmount: number;
  paidAmount: number;
  balance: number;
  dueDate: string;
  status: string;
}

export interface EventPaymentPlan {
  id: string;
  eventId: string;
  installments: EventInstallment[];
}

export async function apiCreatePaymentPlan(
  api: APIRequestContext,
  eventId: string,
  installments: Array<{
    order: number;
    label: string;
    expectedAmount: number;
    dueDate: string;
  }>,
): Promise<EventPaymentPlan> {
  const res = await api.post(`/api/events/${eventId}/payment-plan`, {
    data: { templateId: null, installments },
  });
  await expectOk(res, 'apiCreatePaymentPlan');
  return unwrap(await res.json()) as EventPaymentPlan;
}

export async function apiGetPaymentPlan(
  api: APIRequestContext,
  eventId: string,
): Promise<EventPaymentPlan | null> {
  const res = await api.get(`/api/events/${eventId}/payment-plan`);
  if (res.status() === 404) {
    return null;
  }
  await expectOk(res, 'apiGetPaymentPlan');
  return unwrap(await res.json()) as EventPaymentPlan;
}

export async function apiRecomputePaymentPlan(
  api: APIRequestContext,
  eventId: string,
): Promise<void> {
  const res = await api.post(`/api/events/${eventId}/payment-plan/recompute`);
  await expectOk(res, 'apiRecomputePaymentPlan');
}

/**
 * Lista de pendências. Back devolve `{ items: PagedList, totalPendingBalance }`
 * onde `PagedList` é `{ items: T[], total, page, pageSize }`. Helper retorna
 * só a página corrente já desempacotada pra uso direto.
 *
 * `clientId` usa o filtro da própria tela: enquanto a SEG-G item 0
 * (PLANO-SEGURANCA) não sai, a lista traz eventos de todos os tenants do banco
 * E2E, e o evento do teste não cabe na primeira página.
 */
export async function apiListPendingPayments(
  api: APIRequestContext,
  filter: { clientId?: string } = {},
): Promise<{ items: Array<{ eventId: string; balance: number }>; totalPendingBalance: number }> {
  const query = filter.clientId ? `?clientId=${encodeURIComponent(filter.clientId)}` : '';
  const res = await api.get(`/api/events/pending-payments${query}`);
  await expectOk(res, 'apiListPendingPayments');
  const body = unwrap<{
    items: { items: Array<{ eventId: string; balance: number }> };
    totalPendingBalance: number;
  }>(await res.json());
  return {
    items: body.items?.items ?? [],
    totalPendingBalance: body.totalPendingBalance ?? 0,
  };
}
