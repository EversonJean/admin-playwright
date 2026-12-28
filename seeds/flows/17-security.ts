import { APIRequestContext } from '@playwright/test';
import { createApiContext, signupAndConfirm } from '../../helpers/api-client';
import { apiCreateActivity, apiCreateClient, apiCreateCollaborator, apiCreateContactIdentity, apiSetAiFeature, apiSetCompanyLogo, apiSetSettingParameter } from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiConfirmCollaborator,
  apiCreateBudget,
  apiCreatePaymentPlan,
  apiCreatePublicEvent,
  apiCreateTicketSaleLink,
  apiCreateTicketType,
  apiGetPaymentSummary,
  apiIssueEventFormLink,
  apiRegisterDeferredTicketSale,
  apiRegisterPayment,
  apiSendBudget,
  apiStartEvent,
  createPublicApiContext,
} from '../../helpers/api-event-flow';
import { pngBytes } from '../../helpers/binary-files';
import {
  backdateRentalPickupDirect,
  backdateTenantClosureDirect,
  backdateUserCreatedAtDirect,
  enableFeatureFlagDirect,
  expireEventFormLinkDirect,
  expireTenantClosureGraceDirect,
  seedApprovedWhatsAppTemplateDirect,
  seedCollaboratorPortalUserDirect,
  seedConnectedWhatsappTenantDirect,
  seedOutboundDispatchesDirect,
  seedSuperAdminDirect,
  seedUserWithRoleDirect,
  setTenantOnboardedDirect,
  setTenantSubdomainDirect,
  softDeleteEventDirect,
  tenantClosureDirect,
  userIdByEmailDirect,
  whatsAppTemplateIdByNameDirect,
  setSubscriptionPlanDirect,
  setWhatsAppTemplateMetaIdDirect,
} from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import { apiConnectGoogleCalendar, STEP_UP_HEADER } from '../../helpers/external-calendar';
import { seededPanelApi } from '../../helpers/platform-panel';
import { superAdminStepUp } from '../../helpers/platform-operators';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { apiBuildDayRoute, apiTransitionRental, fakeAddressWithCoordinates, setupReservedRental } from '../../helpers/rental-preparation';
import { fakeAddress } from '../../helpers/test-data';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent, setupDraftContract, setupFormalizedContract, setupPortalUser } from '../../helpers/setup-flows';
import { nextSaturday } from '../../helpers/week-staffing';
import { msUntilTimeStep, totpCode, totpTimeStep } from '../../helpers/totp';
import { fakeOpenAi, fakeWhatsApp } from '../../helpers/fake-providers';
import { apiConversationIdByPhone, digitsOf, enableWhatsAppFeaturesDirect, fakeTextsTo, receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import {
  contractTemplateName,
  acceptedEventsAt,
  activities,
  companyAccounts,
  extraCompanyApi,
  feature,
  invitations,
  noteOwnCompany,
  otherCompanyWithData,
  ownClient,
  ownCollaborators,
  ownCompany,
  SeededAccount,
  wrongLogins,
  suggestedBirthdayCampaign,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { frontLink, Lot, LOT_PASSWORD, lotFile, NoteFor } from '../lib/lot';
import { noteCompany, noteOtherCompany } from '../lib/notes';
import { brDate, dayPlus, randomCnpj, randomMobile, randomPeople, VENUES } from '../lib/random';
import { activeOperator, asSuperAdmin, noteSuperAdmin, operatorLine } from './16-super-admin';

/**
 * Etapa 566 — a massa da segurança com um registro por cenário: cada conta que
 * o cenário trava, confia, desliga ou expira é dele (empresa própria quando o
 * cenário fala do Dono ou muda configuração; usuário novo na empresa do lote
 * quando só o estado da pessoa muda), e cada link, festa e pedido é dele.
 */

/** Senha que cumpre as regras da tela mas está na lista de senhas comuns (17.5 CE-03). */
const COMMON_PASSWORD = 'Password1';
/** Endereço público que o cadastro do provedor de IA aceita (não precisa responder). */
const PUBLIC_AI_URL = 'https://api.openai.com/v1';

export interface Mfa {
  secret: string;
  codes: string[];
}

/** Cadastra o app autenticador da conta pela API; depois disso o login da conta pede o código. */
async function enrollMfa(login: { email: string; password: string }): Promise<Mfa> {
  const api = await extraCompanyApi(login);
  try {
    const enroll = await api.post('/api/auth/mfa/enroll');
    await assertOk(enroll, 'POST /api/auth/mfa/enroll (massa 17)');
    const { secret } = await readJson<{ secret: string }>(enroll);
    const verify = await api.post('/api/auth/mfa/enroll/verify', { data: { code: totpCode(secret, totpTimeStep()) } });
    await assertOk(verify, 'POST /api/auth/mfa/enroll/verify (massa 17)');
    return { secret, codes: (await readJson<{ codes: string[] }>(verify)).codes };
  } finally {
    await api.dispose();
  }
}

/**
 * Marca `count` dispositivos confiáveis da conta pela API: para cada um, login
 * e `mfa/verify` com "Confiar neste dispositivo", num navegador diferente
 * (User-Agent próprio) e com um código novo do app (o back não aceita o mesmo
 * período duas vezes, então cada um espera o período seguinte).
 */
async function trustDevices(login: { email: string; password: string }, mfa: Mfa, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const headers = { 'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${121 + i}.0.0.0 Safari/537.36` };
    const anon = await createApiContext();
    try {
      const res = await anon.post('/api/auth/login', { headers, data: { email: login.email, password: login.password } });
      await assertOk(res, 'POST /api/auth/login (massa 17.2)');
      const { mfaSessionToken } = await readJson<{ mfaSessionToken: string }>(res);
      const step = totpTimeStep() + 1;
      await new Promise((r) => setTimeout(r, msUntilTimeStep(step) + 250));
      const verify = await anon.post('/api/auth/mfa/verify', {
        headers,
        data: { mfaSessionToken, method: 'Totp', code: totpCode(mfa.secret, step), trustDevice: true, fingerprintData: { screenResolution: `${1280 + i * 64}x800`, timezone: 'America/Sao_Paulo', language: 'pt-BR' } },
      });
      await assertOk(verify, 'POST /api/auth/mfa/verify (massa 17.2)');
    } finally {
      await anon.dispose();
    }
  }
}

function mfaLine(mfa: Mfa | null, codes = false): string {
  if (!mfa) return 'sem verificação em duas etapas';
  const recovery = codes ? ` · códigos de recuperação (3 dos 10): ${mfa.codes.slice(0, 3).join(', ')}` : '';
  return `verificação em duas etapas ativa: cadastre o segredo ${mfa.secret} num app autenticador${recovery}`;
}

export interface Owner {
  account: SeededAccount;
  mfa: Mfa | null;
}

/** Empresa própria do cenário, configuração inicial concluída; `mfa`: o Dono já com o app autenticador. */
export async function owner(lot: Lot, tag: string, mfa = false): Promise<Owner> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  return { account: account!, mfa: mfa ? await enrollMfa(account!) : null };
}

export function noteOwner(lot: Lot, label: string, o: Owner, parts: string[], noteFor: NoteFor, codes = false): void {
  noteOwnCompany(lot, label, o.account, [mfaLine(o.mfa, codes), ...parts], noteFor);
}

/** Dono criado há 8 dias, sem o app autenticador: passou do prazo de 7 dias (nada autenticado antes do recuo). */
async function lateOwner(lot: Lot, tag: string): Promise<SeededAccount> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true });
  backdateUserCreatedAtDirect(userIdByEmailDirect(account!.email), 8);
  setTenantOnboardedDirect(account!.tenantId);
  return account!;
}

/** Data `yyyy-MM-dd` em UTC, `years` anos atrás deslocada de `extraDays` dias (a busca do expurgo mede em UTC). */
function utcIsoDateYearsAgo(years: number, extraDays: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() + extraDays);
  return d.toISOString().slice(0, 10);
}

/** 17.14 — locação cancelada da empresa própria, com a retirada recuada para `pickupDate` (molde do spec 17.14). */
async function canceledOldRental(lot: Lot, account: SeededAccount, pickupDate: string, tag: string): Promise<string> {
  const api = await extraCompanyApi(account);
  try {
    const street = `Rua do Expurgo ${tag}`;
    const { rental } = await setupReservedRental(api, account.tenantId, {
      deliveryAddress: { ...fakeAddress(), street, number: '501', complement: `Casa ${tag}`, neighborhood: `Bairro Expurgo ${tag}` },
    });
    await apiTransitionRental(api, rental.id, 'Canceled');
    backdateRentalPickupDirect(rental.id, pickupDate);
    return `locação cancelada com a retirada em ${brDate(pickupDate)}, entrega na "${street}, 501": ${lot.frontUrl}/app/rentals/${rental.id}`;
  } finally {
    await api.dispose();
  }
}

/** 17.15 — empresa própria com 2 clientes, encerramento pedido pelo dono e a carência vencida. */
async function closedCompany(lot: Lot, tag: string): Promise<{ o: Owner; closureId: string }> {
  const o = await owner(lot, tag);
  const api = await extraCompanyApi(o.account);
  try {
    await apiCreateClient(api);
    await apiCreateClient(api);
    await assertOk(await api.post('/api/privacy/request-tenant-closure', { data: { confirmText: 'ENCERRAR CONTA' } }), 'POST /api/privacy/request-tenant-closure (massa 17.15)');
  } finally {
    await api.dispose();
  }
  const closure = tenantClosureDirect(o.account.tenantId);
  if (!closure) throw new Error(`a empresa ${o.account.name} ficou sem o pedido de encerramento (massa 17.15)`);
  expireTenantClosureGraceDirect(closure.id);
  return { o, closureId: closure.id };
}

export interface User {
  email: string;
  password: string;
  mfa: Mfa | null;
}

/** Usuário novo de perfil interno numa empresa (a do lote ou a própria do cenário). */
export async function user(tenantId: string, role: 'Admin' | 'Manager' | 'Financial', prefix: string, mfa = false): Promise<User> {
  const u = seedUserWithRoleDirect({ tenantId, role, emailPrefix: prefix });
  return { ...u, mfa: mfa ? await enrollMfa(u) : null };
}

export function userLine(u: User, extra = ''): string {
  return `Login: ${u.email} · Senha: ${u.password} · ${mfaLine(u.mfa)}${extra ? ` · ${extra}` : ''}`;
}

/** Link de "Esqueceu a senha?" (a stack de e2e devolve o token na resposta). */
async function resetLink(lot: Lot, email: string): Promise<string> {
  const anon = await createApiContext();
  try {
    const res = await anon.post('/api/auth/forgot-password', { data: { email } });
    await assertOk(res, 'POST /api/auth/forgot-password (massa 17.5)');
    const token = (await readJson<{ resetToken: string | null }>(res)).resetToken;
    if (!token) throw new Error('massa 17.5: o pedido de nova senha não devolveu o token');
    return `${lot.frontUrl}/auth/reset-password?token=${encodeURIComponent(token)}`;
  } finally {
    await anon.dispose();
  }
}

/** Orçamento ENVIADO numa empresa própria, para um cliente pessoa física novo; devolve o link do cliente. */
async function sentBudgetIn(lot: Lot, api: APIRequestContext, tag: string, extra: { eventCategoryId?: string } = {}): Promise<{ id: string; clientName: string; url: string }> {
  const [p] = randomPeople(lot.rng, lot.id, 1, tag);
  const client = await apiCreateClient(api, { name: p!.name, email: p!.email, phone: p!.phone, document: p!.cpf });
  const activity = await apiCreateActivity(api);
  const budget = await apiCreateBudget(api, { clientId: client.id, activityIds: [activity.id], eventDate: dayPlus(35), eventLocation: lot.rng.pick(VENUES), ...extra });
  return { id: budget.id, clientName: p!.name, url: frontLink(lot, (await apiSendBudget(api, budget.id)).publicUrl) };
}

/**
 * Baixa o PDF do orçamento pela API de `login` até o back pedir a confirmação
 * (`Auth.StepUpRequired`), como o `exhaustExportQuota` do spec 17.3 E11: o
 * próximo "Visualizar PDF" da tela já abre a "Confirmação de segurança".
 */
async function exhaustPdfDownloads(login: { email: string; password: string }, budgetId: string): Promise<void> {
  const api = await extraCompanyApi(login);
  try {
    for (let sent = 0; sent < 1100; sent += 25) {
      const batch = await Promise.all(Array.from({ length: 25 }, () => api.get(`/api/budgets/${budgetId}/pdf`)));
      let refused = false;
      for (const res of batch) {
        if (res.status() === 200) continue;
        if (res.status() !== 403 || !(await res.text()).includes('Auth.StepUpRequired')) throw new Error(`massa 17.3: o PDF do orçamento foi recusado fora do teto (${res.status()})`);
        refused = true;
      }
      if (refused) return;
    }
  } finally {
    await api.dispose();
  }
  throw new Error('massa 17.3: 1100 downloads sem chegar ao teto da hora');
}

// ───────────────────────────── 17.6 e 17.8 — ingressos ─────────────────────────────

interface TicketEvent {
  title: string;
  date: string;
  saleUrl: string | null;
  types: string[];
}

/** Evento aberto ao público da empresa do lote, com os tipos pedidos, o link de venda quando `link` e um pedido fiado quando `fiado`. */
async function ticketEvent(lot: Lot, title: string, day: number, opts: { types?: string[]; link?: boolean; fiado?: string }): Promise<TicketEvent> {
  await feature(lot, 'feature_ticketing');
  const date = dayPlus(day);
  const event = await apiCreatePublicEvent(lot.api, { title: `${title} ${lot.id}`, eventDate: date });
  const types = opts.types ?? ['Pulseira criança'];
  const typeIds: string[] = [];
  for (const [i, name] of types.entries()) typeIds.push((await apiCreateTicketType(lot.api, event.id, { name, price: 30 + i * 10 })).id);
  const saleUrl = opts.link === false ? null : frontLink(lot, (await apiCreateTicketSaleLink(lot.api, event.id)).url);
  if (opts.fiado) await apiRegisterDeferredTicketSale(lot.api, event.id, typeIds[0]!, opts.fiado);
  return { title: `${title} ${lot.id}`, date, saleUrl, types };
}

function ticketLine(e: TicketEvent, fiado?: string): string {
  const link = e.saleUrl ? `link de venda: ${e.saleUrl}` : 'SEM link de venda ativo';
  return `${brDate(e.date)} · tipos de ingresso: ${e.types.join(', ')} · ${link}${fiado ? ` · pedido fiado de ${fiado}` : ''}`;
}

/** Uma festa aceita da empresa do lote, de um cliente pessoa física próprio (com CPF), com o link do formulário. */
async function formEvent(lot: Lot, tag: string, day: number): Promise<{ id: string; clientName: string; cpf: string; date: string; formUrl: string; token: string }> {
  const client = await ownClient(lot, tag);
  const [event] = await acceptedEventsAt(lot, [{ date: dayPlus(day), client }]);
  const link = await apiIssueEventFormLink(lot.api, event!.id);
  return { id: event!.id, clientName: client.name, cpf: client.cpf, date: event!.eventDate, formUrl: frontLink(lot, link.url), token: link.token };
}

// ───────────────────────────── 17.10 e 17.11 — WhatsApp ─────────────────────────────

export interface WaCompany {
  account: SeededAccount;
  api: APIRequestContext;
  phoneNumberId: string;
  wabaId: string;
  metaTemplateIds: Record<string, string>;
  templates: Array<{ id: string; name: string }>;
}

/**
 * Empresa própria com o WhatsApp conectado num número e numa WABA só dela e os
 * modelos pedidos aprovados no catálogo e vinculados à WABA dela. Quem chama
 * descarta a API.
 */
export async function waCompany(lot: Lot, tag: string, templates: Array<{ name: string }> = []): Promise<WaCompany> {
  const { account, api } = await ownCompany(lot, tag);
  // Add-ons só por SQL, aqui e nas empresas próprias deste arquivo, logo depois de criá-las:
  // a empresa ainda não leu entitlements (signup, confirmação e `complete-onboarding` não
  // leem), então o cache de 60 s dela está vazio e o SQL vale na chamada seguinte. A troca
  // de plano pelo painel, que derrubava o cache, gastava 30 s do app do Super Admin por
  // empresa (`reserveTotpCode`).
  enableWhatsAppFeaturesDirect(account.tenantId);
  const created = templates.map((t) => ({ ...t, id: seedApprovedWhatsAppTemplateDirect({ name: `${t.name}_${lot.id.toLowerCase()}`, body: 'Olá! Sua festa está confirmada.' }), fullName: `${t.name}_${lot.id.toLowerCase()}` }));
  const wabaId = `waba_${tag}_${lot.id.toLowerCase()}`;
  const channel = seedConnectedWhatsappTenantDirect(
    account.tenantId,
    created.map((t) => t.id),
    { businessAccountId: wabaId },
  );
  return { account, api, phoneNumberId: channel.phoneNumberId, wabaId, metaTemplateIds: channel.metaTemplateIds, templates: created.map((t) => ({ id: t.id, name: t.fullName })) };
}

/** Conversa recebida de um número novo (o contato fica conhecido pela conversa); devolve telefone e endereço. */
async function inbound(lot: Lot, wa: WaCompany, text: string, phone = toE164Br(randomMobile(lot.rng))): Promise<{ phone: string; url: string; id: string }> {
  await receiveInbound(wa.phoneNumberId, phone, text);
  const id = await apiConversationIdByPhone(wa.api, phone);
  return { phone, url: `${lot.frontUrl}/app/conversations/${id}`, id };
}

export function waLine(wa: WaCompany): string {
  return `WhatsApp conectado: número ${wa.phoneNumberId}, WABA ${wa.wabaId}`;
}

function templateLine(wa: WaCompany): string {
  return wa.templates.map((t) => `modelo "${t.name}" (id na Meta ${wa.metaTemplateIds[t.id]})`).join(' · ');
}

/** Espera a resposta do assistente ao telefone (simulador de WhatsApp) conter `expected`. */
async function waitReply(phone: string, since: string, expected: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if ((await fakeTextsTo(phone, since)).some((t) => t.includes(expected))) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`massa do WhatsApp: a resposta "${expected}" não chegou a ${phone} em 60 s`);
}

/** Manda `text` do telefone ao número da empresa e espera a resposta do assistente conter `expected`. */
export async function say(phoneNumberId: string, phone: string, text: string, expected: string): Promise<void> {
  const since = new Date().toISOString();
  await receiveInbound(phoneNumberId, phone, text);
  await waitReply(phone, since, expected);
}

/**
 * Uma hora antes e uma depois do agora, no fuso da empresa nova
 * (`America/Sao_Paulo`), como o `timesAroundNow` do spec 17.12: encerrar pelo
 * assistente só vale perto do horário previsto da festa.
 */
function hoursAroundNow(): { startTime: string; endTime: string } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const minutes = Number(parts.find((p) => p.type === 'hour')!.value) * 60 + Number(parts.find((p) => p.type === 'minute')!.value);
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { startTime: hhmm(Math.max(0, minutes - 60)), endTime: hhmm(Math.min(23 * 60 + 59, minutes + 60)) };
}

/** Código de vínculo do WhatsApp do próprio usuário (Configurações → WhatsApp vinculado). */
async function linkCode(api: APIRequestContext): Promise<string> {
  const res = await api.post('/api/me/whatsapp-link');
  await assertOk(res, 'POST /api/me/whatsapp-link (massa 17.10)');
  return (await readJson<{ code: string }>(res)).code;
}

/** Espera o vínculo do usuário terminar (o webhook do simulador é processado em segundo plano). */
async function waitLinked(api: APIRequestContext): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const res = await api.get('/api/me/whatsapp-link');
    await assertOk(res, 'GET /api/me/whatsapp-link (massa 17.10)');
    if ((await readJson<{ isLinked: boolean }>(res)).isLinked === true) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('massa 17.10: o vínculo do WhatsApp não ficou feito em 60 s');
}

/** O que a Meta avisa por webhook quando muda a situação de um modelo na WABA da empresa (como o spec 17.11). */
async function templateStatus(wabaId: string, metaTemplateId: string, event: 'REJECTED' | 'PAUSED' | 'APPROVED', reason = 'NONE'): Promise<void> {
  const hook = await fakeWhatsApp.triggerRawWebhook({
    object: 'whatsapp_business_account',
    entry: [{ id: wabaId, time: Math.floor(Date.now() / 1000), changes: [{ field: 'message_template_status_update', value: { event, message_template_id: metaTemplateId, message_template_name: 'massa', message_template_language: 'pt_BR', reason } }] }],
  });
  if (hook.backStatus !== 200) throw new Error(`massa 17.11: webhook de status ${event} respondeu ${hook.backStatus}: ${hook.backBody}`);
}

// ───────────────────────────── 17.13 — titular ─────────────────────────────

interface Subject {
  name: string;
  phone: string;
  secondPhone: string;
  email: string;
}

/**
 * O titular completo, como o spec 17.13: cadastro com e-mail, contato com um
 * segundo número, lead com anotação, conversa pelo SEGUNDO número, festa
 * aceita (o envio do orçamento manda e-mail ao cadastro) e o formulário com a
 * criança e as restrições. A empresa já tem leads e WhatsApp (`phoneNumberId`).
 */
async function subject(lot: Lot, api: APIRequestContext, phoneNumberId: string, tag: string): Promise<Subject> {
  const [p] = randomPeople(lot.rng, lot.id, 1, tag);
  const phone = randomMobile(lot.rng);
  const secondPhone = randomMobile(lot.rng);
  const client = await apiCreateClient(api, { name: p!.name, phone, email: p!.email });
  await assertOk(
    await api.post('/api/contact-identities', {
      data: {
        displayName: p!.name,
        source: 'Manual',
        isKnown: true,
        clientId: client.id,
        tags: null,
        notes: null,
        points: [phone, secondPhone].map((value, i) => ({ type: 'Whatsapp', value: toE164Br(value), isPrimary: i === 0, consentStatus: null, isVerified: null })),
      },
    }),
    'POST /api/contact-identities (massa 17.13)',
  );
  const lead = await api.post('/api/leads', { data: { name: p!.name, whatsAppPhone: phone, email: null, isRecurring: false } });
  await assertOk(lead, 'POST /api/leads (massa 17.13)');
  const leadId = (await readJson<{ id: string }>(lead)).id;
  await assertOk(await api.post(`/api/leads/${leadId}/notes`, { data: { content: `Ligar para a família de ${p!.name}` } }), 'POST /api/leads/{id}/notes (massa 17.13)');
  await receiveInbound(phoneNumberId, toE164Br(secondPhone), 'Oi, queria um orçamento para o aniversário.');
  await apiConversationIdByPhone(api, toE164Br(secondPhone));
  const { eventId } = await setupAcceptedEvent(api, { clientId: client.id, budget: { eventDate: dayPlus(40 + lot.rng.int(0, 20)), eventLocation: lot.rng.pick(VENUES) } });
  const link = await apiIssueEventFormLink(api, eventId);
  const publicApi = await createPublicApiContext();
  try {
    await assertOk(
      await publicApi.put(`/api/public/events/${link.token}/form`, {
        data: { clientFullName: p!.name, clientEmail: p!.email, birthdayChildName: `Aniversariante de ${p!.name.split(' ')[0]}`, birthdayChildBirthDate: '2020-05-10', restrictions: 'Alergia a amendoim', isConfirmed: false },
      }),
      'PUT /api/public/events/{token}/form (massa 17.13)',
    );
  } finally {
    await publicApi.dispose();
  }
  return { name: p!.name, phone, secondPhone, email: p!.email };
}

function subjectLine(s: Subject): string {
  return `telefone principal ${s.phone} · segundo número (o da conversa) ${s.secondPhone} · e-mail ${s.email}`;
}

/** Espera o e-mail do orçamento de cada titular entrar no log de envio (a contagem "E-mails enviados" depende dele). */
async function waitEmailLogs(api: APIRequestContext, phones: string[]): Promise<void> {
  for (const phone of phones) {
    for (let i = 0; ; i++) {
      const res = await api.get(`/api/privacy/data-subjects?phone=${phone}`);
      await assertOk(res, 'GET /api/privacy/data-subjects (massa 17.13)');
      const { records } = await readJson<{ records: Array<{ key: string; count: number }> }>(res);
      if ((records.find((r) => r.key === 'emailLogs')?.count ?? 0) > 0) break;
      if (i >= 60) throw new Error(`massa 17.13: o e-mail do orçamento do titular ${phone} não entrou no log em 60 s`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

export const securitySeeds: FlowSeed[] = [
  {
    flow: '17.1',
    summary: '10 empresas próprias, cada uma do seu cenário: 2 com o Dono sem verificação em duas etapas, 4 com o Dono já com o app autenticador (uma com os códigos de recuperação), 2 com o Dono e um Gestor com o app, uma com o Dono criado há 8 dias sem o app e uma com o Dono dentro do prazo.',
    run: async (lot) => {
      noteOwner(lot, 'Empresa da ativação', await owner(lot, 'mfa171a'), ['ative o app autenticador por aqui'], { for: ['CF-01'] });
      noteOwner(lot, 'Empresa do login com código', await owner(lot, 'mfa171b', true), [], { for: ['CF-02'] });
      noteOwner(lot, 'Empresa dos códigos de recuperação', await owner(lot, 'mfa171c', true), ['use o mesmo código no CF-03 e no CE-04'], { for: ['CF-03', 'CE-04'] }, true);
      const email = await owner(lot, 'mfa171d', true);
      noteOwner(lot, 'Empresa do código por e-mail', email, [userLine(await user(email.account.tenantId, 'Manager', `gestor171d.${lot.id}`, true), 'perfil Gestor')], { for: ['CF-04'] });
      noteOwner(lot, 'Empresa do código errado na ativação', await owner(lot, 'mfa171e'), [], { for: ['CE-01'] });
      noteOwner(lot, 'Empresa do código errado no login', await owner(lot, 'mfa171f', true), [], { for: ['CE-02'] });
      noteOwner(lot, 'Empresa dos códigos errados seguidos', await owner(lot, 'mfa171g', true), ['a conta fica travada 15 minutos'], { for: ['CE-03'] });
      const off = await owner(lot, 'mfa171h', true);
      noteOwner(lot, 'Empresa da desativação', off, [userLine(await user(off.account.tenantId, 'Manager', `gestor171h.${lot.id}`, true), 'perfil Gestor')], { for: ['CE-05'] });
      noteOwnCompany(lot, 'Empresa do Dono fora do prazo', await lateOwner(lot, 'mfa171i'), ['Dono criado há 8 dias, sem verificação em duas etapas'], { for: ['CE-06'] });
      noteOwner(lot, 'Empresa do Dono dentro do prazo', await owner(lot, 'mfa171j'), ['Dono criado hoje: faltam 7 dias para o app ser obrigatório'], { for: ['CE-06'] });
    },
  },
  {
    flow: '17.2',
    summary: '11 empresas próprias, cada uma do seu cenário, com o Dono já com o app autenticador (uma com o Dono sem o app, recém-criado) e, em 2 delas, também um Gestor (com o app numa, sem na outra); em 6 delas a carga já marcou dispositivos confiáveis de outros navegadores (1, 2, 1, 5, um do Dono e um do Gestor, e 1 do Dono); 2 operadores do painel "Ativo" com o segredo do app e o acesso do Super Admin.',
    run: async (lot) => {
      noteOwner(lot, 'Empresa do primeiro dispositivo confiável', await owner(lot, 'disp172a', true), ['nenhum dispositivo confiável: marque o navegador no CF-01 e entre de novo no CF-02'], { for: ['CF-01', 'CF-02'] });
      const one = await owner(lot, 'disp172b', true);
      const two = await owner(lot, 'disp172c', true);
      noteOwner(lot, 'Empresa recém-criada', await owner(lot, 'disp172d'), ['nunca marcou dispositivo'], { for: ['CE-01'] });
      noteOwner(lot, 'Empresa do login sem marcar a caixa', await owner(lot, 'disp172e', true), ['nenhum dispositivo confiável'], { for: ['CE-02'] });
      noteOwner(lot, 'Empresa da senha redefinida', await owner(lot, 'disp172j', true), ['nenhum dispositivo confiável: marque o navegador antes de redefinir a senha'], { for: ['CF-05'] });
      noteOwner(lot, 'Empresa da verificação aberta antes da senha nova', await owner(lot, 'disp172k', true), ['nenhum dispositivo confiável'], { for: ['CE-07'] });
      const other = await owner(lot, 'disp172f', true);
      const five = await owner(lot, 'disp172g', true);
      const term = await owner(lot, 'disp172h', true);
      const termManager = await user(term.account.tenantId, 'Manager', `gestor172h.${lot.id}`, true);
      const split = await owner(lot, 'disp172i', true);
      const splitManager = await user(split.account.tenantId, 'Manager', `gestor172i.${lot.id}`);
      // Cada conta espera um período novo do app por dispositivo: em paralelo, a carga espera só a de 5.
      await Promise.all([
        trustDevices(one.account, one.mfa!, 1),
        trustDevices(two.account, two.mfa!, 2),
        trustDevices(other.account, other.mfa!, 1),
        trustDevices(five.account, five.mfa!, 5),
        trustDevices(term.account, term.mfa!, 1).then(() => trustDevices(termManager, termManager.mfa!, 1)),
        trustDevices(split.account, split.mfa!, 1),
      ]);
      const devices = (n: number) => `${n} dispositivo${n > 1 ? 's' : ''} confiáve${n > 1 ? 'is' : 'l'} de outro navegador (Chrome), marcado${n > 1 ? 's' : ''} pela carga`;
      noteOwner(lot, 'Empresa da revogação de um dispositivo', one, [devices(1)], { for: ['CF-03'] });
      noteOwner(lot, 'Empresa da revogação de todos os outros', two, [devices(2)], { for: ['CF-04'] });
      noteOwner(lot, 'Empresa do outro navegador', other, [devices(1)], { for: ['CE-03'] });
      noteOwner(lot, 'Empresa dos seis dispositivos', five, [devices(5)], { for: ['CE-04'] });
      noteOwner(lot, 'Empresa do prazo da confiança', term, [`Dono: ${devices(1)}`, `${userLine(termManager, 'perfil Gestor')} · ${devices(1)}`], { for: ['CE-05'] });
      noteOwner(lot, 'Empresa dos dispositivos de cada um', split, [`Dono: ${devices(1)}`, userLine(splitManager, 'perfil Gestor, sem dispositivo')], { for: ['CE-06'] });
      lot.note('Operador do código aberto antes da senha nova', operatorLine(await activeOperator(lot, 'aberta172')), { for: ['CE-08'] });
      lot.note('Operador bloqueado durante o login', operatorLine(await activeOperator(lot, 'bloqueia172')), { for: ['CE-09'] });
      noteSuperAdmin(lot, { for: ['CE-09'] });
    },
  },
  {
    flow: '17.3',
    summary: '13 empresas próprias, cada uma do seu cenário: 6 com o Dono sem verificação em duas etapas, 5 com o Dono já com o app autenticador (2 com os códigos de recuperação) e 2 com um Gestor e um orçamento enviado cujo PDF o Gestor já baixou até o limite da hora; e o acesso do Super Admin, para o evento do limite.',
    run: async (lot) => {
      noteOwner(lot, 'Empresa da troca de plano', await owner(lot, 'step173a'), [], { for: ['CF-01'] });
      noteOwner(lot, 'Empresa da troca de plano com o app', await owner(lot, 'step173b', true), [], { for: ['CF-01'] });
      noteOwner(lot, 'Empresa dos códigos novos', await owner(lot, 'step173c', true), ['gere os códigos no CF-02 e de novo no CF-04'], { for: ['CF-02', 'CF-04'] });
      noteOwner(lot, 'Empresa da confirmação com código de recuperação', await owner(lot, 'step173d', true), [], { for: ['CF-03'] }, true);
      for (const [i, [tag, scenario]] of ([['step173e', 'CF-05'], ['step173f', 'CE-07']] as const).entries()) {
        const { account, api } = await ownCompany(lot, tag);
        try {
          const budget = await sentBudgetIn(lot, api, `${tag}cli`);
          const manager = await user(account.tenantId, 'Manager', `gestor${tag}.${lot.id}`);
          await exhaustPdfDownloads(manager, budget.id);
          noteOwnCompany(lot, `Empresa do limite de downloads (${scenario})`, account, [`Gestor: ${userLine(manager)}`, `orçamento enviado de ${budget.clientName} em Orçamentos → Lista`, 'o Gestor já baixou o PDF dele até o limite da hora na carga'], { for: [['CF-05'], ['CE-07']][i] });
        } finally {
          await api.dispose();
        }
      }
      noteOwner(lot, 'Empresa da senha errada', await owner(lot, 'step173g'), [], { for: ['CE-01'] });
      noteOwner(lot, 'Empresa da confirmação vazia', await owner(lot, 'step173h'), [], { for: ['CE-02'] });
      noteOwner(lot, 'Empresa da desistência', await owner(lot, 'step173i'), [], { for: ['CE-03'] });
      noteOwner(lot, 'Empresa do código errado ou repetido', await owner(lot, 'step173j', true), [], { for: ['CE-04'] });
      noteOwner(lot, 'Empresa do código de recuperação errado', await owner(lot, 'step173k', true), [], { for: ['CE-05'] }, true);
      noteOwner(lot, 'Empresa das cinco confirmações erradas', await owner(lot, 'step173l'), ['a sessão é encerrada no fim'], { for: ['CE-06'] });
      noteOwner(lot, 'Empresa da confirmação no login travado', await owner(lot, 'step173m'), ['trave o login dela em outro navegador'], { for: ['CE-08'] });
      noteSuperAdmin(lot, { for: ['CF-05'] });
    },
  },
  {
    flow: '17.4',
    summary: '2 empresas próprias (uma para o histórico do Dono, uma com 2 falhas de login já registradas), 4 Gestores novos na empresa do lote, cada um do seu cenário, a outra empresa da massa e o acesso do Super Admin.',
    run: async (lot) => {
      noteOwner(lot, 'Empresa do histórico de acesso', await owner(lot, 'susp174a'), ['os eventos do CF-01 e do CF-02 são filtrados no CF-04'], { for: ['CF-01', 'CF-02', 'CF-04'] });
      const tenant = lot.company.tenantId;
      lot.note('Gestor do navegador novo', userLine(await user(tenant, 'Manager', `novo174.${lot.id}`)), { for: ['CF-03'] });
      lot.note('Gestor das senhas erradas', userLine(await user(tenant, 'Manager', `trava174.${lot.id}`), 'travado no CE-01 e de novo no CE-06'), { for: ['CE-01', 'CE-06'] });
      lot.note('Gestor da conta que existe', userLine(await user(tenant, 'Manager', `existe174.${lot.id}`)), { for: ['CE-02'] });
      lot.note('Gestor sem eventos graves', userLine(await user(tenant, 'Manager', `filtro174.${lot.id}`)), { for: ['CE-05'] });
      const failed = await owner(lot, 'susp174b');
      await wrongLogins(failed.account.email, 2);
      noteOwner(lot, 'Empresa com falhas de login', failed, ['2 tentativas com a senha errada já registradas'], { for: ['CE-03'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-03'] });
      noteSuperAdmin(lot, { for: ['CE-04'] });
    },
  },
  {
    flow: '17.5',
    summary: '14 empresas próprias, cada uma do seu cenário (o Dono dentro do prazo, um Dono criado há 8 dias, 2 pares com e sem locação de equipamentos, uma com um colaborador do Portal com o app autenticador e 2 com links de nova senha), um convite em aberto, a senha comum para tentar e o acesso do Super Admin.',
    run: async (lot) => {
      noteOwner(lot, 'Empresa das três abas', await owner(lot, 'sess175a'), [], { for: ['CF-01'] });
      noteOwner(lot, 'Empresa do "Lembrar-me"', await owner(lot, 'sess175b'), [], { for: ['CF-02'] });
      noteOwner(lot, 'Empresa do "Sair"', await owner(lot, 'sess175c'), [], { for: ['CF-03'] });
      noteOwnCompany(lot, 'Empresa do Dono fora do prazo', await lateOwner(lot, 'sess175d'), ['Dono criado há 8 dias, sem verificação em duas etapas'], { for: ['CF-04'] });
      noteOwner(lot, 'Empresa do Dono dentro do prazo', await owner(lot, 'sess175e'), ['Dono criado hoje'], { for: ['CF-04'] });
      noteOwner(lot, 'Empresa da conta travada', await owner(lot, 'sess175f'), ['a conta fica travada 15 minutos'], { for: ['CE-01'] });
      noteSuperAdmin(lot, { for: ['CE-01', 'CE-05'] });
      noteOwner(lot, 'Empresa do e-mail já cadastrado', await owner(lot, 'sess175g'), ['use o e-mail do Dono no cadastro'], { for: ['CE-02'] });
      const weak = await owner(lot, 'sess175h');
      noteOwner(lot, 'Empresa da senha comum', weak, [`link de nova senha: ${await resetLink(lot, weak.account.email)}`], { for: ['CE-03'] });
      const [invite] = await invitations(lot, 'convite175', ['Pending']);
      lot.note('Convite em aberto (senha comum)', `para ${invite!.email} · link do convite: ${invite!.link}`, { for: ['CE-03'] });
      lot.note('Senha comum', `${COMMON_PASSWORD} (cumpre tamanho, letra e número, mas está na lista de senhas fáceis)`, { for: ['CE-03'] });
      const reset = await owner(lot, 'sess175i');
      const older = await resetLink(lot, reset.account.email);
      const newer = await resetLink(lot, reset.account.email);
      noteOwner(lot, 'Empresa dos dois links de nova senha', reset, [`PRIMEIRO link: ${older}`, `SEGUNDO link: ${newer}`], { for: ['CE-04'] });
      for (const [i, [tag, scenario]] of ([['sess175j', 'CE-05'], ['sess175l', 'CE-08']] as const).entries()) {
        const a = await owner(lot, `${tag}a`);
        enableFeatureFlagDirect(a.account.tenantId, 'feature_equipment_rental');
        noteOwner(lot, `Empresa A, com locação de equipamentos (${scenario})`, a, [], { for: [['CE-05'], ['CE-08']][i] });
        noteOwner(lot, `Empresa B, sem locação de equipamentos (${scenario})`, await owner(lot, `${tag}b`), [], { for: [['CE-05'], ['CE-08']][i] });
      }
      const { account, api } = await ownCompany(lot, 'sess175m');
      const [p] = randomPeople(lot.rng, lot.id, 1, 'portal175');
      const collaborator = await apiCreateCollaborator(api, { name: p!.name, email: p!.email, phone: p!.phone }).finally(() => api.dispose());
      const portal = seedCollaboratorPortalUserDirect({ tenantId: account.tenantId, collaboratorId: collaborator.id, emailPrefix: `portal175.${lot.id}` });
      const portalMfa = await enrollMfa(portal);
      noteOwnCompany(lot, 'Empresa do link de acesso por e-mail', account, [`colaborador do Portal ${p!.name}: e-mail ${portal.email} · senha ${portal.password} · ${mfaLine(portalMfa)}`], { for: ['CE-06'] });
    },
  },
  {
    flow: '17.6',
    summary: 'Na empresa do lote, cada registro do seu cenário: 1 orçamento em rascunho, 1 festa aceita com o link do formulário, 4 eventos abertos ao público (3 com link de venda, 2 deles com um pedido fiado, e 1 sem link, com um pedido fiado), 3 festas com o link do formulário (cancelada, excluída e com o prazo vencido) e um e-mail novo para o cadastro.',
    run: async (lot) => {
      const client = await ownClient(lot, 'rascunho176');
      const [activity] = await activities(lot);
      const draftDate = lot.freeDay(dayPlus(44 + lot.rng.int(0, 3)));
      const draft = await apiCreateBudget(lot.api, { clientId: client.id, activityIds: [activity!.id], eventDate: draftDate, childrenCount: 12, eventLocation: lot.rng.pick(VENUES) });
      lot.note(`Orçamento em rascunho de ${client.name}`, `festa em ${brDate(draftDate)} · ${lot.frontUrl}/app/budgets/${draft.id}`, { for: ['CF-01'] });
      const form = await formEvent(lot, 'cpf176', 47);
      lot.note(`Festa de ${form.clientName}`, `${brDate(form.date)} · CPF no cadastro ${form.cpf} · link do formulário: ${form.formUrl}`, { for: ['CF-02'] });
      const sale = await ticketEvent(lot, 'Tarde do pedido 17.6', 21, {});
      lot.note(`Evento público: ${sale.title}`, ticketLine(sale), { for: ['CF-03'] });
      const charge = await ticketEvent(lot, 'Festival do fiado 17.6', 28, { fiado: `Responsável fiado ${lot.id}` });
      lot.note(`Evento público com fiado: ${charge.title}`, ticketLine(charge, `Responsável fiado ${lot.id}`), { for: ['CF-04'] });
      const old = await ticketEvent(lot, 'Gincana do link antigo 17.6', 35, { fiado: `Responsável antigo ${lot.id}` });
      lot.note(`Evento público do link antigo: ${old.title}`, `${ticketLine(old, `Responsável antigo ${lot.id}`)} (o código curto dele está na aba "Ingressos")`, { for: ['CE-04'] });
      const noLink = await ticketEvent(lot, 'Circo sem link 17.6', 42, { link: false, fiado: `Responsável sem link ${lot.id}` });
      lot.note(`Evento público sem link de venda: ${noLink.title}`, ticketLine(noLink, `Responsável sem link ${lot.id}`), { for: ['CE-05'] });
      const states: Array<[string, (id: string) => Promise<void>]> = [
        ['cancelada', (id) => apiCancelEvent(lot.api, id, 'Cliente desistiu da festa')],
        ['excluída', async (id) => softDeleteEventDirect(id)],
        ['com o prazo do formulário vencido', async (id) => expireEventFormLinkDirect(id)],
      ];
      for (const [i, [label, apply]] of states.entries()) {
        const e = await formEvent(lot, `invalido176${i + 1}`, 55 + i * 7);
        await apply(e.id);
        lot.note(`Festa ${label} de ${e.clientName}`, `link do formulário gerado antes: ${e.formUrl}`, { for: ['CE-01'] });
      }
      const [signup] = randomPeople(lot.rng, lot.id, 1, 'cadastro176');
      lot.note('E-mail novo para o cadastro', `${signup!.email} · nome da empresa: <a href=https://x>boleto</a>`, { for: ['CE-06'] });
    },
  },
  {
    flow: '17.7',
    summary: 'Na empresa do lote, cada registro do seu cenário: 2 pares de cliente pessoa física com CPF e cliente empresa com CNPJ, 3 orçamentos enviados a clientes empresa, 2 festas aceitas com o link do formulário (uma já com CPF e restrições preenchidos) e um cliente com o mesmo CPF de um cliente da outra empresa da massa.',
    run: async (lot) => {
      const pair = async (tag: string): Promise<string> => {
        const pf = await ownClient(lot, `${tag}pf`);
        const cnpj = randomCnpj(lot.rng);
        const pj = `${lot.rng.pick(['Buffet', 'Colégio', 'Clube'])} ${tag} ${lot.id}`;
        await apiCreateClient(lot.api, { type: 'PJ', name: pj, document: cnpj, phone: randomMobile(lot.rng), email: `${tag}.pj.${lot.id}@massa.test` });
        return `pessoa física ${pf.name}, CPF ${pf.cpf} · empresa ${pj}, CNPJ ${cnpj}`;
      };
      lot.note('Clientes da busca por documento completo', await pair('busca177'), { for: ['CF-01'] });
      lot.note('Clientes da busca por trecho', await pair('trecho177'), { for: ['CE-02'] });
      const [activity] = await activities(lot);
      const pjBudget = async (tag: string, day: number): Promise<string> => {
        const name = `Escola ${tag} ${lot.id}`;
        const client = await apiCreateClient(lot.api, { type: 'PJ', name, document: randomCnpj(lot.rng), phone: randomMobile(lot.rng), email: `${tag}.${lot.id}@massa.test` });
        const date = lot.freeDay(dayPlus(day + lot.rng.int(0, 3)));
        const budget = await apiCreateBudget(lot.api, { clientId: client.id, activityIds: [activity!.id], eventDate: date, childrenCount: 20, eventLocation: lot.rng.pick(VENUES) });
        return `${name} · festa em ${brDate(date)} · link do cliente: ${frontLink(lot, (await apiSendBudget(lot.api, budget.id)).publicUrl)}`;
      };
      lot.note('Orçamento enviado a cliente empresa 1', await pjBudget('aceite177a', 61), { for: ['CF-02'] });
      lot.note('Orçamento enviado a cliente empresa 2', await pjBudget('aceite177b', 68), { for: ['CF-02'] });
      lot.note('Orçamento enviado a cliente empresa 3', await pjBudget('aceite177c', 75), { for: ['CE-01'] });
      const empty = await formEvent(lot, 'form177a', 82);
      lot.note(`Festa de ${empty.clientName} (formulário em branco)`, `${brDate(empty.date)} · link do formulário: ${empty.formUrl}`, { for: ['CF-03'] });
      const filled = await formEvent(lot, 'form177b', 89);
      const publicApi = await createPublicApiContext();
      try {
        await assertOk(
          await publicApi.put(`/api/public/events/${filled.token}/form`, { data: { clientFullName: filled.clientName, clientCpf: filled.cpf, restrictions: 'Alergia a amendoim e lactose', isConfirmed: false } }),
          'PUT /api/public/events/{token}/form (massa 17.7)',
        );
      } finally {
        await publicApi.dispose();
      }
      lot.note(`Festa de ${filled.clientName} (formulário já com CPF e restrições)`, `${brDate(filled.date)} · CPF gravado ${filled.cpf} · restrições "Alergia a amendoim e lactose" · link do formulário: ${filled.formUrl}`, { for: ['CE-03'] });
      const mine = await ownClient(lot, 'cpf177');
      const other = await otherCompanyWithData(lot);
      const otherName = `${randomPeople(lot.rng, lot.id, 1, 'cpf177b')[0]!.name} (outra empresa)`;
      const otherApi = await extraCompanyApi(other);
      try {
        await apiCreateClient(otherApi, { name: otherName, document: mine.cpf, phone: randomMobile(lot.rng), email: `cpf177b.${lot.id}@massa.test` });
      } finally {
        await otherApi.dispose();
      }
      lot.note('Mesmo CPF nas duas empresas', `CPF ${mine.cpf} · na empresa do lote: ${mine.name} · na outra empresa da massa: ${otherName}`, { for: ['CE-04'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-04'] });
    },
  },
  {
    flow: '17.8',
    summary: '3 eventos abertos ao público na empresa do lote, cada um do seu cenário (um com 3 tipos de ingresso), uma empresa própria com a página de contato publicada e os arquivos para anexar ao relato de problema (11 imagens e um texto com final .png).',
    run: async (lot) => {
      const twenty = await ticketEvent(lot, 'Colônia dos 20 ingressos 17.8', 49, {});
      lot.note(`Evento público dos 20 ingressos: ${twenty.title}`, ticketLine(twenty), { for: ['CF-01'] });
      const caps = await ticketEvent(lot, 'Festa junina dos três tipos 17.8', 56, { types: ['Tipo A', 'Tipo B', 'Tipo C'] });
      lot.note(`Evento público dos três tipos: ${caps.title}`, ticketLine(caps), { for: ['CE-01'] });
      const phone = await ticketEvent(lot, 'Parque do mesmo telefone 17.8', 63, {});
      lot.note(`Evento público do mesmo telefone: ${phone.title}`, `${ticketLine(phone)} · nenhum pedido ainda`, { for: ['CE-02'] });
      const leads = await owner(lot, 'contato178');
      enableFeatureFlagDirect(leads.account.tenantId, 'feature_leads');
      const slug = setTenantSubdomainDirect(leads.account.tenantId, `contato-${lot.id}`);
      noteOwner(lot, 'Empresa da página de contato', leads, [`página de contato: ${lot.frontUrl}/leads/by-slug/${slug}`], { for: ['CF-02'] });
      const images = Array.from({ length: 11 }, (_, i) => lotFile(lot, `17-8-imagem-${String(i + 1).padStart(2, '0')}.png`, pngBytes({ width: 16 + i, height: 16 })));
      lot.note('Imagens para anexar', `11 arquivos PNG de verdade: ${images[0]} até ${images[10]}`, { for: ['CE-04'] });
      lot.note('Texto com final .png', lotFile(lot, '17-8-texto-renomeado.png', 'Isto é um texto, não uma imagem.'), { for: ['CE-04'] });
    },
  },
  {
    flow: '17.9',
    summary: '5 empresas próprias, cada uma do seu cenário (uma com o parceiro "=1+1" e a festa de valor em aberto negativo, uma com o contrato, o aditivo, o modelo em rascunho e um orçamento enviado com contrato no aceite, uma para o pedido de contratação de plano, uma com marcação no nome que já trocou a conta da agenda Google pelo simulador e uma com a IA de mentira armada com respostas hostis e uma cláusula hostil gravada pela API) e o arquivo com o trecho para colar.',
    run: async (lot) => {
      const html = '<p>Colado</p><p><img src="x" onerror="document.title=\'comando executado\'"></p>';
      lot.note('Arquivo com o trecho para colar', `${lotFile(lot, '17-9-trecho-para-colar.html', html)} · abra no navegador, selecione tudo (Ctrl+A) e copie`, { for: ['CF-01'] });
      const { account: csv, api: csvApi } = await ownCompany(lot, 'csv179');
      try {
        const partner = await csvApi.post('/api/clients', { data: { type: 'PJ', name: '=1+1', phone: randomMobile(lot.rng), isPartner: true, partnerCategory: 'Buffet' } });
        await assertOk(partner, 'POST parceiro "=1+1" (massa 17.9)');
        const partnerId = (await readJson<{ id: string }>(partner)).id;
        const eventDate = dayPlus(40);
        const { eventId } = await setupAcceptedEvent(csvApi, { clientId: partnerId, budget: { eventDate, eventLocation: lot.rng.pick(VENUES), partnerSale: { endCustomerName: '=1+1' } } });
        const extra = await csvApi.post(`/api/events/${eventId}/pricing-items`, {
          data: { sourceType: 'Custom', sourceId: null, description: 'Ajuste da massa', quantity: 1, unit: 'un', unitPrice: 150, discountAmount: 0, additionalAmount: 0, notes: null },
        });
        await assertOk(extra, 'POST pricing item de 150 (massa 17.9)');
        const { eventTotal } = await apiGetPaymentSummary(csvApi, eventId);
        await apiRegisterPayment(csvApi, eventId, { amount: eventTotal, method: 'Pix' });
        await assertOk(await csvApi.delete(`/api/events/${eventId}/pricing-items/${(await readJson<{ id: string }>(extra)).id}`), 'DELETE pricing item (massa 17.9)');
        const reduced = (await apiGetPaymentSummary(csvApi, eventId)).eventTotal;
        await apiCreatePaymentPlan(csvApi, eventId, [{ order: 1, label: 'Parcela única', expectedAmount: reduced, dueDate: dayPlus(20) }]);
        noteOwnCompany(lot, 'Empresa do parceiro "=1+1"', csv, [`festa em ${brDate(eventDate)}, paga por inteiro e depois R$ 150,00 mais barata: em aberto -150,00`], { for: ['CF-02'] });
      } finally {
        await csvApi.dispose();
      }
      const { account: pdf, api: pdfApi } = await ownCompany(lot, 'pdf179');
      try {
        enableFeatureFlagDirect(pdf.tenantId, 'feature_digital_signature');
        const draft = await setupDraftContract(pdfApi, pdf.tenantId, contractTemplateName(`${lot.id}pdf179`));
        const formalized = await setupFormalizedContract(pdfApi, pdf.tenantId, contractTemplateName(`${lot.id}pdf179`));
        await assertOk(await pdfApi.post(`/api/contracts/${formalized.contractId}/addendums`, { data: { reason: 'Acréscimo da massa', priceDelta: 150 } }), 'POST addendum (massa 17.9)');
        await apiSetSettingParameter(pdfApi, 'CONTRACT_AT_ACCEPTANCE', 'true');
        const category = await pdfApi.post('/api/event-categories', { data: { name: `Aniversário com contrato ${lot.id}`, group: 'Festa' } });
        await assertOk(category, 'POST /api/event-categories (massa 17.9)');
        const categoryId = (await readJson<{ id: string }>(category)).id;
        await assertOk(await pdfApi.put(`/api/contract-templates/${draft.templateId}/default-categories`, { data: { categoryIds: [categoryId] } }), 'PUT default-categories (massa 17.9)');
        const budget = await sentBudgetIn(lot, pdfApi, 'pdf179cli', { eventCategoryId: categoryId });
        noteOwnCompany(
          lot,
          'Empresa das prévias de PDF',
          pdf,
          [
            `festa com contrato formalizado e aditivo: ${lot.frontUrl}/app/events/${formalized.eventId}`,
            `modelo de contrato em rascunho: ${lot.frontUrl}/app/contract-templates/${draft.templateId}`,
            `orçamento enviado de ${budget.clientName} (contrato no aceite): link do cliente ${budget.url}`,
          ],
          { for: ['CF-03'] },
        );
      } finally {
        await pdfApi.dispose();
      }
      noteOwner(lot, 'Empresa do pedido de contratação', await owner(lot, 'plano179'), [], { for: ['CE-01'] });
      // A troca da conta do Google pelo simulador, como o spec 17.9 E105: o e-mail ao Dono já está na caixa de mentira.
      const [boss] = randomPeople(lot.rng, lot.id, 1, 'agenda179');
      const anon = await createApiContext();
      const named = await signupAndConfirm(anon, { companyName: `Recreação <b>Alegria</b> ${lot.id}`, adminName: boss!.name, adminEmail: boss!.email, adminPassword: LOT_PASSWORD }).finally(() => anon.dispose());
      const calendar: SeededAccount = { name: `Recreação <b>Alegria</b> ${lot.id}`, email: boss!.email, password: LOT_PASSWORD, tenantId: named.tenantId };
      const calendarApi = await extraCompanyApi(calendar);
      const [first, second] = [`agenda-a.${lot.id}@example.com`, `agenda-b.${lot.id}@example.com`];
      try {
        await apiConnectGoogleCalendar(calendarApi, LOT_PASSWORD, { email: first });
        await assertOk(await calendarApi.post('/api/calendar/google/disconnect', { data: { deleteRemoteCalendar: false } }), 'POST /api/calendar/google/disconnect (massa 17.9)');
        await apiConnectGoogleCalendar(calendarApi, LOT_PASSWORD, { email: second });
      } finally {
        await calendarApi.dispose();
      }
      noteOwnCompany(lot, 'Empresa do nome com marcação', calendar, [`a carga conectou a agenda Google ${first}, desconectou e conectou ${second}: o e-mail da troca está na caixa de mentira, no endereço do Dono`], { for: ['CE-02'] });
      // A IA hostil pelo simulador e a cláusula hostil gravada pela API, como o spec 17.9 E103 e E104.
      const { account: ai, api: aiApi } = await ownCompany(lot, 'ia179');
      try {
        enableFeatureFlagDirect(ai.tenantId, 'feature_ai');
        await apiSetAiFeature(aiApi, 'ai_generate_clause', true);
        const pill = (key: string) => `<span class="var-pill" data-var="${key}">{${key}}</span>`;
        await fakeOpenAi.scriptNext(`GEN-${lot.id}`, JSON.stringify({ bodyHtml: `<p>Cancelamento ${lot.id} <img src=x onerror="document.title='comando executado'"><script>alert(1)</script>${pill('evento.data')}</p>`, bodyPlain: `Cancelamento ${lot.id}`, suggestedTitle: 'Do cancelamento', suggestedCategory: 'Geral' }));
        await fakeOpenAi.scriptNext(`DEEP-${lot.id}`, JSON.stringify({ bodyHtml: `${'<div>'.repeat(5000)}fundo${'</div>'.repeat(5000)}`, bodyPlain: 'fundo', suggestedTitle: 'Fundo', suggestedCategory: 'Geral' }));
        const clause = await aiApi.post('/api/clauses', {
          data: { title: `Corpo ${lot.id}`, category: 'Geral', applicableTo: 1, isRequired: false, suggestedOrder: 1, bodyHtml: `<p>Corpo ${lot.id} <img src=x onerror="document.title='comando executado'"><script>document.title='comando executado'</script>${pill('cliente.nome')}</p>`, bodyPlain: `Corpo ${lot.id} {cliente.nome}` },
        });
        await assertOk(clause, 'POST /api/clauses (massa 17.9)');
        const clauseId = (await readJson<{ id: string }>(clause)).id;
        noteOwnCompany(
          lot,
          'Empresa da IA e da cláusula hostis',
          ai,
          [`a IA de mentira devolve uma cláusula com comando escondido ao pedido que contém GEN-${lot.id} e uma estrutura absurda ao que contém DEEP-${lot.id}`, `cláusula "Corpo ${lot.id}", gravada pela API com o mesmo comando escondido: ${lot.frontUrl}/app/clauses/${clauseId}`],
          { for: ['CE-03', 'CE-04'] },
        );
      } finally {
        await aiApi.dispose();
      }
    },
  },
  {
    flow: '17.10',
    summary: '10 empresas próprias com o WhatsApp conectado num número só delas, cada uma do seu cenário (o Dono com o WhatsApp já vinculado, o colaborador que trocou de telefone e vinculou de novo, a cota do dia esgotada e a cota livre, um contato que pediu para não receber, 2 com códigos de vínculo errados de um número, 2 que receberam mensagens no mesmo pacote), o acesso do Super Admin e, na empresa do lote, 2 colaboradores ativos (um com acesso ao Portal).',
    run: async (lot) => {
      const send = await waCompany(lot, 'envio1710', [{ name: 'envio1710' }]);
      try {
        const chat = await inbound(lot, send, 'Oi! Queria saber da minha festa.');
        noteOwnCompany(lot, 'Empresa do envio dentro da cota', send.account, [waLine(send), templateLine(send), `conversa com ${chat.phone}: ${chat.url}`], { for: ['CF-01'] });
      } finally {
        await send.api.dispose();
      }
      const link = await waCompany(lot, 'vinculo1710');
      const managerPhone = toE164Br(randomMobile(lot.rng));
      try {
        await receiveInbound(link.phoneNumberId, managerPhone, `vincular ${await linkCode(link.api)}`);
        await waitLinked(link.api);
      } finally {
        await link.api.dispose();
      }
      const d = digitsOf(managerPhone);
      noteOwnCompany(lot, 'Empresa do vínculo do gestor', link.account, [waLine(link), `o Dono vinculou o WhatsApp ${managerPhone} na carga (na tela: +55 (${d.slice(2, 4)}) ****-${d.slice(-4)})`], { for: ['CF-02'] });
      const assistant = await waCompany(lot, 'assist1710');
      try {
        await assertOk(
          await assistant.api.put('/api/collaborator-assistant/whatsapp-config', { data: { enabled: true, requirePhoneVerification: true, whatsappCommissionsEnabled: true, whatsappLeaderPhoneEnabled: true } }),
          'PUT /api/collaborator-assistant/whatsapp-config (massa 17.10)',
        );
        const [p] = randomPeople(lot.rng, lot.id, 1, 'colab1710');
        const collaborator = await apiCreateCollaborator(assistant.api, { name: p!.name, email: p!.email, phone: p!.phone });
        const portal = seedCollaboratorPortalUserDirect({ tenantId: assistant.account.tenantId, collaboratorId: collaborator.id, emailPrefix: `colab1710.${lot.id}` });
        const newPhone = toE164Br(randomMobile(lot.rng));
        const portalApi = await extraCompanyApi(portal);
        try {
          const code = await portalApi.post('/api/portal/whatsapp-link-code');
          await assertOk(code, 'POST /api/portal/whatsapp-link-code (massa 17.10)');
          const since = new Date().toISOString();
          await receiveInbound(assistant.phoneNumberId, toE164Br(p!.phone), `vincular ${(await readJson<{ code: string }>(code)).code}`);
          await waitReply(toE164Br(p!.phone), since, 'vinculado');
          // A troca do telefone no Portal e as mensagens do número novo, como o spec 17.10 E135.
          const profile = await readJson<{ address: Record<string, unknown> | null }>(await portalApi.get('/api/portal/profile'));
          await assertOk(await portalApi.put('/api/portal/profile', { data: { phone: digitsOf(newPhone).slice(2), address: profile.address } }), 'PUT /api/portal/profile (massa 17.10)');
          await say(assistant.phoneNumberId, newPhone, 'oi', 'vincule seu WhatsApp');
          const older = await readJson<{ code: string }>(await portalApi.post('/api/portal/whatsapp-link-code'));
          const newer = await readJson<{ code: string }>(await portalApi.post('/api/portal/whatsapp-link-code'));
          await say(assistant.phoneNumberId, newPhone, `vincular ${older.code}`, 'Código inválido');
          await say(assistant.phoneNumberId, newPhone, `vincular ${newer.code}`, 'vinculado');
        } finally {
          await portalApi.dispose();
        }
        noteOwnCompany(
          lot,
          'Empresa do assistente do colaborador',
          assistant.account,
          [waLine(assistant), `colaborador ${p!.name}, vinculado primeiro pelo WhatsApp ${toE164Br(p!.phone)} · Portal: ${portal.email} · senha ${portal.password}`, `a carga trocou o telefone no perfil para ${newPhone}, mandou "oi" dele, emitiu dois códigos e mandou "vincular" com o primeiro e depois com o segundo`],
          { for: ['CF-03'] },
        );
      } finally {
        await assistant.api.dispose();
      }
      for (const [tag, label, quotaFull] of [['cota1710', 'Empresa da cota esgotada', true], ['livre1710', 'Empresa com a cota livre', false]] as const) {
        const wa = await waCompany(lot, tag, [{ name: tag }]);
        try {
          const chat = await inbound(lot, wa, 'Oi, quero orçar uma festa.');
          if (quotaFull) {
            const { limit } = await readJson<{ limit: number }>(await wa.api.get('/api/whatsapp/outbound/quota'));
            seedOutboundDispatchesDirect({ tenantId: wa.account.tenantId, conversationId: chat.id, templateId: wa.templates[0]!.id, toPhone: chat.phone, count: limit });
          }
          noteOwnCompany(lot, label, wa.account, [waLine(wa), templateLine(wa), quotaFull ? 'os envios do dia já esgotados' : 'nenhum envio hoje', `conversa: ${chat.url}`], { for: ['CE-01'] });
        } finally {
          await wa.api.dispose();
        }
      }
      const optOut = await waCompany(lot, 'naoquer1710', [{ name: 'naoquer1710' }]);
      try {
        const phoneOut = toE164Br(randomMobile(lot.rng));
        await apiCreateContactIdentity(optOut.api, { displayName: `Contato que não quer ${lot.id}`, whatsappPhones: [phoneOut], consentStatus: 'OptOut' });
        const chat = await inbound(lot, optOut, 'Por favor, não me mandem mais mensagens.', phoneOut);
        noteOwnCompany(lot, 'Empresa do contato que não quer receber', optOut.account, [waLine(optOut), templateLine(optOut), `contato ${phoneOut} marcado como "não quer receber": ${chat.url}`], { for: ['CE-02'] });
      } finally {
        await optOut.api.dispose();
      }
      for (const [tag, label, ownerToo] of [['adivinha1710', 'Empresa dos códigos de vínculo adivinhados', false], ['outronum1710', 'Empresa do vínculo por outro número', true]] as const) {
        const guess = await waCompany(lot, tag);
        const attacker = toE164Br(randomMobile(lot.rng));
        const ownerPhone = toE164Br(randomMobile(lot.rng));
        try {
          const code = await linkCode(guess.api);
          for (let i = 0; i < 5; i++) await receiveInbound(guess.phoneNumberId, attacker, `vincular ZZ${i}Q${lot.id.slice(-3).toUpperCase()}`);
          await receiveInbound(guess.phoneNumberId, attacker, `vincular ${code}`);
          if (ownerToo) {
            await receiveInbound(guess.phoneNumberId, ownerPhone, `vincular ${code}`);
            await waitLinked(guess.api);
          }
        } finally {
          await guess.api.dispose();
        }
        const did = `o Dono gerou um código de vínculo; o número A ${attacker} mandou 5 códigos inventados e depois o certo`;
        noteOwnCompany(lot, label, guess.account, [waLine(guess), ownerToo ? `${did}; o número B ${ownerPhone} mandou o mesmo código certo` : did], { for: ['CE-03'] });
      }
      noteSuperAdmin(lot, { for: ['CE-03'] });
      const [holder, other] = await ownCollaborators(lot, 'telefone1710', [{}, { portal: true }]);
      lot.note(`Colaborador ativo com telefone: ${holder!.name}`, `telefone ${holder!.phone}`, { for: ['CE-04'] });
      lot.note(`Colaborador do Portal: ${other!.name}`, `Login: ${other!.login!.email} · Senha: ${other!.login!.password}`, { for: ['CE-04'] });
      // Um pacote só da Meta com mensagens para os números de duas empresas, como o spec 17.10 E131.
      const pair = [await waCompany(lot, 'pacotea1710'), await waCompany(lot, 'pacoteb1710')];
      try {
        const phones = pair.map(() => toE164Br(randomMobile(lot.rng)));
        const entry = (wa: WaCompany, i: number) => ({
          id: wa.wabaId,
          changes: [{ field: 'messages', value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '5541999000000', phone_number_id: wa.phoneNumberId },
            contacts: [{ wa_id: digitsOf(phones[i]!), profile: { name: `Contato ${digitsOf(phones[i]!).slice(-4)}` } }],
            messages: [{ from: digitsOf(phones[i]!), id: `wamid.massa_${lot.id}_${i}`, timestamp: Math.floor(Date.now() / 1000).toString(), type: 'text', text: { body: `Mensagem do pacote para a empresa ${'AB'[i]} ${lot.id}` } }],
          } }],
        });
        const hook = await fakeWhatsApp.triggerRawWebhook({ object: 'whatsapp_business_account', entry: pair.map(entry) });
        if (hook.backStatus !== 200) throw new Error(`massa 17.10: o pacote com duas empresas respondeu ${hook.backStatus}: ${hook.backBody}`);
        const urls = await Promise.all(pair.map(async (wa, i) => `${lot.frontUrl}/app/conversations/${await apiConversationIdByPhone(wa.api, phones[i]!)}`));
        noteOwnCompany(lot, 'Empresa A do pacote de duas empresas', pair[0]!.account, [waLine(pair[0]!), `a carga mandou um pacote só com uma mensagem de ${phones[0]} para ela e uma de ${phones[1]} para a Empresa B`, `conversa: ${urls[0]}`], { for: ['CE-05'] });
        noteOwnCompany(lot, 'Empresa B do pacote de duas empresas', pair[1]!.account, [waLine(pair[1]!), `conversa de ${phones[1]}, que chegou no mesmo pacote: ${urls[1]}`], { for: ['CE-05'] });
      } finally {
        await Promise.all(pair.map((wa) => wa.api.dispose()));
      }
    },
  },
  {
    flow: '17.11',
    summary: '12 empresas próprias com o WhatsApp num número e numa conta (WABA) só delas, cada uma do seu cenário (um modelo aprovado e um pausado, 2 conectadas para o modelo novo, uma já desconectada, o modelo aprovado só no catálogo numa e aprovado na outra, o modelo recusado numa, aprovado na outra e recusado e aprovado de novo na terceira, o modelo de orçamento que leva documento, a campanha de aniversário sugerida), uma mensagem pronta com documento cadastrada e aprovada pelo painel e o acesso do Super Admin.',
    run: async (lot) => {
      const sent = await waCompany(lot, 'saida1711', [{ name: 'saida1711' }]);
      try {
        const chat = await inbound(lot, sent, 'Oi! Tudo certo para sábado?');
        noteOwnCompany(lot, 'Empresa A do envio pelo número dela', sent.account, [waLine(sent), templateLine(sent), `conversa: ${chat.url}`], { for: ['CF-01'] });
      } finally {
        await sent.api.dispose();
      }
      const panel = await waCompany(lot, 'painel1711', [{ name: 'painel1711' }, { name: 'pausado1711' }]);
      await panel.api.dispose();
      await templateStatus(panel.wabaId, panel.metaTemplateIds[panel.templates[1]!.id]!, 'PAUSED');
      noteOwnCompany(lot, 'Empresa da situação dos modelos', panel.account, [waLine(panel), templateLine(panel), `a Meta pausou o modelo "${panel.templates[1]!.name}" na carga`], { for: ['CF-02'] });
      noteSuperAdmin(lot, { for: ['CF-03'] });
      for (const n of [1, 2]) {
        const wa = await waCompany(lot, `catalogo1711${n}`);
        await wa.api.dispose();
        noteOwnCompany(lot, `Empresa conectada ${n} do modelo novo`, wa.account, [waLine(wa)], { for: ['CF-03'] });
      }
      // O modelo novo pela API do painel, como o spec 17.11 E147: nasce em Rascunho, onde a
      // tela não mostra "Sincronizar com Meta" (`canSyncApproval`: só em Em aprovação, Aprovado
      // e Rejeitado). A carga grava o id da Meta para o `sync-approval` pela API devolver
      // Aprovado em vez de Em aprovação.
      const docName = `documento_novo1711_${lot.id.toLowerCase()}`;
      const saApi = await seededPanelApi();
      try {
        const created = await saApi.post('/api/super-admin/whatsapp-templates', {
          data: { name: docName, language: 'pt_BR', category: 'Utility', body: 'Olá {{1}}, segue o documento anexo.', variables: [{ key: 'nome', description: 'Nome do cliente', example: 'Ana' }], headerFormat: 'Document' },
        });
        await assertOk(created, 'POST /api/super-admin/whatsapp-templates (massa 17.11)');
        const templateId = (await readJson<{ id: string }>(created)).id;
        setWhatsAppTemplateMetaIdDirect(templateId, `meta_tmpl_${templateId}`);
        const synced = await saApi.post(`/api/super-admin/whatsapp-templates/${templateId}/sync-approval`, {
          headers: { [STEP_UP_HEADER]: await superAdminStepUp(saApi, 'whatsapp_template.sync_approval') },
        });
        await assertOk(synced, 'POST sync-approval (massa 17.11)');
      } finally {
        await saApi.dispose();
      }
      lot.note(`Mensagem pronta com documento: ${docName}`, 'cadastrada no painel com cabeçalho de documento e aprovada na carga; a aprovação a submeteu à WABA de cada "Empresa conectada" do modelo novo', { for: ['CF-03'] });
      const off = await waCompany(lot, 'desliga1711', [{ name: 'desliga1711' }]);
      try {
        const chat = await inbound(lot, off, 'Oi, vocês ainda fazem festa?');
        const [p] = randomPeople(lot.rng, lot.id, 1, 'desliga1711');
        const client = await apiCreateClient(off.api, { name: p!.name, phone: p!.phone, email: p!.email, document: p!.cpf });
        const activity = await apiCreateActivity(off.api);
        const budget = await apiCreateBudget(off.api, { clientId: client.id, activityIds: [activity.id], eventDate: dayPlus(30), eventLocation: lot.rng.pick(VENUES) });
        await assertOk(await off.api.post('/api/conversations/whatsapp/disconnect'), 'POST /api/conversations/whatsapp/disconnect (massa 17.11)');
        noteOwnCompany(lot, 'Empresa B, com o WhatsApp desconectado', off.account, [templateLine(off), `conversa recebida antes de desconectar: ${chat.url}`, `orçamento em rascunho de ${p!.name} (telefone ${p!.phone}): ${lot.frontUrl}/app/budgets/${budget.id}`], { for: ['CE-01'] });
      } finally {
        await off.api.dispose();
      }
      const catalogName = `catalogo1711_${lot.id.toLowerCase()}`;
      const shared = seedApprovedWhatsAppTemplateDirect({ name: catalogName, body: 'Olá! Sua festa está confirmada.' });
      for (const [tag, label, bound] of [['semvinculo1711', 'Empresa C, sem o modelo aprovado nela', false], ['comvinculo1711', 'Outra empresa, com o modelo aprovado nela', true]] as const) {
        const { account, api } = await ownCompany(lot, tag);
        try {
          enableWhatsAppFeaturesDirect(account.tenantId);
          const channel = seedConnectedWhatsappTenantDirect(account.tenantId, bound ? [shared] : [], { businessAccountId: `waba_${tag}_${lot.id.toLowerCase()}` });
          const phone = toE164Br(randomMobile(lot.rng));
          await receiveInbound(channel.phoneNumberId, phone, 'Oi! Quero saber da festa.');
          const id = await apiConversationIdByPhone(api, phone);
          noteOwnCompany(lot, label, account, [`WhatsApp conectado: número ${channel.phoneNumberId}`, `modelo "${catalogName}" ${bound ? 'aprovado nesta empresa' : 'aprovado só no catálogo'}`, `conversa: ${lot.frontUrl}/app/conversations/${id}`], { for: ['CE-02'] });
        } finally {
          await api.dispose();
        }
      }
      const refusedName = `recusa1711_${lot.id.toLowerCase()}`;
      const refused = seedApprovedWhatsAppTemplateDirect({ name: refusedName, body: 'Olá! Sua festa está confirmada.' });
      const refusal = [
        ['recusaa1711', 'Empresa A da recusa do modelo', 'recusado pela Meta nesta empresa na carga, motivo INVALID_FORMAT'],
        ['recusab1711', 'Outra empresa da recusa do modelo', 'aprovado nela'],
        ['reaprova1711', 'Empresa da nova aprovação do modelo', 'recusado pela Meta na carga (INVALID_FORMAT) e depois aprovado de novo'],
      ] as const;
      for (const [tag, label, state] of refusal) {
        const { account, api } = await ownCompany(lot, tag);
        try {
          enableWhatsAppFeaturesDirect(account.tenantId);
          const wabaId = `waba_${tag}_${lot.id.toLowerCase()}`;
          const channel = seedConnectedWhatsappTenantDirect(account.tenantId, [refused], { businessAccountId: wabaId });
          const phone = toE164Br(randomMobile(lot.rng));
          await receiveInbound(channel.phoneNumberId, phone, 'Oi! Pode me mandar o resumo?');
          const id = await apiConversationIdByPhone(api, phone);
          if (tag !== 'recusab1711') await templateStatus(wabaId, channel.metaTemplateIds[refused]!, 'REJECTED', 'INVALID_FORMAT');
          if (tag === 'reaprova1711') await templateStatus(wabaId, channel.metaTemplateIds[refused]!, 'APPROVED');
          noteOwnCompany(lot, label, account, [`WhatsApp conectado: número ${channel.phoneNumberId}, WABA ${wabaId}`, `modelo "${refusedName}" ${state}`, `conversa: ${lot.frontUrl}/app/conversations/${id}`], { for: ['CE-03'] });
        } finally {
          await api.dispose();
        }
      }
      // O orcamento_pronto que o back semeia leva o PDF no cabeçalho, como no spec 17.11 E145.
      const { account: docs, api: docsApi } = await ownCompany(lot, 'documento1711');
      try {
        enableWhatsAppFeaturesDirect(docs.tenantId);
        const commonName = `comum1711_${lot.id.toLowerCase()}`;
        const common = seedApprovedWhatsAppTemplateDirect({ name: commonName, body: 'Olá! Sua festa está confirmada.' });
        const channel = seedConnectedWhatsappTenantDirect(docs.tenantId, [common, whatsAppTemplateIdByNameDirect('orcamento_pronto')], { businessAccountId: `waba_documento1711_${lot.id.toLowerCase()}` });
        const phone = toE164Br(randomMobile(lot.rng));
        await receiveInbound(channel.phoneNumberId, phone, 'Oi! Recebi o orçamento?');
        const id = await apiConversationIdByPhone(docsApi, phone);
        noteOwnCompany(lot, 'Empresa do modelo com documento', docs, [`WhatsApp conectado: número ${channel.phoneNumberId}`, `modelo comum "${commonName}" e modelo de orçamento "orcamento_pronto" (leva o PDF no cabeçalho), os dois aprovados nela`, `conversa: ${lot.frontUrl}/app/conversations/${id}`], { for: ['CE-04'] });
      } finally {
        await docsApi.dispose();
      }
      const { account: campaign, api: campaignApi } = await ownCompany(lot, 'aniver1711');
      try {
        enableWhatsAppFeaturesDirect(campaign.tenantId);
        enableFeatureFlagDirect(campaign.tenantId, 'feature_ai');
        const name = `festa_de_novo1711_${lot.id.toLowerCase()}`;
        const template = seedApprovedWhatsAppTemplateDirect({ name, category: 'Marketing', body: 'Oi! {{1}} vai fazer {{2}} anos. {{3}}', variables: ['nome', 'idade', 'mensagem'] });
        const channel = seedConnectedWhatsappTenantDirect(campaign.tenantId, [template], { businessAccountId: `waba_aniver1711_${lot.id.toLowerCase()}` });
        await apiSetAiFeature(campaignApi, 'ai_birthday_campaigns', true, JSON.stringify({ templateId: template, messageVariableKey: 'mensagem', leadDays: 75 }));
        const [p] = randomPeople(lot.rng, lot.id, 1, 'aniver1711');
        const client = await apiCreateClient(campaignApi, { name: p!.name, email: p!.email, phone: p!.phone, document: p!.cpf });
        await suggestedBirthdayCampaign(campaignApi, { tenantId: campaign.tenantId, clientId: client.id, child: p!.name.split(' ')[0]!, messageText: 'Que tal repetir a festa do ano passado?' });
        noteOwnCompany(lot, 'Empresa da campanha de aniversário', campaign, [`WhatsApp conectado: número ${channel.phoneNumberId}`, `modelo de divulgação "${name}" aprovado nela`, `campanha sugerida para ${p!.name} (telefone ${p!.phone}) aguardando aprovação`], { for: ['CE-05'] });
      } finally {
        await campaignApi.dispose();
      }
    },
  },
  {
    flow: '17.12',
    summary: '7 empresas próprias com a IA no plano, cada uma do seu cenário (2 sem provedor, 3 com um provedor ligado de endereço público, uma delas com um Administrador, uma com um provedor de endereço que não responde, uma com o assistente do colaborador no modo IA, em que a carga já encerrou pelo WhatsApp uma festa de hoje e recusou a escala de uma festa de sábado) e uma sem a IA no plano.',
    run: async (lot) => {
      noteOwner(lot, 'Empresa A do cadastro do provedor', await owner(lot, 'ia1712a'), ['nenhum provedor cadastrado', `endereço público sugerido: ${PUBLIC_AI_URL}`, 'chave de teste: sk-teste'], { for: ['CF-01'] });
      noteOwner(lot, 'Empresa do endereço interno', await owner(lot, 'ia1712b'), ['nenhum provedor cadastrado'], { for: ['CE-01'] });
      const provider = async (tag: string, baseUrl = PUBLIC_AI_URL): Promise<Owner> => {
        const o = await owner(lot, tag);
        const api = await extraCompanyApi(o.account);
        try {
          await assertOk(await api.post('/api/ai-provider-config', { data: { kind: 'OpenAiCompatible', baseUrl, model: 'gpt-4o-mini', apiKey: 'sk-massa-original', priority: 0, enabled: true } }), 'POST /api/ai-provider-config (massa 17.12)');
        } finally {
          await api.dispose();
        }
        return o;
      };
      noteOwner(lot, 'Empresa B da alteração do provedor', await provider('ia1712c'), [`provedor ligado: ${PUBLIC_AI_URL}, modelo gpt-4o-mini, com chave`], { for: ['CF-02'] });
      noteOwner(lot, 'Empresa da troca de endereço', await provider('ia1712d'), [`provedor ligado: ${PUBLIC_AI_URL}, modelo gpt-4o-mini, com chave`, 'outro endereço público: https://api.anthropic.com/v1'], { for: ['CE-02'] });
      const down = `https://ia-fora-do-ar-${lot.id}.invalid/v1`;
      noteOwner(lot, 'Empresa C do provedor fora do ar', await provider('ia1712e', down), [`provedor ligado: ${down}`], { for: ['CE-03'] });
      const perm = await provider('ia1712f');
      noteOwner(lot, 'Empresa da permissão perdida', perm, [`provedor ligado: ${PUBLIC_AI_URL}`, `Administrador: ${userLine(await user(perm.account.tenantId, 'Admin', `admin1712.${lot.id}`))}`], { for: ['CE-04'] });
      const free = await owner(lot, 'ia1712g');
      setSubscriptionPlanDirect(free.account.tenantId, 'plan_free');
      noteOwner(lot, 'Empresa D sem IA no plano', free, ['plano gratuito, sem IA'], { for: ['CE-05'] });
      // O assistente do colaborador no modo IA, como o spec 17.12 E158: a IA de mentira devolve o comando pelo local único da festa.
      const wa = await waCompany(lot, 'assist1712');
      try {
        enableFeatureFlagDirect(wa.account.tenantId, 'feature_ai');
        enableFeatureFlagDirect(wa.account.tenantId, 'feature_ai_collaborator_assistant');
        await assertOk(await wa.api.put('/api/collaborator-assistant/ai-config', { data: { aiEnabled: true } }), 'PUT /api/collaborator-assistant/ai-config (massa 17.12)');
        await assertOk(
          await wa.api.put('/api/collaborator-assistant/whatsapp-config', { data: { enabled: true, requirePhoneVerification: true, whatsappCommissionsEnabled: true, whatsappLeaderPhoneEnabled: true } }),
          'PUT /api/collaborator-assistant/whatsapp-config (massa 17.12)',
        );
        const party = async (tag: string, eventDate: string, leader: boolean, times: { startTime?: string; endTime?: string } = {}) => {
          const location = `Salão do assistente ${tag} ${lot.id}`;
          const { eventId } = await setupAcceptedEvent(wa.api, { budget: { eventDate, eventLocation: location, ...times } });
          const portal = await setupPortalUser(wa.api, wa.account.tenantId);
          try {
            await apiAssignCollaborator(wa.api, eventId, portal.collaboratorId, { isLeader: leader });
            if (leader) await apiConfirmCollaborator(wa.api, eventId, portal.collaboratorId);
            const phone = toE164Br((await readJson<{ phone: string }>(await portal.portalApi.get('/api/portal/profile'))).phone);
            const code = await readJson<{ code: string }>(await portal.portalApi.post('/api/portal/whatsapp-link-code'));
            await say(wa.phoneNumberId, phone, `vincular ${code.code}`, 'vinculado');
            return { eventId, location, phone };
          } finally {
            await portal.portalApi.dispose();
          }
        };
        const intents = (...keys: Array<[string, string | null]>) =>
          JSON.stringify({ intents: keys.map(([commandKey, reason]) => ({ commandKey, confidence: 0.95, eventIndex: 1, reason, rating: null, text: null })) });
        const finish = await party('encerra', tenantDayPlus(0), true, hoursAroundNow());
        await apiStartEvent(wa.api, finish.eventId);
        await fakeOpenAi.scriptNext(finish.location, intents(['Finish', null]));
        await say(wa.phoneNumberId, finish.phone, 'encerra a festa', 'Confirma?');
        await say(wa.phoneNumberId, finish.phone, 'sim', 'Festa encerrada');
        const decline = await party('recusa', nextSaturday(), false);
        const phrase = 'não vou poder ir sábado, me manda o briefing';
        await fakeOpenAi.scriptNext(decline.location, intents(['Decline', 'não vou poder ir'], ['Briefing', null]));
        await say(wa.phoneNumberId, decline.phone, phrase, 'escreva o motivo da recusa');
        await say(wa.phoneNumberId, decline.phone, 'não', 'mantive a sua escala');
        await fakeOpenAi.scriptNext(decline.location, intents(['Decline', 'não vou poder ir'], ['Briefing', null]));
        await say(wa.phoneNumberId, decline.phone, phrase, 'escreva o motivo da recusa');
        await say(wa.phoneNumberId, decline.phone, 'Tenho um compromisso de família no sábado', 'Recusa registrada');
        noteOwnCompany(
          lot,
          'Empresa do assistente no modo IA',
          wa.account,
          [
            waLine(wa),
            `festa de hoje "${finish.location}": ${lot.frontUrl}/app/events/${finish.eventId} · o líder (${finish.phone}) mandou "encerra a festa" e respondeu "sim" na carga`,
            `festa de sábado "${decline.location}": ${lot.frontUrl}/app/events/${decline.eventId} · o colaborador (${decline.phone}) mandou "${phrase}", respondeu "não", mandou de novo e escreveu o motivo "Tenho um compromisso de família no sábado"`,
          ],
          { for: ['CF-03', 'CE-06'] },
        );
      } finally {
        await wa.api.dispose();
      }
    },
  },
  {
    flow: '17.13',
    summary: '3 empresas próprias: uma com 5 titulares completos, cada um do seu cenário, um titular só com o cadastro de cliente, um Gestor e um telefone que ninguém tem; uma com um titular com locação e outro cliente com locação no mesmo dia, na rota do dia; e uma segunda empresa com um cliente e uma conversa do mesmo telefone de um titular da primeira.',
    run: async (lot) => {
      const { account, api } = await ownCompany(lot, 'lgpd1713');
      try {
        enableFeatureFlagDirect(account.tenantId, 'feature_leads');
        enableWhatsAppFeaturesDirect(account.tenantId);
        const phoneNumberId = seedConnectedWhatsappTenantDirect(account.tenantId, [], { businessAccountId: `waba_lgpd1713_${lot.id.toLowerCase()}` }).phoneNumberId;
        const scenarios = ['CF-01', 'CF-02', 'CF-03', 'CE-02', 'CE-04'] as const;
        const subjects: Subject[] = [];
        for (const s of scenarios) subjects.push(await subject(lot, api, phoneNumberId, `titular${s.replace('-', '').toLowerCase()}`));
        await waitEmailLogs(api, subjects.map((s) => s.phone));
        const manager = await user(account.tenantId, 'Manager', `gerente1713.${lot.id}`);
        noteOwnCompany(lot, 'Empresa dos titulares', account, ['leads e WhatsApp ligados'], { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-05'] });
        lot.note(`Titular da busca: ${subjects[0]!.name}`, subjectLine(subjects[0]!), { for: ['CF-01'] });
        lot.note(`Titular da exportação: ${subjects[1]!.name}`, subjectLine(subjects[1]!), { for: ['CF-02'] });
        lot.note(`Titular da anonimização: ${subjects[2]!.name}`, subjectLine(subjects[2]!), { for: ['CF-03'] });
        lot.note(`Titular do cancelamento: ${subjects[3]!.name}`, subjectLine(subjects[3]!), { for: ['CE-02'] });
        lot.note(`Titular dos registros excluídos: ${subjects[4]!.name}`, subjectLine(subjects[4]!), { for: ['CE-04'] });
        lot.note('Telefone que a empresa não conhece', randomMobile(lot.rng), { for: ['CE-01'] });
        lot.note('Gestor da empresa dos titulares', userLine(manager), { for: ['CE-03'] });
        const [sp] = randomPeople(lot.rng, lot.id, 1, 'titularce05');
        const shared = { name: sp!.name, phone: randomMobile(lot.rng) };
        await apiCreateClient(api, { name: shared.name, phone: shared.phone, email: sp!.email });
        lot.note(`Titular do telefone repetido: ${shared.name}`, `telefone ${shared.phone} · só o cadastro de cliente, nenhuma conversa nesta empresa`, { for: ['CE-05'] });
        const b = await waCompany(lot, 'lgpdb1713');
        try {
          const clientB = `${randomPeople(lot.rng, lot.id, 1, 'lgpdb1713')[0]!.name} (empresa B)`;
          await apiCreateClient(b.api, { name: clientB, phone: shared.phone, email: `lgpdb1713.${lot.id}@massa.test` });
          const chat = await inbound(lot, b, 'Oi! Aqui é da festa.', toE164Br(shared.phone));
          noteOwnCompany(lot, 'Empresa B do telefone repetido', b.account, [`cliente ${clientB} com o telefone ${shared.phone}`, `conversa: ${chat.url}`], { for: ['CE-05'] });
        } finally {
          await b.api.dispose();
        }
      } finally {
        await api.dispose();
      }
      const rental = await ownCompany(lot, 'locacao1713');
      try {
        enableFeatureFlagDirect(rental.account.tenantId, 'feature_equipment_rental');
        const date = tenantDayPlus(20);
        const [p, q] = randomPeople(lot.rng, lot.id, 2, 'locacao1713');
        const holder = await apiCreateClient(rental.api, { name: p!.name, phone: p!.phone, email: p!.email });
        await setupReservedRental(rental.api, rental.account.tenantId, { clientId: holder.id, deliveryDate: date, enableAddOn: false, deliveryAddress: await fakeAddressWithCoordinates({ street: `Rua do Titular ${lot.id}`, number: '271', complement: 'Casa 2', neighborhood: 'Bairro do Titular' }) });
        const otherClient = await apiCreateClient(rental.api, { name: q!.name, phone: q!.phone, email: q!.email });
        await setupReservedRental(rental.api, rental.account.tenantId, { clientId: otherClient.id, deliveryDate: date, enableAddOn: false, deliveryAddress: await fakeAddressWithCoordinates({ street: `Rua do Vizinho ${lot.id}`, number: '35', neighborhood: 'Bairro Vizinho' }) });
        await apiBuildDayRoute(rental.api, { date, teamLabel: `Equipe ${lot.id}` });
        noteOwnCompany(lot, 'Empresa da locação do titular', rental.account, [`titular ${p!.name}, telefone ${p!.phone}: locação com entrega em ${brDate(date)} na Rua do Titular ${lot.id}, 271`, `outro cliente ${q!.name}: locação no mesmo dia, na Rua do Vizinho ${lot.id}, 35`, 'a rota do dia já montada, com as duas entregas e retiradas'], { for: ['CF-04'] });
      } finally {
        await rental.api.dispose();
      }
    },
  },
  {
    flow: '17.14',
    summary: 'O acesso do Super Admin, 3 empresas próprias com locações canceladas de retirada recuada (a A com uma de 5 anos e 10 dias atrás e outra de 5 anos menos 10 dias; a B e a C com uma de 5 anos e 10 dias atrás cada) e a empresa do lote com o login do dono; a busca do que venceu só roda com a aplicação no ar.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01'] });
      // Etapa 567 — a retirada volta pelo banco (a locação não nasce no passado), como no spec 17.14.
      const [due, notDue] = [utcIsoDateYearsAgo(5, -10), utcIsoDateYearsAgo(5, 10)];
      const a = await owner(lot, 'expurgo1714a');
      const aRentals = [await canceledOldRental(lot, a.account, due, `${lot.id}a1`), `não vencida: ${await canceledOldRental(lot, a.account, notDue, `${lot.id}a2`)}`];
      noteOwner(lot, 'Empresa A do expurgo', a, aRentals, { for: ['CF-01', 'CF-02'] });
      const b = await owner(lot, 'expurgo1714b');
      noteOwner(lot, 'Empresa B do expurgo', b, [await canceledOldRental(lot, b.account, due, `${lot.id}b1`)], { for: ['CF-01', 'CF-02'] });
      const c = await owner(lot, 'expurgo1714c');
      noteOwner(lot, 'Empresa C do expurgo', c, [await canceledOldRental(lot, c.account, due, `${lot.id}c1`)], { for: ['CF-03', 'CE-01'] });
      noteCompany(lot, { for: ['CE-04'] });
    },
  },
  {
    flow: '17.15',
    summary: 'O acesso do Super Admin e 3 empresas próprias com 2 clientes cada, encerradas há 91 dias (a purga de 90 dias venceu ontem); a busca do que venceu só roda com a aplicação no ar.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CE-01'] });
      const closed = [await closedCompany(lot, 'purga1715a'), await closedCompany(lot, 'purga1715b'), await closedCompany(lot, 'purga1715c')];
      // Uma passada fecha as três de carência vencida; depois o fechamento recua 91 dias, como no spec 17.15.
      await asSuperAdmin('tenant_closure.process_expired', async (sa, headers) =>
        assertOk(await sa.post('/api/super-admin/tenant-closures/process-expired', { headers }), 'processar encerramentos vencidos (massa 17.15)'),
      );
      for (const { o, closureId } of closed) {
        if (tenantClosureDirect(o.account.tenantId)?.status !== 'Closed') throw new Error(`a empresa ${o.account.name} não ficou encerrada (massa 17.15)`);
        backdateTenantClosureDirect(closureId, 91);
      }
      const parts = ['encerrada há 91 dias, com 2 clientes: o dono não entra mais'];
      noteOwner(lot, 'Empresa encerrada 1', closed[0]!.o, parts, { for: ['CF-01'] });
      noteOwner(lot, 'Empresa encerrada 2', closed[1]!.o, parts, { for: ['CF-02'] });
      noteOwner(lot, 'Empresa encerrada 3', closed[2]!.o, parts, { for: ['CE-01'] });
    },
  },
  {
    flow: '17.16',
    summary: 'O acesso do Super Admin com o código do app, 3 Super Admins ainda sem o código cadastrado e uma empresa própria com o Dono e um Gestor, para entrar no painel e ver a recusa de quem não concluiu a inscrição e de cada conta na porta errada.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-03', 'CE-04', 'CE-05', 'CE-06', 'CE-07'] });
      for (let i = 1; i <= 3; i++) {
        const sa = seedSuperAdminDirect(`sa-sem-codigo.${lot.id}-${i}`);
        lot.note(`Super Admin sem código ${i}`, `Login: ${sa.email} · Senha: ${sa.password} · sem app autenticador: a entrada é recusada`, { for: [['CE-09'], [], []][i - 1] });
      }
      const company = await owner(lot, 'porta1716');
      noteOwner(lot, 'Empresa da porta errada', company, [`Gestor: ${userLine(await user(company.account.tenantId, 'Manager', `gestor1716.${lot.id}`))}`], { for: ['CE-02'] });
    },
  },
  {
    flow: '17.17',
    summary: 'O acesso do Super Admin com o código do app, 6 empresas próprias, cada uma do seu cenário, e a outra empresa da massa, para encerrar as sessões de uma empresa e ver as outras seguirem conectadas.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-04', 'CE-05'] });
      noteOwner(lot, 'Empresa das sessões encerradas', await owner(lot, 'sessoes1717a'), [], { for: ['CF-01'] });
      noteOwner(lot, 'Empresa do encerramento geral', await owner(lot, 'sessoes1717b'), ['também cai quando o Super Admin encerra as sessões de todas as empresas'], { for: ['CF-02'] });
      await noteOtherCompany(lot, undefined, { for: ['CF-01', 'CF-02'] });
      lot.note('Caixa de alerta de segurança', 'alertas-seguranca@e2e.test, na caixa de e-mail de mentira', { for: ['CF-03', 'CE-04'] });
      noteOwner(lot, 'Empresa do motivo curto', await owner(lot, 'sessoes1717c'), [], { for: ['CE-01'] });
      noteOwner(lot, 'Empresa da desistência', await owner(lot, 'sessoes1717d'), [], { for: ['CE-02'] });
      noteOwner(lot, 'Empresa da conta que tenta o painel', await owner(lot, 'sessoes1717e'), [], { for: ['CE-03'] });
      noteOwner(lot, 'Empresa da resposta que não chegou', await owner(lot, 'sessoes1717f'), [], { for: ['CE-05'] });
    },
  },
  {
    flow: '17.18',
    summary: '4 empresas próprias com um logo carregado, cada uma do seu cenário (a da troca também com um orçamento enviado), o outro logo para carregar e a outra empresa da massa, sem logo.',
    // Etapa 360 (PF-N1) — o logo vem pela rota própria; trocar ou remover muda a empresa, por isso cada cenário tem a sua.
    run: async (lot) => {
      const logo = async (tag: string): Promise<Owner> => {
        const o = await owner(lot, tag);
        const api = await extraCompanyApi(o.account);
        await apiSetCompanyLogo(api, pngBytes({ width: 32, height: 16 })).finally(() => api.dispose());
        return o;
      };
      noteOwner(lot, 'Empresa do logo na barra lateral', await logo('logo1718a'), ['logo pequeno (32 x 16) carregado em Configurações → Empresa'], { for: ['CF-01'] });
      const swap = await logo('logo1718b');
      const swapApi = await extraCompanyApi(swap.account);
      const swapBudget = await sentBudgetIn(lot, swapApi, 'logo1718bcli').finally(() => swapApi.dispose());
      noteOwner(lot, 'Empresa da troca do logo', swap, ['logo pequeno (32 x 16) carregado', `orçamento enviado de ${swapBudget.clientName}: ${lot.frontUrl}/app/budgets/${swapBudget.id}`], { for: ['CF-02'] });
      lot.note('Outro logo para carregar', lotFile(lot, '17-18-logo-novo.png', pngBytes({ width: 48, height: 24 })), { for: ['CF-02'] });
      noteOwner(lot, 'Empresa do logo isolado', await logo('logo1718c'), ['logo pequeno (32 x 16) carregado'], { for: ['CE-01'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-01'] });
      noteOwner(lot, 'Empresa sem logo ou logo que falha', await logo('logo1718d'), ['logo pequeno (32 x 16) carregado: remova no passo 1'], { for: ['CE-02'] });
    },
  },
];
