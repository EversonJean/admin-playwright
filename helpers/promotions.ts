import { randomUUID } from 'node:crypto';
import { APIRequestContext, APIResponse, Browser, expect, Locator, Page, request } from '@playwright/test';
import { apiCreateActivity, apiCreateClient, CreatedEntity } from './api-entities';
import {
  apiAcceptPublicBudget,
  apiCreatePaymentPlan,
  apiRegisterPayment,
  apiSendBudget,
  CreateBudgetInput,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from './api-event-flow';
import { pngBytes } from './binary-files';
import { apiCreatePricedBudget, apiCreateTeamLevels } from './budget-pricing';
import { execSql } from './db-helper';
import { tenantDayPlus } from './rain-plan';
import { postMultipart } from './rental-preparation';
import { assertOk, readJson, unwrapList } from './response';
import { setupAcceptedEvent } from './setup-flows';
import { uniqueMobilePhone } from './test-data';

/**
 * Promoções, cupons e resgates (PLANO-PROMOCOES-E-INCENTIVOS, fluxos 18.x): criar
 * a promoção, emitir e envelhecer cupom, aplicar no orçamento, e os gestos das
 * telas. A massa `seeds/flows/18-promotions.ts` usa as mesmas chamadas.
 */

// ───────────────────────── API: promoção ─────────────────────────

export type PromotionKind =
  | 'Advertised'
  | 'Manual'
  | 'Rebooking'
  | 'EventDateRule'
  | 'EarlyBooking'
  | 'SocialPost'
  | 'PostEventReturn'
  | 'Referral'
  | 'PaymentCondition'
  | 'JointParty';

/** O `SavePromotionDto`, com os defaults do `apiCreatePromotion` no que for omitido. */
export interface PromotionInput {
  name: string;
  publicTitle: string;
  kind: PromotionKind;
  /** Omitido: cupom para a próxima festa. */
  delivery?: 'NextBooking' | 'OpenInstallment';
  benefit: Record<string, unknown>;
  rule?: Record<string, unknown>;
  restrictions?: Record<string, unknown>;
  /** Omitido: um uso por cliente. */
  maxPerClient?: number;
  maxPerEventDate?: number;
  validFrom: string;
  validUntil: string | null;
  slotsTotal: number | null;
  showRemainingSlots?: boolean;
  /** O modelo de WhatsApp de cada mensagem (18.7). */
  messageTemplates?: Array<{ purpose: string; templateId: string }>;
}

/** Dias da regra "terça a quinta" (`EventDateRule` e `restrictions.daysOfWeek`). */
export const TUESDAY_TO_THURSDAY = ['Tuesday', 'Wednesday', 'Thursday'];

/** Promoção de anúncio de R$ 100,00, válida a partir de hoje, sem fim e sem limite de vagas; `overrides` troca o que o teste prova. */
export function promotionInput(overrides: Partial<PromotionInput> = {}): PromotionInput {
  return {
    name: 'Anúncio',
    publicTitle: 'R$ 100 na sua festa',
    kind: 'Advertised',
    benefit: { type: 'FixedAmount', amount: 100 },
    validFrom: tenantDayPlus(0),
    validUntil: null,
    slotsTotal: null,
    ...overrides,
  };
}

/** "Postou, ganhou" de R$ 100,00 em cupom, com 30 dias para enviar o post. Vale desde 60 dias atrás: a festa já aconteceu. */
export function socialPostInput(overrides: Partial<PromotionInput> = {}): PromotionInput {
  return promotionInput({
    name: 'Poste e ganhe cupom',
    publicTitle: 'Poste a sua festa e ganhe',
    kind: 'SocialPost',
    rule: {
      requiredHandle: 'suaempresa',
      requiredHashtag: 'festafeliz',
      acceptStory: true,
      acceptFeed: true,
      submissionWindowDays: 30,
    },
    validFrom: tenantDayPlus(-60),
    ...overrides,
  });
}

/** `POST /api/promotions`, com a resposta crua (para a recusa). */
export function postPromotion(api: APIRequestContext, input: PromotionInput): Promise<APIResponse> {
  const { delivery, rule, restrictions, maxPerClient, maxPerEventDate, showRemainingSlots, ...fields } = input;
  return api.post('/api/promotions', {
    data: {
      ...fields,
      delivery: delivery ?? 'NextBooking',
      rule: rule ?? {},
      restrictions: { audience: 'Anyone', ...restrictions },
      couponValidityDays: 365,
      maxPerClient: maxPerClient ?? 1,
      maxPerEventDate: maxPerEventDate ?? null,
      showRemainingSlots: showRemainingSlots ?? false,
      termsComplement: null,
    },
  });
}

/** `POST /api/promotions` e, com `activate` (o padrão), `POST /{id}/activate`; devolve o id. */
export async function apiCreatePromotion(
  api: APIRequestContext,
  input: PromotionInput,
  options: { activate?: boolean } = {},
): Promise<string> {
  const created = await postPromotion(api, input);
  await assertOk(created, `criar a promoção "${input.name}"`);
  const { id } = await readJson<{ id: string }>(created);
  if (options.activate ?? true) {
    await assertOk(await api.post(`/api/promotions/${id}/activate`), `ativar a promoção "${input.name}"`);
  }
  return id;
}

/** As vagas ocupadas da promoção (reservadas e confirmadas). */
export async function apiPromotionSlotsUsed(api: APIRequestContext, promotionId: string): Promise<number> {
  const res = await api.get(`/api/promotions/${promotionId}`);
  await assertOk(res, 'GET /api/promotions/{id}');
  return (await readJson<{ slotsUsed: number }>(res)).slotsUsed;
}

// ───────────────────────── API: cupom ─────────────────────────

/** O que os specs leem do `CouponDto`. */
export interface IssuedCoupon {
  id: string;
  code: string;
  status: 'Active' | 'Paused' | 'Exhausted' | 'Expired' | 'Canceled';
  expiresOn: string;
  informedExpiresOn: string | null;
  usesCount: number;
  isReserved: boolean;
  /** O pedido de orçamento da empresa com `?cupom=`; vazio sem endereço próprio. */
  link: string;
}

/** `POST /api/promotions/{id}/coupons/public` (`{ code, ... }`) ou `/personal` (`{ clientId, expiresOn? }`). */
export async function apiIssueCoupon(
  api: APIRequestContext,
  promotionId: string,
  scope: 'public' | 'personal',
  data: Record<string, unknown>,
): Promise<IssuedCoupon> {
  const issued = await api.post(`/api/promotions/${promotionId}/coupons/${scope}`, { data });
  await assertOk(issued, 'emitir o cupom');
  return readJson<IssuedCoupon>(issued);
}

/** `GET /api/coupons` com os filtros dados. */
export async function apiListCoupons(api: APIRequestContext, query: Record<string, string>): Promise<IssuedCoupon[]> {
  const res = await api.get(`/api/coupons?${new URLSearchParams({ pageSize: '100', ...query }).toString()}`);
  await assertOk(res, 'GET /api/coupons');
  return (await readJson<{ items: IssuedCoupon[] }>(res)).items;
}

/** O cupom de hoje, pelo código. */
export async function apiGetCoupon(api: APIRequestContext, code: string): Promise<IssuedCoupon> {
  const found = (await apiListCoupons(api, { q: code })).find((coupon) => coupon.code === code);
  if (!found) throw new Error(`cupom ${code} não está na lista`);
  return found;
}

/** Lote de códigos de uso único (`POST /coupons/batch`); devolve o id do lote e os cupons dele. */
export async function apiIssueCouponBatch(
  api: APIRequestContext,
  promotionId: string,
  quantity: number,
): Promise<{ batchId: string; coupons: IssuedCoupon[] }> {
  const res = await api.post(`/api/promotions/${promotionId}/coupons/batch`, {
    data: { quantity, channel: 'Panfleto', expiresOn: null },
  });
  await assertOk(res, 'gerar o lote de cupons');
  const { id } = await readJson<{ id: string }>(res);
  return { batchId: id, coupons: await apiListCoupons(api, { promotionId, scope: 'SingleUse' }) };
}

/** Registra que o cliente foi avisado pessoalmente, com a validade de agora. */
export async function apiInformCoupon(api: APIRequestContext, coupon: Pick<IssuedCoupon, 'id' | 'code'>): Promise<void> {
  const notice = await api.post(`/api/coupons/${coupon.id}/notices`, {
    data: { channel: 'InPerson', kind: 'Delivery', messageText: `Seu cupom é o ${coupon.code}.` },
  });
  await assertOk(notice, 'registrar o informe do cupom');
}

/** A API só emite para o futuro: o cupom vencido e o emitido há dias têm as datas movidas no banco. */
export function ageCouponDirect(couponId: string, issuedDaysAgo: number, expiredOn?: string): void {
  execSql(
    `UPDATE "Coupons" SET "IssuedAt" = now() - interval '${issuedDaysAgo} days' WHERE "Id" = '${couponId}';` +
      (expiredOn
        ? `UPDATE "Coupons" SET "ExpiresOn" = '${expiredOn}', "InformedExpiresOn" = '${expiredOn}' WHERE "Id" = '${couponId}';` +
          `UPDATE "CouponNotices" SET "InformedExpiresOn" = '${expiredOn}' WHERE "CouponId" = '${couponId}';`
        : ''),
  );
}

/** Um uso do cupom (`GET /api/coupons/{id}/redemptions`). */
export interface CouponRedemption {
  budgetId: string;
  status: 'Reserved' | 'Confirmed' | 'Released';
  releaseReason: string | null;
  discountAmount: number;
}

export async function apiCouponRedemptions(api: APIRequestContext, couponId: string): Promise<CouponRedemption[]> {
  const res = await api.get(`/api/coupons/${couponId}/redemptions`);
  await assertOk(res, 'GET /api/coupons/{id}/redemptions');
  return readJson<CouponRedemption[]>(res);
}

// ───────────────────────── API: orçamento ─────────────────────────

/** Atividade de R$ 50,00 por criança e equipe de R$ 250,00: com o `apiCreatePricedBudget` (20 crianças), o orçamento é de R$ 1.000,00. */
export async function setupPromotionCatalog(api: APIRequestContext): Promise<{ activityId: string; activityName: string }> {
  await apiCreateTeamLevels(api);
  const activityName = `Oficina ${Date.now().toString(36)}`;
  return { activityId: (await apiCreateActivity(api, { name: activityName, price: 50 })).id, activityName };
}

/**
 * Cliente com celular só dele. O limite por cliente da promoção conta a pessoa pelo
 * telefone, e o `apiCreateClient` dá o mesmo número a todos: dois clientes dele são
 * a mesma pessoa, e o segundo ouve "Este cupom já foi usado.".
 */
export function apiCreatePerson(
  api: APIRequestContext,
  overrides: Parameters<typeof apiCreateClient>[1] = {},
): Promise<CreatedEntity> {
  return apiCreateClient(api, { phone: uniqueMobilePhone(), ...overrides });
}

/** `POST /api/budgets/{id}/promotion`, com a resposta crua (para a recusa). */
export function postBudgetPromotion(
  api: APIRequestContext,
  budgetId: string,
  data: { couponCode: string } | { promotionId: string },
): Promise<APIResponse> {
  return api.post(`/api/budgets/${budgetId}/promotion`, { data });
}

export async function apiApplyCoupon(api: APIRequestContext, budgetId: string, couponCode: string): Promise<void> {
  await assertOk(await postBudgetPromotion(api, budgetId, { couponCode }), `aplicar o cupom ${couponCode}`);
}

/** O `CreatePaymentTermsTemplateRequest`, com a ordem das parcelas pela posição na lista. */
export interface PaymentTemplateInput {
  name: string;
  isDefault: boolean;
  installments: Array<{ label: string; percentage: number; dueRule: 'OnAcceptance' | 'DaysBeforeEvent'; dueDays?: number }>;
}

/** Os dois modelos de pagamento do 18.17: o padrão da empresa e o que dá o desconto. */
export const PAYMENT_TEMPLATES = {
  threeTimes: {
    name: 'Em 3 vezes',
    isDefault: true,
    installments: [
      { label: 'Entrada', percentage: 40, dueRule: 'OnAcceptance' },
      { label: 'Segunda parcela', percentage: 30, dueRule: 'DaysBeforeEvent', dueDays: 15 },
      { label: 'Terceira parcela', percentage: 30, dueRule: 'DaysBeforeEvent', dueDays: 5 },
    ],
  },
  cash: {
    name: 'À vista no Pix',
    isDefault: false,
    installments: [{ label: 'À vista', percentage: 100, dueRule: 'OnAcceptance' }],
  },
} satisfies Record<string, PaymentTemplateInput>;

/** `POST /api/payment-terms-templates`; devolve o id. Um padrão novo tira a marca do anterior. */
export async function apiCreatePaymentTemplate(api: APIRequestContext, input: PaymentTemplateInput): Promise<string> {
  const created = await api.post('/api/payment-terms-templates', {
    data: { ...input, installments: input.installments.map((installment, index) => ({ order: index + 1, ...installment })) },
  });
  await assertOk(created, `criar o modelo de pagamento "${input.name}"`);
  return (await readJson<{ id: string }>(created)).id;
}

/** O que os specs de promoção leem do `GET /api/budgets/{id}`. */
export interface BudgetPromotionView {
  status: string;
  subtotal: number;
  total: number;
  promotion: { promotionId: string; couponCode: string | null; discountAmount: number; appliedBy: string } | null;
}

export async function apiGetBudgetPromotion(api: APIRequestContext, budgetId: string): Promise<BudgetPromotionView> {
  const res = await api.get(`/api/budgets/${budgetId}`);
  await assertOk(res, 'GET /api/budgets/{id}');
  const budget = await readJson<BudgetPromotionView>(res);
  return { ...budget, promotion: budget.promotion ?? null };
}

// ───────────────────────── API: festa realizada ─────────────────────────

/** A data a `days` dias de hoje. A massa passa a dela, para bater com o que anota no lote. */
type DayPlus = (days: number) => string;

/** Festa só vira realizada no dia dela: a data e a conclusão são movidas no banco. */
export function completeDaysAgoDirect(eventId: string, daysAgo: number, dayPlus: DayPlus = tenantDayPlus): void {
  const day = dayPlus(-daysAgo);
  execSql(
    `UPDATE "Events" SET "EventDate" = '${day}', "EndDate" = '${day}', "Status" = 'Completed',` +
      ` "CompletedAt" = now() - interval '${daysAgo} days' WHERE "Id" = '${eventId}';`,
  );
}

/** Muda só o dia da festa. A API não fecha festa com data passada: mova depois do aceite. */
export function movePartyDirect(eventId: string, day: string): void {
  execSql(`UPDATE "Events" SET "EventDate" = '${day}', "EndDate" = '${day}' WHERE "Id" = '${eventId}';`);
}

/** Orçamento de R$ 1.000,00 (`setupPromotionCatalog`) com o cupom, enviado, aceito pelo cliente e com a festa no dia dado. */
export async function setupPartyWithCoupon(
  api: APIRequestContext,
  options: { activityId: string; clientId: string; couponCode: string; day: string },
): Promise<string> {
  const { id } = await apiCreatePricedBudget(api, { activityIds: [options.activityId], clientId: options.clientId });
  await apiApplyCoupon(api, id, options.couponCode);
  const { publicUrl } = await apiSendBudget(api, id);
  const publicApi = await createPublicApiContext();
  try {
    const { eventId } = await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(publicUrl));
    movePartyDirect(eventId, options.day);
    return eventId;
  } finally {
    await publicApi.dispose();
  }
}

/** Festa aceita de R$ 1.000,00, com duas parcelas de R$ 500,00; `paid` quita as duas. */
export async function setupPartyWithInstallments(
  api: APIRequestContext,
  options: {
    clientId: string;
    activityId: string;
    paid?: boolean;
    budget?: Partial<CreateBudgetInput>;
    dayPlus?: DayPlus;
  },
): Promise<string> {
  const dayPlus = options.dayPlus ?? tenantDayPlus;
  const { eventId } = await setupAcceptedEvent(api, {
    clientId: options.clientId,
    activityIds: [options.activityId],
    budget: {
      eventDate: dayPlus(20),
      childrenCount: 20,
      teamSize: 2,
      teamPricePerCollaborator: 0,
      eventLocation: 'Salão do bairro, sem endereço no mapa',
      ...options.budget,
    },
  });
  const plan = await apiCreatePaymentPlan(api, eventId, [
    { order: 1, label: 'Primeira parcela', expectedAmount: 500, dueDate: dayPlus(10) },
    { order: 2, label: 'Segunda parcela', expectedAmount: 500, dueDate: dayPlus(40) },
  ]);
  if (options.paid) {
    for (const { id } of plan.installments) {
      await apiRegisterPayment(api, eventId, { amount: 500, method: 'Pix', installmentId: id });
    }
  }
  return eventId;
}

/** Cliente novo com uma festa realizada há `daysAgo` dias (`setupPartyWithInstallments`). */
export async function setupCompletedParty(
  api: APIRequestContext,
  activityId: string,
  options: { daysAgo?: number; paid?: boolean; client?: Parameters<typeof apiCreateClient>[1] } = {},
): Promise<{ eventId: string; client: CreatedEntity }> {
  const client = await apiCreatePerson(api, options.client);
  const eventId = await setupPartyWithInstallments(api, { clientId: client.id, activityId, paid: options.paid });
  completeDaysAgoDirect(eventId, options.daysAgo ?? 2);
  return { eventId, client };
}

// ───────────────────────── API: participação "Postou, ganhou" ─────────────────────────

/** O que os specs leem do `PromotionClaimDto`. */
export interface PostClaim {
  id: string;
  eventId: string;
  clientId: string;
  status: 'Invited' | 'Submitted' | 'Approved' | 'Rejected' | 'Expired';
  hasProof: boolean;
  rejectionReason: string | null;
  resultCouponId: string | null;
  resultCouponCode: string | null;
  resultDiscountAmount: number | null;
}

export interface PostInvite {
  claim: PostClaim;
  /** O link do cliente, no endereço da empresa. */
  url: string;
}

/** `POST /api/promotions/{id}/claims`, com a resposta crua (para a recusa). */
export function postPostInvite(api: APIRequestContext, promotionId: string, eventId: string): Promise<APIResponse> {
  return api.post(`/api/promotions/${promotionId}/claims`, { data: { eventId } });
}

export async function apiInviteToPost(api: APIRequestContext, promotionId: string, eventId: string): Promise<PostInvite> {
  const invited = await postPostInvite(api, promotionId, eventId);
  await assertOk(invited, 'convidar para postar');
  return readJson<PostInvite>(invited);
}

/** O post que chegou por fora, registrado pela equipe; devolve a participação para conferir. */
export async function apiRegisterPost(
  api: APIRequestContext,
  promotionId: string,
  eventId: string,
  postUrl: string,
): Promise<PostClaim> {
  const registered = await postMultipart(
    api,
    `/api/promotions/${promotionId}/claims/manual`,
    { EventId: eventId, PostUrl: postUrl },
    null,
  );
  await assertOk(registered, 'registrar a participação à mão');
  return readJson<PostClaim>(registered);
}

/** Sem login e sem o `Content-Type` de JSON do `createPublicApiContext`: o envio do post é multipart. */
export function createPublicUploadContext(): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: process.env.BACK_URL ?? 'https://localhost:1501',
    ignoreHTTPSErrors: true,
  });
}

export function postClaimToken(url: string): string {
  return url.split('/').pop()!;
}

/** O print do post que os envios usam. */
export const POST_PROOF = { name: 'print.png', mimeType: 'image/png', buffer: pngBytes({ width: 320, height: 480 }) };

/** O cliente envia pelo link, sem login: o link do post, o @ e o print. `publicApi` é o do `createPublicUploadContext`. */
export async function apiSubmitPost(
  publicApi: APIRequestContext,
  invite: Pick<PostInvite, 'url'>,
  postUrl: string,
  handle: string,
): Promise<void> {
  const sent = await publicApi.post(`/api/public/promotion-claims/${postClaimToken(invite.url)}`, {
    multipart: { PostUrl: postUrl, InstagramHandle: handle, Proof: POST_PROOF },
  });
  await assertOk(sent, 'enviar o post pelo link do convite');
}

export async function apiApproveClaim(
  api: APIRequestContext,
  claimId: string,
  data: { delivery?: PromotionInput['delivery']; expiresOn?: string } = {},
): Promise<PostClaim> {
  const approved = await api.post(`/api/promotion-claims/${claimId}/approve`, { data });
  await assertOk(approved, 'aprovar a participação');
  return readJson<PostClaim>(approved);
}

export async function apiListClaims(api: APIRequestContext, query: Record<string, string> = {}): Promise<PostClaim[]> {
  return unwrapList<PostClaim>(
    await api.get(`/api/promotion-claims?${new URLSearchParams({ pageSize: '100', ...query }).toString()}`),
  );
}

/** O prazo para enviar o post terminou em `day` (a API só cria prazo no futuro). */
export function expirePostInviteDirect(claimId: string, day = tenantDayPlus(-1)): void {
  execSql(`UPDATE "PromotionClaims" SET "SubmissionDeadline" = '${day}' WHERE "Id" = '${claimId}';`);
}

// ───────────────────────── API: indicação ─────────────────────────

/** "Indique e ganhe": R$ 100,00 em cupom para quem indica e R$ 80,00 de boas-vindas para o amigo. */
export function referralInput(overrides: Partial<PromotionInput> = {}): PromotionInput {
  return promotionInput({
    name: 'Traga um amigo',
    publicTitle: 'Boas-vindas de quem foi indicado',
    kind: 'Referral',
    rule: { welcomeBenefit: { type: 'FixedAmount', amount: 80 } },
    ...overrides,
  });
}

/** O código de indicação do cliente; nasce na primeira leitura. Sem endereço da empresa, `url` é nula. */
export async function apiGetReferralCode(api: APIRequestContext, clientId: string): Promise<{ code: string; url: string }> {
  const read = await api.get(`/api/clients/${clientId}/referral`);
  await assertOk(read, 'ler o código de indicação do cliente');
  return readJson<{ code: string; url: string }>(read);
}

export interface ReferredFriend {
  name: string;
  phone: string;
  email?: string;
}

/** O amigo indicado, cadastrado como lead; devolve o id. */
export async function apiCreateReferredLead(api: APIRequestContext, friend: ReferredFriend, code: string): Promise<string> {
  const created = await api.post('/api/leads', {
    data: {
      name: friend.name,
      whatsAppPhone: friend.phone,
      email: friend.email,
      source: 'Referral',
      isRecurring: false,
      referralCode: code,
    },
  });
  await assertOk(created, 'cadastrar o amigo indicado');
  return (await readJson<{ id: string }>(created)).id;
}

/** O amigo indicado, já como cliente; devolve o id do cliente. */
export async function apiCreateReferredClient(api: APIRequestContext, friend: ReferredFriend, code: string): Promise<string> {
  const leadId = await apiCreateReferredLead(api, friend, code);
  const converted = await api.post(`/api/leads/${leadId}/convert-to-client`, { data: {} });
  await assertOk(converted, 'criar o cadastro do amigo indicado');
  return (await readJson<{ clientId: string }>(converted)).clientId;
}

export interface ReferralView {
  id: string;
  referrerName: string;
  status: 'Registered' | 'Converted' | 'Rewarded' | 'Invalid';
  rewardCouponCode: string | null;
}

/** As indicações da aba "Indicações", pelo nome de quem indicou ou do indicado. */
export async function apiListReferrals(api: APIRequestContext, q = ''): Promise<ReferralView[]> {
  return unwrapList<ReferralView>(await api.get(`/api/referrals?${new URLSearchParams({ pageSize: '100', q }).toString()}`));
}

// ───────────────────────── Banco: conversa e pesquisa de satisfação ─────────────────────────

type NamedClient = Pick<CreatedEntity, 'id'> & { name: string };

/** O telefone como o back o guarda e o compara. */
export function storedPhoneDirect(clientId: string): string {
  return execSql(`SELECT "PhoneNormalized" FROM "Clients" WHERE "Id" = '${clientId}';`).trim();
}

/** Conversa de WhatsApp com a última mensagem do cliente agora: aberta por 24 horas. */
export function openConversationDirect(tenantId: string, client: NamedClient, preview: string): string {
  const id = randomUUID();
  execSql(`
    INSERT INTO "Conversations"
      ("Id", "TenantId", "Channel", "ContactPhone", "ContactName", "ClientId", "Category", "Status", "AiHandling",
       "LastInboundAt", "LastMessageAt", "LastMessageDirection", "LastMessagePreview", "UnreadCount", "IsRecurring",
       "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      ('${id}', '${tenantId}', 'Whatsapp', '${storedPhoneDirect(client.id)}', '${client.name.replace(/'/g, "''")}', '${client.id}',
       'Pending', 'Active', 'Automatic', now(), now(), 'Inbound', '${preview}', 1, false, now(), now(), false);
  `);
  return id;
}

/**
 * Nota 10 na pesquisa da festa, com a conversa aberta. A resposta entra pela fila de eventos,
 * como no recebimento da mensagem: é o back que cria o aviso ao gestor.
 */
export function answerSurveyAsPromoterDirect(
  tenantId: string,
  eventId: string,
  client: NamedClient,
): { conversationId: string; messageId: string } {
  const conversationId = openConversationDirect(tenantId, client, '10');
  const [surveyId, messageId, correlationId] = [randomUUID(), randomUUID(), randomUUID()];
  const payload = JSON.stringify({
    messageId, tenantId, correlationId, occurredAt: new Date().toISOString(), surveyId, conversationId, npsScore: 10, text: '10',
  });
  execSql(`
    INSERT INTO "SatisfactionSurveys"
      ("Id", "TenantId", "EventId", "ClientId", "ToPhone", "Status", "SentAt", "SentByUserId", "ResendCount",
       "NpsScore", "AnsweredAt", "ConversationId", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES ('${surveyId}', '${tenantId}', '${eventId}', '${client.id}', '${storedPhoneDirect(client.id)}', 2, now(), gen_random_uuid(), 0,
       10, now(), '${conversationId}', now(), now(), false);
    INSERT INTO "OutboxMessages"
      ("Id", "TenantId", "MessageId", "MessageType", "Payload", "CorrelationId", "Source", "Status", "Attempts", "MaxAttempts",
       "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES (gen_random_uuid(), '${tenantId}', '${messageId}', 'ClientSurveyResponseReceivedIntegrationEvent', '${payload}',
       '${correlationId}', 'Seed', 'Pending', 0, 5, now(), now(), false);
  `);
  return { conversationId, messageId };
}

// ───────────────────────── Tela do lead ─────────────────────────

/** O id do lead pelo nome (o pedido público não devolve o id). */
export async function apiLeadIdByName(api: APIRequestContext, name: string): Promise<string> {
  const leads = await unwrapList<{ id: string; name: string }>(await api.get('/api/leads?pageSize=100'));
  const lead = leads.find((l) => l.name === name);
  if (!lead) throw new Error(`o lead "${name}" não nasceu`);
  return lead.id;
}

/** "Em orçamento" › "Converter" na ficha do lead; devolve o id do orçamento que abriu. */
export async function convertLeadOnScreen(page: Page, leadId: string): Promise<string> {
  await page.goto(`/app/leads/${leadId}`);
  await page.getByTestId('lead-form-convert-budget').click({ timeout: 45_000 });
  await page.getByTestId('confirm-ok').click();
  await page.waitForURL(/\/app\/budgets\/[0-9a-f-]{36}/, { timeout: 30_000 });
  await expect(page.getByTestId('budget-promotion-section')).toBeVisible({ timeout: 45_000 });
  return /\/app\/budgets\/([0-9a-f-]{36})/.exec(page.url())![1]!;
}

// ───────────────────────── Tela do orçamento ─────────────────────────

/** Digita o código no bloco "Promoção" e clica em "Aplicar cupom"; devolve o status da resposta. O orçamento já está aberto. */
export async function applyCouponOnScreen(page: Page, code: string): Promise<number> {
  const answer = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/api\/budgets\/[^/]+\/promotion$/.test(r.url()),
  );
  await page.getByTestId('budget-promotion-code').fill(code);
  await page.getByTestId('budget-promotion-apply-code').click();
  return (await answer).status();
}

/** "Marcar como recusado" num orçamento enviado, com o motivo. */
export async function refuseBudgetOnScreen(page: Page, budgetId: string, reason: string): Promise<void> {
  await page.goto(`/app/budgets/${budgetId}`);
  await page.getByTestId('budget-form-refuse').click({ timeout: 45_000 });
  await page.getByTestId('refuse-budget-reason').fill(reason);
  const refused = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/budgets/${budgetId}/refuse`),
  );
  await page.getByTestId('refuse-budget-confirm').click();
  expect((await refused).status(), 'POST /api/budgets/{id}/refuse').toBe(200);
}

// ───────────────────────── Central de promoções, aba "Cupons" ─────────────────────────

/** Abre a aba "Cupons" já buscando o código (`?q=`, o atalho do sino). */
export async function openCoupons(page: Page, code = ''): Promise<void> {
  await page.goto(`/app/promotions?tab=coupons${code ? `&q=${encodeURIComponent(code)}` : ''}`);
  await expect(page.getByTestId('coupons-search')).toHaveValue(code, { timeout: 45_000 });
}

/**
 * Muda para a visão "Informados" e espera a lista dela. As colunas mudam na hora, mas a
 * lista só recarrega depois de uma pausa: "Ações" aberto antes disso some com a tabela.
 */
export async function showInformedCoupons(page: Page): Promise<void> {
  const listed = page.waitForResponse((r) => r.url().includes('/api/coupons?') && r.url().includes('informed=yes'));
  await page.getByTestId('coupons-view-informed').click();
  expect((await listed).status(), 'GET /api/coupons?informed=yes').toBe(200);
}

export function couponStatus(page: Page, couponId: string): Locator {
  return page.getByTestId(`coupon-status-${couponId}`);
}

/** Abre "Ações" do cupom na lista; os itens são `coupon-extend`, `coupon-pause`, `coupon-redemptions`… */
export async function openCouponActions(page: Page, couponId: string): Promise<void> {
  await page.getByTestId(`coupon-actions-${couponId}`).click();
  await expect(page.getByTestId('coupon-history')).toBeVisible();
}

/** "Ações" › "Histórico de usos": devolve a lista de usos aberta. */
export async function openCouponRedemptions(page: Page, couponId: string): Promise<Locator> {
  await openCouponActions(page, couponId);
  await page.getByTestId('coupon-redemptions').click();
  const list = page.getByTestId('coupon-redemptions-list');
  await expect(list).toBeVisible();
  return list;
}

/** Digita na busca de um `app-remote-autocomplete` e escolhe a opção pelo id. */
export async function pickRemoteOption(page: Page, testId: string, text: string, id: string): Promise<void> {
  await page.getByTestId(testId).fill(text);
  await page.getByTestId(`${testId}-option-${id}`).click();
}

// ───────────────────────── Central de promoções, "Participações" e "Indicações" ─────────────────────────

/** Abre a aba "Participações" (em "Para conferir") e, com `filter`, muda a situação e espera a lista dela. */
export async function openClaims(page: Page, filter?: 'Convidado' | 'Aprovada' | 'Não aprovada'): Promise<void> {
  const first = page.waitForResponse((r) => r.url().includes('/api/promotion-claims?'), { timeout: 45_000 });
  await page.goto('/app/promotions?tab=claims');
  expect((await first).status(), 'GET /api/promotion-claims').toBe(200);
  if (!filter) return;
  const listed = page.waitForResponse((r) => r.url().includes('/api/promotion-claims?'));
  await page.getByTestId('claims-filter-status').getByRole('option', { name: filter, exact: true }).click();
  expect((await listed).status(), 'GET /api/promotion-claims, com o filtro').toBe(200);
}

/** O cartão da participação na fila; os botões dele são `claim-approve`, `claim-reject`, `claim-renew-link`… */
export function claimCard(page: Page, claimId: string): Locator {
  return page.getByTestId(`claim-${claimId}`);
}

/** Abre a festa e "Mais ações" › "Convidar para postar"; as promoções são `invite-to-post-send-<id>`. */
export async function openInviteToPost(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}`);
  await page.getByTestId('event-detail-more-actions').click({ timeout: 45_000 });
  await page.getByTestId('event-detail-invite-to-post').click();
}

/** Abre a aba "Indicações" já com a lista. */
export async function openReferrals(page: Page): Promise<void> {
  await page.goto('/app/promotions?tab=referrals');
  await expect(page.getByTestId('referrals-table')).toBeVisible({ timeout: 45_000 });
}

/** Clica no aviso do sino com o texto dado, a partir da tela aberta. */
export async function openNotice(page: Page, text: string): Promise<void> {
  await page.getByTestId('notification-bell').click({ timeout: 45_000 });
  await page.locator('[data-testid^="notification-open-"]').filter({ hasText: text }).click();
}

// ───────────────────────── Página pública ─────────────────────────

/** Página de cliente (contexto sem sessão) no endereço dado. Quem chama fecha com `page.context().close()`. */
export async function openClientPage(browser: Browser, url: string): Promise<Page> {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
  });
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

/** Digita o cupom na proposta aberta e clica em "Aplicar cupom"; devolve o status da resposta. */
export async function applyCouponOnProposal(page: Page, code: string): Promise<number> {
  const answer = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/api\/public\/budgets\/[^/]+\/coupon$/.test(r.url()),
  );
  await page.getByTestId('public-budget-coupon-code').fill(code);
  await page.getByTestId('public-budget-coupon-apply').click();
  return (await answer).status();
}
