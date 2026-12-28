import { APIRequestContext } from '@playwright/test';
import {
  apiAddCollaboratorSkill,
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiCreateCollaborator,
  apiCreateCollaboratorLevel,
  apiCreateEventCategory,
  apiCreatePackage,
  apiCreateProduct,
  apiCreateSkill,
  apiFindOrCreateSkill,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiAssignCollaborator,
  apiCancelBudget,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiCreateBudget,
  apiCreatePaymentPlan,
  apiCreatePublicEvent,
  apiCreateTicketSaleLink,
  apiCreateTicketType,
  apiGetPaymentSummary,
  apiIssueEventFormLink,
  apiRegisterPayment,
  apiSendBudget,
  apiStartEvent,
  apiUpdateBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  setupCommunityEvent,
} from '../../helpers/api-event-flow';
import { createApiContext, createBearerApiContext, loginViaApi, signupAndConfirm } from '../../helpers/api-client';
import {
  completeEventInThePastDirect,
  enableFeatureFlagDirect,
  ensureTriggerWhatsAppTemplateDirect,
  execSql,
  expireBudgetPublicLinkDirect,
  seedCollaboratorPortalUserDirect,
  seedConnectedWhatsappTenantDirect,
  seedUserWithRoleDirect,
  setBudgetStatusDirect,
  seedBirthdayCampaignDirect,
} from '../../helpers/db-helper';
import { addCompanyExpense, addEventExpense } from '../../helpers/monthly-expenses';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { apiConversationIdByPhone, receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import { setupReservedRental } from '../../helpers/rental-preparation';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import {
  apiCreateActiveContractTemplate,
  setupAcceptedEvent,
  setupDraftContract,
  setupPaidEvent,
} from '../../helpers/setup-flows';
import { SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, SUPER_ADMIN_TOTP_SECRET } from '../../helpers/super-admin-session';
import { frontLink, Lot, LOT_PASSWORD, NoteFor, NotesFor } from './lot';
import {
  ACTIVITY_NAMES,
  brDate,
  dayPlus,
  EVENT_CATEGORY_NAMES,
  PACKAGE_NAMES,
  PARTNER_NAMES,
  Person,
  PRODUCT_NAMES,
  randomAddress,
  randomCnpj,
  randomCompanyName,
  randomCpf,
  randomMobile,
  randomPeople,
  SKILL_NAMES,
  VENUES,
} from './random';

/**
 * Construtores da massa. Dois tipos:
 *
 * - CADASTRO (clientes, atividades, equipe...): `lot.once`, um conjunto por
 *   lote, dividido entre os fluxos. Quem testa não gasta cadastro.
 * - MOVIMENTO (orçamento, festa, locação, contrato...): um conjunto NOVO a cada
 *   chamada, porque o teste manual consome o registro (aceitar, pagar,
 *   cancelar). Cada fluxo recebe os seus três e não disputa com o vizinho.
 *
 * Tudo passa pelos helpers do e2e (`helpers/`): a carga usa a mesma API que os
 * specs exercitam, e quebra junto com eles quando o contrato muda.
 */

export const RECORDS_PER_FLOW = 3;

export interface Named {
  id: string;
  name: string;
}

export type SeededClient = Person & { id: string };

/** Plano em que o signup deixa a empresa do lote (`SignupOptions.DefaultTrialPlanCode` do back). */
export const SIGNUP_PLAN_CODE = 'plan_professional';

/**
 * Liga um add-on da empresa do lote, uma vez.
 *
 * [ALERTA] O `feature` é chamado no meio da carga, quando a empresa do lote já
 * usou o sistema (orçamento, festa), e o back guarda o efetivo de entitlements
 * por 60 s, invalidado só pela gravação do EF (PLANO-PERFORMANCE §3): o INSERT
 * do `enableFeatureFlagDirect` sozinho daria 403 na chamada seguinte. Por isso,
 * depois do SQL, o plano do signup é reaplicado pelo painel
 * (`apiChangeTenantPlanBySuperAdmin`), que invalida o cache e leva o add-on junto.
 */
export function feature(lot: Lot, key: string): Promise<void> {
  return lot.once(`feature:${key}`, async () => {
    enableFeatureFlagDirect(lot.company.tenantId, key);
    await apiChangeTenantPlanBySuperAdmin(lot.company.tenantId, SIGNUP_PLAN_CODE);
  });
}

// ───────────────────────────── cadastro (um por lote) ─────────────────────────────

export function clients(lot: Lot): Promise<SeededClient[]> {
  return lot.once('clients', async () => {
    const out: SeededClient[] = [];
    for (const p of randomPeople(lot.rng, lot.id, RECORDS_PER_FLOW, 'cliente')) {
      const created = await apiCreateClient(lot.api, { name: p.name, email: p.email, phone: p.phone, document: p.cpf });
      out.push({ ...p, id: created.id });
    }
    return out;
  });
}

export function activities(lot: Lot): Promise<Array<Named & { price: number }>> {
  return lot.once('activities', async () => {
    const out: Array<Named & { price: number }> = [];
    for (const name of lot.rng.take(ACTIVITY_NAMES, RECORDS_PER_FLOW)) {
      const price = lot.rng.int(3, 9) * 10;
      const created = await apiCreateActivity(lot.api, { name, price, description: `${name} para festas infantis` });
      out.push({ id: created.id, name, price });
    }
    return out;
  });
}

export function products(lot: Lot): Promise<Named[]> {
  return lot.once('products', async () => {
    const out: Named[] = [];
    for (const name of lot.rng.take(PRODUCT_NAMES, RECORDS_PER_FLOW)) {
      const created = await apiCreateProduct(lot.api, { name, unitCost: lot.rng.int(2, 30) });
      out.push({ id: created.id, name });
    }
    return out;
  });
}

export function packages(lot: Lot): Promise<Named[]> {
  return lot.once('packages', async () => {
    const acts = await activities(lot);
    const out: Named[] = [];
    const names = lot.rng.take(PACKAGE_NAMES, RECORDS_PER_FLOW);
    for (let i = 0; i < names.length; i++) {
      const activityIds = [acts[i % acts.length]!.id, acts[(i + 1) % acts.length]!.id];
      const created = await apiCreatePackage(lot.api, { name: names[i]!, activityIds });
      out.push({ id: created.id, name: names[i]! });
    }
    return out;
  });
}

export function eventCategories(lot: Lot): Promise<Named[]> {
  return lot.once('eventCategories', async () => {
    const out: Named[] = [];
    for (const base of lot.rng.take(EVENT_CATEGORY_NAMES, RECORDS_PER_FLOW)) {
      // o catálogo da empresa nova já traz categorias padrão: o id do lote evita o nome repetido
      const name = `${base} ${lot.id}`;
      const created = await apiCreateEventCategory(lot.api, { group: 'Festa', name });
      out.push({ id: created.id, name });
    }
    return out;
  });
}

/** Parceiros: clientes PJ marcados como parceiro (salão, escola, buffet). */
export function partners(lot: Lot): Promise<Array<Named & { cnpj: string }>> {
  return lot.once('partners', async () => {
    const out: Array<Named & { cnpj: string }> = [];
    for (const name of lot.rng.take(PARTNER_NAMES, RECORDS_PER_FLOW)) {
      const cnpj = randomCnpj(lot.rng);
      const res = await lot.api.post('/api/clients', {
        data: { type: 'PJ', name, document: cnpj, phone: randomMobile(lot.rng), isPartner: true, partnerCategory: 'Buffet' },
      });
      await assertOk(res, 'criar parceiro');
      out.push({ id: (await readJson<{ id: string }>(res)).id, name, cnpj });
    }
    return out;
  });
}

export function collaborators(lot: Lot): Promise<Array<Person & { id: string }>> {
  return lot.once('collaborators', async () => {
    // o nível dá custo de equipe ao orçamento (sem ele a estimativa sai incompleta)
    await apiCreateCollaboratorLevel(lot.api, { baseValue: 120, name: `Recreador ${lot.id}` });
    const out: Array<Person & { id: string }> = [];
    for (const p of randomPeople(lot.rng, lot.id, RECORDS_PER_FLOW, 'equipe')) {
      const created = await apiCreateCollaborator(lot.api, { name: p.name, email: p.email, phone: p.phone });
      out.push({ ...p, id: created.id });
    }
    return out;
  });
}

/** Três habilidades do catálogo, uma em cada colaborador. */
export function skills(lot: Lot): Promise<Array<Named & { collaboratorName: string }>> {
  return lot.once('skills', async () => {
    const team = await collaborators(lot);
    const out: Array<Named & { collaboratorName: string }> = [];
    const names = lot.rng.take(SKILL_NAMES, RECORDS_PER_FLOW);
    for (let i = 0; i < names.length; i++) {
      const skill = await apiFindOrCreateSkill(lot.api, names[i]!);
      await apiAddCollaboratorSkill(lot.api, team[i]!.id, skill.id);
      out.push({ id: skill.id, name: names[i]!, collaboratorName: team[i]!.name });
    }
    return out;
  });
}

export interface SeededLogin {
  role: string;
  email: string;
  password: string;
}

const ROLE_LABEL: Record<string, string> = {
  Admin: 'Administrador',
  Manager: 'Gestor',
  Financial: 'Financeiro',
};

/** Um usuário de cada perfil interno (Administrador, Gestor, Financeiro), com login. */
export function roleUsers(lot: Lot): Promise<SeededLogin[]> {
  return lot.once('roleUsers', async () => {
    const out: SeededLogin[] = [];
    for (const role of ['Admin', 'Manager', 'Financial'] as const) {
      const user = seedUserWithRoleDirect({ tenantId: lot.company.tenantId, role, emailPrefix: `${role.toLowerCase()}.${lot.id}` });
      const login = { role: ROLE_LABEL[role]!, email: user.email, password: user.password };
      lot.addLogin({ role: `Perfil ${login.role}`, url: `${lot.frontUrl}/auth/login`, email: login.email, password: login.password });
      out.push(login);
    }
    return out;
  });
}

/** Acesso ao Portal para cada colaborador do lote. */
export function portalUsers(lot: Lot): Promise<Array<SeededLogin & { collaboratorId: string; name: string }>> {
  return lot.once('portalUsers', async () => {
    const team = await collaborators(lot);
    const out: Array<SeededLogin & { collaboratorId: string; name: string }> = [];
    for (const c of team) {
      const user = seedCollaboratorPortalUserDirect({
        tenantId: lot.company.tenantId,
        collaboratorId: c.id,
        emailPrefix: `portal.${lot.id}`,
      });
      lot.addLogin({
        role: `Portal do colaborador: ${c.name}`,
        url: `${lot.frontUrl}/auth/login`,
        email: user.email,
        password: user.password,
        note: 'cai direto no Portal',
      });
      out.push({ role: 'Portal', email: user.email, password: user.password, collaboratorId: c.id, name: c.name });
    }
    return out;
  });
}

/** O Super Admin de desenvolvimento (um só no banco; o código de 6 dígitos sai do segredo). */
export function superAdminLogin(lot: Lot): void {
  lot.addLogin({
    role: 'Super Admin (painel da plataforma)',
    url: lot.superAdminUrl,
    email: SUPER_ADMIN_EMAIL,
    password: SUPER_ADMIN_PASSWORD,
    note: `código de 6 dígitos: cadastre o segredo ${SUPER_ADMIN_TOTP_SECRET} num app autenticador`,
  });
}

// ───────────────────────────── fichas (dados para digitar) ─────────────────────────────

/** Três pessoas sorteadas para digitar num formulário de cadastro (nada é gravado no banco). */
export function inputPeople(lot: Lot, tag: string): Person[] {
  return randomPeople(lot.rng, lot.id, RECORDS_PER_FLOW, tag);
}

export function personSheet(p: Person): string {
  return `Nome: ${p.name} · E-mail: ${p.email} · Celular: ${p.phone} · CPF: ${p.cpf}`;
}

export function companySheet(lot: Lot, index: number): string {
  const [owner] = randomPeople(lot.rng, lot.id, 1, `nova${index}`);
  const address = randomAddress(lot.rng);
  return (
    `Empresa: ${randomCompanyName(lot.rng, `${lot.id}-${index}`)} · CNPJ: ${randomCnpj(lot.rng)} · ` +
    `Responsável: ${owner!.name} · E-mail: ${owner!.email} · Celular: ${owner!.phone} · Senha: Massa@12345 · ` +
    `Endereço: ${address.street}, ${address.number}, ${address.neighborhood}, Curitiba/PR, CEP 80010-100`
  );
}

// ───────────────────────────── movimento (novo a cada chamada) ─────────────────────────────

export interface SeededBudget {
  id: string;
  clientName: string;
  eventDate: string;
  venue: string;
  activityName: string;
}

function describeBudget(b: SeededBudget): string {
  return `Cliente ${b.clientName} · festa em ${brDate(b.eventDate)} · ${b.venue} · atividade ${b.activityName}`;
}

/** Três orçamentos em rascunho, um por cliente do lote, em datas e locais diferentes. */
export async function draftBudgets(lot: Lot, firstDay = 30): Promise<SeededBudget[]> {
  const [cs, acts] = [await clients(lot), await activities(lot)];
  const venues = lot.rng.take(VENUES, RECORDS_PER_FLOW);
  const out: SeededBudget[] = [];
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    // Cada orçamento num dia só dele, como as festas (`lot.freeDay`): aceito depois e com equipe, ele não pode cair no dia de outra festa do lote.
    const eventDate = lot.freeDay(dayPlus(firstDay + i * 7 + lot.rng.int(0, 3)));
    const created = await apiCreateBudget(lot.api, {
      clientId: cs[i]!.id,
      activityIds: [acts[i]!.id],
      eventDate,
      childrenCount: 10 + i * 5,
      eventLocation: venues[i]!,
    });
    out.push({ id: created.id, clientName: cs[i]!.name, eventDate, venue: venues[i]!, activityName: acts[i]!.name });
  }
  return out;
}

export type SentBudget = SeededBudget & { publicUrl: string };

/** Três orçamentos já ENVIADOS ao cliente, cada um com o link público da proposta. */
export async function sentBudgets(lot: Lot, firstDay = 30): Promise<SentBudget[]> {
  const out: SentBudget[] = [];
  for (const b of await draftBudgets(lot, firstDay)) {
    const sent = await apiSendBudget(lot.api, b.id);
    out.push({ ...b, publicUrl: sent.publicUrl });
  }
  return out;
}

export type AcceptedBudgetWithNews = SentBudget & { eventId: string; news: string; partnerSale: boolean };

/** Quita a festa numa parcela única por Pix (o pagamento entra no resumo do cliente pelo valor). */
async function payInFull(lot: Lot, eventId: string): Promise<number> {
  const { eventTotal } = await apiGetPaymentSummary(lot.api, eventId);
  const plan = await apiCreatePaymentPlan(lot.api, eventId, [
    { order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate: dayPlus(10) },
  ]);
  await apiRegisterPayment(lot.api, eventId, { amount: eventTotal, method: 'Pix', installmentId: plan.installments[0]!.id });
  return eventTotal;
}

/**
 * Etapa 319 — orçamentos ACEITOS pelo link do cliente, cada um com a festa e
 * novidades para o bloco "Acompanhe seu evento" da página pública: só o aceite;
 * o aceite e o pagamento; o aceite, o pagamento e uma pessoa da equipe
 * confirmada; e uma venda via parceiro paga, cujo bloco não mostra o pagamento.
 */
export async function acceptedBudgetsWithNews(lot: Lot): Promise<AcceptedBudgetWithNews[]> {
  const [team, salons, acts] = [await collaborators(lot), await partners(lot), await activities(lot)];
  const direct = await sentBudgets(lot, 50);
  const partnerDate = dayPlus(80 + lot.rng.int(0, 3));
  const partnerVenue = lot.rng.pick(VENUES);
  const partnerBudget = await apiCreateBudget(lot.api, {
    clientId: salons[0]!.id,
    activityIds: [acts[0]!.id],
    eventDate: partnerDate,
    childrenCount: 20,
    eventLocation: partnerVenue,
    partnerSale: { endCustomerName: randomPeople(lot.rng, lot.id, 1, 'familia')[0]!.name },
  });
  const partnerSent = await apiSendBudget(lot.api, partnerBudget.id);
  const all: Array<SentBudget & { partnerSale: boolean }> = [
    ...direct.map((b) => ({ ...b, partnerSale: false })),
    { id: partnerBudget.id, clientName: salons[0]!.name, eventDate: partnerDate, venue: partnerVenue, activityName: acts[0]!.name, publicUrl: partnerSent.publicUrl, partnerSale: true },
  ];

  const publicApi = await createPublicApiContext();
  const out: AcceptedBudgetWithNews[] = [];
  try {
    for (let i = 0; i < all.length; i++) {
      const b = all[i]!;
      const accepted = await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(b.publicUrl));
      const news = ['proposta aceita'];
      if (i >= 1) {
        const paid = await payInFull(lot, accepted.eventId);
        news.push(`pagamento de R$ ${paid.toFixed(2).replace('.', ',')} recebido por Pix${b.partnerSale ? ' (não aparece no bloco: venda via parceiro)' : ''}`);
      }
      if (i === 2) {
        const member = team[0]!;
        await apiAssignCollaborator(lot.api, accepted.eventId, member.id, { isLeader: true });
        await apiConfirmCollaborator(lot.api, accepted.eventId, member.id);
        news.push(`${member.name} escalado e confirmado`);
      }
      out.push({ ...b, eventId: accepted.eventId, news: news.join(', ') });
    }
  } finally {
    await publicApi.dispose();
  }
  return out;
}

export function noteBudgets(lot: Lot, state: string, list: SeededBudget[], opts?: NotesFor): void {
  list.forEach((b, i) => {
    const link = 'publicUrl' in b ? ` · link do cliente: ${frontLink(lot, (b as SentBudget).publicUrl)}` : '';
    lot.note(`Orçamento ${i + 1} (${state})`, `${describeBudget(b)}${link}`, { for: opts?.for?.[i] });
  });
}

export interface SeededEvent {
  id: string;
  budgetId: string;
  clientId: string;
  clientName: string;
  eventDate: string;
  venue: string;
  activityName: string;
  total: number;
}

function describeEvent(e: SeededEvent): string {
  return `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · atividade ${e.activityName}`;
}

export interface EventSlot {
  date: string;
  startTime?: string;
  endTime?: string;
  /** Atividade da festa; omitida = a do cadastro do lote, na ordem. */
  activity?: Named;
  /** Mantém a data pedida mesmo que outra festa do lote já a use (fim de semana da escalação). */
  fixedDate?: boolean;
  /** Categoria do orçamento: a festa herda as tarefas do modelo dela no aceite. Omitida = sem categoria. */
  eventCategoryId?: string;
  /** Cliente da festa; omitido = o do cadastro do lote, na ordem. */
  client?: { id: string; name: string };
}

/** Uma festa já ACEITA pelo cliente (orçamento enviado e aceito) em cada horário dado. */
export async function acceptedEventsAt(lot: Lot, slots: EventSlot[]): Promise<SeededEvent[]> {
  const [cs, acts] = [await clients(lot), await activities(lot)];
  // mais festas que locais: os locais se repetem na ordem
  const venues = lot.rng.take(VENUES, slots.length);
  const out: SeededEvent[] = [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const date = slot.fixedDate ? slot.date : lot.freeDay(slot.date);
    const client = slot.client ?? cs[i % cs.length]!;
    const venue = venues[i % venues.length]!;
    const activity = slot.activity ?? acts[i % acts.length]!;
    const accepted = await setupAcceptedEvent(lot.api, {
      clientId: client.id,
      activityIds: [activity.id],
      budget: {
        eventDate: date,
        childrenCount: 10 + i * 5,
        eventLocation: venue,
        ...(slot.startTime ? { startTime: slot.startTime, endTime: slot.endTime } : {}),
        ...(slot.eventCategoryId ? { eventCategoryId: slot.eventCategoryId } : {}),
      },
    });
    const summary = await apiGetPaymentSummary(lot.api, accepted.eventId);
    out.push({
      id: accepted.eventId,
      budgetId: accepted.orcamentoId,
      clientId: client.id,
      clientName: client.name,
      eventDate: date,
      venue,
      activityName: activity.name,
      total: summary.eventTotal,
    });
  }
  return out;
}

/** `count` festas aceitas (padrão 3), uma por semana a partir de `firstDay` dias à frente. */
export function acceptedEvents(lot: Lot, firstDay = 15, count = RECORDS_PER_FLOW): Promise<SeededEvent[]> {
  const slots = Array.from({ length: count },(_, i) => ({ date: dayPlus(firstDay + i * 7 + lot.rng.int(0, 3)) }));
  return acceptedEventsAt(lot, slots);
}

/** Três festas aceitas cuja atividade usa material: a lista de materiais da festa nasce preenchida. */
export async function checklistEvents(lot: Lot): Promise<Array<SeededEvent & { productName: string; activityId: string }>> {
  const prods = await products(lot);
  const names = lot.rng.take(ACTIVITY_NAMES, RECORDS_PER_FLOW);
  const slots: Array<EventSlot & { activity: Named }> = [];
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const name = `${names[i]!} com material ${lot.id}`;
    const created = await apiCreateActivity(lot.api, {
      name,
      activityProducts: [{ productId: prods[i]!.id, qtyPerChild: 1, isChecklistOnly: true }],
    });
    slots.push({ date: dayPlus(16 + i * 7), activity: { id: created.id, name } });
  }
  const events = await acceptedEventsAt(lot, slots);
  return events.map((e, i) => ({ ...e, productName: prods[i]!.name, activityId: slots[i]!.activity.id }));
}

/** Tarefas do modelo da categoria `taskCategory`; `team` = a equipe vê e marca no Portal. */
export const CATEGORY_TASKS: ReadonlyArray<{ title: string; team: boolean }> = [
  { title: 'Confirmar o horário com o cliente', team: false },
  { title: 'Separar o material', team: true },
  { title: 'Montar a decoração', team: true },
  { title: 'Conferir o bolo', team: false },
];

/** Uma categoria de festa com um modelo de tarefas: a festa aceita nela já nasce com as tarefas. */
export function taskCategory(lot: Lot): Promise<Named> {
  return lot.once('taskCategory', async () => {
    const name = `Festa com tarefas ${lot.id}`;
    const category = await apiCreateEventCategory(lot.api, { group: 'Festa', name });
    for (let i = 0; i < CATEGORY_TASKS.length; i++) {
      const task = CATEGORY_TASKS[i]!;
      const res = await lot.api.post(`/api/event-categories/${category.id}/checklist-templates`, {
        data: { title: task.title, description: null, sortOrder: i + 1, teamCanCheck: task.team },
      });
      await assertOk(res, 'criar tarefa do modelo');
    }
    return { id: category.id, name };
  });
}

/** `count` festas aceitas (padrão 3) na categoria `taskCategory`, cada uma com as tarefas do modelo. */
export async function taskEvents(lot: Lot, firstDay = 75, count = RECORDS_PER_FLOW): Promise<SeededEvent[]> {
  const category = await taskCategory(lot);
  const slots: EventSlot[] = Array.from({ length: count }, (_, i) => ({
    date: dayPlus(firstDay + i * 7 + lot.rng.int(0, 3)),
    eventCategoryId: category.id,
  }));
  return acceptedEventsAt(lot, slots);
}

export function noteEvents(
  lot: Lot,
  state: string,
  list: SeededEvent[],
  extra: (e: SeededEvent, i: number) => string = () => '',
  opts?: NotesFor,
): void {
  list.forEach((e, i) => {
    const more = extra(e, i);
    lot.note(`Festa ${i + 1} (${state})`, `${describeEvent(e)}${more ? ` · ${more}` : ''}`, { for: opts?.for?.[i] });
  });
}

/** Parcela o total em três vencimentos (o último leva o resto dos centavos). */
export async function splitInThree(lot: Lot, event: SeededEvent): Promise<string[]> {
  const part = Math.floor((event.total / 3) * 100) / 100;
  const last = Math.round((event.total - part * 2) * 100) / 100;
  const plan = await apiCreatePaymentPlan(lot.api, event.id, [
    { order: 1, label: 'Sinal', expectedAmount: part, dueDate: dayPlus(3) },
    { order: 2, label: 'Segunda parcela', expectedAmount: part, dueDate: dayPlus(7) },
    { order: 3, label: 'Quitação', expectedAmount: last, dueDate: dayPlus(10) },
  ]);
  return plan.installments.map((i) => i.id);
}

/** Três festas aceitas e QUITADAS (parcela única paga por Pix). */
export async function paidEvents(lot: Lot): Promise<Array<{ id: string; clientName: string; total: number }>> {
  const [cs, acts] = [await clients(lot), await activities(lot)];
  const out: Array<{ id: string; clientName: string; total: number }> = [];
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const paid = await setupPaidEvent(lot.api, {
      clientId: cs[i]!.id,
      activityIds: [acts[i]!.id],
      budget: { eventDate: lot.freeDay(dayPlus(40 + i * 7)), eventLocation: lot.rng.pick(VENUES) },
    });
    out.push({ id: paid.eventId, clientName: cs[i]!.name, total: paid.total });
  }
  return out;
}

/** Escala os colaboradores do lote nas festas dadas: o primeiro como líder; ninguém confirmou ainda. */
export async function staffEvents(lot: Lot, events: SeededEvent[]): Promise<string[]> {
  const team = await collaborators(lot);
  const lines: string[] = [];
  for (let i = 0; i < events.length; i++) {
    const leader = team[i % team.length]!;
    const helper = team[(i + 1) % team.length]!;
    await apiAssignCollaborator(lot.api, events[i]!.id, leader.id, { isLeader: true });
    await apiAssignCollaborator(lot.api, events[i]!.id, helper.id);
    lines.push(`líder ${leader.name}, apoio ${helper.name} (aguardando confirmação)`);
  }
  return lines;
}

const templateCount = new Map<string, number>();

/**
 * O nome do modelo de contrato ativo que a carga cria (`apiCreateActiveContractTemplate`,
 * `setupDraftContract`) na empresa de id `companyId` (o do lote ou o da empresa
 * própria): "Contrato padrão <id>", e do segundo em diante "Contrato padrão <id> (N)",
 * para quem testa achar cada um no "Template" do "Gerar contrato".
 */
export function contractTemplateName(companyId: string): string {
  const n = (templateCount.get(companyId) ?? 0) + 1;
  templateCount.set(companyId, n);
  return n === 1 ? `Contrato padrão ${companyId}` : `Contrato padrão ${companyId} (${n})`;
}

/** Três contratos em rascunho, cada um numa festa aceita própria, com modelo e cláusula ativos. */
export async function draftContracts(lot: Lot): Promise<Array<{ contractId: string; eventId: string }>> {
  // O setupDraftContract liga a assinatura digital por SQL, sem invalidar o cache de entitlements.
  await feature(lot, 'feature_digital_signature');
  const out: Array<{ contractId: string; eventId: string }> = [];
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const c = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
    out.push({ contractId: c.contractId, eventId: c.eventId });
  }
  return out;
}

/** Três locações RESERVADAS, cada uma de um brinquedo com checklist de preparação. */
export async function reservedRentals(lot: Lot, events: SeededEvent[] = []): Promise<Array<{ id: string; typeName: string; assetCode: string; clientName: string; deliveryDate: string }>> {
  await feature(lot, 'feature_equipment_rental');
  const cs = await clients(lot);
  const toys = lot.rng.take(['Pula-pula', 'Tobogã inflável', 'Piscina de bolinhas', 'Cama elástica', 'Castelo inflável'], RECORDS_PER_FLOW);
  const out: Array<{ id: string; typeName: string; assetCode: string; clientName: string; deliveryDate: string }> = [];
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    // com festa: o brinquedo vai para ela, no dia dela
    const deliveryDate = events[i]?.eventDate ?? dayPlus(20 + i * 5);
    const typeName = `${toys[i]!} ${lot.id}`;
    const r = await setupReservedRental(lot.api, lot.company.tenantId, {
      clientId: events[i]?.clientId ?? cs[i]!.id,
      eventId: events[i]?.id ?? null,
      typeName,
      deliveryDate,
      enableAddOn: false,
    });
    out.push({ id: r.rental.id, typeName, assetCode: r.unit.assetCode, clientName: events[i]?.clientName ?? cs[i]!.name, deliveryDate });
  }
  return out;
}

/** `count` ações comunitárias (evento sem cobrança; padrão 3, no máximo 3) já confirmadas. */
export async function communityEvents(lot: Lot, count = RECORDS_PER_FLOW): Promise<Array<{ eventId: string; eventDate: string }>> {
  const out: Array<{ eventId: string; eventDate: string }> = [];
  for (let i = 0; i < count; i++) {
    const eventDate = dayPlus(18 + i * 7);
    const acts = await activities(lot);
    const c = await setupCommunityEvent(lot.api, { eventDate, activityIds: [acts[i]!.id] });
    out.push({ eventId: c.eventId, eventDate });
  }
  return out;
}

/** Três eventos abertos ao público, cada um com um lote de ingresso e o link de venda. */
export async function publicEvents(lot: Lot): Promise<Array<{ id: string; title: string; eventDate: string; saleUrl: string }>> {
  await feature(lot, 'feature_ticketing');
  const titles = lot.rng.take(['Colônia de férias', 'Tarde de brincadeiras', 'Festival de bolhas', 'Manhã de gincana', 'Oficina de circo'], RECORDS_PER_FLOW);
  const out: Array<{ id: string; title: string; eventDate: string; saleUrl: string }> = [];
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const eventDate = dayPlus(12 + i * 7);
    const title = `${titles[i]!} ${lot.id}`;
    const event = await apiCreatePublicEvent(lot.api, { title, eventDate });
    await apiCreateTicketType(lot.api, event.id, { name: 'Pulseira criança', price: 30 + i * 10 });
    const link = await apiCreateTicketSaleLink(lot.api, event.id);
    out.push({ id: event.id, title, eventDate, saleUrl: link.url });
  }
  return out;
}

/** Três registros operacionais (compromisso externo) na agenda, sem orçamento. */
export async function operationalEvents(lot: Lot): Promise<Array<{ id: string; eventDate: string; location: string }>> {
  const places = lot.rng.take(['Reunião com fornecedor', 'Manutenção dos brinquedos', 'Treinamento da equipe', 'Visita técnica ao salão'], RECORDS_PER_FLOW);
  const out: Array<{ id: string; eventDate: string; location: string }> = [];
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const eventDate = dayPlus(60 + i * 3);
    const res = await lot.api.post('/api/events/operational', {
      data: { kind: 'ExternalCommitment', eventDate, startTime: '09:00', endTime: '12:00', location: places[i]!, childrenCount: 10 },
    });
    await assertOk(res, 'criar registro operacional');
    out.push({ id: (await readJson<{ id: string }>(res)).id, eventDate, location: places[i]! });
  }
  return out;
}

export type SeededLead = Named & { phone: string; desiredDate: string | null };

/**
 * Três leads novos no funil. Com `desiredFirstDay`, cada um leva a data
 * desejada (hoje + `desiredFirstDay`, + 3 dias a cada lead) e 10 crianças:
 * o orçamento criado dele mostra "Pedido pelo cliente: … (lead)" (Etapa 310).
 */
export async function leads(lot: Lot, desiredFirstDay?: number): Promise<SeededLead[]> {
  await feature(lot, 'feature_leads');
  const out: SeededLead[] = [];
  const people = randomPeople(lot.rng, lot.id, RECORDS_PER_FLOW, 'lead');
  for (let i = 0; i < people.length; i++) {
    const p = people[i]!;
    const desiredDate = desiredFirstDay === undefined ? null : dayPlus(desiredFirstDay + i * 3);
    const res = await lot.api.post('/api/leads', {
      data: {
        name: p.name,
        whatsAppPhone: p.phone,
        email: p.email,
        source: 'WhatsApp',
        isRecurring: false,
        ...(desiredDate ? { desiredDate, estimatedChildrenCount: 10 } : {}),
      },
    });
    await assertOk(res, 'criar lead');
    out.push({ id: (await readJson<{ id: string }>(res)).id, name: p.name, phone: p.phone, desiredDate });
  }
  return out;
}

/** Uma despesa em cada festa dada e três despesas da empresa, no mês corrente. */
export async function expenses(lot: Lot, events: SeededEvent[]): Promise<string[]> {
  // "Hoje" no fuso da empresa: o relatório do mês compara pelo dia dela, e o dayPlus é UTC.
  const today = tenantDayPlus(0);
  const lines: string[] = [];
  const categories = ['Transporte', 'Lanche', 'Material'];
  for (let i = 0; i < events.length; i++) {
    const amount = 40 + i * 25;
    await addEventExpense(lot.api, events[i]!.id, amount, categories[i % categories.length]!, today);
    lines.push(`despesa da festa: ${categories[i % categories.length]} R$ ${amount},00`);
  }
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    await addCompanyExpense(lot.api, 100 + i * 50, categories[i]!, today);
  }
  return lines;
}

export async function formLinks(lot: Lot, events: SeededEvent[]): Promise<string[]> {
  const out: string[] = [];
  for (const e of events) out.push((await apiIssueEventFormLink(lot.api, e.id)).url);
  return out;
}

const CLAUSE_TITLES = ['Cancelamento e remarcação', 'Uso de imagem', 'Responsabilidade por danos', 'Forma de pagamento', 'Horário e duração'];

/** Cláusulas com a primeira versão ativa, com o título sorteado seguido de `suffix`, na empresa de `api`. */
async function createClauses(lot: Lot, api: APIRequestContext, count: number, suffix: string): Promise<Named[]> {
  const titles = lot.rng.take(CLAUSE_TITLES, count);
  const out: Named[] = [];
  for (let i = 0; i < titles.length; i++) {
    const title = `${titles[i]!} ${suffix}`;
    const body = `Cláusula de ${titles[i]!.toLowerCase()} usada na massa de teste.`;
    const res = await api.post('/api/clauses', {
      // `applicableTo` é flags e o DTO recebe o número (1 = pessoa física)
      data: { title, category: 'Geral', applicableTo: 1, isRequired: false, suggestedOrder: i + 1, bodyHtml: `<p>${body}</p>`, bodyPlain: body },
    });
    await assertOk(res, 'criar cláusula');
    const clause = await readJson<{ id: string }>(res);
    const version = await api.post(`/api/clauses/${clause.id}/versions`, { data: { bodyHtml: `<p>${body}</p>`, bodyPlain: body } });
    await assertOk(version, 'emitir versão da cláusula');
    const issued = await readJson<{ id?: string; versionId?: string }>(version);
    await assertOk(await api.post(`/api/clauses/${clause.id}/versions/${issued.id ?? issued.versionId}/activate`), 'ativar versão da cláusula');
    out.push({ id: clause.id, name: title });
  }
  return out;
}

/** Três cláusulas na biblioteca, cada uma com a primeira versão ativa. */
export function clauses(lot: Lot): Promise<Named[]> {
  return lot.once('clauses', () => createClauses(lot, lot.api, RECORDS_PER_FLOW, lot.id));
}

/**
 * Cláusulas próprias de um fluxo (Etapa 566), com o `tag` no título: o cenário
 * que edita, versiona ou arquiva não mexe nas compartilhadas, que os modelos e
 * contratos dos outros fluxos usam. `api` = a empresa (a do lote, por padrão).
 */
export function ownClauses(lot: Lot, tag: string, count: number, api: APIRequestContext = lot.api): Promise<Named[]> {
  return createClauses(lot, api, count, `${tag} ${lot.id}`);
}

/** Três modelos de contrato em rascunho, cada um já com uma cláusula da biblioteca. */
export function contractTemplates(lot: Lot): Promise<Named[]> {
  return lot.once('contractTemplates', async () => createTemplates(lot, lot.api, await clauses(lot), 'Contrato de festa', lot.company.name));
}

/**
 * Modelos de contrato próprios de um fluxo (Etapa 566), em rascunho, cada um com
 * uma cláusula própria, com o `tag` no nome. `api` = a empresa (a do lote, por padrão).
 */
export async function ownContractTemplates(lot: Lot, tag: string, count: number, api: APIRequestContext = lot.api): Promise<Named[]> {
  return createTemplates(lot, api, await ownClauses(lot, tag, count, api), `Modelo ${tag}`, 'Empresa da massa');
}

async function createTemplates(lot: Lot, api: APIRequestContext, library: Named[], prefix: string, footer: string): Promise<Named[]> {
  const layouts = await api.get('/api/contract-layouts');
  await assertOk(layouts, 'listar layouts de contrato');
  const body = (await layouts.json()) as { data?: Array<{ key: string }> | { items: Array<{ key: string }> } } | Array<{ key: string }>;
  const list = Array.isArray(body) ? body : Array.isArray(body.data) ? body.data : (body.data?.items ?? []);
  const layoutKey = list[0]?.key;
  if (!layoutKey) throw new Error('Catálogo de layouts de contrato vazio');
  const out: Named[] = [];
  for (let i = 0; i < library.length; i++) {
    const name = `${prefix} ${i + 1} ${lot.id}`;
    const res = await api.post('/api/contract-templates', {
      data: { name, description: 'Modelo da massa de teste', type: 'ClientIndividual', layoutKey, header: 'Contrato de prestação de serviços', footer, showLogo: true },
    });
    await assertOk(res, 'criar modelo de contrato');
    const template = await readJson<{ id: string }>(res);
    await assertOk(
      await api.put(`/api/contract-templates/${template.id}/clauses`, { data: { clauses: [{ clauseId: library[i]!.id, order: 1 }] } }),
      'vincular cláusula ao modelo',
    );
    out.push({ id: template.id, name });
  }
  return out;
}

/**
 * Canal de WhatsApp da empresa conectado (número de teste), com os add-ons de
 * WhatsApp e Conversas ligados e o modelo `evento_confirmado` (disparo
 * `BudgetAccepted`, Etapa 309) vinculado à WABA da empresa: sem o vínculo, o
 * resumo do evento ao cliente depois do aceite nasce só com o e-mail. O back
 * de Development/E2E semeia o modelo aprovado no catálogo; o helper o reusa
 * (aprovando-o) e só cria um quando o catálogo não tem nenhum vivo do disparo.
 */
export function whatsappChannel(lot: Lot): Promise<string> {
  return lot.once('whatsappChannel', async () => {
    await feature(lot, 'feature_whatsapp');
    await feature(lot, 'feature_conversations');
    const eventConfirmed = ensureTriggerWhatsAppTemplateDirect({
      trigger: 'BudgetAccepted',
      namePrefix: 'evento_confirmado_massa',
      body:
        'Olá {{1}}! Seu evento está confirmado: {{2}}, {{3}}, em {{4}}. ' +
        'Se algo estiver diferente do combinado, responda esta mensagem.',
      variables: ['nome', 'data', 'horario', 'local'],
    });
    return seedConnectedWhatsappTenantDirect(lot.company.tenantId, [eventConfirmed.id]).phoneNumberId;
  });
}

/** Duas outras empresas no banco, para o painel da plataforma ter o que listar e para provar isolamento. */
export function extraCompanies(lot: Lot): Promise<Array<{ name: string; email: string; password: string; tenantId: string }>> {
  return lot.once('extraCompanies', async () => {
    const out: Array<{ name: string; email: string; password: string; tenantId: string }> = [];
    for (let i = 1; i <= 2; i++) {
      const [owner] = randomPeople(lot.rng, lot.id, 1, `outra${i}`);
      const name = randomCompanyName(lot.rng, `${lot.id}-${i}`);
      const anon = await createApiContext();
      let tenantId: string;
      try {
        ({ tenantId } = await signupAndConfirm(anon, { companyName: name, adminName: owner!.name, adminEmail: owner!.email, adminPassword: LOT_PASSWORD }));
      } finally {
        await anon.dispose();
      }
      lot.addLogin({ role: `Dono de OUTRA empresa: ${name}`, url: `${lot.frontUrl}/auth/login`, email: owner!.email, password: LOT_PASSWORD, note: 'não pode ver nada da empresa do lote' });
      out.push({ name, email: owner!.email, password: LOT_PASSWORD, tenantId });
    }
    return out;
  });
}

// ──────────────── estados que os cenários pedem (Etapa 362, PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §4 regra 3) ────────────────

/** Etapa 305 — o líder confirmado e a festa iniciada (`InProgress`). */
export async function startParty(lot: Lot, eventId: string, leaderId: string): Promise<void> {
  await apiConfirmCollaborator(lot.api, eventId, leaderId);
  await apiStartEvent(lot.api, eventId);
}

/** Etapa 305 — encerra a festa iniciada e recua o `CompletedAt`, que o fim grava com a hora de agora. */
export async function completePartyDaysAgo(lot: Lot, eventId: string, days: number): Promise<void> {
  await apiCompleteEvent(lot.api, eventId);
  const safeId = eventId.replace(/'/g, "''");
  execSql(`UPDATE "Events" SET "CompletedAt" = "CompletedAt" - interval '${Math.trunc(days)} days' WHERE "Id" = '${safeId}';`);
}

/** Três festas aceitas já CONCLUÍDAS: o primeiro colaborador do lote como líder, iniciadas e encerradas há 2 dias. */
export async function completedEvents(lot: Lot, firstDay = 25): Promise<SeededEvent[]> {
  const leader = (await collaborators(lot))[0]!;
  const events = await acceptedEvents(lot, firstDay);
  for (const e of events) {
    await apiAssignCollaborator(lot.api, e.id, leader.id, { isLeader: true });
    await startParty(lot, e.id, leader.id);
    await completePartyDaysAgo(lot, e.id, 2);
  }
  return events;
}

/**
 * Três festas aceitas, sem pagamento, com UMA parcela do valor total que vence
 * em `dueInDays` dias a partir do dia da carga no fuso da empresa (negativo =
 * já vencida). O back aceita vencimento no passado e recalcula o status na
 * criação (`RecomputeStatus`): a parcela vencida já nasce `Overdue`, como no spec FC-04.
 */
export async function installmentDueEvents(lot: Lot, dueInDays: number): Promise<Array<SeededEvent & { dueDate: string }>> {
  const events = await acceptedEvents(lot);
  const dueDate = tenantDayPlus(dueInDays);
  const out: Array<SeededEvent & { dueDate: string }> = [];
  for (const e of events) {
    await apiCreatePaymentPlan(lot.api, e.id, [{ order: 1, label: 'Parcela única', expectedAmount: e.total, dueDate }]);
    out.push({ ...e, dueDate });
  }
  return out;
}

/** Um orçamento enviado que já tem 3 pedidos de ajuste do cliente sem resposta (o quarto é recusado). */
export async function budgetWithOpenChangeRequests(lot: Lot): Promise<SentBudget> {
  const [budget] = await sentBudgets(lot, 60);
  const token = extractTokenFromPublicUrl(budget!.publicUrl);
  const publicApi = await createPublicApiContext();
  try {
    for (let i = 1; i <= 3; i++) {
      const res = await publicApi.post(`/api/public/budgets/${token}/change-requests`, {
        data: { clientName: budget!.clientName, message: `Pedido de ajuste ${i} da massa: dá para mudar o horário?` },
      });
      await assertOk(res, `POST change-requests ${i} (massa)`);
    }
  } finally {
    await publicApi.dispose();
  }
  return budget!;
}

/** Um orçamento enviado e depois CANCELADO pela empresa (o link do cliente deixa de valer). */
export async function cancelledBudget(lot: Lot): Promise<SentBudget> {
  const [budget] = await sentBudgets(lot, 65);
  await apiCancelBudget(lot.api, budget!.id);
  return budget!;
}

/** Três usuários de perfil Gestor JÁ BLOQUEADOS (`PUT /api/users/{id}/status`), com login e senha. */
export async function blockedUsers(lot: Lot): Promise<SeededLogin[]> {
  const out: SeededLogin[] = [];
  for (let i = 1; i <= RECORDS_PER_FLOW; i++) {
    const user = seedUserWithRoleDirect({ tenantId: lot.company.tenantId, role: 'Manager', emailPrefix: `bloqueado${i}.${lot.id}` });
    const list = await lot.api.get('/api/users?pageSize=100');
    await assertOk(list, 'GET /api/users (massa)');
    const row = (await unwrapList<{ id: string; email: string }>(list)).find((u) => u.email.toLowerCase() === user.email.toLowerCase());
    if (!row) throw new Error(`usuário ${user.email} fora da lista de usuários`);
    await assertOk(await lot.api.put(`/api/users/${row.id}/status`, { data: { status: 'Blocked' } }), 'PUT /api/users/{id}/status (massa)');
    out.push({ role: 'Gestor (bloqueado)', email: user.email, password: user.password });
  }
  return out;
}

/** API autenticada como o dono de outra empresa (`extraCompanies`, `companyAccounts`); quem chama a descarta. */
export async function extraCompanyApi(company: { email: string; password: string }): Promise<APIRequestContext> {
  const anon = await createApiContext();
  const { accessToken } = await loginViaApi(anon, company.email, company.password).finally(() => anon.dispose());
  return createBearerApiContext(accessToken);
}

/** A outra empresa com dados (`otherCompanyWithData`): login do dono e os ids do que ela já tem. */
export interface OtherCompany {
  name: string;
  email: string;
  password: string;
  tenantId: string;
  eventId: string;
  budgetId: string;
  clientId: string;
  activityId: string;
  contractBudgetUrls: string[];
}

/**
 * A primeira das `extraCompanies` COM dados: configuração inicial concluída,
 * uma festa aceita (com o cliente e a atividade dela) e, com o contrato no
 * aceite ligado e um modelo padrão da categoria, dois orçamentos enviados
 * nessa categoria. É outra empresa para a empresa do lote não passar a usar
 * contrato no aceite (os outros fluxos do lote contam com ela sem).
 */
export function otherCompanyWithData(lot: Lot): Promise<OtherCompany> {
  return lot.once('otherCompanyWithData', async () => {
    const [company] = await extraCompanies(lot);
    const api = await extraCompanyApi(company!);
    try {
      await apiCompleteOnboarding(api);
      const accepted = await setupAcceptedEvent(api, { budget: { eventDate: dayPlus(35), eventLocation: lot.rng.pick(VENUES) } });
      await apiSetSettingParameter(api, 'CONTRACT_AT_ACCEPTANCE', 'true');
      const category = await apiCreateEventCategory(api, { group: 'Festa', name: `Aniversário com contrato ${lot.id}` });
      const templateId = await apiCreateActiveContractTemplate(api, { name: contractTemplateName(`${lot.id}-1`) });
      await assertOk(
        await api.put(`/api/contract-templates/${templateId}/default-categories`, { data: { categoryIds: [category.id] } }),
        'PUT default-categories (massa)',
      );
      const contractBudgetUrls: string[] = [];
      for (let i = 0; i < 2; i++) {
        const budget = await apiCreateBudget(api, {
          clientId: accepted.clienteId,
          activityIds: [accepted.atividadeId],
          eventDate: dayPlus(50 + i * 7),
          eventLocation: lot.rng.pick(VENUES),
          eventCategoryId: category.id,
        });
        contractBudgetUrls.push((await apiSendBudget(api, budget.id)).publicUrl);
      }
      return {
        name: company!.name,
        email: company!.email,
        password: company!.password,
        tenantId: company!.tenantId,
        eventId: accepted.eventId,
        budgetId: accepted.orcamentoId,
        clientId: accepted.clienteId,
        activityId: accepted.atividadeId,
        contractBudgetUrls,
      };
    } finally {
      await api.dispose();
    }
  });
}

/** Roda `build` com a API do dono da outra empresa da massa (o registro "da outra empresa" do cenário de isolamento) e fecha a API. */
export async function inOtherCompany<T>(lot: Lot, build: (api: APIRequestContext) => Promise<T>): Promise<T> {
  const api = await extraCompanyApi(await otherCompanyWithData(lot));
  try {
    return await build(api);
  } finally {
    await api.dispose();
  }
}

// ──────────────── um registro por cenário (Etapa 566, PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §4 regra 1) ────────────────

export interface SeededAccount {
  name: string;
  email: string;
  password: string;
  /** Vazio na conta sem e-mail confirmado (o signup não devolve a empresa antes do login). */
  tenantId: string;
}

/**
 * Empresas NOVAS, uma por conta, fora da empresa do lote, para o cenário que
 * consome a própria conta (confirmar o e-mail, trocar a senha, concluir o
 * assistente, mudar a identidade). `confirmed`: e-mail confirmado (senão a conta
 * fica aguardando o link do e-mail); `onboarded`: configuração inicial concluída.
 * `tag` distingue o e-mail entre chamadas.
 */
export async function companyAccounts(lot: Lot, tag: string, count: number, opts: { confirmed: boolean; onboarded?: boolean }): Promise<SeededAccount[]> {
  const out: SeededAccount[] = [];
  const people = randomPeople(lot.rng, lot.id, count, tag);
  for (let i = 0; i < people.length; i++) {
    const owner = people[i]!;
    const name = randomCompanyName(lot.rng, `${lot.id}-${tag}${i + 1}`);
    const anon = await createApiContext();
    let tenantId = '';
    try {
      if (opts.confirmed) {
        ({ tenantId } = await signupAndConfirm(anon, { companyName: name, adminName: owner.name, adminEmail: owner.email, adminPassword: LOT_PASSWORD }));
      } else {
        const res = await anon.post('/api/auth/signup', { data: { companyName: name, userName: owner.name, email: owner.email, password: LOT_PASSWORD } });
        await assertOk(res, 'POST /api/auth/signup (massa)');
      }
    } finally {
      await anon.dispose();
    }
    const account = { name, email: owner.email, password: LOT_PASSWORD, tenantId };
    if (opts.onboarded) {
      const api = await extraCompanyApi(account);
      await apiCompleteOnboarding(api).finally(() => api.dispose());
    }
    out.push(account);
  }
  return out;
}

/** Empresa própria de um cenário (`companyAccounts`), com a configuração inicial concluída; quem chama descarta a API. */
export async function ownCompany(lot: Lot, tag: string): Promise<{ account: SeededAccount; api: APIRequestContext }> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  return { account: account!, api: await extraCompanyApi(account!) };
}

/** Uma anotação por empresa própria: o login do dono e o que a carga criou nela. */
export function noteOwnCompany(lot: Lot, label: string, account: SeededAccount, parts: string[], noteFor?: NoteFor): void {
  lot.note(`${label}: ${account.name}`, `Login do dono: ${account.email} · Senha: ${account.password} · ${parts.join(' · ')}`, noteFor);
}

/** Tentativas de entrada com a senha errada (cada uma vira "Falha de login" da conta). */
export async function wrongLogins(email: string, count: number): Promise<void> {
  const anon = await createApiContext();
  try {
    for (let i = 0; i < count; i++) await anon.post('/api/auth/login', { data: { email, password: `Errada#${i}x9` } });
  } finally {
    await anon.dispose();
  }
}

export interface SeededInvitation {
  email: string;
  link: string;
}

/**
 * Convites de Gestor na empresa do lote, um por estado pedido: `Pending` fica
 * aguardando; `Revoked` é revogado logo depois. O link de aceite sai do token
 * que o back devolve na stack de e2e e em desenvolvimento (`Invitation:ExposeToken`).
 */
export async function invitations(lot: Lot, tag: string, states: Array<'Pending' | 'Revoked'>): Promise<SeededInvitation[]> {
  const out: SeededInvitation[] = [];
  const people = randomPeople(lot.rng, lot.id, states.length, tag);
  for (let i = 0; i < states.length; i++) {
    const res = await lot.api.post('/api/invitations', { data: { email: people[i]!.email, role: 'Manager' } });
    await assertOk(res, 'POST /api/invitations (massa)');
    const created = await readJson<{ id: string; inviteToken: string | null }>(res);
    if (!created.inviteToken) throw new Error('o back não devolveu o token do convite (Invitation:ExposeToken desligado)');
    if (states[i] === 'Revoked') await assertOk(await lot.api.delete(`/api/invitations/${created.id}`), 'DELETE /api/invitations/{id} (massa)');
    out.push({ email: people[i]!.email, link: `${lot.frontUrl}/auth/accept-invitation?token=${created.inviteToken}` });
  }
  return out;
}

/** O que a outra empresa tem, com o endereço da tela de cada registro (para o cenário de isolamento). */
export interface OtherCompanyScreens {
  company: OtherCompany;
  screens: Record<'client' | 'activity' | 'budget' | 'event' | 'collaborator' | 'skill' | 'product' | 'package' | 'lead', string>;
  gameName: string;
}

/**
 * A outra empresa com dados (`otherCompanyWithData`) e, nela, um registro de
 * cada cadastro que os cenários de isolamento citam (colaborador, habilidade,
 * produto, pacote, brincadeira e lead, com o add-on de leads ligado nela), cada
 * um com o endereço da tela. Cadastro: uma vez por lote.
 */
export function otherCompanyScreens(lot: Lot): Promise<OtherCompanyScreens> {
  return lot.once('otherCompanyScreens', async () => {
    const company = await otherCompanyWithData(lot);
    const api = await extraCompanyApi(company);
    try {
      const [person] = randomPeople(lot.rng, lot.id, 1, 'outra.equipe');
      const collaborator = await apiCreateCollaborator(api, { name: person!.name, email: person!.email, phone: person!.phone });
      const skill = await apiCreateSkill(api, { name: `Habilidade da outra empresa ${lot.id}` });
      const product = await apiCreateProduct(api, { name: `Produto da outra empresa ${lot.id}`, unitCost: 5 });
      const pkg = await apiCreatePackage(api, { name: `Pacote da outra empresa ${lot.id}`, activityIds: [company.activityId] });
      const gameName = `Brincadeira da outra empresa ${lot.id}`;
      await assertOk(
        await api.post('/api/repertoire/games', {
          data: {
            name: gameName, rules: 'Brincadeira da massa de teste.', minAge: 3, maxAge: 10, minChildren: 4, maxChildren: 20, durationMinutes: 10,
            indoorSuitability: 'Indoor', energy: 'Moderate', materials: [{ productId: null, title: 'Bola', quantityMode: 'Reusable', quantity: null, unit: null }],
          },
        }),
        'criar brincadeira da outra empresa',
      );
      enableFeatureFlagDirect(company.tenantId, 'feature_leads');
      await apiChangeTenantPlanBySuperAdmin(company.tenantId, SIGNUP_PLAN_CODE);
      const [leadPerson] = randomPeople(lot.rng, lot.id, 1, 'outra.lead');
      const leadRes = await api.post('/api/leads', { data: { name: leadPerson!.name, whatsAppPhone: leadPerson!.phone, email: leadPerson!.email, source: 'WhatsApp', isRecurring: false } });
      await assertOk(leadRes, 'criar lead da outra empresa');
      const lead = await readJson<{ id: string }>(leadRes);
      const app = `${lot.frontUrl}/app`;
      return {
        company,
        gameName,
        screens: {
          client: `${app}/clients/${company.clientId}`,
          activity: `${app}/activities/${company.activityId}`,
          budget: `${app}/budgets/${company.budgetId}`,
          event: `${app}/events/${company.eventId}`,
          collaborator: `${app}/collaborators/${collaborator.id}`,
          skill: `${app}/settings/skills/${skill.id}`,
          product: `${app}/products/${product.id}`,
          package: `${app}/packages/${pkg.id}`,
          lead: `${app}/leads/${lead.id}`,
        },
      };
    } finally {
      await api.dispose();
    }
  });
}

export type LeadTarget = 'New' | 'InContact' | 'Qualified' | 'BudgetSent' | 'Converted' | 'Lost' | 'Discarded';

const LEAD_PATH: Record<LeadTarget, string[]> = {
  New: [],
  InContact: ['InContact'],
  Qualified: ['InContact', 'Qualified'],
  BudgetSent: ['InContact', 'Qualified', 'BudgetSent'],
  Converted: ['InContact', 'Qualified', 'BudgetSent', 'Converted'],
  Lost: ['InContact', 'Lost'],
  Discarded: ['Discarded'],
};

async function transitionLead(lot: Lot, id: string, target: string): Promise<void> {
  const reason = target === 'Lost' ? 'Fechou com outra empresa' : target === 'Discarded' ? 'Contato repetido' : null;
  await assertOk(await lot.api.post(`/api/leads/${id}/transition`, { data: { targetStatus: target, reason } }), `transição do lead para ${target} (massa)`);
}

/**
 * Um lead por situação pedida, pelo caminho que o funil aceita
 * (`Lead.CanTransition`). Com `budget`, o lead `Qualified` gera o orçamento
 * (`convert-to-budget`) antes de ir a `BudgetSent`; `accepted` completa esse
 * orçamento (atividade, crianças e um dia livre), envia e o aceita pelo link
 * do cliente. `desiredFirstDay`: a data desejada, como no `leads`.
 */
export async function leadsAt(
  lot: Lot,
  tag: string,
  targets: Array<{ status: LeadTarget; budget?: 'draft' | 'accepted'; clientId?: string }>,
  desiredFirstDay?: number,
): Promise<Array<SeededLead & { status: LeadTarget; budgetId: string | null }>> {
  await feature(lot, 'feature_leads');
  const people = randomPeople(lot.rng, lot.id, targets.length, tag);
  const out: Array<SeededLead & { status: LeadTarget; budgetId: string | null }> = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!;
    const p = people[i]!;
    const desiredDate = desiredFirstDay === undefined ? null : dayPlus(desiredFirstDay + i * 3);
    const res = await lot.api.post('/api/leads', {
      data: { name: p.name, whatsAppPhone: p.phone, email: p.email, source: 'WhatsApp', isRecurring: false, ...(desiredDate ? { desiredDate, estimatedChildrenCount: 10 } : {}) },
    });
    await assertOk(res, 'criar lead (massa)');
    const { id } = await readJson<{ id: string }>(res);
    if (t.clientId) await assertOk(await lot.api.post(`/api/leads/${id}/link-client`, { data: { clientId: t.clientId } }), 'vincular cliente ao lead (massa)');
    let budgetId: string | null = null;
    for (const step of LEAD_PATH[t.status]) {
      if (step === 'BudgetSent' && t.budget) {
        const conv = await lot.api.post(`/api/leads/${id}/convert-to-budget`);
        await assertOk(conv, 'convert-to-budget (massa)');
        ({ budgetId } = await readJson<{ budgetId: string }>(conv));
        if (t.budget === 'accepted') await acceptLeadBudget(lot, budgetId!);
        const lead = await readJson<{ status: string }>(await lot.api.get(`/api/leads/${id}`));
        if (lead.status === 'BudgetSent') continue;
      }
      await transitionLead(lot, id, step);
    }
    out.push({ id, name: p.name, phone: p.phone, desiredDate, status: t.status, budgetId });
  }
  return out;
}

/** Completa o rascunho que o lead gerou, envia e aceita pelo link do cliente. */
async function acceptLeadBudget(lot: Lot, budgetId: string): Promise<void> {
  const acts = await activities(lot);
  await apiUpdateBudget(lot.api, budgetId, {
    clientId: '',
    activityIds: [acts[0]!.id],
    eventDate: lot.freeDay(dayPlus(55 + lot.rng.int(0, 3))),
    childrenCount: 12,
    eventLocation: lot.rng.pick(VENUES),
  });
  const sent = await apiSendBudget(lot.api, budgetId);
  const publicApi = await createPublicApiContext();
  try {
    await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(sent.publicUrl));
  } finally {
    await publicApi.dispose();
  }
}

export type BudgetState = 'Draft' | 'Sent' | 'Refused' | 'Cancelled' | 'Expired' | 'LinkExpired' | 'Loss';

export const BUDGET_STATE_LABEL: Record<BudgetState, string> = {
  Draft: 'rascunho',
  Sent: 'enviado',
  Refused: 'recusado, com motivo',
  Cancelled: 'cancelado depois do envio',
  Expired: 'expirado',
  LinkExpired: 'enviado, com a validade do link vencida',
  Loss: 'rascunho que não cobre o custo da equipe',
};

/**
 * Um orçamento por estado pedido, cada um num dia livre do lote e do cliente
 * `i % 3`: `Refused` pelo `refuse` com motivo; `Cancelled` pelo `cancel`;
 * `Expired` e `LinkExpired` com o prazo do link vencido pelo helper que já
 * existe (`expireBudgetPublicLinkDirect`), e o `Expired` com o estado gravado
 * como no spec 5.4 (`setBudgetStatusDirect`), porque o back não aceita validade
 * no passado; `Loss` é um rascunho de 5 crianças com 6 pessoas na equipe a
 * R$ 0,00 cada: o custo dos níveis passa do preço sem nível novo, que valeria
 * para a empresa inteira e barraria o envio dos outros fluxos do lote.
 */
export async function budgetsIn(lot: Lot, states: BudgetState[], firstDay = 30): Promise<SentBudget[]> {
  const [cs, acts] = [await clients(lot), await activities(lot)];
  const out: SentBudget[] = [];
  for (let i = 0; i < states.length; i++) {
    const state = states[i]!;
    const venue = lot.rng.pick(VENUES);
    const eventDate = lot.freeDay(dayPlus(firstDay + i * 4 + lot.rng.int(0, 2)));
    const loss = state === 'Loss';
    const created = await apiCreateBudget(lot.api, {
      clientId: cs[i % cs.length]!.id,
      activityIds: [acts[i % acts.length]!.id],
      eventDate,
      childrenCount: loss ? 5 : 10 + (i % 3) * 5,
      eventLocation: venue,
      ...(loss ? { teamSize: 6, teamPricePerCollaborator: 0 } : {}),
    });
    let publicUrl = '';
    if (state !== 'Draft' && !loss) {
      publicUrl = (await apiSendBudget(lot.api, created.id)).publicUrl;
      if (state === 'Refused') await assertOk(await lot.api.post(`/api/budgets/${created.id}/refuse`, { data: { reason: 'Cliente achou caro' } }), 'recusar orçamento (massa)');
      if (state === 'Cancelled') await apiCancelBudget(lot.api, created.id);
      if (state === 'Expired' || state === 'LinkExpired') expireBudgetPublicLinkDirect(created.id);
      if (state === 'Expired') setBudgetStatusDirect(created.id, 'Expired');
    }
    out.push({ id: created.id, clientName: cs[i % cs.length]!.name, eventDate, venue, activityName: acts[i % acts.length]!.name, publicUrl });
  }
  return out;
}

/** Anota os orçamentos do `budgetsIn` com o estado de cada um e o link do cliente, quando há. */
export function noteBudgetStates(lot: Lot, states: BudgetState[], list: SentBudget[], opts?: NotesFor): void {
  list.forEach((b, i) => {
    const link = b.publicUrl ? ` · link do cliente: ${frontLink(lot, b.publicUrl)}` : '';
    lot.note(`Orçamento ${i + 1} (${BUDGET_STATE_LABEL[states[i]!]})`, `${describeBudget(b)} · ${lot.frontUrl}/app/budgets/${b.id}${link}`, { for: opts?.for?.[i] });
  });
}

/**
 * Colaboradores próprios do fluxo (fora do cadastro dividido), ativos, cada um
 * com o acesso ao Portal quando `portal`. `tag` distingue o e-mail entre chamadas.
 * `firstName` fixa o primeiro nome (o sobrenome segue sorteado), para o cenário
 * que chama a pessoa pelo nome (Etapa 454: "a Ana", "a Bia").
 */
export async function ownCollaborators(lot: Lot, tag: string, specs: Array<{ portal?: boolean; firstName?: string }>): Promise<Array<Person & { id: string; login: SeededLogin | null }>> {
  await collaborators(lot); // o nível da empresa nasce com o cadastro
  const out: Array<Person & { id: string; login: SeededLogin | null }> = [];
  const people = randomPeople(lot.rng, lot.id, specs.length, tag);
  for (let i = 0; i < specs.length; i++) {
    const drawn = people[i]!;
    const first = specs[i]!.firstName;
    const p = first ? { ...drawn, name: `${first} ${drawn.name.split(' ').slice(1).join(' ')}` } : drawn;
    const created = await apiCreateCollaborator(lot.api, { name: p.name, email: p.email, phone: p.phone });
    let login: SeededLogin | null = null;
    if (specs[i]!.portal) {
      const user = seedCollaboratorPortalUserDirect({ tenantId: lot.company.tenantId, collaboratorId: created.id, emailPrefix: `${tag}.${lot.id}` });
      login = { role: 'Portal', email: user.email, password: user.password };
    }
    out.push({ ...p, id: created.id, login });
  }
  return out;
}

/** O colaborador do Portal grava a própria chave Pix (fica `Informed`); `validate` a marca como validada pelo gestor. */
export async function setPixKey(lot: Lot, collaboratorId: string, login: SeededLogin, holder: string, validate: boolean): Promise<string> {
  const key = randomCpf(lot.rng);
  const portal = await extraCompanyApi(login);
  try {
    await assertOk(await portal.put('/api/portal/payout-profile', { data: { pixKeyType: 'Cpf', pixKeyValue: key, pixHolderName: holder } }), 'PUT /api/portal/payout-profile (massa)');
  } finally {
    await portal.dispose();
  }
  if (validate) {
    await assertOk(
      await lot.api.put(`/api/collaborators/${collaboratorId}/payout-profile/status`, { data: { status: 'Validated' } }),
      'validar chave Pix (massa)',
    );
  }
  return key;
}

/**
 * Conversas de WhatsApp na empresa do lote, uma por mensagem pedida, cada uma
 * de um número novo (que não é lead nem cliente), pelo webhook do simulador de
 * WhatsApp da stack de e2e. `hoursAgo`: a hora da mensagem no WhatsApp (o
 * webhook aceita a data da mensagem: mais de 24 horas = janela de resposta fechada).
 */
export async function inboundConversations(lot: Lot, specs: Array<{ text: string; hoursAgo?: number }>): Promise<Array<{ id: string; phone: string; url: string }>> {
  const phoneNumberId = await whatsappChannel(lot);
  const out: Array<{ id: string; phone: string; url: string }> = [];
  for (const spec of specs) {
    const phone = toE164Br(randomMobile(lot.rng));
    const timestamp = spec.hoursAgo ? Math.floor(Date.now() / 1000) - spec.hoursAgo * 3600 : undefined;
    await receiveInbound(phoneNumberId, phone, spec.text, { timestamp });
    const id = await apiConversationIdByPhone(lot.api, phone);
    out.push({ id, phone, url: `${lot.frontUrl}/app/conversations/${id}` });
  }
  return out;
}

/** Um cliente pessoa física próprio do fluxo, sem orçamento nem evento: o cenário que dá crédito ou muda o cliente não mexe no cadastro dividido. */
export async function ownClient(lot: Lot, tag: string): Promise<SeededClient> {
  const [p] = randomPeople(lot.rng, lot.id, 1, tag);
  const created = await apiCreateClient(lot.api, { name: p!.name, email: p!.email, phone: p!.phone, document: p!.cpf });
  return { ...p!, id: created.id };
}

/**
 * Campanha "Festa de novo" sugerida, com a festa concluída e o consentimento no
 * formulário: aprovar e regerar reconferem os dois e, sem eles, o back responde
 * 409 `BirthdayCampaign.ContactNotAllowed`. A criança faz 6 anos daqui a 70 dias.
 */
export async function suggestedBirthdayCampaign(
  api: APIRequestContext,
  input: { tenantId: string; clientId: string; child: string; messageText: string },
): Promise<void> {
  const birth = new Date(Date.now() + 70 * 86_400_000);
  birth.setUTCFullYear(birth.getUTCFullYear() - 6);
  const honoreeBirthDate = birth.toISOString().slice(0, 10);
  const { eventId } = await setupAcceptedEvent(api, { clientId: input.clientId });
  const { token } = await apiIssueEventFormLink(api, eventId);
  const publicApi = await createPublicApiContext();
  try {
    await assertOk(
      await publicApi.put(`/api/public/events/${token}/form`, {
        data: { birthdayChildName: input.child, birthdayChildBirthDate: honoreeBirthDate, reengagementConsent: true, isConfirmed: true },
      }),
      'formulário com o consentimento (massa da campanha de aniversário)',
    );
  } finally {
    await publicApi.dispose();
  }
  completeEventInThePastDirect(eventId, 24);
  seedBirthdayCampaignDirect({
    tenantId: input.tenantId,
    clientId: input.clientId,
    sourceEventId: eventId,
    honoreeFirstName: input.child,
    honoreeBirthDate,
    messageText: input.messageText,
  });
}
