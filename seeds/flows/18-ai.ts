import { APIRequestContext } from '@playwright/test';
import {
  apiCreateActivity,
  apiCreateClient,
  apiCreateContactIdentity,
  apiCreatePackage,
  apiSetAiFeature,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiCreatePaymentPlan,
  apiGetPaymentSummary,
  apiIssueEventFormLink,
  apiRegisterPayment,
  createPublicApiContext,
} from '../../helpers/api-event-flow';
import {
  backdateCashflowForecastDirect,
  backdateWeeklyDigestDirect,
  claimWeeklyScheduleDirect,
  cloneWeeklyDigestToPastDirect,
  completeEventInThePastDirect,
  completeEventOnDirect,
  enableFeatureFlagDirect,
  seedAiUsageDirect,
  seedApprovedWhatsAppTemplateDirect,
  seedBirthdayCampaignDirect,
  seedConnectedWhatsappTenantDirect,
  seedUserWithRoleDirect,
  setClientPhoneDirect,
  setInstallmentDueDateDirect,
  setSubscriptionPlanDirect,
  setWhatsAppTemplateCategoryDirect,
  setWhatsAppTemplateStatusDirect,
} from '../../helpers/db-helper';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { seededPanelApi } from '../../helpers/platform-panel';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { enableWhatsAppFeaturesDirect, toE164Br } from '../../helpers/whatsapp-flow';
import { apiRunWorkerNow } from '../../helpers/workers';
import { noteOwnCompany, otherCompanyWithData, ownCompany, SeededAccount } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCompany, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, Person, randomPeople, VENUES } from '../lib/random';

/**
 * Área 18 — telas de IA. O simulador da IA (OpenAI) devolve o texto armado por
 * `fakeOpenAi.scriptNext` à chamada cujo pedido contém o trecho dado, e sem
 * isso repete o pedido; o que fica armado vive só na memória dele. A empresa
 * nova nasce no plano que tem IA e franquia de 50.000 créditos.
 */

/** Resumo do aceite por WhatsApp e e-mail: desligado onde a empresa tem canal, para o simulador só mostrar o que o cenário manda. */
const BUDGET_ACCEPTED_SUMMARY_ENABLED = 'BUDGET_ACCEPTED_SUMMARY_ENABLED';

const SIMULATOR_TIP = 'texto preparado no simulador da IA: teste sem reiniciar a aplicação';

/** Abre a empresa própria do cenário, roda a montagem com a API do dono e fecha a API. */
async function withCompany<T>(lot: Lot, tag: string, build: (account: SeededAccount, api: APIRequestContext) => Promise<T>): Promise<T> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    return await build(account, api);
  } finally {
    await api.dispose();
  }
}

/** Usuário a mais da empresa própria, no texto da anotação. */
function extraUser(lot: Lot, tenantId: string, role: 'Manager' | 'Financial', tag: string): string {
  const user = seedUserWithRoleDirect({ tenantId, role, emailPrefix: `${tag}.${lot.id}` });
  return `${role === 'Manager' ? 'Gestor' : 'Financeiro'}: ${user.email} (senha ${user.password})`;
}

/**
 * Provedor de IA da própria empresa num endereço que não existe: com ele
 * ligado o back não usa o provedor da plataforma, então toda chamada falha.
 */
async function breakAi(lot: Lot, api: APIRequestContext): Promise<void> {
  const res = await api.post('/api/ai-provider-config', {
    data: { kind: 'OpenAiCompatible', baseUrl: `https://ia-fora-do-ar-${lot.id}.invalid/v1`, model: 'gpt-4o-mini', apiKey: 'sk-massa-original', priority: 0, enabled: true },
  });
  await assertOk(res, 'POST /api/ai-provider-config (massa 18)');
}

interface Party {
  eventId: string;
  clientId: string;
  person: Person;
  activityName: string;
  date: string;
  total: number;
}

/** Uma festa aceita por data, cada uma com cliente e atividade próprios. */
async function parties(lot: Lot, api: APIRequestContext, tag: string, dates: string[]): Promise<Party[]> {
  const people = randomPeople(lot.rng, lot.id, dates.length, tag);
  const out: Party[] = [];
  for (let i = 0; i < dates.length; i++) {
    const person = people[i]!;
    const client = await apiCreateClient(api, { name: person.name, email: person.email, phone: person.phone, document: person.cpf });
    const activity = await apiCreateActivity(api, { name: `Oficina de pintura ${lot.id}-${tag}-${i + 1}`, price: 40 + i * 10 });
    const { eventId } = await setupAcceptedEvent(api, {
      clientId: client.id,
      activityIds: [activity.id],
      budget: { eventDate: dates[i]!, childrenCount: 12 + i * 3, eventLocation: VENUES[i % VENUES.length]! },
    });
    const { eventTotal } = await apiGetPaymentSummary(api, eventId);
    out.push({ eventId, clientId: client.id, person, activityName: activity.name, date: dates[i]!, total: eventTotal });
  }
  return out;
}

function firstName(person: Person): string {
  return person.name.split(' ')[0]!;
}

function money(value: number): string {
  return value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function partyLine(p: Party): string {
  return `${p.person.name} em ${brDate(p.date)} (R$ ${money(p.total)})`;
}

/**
 * Deixa o total a receber da empresa único (um item a mais na primeira festa,
 * de valor tirado do id do lote e do número da empresa) e o devolve como o
 * pedido à IA o escreve: é o trecho que casa com o texto armado no simulador.
 */
async function uniqueReceivable(lot: Lot, api: APIRequestContext, eventId: string, index: number): Promise<string> {
  const unitPrice = 100 + ((parseInt(lot.id.slice(0, 6), 16) + index * 1313) % 9000) / 100;
  await assertOk(
    await api.post(`/api/events/${eventId}/pricing-items`, {
      data: { sourceType: 'Custom', sourceId: null, description: 'Decoração extra', quantity: 1, unit: 'un', unitPrice, discountAmount: 0, additionalAmount: 0, notes: null },
    }),
    'POST /api/events/{id}/pricing-items (massa 18)',
  );
  const res = await api.get('/api/dashboard/financial');
  await assertOk(res, 'GET /api/dashboard/financial (massa 18)');
  return money((await readJson<{ totalPendingReceivables: number }>(res)).totalPendingReceivables);
}

// ───────────────────────────── 18.1 — consumo e limites ─────────────────────────────

/** Nome do enum do back e o nome que a tela mostra (`ai-action-label.ts`). */
const USAGE_LABELS = {
  ProposeBudget: 'Proposta de orçamento',
  GenerateTimeline: 'Cronograma',
  Chat: 'Chat',
} as const;
type UsageAction = keyof typeof USAGE_LABELS;

const MONTHLY_LIMIT = 50_000;

const credits = (value: number) => value.toLocaleString('pt-BR');

/**
 * Chamadas de IA num mês (0 = o atual). O extrato conta o mês em UTC: no atual,
 * uma hora entre as chamadas, sem sair do mês nem passar de agora; nos
 * anteriores, dias 5, 12 e 19 ao meio-dia de Brasília.
 */
function seedMonthUsage(tenantId: string, monthsAgo: number, calls: Array<[UsageAction, number]>): string {
  const now = new Date();
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 1);
  calls.forEach(([action, tokens], i) => {
    const at = monthsAgo === 0
      ? Math.max(monthStart, now.getTime() - (i + 1) * 3_600_000)
      : monthStart + (4 + i * 7) * 86_400_000 + 15 * 3_600_000;
    seedAiUsageDirect({ tenantId, action, tokens, createdAt: new Date(at) });
  });
  const total = calls.reduce((sum, [, tokens]) => sum + tokens, 0);
  const label = new Date(monthStart).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `${label}: ${calls.length} chamadas, ${credits(total)} créditos (${calls.map(([action, tokens]) => `${USAGE_LABELS[action]} ${credits(tokens)}`).join(', ')})`;
}

// ───────────────────────────── 18.7 a 18.9 — WhatsApp ─────────────────────────────

const MESSAGE_TEMPLATES = {
  birthday: { prefix: 'festa_de_novo', category: 'Marketing', body: 'Oi! {{1}} vai fazer {{2}} anos. {{3}}', variables: ['nome', 'idade', 'mensagem'] },
  dunning: { prefix: 'cobranca', category: 'Utility', body: 'Oi, {{1}}! {{2}}', variables: ['nome', 'mensagem'] },
} as const;

interface MessageTemplate {
  id: string;
  name: string;
}

function messageTemplate(lot: Lot, kind: keyof typeof MESSAGE_TEMPLATES, tag: string): MessageTemplate {
  const { prefix, category, body, variables } = MESSAGE_TEMPLATES[kind];
  const name = `${prefix}_${tag}_${lot.id.toLowerCase()}`;
  return { id: seedApprovedWhatsAppTemplateDirect({ name, category, body, variables: [...variables] }), name };
}

const birthdayConfig = (templateId: string) => JSON.stringify({ templateId, messageVariableKey: 'mensagem', leadDays: 75 });
const dunningConfig = (templateId: string) => JSON.stringify({ templateId, messageVariableKey: 'mensagem' });

/**
 * Empresa com o canal de WhatsApp e o recurso ligado com o modelo dele.
 * `whatsapp: false`: o canal existe, mas o plano não tem o WhatsApp.
 */
async function messagingReady(lot: Lot, account: SeededAccount, api: APIRequestContext, kind: keyof typeof MESSAGE_TEMPLATES, tag: string, whatsapp = true): Promise<MessageTemplate> {
  // Antes de qualquer leitura da empresa: o back guarda os recursos do plano por 60 s.
  if (whatsapp) enableWhatsAppFeaturesDirect(account.tenantId);
  const template = messageTemplate(lot, kind, tag);
  seedConnectedWhatsappTenantDirect(account.tenantId, [template.id]);
  await apiSetSettingParameter(api, BUDGET_ACCEPTED_SUMMARY_ENABLED, 'false');
  if (kind === 'birthday') await apiSetAiFeature(api, 'ai_birthday_campaigns', true, birthdayConfig(template.id));
  else await apiSetAiFeature(api, 'ai_dunning', true, dunningConfig(template.id));
  return template;
}

interface Campaign {
  child: string;
  clientId: string;
  person: Person;
}

/** Uma campanha sugerida por criança, cada uma de um cliente próprio, com o aniversário daqui a 70 dias. */
async function campaigns(lot: Lot, account: SeededAccount, api: APIRequestContext, tag: string, children: string[]): Promise<Campaign[]> {
  const people = randomPeople(lot.rng, lot.id, children.length, tag);
  const out: Campaign[] = [];
  for (let i = 0; i < children.length; i++) {
    const [child, person] = [children[i]!, people[i]!];
    const client = await apiCreateClient(api, { name: person.name, email: person.email, phone: person.phone, document: person.cpf });
    seedBirthdayCampaignDirect({ tenantId: account.tenantId, clientId: client.id, honoreeFirstName: child, messageText: `A última festa de ${child} deixou saudade. Que tal planejar a próxima com a gente?` });
    out.push({ child, clientId: client.id, person });
  }
  return out;
}

/** 18.8 — empresa própria com 3 campanhas aguardando; `finish` leva a empresa ao estado do cenário. */
async function campaignCompany(lot: Lot, tag: string, children: string[], opts: { whatsapp?: boolean }, finish: (api: APIRequestContext, template: MessageTemplate) => Promise<void> | void): Promise<{ account: SeededAccount; line: string }> {
  return withCompany(lot, tag, async (account, api) => {
    const template = await messagingReady(lot, account, api, 'birthday', tag, opts.whatsapp);
    const list = await campaigns(lot, account, api, tag, children);
    await finish(api, template);
    return { account, line: `campanhas aguardando: ${list.map((c) => `${c.child} (cliente ${c.person.name})`).join(', ')}` };
  });
}

/** Festa de ontem já concluída, com a criança e a resposta do responsável sobre o lembrete no formulário. */
async function finishedPartyWithChild(api: APIRequestContext, party: Party, child: string, consent: boolean): Promise<void> {
  const { token } = await apiIssueEventFormLink(api, party.eventId);
  const publicApi = await createPublicApiContext();
  try {
    await assertOk(
      await publicApi.put(`/api/public/events/${token}/form`, {
        data: {
          clientFullName: party.person.name,
          clientEmail: party.person.email,
          birthdayChildName: child,
          // Faz aniversário em 72 dias: dentro da janela da rotina (75 dias antes, com folga de uma semana).
          birthdayChildBirthDate: `2020-${tenantDayPlus(72).slice(5)}`,
          reengagementConsent: consent,
          isConfirmed: false,
        },
      }),
      'PUT /api/public/events/{token}/form (massa 18.8)',
    );
  } finally {
    await publicApi.dispose();
  }
  completeEventInThePastDirect(party.eventId, 20);
}

/** Roda a rotina diária da "Festa de novo" pelo painel e espera a campanha de `child` aparecer. */
async function runBirthdayRoutine(api: APIRequestContext, child: string): Promise<void> {
  const panel = await seededPanelApi();
  try {
    await apiRunWorkerNow(panel, 'BirthdayCampaignWorker');
  } finally {
    await panel.dispose();
  }
  for (let i = 0; i < 90; i++) {
    const res = await api.get('/api/ai/birthday-campaigns');
    await assertOk(res, 'GET /api/ai/birthday-campaigns (massa 18.8)');
    if ((await unwrapList<{ honoreeFirstName: string }>(res)).some((c) => c.honoreeFirstName === child)) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`massa 18.8: a rotina não criou a campanha de ${child} em 180 s`);
}

const DUNNING_HOOK = 'Passando para lembrar da parcela da festa. Qualquer dúvida, é só chamar por aqui.';

interface Charge {
  party: Party;
  installmentId: string;
  dueDate: string;
}

/**
 * Parcela única da festa com a cobrança já sugerida. `dueInDays`: 3 = etiqueta
 * "Lembrete"; -4 = "Vencida" (nasce a vencer e a data volta por SQL). Os dois
 * ficam dentro dos prazos da rotina, que tira da fila a cobrança fora deles.
 */
async function suggestCharge(api: APIRequestContext, party: Party, dueInDays: number): Promise<Charge> {
  const dueDate = tenantDayPlus(dueInDays);
  const plan = await apiCreatePaymentPlan(api, party.eventId, [{ order: 1, label: 'Parcela única', expectedAmount: party.total, dueDate: tenantDayPlus(3) }]);
  const installmentId = plan.installments[0]!.id;
  if (dueInDays < 0) setInstallmentDueDateDirect(installmentId, dueDate);
  await fakeOpenAi.scriptNext(`Primeiro nome do cliente: ${firstName(party.person)}`, DUNNING_HOOK);
  await assertOk(await api.post(`/api/ai/installments/${installmentId}/dunning-suggestions`), 'POST /api/ai/installments/{id}/dunning-suggestions (massa 18.9)');
  return { party, installmentId, dueDate };
}

function chargeLine(c: Charge): string {
  return `parcela única de R$ ${money(c.party.total)}, vencimento ${brDate(c.dueDate)}, festa em ${brDate(c.party.date)}`;
}

/** 18.9 — empresa própria com 3 cobranças aguardando; `finish` leva a empresa ao estado do cenário. */
async function chargeCompany(lot: Lot, tag: string, opts: { whatsapp?: boolean }, finish: (api: APIRequestContext, template: MessageTemplate) => Promise<string | void> | string | void): Promise<{ account: SeededAccount; parts: string[] }> {
  return withCompany(lot, tag, async (account, api) => {
    const template = await messagingReady(lot, account, api, 'dunning', tag, opts.whatsapp);
    const charges: Charge[] = [];
    for (const party of await parties(lot, api, tag, [dayPlus(30), dayPlus(37), dayPlus(44)])) charges.push(await suggestCharge(api, party, 3));
    const extra = await finish(api, template);
    return { account, parts: [`cobranças aguardando: ${charges.map((c) => c.party.person.name).join(', ')}`, ...(extra ? [extra] : [])] };
  });
}

// ───────────────────────────── 18.10 — previsão de caixa ─────────────────────────────

const FORECAST_TEXT = JSON.stringify({
  narrative: 'As festas já contratadas sustentam o caixa dos próximos três meses. Depois disso a entrada cai: vale fechar novas festas agora.',
  recommendations: [
    { title: 'Combine a entrada das próximas festas', detail: 'Peça um sinal nas festas que ainda não têm plano de pagamento.', monthRef: null },
    { title: 'Preencha os meses mais fracos', detail: 'Ofereça datas de meio de semana para escolas e condomínios.', monthRef: null },
  ],
});

/**
 * 18.10 — empresa própria com 3 festas em meses diferentes e o recurso ligado.
 * `calculated`: previsão com o texto da IA, feita há 2 horas. `armed`: quantos
 * cálculos seguintes ainda recebem o texto do simulador.
 */
async function forecastCompany(lot: Lot, tag: string, index: number, opts: { calculated?: boolean; armed?: number; aiDown?: boolean; off?: boolean }): Promise<{ account: SeededAccount; parts: string[] }> {
  return withCompany(lot, tag, async (account, api) => {
    // Antes de ligar o recurso: a rotina semanal calcularia sozinha a empresa sem previsão.
    claimWeeklyScheduleDirect(account.tenantId, 'CashflowForecastWorker');
    await apiSetAiFeature(api, 'ai_cashflow_forecast', true);
    const list = await parties(lot, api, tag, [dayPlus(20), dayPlus(52), dayPlus(84)]);
    const receivable = await uniqueReceivable(lot, api, list[0]!.eventId, index);
    if (opts.aiDown) await breakAi(lot, api);
    const scripted = (opts.calculated ? 1 : 0) + (opts.armed ?? 0);
    if (scripted > 0) await fakeOpenAi.scriptNext(receivable, FORECAST_TEXT, scripted);
    if (opts.calculated) {
      const res = await api.post('/api/ai/cashflow-forecast/recalculate');
      await assertOk(res, 'POST /api/ai/cashflow-forecast/recalculate (massa 18.10)');
      if (!(await readJson<{ narrativeText: string | null }>(res)).narrativeText) throw new Error('massa 18.10: a previsão saiu sem o texto da IA');
      backdateCashflowForecastDirect(account.tenantId, 2);
    }
    if (opts.off) await apiSetAiFeature(api, 'ai_cashflow_forecast', false);
    return { account, parts: [`3 festas: ${list.map((p) => `${p.person.name} em ${brDate(p.date)}`).join(', ')}`, `total a receber R$ ${receivable}`] };
  });
}

// ───────────────────────────── 18.11 — resumo da semana ─────────────────────────────

const DIGEST_TEXT = [
  '## Como foi a semana passada',
  '- Uma festa realizada, sem ocorrências.',
  '',
  '## O que vem aí',
  '- Duas festas nesta semana, ainda **sem equipe escalada**.',
  '',
  '## Atenção',
  '- Confirme a equipe antes do fim de semana.',
].join('\n');

/**
 * 18.11 — empresa própria com 3 festas: uma concluída na semana passada, uma
 * hoje e uma no domingo desta semana, as duas últimas sem equipe.
 * `generated`: resumo da semana atual gerado há 2 horas; `armed`: quantos
 * resumos seguintes ainda recebem o texto do simulador.
 */
async function digestCompany(lot: Lot, tag: string, index: number, opts: { generated?: boolean; armed?: number; aiDown?: boolean; off?: boolean; pastWeeks?: number }): Promise<{ account: SeededAccount; parts: string[] }> {
  return withCompany(lot, tag, async (account, api) => {
    // Antes de ligar o recurso: a rotina de segunda-feira geraria sozinha o resumo da empresa sem nenhum.
    claimWeeklyScheduleDirect(account.tenantId, 'WeeklyDigestWorker');
    await apiSetAiFeature(api, 'ai_weekly_digest', true);
    const sinceMonday = (new Date(`${tenantDayPlus(0)}T00:00:00Z`).getUTCDay() + 6) % 7;
    const lastWeek = tenantDayPlus(-sinceMonday - 3);
    const list = await parties(lot, api, tag, [dayPlus(5), tenantDayPlus(0), tenantDayPlus(6 - sinceMonday)]);
    completeEventOnDirect(list[0]!.eventId, lastWeek);
    list[0]!.date = lastWeek;
    const receivable = await uniqueReceivable(lot, api, list[1]!.eventId, index);
    if (opts.aiDown) await breakAi(lot, api);
    const scripted = (opts.generated && !opts.aiDown ? 1 : 0) + (opts.armed ?? 0);
    if (scripted > 0) await fakeOpenAi.scriptNext(receivable, DIGEST_TEXT, scripted);
    const parts = [`festas: ${list.map((p) => `${p.person.name} em ${brDate(p.date)}`).join(', ')}`];
    if (opts.generated) {
      const res = await api.post('/api/ai/digests/generate');
      await assertOk(res, 'POST /api/ai/digests/generate (massa 18.11)');
      const { source } = await readJson<{ source: string }>(res);
      if (source !== (opts.aiDown ? 'RuleFallback' : 'Ai')) throw new Error(`massa 18.11: resumo gerado com origem inesperada (${source})`);
      backdateWeeklyDigestDirect(account.tenantId, 2);
    }
    for (let w = 1; w <= (opts.pastWeeks ?? 0); w++) {
      const week = { previousEvents: 2 + w, previousRevenue: 1500 * w + 250, currentEvents: w === 1 ? 1 : 1 + w };
      const monday = brDate(tenantDayPlus(-sinceMonday - 7 * w));
      cloneWeeklyDigestToPastDirect(account.tenantId, w, { ...week, content: `## Semana de ${monday}\n- ${week.previousEvents} festas na semana anterior a esta.\n- Receita de R$ ${money(week.previousRevenue)}.` });
      parts.push(`semana de ${monday}: ${week.previousEvents} festas na semana passada, receita R$ ${money(week.previousRevenue)}, ${week.currentEvents} na semana`);
    }
    if (opts.off) await apiSetAiFeature(api, 'ai_weekly_digest', false);
    return { account, parts };
  });
}

// ───────────────────────────── 18.12 — estúdio de marketing ─────────────────────────────

/** Gera uma peça com o texto dado; `match` é o trecho do pedido que casa com ele no simulador. */
async function marketingPiece(api: APIRequestContext, data: Record<string, unknown>, match: string, text: string): Promise<string> {
  await fakeOpenAi.scriptNext(match, text);
  const res = await api.post('/api/marketing-content/generate', { data });
  await assertOk(res, 'POST /api/marketing-content/generate (massa 18.12)');
  return (await readJson<{ id: string }>(res)).id;
}

// ───────────────────────────── 18.13 — configuração assistida ─────────────────────────────

/** O catálogo que o simulador sugere, no formato que o pedido à IA exige (`activityRefs` conta a partir de 0). */
const SETUP_KIT = JSON.stringify({
  eventCategories: [
    { name: 'Festa na piscina', group: 'Festa', defaultMinimumCollaborators: 2, defaultDurationMinutes: 240 },
    { name: 'Colônia de um dia', group: 'Comunitario', defaultMinimumCollaborators: 3, defaultDurationMinutes: 480 },
  ],
  activities: [
    { name: 'Caça ao tesouro pirata', category: 'Recreação dirigida', minAge: 4, maxAge: 10, durationMinutes: 40, minChildren: 5, maxChildren: 25, description: 'Pistas espalhadas pelo local até o baú.' },
    { name: 'Oficina de massinha', category: 'Oficina', minAge: 3, maxAge: 8, durationMinutes: 30, minChildren: 5, maxChildren: 20, description: 'Modelagem livre com moldes.' },
    { name: 'Gincana de equipes', category: 'Recreação dirigida', minAge: 6, maxAge: 12, durationMinutes: 45, minChildren: 10, maxChildren: 40, description: 'Provas em equipe com pontuação.' },
  ],
  packages: [
    { name: 'Tarde pirata', minChildren: 10, maxChildren: 25, includedCollaborators: 2, activityRefs: [0], description: 'Caça ao tesouro com recreadores caracterizados.' },
    { name: 'Festa completa de 4 horas', minChildren: 10, maxChildren: 40, includedCollaborators: 3, activityRefs: [0, 1, 2], description: 'Três atividades com equipe.' },
  ],
  displacementBands: [{ fromKm: 0, toKm: 10 }, { fromKm: 10, toKm: 25 }, { fromKm: 25, toKm: null }],
  checklistItems: [
    { categoryRef: 0, title: 'Confirmar salva-vidas com o local' },
    { categoryRef: 1, title: 'Conferir a lista de crianças com a escola' },
  ],
});

/** A descrição que quem testa digita: leva o nome da empresa, que é o trecho que casa no simulador. */
function businessDescription(account: SeededAccount): string {
  return `A ${account.name} faz recreação infantil em casas, condomínios e escolas, com caça ao tesouro, oficinas e gincanas para grupos de 10 a 40 crianças.`;
}

interface SetupSuggestion {
  eventCategories: Array<{ index: number; name: string; group: string; defaultMinimumCollaborators: number | null; defaultDurationMinutes: number | null }>;
  checklistItems: Array<{ categoryRef: number; title: string }>;
  activities: Array<{ index: number; name: string; category: string; minAge: number; maxAge: number; durationMinutes: number; minChildren: number; maxChildren: number; description: string | null }>;
  packages: Array<{ name: string; minChildren: number; maxChildren: number; includedCollaborators: number; activityRefs: number[]; description: string | null }>;
  displacementBands: Array<{ fromKm: number; toKm: number | null }>;
  clauses: Array<{ key: string }>;
}

/** Pede a sugestão e cria tudo, como o "Criar meu catálogo" com todos os itens marcados. */
async function applyWholeSetup(api: APIRequestContext, description: string): Promise<void> {
  const res = await api.post('/api/ai/onboarding/suggest-setup', { data: { businessDescription: description } });
  await assertOk(res, 'POST /api/ai/onboarding/suggest-setup (massa 18.13)');
  const s = await readJson<SetupSuggestion>(res);
  await assertOk(
    await api.post('/api/ai/onboarding/apply-setup', {
      data: {
        eventCategories: s.eventCategories.map(({ index, ...c }) => ({ ref: index, ...c })),
        checklistItems: s.checklistItems.map(({ categoryRef, title }) => ({ categoryRef, title })),
        activities: s.activities.map(({ index, ...a }) => ({ ref: index, ...a })),
        packages: s.packages.map(({ name, minChildren, maxChildren, includedCollaborators, activityRefs, description: text }) => ({ name, minChildren, maxChildren, includedCollaborators, activityRefs, description: text })),
        displacementRule: { bands: s.displacementBands.map(({ fromKm, toKm }, i) => ({ fromKm, toKm, amount: 30 + i * 25 })) },
        clauseKeys: s.clauses.map((c) => c.key),
      },
    }),
    'POST /api/ai/onboarding/apply-setup (massa 18.13)',
  );
}

// ───────────────────────────── 18.14 — cronograma da festa ─────────────────────────────

const SAVED_BLOCKS = [
  { startTime: '14:00', durationMinutes: 30, title: 'Recepção das crianças', description: 'Crachás e brincadeiras livres.' },
  { startTime: '14:35', durationMinutes: 45, title: 'Oficina de pintura', description: 'Uma tela por criança.' },
  { startTime: '15:25', durationMinutes: 20, title: 'Hora do bolo', description: 'Parabéns e fotos.' },
];

/** Grava o cronograma da festa como a tela grava. */
async function saveTimeline(api: APIRequestContext, eventId: string, blocks: typeof SAVED_BLOCKS): Promise<void> {
  const res = await api.put(`/api/ai/event-timeline/${eventId}`, {
    data: {
      blocks: blocks.map((b) => ({ id: null, ...b, kind: 'Ai', icon: null, responsibleCollaboratorId: null, responsibleCollaboratorName: null, tags: [] })),
      suggestions: [],
      extraSuggestions: [],
    },
  });
  await assertOk(res, 'PUT /api/ai/event-timeline/{id} (massa 18.14)');
}

/** O cronograma que o simulador devolve para a festa da atividade dada. */
async function armTimeline(party: Party): Promise<void> {
  const blocks = [
    { startTime: '14:00', durationMinutes: 25, title: 'Chegada com música', description: 'Pulseiras e dança.' },
    { startTime: '14:30', durationMinutes: 40, title: 'Pintura em equipe', description: 'Um painel para a família guardar.' },
    { startTime: '15:15', durationMinutes: 30, title: 'Gincana', description: 'Três provas rápidas.' },
    { startTime: '15:50', durationMinutes: 20, title: 'Parabéns', description: 'Bolo e foto do grupo.' },
  ];
  const content = JSON.stringify({ blocks: blocks.map((b) => ({ ...b, responsibleCollaboratorId: null, responsibleCollaboratorName: null, tags: [] })), extraSuggestions: ['Separe um avental por criança.'] });
  await fakeOpenAi.scriptNext(party.activityName, content, 2);
}

const timelineUrl = (lot: Lot, eventId: string) => `${lot.frontUrl}/app/ai/events/${eventId}/timeline`;

export const aiSeeds: FlowSeed[] = [
  {
    flow: '18.1',
    summary: '4 empresas próprias: uma com chamadas de IA neste mês e nos 2 anteriores (3 por mês, de 3 funcionalidades), uma com 42.000 dos 50.000 créditos usados, uma sem IA no plano e uma com IA e sem nenhum consumo.',
    run: async (lot) => {
      await withCompany(lot, 'consumo181', async (account) => {
        const months = [
          seedMonthUsage(account.tenantId, 0, [['ProposeBudget', 3200], ['GenerateTimeline', 2150], ['Chat', 1400]]),
          seedMonthUsage(account.tenantId, 1, [['ProposeBudget', 2100], ['GenerateTimeline', 1800], ['Chat', 950]]),
          seedMonthUsage(account.tenantId, 2, [['ProposeBudget', 1500], ['GenerateTimeline', 700], ['Chat', 320]]),
        ];
        noteOwnCompany(lot, 'Empresa com consumo de IA', account, [`Usados ${credits(6750)}, Limite ${credits(MONTHLY_LIMIT)}, Restantes ${credits(MONTHLY_LIMIT - 6750)}`, ...months], { for: ['CF-01', 'CF-02'] });
      });
      await withCompany(lot, 'limite181', async (account) => {
        const month = seedMonthUsage(account.tenantId, 0, [['ProposeBudget', 20_000], ['GenerateTimeline', 15_000], ['Chat', 7000]]);
        noteOwnCompany(lot, 'Empresa perto do limite', account, [`${month} de ${credits(MONTHLY_LIMIT)}`], { for: ['CE-01'] });
      });
      await withCompany(lot, 'semia181', async (account) => {
        setSubscriptionPlanDirect(account.tenantId, 'plan_free');
        noteOwnCompany(lot, 'Empresa sem IA no plano', account, ['plano gratuito', `endereço: ${lot.frontUrl}/app/ai/usage`], { for: ['CE-02'] });
      });
      await withCompany(lot, 'outra181', async (account) => {
        noteOwnCompany(lot, 'Outra empresa, sem consumo', account, ['IA no plano e nenhuma chamada até hoje'], { for: ['CE-03', 'CE-04'] });
      });
    },
  },
  {
    flow: '18.2',
    summary: '5 empresas próprias: uma com o assistente e o copiloto ligados, 3 festas nos próximos dias e um usuário Financeiro, uma com os 50.000 créditos do mês usados, uma com a IA fora do ar, uma só com o assistente e uma com o assistente desligado.',
    run: async (lot) => {
      await withCompany(lot, 'copiloto182', async (account, api) => {
        await apiSetAiFeature(api, 'ai_chat', true);
        await apiSetAiFeature(api, 'ai_copilot', true);
        const list = await parties(lot, api, 'copiloto182', [dayPlus(4), dayPlus(8), dayPlus(12)]);
        noteOwnCompany(
          lot,
          'Empresa do copiloto',
          account,
          [`3 festas: ${list.map(partyLine).join(', ')}`, extraUser(lot, account.tenantId, 'Financial', 'financeiro182'), 'com o simulador a resposta repete a pergunta e não mostra "consultei:"; a resposta com os dados da empresa pede a IA de verdade'],
          { for: ['CF-01', 'CF-02', 'CE-03'] },
        );
      });
      await withCompany(lot, 'esgotada182', async (account, api) => {
        await apiSetAiFeature(api, 'ai_chat', true);
        seedMonthUsage(account.tenantId, 0, [['ProposeBudget', 30_000], ['GenerateTimeline', 15_000], ['Chat', 5000]]);
        noteOwnCompany(lot, 'Empresa com a franquia esgotada', account, ['assistente ligado', `${credits(MONTHLY_LIMIT)} de ${credits(MONTHLY_LIMIT)} créditos usados no mês`], { for: ['CE-01'] });
      });
      await withCompany(lot, 'fora182', async (account, api) => {
        await apiSetAiFeature(api, 'ai_chat', true);
        await breakAi(lot, api);
        noteOwnCompany(lot, 'Empresa com a IA fora do ar', account, ['assistente ligado', 'provedor de IA próprio num endereço que não responde'], { for: ['CE-02'] });
      });
      await withCompany(lot, 'simples182', async (account, api) => {
        await apiSetAiFeature(api, 'ai_chat', true);
        await apiSetAiFeature(api, 'ai_copilot', false);
        noteOwnCompany(lot, 'Empresa só com o assistente', account, ['assistente ligado e copiloto desligado'], { for: ['CE-04'] });
      });
      await withCompany(lot, 'desligado182', async (account, api) => {
        await apiSetAiFeature(api, 'ai_chat', false);
        noteOwnCompany(lot, 'Empresa com o assistente desligado', account, ['assistente desligado na Central de IA'], { for: ['CE-05'] });
      });
    },
  },
  {
    flow: '18.7',
    summary: '4 empresas próprias: uma com a "Festa de novo" ligada, o assistente desligado, um Gestor e um Financeiro, uma com 3 modelos de WhatsApp aprovados para configurar a "Festa de novo", uma com um modelo salvo que deixou de ser de Divulgação e uma sem IA no plano.',
    run: async (lot) => {
      await withCompany(lot, 'central187', async (account, api) => {
        const template = await messagingReady(lot, account, api, 'birthday', 'central187');
        await apiSetAiFeature(api, 'ai_chat', false);
        noteOwnCompany(
          lot,
          'Empresa da Central de IA',
          account,
          ['"Assistente de IA (chat)" desligado', `"Festa de novo" ligada com o modelo "${template.name}"`, extraUser(lot, account.tenantId, 'Manager', 'gestor187'), extraUser(lot, account.tenantId, 'Financial', 'financeiro187')],
          { for: ['CF-01', 'CF-02', 'CE-02', 'CE-04', 'CE-05'] },
        );
      });
      await withCompany(lot, 'configurar187', async (account, api) => {
        enableWhatsAppFeaturesDirect(account.tenantId);
        const first = messageTemplate(lot, 'birthday', 'configurar187a');
        const second = messageTemplate(lot, 'birthday', 'configurar187b');
        const charge = messageTemplate(lot, 'dunning', 'configurar187');
        seedConnectedWhatsappTenantDirect(account.tenantId, [first.id, second.id, charge.id]);
        await apiSetAiFeature(api, 'ai_birthday_campaigns', true, birthdayConfig(first.id));
        noteOwnCompany(
          lot,
          'Empresa da configuração da "Festa de novo"',
          account,
          [`ligada com o modelo "${first.name}" e 75 dias`, `escolha o outro modelo de Divulgação: "${second.name}"`, `modelo de Utilidade, que não aparece na lista: "${charge.name}"`],
          { for: ['CF-03'] },
        );
      });
      await withCompany(lot, 'categoria187', async (account, api) => {
        enableWhatsAppFeaturesDirect(account.tenantId);
        const saved = messageTemplate(lot, 'birthday', 'categoria187a');
        const valid = messageTemplate(lot, 'birthday', 'categoria187b');
        seedConnectedWhatsappTenantDirect(account.tenantId, [saved.id, valid.id]);
        await apiSetAiFeature(api, 'ai_birthday_campaigns', true, birthdayConfig(saved.id));
        setWhatsAppTemplateCategoryDirect(saved.id, 'Utility');
        noteOwnCompany(lot, 'Empresa com o modelo de outra categoria', account, [`modelo salvo, hoje de Utilidade: "${saved.name}"`, `modelo de Divulgação na lista: "${valid.name}"`], { for: ['CE-03'] });
      });
      await withCompany(lot, 'semia187', async (account) => {
        setSubscriptionPlanDirect(account.tenantId, 'plan_free');
        noteOwnCompany(lot, 'Empresa sem IA no plano', account, ['plano gratuito', `endereço: ${lot.frontUrl}/app/settings/ai-features`], { for: ['CE-01'] });
      });
    },
  },
  {
    flow: '18.8',
    summary: 'Uma empresa própria com 8 campanhas de aniversário aguardando (uma de cliente sem telefone, uma de cliente que não quer mensagens e uma com oportunidade aberta) e um Financeiro, mais 5 empresas próprias: sem modelo configurado, com o modelo reprovado, com a "Festa de novo" desligada, sem WhatsApp no plano (3 campanhas em cada) e uma com 2 festas concluídas em que só um responsável autorizou o lembrete.',
    run: async (lot) => {
      await withCompany(lot, 'festa188', async (account, api) => {
        enableFeatureFlagDirect(account.tenantId, 'feature_leads');
        const template = await messagingReady(lot, account, api, 'birthday', 'festa188');
        const list = await campaigns(lot, account, api, 'festa188', ['Helena', 'Miguel', 'Laura', 'Theo', 'Alice', 'Bento', 'Manuela', 'Davi']);
        noteOwnCompany(lot, 'Empresa da Festa de novo', account, [`8 campanhas aguardando, com o modelo "${template.name}"`, extraUser(lot, account.tenantId, 'Financial', 'financeiro188')], { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-01', 'CE-05', 'CE-08'] });
        await fakeOpenAi.scriptNext(`Primeiro nome da criança: ${list[1]!.child}`, 'O próximo aniversário está chegando e as melhores datas saem primeiro. Vamos reservar a sua?', 3);
        const linked = list[4]!.person;
        await assertOk(
          await api.post('/api/leads', { data: { name: linked.name, whatsAppPhone: linked.phone, email: linked.email, source: 'WhatsApp', isRecurring: false } }),
          'POST /api/leads (massa 18.8)',
        );
        setClientPhoneDirect(list[5]!.clientId, null);
        await apiCreateContactIdentity(api, { displayName: list[7]!.person.name, whatsappPhones: [toE164Br(list[7]!.person.phone)], consentStatus: 'OptOut' });
        const details = [
          'edite o texto e aprove',
          `peça "Gerar outra" (${SIMULATOR_TIP})`,
          'dispense só esta sugestão',
          'dispense com "Nunca mais contatar"',
          `aprove e vincule a oportunidade aberta de mesmo nome, "${linked.name}"`,
          'o cliente não tem telefone',
          'entre com o Financeiro e tente aprovar esta',
          'o contato do cliente está marcado como quem não quer receber mensagens',
        ];
        list.forEach((c, i) =>
          lot.note(`Campanha de ${c.child} (cliente ${c.person.name})`, `na fila da Empresa da Festa de novo · ${i === 5 ? 'sem telefone' : `telefone ${c.person.phone}`} · ${details[i]}`, {
            for: [['CF-01'], ['CF-02'], ['CF-03'], ['CF-03'], ['CF-04'], ['CE-01'], ['CE-05'], ['CE-08']][i],
          }),
        );
      });
      const unset = await campaignCompany(lot, 'semmodelo188', ['Rafaela', 'Otávio', 'Lívia'], {}, (api) => apiSetAiFeature(api, 'ai_birthday_campaigns', true, JSON.stringify({ leadDays: 75 })));
      noteOwnCompany(lot, 'Empresa sem modelo configurado', unset.account, [unset.line, 'nenhum modelo de mensagem escolhido na Central de IA'], { for: ['CE-02'] });
      const rejected = await campaignCompany(lot, 'reprovado188', ['Isabela', 'Caio', 'Yasmin'], {}, (_, template) => setWhatsAppTemplateStatusDirect(template.id, 'Rejected'));
      noteOwnCompany(lot, 'Empresa com o modelo reprovado', rejected.account, [rejected.line, 'o modelo escolhido foi reprovado depois'], { for: ['CE-03'] });
      const off = await campaignCompany(lot, 'desligada188', ['Pietro', 'Marina', 'Enzo'], {}, (api, template) => apiSetAiFeature(api, 'ai_birthday_campaigns', false, birthdayConfig(template.id)));
      noteOwnCompany(lot, 'Empresa com a Festa de novo desligada', off.account, [`${off.line} (criadas antes de desligar)`], { for: ['CE-04'] });
      const noWhatsApp = await campaignCompany(lot, 'semwhats188', ['Valentina', 'Joaquim', 'Eloá'], { whatsapp: false }, () => undefined);
      noteOwnCompany(lot, 'Empresa sem WhatsApp no plano', noWhatsApp.account, [noWhatsApp.line], { for: ['CE-07'] });
      await withCompany(lot, 'consentimento188', async (account, api) => {
        await messagingReady(lot, account, api, 'birthday', 'consentimento188');
        const [allowed, refused] = await parties(lot, api, 'consentimento188', [dayPlus(5), dayPlus(6)]);
        // A recusa entra antes: quando a rotina alcança a empresa, as duas festas já estão concluídas.
        await finishedPartyWithChild(api, refused!, 'Lorena', false);
        await fakeOpenAi.scriptNext('Primeiro nome da criança: Sofia', 'A festa de Sofia foi linda. Que tal já pensar na próxima?');
        await finishedPartyWithChild(api, allowed!, 'Sofia', true);
        await runBirthdayRoutine(api, 'Sofia');
        noteOwnCompany(
          lot,
          'Empresa do consentimento',
          account,
          [`Sofia (cliente ${allowed!.person.name}): o responsável autorizou o lembrete`, `Lorena (cliente ${refused!.person.name}): o responsável não autorizou`, 'rotina diária já rodada na carga'],
          { for: ['CE-06'] },
        );
      });
    },
  },
  {
    flow: '18.9',
    summary: 'Uma empresa própria com 7 festas (6 com cobrança sugerida: uma de parcela paga depois, uma de cliente com telefone incompleto e uma vencida; e uma com a primeira parcela paga e a segunda em aberto, sem cobrança) e um Financeiro, mais 4 empresas próprias com 3 cobranças cada: sem modelo configurado (e uma festa a mais sem cobrança), com o modelo reprovado, com a cobrança desligada e sem WhatsApp no plano.',
    run: async (lot) => {
      await withCompany(lot, 'cobranca189', async (account, api) => {
        const template = await messagingReady(lot, account, api, 'dunning', 'cobranca189');
        const list = await parties(lot, api, 'cobranca189', [30, 34, 38, 42, 46, 50, 60].map((day) => dayPlus(day)));
        const open = list[6]!;
        const charges: Charge[] = [];
        for (const [i, party] of list.slice(0, 6).entries()) charges.push(await suggestCharge(api, party, i === 4 ? -4 : 3));
        await apiRegisterPayment(api, charges[2]!.party.eventId, { amount: charges[2]!.party.total, method: 'Pix', installmentId: charges[2]!.installmentId });
        setClientPhoneDirect(charges[3]!.party.clientId, '4199');
        noteOwnCompany(lot, 'Empresa das cobranças sugeridas', account, [`6 cobranças aguardando, com o modelo "${template.name}"`, extraUser(lot, account.tenantId, 'Financial', 'financeiro189')], { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-05', 'CE-06'] });
        const details = [
          'edite a frase e aprove',
          'descarte com um motivo',
          'a parcela já foi paga: teste logo depois da carga, porque a rotina (de 6 em 6 horas) tira esta cobrança da fila',
          'o telefone do cliente está incompleto (4199)',
          `"Vencida", saldo de R$ ${money(charges[4]!.party.total)}: escreva na frase um valor diferente deste`,
          'entre com o Financeiro e tente aprovar e descartar esta',
        ];
        charges.forEach((c, i) =>
          lot.note(`Cobrança de ${c.party.person.name}`, `na fila da Empresa das cobranças sugeridas · ${chargeLine(c)} · ${details[i]}`, {
            for: [['CF-01'], ['CF-03'], ['CE-01'], ['CE-02'], ['CE-05'], ['CE-06']][i],
          }),
        );
        const signal = Math.round(open.total * 30) / 100;
        const rest = Math.round((open.total - signal) * 100) / 100;
        // A segunda vence em 40 dias: fora do prazo da rotina, que criaria a cobrança sozinha.
        const plan = await apiCreatePaymentPlan(api, open.eventId, [
          { order: 1, label: 'Sinal', expectedAmount: signal, dueDate: tenantDayPlus(3) },
          { order: 2, label: 'Saldo', expectedAmount: rest, dueDate: tenantDayPlus(40) },
        ]);
        await apiRegisterPayment(api, open.eventId, { amount: signal, method: 'Pix', installmentId: plan.installments.find((x) => x.order === 1)!.id });
        await fakeOpenAi.scriptNext(`Primeiro nome do cliente: ${firstName(open.person)}`, DUNNING_HOOK);
        lot.note(
          `Festa de ${open.person.name}, sem cobrança`,
          `${lot.frontUrl}/app/events/${open.eventId} · na Empresa das cobranças sugeridas · Sinal de R$ ${money(signal)} pago · Saldo de R$ ${money(rest)} em aberto, vence em ${brDate(tenantDayPlus(40))} · ${SIMULATOR_TIP}`,
          { for: ['CF-02'] },
        );
      });
      const unset = await chargeCompany(lot, 'semmodelo189', {}, async (api) => {
        const [party] = await parties(lot, api, 'festa189', [dayPlus(55)]);
        await apiCreatePaymentPlan(api, party!.eventId, [{ order: 1, label: 'Parcela única', expectedAmount: party!.total, dueDate: tenantDayPlus(40) }]);
        await apiSetAiFeature(api, 'ai_dunning', true, JSON.stringify({ tone: 'proximo' }));
        return `festa com parcela em aberto e sem cobrança: ${party!.person.name}, ${lot.frontUrl}/app/events/${party!.eventId}`;
      });
      noteOwnCompany(lot, 'Empresa sem modelo de cobrança', unset.account, [...unset.parts, 'nenhum modelo de mensagem escolhido na Central de IA'], { for: ['CE-03'] });
      const rejected = await chargeCompany(lot, 'reprovado189', {}, (_, template) => setWhatsAppTemplateStatusDirect(template.id, 'Rejected'));
      noteOwnCompany(lot, 'Empresa com o modelo de cobrança reprovado', rejected.account, [...rejected.parts, 'o modelo escolhido foi reprovado depois'], { for: ['CE-04'] });
      const off = await chargeCompany(lot, 'desligada189', {}, (api, template) => apiSetAiFeature(api, 'ai_dunning', false, dunningConfig(template.id)));
      noteOwnCompany(lot, 'Empresa com a cobrança desligada', off.account, [...off.parts, 'criadas antes de desligar'], { for: ['CE-07'] });
      const noWhatsApp = await chargeCompany(lot, 'semwhats189', { whatsapp: false }, () => undefined);
      noteOwnCompany(lot, 'Empresa sem WhatsApp no plano', noWhatsApp.account, noWhatsApp.parts, { for: ['CE-08'] });
    },
  },
  {
    flow: '18.10',
    summary: '5 empresas próprias, cada uma com 3 festas em meses diferentes: uma nunca calculada, uma nunca calculada e com a IA fora do ar, uma calculada há 2 horas para recalcular em duas abas, uma calculada há 2 horas com um usuário Financeiro e uma com a previsão desligada.',
    run: async (lot) => {
      const fresh = await forecastCompany(lot, 'nova1810', 1, { armed: 1 });
      noteOwnCompany(lot, 'Empresa sem previsão calculada', fresh.account, [...fresh.parts, SIMULATOR_TIP], { for: ['CF-01'] });
      const down = await forecastCompany(lot, 'fora1810', 2, { aiDown: true });
      noteOwnCompany(lot, 'Empresa com a IA fora do ar', down.account, [...down.parts, 'sem previsão calculada', 'provedor de IA próprio num endereço que não responde'], { for: ['CE-02'] });
      const tabs = await forecastCompany(lot, 'abas1810', 3, { calculated: true, armed: 1 });
      noteOwnCompany(lot, 'Empresa das duas abas', tabs.account, [...tabs.parts, 'previsão calculada há 2 horas: abra a tela em duas abas antes de recalcular', SIMULATOR_TIP], { for: ['CE-01'] });
      const read = await forecastCompany(lot, 'analise1810', 4, { calculated: true });
      noteOwnCompany(lot, 'Empresa com a previsão calculada', read.account, [...read.parts, 'análise da IA calculada há 2 horas, ainda sem avaliação', extraUser(lot, read.account.tenantId, 'Financial', 'financeiro1810')], { for: ['CF-02', 'CE-03'] });
      const off = await forecastCompany(lot, 'desligada1810', 5, { off: true });
      noteOwnCompany(lot, 'Empresa com a previsão desligada', off.account, off.parts, { for: ['CE-04'] });
    },
  },
  {
    flow: '18.11',
    summary: '5 empresas próprias, cada uma com uma festa concluída na semana passada e duas nesta semana sem equipe: uma sem nenhum resumo, uma com o resumo atual, os das 3 semanas anteriores e um usuário Financeiro, uma com o resumo gerado há 2 horas para gerar em duas abas, uma com o resumo montado sem IA e uma com o recurso desligado depois de gerar.',
    run: async (lot) => {
      const fresh = await digestCompany(lot, 'nova1811', 11, { armed: 1 });
      noteOwnCompany(lot, 'Empresa sem resumo', fresh.account, [...fresh.parts, SIMULATOR_TIP], { for: ['CF-01'] });
      const weeks = await digestCompany(lot, 'semanas1811', 12, { generated: true, pastWeeks: 3 });
      noteOwnCompany(lot, 'Empresa com semanas anteriores', weeks.account, [...weeks.parts, 'resumo atual gerado há 2 horas', extraUser(lot, weeks.account.tenantId, 'Financial', 'financeiro1811')], { for: ['CF-02', 'CE-03'] });
      const tabs = await digestCompany(lot, 'abas1811', 13, { generated: true, armed: 1 });
      noteOwnCompany(lot, 'Empresa das duas abas', tabs.account, [...tabs.parts, 'resumo gerado há 2 horas: abra a tela em duas abas antes de gerar', SIMULATOR_TIP], { for: ['CE-01'] });
      const down = await digestCompany(lot, 'fora1811', 14, { generated: true, aiDown: true });
      noteOwnCompany(lot, 'Empresa com o resumo sem IA', down.account, [...down.parts, 'resumo atual montado só com os números'], { for: ['CE-04'] });
      const off = await digestCompany(lot, 'desligada1811', 15, { generated: true, off: true });
      noteOwnCompany(lot, 'Empresa com o resumo desligado', off.account, [...off.parts, 'recurso desligado depois de gerar o resumo'], { for: ['CE-02'] });
    },
  },
  {
    flow: '18.12',
    summary: 'Na empresa do lote, com o Estúdio de marketing ligado: uma atividade e um pacote para escrever a peça, 3 peças prontas (um post, uma mensagem de status e uma legenda, esta já copiada), 3 avaliações para colar e um usuário de cada perfil. Mais 3 empresas próprias: outra empresa com uma peça só dela, uma com o recurso desligado e uma com a IA fora do ar.',
    run: async (lot) => {
      await apiSetAiFeature(lot.api, 'ai_marketing_content', true);
      noteCompany(lot, { for: ['CE-01'] });
      const activity = await apiCreateActivity(lot.api, { name: `Oficina de slime ${lot.id}`, description: 'Cada criança faz e leva o seu slime.' });
      const pack = await apiCreatePackage(lot.api, { name: `Pacote ciência maluca ${lot.id}`, activityIds: [activity.id] });
      await fakeOpenAi.scriptNext(activity.name, 'Mão na massa e muita risada: a oficina de slime chegou para deixar a festa ainda mais divertida. Chame a gente para combinar a data!', 3);
      lot.note(`Atividade para o post: ${activity.name}`, `ativa · também no pacote "${pack.name}" · ${SIMULATOR_TIP}`, { for: ['CF-01'] });
      const post = `Festa da primavera ${lot.id}`;
      await marketingPiece(lot.api, { type: 'InstagramPost', topic: post }, post, 'A primavera pede festa ao ar livre! Monte com a gente uma tarde de brincadeiras para a turma toda.');
      await fakeOpenAi.scriptNext(post, 'Flores, sol e criançada brincando: a sua festa de primavera começa aqui. Vamos conversar?', 3);
      lot.note(`Peça pronta: post com o tema "${post}"`, `em "Últimas peças" · peça uma variação dela · ${SIMULATOR_TIP}`, { for: ['CF-02'] });
      const status = `Agenda de fim de ano aberta ${lot.id}`;
      await marketingPiece(lot.api, { type: 'WhatsAppStatus', topic: status }, status, 'Agenda de fim de ano aberta! Chame aqui e garanta a data da sua festa.');
      lot.note(`Peça pronta: mensagem de status "${status}"`, 'em "Últimas peças"');
      const caption = `Dia das Crianças ${lot.id}`;
      const captionId = await marketingPiece(lot.api, { type: 'SeasonalCaption', occasion: caption }, caption, 'Dia das Crianças é dia de brincar junto. Feliz dia para todos os pequenos!');
      await assertOk(await lot.api.post(`/api/marketing-content/${captionId}/copied`), 'POST /api/marketing-content/{id}/copied (massa 18.12)');
      lot.note(`Peça pronta: legenda de "${caption}"`, 'em "Últimas peças", marcada como copiada');
      const reviews = [
        { text: 'As crianças amaram a recreação! Equipe pontual e muito carinhosa do começo ao fim.', reply: 'Que alegria ler isso! Foi um prazer fazer parte desse dia. Contem com a gente na próxima festa.' },
        { text: 'Gostei da festa, mas a oficina de pintura começou vinte minutos depois do combinado.', reply: 'Obrigado por contar como foi. Sentimos pelo atraso na oficina e já ajustamos a nossa preparação.' },
        { text: 'Festa animada, só achei que faltou brincadeira para os menores de três anos.', reply: 'Obrigado pelo retorno! Temos opções para os bem pequenos e vamos sugeri-las logo no planejamento.' },
      ];
      for (const [i, review] of reviews.entries()) {
        await fakeOpenAi.scriptNext(review.text, review.reply);
        lot.note(`Avaliação ${i + 1} para colar`, `${review.text} (${SIMULATOR_TIP})`, { for: ['CF-03'] });
      }
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      await withCompany(lot, 'outra1812', async (account, api) => {
        await apiSetAiFeature(api, 'ai_marketing_content', true);
        const topic = `Colônia de férias ${lot.id}`;
        await marketingPiece(api, { type: 'InstagramPost', topic }, topic, 'Férias com brincadeira do começo ao fim: a nossa colônia está com as inscrições abertas!');
        noteOwnCompany(lot, 'Outra empresa', account, [`uma peça em "Últimas peças": post com o tema "${topic}"`], { for: ['CE-05'] });
      });
      await withCompany(lot, 'desligada1812', async (account, api) => {
        await apiSetAiFeature(api, 'ai_marketing_content', false);
        noteOwnCompany(lot, 'Empresa com o Estúdio desligado', account, [`endereço: ${lot.frontUrl}/app/ai/content-studio`], { for: ['CE-03'] });
      });
      await withCompany(lot, 'fora1812', async (account, api) => {
        await apiSetAiFeature(api, 'ai_marketing_content', true);
        await breakAi(lot, api);
        noteOwnCompany(lot, 'Empresa com a IA fora do ar', account, ['provedor de IA próprio num endereço que não responde', 'tema para digitar: Festa de aniversário no parque'], { for: ['CE-02'] });
      });
    },
  },
  {
    flow: '18.13',
    summary: '5 empresas próprias, cada uma com a descrição do negócio para digitar: duas sem catálogo e com a sugestão da IA preparada, uma com o catálogo sugerido já criado e um Gestor, uma com o recurso desligado e uma com a IA fora do ar.',
    run: async (lot) => {
      for (const [i, tag] of ['criar1813', 'revisar1813'].entries()) {
        await withCompany(lot, tag, async (account, api) => {
          await apiSetAiFeature(api, 'ai_onboarding', true);
          await fakeOpenAi.scriptNext(account.name, SETUP_KIT, 3);
          noteOwnCompany(
            lot,
            ['Empresa sem catálogo', 'Empresa para revisar o pacote'][i]!,
            account,
            [`digite: ${businessDescription(account)}`, 'a sugestão traz 3 atividades e 2 pacotes; o "Tarde pirata" só tem a "Caça ao tesouro pirata"', SIMULATOR_TIP],
            { for: [['CF-01'], ['CE-01']][i] },
          );
        });
      }
      await withCompany(lot, 'repetir1813', async (account, api) => {
        await apiSetAiFeature(api, 'ai_onboarding', true);
        await fakeOpenAi.scriptNext(account.name, SETUP_KIT, 3);
        await applyWholeSetup(api, businessDescription(account));
        noteOwnCompany(lot, 'Empresa com o catálogo já criado', account, [`digite: ${businessDescription(account)}`, 'tudo o que a sugestão traz já existe no catálogo', extraUser(lot, account.tenantId, 'Manager', 'gestor1813'), SIMULATOR_TIP], { for: ['CF-02', 'CE-03'] });
      });
      await withCompany(lot, 'desligada1813', async (account, api) => {
        await apiSetAiFeature(api, 'ai_onboarding', false);
        await fakeOpenAi.scriptNext(account.name, SETUP_KIT, 3);
        noteOwnCompany(lot, 'Empresa com a configuração assistida desligada', account, [`digite: ${businessDescription(account)}`, SIMULATOR_TIP], { for: ['CE-02'] });
      });
      await withCompany(lot, 'fora1813', async (account, api) => {
        await apiSetAiFeature(api, 'ai_onboarding', true);
        await breakAi(lot, api);
        noteOwnCompany(lot, 'Empresa com a IA fora do ar', account, [`digite: ${businessDescription(account)}`, 'provedor de IA próprio num endereço que não responde'], { for: ['CE-04'] });
      });
    },
  },
  {
    flow: '18.14',
    summary: 'Na empresa do lote, 4 festas: uma que nunca teve cronograma e 3 com um cronograma de 3 blocos, mais um usuário de cada perfil. Duas empresas próprias com uma festa e o cronograma salvo (uma com o recurso desligado, outra com a IA fora do ar) e o endereço do cronograma de uma festa de outra empresa.',
    run: async (lot) => {
      const list = await parties(lot, lot.api, 'cronograma1814', [24, 26, 28, 30].map((day) => lot.freeDay(dayPlus(day))));
      const details = [
        `sem cronograma: gere o primeiro com a IA (${SIMULATOR_TIP})`,
        'cronograma de 3 blocos, o último das 15:25 às 15:45: acrescente um bloco e uma pausa',
        `cronograma de 3 blocos: gere de novo (${SIMULATOR_TIP})`,
        'cronograma de 3 blocos: abra com o Financeiro',
      ];
      for (const [i, party] of list.entries()) {
        if (i > 0) await saveTimeline(lot.api, party.eventId, SAVED_BLOCKS);
        if (i === 0 || i === 2) await armTimeline(party);
        lot.note(`Festa de ${party.person.name} em ${brDate(party.date)}`, `${lot.frontUrl}/app/events/${party.eventId} · cronograma: ${timelineUrl(lot, party.eventId)} · ${details[i]}`, {
          for: [['CF-01', 'CE-01'], ['CF-02'], ['CF-03'], ['CE-03']][i],
        });
      }
      await noteRoleUsers(lot, { for: [[], [], ['CE-03']] });
      await withCompany(lot, 'desligada1814', async (account, api) => {
        const [party] = await parties(lot, api, 'desligada1814', [dayPlus(24)]);
        await saveTimeline(api, party!.eventId, SAVED_BLOCKS);
        await apiSetAiFeature(api, 'ai_event_timeline', false);
        noteOwnCompany(lot, 'Empresa com o cronograma por IA desligado', account, [`festa de ${party!.person.name}, com 3 blocos salvos: ${timelineUrl(lot, party!.eventId)}`], { for: ['CE-02'] });
      });
      await withCompany(lot, 'fora1814', async (account, api) => {
        const [party] = await parties(lot, api, 'fora1814', [dayPlus(24)]);
        await saveTimeline(api, party!.eventId, SAVED_BLOCKS);
        await breakAi(lot, api);
        noteOwnCompany(lot, 'Empresa com a IA fora do ar', account, [`festa de ${party!.person.name}, com 3 blocos salvos: ${timelineUrl(lot, party!.eventId)}`, 'provedor de IA próprio num endereço que não responde'], { for: ['CE-05'] });
      });
      const other = await otherCompanyWithData(lot);
      lot.note(`Festa de outra empresa (${other.name})`, `entre com o dono da empresa do lote e abra: ${timelineUrl(lot, other.eventId)}`, { for: ['CE-04'] });
    },
  },
];
