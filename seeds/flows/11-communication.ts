import { APIRequestContext } from '@playwright/test';
import {
  apiCreateActivity,
  apiCreateClient,
  apiCreateCollaborator,
  apiSetAiFeature,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import { apiAssignCollaborator, apiCreateBudget, apiCreatePaymentPlan, apiGetPaymentSummary, apiSendBudget } from '../../helpers/api-event-flow';
import { apiListClientMessages, seedPaymentReminderWhatsApp, waitForPendingMessage } from '../../helpers/client-messages';
import {
  enableChannelMediaStorageDirect,
  enableFeatureFlagDirect,
  seedBirthdayCampaignDirect,
  seedApprovedWhatsAppTemplateDirect,
  seedConnectedWhatsappTenantDirect,
  seedOutboundDispatchesDirect,
  seedUnreadNotificationDirect,
  seedUserWithRoleDirect,
  seedWhatsAppTemplateBindingDirect,
  setSubscriptionActiveDirect,
  setTrialEndDirect,
  setUserRoleDirect,
  userIdByEmailDirect,
} from '../../helpers/db-helper';
import { fakeWhatsApp } from '../../helpers/fake-providers';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { apiTriggerDailyJob, tenantDayPlus } from '../../helpers/rain-plan';
import { setupReservedRental } from '../../helpers/rental-preparation';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { portalDeclineEvent, setupAcceptedEvent } from '../../helpers/setup-flows';
import { apiConversationIdByPhone, apiSendTemplate, digitsOf, enableWhatsAppFeaturesDirect, fakeMessagesTo, receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import {
  acceptedEvents,
  activities,
  budgetsIn,
  companyAccounts,
  extraCompanyApi,
  feature,
  inboundConversations,
  noteBudgetStates,
  noteEvents,
  noteOwnCompany,
  otherCompanyWithData,
  ownCollaborators,
  ownCompany,
  SeededAccount,
  SIGNUP_PLAN_CODE,
  whatsappChannel,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { frontLink, Lot, NoteFor, noter, NotesFor } from '../lib/lot';
import { noteAccounts, noteCompanySheets, noteOtherCompany, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomCpf, randomMobile, randomPeople, VENUES } from '../lib/random';
import { games } from './02-catalog';
import { inOwnCompany, ownerLogin } from './06-events';
import { blockParty, portalAdd, portalDefine, portalPeople } from './13-portal';
import { WaCompany, waCompany, waLine } from './17-security';

/**
 * 11.3 CF-06 — os dois avisos do repertório ao gestor, numa empresa própria (o
 * sino do Dono do lote recebe os de todas as festas dos outros fluxos): uma
 * festa em 2 dias sem definição, que passou do prazo (3 dias antes), e outra em
 * 5 dias que o líder marcou definida pelo Portal; a rotina diária roda no fim.
 */
async function repertoireNoticesCompany(own: Lot): Promise<string> {
  const [bank, team] = [await games(own), await portalPeople(own, 'aviso113', 2)];
  const late = await blockParty(own, 2, [{ person: team[0]!, leader: true }]);
  const defined = await blockParty(own, 5, [{ person: team[0]!, leader: true }, { person: team[1]! }]);
  await portalAdd(own, team[0]!, defined.id, [bank[0]!.id], 'o líder inclui (massa 11.3 CF-06)');
  await portalDefine(team[0]!, defined.id);
  await apiTriggerDailyJob(own.api);
  return `"Repertório atrasado": festa de ${brDate(late.date)} sem definição, prazo vencido · "Repertório para avaliar": festa de ${brDate(defined.date)}, definida pelo líder no Portal · os dois no sino do Dono`;
}

/**
 * Etapa 569 (11.9) — empresa própria com Leads e o WhatsApp conectado, a chave
 * "Criar lead automaticamente pelo WhatsApp" no estado pedido e, DEPOIS dela,
 * uma mensagem de um número novo; devolve a frase da nota. Quem chama descarta a API.
 */
async function autoLeadCompany(lot: Lot, tag: string, autoCreateLeadFromWhatsapp: boolean): Promise<{ wa: WaCompany; message: string }> {
  const wa = await waCompany(lot, tag);
  enableFeatureFlagDirect(wa.account.tenantId, 'feature_leads');
  // O PUT leva a configuração inteira: relê e troca só a chave do lead.
  const current = await wa.api.get('/api/conversations/channel-config');
  await assertOk(current, 'GET /api/conversations/channel-config (massa 11.9)');
  await assertOk(await wa.api.put('/api/conversations/channel-config', { data: { ...(await readJson<Record<string, unknown>>(current)), autoCreateLeadFromWhatsapp } }), 'PUT /api/conversations/channel-config (massa 11.9)');
  const phone = toE164Br(randomMobile(lot.rng));
  await receiveInbound(wa.phoneNumberId, phone, 'Oi! Quanto custa uma festa para 20 crianças?');
  const id = await apiConversationIdByPhone(wa.api, phone);
  return { wa, message: `mensagem de um número novo, ${phone}, recebida depois disso: ${lot.frontUrl}/app/conversations/${id}` };
}

const BUDGET_ACCEPTED_SUMMARY_ENABLED = 'BUDGET_ACCEPTED_SUMMARY_ENABLED';
const TENANT_TZ = 'America/Sao_Paulo';

// ───────────────────────────── 11.1 — e-mail ─────────────────────────────

/** Empresa própria em teste que termina daqui a 3 dias no fuso dela; `subscribed`: já assinou. A rotina diária roda na carga. */
async function trialEndingCompany(lot: Lot, tag: string, subscribed: boolean): Promise<SeededAccount> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  setTrialEndDirect(account!.tenantId, TENANT_TZ, 3);
  if (subscribed) setSubscriptionActiveDirect(account!.tenantId, { keepTrialEndsAt: true });
  const api = await extraCompanyApi(account!);
  try {
    await apiTriggerDailyJob(api);
  } finally {
    await api.dispose();
  }
  return account!;
}

// ───────────────────────────── 11.2 — WhatsApp ─────────────────────────────

/** Modelo sem variável, aprovado e vinculado à WABA da empresa (o "evento_confirmado" do `whatsappChannel` pede 4 campos). */
function plainTemplate(lot: Lot, tenantId: string, tag: string): { id: string; name: string } {
  const name = `${tag}_massa_${lot.id.toLowerCase()}`;
  const id = seedApprovedWhatsAppTemplateDirect({ name, body: 'Sua festa está confirmada!' });
  seedWhatsAppTemplateBindingDirect(tenantId, id);
  return { id, name };
}

async function waitFor<T>(label: string, read: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`massa: ${label} não aconteceu em 60 s`);
}

type StatusStep = { status: 'delivered' | 'read' | 'failed'; minutesAgo: number };

/**
 * Uma conversa nova (mensagem recebida de um número novo) com um disparo do
 * modelo `templateId` e os avisos de situação que o WhatsApp de mentira manda,
 * na ordem dada, cada um com a hora `minutesAgo` (o webhook leva a data da Meta).
 */
async function conversationWithDispatch(lot: Lot, phoneNumberId: string, templateId: string, steps: StatusStep[]): Promise<{ url: string; phone: string }> {
  const [conv] = await inboundConversations(lot, [{ text: 'Oi! Queria saber da minha festa.' }]);
  const since = new Date().toISOString();
  const res = await apiSendTemplate(lot.api, { templateId, conversationId: conv!.id });
  await assertOk(res, 'POST /api/whatsapp/outbound/send (massa)');
  const { id: dispatchId } = await readJson<{ id: string }>(res);
  const wamid = await waitFor('o envio chegar ao WhatsApp de mentira', async () => {
    const [call] = await fakeMessagesTo(conv!.phone, since);
    return (call?.response.body as { messages?: Array<{ id: string }> } | undefined)?.messages?.[0]?.id;
  });
  await waitFor('o disparo ficar "Enviado"', async () => {
    const list = await lot.api.get(`/api/whatsapp/outbound/history?conversationId=${conv!.id}&page=1&pageSize=20`);
    await assertOk(list, 'GET /api/whatsapp/outbound/history (massa)');
    const item = (await unwrapList<{ id: string; status: string }>(list)).find((d) => d.id === dispatchId);
    return item?.status === 'Sent' ? true : undefined;
  });
  const now = Math.floor(Date.now() / 1000);
  for (const step of steps) {
    const errors = step.status === 'failed' ? [{ code: 131026, title: 'Message undeliverable', error_data: { details: 'Destinatario sem WhatsApp' } }] : undefined;
    const hook = await fakeWhatsApp.triggerWebhook({ kind: 'status', phoneNumberId, phone: conv!.phone, messageId: wamid, status: step.status, timestamp: now - step.minutesAgo * 60, errors });
    if (hook.backStatus !== 200) throw new Error(`webhook de situação ${step.status} (massa): ${hook.backBody}`);
  }
  return { url: conv!.url, phone: conv!.phone };
}

/**
 * Empresa própria com o módulo de Conversas e uma conversa recebida;
 * `quotaFull`: também o módulo de WhatsApp, com os envios do dia já esgotados
 * por um modelo próprio. O catálogo de modelos é da plataforma inteira: "nenhum
 * modelo aprovado" não se monta por empresa.
 */
async function conversationsCompany(lot: Lot, tag: string, opts: { quotaFull: boolean }): Promise<{ account: SeededAccount; url: string; templateName: string | null }> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  enableFeatureFlagDirect(account!.tenantId, 'feature_conversations');
  if (opts.quotaFull) enableFeatureFlagDirect(account!.tenantId, 'feature_whatsapp');
  // A empresa já leu os entitlements no assistente: o plano reaplicado pelo painel invalida o cache.
  await apiChangeTenantPlanBySuperAdmin(account!.tenantId, SIGNUP_PLAN_CODE);
  const template = opts.quotaFull ? plainTemplate(lot, account!.tenantId, 'cota') : null;
  const phoneNumberId = seedConnectedWhatsappTenantDirect(account!.tenantId, []).phoneNumberId;
  const phone = toE164Br(randomMobile(lot.rng));
  await receiveInbound(phoneNumberId, phone, 'Oi, quero orçar uma festa.');
  const api = await extraCompanyApi(account!);
  try {
    const conversationId = await apiConversationIdByPhone(api, phone);
    if (template) {
      const { limit } = await readJson<{ limit: number }>(await api.get('/api/whatsapp/outbound/quota'));
      seedOutboundDispatchesDirect({ tenantId: account!.tenantId, conversationId, templateId: template.id, toPhone: phone, count: limit });
    }
    return { account: account!, url: `${lot.frontUrl}/app/conversations/${conversationId}`, templateName: template?.name ?? null };
  } finally {
    await api.dispose();
  }
}

// ───────────────────────────── 11.3 — sino ─────────────────────────────

/** Um usuário de perfil Gestor (ou rebaixado a Financeiro depois dos avisos) só para um cenário: o estado do sino é por pessoa. */
function bellUser(lot: Lot, tag: string): { email: string; password: string } {
  return seedUserWithRoleDirect({ tenantId: lot.company.tenantId, role: 'Manager', emailPrefix: `${tag}.${lot.id}` });
}

/**
 * Os avisos que chegam a todo gestor da empresa: duas recusas de escalação
 * (cada uma sobre uma festa) e o lembrete de preparação de uma locação com
 * entrega em 7 dias, que pede ciência. Os usuários do 11.3 nascem antes.
 */
async function bellNotices(lot: Lot): Promise<{ events: string[]; rental: string }> {
  const events = await acceptedEvents(lot, 85, 2);
  const team = await ownCollaborators(lot, 'recusa113', [{ portal: true }, { portal: true }]);
  const lines: string[] = [];
  for (let i = 0; i < events.length; i++) {
    await apiAssignCollaborator(lot.api, events[i]!.id, team[i]!.id);
    const portal = await extraCompanyApi(team[i]!.login!);
    try {
      await portalDeclineEvent(portal, events[i]!.id, 'Não vou conseguir nesse dia.');
    } finally {
      await portal.dispose();
    }
    lines.push(`"Escalação recusada": ${team[i]!.name} recusou a festa de ${events[i]!.clientName} em ${brDate(events[i]!.eventDate)} (${lot.frontUrl}/app/events/${events[i]!.id})`);
  }
  await feature(lot, 'feature_equipment_rental');
  const delivery = tenantDayPlus(7);
  const r = await setupReservedRental(lot.api, lot.company.tenantId, { deliveryDate: delivery, typeName: `Pula-pula do aviso ${lot.id}`, enableAddOn: false });
  return { events: lines, rental: `"Preparar brinquedos" (pede ciência): "Preparar os brinquedos da ${r.rental.rentalNumber}", locação do Pula-pula do aviso ${lot.id}, entrega em ${brDate(delivery)} (${lot.frontUrl}/app/rentals/${r.rental.id})` };
}

/**
 * A empresa própria do 11.3, com o resumo "Evento confirmado" desligado antes
 * dos aceites (senão cada aceite põe "Mensagens ao cliente aguardando seu ok"
 * no sino): 6 Gestores e um Financeiro criados antes dos 3 avisos, o
 * colaborador do Portal escalado para o CF-07 e o colaborador sem canal do CE-03.
 */
async function bellCompany(own: Lot) {
  await apiSetSettingParameter(own.api, BUDGET_ACCEPTED_SUMMARY_ENABLED, 'false');
  const users = ['sino1', 'sino2', 'sino3', 'sino4', 'sino5', 'sino6'].map((t) => bellUser(own, `${t}113`));
  const financial = bellUser(own, 'sinofin113');
  const notices = await bellNotices(own);
  // O lembrete da locação vai só a Dono, Administrador e Gestor: o Financeiro o recebeu como Gestor e foi rebaixado depois.
  setUserRoleDirect(userIdByEmailDirect(financial.email), 'Financial');
  const [later] = await acceptedEvents(own, 100, 1);
  const [declines] = await ownCollaborators(own, 'recusacf07113', [{ portal: true }]);
  await apiAssignCollaborator(own.api, later!.id, declines!.id);
  const [p] = randomPeople(own.rng, own.id, 1, 'semcanal113');
  await apiCreateCollaborator(own.api, { name: p!.name, email: p!.email, phone: undefined });
  return { users, financial, notices, later: later!, declines: declines!, silent: p!.name };
}

// ───────────────────────────── 11.4 e 11.5 — mensagens ao cliente ─────────────────────────────

interface ReminderMessage {
  clientName: string;
  label: string;
  dueDate: string;
}

/**
 * Empresa própria com o lembrete ao cliente ligado: `count` festas aceitas,
 * cada uma de um cliente próprio com e-mail e celular e com 3 parcelas
 * (vencimentos em 3, 7 e 10 dias no fuso da empresa); com a rotina diária
 * rodada, as parcelas de 3 e de 7 dias viram 2 mensagens por festa
 * aguardando o ok. O resumo "Evento confirmado" fica desligado durante os
 * aceites, para a fila ter só os lembretes. O Financeiro nasce antes da
 * rotina e recebe o aviso do sino junto com o Dono. `whatsapp`: o WhatsApp
 * conectado com o modelo de lembrete de pagamento aprovado (a mensagem nasce
 * com os dois canais); sem ele, só com o e-mail.
 */
async function reminderCompany(lot: Lot, tag: string, count: number, whatsapp = false): Promise<{ account: SeededAccount; financial: { email: string; password: string }; messages: ReminderMessage[] }> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    if (whatsapp) {
      seedPaymentReminderWhatsApp(account.tenantId);
      // A empresa já leu os entitlements no assistente: o plano reaplicado pelo painel invalida o cache.
      await apiChangeTenantPlanBySuperAdmin(account.tenantId, SIGNUP_PLAN_CODE);
    }
    await apiSetSettingParameter(api, 'FINANCIAL_INSTALLMENT_REMINDER_NOTIFY_CLIENT', 'true');
    await apiSetSettingParameter(api, BUDGET_ACCEPTED_SUMMARY_ENABLED, 'false');
    const financial = seedUserWithRoleDirect({ tenantId: account.tenantId, role: 'Financial', emailPrefix: `financeiro.${tag}.${lot.id}` });
    const messages: ReminderMessage[] = [];
    const eventIds: string[] = [];
    for (const p of randomPeople(lot.rng, lot.id, count, `cliente.${tag}`)) {
      const client = await apiCreateClient(api, { name: p.name, email: p.email, phone: p.phone, document: p.cpf });
      const { eventId } = await setupAcceptedEvent(api, { clientId: client.id, budget: { eventDate: dayPlus(25 + eventIds.length * 7), childrenCount: 15, eventLocation: lot.rng.pick(VENUES) } });
      const { eventTotal } = await apiGetPaymentSummary(api, eventId);
      const part = Math.floor((eventTotal / 3) * 100) / 100;
      const dues = [tenantDayPlus(3), tenantDayPlus(7), tenantDayPlus(10)];
      await apiCreatePaymentPlan(api, eventId, [
        { order: 1, label: 'Sinal', expectedAmount: part, dueDate: dues[0]! },
        { order: 2, label: 'Segunda parcela', expectedAmount: part, dueDate: dues[1]! },
        { order: 3, label: 'Quitação', expectedAmount: Math.round((eventTotal - part * 2) * 100) / 100, dueDate: dues[2]! },
      ]);
      messages.push({ clientName: p.name, label: 'Sinal', dueDate: dues[0]! }, { clientName: p.name, label: 'Segunda parcela', dueDate: dues[1]! });
      eventIds.push(eventId);
    }
    await apiTriggerDailyJob(api);
    // A submissão sai pelo Outbox: a carga espera as mensagens existirem.
    for (const id of eventIds) await waitForPendingMessage(api, id);
    await waitFor(`as ${messages.length} mensagens aguardando o ok`, async () =>
      (await apiListClientMessages(api)).filter((m) => m.status === 'PendingApproval').length >= messages.length ? true : undefined,
    );
    return { account, financial, messages };
  } finally {
    await api.dispose();
  }
}

/** A outra empresa da massa, com o resumo "Evento confirmado" da festa que ela já aceitou aguardando o ok. */
async function noteOtherCompanySummary(lot: Lot, opts?: NoteFor): Promise<void> {
  const other = await otherCompanyWithData(lot);
  const api = await extraCompanyApi(other);
  try {
    await waitForPendingMessage(api, other.eventId, 'BudgetAccepted');
  } finally {
    await api.dispose();
  }
  await noteOtherCompany(lot, undefined, opts);
}

function noteReminderMessages(lot: Lot, company: string, list: ReminderMessage[], channels: string, opts?: NotesFor): void {
  const note = noter(lot, opts);
  list.forEach((m, i) => note(`Mensagem ${i + 1} da ${company} (lembrete de parcela, aguardando ok)`, `Cliente ${m.clientName} · parcela "${m.label}", vence em ${brDate(m.dueDate)} · ${channels}`));
}

/**
 * 11.5 CF-03 e CE-02 — empresa própria com a IA e o WhatsApp, "Campanhas de
 * aniversário" e "Cobrança humanizada" ligadas na Central de IA (cada uma com
 * o seu modelo aprovado), 3 campanhas sugeridas (`seedBirthdayCampaignDirect`:
 * o worker pede festa passada com formulário) e 2 cobranças geradas pelo
 * "Gerar cobrança" de cada parcela, com o simulador da IA. `dunningOff`: a
 * cobrança desligada depois de gerar (CE-02).
 */
async function aiSuggestionsCompany(lot: Lot, tag: string, dunningOff: boolean): Promise<SeededAccount> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    enableFeatureFlagDirect(account.tenantId, 'feature_ai');
    enableFeatureFlagDirect(account.tenantId, 'feature_whatsapp');
    enableFeatureFlagDirect(account.tenantId, 'feature_conversations');
    // A empresa já leu os entitlements no assistente: o plano reaplicado pelo painel invalida o cache.
    await apiChangeTenantPlanBySuperAdmin(account.tenantId, SIGNUP_PLAN_CODE);
    const suffix = `${tag}_${lot.id.toLowerCase()}`;
    const birthday = seedApprovedWhatsAppTemplateDirect({ name: `festa_de_novo_${suffix}`, category: 'Marketing', body: 'Oi! {{1}} vai fazer {{2}} anos. {{3}}', variables: ['nome', 'idade', 'mensagem'] });
    const dunning = seedApprovedWhatsAppTemplateDirect({ name: `cobranca_${suffix}`, body: 'Oi, {{1}}! {{2}}', variables: ['nome', 'mensagem'] });
    seedConnectedWhatsappTenantDirect(account.tenantId, [birthday, dunning]);
    await apiSetSettingParameter(api, BUDGET_ACCEPTED_SUMMARY_ENABLED, 'false');
    await apiSetAiFeature(api, 'ai_birthday_campaigns', true, JSON.stringify({ templateId: birthday, messageVariableKey: 'mensagem', leadDays: 75 }));
    const dunningConfig = JSON.stringify({ templateId: dunning, messageVariableKey: 'mensagem' });
    await apiSetAiFeature(api, 'ai_dunning', true, dunningConfig);
    const people = randomPeople(lot.rng, lot.id, 5, `cliente.${tag}`);
    for (const p of people.slice(0, 3)) {
      const client = await apiCreateClient(api, { name: p.name, email: p.email, phone: p.phone, document: p.cpf });
      seedBirthdayCampaignDirect({ tenantId: account.tenantId, clientId: client.id, honoreeFirstName: p.name.split(' ')[0]!, messageText: 'Que tal repetir a festa do ano passado?' });
    }
    for (const [i, p] of people.slice(3).entries()) {
      const client = await apiCreateClient(api, { name: p.name, email: p.email, phone: p.phone, document: p.cpf });
      const { eventId } = await setupAcceptedEvent(api, { clientId: client.id, budget: { eventDate: dayPlus(30 + i * 7), eventLocation: lot.rng.pick(VENUES) } });
      const { eventTotal } = await apiGetPaymentSummary(api, eventId);
      const plan = await apiCreatePaymentPlan(api, eventId, [{ order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate: tenantDayPlus(3) }]);
      await assertOk(await api.post(`/api/ai/installments/${plan.installments[0]!.id}/dunning-suggestions`), 'POST /api/ai/installments/{id}/dunning-suggestions (massa 11.5)');
    }
    if (dunningOff) await apiSetAiFeature(api, 'ai_dunning', false, dunningConfig);
    return account;
  } finally {
    await api.dispose();
  }
}

// ───────────────────────────── 11.6 — resumo do evento ─────────────────────────────

/** Um orçamento enviado numa empresa própria, de um cliente próprio com e-mail e celular. */
async function sentBudgetIn(lot: Lot, api: APIRequestContext, tag: string, day: number): Promise<{ clientName: string; eventDate: string; link: string }> {
  const [p] = randomPeople(lot.rng, lot.id, 1, tag);
  const client = await apiCreateClient(api, { name: p!.name, email: p!.email, phone: p!.phone, document: p!.cpf });
  const activity = await apiCreateActivity(api, { name: `Oficina de pintura ${lot.id}` });
  const eventDate = dayPlus(day);
  const budget = await apiCreateBudget(api, { clientId: client.id, activityIds: [activity.id], eventDate, childrenCount: 12, eventLocation: lot.rng.pick(VENUES) });
  return { clientName: p!.name, eventDate, link: frontLink(lot, (await apiSendBudget(api, budget.id)).publicUrl) };
}

export const communicationSeeds: FlowSeed[] = [
  {
    flow: '11.1',
    summary: 'Uma ficha de empresa nova para digitar, um e-mail sem cadastro, 2 contas com e-mail confirmado para pedir a senha nova, uma empresa em teste que termina em 3 dias, outra igual que já assinou e um par de empresas (uma a 3 dias do fim do teste, outra não) com a rotina diária já rodada.',
    run: async (lot) => {
      noteCompanySheets(lot, { for: [['CF-01'], [], []] });
      lot.note('E-mail sem cadastro', `ninguem.${lot.id.toLowerCase()}@massa.test (nunca usado no sistema)`, { for: ['CE-01'] });
      noteAccounts(lot, 'Conta para pedir a senha nova', await companyAccounts(lot, 'senha111', 2, { confirmed: true, onboarded: true }), { for: [['CF-02'], ['CE-03']] });
      const ending = await trialEndingCompany(lot, 'teste111', false);
      lot.note(`Empresa em teste que termina em 3 dias: ${ending.name}`, `Login do dono: ${ending.email} · Senha: ${ending.password} · rotina diária já rodada na carga`, { for: ['CF-03'] });
      const subscribed = await trialEndingCompany(lot, 'assinou111', true);
      lot.note(`Empresa que já assinou, com o teste terminando em 3 dias: ${subscribed.name}`, `Login do dono: ${subscribed.email} · Senha: ${subscribed.password} · rotina diária já rodada na carga`, { for: ['CE-04'] });
      const first = await trialEndingCompany(lot, 'par111a', false);
      const [second] = await companyAccounts(lot, 'par111b', 1, { confirmed: true, onboarded: true });
      lot.note(
        `Par de empresas: ${first.name} e ${second!.name}`,
        `primeira (teste termina em 3 dias, rotina rodada): dono ${first.email} · segunda (teste no prazo normal): dono ${second!.email} · Senha das duas: ${first.password}`,
        { for: ['CE-05'] },
      );
    },
  },
  {
    flow: '11.2',
    summary: 'O WhatsApp da empresa conectado com o modelo "aviso_massa_<lote>" aprovado, 9 conversas (3 sem disparo, uma com disparo entregue e lido, uma com disparo só entregue, uma com leitura antes da entrega e o aviso repetido, uma com disparo que falhou, uma com uma imagem que o WhatsApp não entrega seguida de um PDF e uma com o número que o simulador recusa 2 vezes) e 2 empresas próprias: uma só com Conversas e outra com a cota do dia de envios esgotada.',
    run: async (lot) => {
      const phoneNumberId = await whatsappChannel(lot);
      const template = plainTemplate(lot, lot.company.tenantId, 'aviso');
      lot.note('Canal de WhatsApp da empresa do lote', `conectado · modelos aprovados: "${template.name}" (sem campos) e "evento_confirmado" (4 campos) · identificador do número: ${phoneNumberId}`, { for: ['CF-04'] });
      const empty = await inboundConversations(lot, [{ text: 'Oi! Vocês fazem festa no sábado?' }, { text: 'Bom dia, queria um orçamento.' }, { text: 'Olá, tudo bem?' }]);
      empty.forEach((c, i) => lot.note(`Conversa ${i + 1} (sem nenhum disparo)`, `${c.url} · número ${c.phone}`, { for: [['CF-01'], ['CF-03'], ['CE-04']][i] }));
      const read = await conversationWithDispatch(lot, phoneNumberId, template.id, [{ status: 'delivered', minutesAgo: 120 }, { status: 'read', minutesAgo: 60 }]);
      lot.note('Conversa 4 (disparo entregue e lido)', `${read.url} · entregue há 2 horas, lido há 1 hora`, { for: ['CF-02'] });
      const delivered = await conversationWithDispatch(lot, phoneNumberId, template.id, [{ status: 'delivered', minutesAgo: 30 }]);
      lot.note('Conversa 5 (disparo só entregue)', `${delivered.url} · entregue há 30 minutos`, { for: ['CF-02'] });
      const outOfOrder = await conversationWithDispatch(lot, phoneNumberId, template.id, [
        { status: 'read', minutesAgo: 50 },
        { status: 'delivered', minutesAgo: 55 },
        { status: 'read', minutesAgo: 50 },
      ]);
      lot.note('Conversa 6 (leitura antes da entrega, depois a entrega atrasada e a leitura repetida)', `${outOfOrder.url} · lido há 50 minutos`, { for: ['CE-02'] });
      const failed = await conversationWithDispatch(lot, phoneNumberId, template.id, [{ status: 'failed', minutesAgo: 10 }]);
      lot.note('Conversa 7 (disparo que falhou)', `${failed.url} · motivo "Message undeliverable", detalhe "Destinatario sem WhatsApp"`, { for: ['CE-01'] });
      const onlyConversations = await conversationsCompany(lot, 'conversas112', { quotaFull: false });
      noteOwnCompany(lot, 'Empresa só com Conversas', onlyConversations.account, [`conversa recebida: ${onlyConversations.url}`], { for: ['CE-03'] });
      const quota = await conversationsCompany(lot, 'cota112', { quotaFull: true });
      noteOwnCompany(lot, 'Empresa com a cota do dia esgotada', quota.account, [`modelo "${quota.templateName}" · 100 envios feitos hoje (o teto do período de teste) · conversa: ${quota.url}`], { for: ['CE-06'] });
      // Etapa 567 — CE-07 e CE-08 no molde dos specs 11.2.3 e 11.2.4: o estado vive na memória do WhatsApp de mentira.
      const [media] = await inboundConversations(lot, [{ text: 'Vou mandar a foto do salão e o comprovante.' }]);
      enableChannelMediaStorageDirect(phoneNumberId);
      const goodMediaId = `massamedia_${lot.id.toLowerCase()}`;
      const fileName = `comprovante-${lot.id.toLowerCase()}.pdf`;
      await fakeWhatsApp.seedInboundMedia({ id: goodMediaId, mimeType: 'application/pdf', bytes: Buffer.from(`%PDF-1.4\n% comprovante ${lot.id}\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n`, 'latin1') });
      const digits = digitsOf(media!.phone);
      for (const message of [
        { id: `wamid.massa_missing_${lot.id}`, type: 'image', image: { id: `massamissing_${lot.id.toLowerCase()}`, mime_type: 'image/jpeg' } },
        { id: `wamid.massa_good_${lot.id}`, type: 'document', document: { id: goodMediaId, mime_type: 'application/pdf', filename: fileName } },
      ]) {
        const hook = await fakeWhatsApp.triggerRawWebhook({ object: 'whatsapp_business_account', entry: [{ id: 'fake_waba_id', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '5541999000000', phone_number_id: phoneNumberId }, contacts: [{ profile: { name: `Cliente ${digits.slice(-4)}` }, wa_id: digits }], messages: [{ from: digits, timestamp: Math.floor(Date.now() / 1000).toString(), ...message }] } }] }] });
        if (hook.backStatus !== 200) throw new Error(`webhook da mídia (massa): ${hook.backBody}`);
      }
      lot.note('Conversa 8 (anexo que o WhatsApp não entrega)', `${media!.url} · uma imagem que o WhatsApp de mentira não entrega e, depois, o PDF "${fileName}" · guardar anexos ligado no canal`, { for: ['CE-07'] });
      const [unstable] = await inboundConversations(lot, [{ text: 'Oi! Pode confirmar a minha festa?' }]);
      // O provider tenta 2 vezes por envio no e2e: as 2 recusas derrubam o envio síncrono, e o reenvio sai.
      await fakeWhatsApp.failMessagesTo(unstable!.phone, 2);
      lot.note('Conversa 9 (WhatsApp fora no próximo envio)', `${unstable!.url} · número ${unstable!.phone} · o WhatsApp de mentira recusa as 2 próximas chamadas para este número`, { for: ['CE-08'] });
    },
  },
  {
    flow: '11.3',
    summary: 'Uma empresa própria do sino com 6 usuários de perfil Gestor e um Financeiro, um para cada cenário, todos com o sino em 3 avisos não lidos (duas recusas de escalação, cada uma sobre uma festa, e o lembrete "Preparar brinquedos" de uma locação, que pede ciência), um colaborador do Portal escalado numa festa (para recusar) e um colaborador sem acesso ao Portal e sem celular; uma empresa nova sem aviso nenhum, uma empresa própria com 2 mensagens ao cliente aguardando o ok (e o aviso de resumo no sino do Dono), outra empresa própria com os avisos "Repertório atrasado" e "Repertório para avaliar" no sino do Dono e a outra empresa da massa com um aviso não lido.',
    run: async (lot) => {
      // Etapa 566 — o sino é por pessoa e o da empresa do lote recebe os avisos de todos os fluxos: os logins e os avisos vivem numa empresa própria.
      const bell = await inOwnCompany(lot, 'a9', bellCompany);
      const at = `da ${bell.company.name}`;
      bell.result.notices.events.forEach((line, i) => lot.note(`Aviso ${i + 1} ${at} (sobre uma festa)`, line));
      lot.note(`Aviso 3 ${at} (pede ciência)`, bell.result.notices.rental);
      bell.result.users.forEach((u, i) =>
        lot.note(`Gestor ${i + 1} do sino (${bell.company.name}, 3 avisos não lidos)`, `Login: ${u.email} · Senha: ${u.password}`, { for: [['CF-01'], ['CF-02'], ['CF-03'], ['CF-04', 'CF-07'], ['CE-02'], ['CE-03']][i] }),
      );
      const { financial, declines, later, silent } = bell.result;
      lot.note(`Financeiro do sino (${bell.company.name}, 3 avisos não lidos, um pede ciência)`, `Login: ${financial.email} · Senha: ${financial.password}`, { for: ['CE-05', 'CE-06'] });
      lot.note(`Colaborador escalado, para recusar no CF-07: ${declines.name}`, `${at} · festa de ${later.clientName} em ${brDate(later.eventDate)} · Login do Portal: ${declines.login!.email} · Senha: ${declines.login!.password}`, { for: ['CF-07'] });
      lot.note(`Colaborador sem Portal e sem celular: ${silent}`, `${at} · sem acesso ao Portal e sem telefone cadastrado`, { for: ['CE-03'] });
      noteAccounts(lot, 'Empresa nova, sem aviso nenhum', await companyAccounts(lot, 'semaviso113', 1, { confirmed: true, onboarded: true }), { for: [['CE-01']] });
      // CF-05: o aviso de resumo da fila nasce onde há mensagens ao cliente aguardando: numa empresa própria.
      const queue = await reminderCompany(lot, 'sino113', 1);
      noteOwnCompany(lot, 'Empresa com mensagens ao cliente aguardando', queue.account, ['2 mensagens aguardando o ok · aviso "Mensagens ao cliente aguardando seu ok" no sino do Dono'], { for: ['CF-05'] });
      const other = await otherCompanyWithData(lot);
      seedUnreadNotificationDirect(other.tenantId, userIdByEmailDirect(other.email), `Aviso da outra empresa ${lot.id}`);
      await noteOtherCompany(lot, undefined, { for: ['CE-04'] });
      const repertoire = await inOwnCompany(lot, 'a8', repertoireNoticesCompany);
      lot.note(`Empresa dos avisos do repertório: ${repertoire.company.name}`, `${ownerLogin(repertoire.company)} · ${repertoire.result}`, { for: ['CF-06'] });
    },
  },
  {
    flow: '11.4',
    summary: 'Uma empresa própria com o lembrete ao cliente ligado, 4 festas de clientes próprios com 3 parcelas cada (vencimentos em 3, 7 e 10 dias) e a rotina diária rodada: 8 mensagens por e-mail aguardando o ok, e o login do Financeiro; outra com o WhatsApp e o modelo de lembrete aprovados, 1 festa e 2 mensagens por e-mail e WhatsApp; uma terceira com a cobrança por IA ligada, uma parcela que vence em 3 dias e nenhuma mensagem; e a outra empresa da massa com os resumos "Evento confirmado" dela aguardando (um por festa aceita nela).',
    run: async (lot) => {
      const queue = await reminderCompany(lot, 'fila114', 4);
      noteOwnCompany(lot, 'Empresa das mensagens ao cliente', queue.account, [`Login do Financeiro: ${queue.financial.email} · Senha: ${queue.financial.password}`, '8 mensagens aguardando o ok'], { for: ['CE-01', 'CE-07'] });
      noteReminderMessages(lot, queue.account.name, queue.messages, 'só por e-mail', {
        for: [['CF-01', 'CE-04', 'CE-05', 'CE-08', 'CE-12'], ['CF-02'], ['CF-05'], ['CE-01'], ['CE-03'], ['CF-04'], ['CF-04'], ['CF-04']],
      });
      // CF-03: os dois canais pedem o WhatsApp com o modelo de lembrete aprovado, numa empresa própria (a do lote fica só com o e-mail, CE-12).
      const both = await reminderCompany(lot, 'canais114', 1, true);
      noteOwnCompany(lot, 'Empresa com WhatsApp nas mensagens ao cliente', both.account, ['WhatsApp conectado com o modelo de lembrete de pagamento aprovado · 2 mensagens com e-mail e WhatsApp aguardando o ok'], { for: ['CF-03'] });
      noteReminderMessages(lot, both.account.name, both.messages, 'por e-mail e WhatsApp', { for: [['CF-03'], []] });
      // CE-13: a cobrança por IA ligada numa empresa própria; o lembrete não nasce, o aviso interno sim.
      const { account, api } = await ownCompany(lot, 'ia114');
      try {
        await apiSetSettingParameter(api, 'FINANCIAL_INSTALLMENT_REMINDER_NOTIFY_CLIENT', 'true');
        await apiSetSettingParameter(api, BUDGET_ACCEPTED_SUMMARY_ENABLED, 'false');
        await apiSetAiFeature(api, 'ai_dunning', true);
        const { eventId } = await setupAcceptedEvent(api, { budget: { eventDate: dayPlus(30), eventLocation: lot.rng.pick(VENUES) } });
        const { eventTotal } = await apiGetPaymentSummary(api, eventId);
        await apiCreatePaymentPlan(api, eventId, [{ order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate: tenantDayPlus(3) }]);
        await apiTriggerDailyJob(api);
        noteOwnCompany(lot, 'Empresa com a cobrança por IA ligada', account, [`festa com parcela única que vence em ${brDate(tenantDayPlus(3))} · rotina diária já rodada`], { for: ['CE-13'] });
      } finally {
        await api.dispose();
      }
      await noteOtherCompanySummary(lot, { for: ['CE-11'] });
    },
  },
  {
    flow: '11.5',
    summary: 'Uma empresa própria com o lembrete ao cliente ligado, 3 festas de clientes próprios com 3 parcelas cada (vencimentos em 3, 7 e 10 dias) e a rotina diária rodada: 6 mensagens por e-mail aguardando o ok, o aviso "Mensagens ao cliente aguardando seu ok" no sino do Dono e do Financeiro e o número 6 no menu; a outra empresa da massa com os resumos "Evento confirmado" dela aguardando (um por festa aceita nela); e 2 empresas próprias com a IA e o WhatsApp, 3 campanhas de aniversário e 2 cobranças sugeridas aguardando (uma com as duas IAs ligadas, outra com a cobrança desligada depois de gerar).',
    run: async (lot) => {
      const queue = await reminderCompany(lot, 'aviso115', 3);
      noteOwnCompany(lot, 'Empresa das mensagens ao cliente', queue.account, ['6 mensagens aguardando o ok · aviso no sino do Dono'], { for: ['CF-01', 'CE-03'] });
      lot.note(`Financeiro da ${queue.account.name}`, `Login: ${queue.financial.email} · Senha: ${queue.financial.password} · aviso no sino e o número 6 no menu`, { for: ['CF-02'] });
      noteReminderMessages(lot, queue.account.name, queue.messages, 'só por e-mail');
      await noteOtherCompanySummary(lot, { for: ['CE-03'] });
      const band = await aiSuggestionsCompany(lot, 'faixa115', false);
      noteOwnCompany(lot, 'Empresa com as sugestões da IA', band, ['"Campanhas de aniversário" e "Cobrança humanizada" ligadas · 3 campanhas de aniversário e 2 cobranças sugeridas aguardando aprovação'], { for: ['CF-03'] });
      const off = await aiSuggestionsCompany(lot, 'semcobranca115', true);
      noteOwnCompany(lot, 'Empresa com a cobrança por IA desligada', off, ['3 campanhas de aniversário e 2 cobranças sugeridas aguardando · "Cobrança humanizada" desligada depois de gerar'], { for: ['CE-02'] });
    },
  },
  {
    flow: '11.6',
    summary: 'O WhatsApp da empresa conectado com o modelo "evento_confirmado" aprovado e o resumo ligado; 2 orçamentos enviados com o link do cliente, 3 festas aceitas pelo link com o card "Evento confirmado" aguardando o ok, um orçamento comunitário em rascunho, um enviado de cliente sem e-mail e sem celular, 2 empresas próprias com um orçamento enviado cada (uma com o resumo desligado, outra sem WhatsApp), os logins de Administrador, Gestor e Financeiro e o login da outra empresa da massa.',
    run: async (lot) => {
      await apiSetSettingParameter(lot.api, BUDGET_ACCEPTED_SUMMARY_ENABLED, 'true');
      const phoneNumberId = await whatsappChannel(lot);
      lot.note('Canal de WhatsApp da empresa do lote', `conectado, com o modelo "evento_confirmado" aprovado · identificador do número: ${phoneNumberId}`);
      noteBudgetStates(lot, ['Sent', 'Sent'], await budgetsIn(lot, ['Sent', 'Sent'], 140), { for: [['CF-01', 'CF-03'], ['CF-02']] });
      const accepted = await acceptedEvents(lot, 150);
      noteEvents(lot, 'aceita pelo link, card "Evento confirmado" aguardando o ok', accepted, (e) => `${lot.frontUrl}/app/events/${e.id}`, { for: [['CE-01'], ['CE-02'], ['CE-10']] });
      const acts = await activities(lot);
      const [school] = randomPeople(lot.rng, lot.id, 1, 'escola116');
      const schoolClient = await apiCreateClient(lot.api, { name: `Escola ${school!.name.split(' ')[1]} ${lot.id}`, email: school!.email, phone: school!.phone, document: randomCpf(lot.rng) });
      const community = await apiCreateBudget(lot.api, { clientId: schoolClient.id, activityIds: [acts[0]!.id], eventDate: lot.freeDay(dayPlus(175)), childrenCount: 20, eventLocation: lot.rng.pick(VENUES), chargeMode: 'Community' });
      lot.note('Orçamento comunitário em rascunho', `${lot.frontUrl}/app/budgets/${community.id}`, { for: ['CE-04'] });
      const [silent] = randomPeople(lot.rng, lot.id, 1, 'semcontato116');
      const silentClient = await apiCreateClient(lot.api, { name: silent!.name, email: silent!.email, phone: silent!.phone, document: silent!.cpf });
      // Etapa 566 — o cadastro exige telefone (`CreateClientValidator`), a edição não (`UpdateClientValidator`): tiram-se e-mail e telefone pelo PUT, mantendo o resto.
      const current = await readJson<{ type: string; name: string; document: string | null; address: unknown; status: string }>(await lot.api.get(`/api/clients/${silentClient.id}`));
      await assertOk(
        await lot.api.put(`/api/clients/${silentClient.id}`, { data: { type: current.type, name: current.name, document: current.document, address: current.address, status: current.status, email: null, phone: null } }),
        'PUT /api/clients/{id} sem contato (massa 11.6)',
      );
      const silentDate = lot.freeDay(dayPlus(180));
      const silentBudget = await apiCreateBudget(lot.api, { clientId: silentClient.id, activityIds: [acts[1]!.id], eventDate: silentDate, childrenCount: 12, eventLocation: lot.rng.pick(VENUES) });
      lot.note(`Orçamento enviado de cliente sem e-mail e sem celular: ${silent!.name}`, `festa em ${brDate(silentDate)} · link do cliente: ${frontLink(lot, (await apiSendBudget(lot.api, silentBudget.id)).publicUrl)}`, { for: ['CE-05'] });
      const off = await ownCompany(lot, 'resumooff116');
      try {
        await apiSetSettingParameter(off.api, BUDGET_ACCEPTED_SUMMARY_ENABLED, 'false');
        const b = await sentBudgetIn(lot, off.api, 'cliente.resumooff116', 40);
        noteOwnCompany(lot, 'Empresa com o resumo desligado', off.account, [`orçamento enviado de ${b.clientName} para ${brDate(b.eventDate)} · link do cliente: ${b.link}`], { for: ['CE-03'] });
      } finally {
        await off.api.dispose();
      }
      const noWhatsapp = await ownCompany(lot, 'semwhats116');
      try {
        const b = await sentBudgetIn(lot, noWhatsapp.api, 'cliente.semwhats116', 45);
        noteOwnCompany(lot, 'Empresa sem WhatsApp', noWhatsapp.account, [`orçamento enviado de ${b.clientName} (com e-mail e celular) para ${brDate(b.eventDate)} · link do cliente: ${b.link}`], { for: ['CE-06'] });
      } finally {
        await noWhatsapp.api.dispose();
      }
      await noteRoleUsers(lot);
      await noteOtherCompany(lot, undefined, { for: ['CE-10'] });
    },
  },
  {
    flow: '11.9',
    summary: '2 empresas próprias com o WhatsApp conectado e uma mensagem de um número novo já recebida, uma com "Criar lead automaticamente pelo WhatsApp" desligado (só a conversa, com um Financeiro) e outra com ele ligado (a mensagem virou lead); uma empresa própria com a Inteligência de Conversas no plano, a leitura desligada e um Gestor; uma empresa sem a Inteligência de Conversas e uma com o WhatsApp no plano, sem número conectado.',
    run: async (lot) => {
      const off = await autoLeadCompany(lot, 'leadoff119', false);
      try {
        noteOwnCompany(lot, 'Empresa do lead automático desligado', off.wa.account, [waLine(off.wa), 'a chave já está desligada', `${off.message}, sem lead`], { for: ['CF-01', 'CF-03'] });
        const financial = seedUserWithRoleDirect({ tenantId: off.wa.account.tenantId, role: 'Financial', emailPrefix: `financeiro119.${lot.id}` });
        lot.note(`Financeiro da ${off.wa.account.name}`, `Login: ${financial.email} · Senha: ${financial.password}`, { for: ['CE-03'] });
      } finally {
        await off.wa.api.dispose();
      }
      const on = await autoLeadCompany(lot, 'leadon119', true);
      try {
        noteOwnCompany(lot, 'Empresa do lead automático ligado', on.wa.account, [waLine(on.wa), 'a chave está ligada', `${on.message}, com o lead dela no quadro`], { for: ['CF-01', 'CF-03'] });
      } finally {
        await on.wa.api.dispose();
      }
      const reading = await waCompany(lot, 'ia119');
      await reading.api.dispose();
      enableFeatureFlagDirect(reading.account.tenantId, 'feature_ai');
      enableFeatureFlagDirect(reading.account.tenantId, 'feature_ai_conversations');
      const manager = seedUserWithRoleDirect({ tenantId: reading.account.tenantId, role: 'Manager', emailPrefix: `gestor119.${lot.id}` });
      noteOwnCompany(
        lot,
        'Empresa da IA das conversas',
        reading.account,
        ['Inteligência de Conversas no plano, leitura nunca ligada', `Gestor: ${manager.email} · Senha: ${manager.password}`, `${lot.frontUrl}/app/conversation-intelligence/config`],
        { for: ['CF-02', 'CE-01', 'CE-02', 'CE-05'] },
      );
      const [noAi] = await companyAccounts(lot, 'semia119', 1, { confirmed: true, onboarded: true });
      noteOwnCompany(lot, 'Empresa sem a Inteligência de Conversas', noAi!, ['sem o add-on'], { for: ['CE-04'] });
      const [noChannel] = await companyAccounts(lot, 'semcanal119', 1, { confirmed: true, onboarded: true });
      enableWhatsAppFeaturesDirect(noChannel!.tenantId);
      noteOwnCompany(lot, 'Empresa com o WhatsApp por conectar', noChannel!, ['WhatsApp no plano, nenhum número conectado'], { for: ['CE-06'] });
    },
  },
];
