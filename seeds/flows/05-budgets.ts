import {
  apiCreateActivity,
  apiCreateClient,
  apiCreateEventCategory,
  apiCreatePackage,
  apiCreateBudgetTemplate,
} from '../../helpers/api-entities';
import { apiCreateBudget, apiSendBudget } from '../../helpers/api-event-flow';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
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
    summary: '3 orçamentos em rascunho, completos e prontos para enviar ao cliente, um rascunho de um cliente sem e-mail, 2 enviados com o link do cliente, um rascunho que não cobre o custo da equipe, uma festa aceita, o usuário Financeiro do lote e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      noteBudgets(lot, 'rascunho', await draftBudgets(lot), { for: [['CF-01'], ['CE-07'], ['CE-04']] });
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
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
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
    summary: '9 orçamentos em todos os estados (1 rascunho, 4 enviados, 1 cancelado, 1 recusado, 1 expirado e 1 enviado com a validade do link vencida), uma festa aceita, o usuário Financeiro do lote e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      const states = ['Draft', 'Sent', 'Sent', 'Sent', 'Sent', 'Cancelled', 'Refused', 'Expired', 'LinkExpired'] as const;
      noteBudgetStates(lot, [...states], await budgetsIn(lot, [...states], 30), {
        for: [['CF-02'], ['CF-01', 'CF-02'], ['CF-04'], ['CE-07'], ['CE-04'], ['CF-03', 'CF-02'], ['CE-03', 'CF-02'], ['CF-02'], ['CE-01']],
      });
      const accepted = await acceptedBudget(lot, 107);
      lot.note('Orçamento aceito', `${accepted.detail} · ${accepted.budgetUrl}`, { for: ['CE-02', 'CE-06', 'CF-02'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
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
    summary: '3 orçamentos em rascunho de clientes com celular e o canal de WhatsApp da empresa conectado (número de teste; o envio sai pelo simulador de WhatsApp da stack de e2e), um rascunho de um cliente que escreveu para a empresa agora há pouco, um enviado, um rascunho que não cobre o custo da equipe, uma outra empresa com o add-on de WhatsApp e sem número conectado e outra sem o add-on, cada uma com um rascunho, o usuário Financeiro do lote e uma outra empresa com orçamento próprio.',
    run: async (lot) => {
      const phoneNumberId = await whatsappChannel(lot);
      lot.note('Canal de WhatsApp da empresa', `conectado · identificador do número: ${phoneNumberId}`);
      noteBudgets(lot, 'rascunho', await draftBudgets(lot), { for: [['CF-01'], [], ['CE-05']] });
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
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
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
];
