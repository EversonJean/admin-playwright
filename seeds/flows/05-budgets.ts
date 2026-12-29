import {
  apiCreateActivity,
  apiCreateBudgetTemplate,
  apiCreateClient,
  apiCreateCollaboratorLevel,
  apiCreateEventCategory,
  apiCreatePackage,
  apiCreateProduct,
  apiSetAiFeature,
  apiSetCompanyAddress,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  AcceptBudgetResult,
  apiConfirmCommunityBudget,
  apiCreateBudget,
  apiSendBudget,
  budgetRequestBody,
  CreateBudgetInput,
} from '../../helpers/api-event-flow';
import {
  completeEventInThePastDirect,
  enableFeatureFlagDirect,
  execSql,
  seedCompletedRefusalAnalysisDirect,
} from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { apiCreateEquipmentType, apiCreateEquipmentUnit } from '../../helpers/rental-preparation';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { addressAt } from '../../helpers/week-staffing';
import {
  acceptedBudgetsWithNews,
  acceptedEventsAt,
  activities,
  budgetsIn,
  budgetWithOpenChangeRequests,
  cancelledBudget,
  clients,
  collaborators,
  communityEvents,
  companyAccounts,
  draftBudgets,
  feature,
  extraCompanyApi,
  inboundConversations,
  Named,
  noteBudgets,
  noteBudgetStates,
  noteEvents,
  noteOwnCompany,
  otherCompanyWithData,
  RECORDS_PER_FLOW,
  SeededAccount,
  SeededBudget,
  sentBudgets,
  superAdminLogin,
  whatsappChannel,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, frontLink } from '../lib/lot';
import {
  noteActivities,
  noteClients,
  noteCollaborators,
  noteLeads,
  noteNamed,
  notePackages,
  noteRoleUsers,
  noteAccounts,
  noteOtherCompany,
} from '../lib/notes';
import { ACTIVITY_NAMES, brDate, dayPlus, PACKAGE_NAMES, randomPeople, VENUES, randomCpf, randomMobile } from '../lib/random';
import { createClientRequest } from './06-events';

/** Etapa 377 (fluxo 5.21) — sede no Centro de Curitiba e festa em Colombo, os dois no mapa. */
const HEADQUARTERS = { ...addressAt({ lat: -25.4284, lng: -49.2733 }, 'Centro'), street: 'Rua XV de Novembro' };
export const VENUE_ON_MAP = { ...addressAt({ lat: -25.2917, lng: -49.2242 }, 'Centro'), street: 'Rua da Festa', city: 'Colombo' };

/** Grava a sede da empresa do lote. */
export async function setHeadquarters(lot: Lot): Promise<void> {
  await apiSetCompanyAddress(lot.api, HEADQUARTERS);
}

/** Etapa 381 (fluxos 5.22 e 7.9) — festa com o preço combinado, fechada pela empresa; devolve o evento. */
export async function closedParty(lot: Lot, input: CreateBudgetInput, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await lot.api.post('/api/budgets', { data: { ...budgetRequestBody(input), ...extra } });
  await assertOk(created, 'criar o orçamento da festa anterior');
  const { id } = await readJson<{ id: string }>(created);
  const accepted = await lot.api.post(`/api/budgets/${id}/accept`);
  await assertOk(accepted, 'fechar o orçamento da festa anterior');
  return (await readJson<AcceptBudgetResult>(accepted)).anchorEventId;
}

/** Etapa 384 (fluxos 5.18 e 5.19) — os 5 orçamentos das alavancas de margem. */
async function marginLeverBudgets(lot: Lot): Promise<void> {
  const cs = await clients(lot);
  await noteClients(lot);
  await noteRoleUsers(lot);
  const { costRuleId, dance, clay } = await lot.once('marginLeversSetup', async () => {
    await setHeadquarters(lot);
    await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
    await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
    const createRule = async (name: string, amount: number, purpose: 'Charge' | 'Cost'): Promise<string> => {
      const rule = await lot.api.post('/api/displacement-rules', {
        data: {
          name,
          roundTrip: false,
          perCollaborator: false,
          minimumCharge: 0,
          bands: [{ fromKm: 0, toKm: null, mode: 'FixedAmount', amount }],
          purpose,
        },
      });
      await assertOk(rule, `criar a regra ${name}`);
      return (await readJson<{ id: string }>(rule)).id;
    };
    await createRule('Deslocamento da cidade', 100, 'Charge');
    const material = await apiCreateProduct(lot.api, { name: `Argila ${lot.id}`, unitCost: 15 });
    return {
      costRuleId: await createRule('Combustível', 80, 'Cost'),
      dance: await apiCreateActivity(lot.api, { name: `Oficina de dança ${lot.id}`, price: 50 }),
      clay: await apiCreateActivity(lot.api, {
        name: `Oficina de argila ${lot.id}`,
        price: 10,
        activityProducts: [{ productId: material.id, qtyPerChild: 1, isChecklistOnly: false }],
      }),
    };
  });
  lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');
  lot.note('Regra de deslocamento: Deslocamento da cidade', 'ativa · o cliente paga R$ 100,00 em qualquer distância');
  lot.note('Regra de deslocamento: Combustível', 'ativa · custo da empresa de R$ 80,00 em qualquer distância');
  noteNamed(lot, 'Atividade', [dance, clay], (_, i) => ['R$ 50,00 por criança, sem material', 'R$ 10,00 por criança, gasta R$ 15,00 de argila por criança'][i]!);

  const discount = { discountPercentage: 10, discountReason: 'Negociação' };
  const eventDateOf = (i: number): string => dayPlus(30 + i * 7);
  const weekday = new Date(`${eventDateOf(4)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  const drafts: Array<{ activities?: Named[]; label: string; input?: Partial<CreateBudgetInput>; extra?: Record<string, unknown> }> = [
    {
      label: '10% de desconto, 3 pessoas na festa e 1 cobrada',
      input: { address: VENUE_ON_MAP, teamSize: 3, teamPricePerCollaborator: 80, displacementFee: 40 },
      extra: { billedTeamSize: 1, ...discount },
    },
    { activities: [dance, clay], label: 'R$ 1.200,00' },
    {
      label: 'transporte por distância, sem endereço no mapa',
      extra: { additionalCostLines: [{ name: 'Transporte da equipe', kind: 'ByDistance', amount: 0, displacementRuleId: costRuleId }] },
    },
    { label: 'R$ 1.000,00, nada a melhorar' },
    { label: '4 datas de R$ 1.000,00, 10% de desconto', input: { recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 } }, extra: discount },
  ];
  const budgets: SeededBudget[] = [];
  for (const [i, draft] of drafts.entries()) {
    const client = cs[i % cs.length]!;
    const eventDate = eventDateOf(i);
    const venue = draft.input?.address ? 'Rua da Festa, 100, Colombo' : 'Salão do bairro, sem endereço no mapa';
    const chosen = draft.activities ?? [dance];
    const body = budgetRequestBody({
      clientId: client.id,
      activityIds: chosen.map((a) => a.id),
      eventDate,
      childrenCount: 20,
      teamSize: 1,
      teamPricePerCollaborator: 0,
      eventLocation: venue,
      ...draft.input,
    });
    const res = await lot.api.post('/api/budgets', { data: { ...body, ...draft.extra } });
    await assertOk(res, `criar o orçamento ${i + 1}`);
    const { id } = await readJson<{ id: string }>(res);
    budgets.push({ id, clientName: client.name, eventDate, venue, activityName: `${chosen.map((a) => a.name).join(' + ')} · ${draft.label}` });
  }
  noteBudgets(lot, 'rascunho', budgets);
}

/** Etapa 386 (fluxo 5.20) — recusa o orçamento enviado e grava a análise do Raio-X já concluída. */
async function refuseWithAnalysis(
  lot: Lot,
  budgetId: string,
  refusal: { reason: string } & Parameters<typeof seedCompletedRefusalAnalysisDirect>[1],
): Promise<void> {
  await assertOk(await lot.api.post(`/api/budgets/${budgetId}/refuse`, { data: { reason: refusal.reason } }), 'recusar o orçamento');
  seedCompletedRefusalAnalysisDirect(budgetId, refusal);
}

interface RequestType {
  id: string;
  name: string;
  options: string[];
  multipleOptions: boolean;
  defaultStrength: string;
  defaultVisibleToTeam: boolean;
}

/** Liga um tipo de pedido a uma atividade ou a categorias; o resto do tipo segue como está. */
async function linkRequestType(
  lot: Lot,
  type: RequestType,
  links: { relatedActivityId?: string; suggestedEventCategoryIds?: string[] },
): Promise<void> {
  const { name, options, multipleOptions, defaultStrength, defaultVisibleToTeam } = type;
  await assertOk(
    await lot.api.put(`/api/client-request-types/${type.id}`, {
      data: {
        name,
        options,
        multipleOptions,
        defaultStrength,
        defaultVisibleToTeam,
        relatedActivityId: null,
        suggestedEventCategoryIds: [],
        ...links,
      },
    }),
    `ligar o tipo "${name}"`,
  );
}

/**
 * Etapa 540 (fluxo 5.13): seis orçamentos, nenhum com a "Pintura facial", que
 * fica ligada ao tipo de pedido de mesmo nome. Os pedidos entram antes do envio:
 * depois dele o orçamento não os aceita. Cada cenário usa o seu orçamento.
 */
async function clientRequestBudgets(lot: Lot): Promise<void> {
  const [cs, acts, team] = [await clients(lot), await activities(lot), await collaborators(lot)];
  // A "Pintura facial" pode ter saído no sorteio das atividades do lote.
  const painting = acts.find((a) => a.name === 'Pintura facial')
    ?? await apiCreateActivity(lot.api, { name: 'Pintura facial', price: 40, description: 'Pintura facial para festas infantis' });
  const contracted = acts.find((a) => a.name !== 'Pintura facial')!;

  const typesRes = await lot.api.get('/api/client-request-types');
  await assertOk(typesRes, 'GET tipos de pedido (massa 5.13)');
  const types = await readJson<RequestType[]>(typesRes);
  await linkRequestType(lot, types.find((t) => t.name === 'Pintura facial')!, { relatedActivityId: painting.id });
  const otherRes = await lot.api.post('/api/client-request-types', {
    data: { category: 'Other', name: 'Anotação do gestor', options: [], multipleOptions: false, defaultStrength: 'Mandatory', defaultVisibleToTeam: false },
  });
  await assertOk(otherRes, 'criar o tipo "Anotação do gestor"');
  const typeId = new Map([...types.map((t) => [t.name, t.id] as const), ['Anotação do gestor', (await readJson<{ id: string }>(otherRes)).id] as const]);

  const request = (typeName: string, content: { selectedOptions?: string[]; description?: string; targetCollaboratorId?: string; strength?: string; visibleToTeam?: boolean }) => ({
    id: null,
    typeId: typeId.get(typeName)!,
    selectedOptions: [],
    description: null,
    targetCollaboratorId: null,
    targetSkillId: null,
    targetGameId: null,
    strength: 'Mandatory',
    visibleToTeam: false,
    ...content,
  });
  const color = request('Cor da roupa da equipe', { selectedOptions: ['Azul'], strength: 'Preference', visibleToTeam: true });
  const slots: Array<{ state: string; requests: ReturnType<typeof request>[]; send?: boolean; hold?: boolean; community?: boolean }> = [
    { state: 'rascunho, sem pedido', requests: [] },
    {
      state: 'enviado, com cinco pedidos: "Idioma da festa" (Inglês) e "Pintura facial" (Sem glitter), obrigatórios e com "A equipe vê"; "Gênero da equipe" (Só mulheres); "Cor da roupa da equipe" (Azul), só preferência; e "Anotação do gestor", sem "A equipe vê"',
      send: true,
      requests: [
        request('Idioma da festa', { selectedOptions: ['Inglês'], visibleToTeam: true }),
        request('Pintura facial', { selectedOptions: ['Sem glitter'], visibleToTeam: true }),
        request('Gênero da equipe', { selectedOptions: ['Só mulheres'] }),
        color,
        request('Anotação do gestor', { description: 'Cliente antigo, confirmar o som com antecedência' }),
      ],
    },
    {
      state: `enviado, com o pedido "Recreador que o cliente não quer" (${team[0]!.name}) e a agenda de ${team[0]!.name} reservada por 72 horas`,
      send: true,
      hold: true,
      requests: [request('Recreador que o cliente não quer', { targetCollaboratorId: team[0]!.id })],
    },
    { state: 'enviado, com o pedido "Cor da roupa da equipe" (Azul)', send: true, requests: [color] },
    { state: `rascunho, com o pedido "Recreador pedido" (${team[1]!.name})`, requests: [request('Recreador pedido', { targetCollaboratorId: team[1]!.id })] },
    { state: 'rascunho de ação comunitária, com o pedido "Cor da roupa da equipe" (Azul)', community: true, requests: [color] },
  ];
  const venues = lot.rng.take(VENUES, slots.length);
  for (const [i, slot] of slots.entries()) {
    const client = cs[i % cs.length]!;
    const eventDate = dayPlus(30 + i * 7);
    const budget = await apiCreateBudget(lot.api, {
      clientId: client.id,
      activityIds: [contracted.id],
      eventDate,
      childrenCount: 20,
      eventLocation: venues[i]!,
      ...(slot.community ? { chargeMode: 'Community' as const } : {}),
    });
    if (slot.requests.length > 0) {
      await assertOk(
        await lot.api.put(`/api/budgets/${budget.id}/client-requests`, { data: { items: slot.requests } }),
        `pedidos do orçamento ${i + 1}`,
      );
    }
    if (slot.hold) {
      await assertOk(
        await lot.api.post(`/api/budgets/${budget.id}/holds`, { data: { collaboratorIds: [team[0]!.id] } }),
        'reservar a agenda do recreador vetado',
      );
    }
    const link = slot.send ? ` · link do cliente: ${(await apiSendBudget(lot.api, budget.id)).publicUrl}` : '';
    lot.note(
      `Orçamento ${i + 1} (${slot.state})`,
      `Cliente ${client.name} · festa em ${brDate(eventDate)} · ${venues[i]!} · atividade ${contracted.name}, sem Pintura facial${link}`,
    );
  }
}

/**
 * Etapa 541 (fluxo 5.13): o que o orçamento novo sugere. Os dois clientes são só
 * daqui, porque os do lote ganham festa quando os orçamentos são fechados; e a
 * categoria que o CE-10 tenta excluir não é a que o CF-07 usa.
 */
async function clientRequestSuggestions(lot: Lot): Promise<void> {
  const [returning, newcomer] = randomPeople(lot.rng, lot.id, 2, 'pedidos');
  const create = (p: { name: string; email: string; phone: string; cpf: string }) =>
    apiCreateClient(lot.api, { name: p.name, email: p.email, phone: p.phone, document: p.cpf });
  const returningId = (await create(returning!)).id;
  await create(newcomer!);

  const typesRes = await lot.api.get('/api/client-request-types');
  await assertOk(typesRes, 'GET tipos de pedido (sugestões da massa 5.13)');
  const types = await readJson<RequestType[]>(typesRes);
  const colorType = types.find((t) => t.name === 'Cor da roupa da equipe')!;
  const [activity] = await activities(lot);
  const parties: string[] = [];
  for (const [days, color] of [[20, 'Branca'], [40, 'Azul']] as const) {
    const eventDate = lot.freeDay(dayPlus(days));
    const { eventId } = await setupAcceptedEvent(lot.api, {
      clientId: returningId,
      activityIds: [activity!.id],
      budget: { eventDate, childrenCount: 20, eventLocation: lot.rng.pick(VENUES) },
    });
    await createClientRequest(lot, eventId, colorType.id, { selectedOptions: [color], visibleToTeam: true });
    parties.push(`${brDate(eventDate)}, com o pedido "Cor da roupa da equipe" (${color})`);
  }
  lot.note(`Cliente que volta: ${returning!.name}`, `2 festas marcadas: ${parties.join('; ')}`);
  lot.note(`Cliente sem festa: ${newcomer!.name}`, 'já cadastrado, sem orçamento nem festa');

  const names = [`Aniversário ${lot.id}`, `Formatura ${lot.id}`];
  const ids: string[] = [];
  for (const name of names) ids.push((await apiCreateEventCategory(lot.api, { group: 'Festa', name })).id);
  await linkRequestType(lot, types.find((t) => t.name === 'Personagem')!, { suggestedEventCategoryIds: ids });
  names.forEach((name, i) => lot.note(`Categoria ${i + 1}: ${name}`, 'sem orçamento nem festa; o tipo de pedido "Personagem" é sugerido nela'));
}

/** Uma festa aceita num dia livre do lote, para o cenário que pede um orçamento "Aceito". */
async function acceptedBudget(lot: Lot, day: number): Promise<{ budgetUrl: string; detail: string }> {
  const [e] = await acceptedEventsAt(lot, [{ date: dayPlus(day + lot.rng.int(0, 3)) }]);
  return { budgetUrl: `${lot.frontUrl}/app/budgets/${e!.budgetId}`, detail: `Cliente ${e!.clientName} · festa em ${brDate(e!.eventDate)} · ${e!.venue}` };
}

/**
 * Outra empresa com a configuração inicial concluída e um orçamento em
 * rascunho dela (cliente e atividade próprios). `feature`: liga esse add-on
 * nela, como o `feature` do lote (o SQL e o plano reaplicado pelo painel).
 */
async function companyWithDraft(lot: Lot, tag: string, feature?: string): Promise<SeededAccount & { budgetUrl: string }> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  if (feature) {
    enableFeatureFlagDirect(account!.tenantId, feature);
    await apiChangeTenantPlanBySuperAdmin(account!.tenantId, 'plan_professional');
  }
  const api = await extraCompanyApi(account!);
  try {
    const [p] = randomPeople(lot.rng, lot.id, 1, `${tag}.cliente`);
    const client = await apiCreateClient(api, { name: p!.name, email: p!.email, phone: p!.phone, document: p!.cpf });
    const activity = await apiCreateActivity(api, { name: `${lot.rng.pick(ACTIVITY_NAMES)} ${lot.id}`, price: 40 });
    const budget = await apiCreateBudget(api, { clientId: client.id, activityIds: [activity.id], eventDate: dayPlus(45), eventLocation: lot.rng.pick(VENUES) });
    return { ...account!, budgetUrl: `${lot.frontUrl}/app/budgets/${budget.id}` };
  } finally {
    await api.dispose();
  }
}

/** Um orçamento comunitário em rascunho (ou enviado), de uma instituição do lote; `loss`: equipe de 6 a R$ 0,00 e 5 crianças. */
async function communityBudget(lot: Lot, institutionId: string, opts: { send?: boolean; loss?: boolean; displacement?: boolean; day: number }): Promise<{ id: string; publicUrl: string }> {
  const created = await apiCreateBudget(lot.api, {
    clientId: institutionId,
    activityIds: [(await activities(lot))[0]!.id],
    eventDate: lot.freeDay(dayPlus(opts.day + lot.rng.int(0, 2))),
    childrenCount: opts.loss ? 5 : 20,
    eventLocation: lot.rng.pick(VENUES),
    chargeMode: 'Community',
    ...(opts.loss ? { teamSize: 6, teamPricePerCollaborator: 0 } : { teamSize: 2 }),
    ...(opts.displacement ? { displacementFee: 60 } : {}),
  });
  const publicUrl = opts.send ? (await apiSendBudget(lot.api, created.id)).publicUrl : '';
  return { id: created.id, publicUrl };
}

export const budgetSeeds: FlowSeed[] = [
  {
    flow: '5.1',
    summary: '3 clientes, 3 atividades e 3 pacotes para montar orçamento novo, 3 orçamentos em rascunho para continuar editando, um rascunho que não cobre o custo da equipe (5 crianças, 6 pessoas a R$ 0,00), o usuário Financeiro do lote e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      await noteClients(lot, { for: [['CF-01'], ['CF-02'], []] });
      await noteActivities(lot, { for: [['CF-01', 'CF-02'], [], []] });
      await notePackages(lot, { for: [['CF-02'], [], []] });
      noteBudgets(lot, 'rascunho', await draftBudgets(lot), { for: [['CF-03'], ['CE-03'], []] });
      noteBudgetStates(lot, ['Loss'], await budgetsIn(lot, ['Loss'], 95), { for: [['CE-04']] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      await noteOtherCompany(lot, 'budget', { for: ['CE-06'] });
    },
  },
  {
    flow: '5.2',
    summary: '3 orçamentos em rascunho, completos e prontos para enviar ao cliente, um rascunho de um cliente sem e-mail, 2 enviados com o link do cliente, um rascunho que não cobre o custo da equipe, uma festa aceita, um usuário de cada perfil e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      noteBudgets(lot, 'rascunho', await draftBudgets(lot), { for: [['CF-01'], ['CE-07'], ['CE-04', 'CE-08', 'CE-09']] });
      const [p] = randomPeople(lot.rng, lot.id, 1, 'semmail52');
      const res = await lot.api.post('/api/clients', { data: { type: 'PF', name: p!.name, phone: p!.phone, document: p!.cpf } });
      await assertOk(res, 'criar cliente sem e-mail (massa)');
      const noEmail = await readJson<{ id: string }>(res);
      const eventDate = lot.freeDay(dayPlus(97 + lot.rng.int(0, 2)));
      const draft = await apiCreateBudget(lot.api, { clientId: noEmail.id, activityIds: [(await activities(lot))[0]!.id], eventDate, eventLocation: lot.rng.pick(VENUES) });
      lot.note('Rascunho de cliente sem e-mail', `Cliente ${p!.name} (sem e-mail) · festa em ${brDate(eventDate)} · ${lot.frontUrl}/app/budgets/${draft.id}`, { for: ['CF-02'] });
      const states = ['Sent', 'Sent', 'Loss'] as const;
      noteBudgetStates(lot, [...states], await budgetsIn(lot, [...states], 100), { for: [['CF-03'], ['CE-02'], ['CE-01']] });
      const accepted = await acceptedBudget(lot, 112);
      lot.note('Orçamento aceito', `${accepted.detail} · ${accepted.budgetUrl}`, { for: ['CE-03'] });
      // Etapa 378 — o CE-08 entra como Gestor, que não libera desconto acima do limite.
      await noteRoleUsers(lot, { for: [[], ['CE-08'], ['CE-04']] });
      await noteOtherCompany(lot, 'budget', { for: ['CE-05'] });
    },
  },
  {
    flow: '5.3',
    summary: '3 orçamentos enviados, cada um com o link público do cliente (um para aceitar, um para pedir alteração e um para o endereço incompleto), um enviado com 3 pedidos de ajuste sem resposta, um enviado e depois cancelado, um enviado com a validade vencida (expirado), 2 enviados de outra empresa que usa contrato no aceite (com modelo padrão da categoria), e 4 orçamentos já aceitos pelo link, com a festa e novidades para o bloco "Acompanhe seu evento": só o aceite; o aceite e o pagamento; o aceite, o pagamento e uma pessoa da equipe confirmada; e uma venda via parceiro paga.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot), { for: [['CF-01'], ['CF-03'], ['CE-01', 'CE-08']] });
      const asked = await budgetWithOpenChangeRequests(lot);
      lot.note(
        'Orçamento com 3 pedidos de ajuste sem resposta',
        `Cliente ${asked.clientName} · festa em ${brDate(asked.eventDate)} · link do cliente: ${frontLink(lot, asked.publicUrl)}`,
        { for: ['CE-03'] },
      );
      const cancelled = await cancelledBudget(lot);
      lot.note('Orçamento cancelado depois do envio', `Cliente ${cancelled.clientName} · link do cliente: ${frontLink(lot, cancelled.publicUrl)}`, { for: ['CE-05'] });
      noteBudgetStates(lot, ['Expired'], await budgetsIn(lot, ['Expired'], 103), { for: [['CE-04', 'CE-09']] });
      const other = await otherCompanyWithData(lot);
      other.contractBudgetUrls.forEach((url, i) =>
        lot.note(`Orçamento com contrato no aceite ${i + 1}`, `da outra empresa ${other.name} · link do cliente: ${frontLink(lot, url)}`, { for: [['CF-02'], ['CE-02']][i] }),
      );
      // Etapa 319 — o resumo do evento ao cliente (CF-04, CE-10); o CE-06 reabre o link do aceite do CF-01.
      (await acceptedBudgetsWithNews(lot)).forEach((b, i) =>
        lot.note(
          `Orçamento aceito ${i + 1}${b.partnerSale ? ' (venda via parceiro)' : ''}`,
          `Cliente ${b.clientName} · festa em ${brDate(b.eventDate)} · ${b.venue} · ${b.news} · link do cliente: ${frontLink(lot, b.publicUrl)}`,
          { for: [['CF-04', 'CE-06'], ['CF-04'], ['CF-04'], ['CE-10']][i] },
        ),
      );
      await noteOtherCompany(lot, undefined, { for: ['CE-11'] });
    },
  },
  {
    flow: '5.4',
    summary: '2 orçamentos enviados uma vez, com o link do cliente, um recusado depois do envio, um rascunho nunca enviado, um expirado, uma festa aceita, o usuário Financeiro do lote e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      // Etapa 566 — o CF-03 e o CE-03 seguem o orçamento que o CF-01 editou e reenviou (encadeados).
      const states = ['Sent', 'Sent', 'Refused', 'Draft', 'Expired'] as const;
      noteBudgetStates(lot, [...states], await budgetsIn(lot, [...states], 30), { for: [['CF-01', 'CF-03', 'CE-03'], ['CE-06'], ['CF-02'], ['CE-01'], ['CE-04']] });
      const accepted = await acceptedBudget(lot, 105);
      lot.note('Orçamento aceito', `${accepted.detail} · ${accepted.budgetUrl}`, { for: ['CE-02'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      await noteOtherCompany(lot, 'budget', { for: ['CE-05'] });
    },
  },
  {
    flow: '5.5',
    summary: '10 orçamentos em todos os estados (1 rascunho, 5 enviados, 1 cancelado, 1 recusado, 1 expirado e 1 enviado com a validade do link vencida), uma festa aceita, um usuário de cada perfil e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      const states = ['Draft', 'Sent', 'Sent', 'Sent', 'Sent', 'Cancelled', 'Refused', 'Expired', 'LinkExpired', 'Sent'] as const;
      noteBudgetStates(lot, [...states], await budgetsIn(lot, [...states], 30), {
        for: [['CF-02', 'CE-08', 'CE-09'], ['CF-01', 'CF-02'], ['CF-04'], ['CE-07'], ['CE-04'], ['CF-03', 'CF-02'], ['CE-03', 'CF-02'], ['CF-02'], ['CE-01'], ['CF-05']],
      });
      const accepted = await acceptedBudget(lot, 107);
      lot.note('Orçamento aceito', `${accepted.detail} · ${accepted.budgetUrl}`, { for: ['CE-02', 'CE-06', 'CF-02'] });
      await noteRoleUsers(lot, { for: [[], ['CE-08'], ['CE-04']] });
      await noteOtherCompany(lot, 'budget', { for: ['CE-05'] });
    },
  },
  {
    flow: '5.6',
    summary: '3 orçamentos enviados e sem resposta, para o gestor marcar como recusado com motivo, um recusado com motivo, um rascunho, o usuário Financeiro do lote e uma outra empresa com dados.',
    run: async (lot) => {
      // Etapa 566 — o CE-06 tenta aceitar o orçamento que o CF-01 recusou (encadeados).
      const states = ['Sent', 'Refused', 'Sent', 'Sent', 'Draft'] as const;
      noteBudgetStates(lot, [...states], await budgetsIn(lot, [...states], 30), { for: [['CF-01', 'CE-06'], ['CF-03'], ['CE-01', 'CE-05', 'CE-02'], ['CE-04'], []] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-02']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-03'] });
    },
  },
  {
    flow: '5.7',
    summary: '3 orçamentos em rascunho de clientes com celular e o canal de WhatsApp da empresa conectado, com o modelo de mensagem do orçamento aprovado (número de teste; o envio sai pelo simulador de WhatsApp da stack de e2e), um rascunho de um cliente que escreveu para a empresa agora há pouco, um enviado, um rascunho que não cobre o custo da equipe, uma outra empresa com o add-on de WhatsApp e sem número conectado e outra sem o add-on, cada uma com um rascunho, um usuário de cada perfil e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      const phoneNumberId = await whatsappChannel(lot);
      lot.note('Canal de WhatsApp da empresa', `conectado · identificador do número: ${phoneNumberId}`);
      noteBudgets(lot, 'rascunho', await draftBudgets(lot), { for: [['CF-01', 'CF-04'], ['CE-08', 'CE-09'], ['CE-05']] });
      const [chat] = await inboundConversations(lot, [{ text: 'Oi! Vocês me mandam o orçamento da festa por aqui?' }]);
      const [p] = randomPeople(lot.rng, lot.id, 1, 'escreveu57');
      const writer = await apiCreateClient(lot.api, { name: p!.name, email: p!.email, phone: chat!.phone.replace(/^\+55/, ''), document: p!.cpf });
      const eventDate = lot.freeDay(dayPlus(99 + lot.rng.int(0, 2)));
      const draft = await apiCreateBudget(lot.api, { clientId: writer.id, activityIds: [(await activities(lot))[0]!.id], eventDate, eventLocation: lot.rng.pick(VENUES) });
      lot.note('Rascunho de cliente que acabou de escrever', `Cliente ${p!.name} · WhatsApp ${chat!.phone} · festa em ${brDate(eventDate)} · ${lot.frontUrl}/app/budgets/${draft.id}`, { for: ['CF-02'] });
      const states = ['Sent', 'Loss'] as const;
      noteBudgetStates(lot, [...states], await budgetsIn(lot, [...states], 101), { for: [['CF-03'], ['CE-06']] });
      const disconnected = await companyWithDraft(lot, 'semnumero57', 'feature_whatsapp');
      lot.note(`Empresa com WhatsApp sem número conectado: ${disconnected.name}`, `Login: ${disconnected.email} · Senha: ${disconnected.password} · rascunho: ${disconnected.budgetUrl}`, { for: ['CE-01'] });
      const plain = await companyWithDraft(lot, 'semwhats57');
      lot.note(`Empresa sem o add-on de WhatsApp: ${plain.name}`, `Login: ${plain.email} · Senha: ${plain.password} · rascunho: ${plain.budgetUrl}`, { for: ['CE-04'] });
      await noteRoleUsers(lot, { for: [[], ['CE-08'], ['CE-05']] });
      await noteOtherCompany(lot, 'budget', { for: ['CE-07'] });
    },
  },
  {
    flow: '5.8',
    summary: '3 ações comunitárias (orçamento sem cobrança) já confirmadas, cada uma com o evento criado, 3 atividades para montar outra, uma instituição cliente e, dela, 4 orçamentos comunitários em rascunho (um com equipe de 6 a R$ 0,00 e 5 crianças), um comunitário enviado com deslocamento e equipe, com o link, e um rascunho pago; o usuário Financeiro do lote e um orçamento comunitário em rascunho de uma outra empresa, com o endereço da tela.',
    run: async (lot) => {
      (await communityEvents(lot)).forEach((e, i) => lot.note(`Ação comunitária ${i + 1} (confirmada)`, `evento em ${brDate(e.eventDate)}, sem cobrança`));
      await noteActivities(lot, { for: [['CF-01'], [], []] });
      const name = `Escola Estadual Teste ${lot.id}`;
      const school = await apiCreateClient(lot.api, { name, email: `escola.${lot.id}@massa.test`, phone: randomMobile(lot.rng), document: randomCpf(lot.rng) });
      lot.note(`Instituição: ${name}`, 'cliente ativo, sem orçamento', { for: ['CF-01'] });
      const app = `${lot.frontUrl}/app/budgets`;
      const send = await communityBudget(lot, school.id, { day: 115 });
      lot.note('Comunitário em rascunho (equipe de 2)', `${app}/${send.id}`, { for: ['CF-02'] });
      const back = await communityBudget(lot, school.id, { day: 118, loss: true });
      lot.note('Comunitário em rascunho (equipe de 6 a R$ 0,00, 5 crianças)', `${app}/${back.id}`, { for: ['CE-01'] });
      const read = await communityBudget(lot, school.id, { day: 121 });
      lot.note('Comunitário em rascunho (para quem não confirma ação)', `${app}/${read.id}`, { for: ['CE-02'] });
      const tabs = await communityBudget(lot, school.id, { day: 124 });
      lot.note('Comunitário em rascunho (duas abas)', `${app}/${tabs.id}`, { for: ['CE-06'] });
      const sent = await communityBudget(lot, school.id, { day: 127, send: true, displacement: true });
      lot.note('Comunitário enviado (deslocamento de R$ 60,00 e equipe de 2)', `${app}/${sent.id} · link da instituição: ${frontLink(lot, sent.publicUrl)}`, { for: ['CF-03'] });
      noteBudgetStates(lot, ['Draft'], await budgetsIn(lot, ['Draft'], 130), { for: [['CE-02', 'CE-05']] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-02']] });
      const other = await otherCompanyWithData(lot);
      const otherApi = await extraCompanyApi(other);
      try {
        const foreign = await apiCreateBudget(otherApi, {
          clientId: other.clientId, activityIds: [other.activityId], eventDate: dayPlus(133 + lot.rng.int(0, 2)), childrenCount: 20, eventLocation: lot.rng.pick(VENUES), chargeMode: 'Community', teamSize: 2,
        });
        lot.note(`Comunitário de outra empresa: ${other.name}`, `${app}/${foreign.id} · abra logado na empresa do lote · Login do dono: ${other.email} · Senha: ${other.password}`, { for: ['CE-03'] });
      } finally {
        await otherApi.dispose();
      }
    },
  },
  {
    flow: '5.9',
    summary: '3 clientes e 3 atividades para montar orçamento novo, 3 orçamentos em rascunho com a festa daqui a cerca de 11 meses, com a data já confirmada, 3 leads novos com a data desejada daqui a cerca de 6 semanas, o usuário Financeiro do lote, uma outra empresa com lead próprio e uma empresa nova, sem cadastros, para trocar o parâmetro de antecedência; a empresa do lote não tem festas fechadas, então a régua é o parâmetro de 300 dias.',
    run: async (lot) => {
      await noteClients(lot, { for: [['CF-01', 'CF-02', 'CE-01', 'CE-03'], [], []] });
      await noteActivities(lot);
      // Etapa 307 — de 330 a ~350 dias: acima dos 300 do parâmetro e abaixo do
      // limite da validade automática (um ano antes da festa). O helper manda a
      // ciência da data, então o rascunho nasce confirmado (CF-03, CE-02, CE-04).
      noteBudgets(lot, 'rascunho com a data longe, já confirmada', await draftBudgets(lot, 330), { for: [['CF-03'], ['CE-02'], ['CE-04']] });
      // Etapa 310 — leads com a data desejada: convertidos em orçamento, trazem
      // a data pedida pelo cliente (CF-05, CE-08, CE-09, CE-10).
      await noteLeads(lot, 40, { for: [['CF-05'], ['CE-08'], ['CE-09']] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      await noteOtherCompany(lot, 'lead', { for: ['CE-10'] });
      // Etapa 566 — o CE-06 troca o parâmetro de antecedência: empresa própria,
      // para a do lote seguir com os 300 dias de que os outros cenários dependem.
      noteAccounts(lot, 'Empresa para trocar a antecedência', await companyAccounts(lot, 'antecedencia59', 1, { confirmed: true, onboarded: true }), { for: [['CE-06']] });
    },
  },
  {
    flow: '5.10',
    summary: '3 orçamentos enviados, cada um com o link público do cliente: um para aceitar confirmando a data, um para dizer que a data está errada e um para as recusas do passo da data; um enviado com 3 pedidos de ajuste sem resposta, um enviado com o link para aceitar com o login da outra empresa aberto no navegador e uma outra empresa com dados.',
    // Etapa 308 — o passo "Data do evento" começa num orçamento enviado (CF-01,
    // CF-02, CE-01, CE-04, CE-05); a data de cada um está no arquivo do lote.
    // Etapa 566 — o CF-03 e o CE-07 seguem o orçamento que o CF-01 aceitou (encadeados).
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot), { for: [['CF-01', 'CF-03', 'CE-07'], ['CF-02', 'CE-04'], ['CE-01']] });
      const asked = await budgetWithOpenChangeRequests(lot);
      lot.note('Orçamento com 3 pedidos de ajuste sem resposta', `Cliente ${asked.clientName} · festa em ${brDate(asked.eventDate)} · link do cliente: ${frontLink(lot, asked.publicUrl)}`, { for: ['CE-05'] });
      // Etapa 566 — o CE-06 aceita um orçamento da empresa do lote: registro próprio, além do login da outra empresa.
      noteBudgetStates(lot, ['Sent'], await budgetsIn(lot, ['Sent'], 136), { for: [['CE-06']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-06'] });
    },
  },
  {
    flow: '5.11',
    summary: '3 clientes e 3 atividades para montar orçamento novo, 34 festas já aceitas: 33 de sexta a domingo, em 11 fins de semana seguidos, e 1 numa quarta-feira; a quarta-feira fica com 2% das festas da empresa, abaixo dos 5% que pedem a confirmação do dia. Mais uma outra empresa, com uma festa só.',
    run: async (lot) => {
      await noteClients(lot, { for: [['CF-01', 'CF-03', 'CE-01'], [], []] });
      await noteActivities(lot);
      // Etapa 311 (CD-F) — 34 festas (amostra de 30 ou mais) concentradas de
      // sexta a domingo: a quarta fica com 1/34 (2%) e avisa; o sábado não
      // (CF-01, CE-01). A da quarta nasce primeiro, com a amostra ainda abaixo
      // de 30 (sem o aviso do dia); os orçamentos seguintes, deste fluxo e dos
      // que rodam depois no mesmo lote, passam porque o helper manda por padrão
      // a ciência de `UnusualWeekday` junto com a de `FarFromUsual`.
      let toFriday = (5 - new Date().getUTCDay() + 7) % 7;
      if (toFriday < 3) toFriday += 7;
      noteEvents(lot, 'aceita, numa quarta-feira', await acceptedEventsAt(lot, [{ date: dayPlus(toFriday + 12), fixedDate: true }]), undefined, { for: [['CE-01']] });
      const weekend = Array.from({ length: 33 }, (_, i) => ({
        date: dayPlus(toFriday + Math.floor(i / 3) * 7 + (i % 3)),
        fixedDate: true,
      }));
      noteEvents(lot, 'aceita, de sexta a domingo', await acceptedEventsAt(lot, weekend));
      await noteOtherCompany(lot, undefined, { for: ['CF-02', 'CE-02'] });
    },
  },
  {
    flow: '5.12',
    summary: '3 atividades (R$ 40, R$ 60 e R$ 80 por criança), 3 pacotes de uma atividade cada e 3 orçamentos em rascunho, cada um com um pacote e 10, 15 e 20 crianças (totais diferentes e crescentes), para ordenar a lista por "Total", filtrar por faixa de valor e ver a ordem mudar depois de subir o preço da atividade do pacote de um orçamento; um segundo trio igual (atividades, pacotes e rascunhos com "envio" no nome, em outras datas), para enviar um e ver que ele não muda de lugar; mais uma outra empresa com dados.',
    // Etapa 357 (PF-K) — a ordem por Total sai da coluna gravada; mudar o preço
    // da atividade do PACOTE reordena a lista (CF-01, CF-02, CF-03). Só pacote:
    // a linha avulsa congela o preço na gravação. Atividades e pacotes próprios
    // do fluxo, com preço fixo crescente: os totais nunca empatam.
    run: async (lot) => {
      const cs = await clients(lot);
      const names = lot.rng.take(ACTIVITY_NAMES, RECORDS_PER_FLOW);
      const packageNames = lot.rng.take(PACKAGE_NAMES, RECORDS_PER_FLOW);
      const venues = lot.rng.take(VENUES, RECORDS_PER_FLOW);
      const prices = [40, 60, 80];
      // Etapa 566 — o CF-03 e o CF-04 mudam a ordem: cada um tem o próprio trio (o do CF-04 com "envio" no nome e outras datas).
      const trio = async (label: string, firstDay: number) => {
      const pkgs: Named[] = [];
      const budgets: SeededBudget[] = [];
      const acts: string[] = [];
      for (let i = 0; i < RECORDS_PER_FLOW; i++) {
        const activityName = `${names[i]!} (${label}valor ${i + 1})`;
        const activity = await apiCreateActivity(lot.api, { name: activityName, price: prices[i]!, description: `${activityName} para festas infantis` });
        acts.push(activityName);
        const packageName = `${packageNames[i]!} (${label}valor ${i + 1})`;
        const pkg = await apiCreatePackage(lot.api, { name: packageName, activityIds: [activity.id] });
        pkgs.push({ id: pkg.id, name: packageName });
        const eventDate = lot.freeDay(dayPlus(firstDay + i * 7));
        const created = await apiCreateBudget(lot.api, {
          clientId: cs[i]!.id,
          activityIds: [],
          packageId: pkg.id,
          eventDate,
          childrenCount: 10 + i * 5,
          eventLocation: venues[i]!,
        });
        budgets.push({ id: created.id, clientName: cs[i]!.name, eventDate, venue: venues[i]!, activityName: `${activityName} (pacote ${packageName}, ${10 + i * 5} crianças)` });
      }
      return { pkgs, budgets, acts };
      };
      const order = await trio('', 30);
      // Etapa 566 — o CE-02 é o passo 1 e 2 do CF-03 (encadeados no preço da primeira atividade).
      order.acts.forEach((a, i) => lot.note(`Atividade ${i + 1}: ${a}`, `R$ ${prices[i]!},00 por criança`, { for: [['CF-03', 'CE-02'], [], []][i] }));
      noteNamed(lot, 'Pacote', order.pkgs, (_, i) => `ativo, só com a atividade ${i + 1}`);
      noteBudgets(lot, 'rascunho', order.budgets, { for: [['CF-01', 'CF-02', 'CF-03', 'CE-02'], ['CF-01', 'CF-02'], ['CF-01', 'CF-02']] });
      const sending = await trio('envio, ', 51);
      sending.acts.forEach((a, i) => lot.note(`Atividade ${i + 1} (envio): ${a}`, `R$ ${prices[i]!},00 por criança`, { for: [[], ['CF-04'], []][i] }));
      noteNamed(lot, 'Pacote (envio)', sending.pkgs, (_, i) => `ativo, só com a atividade ${i + 1} (envio)`);
      // O CF-04 envia o do meio do segundo trio e confere a ordem dos três.
      noteBudgets(lot, 'rascunho (envio)', sending.budgets, { for: [['CF-04'], ['CF-04'], ['CF-04']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-01'] });
    },
  },
  {
    flow: '5.17',
    summary: '4 empresas próprias: uma com 4 modelos de orçamento (um deles o padrão), uma com um modelo padrão e um orçamento em rascunho, uma com o modelo padrão citando uma variável que não existe e um orçamento em rascunho, e uma com um orçamento em rascunho e nenhum modelo; na empresa do lote, um modelo e um usuário de cada perfil.',
    run: async (lot) => {
      const list = `${lot.frontUrl}/app/budget-templates/list`;
      const templates = await companyAccounts(lot, 'modelos517', 1, { confirmed: true, onboarded: true });
      const templatesApi = await extraCompanyApi(templates[0]!);
      try {
        noteOwnCompany(lot, 'Empresa dos modelos', templates[0]!, [`lista: ${list}`], { for: ['CF-01', 'CF-02', 'CF-04', 'CE-01', 'CE-02', 'CE-04'] });
        const names = ['Resumo curto', 'Resumo completo', 'Resumo antigo', 'Resumo repetido'];
        for (const [i, name] of names.entries()) {
          await apiCreateBudgetTemplate(templatesApi, { name, body: `${name}: olá, {{cliente.nome}}! O total da sua festa é {{valor.total}}.`, isDefault: i === 0 });
          lot.note(`Modelo de orçamento: ${name}`, i === 0 ? 'é o padrão' : 'não é o padrão', { for: [['CF-02'], ['CF-02'], ['CF-04'], ['CE-01']][i] });
        }
      } finally {
        await templatesApi.dispose();
      }

      // O modelo padrão é um só por empresa: cada estado dele tem a própria.
      const ready = await companyWithDraft(lot, 'resumo517');
      const readyApi = await extraCompanyApi(ready);
      await apiCreateBudgetTemplate(readyApi, {
        name: 'Resumo da festa', body: 'Olá, {{cliente.nome}}! Sua festa em {{evento.data}} ficou em {{valor.total}}. Podemos confirmar?', isDefault: true,
      }).finally(() => readyApi.dispose());
      noteOwnCompany(lot, 'Empresa com o modelo padrão', ready, ['modelo padrão "Resumo da festa": "Olá, <cliente>! Sua festa em <data> ficou em <total>. Podemos confirmar?"', `orçamento em rascunho: ${ready.budgetUrl}`], { for: ['CF-03'] });

      const broken = await companyWithDraft(lot, 'variavel517');
      const brokenApi = await extraCompanyApi(broken);
      const template = await apiCreateBudgetTemplate(brokenApi, {
        name: 'Resumo com apelido', body: 'Oi, {{cliente.apelido}}! O total da festa é {{valor.total}}.', isDefault: true,
      }).finally(() => brokenApi.dispose());
      noteOwnCompany(lot, 'Empresa com a variável que não existe', broken, ['modelo padrão "Resumo com apelido", com {{cliente.apelido}}', `orçamento em rascunho: ${broken.budgetUrl}`], { for: ['CE-05'] });
      lot.note('Modelo de outra empresa', `"Resumo com apelido" · ${lot.frontUrl}/app/budget-templates/${template.id} · abra logado na Empresa dos modelos`, { for: ['CE-04'] });

      const none = await companyWithDraft(lot, 'semmodelo517');
      noteOwnCompany(lot, 'Empresa sem modelo', none, ['nenhum modelo de orçamento cadastrado', `orçamento em rascunho: ${none.budgetUrl}`], { for: ['CE-06'] });

      const lotTemplate = `Resumo da empresa ${lot.id}`;
      await apiCreateBudgetTemplate(lot.api, { name: lotTemplate, body: 'Olá, {{cliente.nome}}! O total é {{valor.total}}.' });
      lot.note(`Modelo da empresa do lote: ${lotTemplate}`, `não é o padrão · ${list}`, { for: ['CE-03', 'CE-07'] });
      await noteRoleUsers(lot, { for: [[], ['CE-03'], ['CE-07']] });
    },
  },
  {
    flow: '5.13',
    summary: '6 orçamentos sem a atividade "Pintura facial", que está ligada ao tipo de pedido de mesmo nome: 1 em rascunho sem pedido; 1 enviado com cinco pedidos, dos quais só dois vão ao cliente; 1 enviado com um recreador que o cliente não quer e a agenda dele reservada por 72 horas; 1 enviado e 1 em rascunho com um pedido cada; e 1 rascunho de ação comunitária com um pedido; mais o link do cliente de cada enviado, 3 colaboradores e um usuário de cada perfil. Para as sugestões do orçamento novo: um cliente que volta, com 2 festas marcadas e o pedido "Cor da roupa da equipe" nas duas (Branca na primeira, Azul na última); um cliente sem festa; e 2 categorias de evento ligadas ao tipo de pedido "Personagem".',
    run: async (lot) => {
      await clientRequestBudgets(lot);
      await clientRequestSuggestions(lot);
      await noteCollaborators(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '5.21',
    summary: 'valor padrão de R$ 150,00 por colaborador, a sede da empresa no mapa, os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), a regra "Deslocamento da cidade" (R$ 100,00 em qualquer distância), um pacote que inclui 2 pessoas, um usuário de cada perfil e 3 orçamentos em rascunho: o 1 com o pacote, 3 pessoas e endereço no mapa; o 2 sem pacote, com 2 pessoas e endereço fora do mapa; o 3 com o pacote e 2 pessoas.',
    // Etapa 377 (PO-A) — os três nascem sem o campo das cobradas: todas as
    // pessoas são cobradas, como nos orçamentos de antes (CF-05, CF-06).
    run: async (lot) => {
      const cs = await clients(lot);
      await noteClients(lot);
      await noteActivities(lot);
      await noteRoleUsers(lot);
      const acts = await activities(lot);
      const packageName = `Pacote com equipe ${lot.id}`;
      const pkg = await lot.once('billedTeamSetup', async () => {
        await setHeadquarters(lot);
        await apiSetSettingParameter(lot.api, 'FINANCIAL_TEAM_PRICE_PER_COLLABORATOR', 150);
        await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
        await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
        const rule = await lot.api.post('/api/displacement-rules', {
          data: {
            name: 'Deslocamento da cidade',
            roundTrip: false,
            perCollaborator: false,
            minimumCharge: 0,
            bands: [{ fromKm: 0, toKm: null, mode: 'FixedAmount', amount: 100 }],
          },
        });
        await assertOk(rule, 'criar a regra de deslocamento');
        return apiCreatePackage(lot.api, { name: packageName, activityIds: [acts[0]!.id], includedCollaborators: 2 });
      });
      lot.note('Valor padrão por colaborador', 'R$ 150,00 (Configurações → Parâmetros, aba Financeiro)');
      lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');
      lot.note('Regra de deslocamento: Deslocamento da cidade', 'ativa · o cliente paga R$ 100,00 em qualquer distância');
      noteNamed(lot, 'Pacote', [{ id: pkg.id, name: packageName }], () => `ativo · inclui 2 pessoas · atividade ${acts[0]!.name}`);

      const drafts = [
        { teamSize: 3, withPackage: true, address: VENUE_ON_MAP, venue: 'Rua da Festa, 100, Colombo' },
        { teamSize: 2, withPackage: false, address: undefined, venue: 'Salão do bairro, sem endereço no mapa' },
        { teamSize: 2, withPackage: true, address: VENUE_ON_MAP, venue: 'Rua da Festa, 100, Colombo' },
      ];
      const budgets: SeededBudget[] = [];
      for (const [i, draft] of drafts.entries()) {
        const eventDate = dayPlus(30 + i * 7);
        const created = await apiCreateBudget(lot.api, {
          clientId: cs[i]!.id,
          activityIds: draft.withPackage ? [] : [acts[i]!.id],
          packageId: draft.withPackage ? pkg.id : undefined,
          eventDate,
          childrenCount: 20,
          teamSize: draft.teamSize,
          teamPricePerCollaborator: 150,
          eventLocation: draft.venue,
          address: draft.address,
        });
        const content = draft.withPackage ? `${acts[0]!.name} (${packageName})` : acts[i]!.name;
        budgets.push({ id: created.id, clientName: cs[i]!.name, eventDate, venue: draft.venue, activityName: `${content} · ${draft.teamSize} pessoas na festa` });
      }
      noteBudgets(lot, 'rascunho', budgets);
    },
  },
  {
    flow: '5.14',
    summary: 'a sede da empresa no mapa, os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), a regra de custo "Combustível" (R$ 80,00 em qualquer distância), o valor mínimo por evento de R$ 500,00, um brinquedo para locação, um usuário de cada perfil e 7 orçamentos em rascunho, com 2 pessoas na festa e sem cobrar a equipe: o 1 de R$ 1.000,00; o 2 e o 3 de R$ 1.000,00 com 30% de desconto; o 4 de R$ 1.000,00 com transporte por distância e sem endereço no mapa; o 5 de R$ 1.000,00 mais o brinquedo, com endereço no mapa; o 6 de R$ 400,00; o 7 semanal, com 4 datas de R$ 200,00.',
    // Etapa 378 (PO-B) — preço fixo por atividade e equipe sem cobrança: os
    // números do cenário (piso de R$ 265,96) saem por construção.
    run: async (lot) => {
      const cs = await clients(lot);
      await noteClients(lot);
      await noteRoleUsers(lot);
      await feature(lot, 'feature_equipment_rental');
      const toyName = `Cama elástica ${lot.id}`;
      const { ruleId, toyId, workshops } = await lot.once('floorAndLimitsSetup', async () => {
        await setHeadquarters(lot);
        await apiSetSettingParameter(lot.api, 'FINANCIAL_MIN_EVENT_TOTAL', 500);
        await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
        await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
        const rule = await lot.api.post('/api/displacement-rules', {
          data: {
            name: 'Combustível',
            roundTrip: false,
            perCollaborator: false,
            minimumCharge: 0,
            bands: [{ fromKm: 0, toKm: null, mode: 'FixedAmount', amount: 80 }],
            purpose: 'Cost',
          },
        });
        await assertOk(rule, 'criar a regra de custo');
        const toy = await apiCreateEquipmentType(lot.api, { name: toyName });
        await apiCreateEquipmentUnit(lot.api, toy.id);
        const created: Array<Named & { price: number }> = [];
        for (const price of [50, 20, 10]) {
          const name = `Oficina de R$ ${price} ${lot.id}`;
          created.push({ id: (await apiCreateActivity(lot.api, { name, price })).id, name, price });
        }
        return { ruleId: (await readJson<{ id: string }>(rule)).id, toyId: toy.id, workshops: created };
      });
      lot.note('Valor mínimo por evento', 'R$ 500,00 (Configurações → Parâmetros, aba Financeiro)');
      lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');
      lot.note('Regra de deslocamento: Combustível', 'ativa · custo da empresa de R$ 80,00 em qualquer distância');
      lot.note(`Brinquedo: ${toyName}`, '1 unidade · sem custo cadastrado');
      noteNamed(lot, 'Atividade', workshops, (_, i) => `R$ ${workshops[i]!.price},00 por criança`);

      const [regular, cheap, loss] = workshops;
      const eventDateOf = (i: number): string => dayPlus(30 + i * 7);
      const weekday = new Date(`${eventDateOf(6)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      const drafts: Array<{ activity: Named; label: string; input?: Partial<CreateBudgetInput>; extra?: Record<string, unknown> }> = [
        { activity: regular!, label: 'R$ 1.000,00, sem desconto' },
        { activity: regular!, label: '30% de desconto', extra: { discountPercentage: 30, discountReason: 'Negociação' } },
        { activity: regular!, label: '30% de desconto', extra: { discountPercentage: 30, discountReason: 'Negociação' } },
        {
          activity: regular!,
          label: 'transporte por distância, sem endereço no mapa',
          extra: { additionalCostLines: [{ name: 'Transporte da equipe', kind: 'ByDistance', amount: 0, displacementRuleId: ruleId }] },
        },
        { activity: regular!, label: `com ${toyName}`, input: { address: VENUE_ON_MAP, equipmentLines: [{ equipmentTypeId: toyId, quantity: 1 }] } },
        { activity: cheap!, label: 'R$ 400,00' },
        { activity: loss!, label: '4 datas de R$ 200,00', input: { recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 } } },
      ];
      const budgets: SeededBudget[] = [];
      for (const [i, draft] of drafts.entries()) {
        const client = cs[i % cs.length]!;
        const eventDate = eventDateOf(i);
        const venue = draft.input?.address ? 'Rua da Festa, 100, Colombo' : 'Salão do bairro, sem endereço no mapa';
        const body = budgetRequestBody({
          clientId: client.id,
          activityIds: [draft.activity.id],
          eventDate,
          childrenCount: 20,
          teamSize: 2,
          teamPricePerCollaborator: 0,
          eventLocation: venue,
          ...draft.input,
        });
        const res = await lot.api.post('/api/budgets', { data: { ...body, ...draft.extra } });
        await assertOk(res, `criar o orçamento ${i + 1}`);
        const { id } = await readJson<{ id: string }>(res);
        budgets.push({ id, clientName: client.name, eventDate, venue, activityName: `${draft.activity.name} · ${draft.label}` });
      }
      noteBudgets(lot, 'rascunho', budgets);
    },
  },
  {
    flow: '5.15',
    summary: 'um usuário de cada perfil e 3 orçamentos em rascunho, sem desconto, com 20 crianças e 2 pessoas na festa, cobradas à parte a R$ 0,00 cada: o 1 de R$ 1.890,00; o 2 de R$ 1.890,00 mais R$ 110,00 de estacionamento repassado ao cliente; o 3 semanal, com 3 datas de R$ 1.890,00.',
    // Etapa 379 (PO-C) — R$ 94,50 por criança: os descontos do cenário saem por construção.
    run: async (lot) => {
      const cs = await clients(lot);
      await noteClients(lot);
      await noteRoleUsers(lot);
      const name = `Oficina de R$ 94,50 ${lot.id}`;
      const workshop = await lot.once('closeByTotalActivity', () => apiCreateActivity(lot.api, { name, price: 94.5 }));
      noteNamed(lot, 'Atividade', [{ id: workshop.id, name }], () => 'R$ 94,50 por criança');

      const eventDateOf = (i: number): string => dayPlus(30 + i * 7);
      const weekday = new Date(`${eventDateOf(2)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      const drafts: Array<{ label: string; input?: Partial<CreateBudgetInput> }> = [
        { label: 'R$ 1.890,00' },
        {
          label: 'R$ 1.890,00 mais R$ 110,00 repassados',
          input: { additionalCostLines: [{ name: 'Estacionamento', amount: 110, passThroughToClient: true }] },
        },
        { label: '3 datas de R$ 1.890,00', input: { recurrence: { daysOfWeek: [weekday], occurrenceCount: 3 } } },
      ];
      const venue = 'Salão do bairro, sem endereço no mapa';
      const budgets: SeededBudget[] = [];
      for (const [i, draft] of drafts.entries()) {
        const client = cs[i]!;
        const eventDate = eventDateOf(i);
        const { id } = await apiCreateBudget(lot.api, {
          clientId: client.id,
          activityIds: [workshop.id],
          eventDate,
          childrenCount: 20,
          teamSize: 2,
          teamPricePerCollaborator: 0,
          eventLocation: venue,
          ...draft.input,
        });
        budgets.push({ id, clientName: client.name, eventDate, venue, activityName: `${name} · ${draft.label}` });
      }
      noteBudgets(lot, 'rascunho', budgets);
    },
  },
  {
    flow: '5.16',
    summary: 'os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), os brinquedos "Cama elástica" (2 unidades) e "Piscina de bolinhas" (1 unidade), de R$ 250,00 a diária e sem custo por locação, a "Tinta facial" (pote de R$ 30,00 que rende 60 crianças), a "Cola branca" sem custo, três oficinas de R$ 50,00 por criança, um usuário de cada perfil e 4 orçamentos em rascunho, com 20 crianças e 2 pessoas na festa, sem cobrar a equipe: o 1 de R$ 1.500,00, com 2 camas elásticas; o 2 de R$ 1.250,00, com 1 piscina de bolinhas; o 3 de R$ 1.000,00, com a oficina que usa a tinta; o 4 de R$ 1.000,00, com a oficina que usa a cola.',
    // Etapa 380 (PO-D) — os brinquedos nascem sem custo: quem o informa é o CF-01.
    run: async (lot) => {
      const cs = await clients(lot);
      await noteClients(lot);
      await noteRoleUsers(lot);
      await feature(lot, 'feature_equipment_rental');
      const { trampoline, ballPit, plain, painting, gluing } = await lot.once('uncostedLinesSetup', async () => {
        await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
        await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
        const bed = await apiCreateEquipmentType(lot.api, { name: `Cama elástica ${lot.id}` });
        await apiCreateEquipmentUnit(lot.api, bed.id);
        await apiCreateEquipmentUnit(lot.api, bed.id);
        const pool = await apiCreateEquipmentType(lot.api, { name: `Piscina de bolinhas ${lot.id}` });
        await apiCreateEquipmentUnit(lot.api, pool.id);
        const paint = await apiCreateProduct(lot.api, { name: `Tinta facial ${lot.id}`, unit: 'pote', unitCost: 30 });
        const glue = await apiCreateProduct(lot.api, { name: `Cola branca ${lot.id}`, unitCost: 0 });
        return {
          trampoline: bed,
          ballPit: pool,
          plain: await apiCreateActivity(lot.api, { name: `Oficina de dança ${lot.id}`, price: 50 }),
          painting: await apiCreateActivity(lot.api, {
            name: `Pintura de rosto ${lot.id}`,
            price: 50,
            activityProducts: [{ productId: paint.id, qtyPerChild: 0, childrenPerUnit: 60, isChecklistOnly: false }],
          }),
          gluing: await apiCreateActivity(lot.api, {
            name: `Oficina de colagem ${lot.id}`,
            price: 50,
            activityProducts: [{ productId: glue.id, qtyPerChild: 1, isChecklistOnly: false }],
          }),
        };
      });
      lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');
      lot.note(`Brinquedo: ${trampoline.name}`, '2 unidades · R$ 250,00 a diária · sem custo por locação');
      lot.note(`Brinquedo: ${ballPit.name}`, '1 unidade · R$ 250,00 a diária · sem custo por locação');
      noteNamed(lot, 'Atividade', [plain, painting, gluing], (_, i) =>
        ['R$ 50,00 por criança, sem material', 'R$ 50,00 por criança, usa a Tinta facial (1 pote rende 60 crianças)', 'R$ 50,00 por criança, usa a Cola branca, sem custo'][i]!,
      );

      const drafts: Array<{ activity: Named; label: string; equipmentLines?: CreateBudgetInput['equipmentLines'] }> = [
        { activity: plain, label: `com 2 x ${trampoline.name}`, equipmentLines: [{ equipmentTypeId: trampoline.id, quantity: 2 }] },
        { activity: plain, label: `com 1 x ${ballPit.name}`, equipmentLines: [{ equipmentTypeId: ballPit.id, quantity: 1 }] },
        { activity: painting, label: 'R$ 1.000,00' },
        { activity: gluing, label: 'R$ 1.000,00' },
      ];
      const venue = 'Rua da Festa, 100, Colombo';
      const budgets: SeededBudget[] = [];
      for (const [i, draft] of drafts.entries()) {
        const client = cs[i % cs.length]!;
        const eventDate = dayPlus(30 + i * 7);
        const { id } = await apiCreateBudget(lot.api, {
          clientId: client.id,
          activityIds: [draft.activity.id],
          eventDate,
          childrenCount: 20,
          teamSize: 2,
          teamPricePerCollaborator: 0,
          eventLocation: venue,
          address: VENUE_ON_MAP,
          equipmentLines: draft.equipmentLines,
        });
        budgets.push({ id, clientName: client.name, eventDate, venue, activityName: `${draft.activity.name} · ${draft.label}` });
      }
      noteBudgets(lot, 'rascunho', budgets);
    },
  },
  {
    flow: '5.22',
    summary: 'os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), duas oficinas de R$ 50,00 por criança (a "Oficina de colagem" usa a "Cola branca", sem custo), o "Pacote de festa", o canal de WhatsApp da empresa conectado, com o modelo de mensagem do orçamento aprovado (nenhuma mensagem sai de verdade), as festas anteriores de dois clientes e 4 orçamentos em rascunho de R$ 1.000,00, com 20 crianças e 2 pessoas na festa, sem cobrar a equipe: o 1 de um cliente com 2 festas (uma de ontem e uma agendada); o 2 de um cliente sem festa; o 3, com a oficina que usa a cola, de um cliente com 6 festas agendadas, a mais distante comunitária; o 4 semanal, com 4 datas, do cliente sem festa.',
    // Etapa 381 (PO-E) — preço fixo e equipe sem cobrança: os números do cenário
    // (margem de R$ 690,00 e piso de R$ 265,96) saem por construção.
    run: async (lot) => {
      const cs = await clients(lot);
      await noteClients(lot);
      const phoneNumberId = await whatsappChannel(lot);
      lot.note('Canal de WhatsApp da empresa', `conectado · identificador do número: ${phoneNumberId}`);
      const packageName = `Pacote de festa ${lot.id}`;
      const { plain, gluing, packageId } = await lot.once('priceMemorySetup', async () => {
        await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
        await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
        const glue = await apiCreateProduct(lot.api, { name: `Cola branca ${lot.id}`, unitCost: 0 });
        const dance = await apiCreateActivity(lot.api, { name: `Oficina de dança ${lot.id}`, price: 50 });
        return {
          plain: dance,
          gluing: await apiCreateActivity(lot.api, {
            name: `Oficina de colagem ${lot.id}`,
            price: 50,
            activityProducts: [{ productId: glue.id, qtyPerChild: 1, isChecklistOnly: false }],
          }),
          packageId: (await apiCreatePackage(lot.api, { name: packageName, activityIds: [dance.id] })).id,
        };
      });
      lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');
      noteNamed(lot, 'Atividade', [plain, gluing], (_, i) => ['R$ 50,00 por criança, sem material', 'R$ 50,00 por criança, usa a Cola branca, sem custo'][i]!);
      noteNamed(lot, 'Pacote', [{ id: packageId, name: packageName }], () => `ativo · atividade ${plain.name}`);

      const party = (clientIndex: number, firstDay: number): CreateBudgetInput => ({
        clientId: cs[clientIndex]!.id,
        activityIds: [plain.id],
        eventDate: dayPlus(firstDay),
        childrenCount: 20,
        teamSize: 2,
        teamPricePerCollaborator: 0,
        eventLocation: 'Salão do bairro, sem endereço no mapa',
      });
      // A festa não nasce no passado: fecha no futuro e vai para ontem direto no banco.
      completeEventInThePastDirect(await closedParty(lot, party(0, 10)), 20);
      await closedParty(lot, { ...party(0, 20), activityIds: [], packageId, childrenCount: 30 }, { discountPercentage: 10, discountReason: 'Cliente antigo' });
      lot.note(`Festas anteriores de ${cs[0]!.name}`, `ontem, R$ 1.000,00 · ${brDate(dayPlus(20))}, ${packageName}, R$ 1.350,00 com 10% de desconto`);
      for (let i = 0; i < 5; i++) await closedParty(lot, party(2, 12 + i * 3));
      const community = await apiCreateBudget(lot.api, { ...party(2, 27), chargeMode: 'Community' });
      await apiConfirmCommunityBudget(lot.api, community.id);
      lot.note(`Festas anteriores de ${cs[2]!.name}`, `6 agendadas: 5 de R$ 1.000,00 e, a mais distante, a ação comunitária de ${brDate(dayPlus(27))}`);

      const weekday = new Date(`${dayPlus(51)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      const drafts: Array<{ clientIndex: number; activity: Named; label: string; input?: Partial<CreateBudgetInput> }> = [
        { clientIndex: 0, activity: plain, label: 'R$ 1.000,00' },
        { clientIndex: 1, activity: plain, label: 'R$ 1.000,00' },
        { clientIndex: 2, activity: gluing, label: 'R$ 1.000,00' },
        { clientIndex: 1, activity: plain, label: '4 datas de R$ 1.000,00', input: { recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 } } },
      ];
      const budgets: SeededBudget[] = [];
      for (const [i, draft] of drafts.entries()) {
        const input: CreateBudgetInput = { ...party(draft.clientIndex, 30 + i * 7), activityIds: [draft.activity.id], ...draft.input };
        const { id } = await apiCreateBudget(lot.api, input);
        budgets.push({ id, clientName: cs[draft.clientIndex]!.name, eventDate: input.eventDate!, venue: input.eventLocation!, activityName: `${draft.activity.name} · ${draft.label}` });
      }
      noteBudgets(lot, 'rascunho', budgets);
    },
  },
  {
    flow: '5.18',
    summary: 'os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), a sede da empresa no mapa, a regra de cobrança "Deslocamento da cidade" (R$ 100,00 em qualquer distância), a regra de custo "Combustível" (R$ 80,00), a "Oficina de dança" (R$ 50,00 por criança), a "Oficina de argila" (R$ 10,00 por criança, que gasta R$ 15,00 de argila), um usuário de cada perfil e 5 orçamentos em rascunho, com 20 crianças: o 1 de R$ 1.008,00, com 10% de desconto, 3 pessoas na festa, 1 cobrada a R$ 80,00, deslocamento de R$ 40,00 e endereço no mapa; o 2 de R$ 1.200,00, com as duas oficinas; o 3 de R$ 1.000,00, com transporte por distância e sem endereço no mapa; o 4 de R$ 1.000,00, sem nada a melhorar; o 5 semanal, com 4 datas de R$ 1.000,00 e 10% de desconto. Do 2 ao 5, 1 pessoa na festa, sem cobrar.',
    // Etapa 384 (PO-J) — preços e custos fixos: o efeito de cada alavanca do
    // cenário sai por construção.
    run: marginLeverBudgets,
  },
  {
    flow: '5.19',
    summary: 'a função "Consultor de margem do orçamento" ligada na Central de IA (sem provedor de IA: ele é do ambiente) e a mesma massa do fluxo 5.18: os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), a sede da empresa no mapa, a regra de cobrança "Deslocamento da cidade" (R$ 100,00 em qualquer distância), a regra de custo "Combustível" (R$ 80,00), a "Oficina de dança" (R$ 50,00 por criança), a "Oficina de argila" (R$ 10,00 por criança, que gasta R$ 15,00 de argila), um usuário de cada perfil e 5 orçamentos em rascunho, com 20 crianças: o 1 de R$ 1.008,00, com 10% de desconto, 3 pessoas na festa, 1 cobrada a R$ 80,00, deslocamento de R$ 40,00 e endereço no mapa; o 2 de R$ 1.200,00, com as duas oficinas; o 3 de R$ 1.000,00, com transporte por distância e sem endereço no mapa; o 4 de R$ 1.000,00, sem nada a melhorar; o 5 semanal, com 4 datas de R$ 1.000,00 e 10% de desconto. Do 2 ao 5, 1 pessoa na festa, sem cobrar.',
    // Etapa 385 (PO-G) — sem o `feature(lot, 'feature_ai')`: o plano do signup já tem
    // IA, e o add-on à parte sobreviveria à troca para o plano "Free" do CE-02.
    run: async (lot) => {
      await lot.once('aiMarginAdvisorCard', () => apiSetAiFeature(lot.api, 'ai_margin_advisor', true));
      lot.note('Consultor de margem do orçamento', 'função ligada na Central de IA');
      superAdminLogin(lot);
      await marginLeverBudgets(lot);
    },
  },
  {
    flow: '5.20',
    summary: 'as funções "Raio-X das recusas" e "Contraproposta por escopo" ligadas na Central de IA (sem provedor de IA: ele é do ambiente), os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), a regra de custo "Combustível" (R$ 80,00), a "Oficina de argila" (R$ 10,00 por criança, que gasta R$ 3,00 de argila), a "Oficina de dança" (R$ 50,00 por criança), seis pacotes de preço fixo por criança ("Festa Completa" R$ 50,00, com R$ 6,00 de tinta por criança; "Festa Média" R$ 45,00; "Festa Leve" R$ 40,00; "Festa Mini" R$ 30,00; "Festa Pequena" R$ 48,00, só até 15 crianças; "Festa com Argila" R$ 42,00, que já traz a oficina de argila), um usuário de cada perfil e 7 orçamentos com 20 crianças, 6 deles recusados e já analisados pelo Raio-X (análise gravada pela carga): o 1, por preço, de R$ 1.440,00, com a "Festa Completa", a oficina de argila e 3 pessoas cobradas a R$ 80,00; o 2, igual, recusado por data indisponível; o 3, igual, só enviado; o 4, por preço, com transporte por distância e sem endereço no mapa; o 5, por preço, de R$ 1.000,00, só com a oficina de dança; o 6, por preço, semanal, com 4 datas de R$ 1.200,00; o 7, por preço, com uma atividade que já foi excluída do catálogo. Do 4 ao 7, 1 pessoa na festa, sem cobrar.',
    // Etapa 386 (PO-H) — preços e custos fixos: os números do cenário saem por
    // construção. Sem o `feature(lot, 'feature_ai')`, pelo motivo do 5.19 (CE-05).
    run: async (lot) => {
      const cs = await clients(lot);
      await noteClients(lot);
      await noteRoleUsers(lot);
      superAdminLogin(lot);
      const { ruleId, dance, clay, removed, packages } = await lot.once('counterProposalSetup', async () => {
        await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
        await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
        const rule = await lot.api.post('/api/displacement-rules', {
          data: {
            name: 'Combustível',
            roundTrip: false,
            perCollaborator: false,
            minimumCharge: 0,
            bands: [{ fromKm: 0, toKm: null, mode: 'FixedAmount', amount: 80 }],
            purpose: 'Cost',
          },
        });
        await assertOk(rule, 'criar a regra de custo');
        const clayMaterial = await apiCreateProduct(lot.api, { name: `Argila ${lot.id}`, unitCost: 3 });
        const paintMaterial = await apiCreateProduct(lot.api, { name: `Tinta ${lot.id}`, unitCost: 6 });
        const danceActivity = await apiCreateActivity(lot.api, { name: `Oficina de dança ${lot.id}`, price: 50 });
        const clayActivity = await apiCreateActivity(lot.api, {
          name: `Oficina de argila ${lot.id}`,
          price: 10,
          activityProducts: [{ productId: clayMaterial.id, qtyPerChild: 1, isChecklistOnly: false }],
        });
        const painting = await apiCreateActivity(lot.api, {
          name: `Oficina de pintura ${lot.id}`,
          price: 20,
          activityProducts: [{ productId: paintMaterial.id, qtyPerChild: 1, isChecklistOnly: false }],
        });
        const createPackage = (name: string, fixedPricePerChild: number, activityIds: string[]): Promise<Named> =>
          apiCreatePackage(lot.api, {
            name: `${name} ${lot.id}`,
            activityIds,
            includedCollaborators: 0,
            pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild },
          });
        const list: Named[] = [
          await createPackage('Festa Completa', 50, [danceActivity.id, painting.id]),
          await createPackage('Festa Média', 45, [danceActivity.id]),
          await createPackage('Festa Leve', 40, [danceActivity.id]),
          await createPackage('Festa Mini', 30, [danceActivity.id]),
          await createPackage('Festa com Argila', 42, [danceActivity.id, clayActivity.id]),
        ];
        const small = await lot.api.post('/api/packages', {
          data: {
            name: `Festa Pequena ${lot.id}`,
            minChildren: 1,
            maxChildren: 15,
            includedCollaborators: 0,
            pricingStrategy: 'FixedPerChild',
            fixedPricePerChild: 48,
            activities: [{ activityId: danceActivity.id, quantity: 1 }],
            status: 'Active',
          },
        });
        await assertOk(small, 'criar o pacote para até 15 crianças');
        list.push({ id: (await readJson<{ id: string }>(small)).id, name: `Festa Pequena ${lot.id}` });
        return {
          ruleId: (await readJson<{ id: string }>(rule)).id,
          dance: danceActivity,
          clay: clayActivity,
          removed: await apiCreateActivity(lot.api, { name: `Oficina de massinha ${lot.id}`, price: 10 }),
          packages: list,
        };
      });
      lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');
      lot.note('Regra de deslocamento: Combustível', 'ativa · custo da empresa de R$ 80,00 em qualquer distância');
      noteNamed(lot, 'Atividade', [dance, clay], (_, i) => ['R$ 50,00 por criança, sem material', 'R$ 10,00 por criança, gasta R$ 3,00 de argila por criança'][i]!);
      noteNamed(lot, 'Pacote', packages, (_, i) =>
        [
          'R$ 50,00 por criança, gasta R$ 6,00 de tinta por criança',
          'R$ 45,00 por criança',
          'R$ 40,00 por criança',
          'R$ 30,00 por criança',
          'R$ 42,00 por criança, já traz a Oficina de argila',
          'R$ 48,00 por criança, só até 15 crianças',
        ][i]!,
      );

      const eventDateOf = (i: number): string => dayPlus(30 + i * 7);
      const weekday = new Date(`${eventDateOf(5)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      const byPrice = { reason: 'Achou o valor alto', category: 'Price' as const, summary: 'O cliente achou o valor alto.' };
      const byDate = { reason: 'A data não servia mais', category: 'DateUnavailable' as const, summary: 'A data deixou de servir para o cliente.' };
      const withPackage = { packageId: packages[0]!.id, teamSize: 3, teamPricePerCollaborator: 80 };
      const drafts: Array<{
        activities: Named[];
        label: string;
        lostValue: number;
        refusal?: typeof byPrice | typeof byDate;
        input?: Partial<CreateBudgetInput>;
        extra?: Record<string, unknown>;
      }> = [
        { activities: [clay], label: 'Festa Completa, 3 pessoas cobradas · RECUSADO por preço', lostValue: 1440, refusal: byPrice, input: withPackage },
        { activities: [clay], label: 'Festa Completa, 3 pessoas cobradas · RECUSADO por data indisponível', lostValue: 1440, refusal: byDate, input: withPackage },
        { activities: [clay], label: 'Festa Completa, 3 pessoas cobradas · ENVIADO', lostValue: 1440, input: withPackage },
        {
          activities: [dance, clay],
          label: 'transporte por distância, sem endereço no mapa · RECUSADO por preço',
          lostValue: 1200,
          refusal: byPrice,
          extra: { additionalCostLines: [{ name: 'Transporte da equipe', kind: 'ByDistance', amount: 0, displacementRuleId: ruleId }] },
        },
        { activities: [dance], label: 'sem nada a tirar · RECUSADO por preço', lostValue: 1000, refusal: byPrice },
        {
          activities: [dance, clay],
          label: '4 datas de R$ 1.200,00 · RECUSADO por preço',
          lostValue: 4800,
          refusal: byPrice,
          input: { recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 } },
        },
        { activities: [dance, removed], label: 'a segunda oficina já saiu do catálogo · RECUSADO por preço', lostValue: 1200, refusal: byPrice },
      ];
      const venue = 'Salão do bairro, sem endereço no mapa';
      const budgets: SeededBudget[] = [];
      for (const [i, draft] of drafts.entries()) {
        const client = cs[i % cs.length]!;
        const eventDate = eventDateOf(i);
        const body = budgetRequestBody({
          clientId: client.id,
          activityIds: draft.activities.map((a) => a.id),
          eventDate,
          childrenCount: 20,
          teamSize: 1,
          teamPricePerCollaborator: 0,
          eventLocation: venue,
          ...draft.input,
        });
        const res = await lot.api.post('/api/budgets', { data: { ...body, ...draft.extra } });
        await assertOk(res, `criar o orçamento ${i + 1}`);
        const { id } = await readJson<{ id: string }>(res);
        await apiSendBudget(lot.api, id);
        if (draft.refusal) await refuseWithAnalysis(lot, id, { ...draft.refusal, lostValue: draft.lostValue });
        budgets.push({
          id,
          clientName: client.name,
          eventDate,
          venue,
          activityName: `${draft.activities.map((a) => a.name).join(' + ')} · ${draft.label} · tela: ${lot.frontUrl}/app/budgets/${id}`,
        });
      }
      // A tela não exclui atividade usada em orçamento: só pelo banco (CE-09).
      execSql(`UPDATE "Activities" SET "IsDeleted" = true, "UpdatedAt" = now() WHERE "Id" = '${removed.id.replace(/'/g, "''")}';`);
      // Ligadas depois das análises, para o worker do Raio-X não disputar as linhas da massa.
      await apiSetAiFeature(lot.api, 'ai_refusal_analysis', true);
      await apiSetAiFeature(lot.api, 'ai_counter_proposal', true);
      lot.note('Raio-X das recusas e Contraproposta por escopo', 'funções ligadas na Central de IA');
      noteBudgets(lot, 'contraproposta', budgets);
    },
  },
];
