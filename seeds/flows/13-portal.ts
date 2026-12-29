import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiStartEvent,
  setupCommunityEvent,
} from '../../helpers/api-event-flow';
import { execSql } from '../../helpers/db-helper';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { acceptedEvents, checklistEvents, clients, collaborators, noteEvents, partners, rainParties, staffEvents } from '../lib/builders';
import { CHECKOUT_MANDATORY_ITEM, PORTAL_CHECKOUT_RULE_TITLE, todayCheckoutParties } from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCollaborators, noteCompany, notePortalUsers, noteRoleUsers, noteSkills } from '../lib/notes';
import { brDate, dayPlus, VENUES } from '../lib/random';
import { games, noteGames, repertoireSlot } from './02-catalog';
import { repertoireParties } from './06-events';
import { dayOfWeekName } from './09-contracts';
import { completeDaysAgo, createPromotion, partyWithInstallments, publicAddress } from './19-promotions';

/**
 * Etapa 295 (13.10): três festas de HOJE com o checkout ligado, cada uma com
 * líder e colega confirmados, um escalado sem responder e um que recusou, todos
 * com acesso ao Portal (`todayCheckoutParties`, em `lib/checkout.ts`).
 */
async function noteTodayCheckoutParties(lot: Lot): Promise<void> {
  const { parties, lines, equipment } = await todayCheckoutParties(lot);
  noteEvents(lot, 'hoje, checkout aberto', parties, (_, i) => lines[i]!);
  lot.note('Checkout da festa', `ligado · seis itens sugeridos + "${CHECKOUT_MANDATORY_ITEM}" (obrigatório) · regra "${PORTAL_CHECKOUT_RULE_TITLE}" no ${equipment.name}`);
}

/** Três festas com líder e apoio escalados (aguardando confirmação) e o acesso ao Portal de cada colaborador. */
async function noteStaffedWithPortal(lot: Lot): Promise<void> {
  const events = await acceptedEvents(lot);
  const staff = await staffEvents(lot, events);
  noteEvents(lot, 'equipe aguardando confirmação', events, (_, i) => staff[i]!);
  await notePortalUsers(lot);
}

// ───────────── Etapa 305 (fluxo 13.12) — o repertório no dia da festa e depois ─────────────

/** A brincadeira livre que o gestor promove ao banco (CF-05 do 13.12). */
const FREE_GAME = { title: 'Caça ao tesouro do tema', durationMinutes: 15 };

interface SeededRepertoireItem {
  id: string | null;
  gameId: string | null;
  title: string;
  role: string;
}

/**
 * Etapa 305 — o gestor inclui uma brincadeira (do banco, ou a livre com um
 * material) e ela entra definida; devolve o id do item gravado.
 */
async function addDefinedItem(
  lot: Lot,
  eventId: string,
  slotId: string,
  item: { gameId?: string; role: 'Main' | 'Reserve' },
  what: string,
): Promise<string> {
  const data = item.gameId
    ? { gameId: item.gameId, title: null, notes: null, durationMinutes: null, slotActivityId: slotId, role: item.role, indoorSuitability: null, materials: null }
    : {
        gameId: null,
        title: FREE_GAME.title,
        notes: 'Pistas escondidas com os personagens do tema',
        durationMinutes: FREE_GAME.durationMinutes,
        slotActivityId: slotId,
        role: item.role,
        indoorSuitability: 'Indoor',
        materials: [{ productId: null, title: 'Envelopes de pista', quantityMode: 'Fixed', quantity: 6, unit: 'un' }],
      };
  const res = await lot.api.post(`/api/events/${eventId}/repertoire/items`, { data });
  await assertOk(res, what);
  const repertoire = await readJson<{ items: SeededRepertoireItem[] }>(res);
  const found = [...repertoire.items]
    .reverse()
    .find((i) => i.role === item.role && (item.gameId ? i.gameId === item.gameId : i.title === FREE_GAME.title));
  if (!found?.id) throw new Error(`${what}: o item não voltou na resposta`);
  return found.id;
}

/** Etapa 305 — o líder confirmado e a festa iniciada (`InProgress`). */
async function startParty(lot: Lot, eventId: string, leaderId: string): Promise<void> {
  await apiConfirmCollaborator(lot.api, eventId, leaderId);
  await apiStartEvent(lot.api, eventId);
}

/** Etapa 305 — encerra a festa iniciada e recua o `CompletedAt`, que o fim grava com a hora de agora. */
async function completePartyDaysAgo(lot: Lot, eventId: string, days: number): Promise<void> {
  await apiCompleteEvent(lot.api, eventId);
  const safeId = eventId.replace(/'/g, "''");
  execSql(`UPDATE "Events" SET "CompletedAt" = "CompletedAt" - interval '${Math.trunc(days)} days' WHERE "Id" = '${safeId}';`);
}

/** Etapa 305 — uma série de duas ocorrências semanais com o bloco; devolve os ids na ordem das datas. */
async function seriesWithSlot(lot: Lot, slotId: string, clientId: string, anchor: string, venue: string): Promise<[string, string]> {
  const accepted = await setupAcceptedEvent(lot.api, {
    clientId,
    activityIds: [slotId],
    budget: {
      eventDate: anchor,
      childrenCount: 12,
      eventLocation: venue,
      recurrence: { daysOfWeek: [dayOfWeekName(anchor)], occurrenceCount: 2 },
    },
  });
  const anchorRes = await lot.api.get(`/api/events/${accepted.eventId}`);
  await assertOk(anchorRes, 'GET da primeira festa da série (massa 13.12)');
  const { seriesId } = await readJson<{ seriesId: string | null }>(anchorRes);
  if (!seriesId) throw new Error('massa 13.12: o aceite recorrente não devolveu a série');
  const seriesRes = await lot.api.get(`/api/event-series/${seriesId}`);
  await assertOk(seriesRes, 'GET da série (massa 13.12)');
  const { occurrences } = await readJson<{ occurrences: Array<{ eventId: string; eventDate: string }> }>(seriesRes);
  const ordered = [...occurrences].sort((a, b) => a.eventDate.localeCompare(b.eventDate));
  if (ordered.length < 2) throw new Error('massa 13.12: a série não tem duas ocorrências');
  return [ordered[0]!.eventId, ordered[1]!.eventId];
}

/**
 * Etapa 305 (fluxo 13.12) — o dia da festa e depois, com líder e apoio do
 * Portal em todas: a Festa 1 iniciada pelo gestor, com duas principais (a
 * primeira fixada), uma reserva e a brincadeira livre; a Festa 2 encerrada há
 * 2 dias, com uma troca feita no dia; a Festa 3 encerrada há 9 dias, já
 * avaliada (o prazo de 7 dias passou); e três séries de duas ocorrências: na
 * A a primeira tem o repertório definido e a segunda já tem uma das
 * brincadeiras (o líder copia); na B a primeira tem o repertório definido e a
 * segunda está vazia (o apoio copia como sugestão); na C a primeira não tem
 * repertório.
 */
async function repertoireOnTheDay(lot: Lot): Promise<void> {
  const [cs, team, bank, slot] = [await clients(lot), await collaborators(lot), await games(lot), await repertoireSlot(lot)];
  const venues = lot.rng.take(VENUES, 6);
  const leader = team[0]!;
  const helper = team[1]!;
  const staffNote = ` · líder ${leader.name}, apoio ${helper.name}`;

  async function party(label: string, dayOffset: number, i: number): Promise<string> {
    const date = lot.freeDay(dayPlus(dayOffset));
    const accepted = await setupAcceptedEvent(lot.api, {
      clientId: cs[i % cs.length]!.id,
      activityIds: [slot.id],
      budget: { eventDate: date, childrenCount: 12, eventLocation: venues[i]! },
    });
    await apiAssignCollaborator(lot.api, accepted.eventId, leader.id, { isLeader: true });
    await apiAssignCollaborator(lot.api, accepted.eventId, helper.id);
    lot.note(label, `Cliente ${cs[i % cs.length]!.name} · ${brDate(date)} · ${venues[i]!} · bloco ${slot.name} (40 min)${staffNote}`);
    return accepted.eventId;
  }

  async function fullRepertoire(eventId: string, label: string): Promise<{ mainId: string; reserveId: string }> {
    const mainId = await addDefinedItem(lot, eventId, slot.id, { gameId: bank[0]!.id, role: 'Main' }, `incluir ${bank[0]!.name} na ${label}`);
    await addDefinedItem(lot, eventId, slot.id, { gameId: bank[1]!.id, role: 'Main' }, `incluir ${bank[1]!.name} na ${label}`);
    const reserveId = await addDefinedItem(lot, eventId, slot.id, { gameId: bank[2]!.id, role: 'Reserve' }, `incluir a reserva ${bank[2]!.name} na ${label}`);
    return { mainId, reserveId };
  }

  // Festa 1 — em andamento: a primeira principal fixada (a equipe não a troca).
  const first = await party('No dia: Festa 1 (em andamento)', 3, 0);
  const firstItems = await fullRepertoire(first, 'Festa 1');
  await addDefinedItem(lot, first, slot.id, { role: 'Main' }, `incluir ${FREE_GAME.title} na Festa 1`);
  await assertOk(await lot.api.post(`/api/events/${first}/repertoire/items/${firstItems.mainId}/pin`), 'fixar a primeira principal da Festa 1');
  await startParty(lot, first, leader.id);
  lot.note(
    'No dia: Festa 1: repertório',
    `Iniciada pelo gestor · principais ${bank[0]!.name} (fixada) e ${bank[1]!.name}, reserva ${bank[2]!.name}, e ${FREE_GAME.title} (livre, com "Envelopes de pista"): troque ${bank[1]!.name} pela reserva e promova a livre ao banco`,
  );

  // Festa 2 — encerrada há 2 dias, com a reserva que entrou no lugar da primeira principal.
  const second = await party('No dia: Festa 2 (encerrada há 2 dias)', 4, 1);
  const secondItems = await fullRepertoire(second, 'Festa 2');
  await startParty(lot, second, leader.id);
  await assertOk(
    await lot.api.post(`/api/events/${second}/repertoire/items/${secondItems.mainId}/swap`, { data: { reserveItemId: secondItems.reserveId } }),
    'trocar pela reserva na Festa 2',
  );
  await completePartyDaysAgo(lot, second, 2);
  lot.note('No dia: Festa 2: repertório', `${bank[2]!.name} entrou no lugar de ${bank[0]!.name} no dia; ${bank[1]!.name} sem avaliação: avalie até 5 dias a partir de hoje`);

  // Festa 3 — encerrada há 9 dias, já avaliada: só leitura.
  const third = await party('No dia: Festa 3 (encerrada há 9 dias)', 5, 2);
  const thirdItems = await fullRepertoire(third, 'Festa 3');
  await startParty(lot, third, leader.id);
  await apiCompleteEvent(lot.api, third);
  await assertOk(
    await lot.api.post(`/api/events/${third}/repertoire/items/${thirdItems.mainId}/outcome`, { data: { outcome: 'Played', rating: 'Up' } }),
    'avaliar a primeira principal da Festa 3',
  );
  execSql(`UPDATE "Events" SET "CompletedAt" = "CompletedAt" - interval '9 days' WHERE "Id" = '${third.replace(/'/g, "''")}';`);
  lot.note('No dia: Festa 3: repertório', `${bank[0]!.name} avaliada como "Jogada" e positiva; o prazo de 7 dias passou: a avaliação fica só leitura`);

  // Séries — a segunda ocorrência copia da primeira.
  const series = [
    { key: 'A', offset: 30, i: 3, defined: true, presentInSecond: true, who: `o líder ${leader.name} copia (entram definidas; ${bank[1]!.name} já está e é pulada)` },
    { key: 'B', offset: 60, i: 4, defined: true, presentInSecond: false, who: `o apoio ${helper.name} copia (entram como sugestões)` },
    { key: 'C', offset: 90, i: 5, defined: false, presentInSecond: false, who: 'a primeira não tem repertório: a cópia é recusada' },
  ];
  for (const s of series) {
    const anchor = lot.freeDay(dayPlus(s.offset));
    const [previous, next] = await seriesWithSlot(lot, slot.id, cs[s.i % cs.length]!.id, anchor, venues[s.i]!);
    if (s.defined) await fullRepertoire(previous, `série ${s.key}, 1ª ocorrência`);
    await apiAssignCollaborator(lot.api, next, leader.id, { isLeader: true });
    await apiAssignCollaborator(lot.api, next, helper.id);
    if (s.presentInSecond) {
      await addDefinedItem(lot, next, slot.id, { gameId: bank[1]!.id, role: 'Main' }, `incluir ${bank[1]!.name} na série ${s.key}, 2ª ocorrência`);
    }
    lot.note(
      `No dia: Série ${s.key}`,
      `2 festas semanais a partir de ${brDate(anchor)} com o bloco ${slot.name}; 1ª ${s.defined ? `com ${bank[0]!.name} e ${bank[1]!.name} definidas e a reserva ${bank[2]!.name}` : 'sem repertório'}; 2ª com${staffNote}: ${s.who}`,
    );
  }
}

// ───────────── Etapa 426 (fluxo 13.18) — a promoção no fim da festa ─────────────

/** As duas promoções do 13.18. Com 10 dias de espera, a rodada da manhã não emite antes do teste. */
async function endOfPartyPromotions(lot: Lot): Promise<void> {
  const base = {
    benefit: { type: 'FixedAmount', amount: 100 },
    maxPerClient: 10,
    validFrom: dayPlus(-60),
    validUntil: null,
    slotsTotal: null,
    activate: true,
  };
  await createPromotion(lot, {
    ...base,
    name: 'Cupom de volta',
    publicTitle: 'Desconto na sua próxima festa',
    kind: 'PostEventReturn',
    rule: { issueAfterDays: 10, autoIssue: true },
    detail: '"Volte sempre" automática, R$ 100,00',
  });
  await createPromotion(lot, {
    ...base,
    name: 'Poste e ganhe cupom',
    publicTitle: 'Poste a sua festa e ganhe',
    kind: 'SocialPost',
    rule: { requiredHandle: 'suaempresa', requiredHashtag: 'festafeliz', acceptStory: true, acceptFeed: true, submissionWindowDays: 30 },
    detail: '"Postou, ganhou", R$ 100,00 em cupom · 30 dias para enviar o post',
  });
}

/**
 * As 6 festas do 13.18. As realizadas nascem no futuro, cada uma num dia, para a equipe ser
 * escalada sem conflito, e só depois a data e a conclusão são movidas para ontem.
 */
async function endOfPartyParties(lot: Lot): Promise<void> {
  const [first, second, third] = await clients(lot);
  const [leader, pending, outsider] = await collaborators(lot);
  const [salon] = await partners(lot);

  let number = 0;
  const note = (eventId: string, clientName: string, state: string): void =>
    lot.note(`Fim da festa: Festa ${++number} (${state})`, `Cliente ${clientName} · endereço no Portal /portal/events/${eventId}`);
  const futureDay = (): string => lot.freeDay(dayPlus(20));
  const staffedYesterday = async (eventId: string): Promise<void> => {
    await apiAssignCollaborator(lot.api, eventId, leader!.id, { isLeader: true });
    await apiConfirmCollaborator(lot.api, eventId, leader!.id);
    completeDaysAgo(eventId, 1);
  };

  const today = await partyWithInstallments(lot, first!.id, { budget: { eventDate: tenantDayPlus(0) } });
  await apiAssignCollaborator(lot.api, today, leader!.id, { isLeader: true });
  await startParty(lot, today, leader!.id);
  note(today, first!.name, `hoje, em andamento, líder ${leader!.name}`);

  for (const client of [second!, third!]) {
    const eventId = await partyWithInstallments(lot, client.id, { budget: { eventDate: futureDay() } });
    await staffedYesterday(eventId);
    note(eventId, client.name, `realizada ontem, líder ${leader!.name}`);
  }

  const unanswered = await partyWithInstallments(lot, first!.id, { budget: { eventDate: futureDay() } });
  await apiAssignCollaborator(lot.api, unanswered, pending!.id);
  completeDaysAgo(unanswered, 1);
  note(unanswered, first!.name, `realizada ontem, ${pending!.name} escalado e sem responder`);

  const community = await setupCommunityEvent(lot.api, { eventDate: futureDay() });
  await staffedYesterday(community.eventId);
  note(community.eventId, 'que começa com "Escola"', `comunitária, realizada ontem, líder ${leader!.name}`);

  const partnerParty = await partyWithInstallments(lot, salon!.id, {
    budget: { eventDate: futureDay(), partnerSale: { endCustomerName: 'Família da festa' } },
  });
  await staffedYesterday(partnerParty);
  note(partnerParty, salon!.name, `vendida por parceiro, realizada ontem, líder ${leader!.name}`);

  lot.note('Fim da festa: colaborador fora de todas as festas', outsider!.name);
}

export const portalSeeds: FlowSeed[] = [
  {
    flow: '13',
    summary: '3 colaboradores com acesso ao Portal (login e senha) e 3 festas em que eles estão escalados, aguardando confirmação.',
    run: noteStaffedWithPortal,
  },
  {
    flow: '13.2',
    summary: '3 colaboradores com acesso ao Portal, cada um escalado em festas diferentes, para conferir que um não vê a festa nem os dados do outro.',
    run: noteStaffedWithPortal,
  },
  {
    flow: '13.3',
    summary: '3 colaboradores com acesso ao Portal e 3 festas aguardando a resposta deles, para confirmar, recusar e declarar indisponibilidade.',
    run: noteStaffedWithPortal,
  },
  {
    flow: '13.4',
    summary: '3 colaboradores com acesso ao Portal, cada um já com uma habilidade do catálogo, para ver e pedir habilidades.',
    run: async (lot) => {
      await noteSkills(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '13.5',
    summary: '3 festas ao ar livre marcadas para amanhã (dia de chuva no clima de teste) e 3 colaboradores com acesso ao Portal, para acompanhar o plano B pelo Portal.',
    run: async (lot) => {
      (await rainParties(lot)).forEach((p, i) => lot.note(`Festa ao ar livre ${i + 1}`, `Cliente ${p.clientName} · amanhã, 14:00 às 18:00`));
      await notePortalUsers(lot);
    },
  },
  {
    flow: '13.6',
    summary: '3 colaboradores ativos com acesso ao Portal e 3 festas em que estão escalados, para desligar um colaborador e conferir o que acontece com o acesso e com a escala.',
    run: async (lot) => {
      await noteStaffedWithPortal(lot);
      await noteCollaborators(lot);
    },
  },
  {
    flow: '13.10',
    summary: '3 festas de hoje numa empresa com o checkout ligado, cada uma levando um produto retornável e um brinquedo locado com regra de checkout, e em cada festa 4 colaboradores com acesso ao Portal: o líder e um colega confirmados, um escalado que ainda não respondeu e um que recusou.',
    run: noteTodayCheckoutParties,
  },
  {
    flow: '13.11',
    summary: '3 festas com o bloco "Brincadeiras dirigidas" e líder e apoio escalados (aguardando confirmação), a primeira amanhã e de um tipo de evento com modelo de repertório, as outras duas nos próximos 6 dias com o repertório vazio; uma festa sem bloco, uma por pacote, as 3 brincadeiras ativas do banco e o acesso ao Portal de cada colaborador.',
    run: async (lot) => {
      await repertoireParties(lot, { prefix: 'Portal: ', dayOffsets: [1, 5, 6, 40, 47] });
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '13.12',
    summary: '3 festas com o bloco "Brincadeiras dirigidas", duas principais, uma reserva e líder e apoio com acesso ao Portal: a primeira iniciada (em andamento), com uma principal fixada e uma brincadeira livre; a segunda encerrada há 2 dias, com a reserva que entrou no lugar de uma principal; a terceira encerrada há 9 dias e já avaliada; mais 3 séries de duas festas semanais (na primeira, a 1ª festa definida e a 2ª com uma das brincadeiras; na segunda, a 2ª vazia; na terceira, a 1ª sem repertório), as 3 brincadeiras do banco e um usuário de cada perfil (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await repertoireOnTheDay(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '13.18',
    summary: 'a empresa com endereço público definido; 2 promoções ativas de R$ 100,00: "Cupom de volta", "Volte sempre" automática, e "Poste e ganhe cupom", "Postou, ganhou"; 6 festas: a 1 de hoje, em andamento, e as outras realizadas ontem: a 2 e a 3 com o mesmo líder da 1, a 4 com um colaborador que ainda não respondeu à escala, a 5 comunitária e a 6 vendida por parceiro; e 3 colaboradores com acesso ao Portal: o líder, o que não respondeu e um que não está em nenhuma dessas festas.',
    run: async (lot) => {
      noteCompany(lot);
      lot.note('Endereço público da empresa', (await publicAddress(lot)).subdomain!);
      await endOfPartyPromotions(lot);
      await endOfPartyParties(lot);
      await notePortalUsers(lot);
    },
  },
];

/** Usado pelos fluxos completos de preparação de material pelo Portal. */
export async function noteChecklistWithPortal(lot: Lot): Promise<void> {
  const events = await checklistEvents(lot);
  const staff = await staffEvents(lot, events);
  noteEvents(lot, 'com material e equipe', events, (_, i) => `material: ${events[i]!.productName} · ${staff[i]}`);
  await notePortalUsers(lot);
}
