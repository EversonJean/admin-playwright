import {
  acceptedBudgetsWithNews,
  acceptedEvents,
  acceptedEventsAt,
  activities,
  clients,
  collaborators,
  communityEvents,
  draftBudgets,
  Named,
  noteBudgets,
  noteEvents,
  RECORDS_PER_FLOW,
  SeededBudget,
  sentBudgets,
  whatsappChannel,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { createClientRequest } from './06-events';
import { noteActivities, noteClients, noteCollaborators, noteLeads, noteNamed, notePackages, noteRoleUsers } from '../lib/notes';
import { ACTIVITY_NAMES, brDate, dayPlus, PACKAGE_NAMES, randomPeople, VENUES } from '../lib/random';
import { apiCreateActivity, apiCreateClient, apiCreateEventCategory, apiCreatePackage } from '../../helpers/api-entities';
import { apiCreateBudget, apiSendBudget } from '../../helpers/api-event-flow';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';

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

export const budgetSeeds: FlowSeed[] = [
  {
    flow: '5.1',
    summary: '3 clientes, 3 atividades e 3 pacotes para montar orçamento novo, e 3 orçamentos em rascunho para continuar editando.',
    run: async (lot) => {
      await noteClients(lot);
      await noteActivities(lot);
      await notePackages(lot);
      noteBudgets(lot, 'rascunho', await draftBudgets(lot));
    },
  },
  {
    flow: '5.2',
    summary: '3 orçamentos em rascunho, completos e prontos para enviar ao cliente.',
    run: async (lot) => noteBudgets(lot, 'rascunho', await draftBudgets(lot)),
  },
  {
    flow: '5.3',
    summary: '3 orçamentos enviados, cada um com o link público do cliente (um para aceitar, um para pedir alteração e um para deixar sem resposta), e 4 orçamentos já aceitos pelo link, com a festa e novidades para o bloco "Acompanhe seu evento": só o aceite; o aceite e o pagamento; o aceite, o pagamento e uma pessoa da equipe confirmada; e uma venda via parceiro paga.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot));
      // Etapa 319 — o resumo do evento ao cliente (CF-04, CE-10).
      (await acceptedBudgetsWithNews(lot)).forEach((b, i) =>
        lot.note(
          `Orçamento aceito ${i + 1}${b.partnerSale ? ' (venda via parceiro)' : ''}`,
          `Cliente ${b.clientName} · festa em ${brDate(b.eventDate)} · ${b.venue} · ${b.news} · link do cliente: ${b.publicUrl}`,
        ),
      );
    },
  },
  {
    flow: '5.4',
    summary: '3 orçamentos enviados, para editar e reenviar (cada edição gera versão nova e link novo).',
    run: async (lot) => noteBudgets(lot, 'enviado', await sentBudgets(lot)),
  },
  {
    flow: '5.5',
    summary: '9 orçamentos nos três estados principais: 3 em rascunho, 3 enviados e 3 aceitos (com a festa criada).',
    run: async (lot) => {
      noteBudgets(lot, 'rascunho', await draftBudgets(lot));
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 45));
      noteEvents(lot, 'orçamento aceito', await acceptedEvents(lot, 60));
    },
  },
  {
    flow: '5.6',
    summary: '3 orçamentos enviados e sem resposta, para o gestor marcar como recusado com motivo.',
    run: async (lot) => noteBudgets(lot, 'enviado', await sentBudgets(lot)),
  },
  {
    flow: '5.7',
    summary: '3 orçamentos em rascunho de clientes com celular e o canal de WhatsApp da empresa conectado (número de teste; o envio sai pelo simulador de WhatsApp da stack de e2e).',
    run: async (lot) => {
      const phoneNumberId = await whatsappChannel(lot);
      lot.note('Canal de WhatsApp da empresa', `conectado · identificador do número: ${phoneNumberId}`);
      noteBudgets(lot, 'rascunho', await draftBudgets(lot));
    },
  },
  {
    flow: '5.8',
    summary: '3 ações comunitárias (orçamento sem cobrança) já confirmadas, cada uma com o evento criado, e 3 atividades para montar outra.',
    run: async (lot) => {
      (await communityEvents(lot)).forEach((e, i) => lot.note(`Ação comunitária ${i + 1} (confirmada)`, `evento em ${brDate(e.eventDate)}, sem cobrança`));
      await noteActivities(lot);
    },
  },
  {
    flow: '5.9',
    summary: '3 clientes e 3 atividades para montar orçamento novo, 3 orçamentos em rascunho com a festa daqui a cerca de 11 meses, com a data já confirmada, e 3 leads novos com a data desejada daqui a cerca de 6 semanas; a empresa nova não tem festas fechadas, então a régua é o parâmetro de 300 dias.',
    run: async (lot) => {
      await noteClients(lot);
      await noteActivities(lot);
      // Etapa 307 — de 330 a ~350 dias: acima dos 300 do parâmetro e abaixo do
      // limite da validade automática (um ano antes da festa). O helper manda a
      // ciência da data, então o rascunho nasce confirmado (CF-03, CE-02, CE-04).
      noteBudgets(lot, 'rascunho com a data longe, já confirmada', await draftBudgets(lot, 330));
      // Etapa 310 — leads com a data desejada: convertidos em orçamento, trazem
      // a data pedida pelo cliente (CF-05, CE-08, CE-09, CE-10).
      await noteLeads(lot, 40);
    },
  },
  {
    flow: '5.10',
    summary: '3 orçamentos enviados, cada um com o link público do cliente: um para aceitar confirmando a data, um para dizer que a data está errada e um para as recusas do passo da data.',
    // Etapa 308 — o passo "Data do evento" começa num orçamento enviado (CF-01,
    // CF-02, CE-01, CE-04, CE-05); a data de cada um está no arquivo do lote.
    run: async (lot) => noteBudgets(lot, 'enviado', await sentBudgets(lot)),
  },
  {
    flow: '5.11',
    summary: '3 clientes e 3 atividades para montar orçamento novo, e 34 festas já aceitas: 33 de sexta a domingo, em 11 fins de semana seguidos, e 1 numa quarta-feira; a quarta-feira fica com 2% das festas da empresa, abaixo dos 5% que pedem a confirmação do dia.',
    run: async (lot) => {
      await noteClients(lot);
      await noteActivities(lot);
      // Etapa 311 (CD-F) — 34 festas (amostra de 30 ou mais) concentradas de
      // sexta a domingo: a quarta fica com 1/34 (2%) e avisa; o sábado não
      // (CF-01, CE-01). A da quarta nasce primeiro, com a amostra ainda abaixo
      // de 30 (sem o aviso do dia); os orçamentos seguintes, deste fluxo e dos
      // que rodam depois no mesmo lote, passam porque o helper manda por padrão
      // a ciência de `UnusualWeekday` junto com a de `FarFromUsual`.
      let toFriday = (5 - new Date().getUTCDay() + 7) % 7;
      if (toFriday < 3) toFriday += 7;
      noteEvents(lot, 'aceita, numa quarta-feira', await acceptedEventsAt(lot, [{ date: dayPlus(toFriday + 12), fixedDate: true }]));
      const weekend = Array.from({ length: 33 }, (_, i) => ({
        date: dayPlus(toFriday + Math.floor(i / 3) * 7 + (i % 3)),
        fixedDate: true,
      }));
      noteEvents(lot, 'aceita, de sexta a domingo', await acceptedEventsAt(lot, weekend));
    },
  },
  {
    flow: '5.12',
    summary: '3 atividades (R$ 40, R$ 60 e R$ 80 por criança), 3 pacotes de uma atividade cada e 3 orçamentos em rascunho, cada um com um pacote e 10, 15 e 20 crianças (totais diferentes e crescentes), para ordenar a lista por "Total", filtrar por faixa de valor e ver a ordem mudar depois de subir o preço da atividade do pacote de um orçamento.',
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
      const pkgs: Named[] = [];
      const budgets: SeededBudget[] = [];
      for (let i = 0; i < RECORDS_PER_FLOW; i++) {
        const activityName = `${names[i]!} (valor ${i + 1})`;
        const activity = await apiCreateActivity(lot.api, { name: activityName, price: prices[i]!, description: `${activityName} para festas infantis` });
        lot.note(`Atividade ${i + 1}: ${activityName}`, `R$ ${prices[i]!},00 por criança`);
        const packageName = `${packageNames[i]!} (valor ${i + 1})`;
        const pkg = await apiCreatePackage(lot.api, { name: packageName, activityIds: [activity.id] });
        pkgs.push({ id: pkg.id, name: packageName });
        const eventDate = dayPlus(30 + i * 7);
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
      noteNamed(lot, 'Pacote', pkgs, (_, i) => `ativo, só com a atividade ${i + 1}`);
      noteBudgets(lot, 'rascunho', budgets);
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
