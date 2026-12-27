import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiStartEvent,
} from '../../helpers/api-event-flow';
import { apiCreateActivity, apiCreateCollaborator, apiSetSettingParameter } from '../../helpers/api-entities';
import { execSql, seedCollaboratorPortalUserDirect } from '../../helpers/db-helper';
import { apiEnableCollaboratorAssistant } from '../../helpers/event-history';
import { apiReviewEventInfo } from '../../helpers/event-info-review';
import { apiPatchFormData, apiTriggerDailyJob, tenantDayPlus } from '../../helpers/rain-plan';
import { apiCreateEquipmentUnitBatch, apiCreateRental, putRentalLogistics } from '../../helpers/rental-preparation';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import {
  acceptedEvents,
  acceptedEventsAt,
  checklistEvents,
  clients,
  collaborators,
  feature,
  noteEvents,
  rainParties,
  RECORDS_PER_FLOW,
  SeededEvent,
  staffEvents,
  superAdminLogin,
  whatsappChannel,
} from '../lib/builders';
import { CHECKOUT_MANDATORY_ITEM, PORTAL_CHECKOUT_RULE_TITLE, todayCheckoutParties } from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCollaborators, notePortalUsers, noteRoleUsers, noteSkills } from '../lib/notes';
import { brDate, dayPlus, randomPeople, VENUES } from '../lib/random';
import { createReturnCheckProduct, createReturnCheckType, takeRentalToUse } from '../lib/return-check';
import { games, noteGames, repertoireSlot } from './02-catalog';
import { createClientRequest, portalSession, repertoireParties } from './06-events';
import { dayOfWeekName } from './09-contracts';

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

/**
 * Etapa 535 (fluxo 13.13): a Festa 1 com o líder confirmado e o apoio só
 * convidado, a cor da roupa, o recreador que o cliente não quer e um pedido que
 * a equipe não vê; a Festa 2 com os dois confirmados, que já conferiram; a Festa
 * 3 é hoje, com 7 pedidos que a equipe vê, e o apoio recusou.
 */
async function clientRequestParties(lot: Lot): Promise<void> {
  const [leader, helper, third] = await collaborators(lot);
  // As duas primeiras próximas: o assistente do WhatsApp só alcança 14 dias à frente.
  const events = await acceptedEventsAt(lot, [
    { date: dayPlus(6) },
    { date: dayPlus(9) },
    // Depois das festas de hoje do 6.29, que usa o mesmo lider: os dois cabem no mesmo lote.
    { date: tenantDayPlus(0), startTime: '18:00', endTime: '21:00', fixedDate: true },
  ]);
  const [invited, reviewed, today] = events as [SeededEvent, SeededEvent, SeededEvent];

  const typesRes = await lot.api.get('/api/client-request-types');
  await assertOk(typesRes, 'GET tipos de pedido (massa 13.13)');
  const types = await readJson<{ id: string; name: string }[]>(typesRes);
  const add = (eventId: string, typeName: string, content: Parameters<typeof createClientRequest>[3]) =>
    createClientRequest(lot, eventId, types.find((t) => t.name === typeName)!.id, content);

  for (const e of [invited, reviewed]) {
    await add(e.id, 'Cor da roupa da equipe', { selectedOptions: ['Azul'], strength: 'Mandatory', visibleToTeam: true });
  }
  await add(invited.id, 'Recreador que o cliente não quer', { targetCollaboratorId: third!.id });
  await add(invited.id, 'Fotos das crianças', { selectedOptions: ['Não fotografar'] });
  const todayRequests: Array<[string, { selectedOptions?: string[]; description?: string; strength?: string }]> = [
    ['Brincadeira pedida', { description: 'Caça ao tesouro com pistas espalhadas pelo salão e pelo jardim da casa' }],
    ['Cor da roupa da equipe', { selectedOptions: ['Azul'], strength: 'Mandatory' }],
    ['Fantasia da equipe', { description: 'Capa de super-herói' }],
    ['Personagem', { description: 'Palhaço' }],
    ['Idioma da festa', { selectedOptions: ['Bilíngue'], strength: 'Mandatory' }],
    ['Fotos das crianças', { selectedOptions: ['Não fotografar'], strength: 'Mandatory' }],
    ['Doces e comida', { selectedOptions: ['Não oferecer doces'] }],
  ];
  for (const [typeName, content] of todayRequests) {
    await add(today.id, typeName, { ...content, visibleToTeam: true });
  }

  for (const e of events) {
    await apiAssignCollaborator(lot.api, e.id, leader!.id, { isLeader: true, overrideReason: 'Massa de teste' });
    await apiConfirmCollaborator(lot.api, e.id, leader!.id);
    await apiAssignCollaborator(lot.api, e.id, helper!.id, { overrideReason: 'Massa de teste' });
  }
  await apiConfirmCollaborator(lot.api, reviewed.id, helper!.id);
  await assertOk(
    await lot.api.post(`/api/events/${today.id}/collaborators/${helper!.id}/decline`, {
      data: { reason: 'Não vou conseguir ir (massa de teste)' },
    }),
    'recusar a escala do apoio na Festa 3',
  );

  // A conferência guarda os pedidos do momento: só depois de todos registrados.
  for (const person of [leader!, helper!]) {
    const portal = await portalSession(lot, person.id);
    try {
      await apiReviewEventInfo(portal, reviewed.id);
    } finally {
      await portal.dispose();
    }
  }

  const states = [
    `"Cor da roupa da equipe: Azul", o cliente não quer ${third!.name}, e "Fotos das crianças" só para o gestor · líder ${leader!.name}, confirmado · ${helper!.name} convidado, sem responder`,
    `"Cor da roupa da equipe: Azul" · líder ${leader!.name} e ${helper!.name} confirmados, os dois já conferiram a festa`,
    `hoje, com 7 pedidos que a equipe vê · líder ${leader!.name}, confirmado · ${helper!.name} recusou`,
  ];
  noteEvents(lot, 'pedidos do cliente no Portal', events, (_, i) => states[i]!);
}

/**
 * Etapa 543 (fluxo 13.14): quatro festas de AMANHÃ e o ciclo diário já rodado. O
 * colaborador 1 está confirmado na Festa 1 (só pedido) e na 2 (só saúde), e
 * escreveu para a empresa hoje: a janela de 24 h aberta leva o aviso também ao
 * WhatsApp. O 2 está só convidado na Festa 1. O 3 está confirmado na Festa 3 (só
 * pedido de Equipe) e na 4 (7 pedidos, um marcado como não atendido), sem
 * conversa: recebe só o sino.
 */
async function eveReminderParties(lot: Lot): Promise<void> {
  const [first, second, third] = await collaborators(lot);
  await notePortalUsers(lot);
  const morning = { date: tenantDayPlus(1), startTime: '08:00', endTime: '10:00', fixedDate: true };
  const evening = { ...morning, startTime: '19:00', endTime: '21:00' };
  const events = await acceptedEventsAt(lot, [morning, evening, morning, evening]);
  const [color, health, teamOnly, many] = events as [SeededEvent, SeededEvent, SeededEvent, SeededEvent];

  const typesRes = await lot.api.get('/api/client-request-types');
  await assertOk(typesRes, 'GET tipos de pedido (massa 13.14)');
  const types = await readJson<{ id: string; name: string }[]>(typesRes);
  const add = (eventId: string, typeName: string, content: Parameters<typeof createClientRequest>[3]) =>
    createClientRequest(lot, eventId, types.find((t) => t.name === typeName)!.id, content);

  await add(color.id, 'Cor da roupa da equipe', { selectedOptions: ['Azul'], visibleToTeam: true });
  await apiPatchFormData(lot.api, health.id, {
    safetyItems: [{ kind: 'Allergy', description: 'amendoim', childName: 'Ana' }],
  });
  await add(teamOnly.id, 'Recreador que o cliente não quer', { targetCollaboratorId: second!.id });
  await add(many.id, 'Brincadeira pedida', { description: 'Caça ao tesouro com pistas espalhadas pelo salão e pelo jardim da casa', visibleToTeam: true });
  await add(many.id, 'Cor da roupa da equipe', { selectedOptions: ['Azul'], visibleToTeam: true });
  await add(many.id, 'Fantasia da equipe', { description: 'Capa de super-herói', visibleToTeam: true });
  await add(many.id, 'Personagem', { description: 'Palhaço', visibleToTeam: true });
  await add(many.id, 'Idioma da festa', { selectedOptions: ['Bilíngue'], visibleToTeam: true });
  await add(many.id, 'Fotos das crianças', { selectedOptions: ['Não fotografar'], visibleToTeam: true });
  await add(many.id, 'Doces e comida', { selectedOptions: ['Não oferecer doces'], visibleToTeam: true });

  const requestsRes = await lot.api.get(`/api/events/${many.id}/client-requests`);
  await assertOk(requestsRes, 'GET pedidos da Festa 4 (massa 13.14)');
  const { items } = await readJson<{ items: { id: string; typeName: string }[] }>(requestsRes);
  const costume = items.find((r) => r.typeName === 'Fantasia da equipe')!;
  await assertOk(
    await lot.api.post(`/api/events/${many.id}/client-requests/${costume.id}/outcome`, {
      data: { outcome: 'NotMet', reason: 'a capa não chegou' },
    }),
    'marcar a fantasia como não atendida na Festa 4',
  );

  // Por último: com o canal ligado antes, cada aceite acima mandaria mensagem ao cliente.
  const phoneNumberId = await whatsappChannel(lot);
  // Sem o WhatsApp de mentira (só a stack do e2e o traz), a carga segue e o aviso sai só no sino.
  const windowOpen = await receiveInbound(phoneNumberId, toE164Br(first!.phone), 'Oi, sou da equipe').then(
    () => true,
    () => false,
  );

  // Confirma só agora: o ciclo automático que caísse no meio da carga avisaria antes do WhatsApp.
  // A justificativa cobre a mesma pessoa em festas de outros fluxos do lote no mesmo dia.
  const staff = [
    { event: color, person: first!, confirmed: true },
    { event: color, person: second!, confirmed: false },
    { event: health, person: first!, confirmed: true },
    { event: teamOnly, person: third!, confirmed: true },
    { event: many, person: third!, confirmed: true },
  ];
  for (const s of staff) {
    await apiAssignCollaborator(lot.api, s.event.id, s.person.id, { overrideReason: 'Massa de teste' });
    if (s.confirmed) await apiConfirmCollaborator(lot.api, s.event.id, s.person.id);
  }
  await apiTriggerDailyJob(lot.api);

  const states = [
    `amanhã, 08:00 · "Cor da roupa da equipe: Azul" · ${first!.name} confirmado · ${second!.name} convidado, sem responder`,
    `amanhã, 19:00 · sem pedido, com "Alergia: amendoim (Ana)" · ${first!.name} confirmado`,
    `amanhã, 08:00 · só o pedido de Equipe "Recreador que o cliente não quer" (${second!.name}) · ${third!.name} confirmado`,
    `amanhã, 19:00 · 7 pedidos que a equipe vê, com "Fantasia da equipe" marcada como não atendida · ${third!.name} confirmado`,
  ];
  noteEvents(lot, 'lembrete da véspera', events, (_, i) => states[i]!);
  lot.note(
    'WhatsApp da empresa',
    windowOpen
      ? `número de teste ${phoneNumberId} · ${first!.name} escreveu para a empresa hoje (o aviso sai também no WhatsApp) · ${third!.name} não escreveu (só o sino)`
      : `número de teste ${phoneNumberId} · WhatsApp de mentira fora do ar: ninguém escreveu para a empresa, e o aviso saiu só no sino`,
  );
}

/**
 * Etapa 391 (13.15): a conferência da volta feita pela equipe, com colaboradores
 * próprios do fluxo, para a escala não cruzar com a de outro do mesmo lote.
 *
 * [NOTA] A conferência abre sozinha depois do horário, e o roteiro começa em
 * "Iniciar conferência": por isso a retirada é às 23:00 de hoje e o atraso da
 * festa vai a 720 min, o mesmo valor do FC-44 (a primeira só abriria às 00:00).
 */
async function noteReturnChecksOnPortal(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  await feature(lot, 'feature_stock');
  await apiSetSettingParameter(lot.api, 'EVENT_RETURN_CHECK_LAG_MINUTES', 720);
  const cs = await clients(lot);
  const today = tenantDayPlus(0);

  const roles = [
    'motorista da retirada e líder das festas',
    'ajudante da retirada e colega confirmado nas festas',
    'fora da retirada e sem responder a escala das festas',
  ];
  const team: Array<{ id: string; name: string }> = [];
  for (const [i, person] of randomPeople(lot.rng, lot.id, roles.length, 'volta').entries()) {
    const { id } = await apiCreateCollaborator(lot.api, { name: person.name, email: person.email, phone: person.phone });
    const user = seedCollaboratorPortalUserDirect({
      tenantId: lot.company.tenantId,
      collaboratorId: id,
      emailPrefix: `portal.${lot.id}`,
    });
    lot.addLogin({
      role: `Portal do colaborador: ${person.name} (Colaborador ${i + 1} da volta: ${roles[i]})`,
      url: `${lot.frontUrl}/auth/login`,
      email: user.email,
      password: user.password,
      note: 'cai direto no Portal',
    });
    lot.note(`Colaborador ${i + 1} da volta`, `${person.name} · ${roles[i]}`);
    team.push({ id, name: person.name });
  }
  const [leader, helper, invited] = [team[0]!, team[1]!, team[2]!];

  const chairName = `Cadeirinha do Portal ${lot.id}`;
  const bouncerName = `Pula-pula do Portal ${lot.id}`;
  const chairType = await createReturnCheckType(lot, {
    name: chairName,
    code: 'CPO',
    category: 'Furniture',
    steps: [
      { title: 'Assento e encosto sem rachadura', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' },
      { title: 'Limpa antes de empilhar', category: 'Cleaning', isMandatory: false, requiresPhoto: false, failAction: 'RequireCleaning' },
    ],
  });
  const bouncerType = await createReturnCheckType(lot, {
    name: bouncerName,
    code: 'PPO',
    category: 'Inflatable',
    stakes: 8,
    steps: [
      { title: 'Lona seca antes de dobrar', category: 'Cleaning', isMandatory: true, requiresPhoto: false, failAction: 'RequireCleaning' },
      { title: 'Fotografar a lona aberta', category: 'Safety', isMandatory: true, requiresPhoto: true, failAction: 'OpenDamage' },
    ],
  });
  const perRental = 4;
  const chairs = await apiCreateEquipmentUnitBatch(lot.api, {
    equipmentTypeId: chairType,
    quantity: perRental * RECORDS_PER_FLOW,
    assetCodePrefix: 'CPO-',
  });
  const bouncers = await apiCreateEquipmentUnitBatch(lot.api, {
    equipmentTypeId: bouncerType,
    quantity: RECORDS_PER_FLOW,
    assetCodePrefix: 'PPO-',
  });
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const client = cs[i]!;
    const mine = chairs.slice(i * perRental, (i + 1) * perRental);
    const bouncer = bouncers[i]!;
    const rental = await apiCreateRental(lot.api, {
      clientId: client.id,
      deliveryDate: tenantDayPlus(-1),
      unitIds: [...mine.map((u) => u.id), bouncer.id],
      pickupDate: today,
      pickupTime: '23:00:00',
    });
    await assertOk(
      await putRentalLogistics(lot.api, rental.id, [
        {
          kind: 'Pickup',
          crew: [{ collaboratorId: leader.id, isDriver: true }, { collaboratorId: helper.id }],
        },
      ]),
      'equipe da retirada',
    );
    await takeRentalToUse(lot, rental.id);
    lot.note(
      `Locação ${i + 1} (em uso)`,
      `${rental.rentalNumber} · 4 cadeirinhas (${mine[0]!.assetCode} a ${mine[perRental - 1]!.assetCode}) e o pula-pula ${bouncer.assetCode} · cliente ${client.name} · retirada hoje às 23:00 · conferência por iniciar`,
    );
  }

  const costumeName = `Fantasia do Portal ${lot.id}`;
  const tunnelName = `Túnel do Portal ${lot.id}`;
  const costume = await createReturnCheckProduct(lot, {
    name: costumeName,
    unit: 'un',
    unitCost: 25,
    stock: 40,
    steps: [{ title: 'Costura e botões inteiros', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
  });
  const tunnel = await createReturnCheckProduct(lot, {
    name: tunnelName,
    unit: 'un',
    unitCost: 80,
    stock: 10,
    steps: [{ title: 'Tecido sem rasgo', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
  });
  const activity = await apiCreateActivity(lot.api, {
    name: `Teatro do Portal ${lot.id}`,
    activityProducts: [costume, tunnel].map((productId) => ({ productId, qtyPerChild: 1, isChecklistOnly: true })),
  });
  // Três horas entre uma e outra: o líder é o mesmo, e a escala mede o deslocamento.
  for (const [i, hour] of [10, 15, 20].entries()) {
    const client = cs[i]!;
    const venue = `Salão do Portal ${i + 1} ${lot.id}`;
    const { eventId } = await setupAcceptedEvent(lot.api, {
      clientId: client.id,
      activityIds: [activity.id],
      budget: { eventDate: today, startTime: `${hour}:00`, endTime: `${hour + 2}:00`, childrenCount: 12, eventLocation: venue },
    });
    await assertOk(
      await lot.api.post(`/api/events/${eventId}/material-checklist/items`, {
        data: { activityId: activity.id, title: costumeName, quantity: 12, unit: 'un', productId: costume },
      }),
      'item extra do material',
    );
    for (const member of [leader, helper, invited]) {
      await apiAssignCollaborator(lot.api, eventId, member.id, {
        isLeader: member === leader,
        overrideReason: 'Massa da conferência da volta no Portal',
      });
      if (member !== invited) await apiConfirmCollaborator(lot.api, eventId, member.id);
    }
    await apiStartEvent(lot.api, eventId);
    if (i > 0) await apiCompleteEvent(lot.api, eventId);
    lot.note(
      `Festa ${i + 1} (hoje, ${i > 0 ? 'encerrada' : 'em andamento'})`,
      `${venue} · cliente ${client.name} · ${hour}:00 às ${hour + 2}:00 · leva 12 ${costumeName} e ${tunnelName} (sem quantidade) · conferência por iniciar`,
    );
  }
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
    flow: '13.13',
    summary: '3 festas aceitas com pedidos do cliente: a primeira nos próximos dias, com a cor da roupa da equipe, o recreador que o cliente não quer e um pedido que a equipe não vê, o líder confirmado e o apoio convidado, sem responder; a segunda também próxima, com a cor da roupa, líder e apoio confirmados e a festa já conferida pelos dois; a terceira hoje, com 7 pedidos que a equipe vê, o líder confirmado e o apoio que recusou; o acesso ao Portal de cada colaborador e o assistente do WhatsApp ligado (número de teste).',
    run: async (lot) => {
      await clientRequestParties(lot);
      await noteCollaborators(lot);
      await notePortalUsers(lot);
      // Por último: com o canal ligado antes, cada aceite acima mandaria mensagem ao cliente.
      const phoneNumberId = await whatsappChannel(lot);
      await apiEnableCollaboratorAssistant(lot.api);
      lot.note('WhatsApp da empresa', `número de teste ${phoneNumberId}, com o assistente do colaborador ligado, sem pedir vínculo do telefone`);
    },
  },
  {
    flow: '13.14',
    summary: '4 festas de amanhã e o ciclo diário de avisos já rodado: a primeira (08:00) com a cor da roupa da equipe, o Colaborador 1 confirmado e o 2 só convidado; a segunda (19:00) só com uma alergia e o Colaborador 1 confirmado; a terceira (08:00) só com um pedido de Equipe e a quarta (19:00) com 7 pedidos que a equipe vê, um deles marcado como não atendido, as duas com o Colaborador 3 confirmado; o acesso ao Portal de cada colaborador, o do Super Admin e o WhatsApp da empresa conectado (número de teste), em que só o Colaborador 1 escreveu hoje.',
    run: async (lot) => {
      await eveReminderParties(lot);
      await noteCollaborators(lot);
      superAdminLogin(lot);
    },
  },
  {
    flow: '13.15',
    summary: 'Locação de equipamentos e estoque ligados; três locações em uso, entregues ontem e com a retirada hoje às 23:00, cada uma com 4 cadeirinhas e um pula-pula (8 estacas contadas e um passo com foto), com o Colaborador 1 de motorista e o 2 de ajudante na retirada; três festas de hoje com uma fantasia (12 un) e um túnel (sem quantidade) que se conferem na volta, a 1 em andamento e as 2 e 3 encerradas, todas com o Colaborador 1 de líder, o 2 confirmado e o 3 sem responder a escala; e o acesso ao Portal dos três. Nenhuma conferência iniciada.',
    run: noteReturnChecksOnPortal,
  },
];

/** Usado pelos fluxos completos de preparação de material pelo Portal. */
export async function noteChecklistWithPortal(lot: Lot): Promise<void> {
  const events = await checklistEvents(lot);
  const staff = await staffEvents(lot, events);
  noteEvents(lot, 'com material e equipe', events, (_, i) => `material: ${events[i]!.productName} · ${staff[i]}`);
  await notePortalUsers(lot);
}
