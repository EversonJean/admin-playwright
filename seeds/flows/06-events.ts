import { APIRequestContext } from '@playwright/test';

import { createApiContext, createBearerApiContext, loginViaApi } from '../../helpers/api-client';
import { apiCreateEventCategory, apiCreateProduct, apiSetAiFeature } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator, apiStartEvent } from '../../helpers/api-event-flow';
import { completeEventInThePastDirect } from '../../helpers/db-helper';
import { apiCancelEvent, apiEnableCollaboratorAssistant } from '../../helpers/event-history';
import { apiReviewEventInfo } from '../../helpers/event-info-review';
import { apiPatchFormData, apiPutRainPlan, apiSetOpenAirVenue, apiSetShelteredVenue, apiTriggerDailyJob, tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  acceptedEventsAt,
  activities,
  CATEGORY_TASKS,
  checklistEvents,
  clients,
  collaborators,
  communityEvents,
  draftBudgets,
  draftContracts,
  eventCategories,
  feature,
  formLinks,
  Named,
  noteBudgets,
  noteEvents,
  operationalEvents,
  packages,
  portalUsers,
  publicEvents,
  rainParties,
  reservedRentals,
  SeededEvent,
  sentBudgets,
  splitInThree,
  staffEvents,
  taskCategory,
  taskEvents,
  whatsappChannel,
} from '../lib/builders';
import {
  aiCheckoutParties,
  CHECKOUT_AI_SUGGESTIONS,
  CHECKOUT_MANDATORY_ITEM,
  CHECKOUT_REUSABLE_PRODUCTS,
  CHECKOUT_RULE_TITLE,
  checkoutParties,
  checkoutPost,
  checkoutReusableProducts,
  openCheckout,
} from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCollaborators, noteNamed, notePortalUsers, noteRoleUsers, noteSkills } from '../lib/notes';
import { brDate, dayPlus, VENUES } from '../lib/random';
import { games, noteGames, repertoireSlot, SeededGame } from './02-catalog';

/**
 * Tipo de evento com modelo de repertório (PUT de estado completo): duas
 * brincadeiras no bloco, a primeira fixada, e uma reserva sem bloco (cai no
 * primeiro bloco da festa).
 */
function categoryWithRepertoireTemplate(lot: Lot, slot: Named, bank: SeededGame[]): Promise<Named> {
  // Etapa 301: cadastro, um por lote (`lot.once`), para o 6.22, o 6.23 e o
  // 13.11 carregados juntos não repetirem o nome do tipo de evento.
  return lot.once('repertoireTemplateCategory', async () => {
    const name = `Aniversário com repertório ${lot.id}`;
    const category = await apiCreateEventCategory(lot.api, { group: 'Festa', name });
    const res = await lot.api.put(`/api/event-categories/${category.id}/repertoire-template`, {
      data: {
        editMode: 'Open',
        acceptsSuggestions: true,
        items: [
          { gameId: bank[0]!.id, slotActivityId: slot.id, role: 'Main', isPinned: true },
          { gameId: bank[1]!.id, slotActivityId: slot.id, role: 'Main', isPinned: false },
          { gameId: bank[2]!.id, slotActivityId: null, role: 'Reserve', isPinned: false },
        ],
      },
    });
    await assertOk(res, 'gravar o modelo de repertório do tipo de evento');
    return { id: category.id, name };
  });
}

/** Uma festa da massa do repertório, com a equipe (as três primeiras). */
export interface RepertoireParty {
  label: string;
  eventId: string;
  eventDate: string;
  leader: Named | null;
  helper: Named | null;
}

/**
 * Etapa 300 (fluxo 6.22) — três festas aceitas com o bloco (a primeira do tipo
 * de evento com modelo), cada uma com líder e apoio escalados, e duas para os
 * vazios: uma sem bloco e uma vendida também por pacote. Etapa 301: `prefix`
 * separa as anotações de cada fluxo no mesmo lote e `dayOffsets` põe as festas
 * dentro da janela dos avisos (`REPERTOIRE_LOOKAHEAD_DAYS`, 7 dias) quando o
 * fluxo precisa dela.
 */
export async function repertoireParties(
  lot: Lot,
  opts: { prefix?: string; dayOffsets?: number[] } = {},
): Promise<RepertoireParty[]> {
  const [cs, team, bank, slot] = [await clients(lot), await collaborators(lot), await games(lot), await repertoireSlot(lot)];
  const category = await categoryWithRepertoireTemplate(lot, slot, bank);
  const plain = (await activities(lot))[0]!;
  const pkg = (await packages(lot))[0]!;
  const prefix = opts.prefix ?? '';
  const parties: Array<{ label: string; activityIds: string[]; eventCategoryId?: string; packageId?: string; detail: string }> = [
    { label: `${prefix}Festa 1 (com bloco e modelo)`, activityIds: [slot.id], eventCategoryId: category.id, detail: `bloco ${slot.name} (40 min) · tipo de evento ${category.name}: a aba abre com o modelo` },
    { label: `${prefix}Festa 2 (com bloco)`, activityIds: [slot.id], detail: `bloco ${slot.name} (40 min) · repertório vazio` },
    { label: `${prefix}Festa 3 (com bloco)`, activityIds: [slot.id], detail: `bloco ${slot.name} (40 min) · repertório vazio` },
    { label: `${prefix}Festa 4 (sem bloco)`, activityIds: [plain.id], detail: `só a atividade ${plain.name}, sem a marca de bloco` },
    { label: `${prefix}Festa 5 (vendida por pacote)`, activityIds: [plain.id], packageId: pkg.id, detail: `pacote ${pkg.name} e a atividade ${plain.name}, nenhuma marcada como bloco` },
  ];
  const venues = lot.rng.take(VENUES, parties.length);
  const out: RepertoireParty[] = [];
  for (let i = 0; i < parties.length; i++) {
    const party = parties[i]!;
    const client = cs[i % cs.length]!;
    const date = lot.freeDay(dayPlus(opts.dayOffsets?.[i] ?? 22 + i * 7));
    const accepted = await setupAcceptedEvent(lot.api, {
      clientId: client.id,
      activityIds: party.activityIds,
      budget: {
        eventDate: date,
        childrenCount: 12,
        eventLocation: venues[i]!,
        ...(party.eventCategoryId ? { eventCategoryId: party.eventCategoryId } : {}),
        ...(party.packageId ? { packageId: party.packageId } : {}),
      },
    });
    let staff = '';
    let leader: Named | null = null;
    let helper: Named | null = null;
    if (i < 3) {
      leader = team[i % team.length]!;
      helper = team[(i + 1) % team.length]!;
      await apiAssignCollaborator(lot.api, accepted.eventId, leader.id, { isLeader: true });
      await apiAssignCollaborator(lot.api, accepted.eventId, helper.id);
      staff = ` · líder ${leader.name}, apoio ${helper.name} (aguardando confirmação)`;
    }
    lot.note(party.label, `Cliente ${client.name} · ${brDate(date)} · ${venues[i]!} · ${party.detail}${staff}`);
    out.push({ label: party.label, eventId: accepted.eventId, eventDate: date, leader, helper });
  }
  return out;
}

/** Etapa 301 — uma sessão da API logada como o colaborador do Portal (usuário do lote). */
export async function portalSession(lot: Lot, collaboratorId: string): Promise<APIRequestContext> {
  const user = (await portalUsers(lot)).find((u) => u.collaboratorId === collaboratorId);
  if (!user) throw new Error(`Sem acesso ao Portal para o colaborador ${collaboratorId}.`);
  const anon = await createApiContext();
  const tokens = await loginViaApi(anon, user.email, user.password).finally(() => anon.dispose());
  return createBearerApiContext(tokens.accessToken);
}

/** Etapa 301 — inclui uma brincadeira do banco pelo Portal (o líder entra definida; o apoio, sugestão). */
async function portalAddGame(api: APIRequestContext, eventId: string, gameId: string, slotActivityId: string, what: string): Promise<void> {
  const res = await api.post(`/api/portal/my-events/${eventId}/repertoire/items`, {
    data: { gameId, title: null, notes: null, durationMinutes: null, slotActivityId, role: 'Main', indoorSuitability: null, materials: null },
  });
  await assertOk(res, what);
}

/**
 * Etapa 301 (fluxo 6.23) — o que o gestor avalia: a Festa 1 definida pelo
 * escritório (o modelo gravado); a Festa 2 definida pelo líder no Portal, com
 * uma sugestão do apoio ainda sem decisão; a Festa 3 em montagem, só com uma
 * sugestão do apoio. As festas ficam dentro da janela de 7 dias, para o card
 * do Início.
 */
async function repertoireUnderReview(lot: Lot): Promise<void> {
  const parties = await repertoireParties(lot, { prefix: 'Avaliação: ', dayOffsets: [5, 6, 7, 40, 47] });
  const [bank, slot] = [await games(lot), await repertoireSlot(lot)];
  const [first, second, third] = [parties[0]!, parties[1]!, parties[2]!];

  await assertOk(await lot.api.post(`/api/events/${first.eventId}/repertoire/define`), 'definir o repertório da Festa 1');
  lot.note(`${first.label}: situação`, 'Definido pelo escritório: "Aguardando sua avaliação" na aba');

  const leader2 = await portalSession(lot, second.leader!.id);
  const helper2 = await portalSession(lot, second.helper!.id);
  try {
    await portalAddGame(helper2, second.eventId, bank[1]!.id, slot.id, 'sugerir pelo Portal na Festa 2');
    await portalAddGame(leader2, second.eventId, bank[0]!.id, slot.id, 'incluir pelo Portal na Festa 2');
    await assertOk(await leader2.post(`/api/portal/my-events/${second.eventId}/repertoire/define`), 'marcar definido na Festa 2');
  } finally {
    await leader2.dispose();
    await helper2.dispose();
  }
  lot.note(`${second.label}: situação`, `Definido por ${second.leader!.name} no Portal, com ${bank[0]!.name}; sugestão de ${second.helper!.name} (${bank[1]!.name}) esperando decisão`);

  const helper3 = await portalSession(lot, third.helper!.id);
  try {
    await portalAddGame(helper3, third.eventId, bank[2]!.id, slot.id, 'sugerir pelo Portal na Festa 3');
  } finally {
    await helper3.dispose();
  }
  lot.note(`${third.label}: situação`, `Em montagem, com a sugestão de ${third.helper!.name} (${bank[2]!.name}) esperando decisão`);
}

/** Etapa 303 — a brincadeira só ao ar livre que a versão de chuva cobra. */
const OUTDOOR_GAME = { title: 'Pique-pega', durationMinutes: 15 };

/** Etapa 303 — o gestor inclui "Pique-pega" (livre, só ao ar livre) como principal definida. */
async function addOutdoorGame(lot: Lot, eventId: string, slotActivityId: string, label: string): Promise<void> {
  const res = await lot.api.post(`/api/events/${eventId}/repertoire/items`, {
    data: {
      gameId: null,
      title: OUTDOOR_GAME.title,
      notes: null,
      durationMinutes: OUTDOOR_GAME.durationMinutes,
      slotActivityId,
      role: 'Main',
      indoorSuitability: 'OutdoorOnly',
      materials: [],
    },
  });
  await assertOk(res, `incluir ${OUTDOOR_GAME.title} na ${label}`);
}

/**
 * Etapa 303 (fluxo 6.24) — a versão de chuva do repertório nos três estados de
 * partida: a Festa 1 amanhã (o dia em que o clima de teste chove), ao ar livre
 * e com um Plano B pronto que não troca o bloco (versão aberta, para
 * escolher a substituta, ativar o Plano B e receber o aviso de chuva); a Festa
 * 2 ao ar livre com um Plano B pronto que troca o bloco inteiro; a Festa 3 em local
 * coberto (versão recolhida). As três com "Pique-pega" (só ao ar livre)
 * definida no bloco e líder e apoio com acesso ao Portal.
 */
async function repertoireRainVersion(lot: Lot): Promise<void> {
  const parties = await repertoireParties(lot, { prefix: 'Chuva: ', dayOffsets: [1, 6, 7, 40, 47] });
  const slot = await repertoireSlot(lot);
  const [first, second, third] = [parties[0]!, parties[1]!, parties[2]!];

  await apiSetOpenAirVenue(lot.api, first.eventId);
  await apiSetOpenAirVenue(lot.api, second.eventId);
  await apiSetShelteredVenue(lot.api, third.eventId);
  for (const party of [first, second, third]) await addOutdoorGame(lot, party.eventId, slot.id, party.label);

  await apiPutRainPlan(lot.api, first.eventId, [{ title: 'Cinema de almofadas', durationMinutes: 30 }]);
  await apiPutRainPlan(lot.api, second.eventId, [
    { title: 'Oficina de massinha', replacesActivityId: slot.id, durationMinutes: 40 },
  ]);

  lot.note(`${first.label}: chuva`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida, sem substituta · Plano B pronto com "Cinema de almofadas" (não troca o bloco): "Se chover" aberta e incompleta`);
  lot.note(`${second.label}: chuva`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida · Plano B pronto com "Oficina de massinha" no lugar de ${slot.name}: o bloco aparece como substituído`);
  lot.note(`${third.label}: chuva`, `Local coberto · ${OUTDOOR_GAME.title} definida: "Se chover" recolhida, opcional`);
}

/**
 * Etapa 304 (fluxo 6.25) — sugestões do repertório pelo banco e pela IA: o
 * add-on de IA e o recurso "Repertório com IA" ligados na Central de IA; a
 * Festa 1 amanhã, com o modelo da categoria (rascunho), para o Portal e a lista
 * congelada; a Festa 2 ao ar livre, com "Pique-pega" definida e um Plano B
 * pronto que não troca o bloco (sobram 23 dos 40 min, para "Sugerir com IA",
 * "Completar materiais" e "Tornar à prova de chuva"); a Festa 3 com a primeira
 * brincadeira do banco definida, para as reservas de energia diferente e o
 * teto de sugestões com IA.
 */
async function repertoireSuggestions(lot: Lot): Promise<void> {
  await feature(lot, 'feature_ai');
  await apiSetAiFeature(lot.api, 'ai_repertoire', true);
  lot.note('Repertório com IA', 'add-on de IA ligado e o recurso "Repertório com IA" ligado na Central de IA');

  const parties = await repertoireParties(lot, { prefix: 'Sugestões: ', dayOffsets: [1, 5, 6, 40, 47] });
  const [bank, slot] = [await games(lot), await repertoireSlot(lot)];
  const [, second, third] = [parties[0]!, parties[1]!, parties[2]!];

  await apiSetOpenAirVenue(lot.api, second.eventId);
  await addOutdoorGame(lot, second.eventId, slot.id, second.label);
  await apiPutRainPlan(lot.api, second.eventId, [{ title: 'Cinema de almofadas', durationMinutes: 30 }]);
  lot.note(`${second.label}: sugestões`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida (${OUTDOOR_GAME.durationMinutes} min + 2 de troca): sobram 23 dos 40 min do bloco · Plano B pronto com "Cinema de almofadas" (não troca o bloco): a aba "Se chover" existe`);

  const res = await lot.api.post(`/api/events/${third.eventId}/repertoire/items`, {
    data: { gameId: bank[0]!.id, title: null, notes: null, durationMinutes: null, slotActivityId: slot.id, role: 'Main', indoorSuitability: null, materials: null },
  });
  await assertOk(res, `incluir ${bank[0]!.name} na ${third.label}`);
  lot.note(`${third.label}: sugestões`, `${bank[0]!.name} definida no bloco: nas sugestões de reserva, a energia diferente da dela vem antes`);
}

/** Etapa 293 (6.18): o produto de consumo da recusa (CE-03); os retornáveis estão em `lib/checkout.ts`. */
const CHECKOUT_CONSUMABLE_PRODUCT = 'Balão de festa';

/** Etapa 296 (6.19): o item que a equipe acrescentou na festa e que o gestor pode levar ao modelo (CF-02). */
const CHECKOUT_TEAM_ITEM = 'Conferir o portão da casa ao sair';

/**
 * Etapa 296 (6.19): horas desde o encerramento da festa de ontem, uma acima do
 * prazo padrão da conclusão automática (12). Sem endpoint que encerre festa no
 * passado, a pré-condição vai pelo `completeEventInThePastDirect`.
 */
const CHECKOUT_COMPLETED_HOURS_AGO = 13;

/**
 * Etapa 296 (6.19): quatro festas com o checkout ligado. A 1 concluída pelo dono
 * com um item acrescentado, um descarte e a avaliação do cliente; a 2 com o
 * checkout aberto e a 3 sem checkout, as duas encerradas ontem e passadas pelo
 * ciclo diário (`trigger-overdue`), que conclui a 2 sozinho e registra a 3 como
 * "checkout não feito"; a 4 com o checkout aberto. Os logins de perfil nascem
 * antes das conclusões, para o Administrador e o Gestor receberem o aviso.
 */
async function checkoutReviewParties(lot: Lot): Promise<SeededEvent[]> {
  await noteRoleUsers(lot);
  const parties = (await checkoutParties(lot, 4, 46, 'R')).map((p) => p.party);
  const [concluded, autoConcluded, notPerformed, open] = parties as [SeededEvent, SeededEvent, SeededEvent, SeededEvent];

  await checkoutPost(lot, concluded.id, 'items', { title: CHECKOUT_TEAM_ITEM, description: null, kind: 'Task' });
  const items = await openCheckout(lot, concluded.id);
  const team = items.find((i) => i.title === CHECKOUT_TEAM_ITEM);
  if (team) await checkoutPost(lot, concluded.id, `items/${team.id}/resolve`, { status: 'Done', note: null, rating: null });
  const rating = items.find((i) => i.kind === 'ClientRating');
  if (rating) {
    await checkoutPost(lot, concluded.id, `items/${rating.id}/resolve`, { status: 'Done', note: 'Adorou a equipe', rating: 4 });
  }
  const dismissible = items.find((i) => i.title === 'Combinar a retirada dos brinquedos que ficaram');
  if (dismissible) {
    await checkoutPost(lot, concluded.id, `items/${dismissible.id}/dismiss`, { reason: 'Nenhum brinquedo ficou no local' });
  }
  await checkoutPost(lot, concluded.id, 'conclude');

  await openCheckout(lot, autoConcluded.id);
  completeEventInThePastDirect(autoConcluded.id, CHECKOUT_COMPLETED_HOURS_AGO);
  completeEventInThePastDirect(notPerformed.id, CHECKOUT_COMPLETED_HOURS_AGO);
  await apiTriggerDailyJob(lot.api);

  await openCheckout(lot, open.id);
  return parties;
}

/**
 * Etapa 534 (fluxo 6.27): a Festa 1 sem formulário preenchido; a Festa 2 com um
 * cuidado, já conferida pelo líder, e o apoio que recusou; a Festa 3 com os 10
 * cuidados do teto; a Festa 4 com o bloco do repertório e só um cuidado, sem
 * nada em "Restrições". As duas primeiras e a última com o líder confirmado.
 */
async function safetyItemParties(lot: Lot): Promise<void> {
  const slot = await repertoireSlot(lot);
  const [leader, helper] = await collaborators(lot);
  // Festa 1 próxima: o assistente do WhatsApp só alcança 14 dias à frente.
  const events = await acceptedEventsAt(
    lot,
    [6, 177, 184, 191].map((days, i) => ({ date: dayPlus(days), ...(i === 3 ? { activity: slot } : {}) })),
  );
  const [empty, reviewed, full, withSlot] = events as [SeededEvent, SeededEvent, SeededEvent, SeededEvent];

  for (const e of [empty, reviewed, withSlot]) {
    await apiAssignCollaborator(lot.api, e.id, leader!.id, { isLeader: true });
    await apiConfirmCollaborator(lot.api, e.id, leader!.id);
  }
  await apiAssignCollaborator(lot.api, reviewed.id, helper!.id);
  await assertOk(
    await lot.api.post(`/api/events/${reviewed.id}/collaborators/${helper!.id}/decline`, {
      data: { reason: 'Não vou conseguir ir (massa de teste)' },
    }),
    'recusar a escala do apoio na Festa 2',
  );

  await apiPatchFormData(lot.api, reviewed.id, {
    safetyItems: [{ kind: 'Allergy', description: 'amendoim', childName: 'Ana' }],
  });
  await apiPatchFormData(lot.api, full.id, {
    safetyItems: Array.from({ length: 10 }, (_, i) => ({ kind: 'Allergy', description: `alimento ${i + 1}`, childName: null })),
  });
  await apiPatchFormData(lot.api, withSlot.id, {
    safetyItems: [{ kind: 'Allergy', description: 'leite', childName: 'Bia' }],
  });

  const portal = await portalSession(lot, leader!.id);
  try {
    await apiReviewEventInfo(portal, reviewed.id);
  } finally {
    await portal.dispose();
  }

  const [link] = await formLinks(lot, [empty]);
  const states = [
    `sem cuidado registrado · líder ${leader!.name}, confirmado · link do formulário: ${link}`,
    `"Alergia: amendoim (Ana)" · líder ${leader!.name}, confirmado, já conferiu a festa · ${helper!.name} recusou`,
    '10 cuidados registrados (o máximo)',
    `bloco ${slot.name} · "Alergia: leite (Bia)", sem nada em "Restrições" · líder ${leader!.name}, confirmado`,
  ];
  noteEvents(lot, 'saúde e segurança', events, (_, i) => states[i]!);
}

/** `DayOfWeek` do back pelo `getUTCDay()` (0 = domingo), para a recorrência da série. */
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export async function createClientRequest(
  lot: Lot,
  eventId: string,
  typeId: string,
  content: { selectedOptions?: string[]; description?: string; targetCollaboratorId?: string; strength?: string; visibleToTeam?: boolean },
): Promise<void> {
  const res = await lot.api.post(`/api/events/${eventId}/client-requests`, {
    data: { typeId, selectedOptions: [], strength: 'Preference', visibleToTeam: false, ...content },
  });
  await assertOk(res, 'registrar pedido do cliente');
}

/** A festa com o teto de 30 pedidos; os tipos da carga ficam desligados, fora da lista do diálogo. */
async function fillClientRequests(lot: Lot, eventId: string): Promise<void> {
  for (let i = 1; i <= 30; i++) {
    const res = await lot.api.post('/api/client-request-types', {
      data: {
        category: 'Other',
        name: `Combinado ${i}`,
        options: [],
        multipleOptions: false,
        defaultStrength: 'Preference',
        defaultVisibleToTeam: false,
      },
    });
    await assertOk(res, 'criar tipo de pedido');
    const { id } = await readJson<{ id: string }>(res);
    await createClientRequest(lot, eventId, id, { description: `Combinado número ${i} com o cliente` });
    await assertOk(await lot.api.post(`/api/client-request-types/${id}/deactivate`), 'desligar tipo de pedido');
  }
}

/** A situação que o GESTOR registra à mão num pedido, achado pelo nome do tipo. */
export async function markNotMetByManager(lot: Lot, eventId: string, typeName: string, reason: string): Promise<void> {
  const res = await lot.api.get(`/api/events/${eventId}/client-requests`);
  await assertOk(res, 'ler os pedidos da festa');
  const { items } = await readJson<{ items: { id: string; typeName: string }[] }>(res);
  const request = items.find((r) => r.typeName === typeName)!;
  await assertOk(
    await lot.api.post(`/api/events/${eventId}/client-requests/${request.id}/outcome`, { data: { outcome: 'NotMet', reason } }),
    'marcar o pedido como não atendido',
  );
}

/**
 * Etapa 544 (fluxo 6.29): três festas de hoje em andamento (a 1 com o líder e um
 * colega confirmados, a 3 para cancelar durante o teste, a 4 com o líder ainda
 * sem confirmar), a 2 agendada e a 5 encerrada ontem, na lista de pesquisas a enviar.
 */
async function notMetRequestParties(lot: Lot): Promise<void> {
  const today = { date: tenantDayPlus(0), fixedDate: true };
  const events = await acceptedEventsAt(lot, [
    { ...today, startTime: '08:00', endTime: '10:00' },
    { date: dayPlus(6) },
    { ...today, startTime: '11:00', endTime: '13:00' },
    { ...today, startTime: '14:00', endTime: '16:00' },
    { date: dayPlus(9) },
  ]);
  const [running, scheduled, toCancel, pendingLeader, completed] = events.map((e) => e.id) as [string, string, string, string, string];
  const [leader, colleague, vetoed] = await collaborators(lot);
  const types = await readJson<{ id: string; name: string }[]>(await lot.api.get('/api/client-request-types'));
  const add = (eventId: string, name: string, content: Parameters<typeof createClientRequest>[3]) =>
    createClientRequest(lot, eventId, types.find((t) => t.name === name)!.id, content);

  for (const eventId of [running, scheduled, toCancel, pendingLeader, completed]) {
    await add(eventId, 'Cor da roupa da equipe', { selectedOptions: ['Azul'], strength: 'Mandatory', visibleToTeam: true });
  }
  await add(running, 'Fantasia da equipe', { description: 'Capa de super-herói', strength: 'Mandatory', visibleToTeam: true });
  await add(running, 'Fotos das crianças', { selectedOptions: ['Não fotografar'], visibleToTeam: true });
  await add(running, 'Recreador que o cliente não quer', { targetCollaboratorId: vetoed!.id });
  await add(completed, 'Fotos das crianças', { selectedOptions: ['Não fotografar'], visibleToTeam: true });
  await markNotMetByManager(lot, running, 'Fantasia da equipe', 'a capa não chegou');
  await markNotMetByManager(lot, completed, 'Cor da roupa da equipe', 'as camisetas azuis não chegaram');

  for (const eventId of [running, scheduled, toCancel, pendingLeader]) {
    await apiAssignCollaborator(lot.api, eventId, leader!.id, { isLeader: true, overrideReason: 'Massa de teste' });
    if (eventId !== pendingLeader) await apiConfirmCollaborator(lot.api, eventId, leader!.id);
  }
  await apiAssignCollaborator(lot.api, running, colleague!.id, { overrideReason: 'Massa de teste' });
  await apiConfirmCollaborator(lot.api, running, colleague!.id);
  for (const eventId of [running, toCancel, pendingLeader]) await apiStartEvent(lot.api, eventId);
  completeEventInThePastDirect(completed, 20);

  const states = [
    `em andamento, hoje das 08:00 às 10:00 · líder ${leader!.name} e colega ${colleague!.name} confirmados · "Fantasia da equipe" já marcada pelo gestor; "Cor da roupa da equipe" (obrigatório) e "Fotos das crianças" em aberto; ${vetoed!.name} é o recreador que o cliente não quer`,
    `agendada · líder ${leader!.name} confirmado · "Cor da roupa da equipe" (obrigatório) em aberto`,
    `em andamento, hoje das 11:00 às 13:00 · líder ${leader!.name} confirmado · para cancelar durante o teste`,
    `em andamento, hoje das 14:00 às 16:00 · líder ${leader!.name} escalado, ainda sem confirmar`,
    'encerrada ontem, com pesquisa a enviar · "Cor da roupa da equipe" marcada como não atendida pelo gestor',
  ];
  noteEvents(lot, 'pedido não atendido', events, (_, i) => states[i]!);
}

/**
 * Etapa 539 (fluxo 6.28): a Festa 1 com o bloco e o repertório vazio; a Festa 2
 * com as 30 principais do teto; a Festa 3 sem bloco; a Festa 4 com o bloco e a
 * terceira brincadeira do banco já como principal, sem cadeado. O líder está
 * confirmado nas quatro; os pedidos são de quem testa.
 */
async function requestedGameParties(lot: Lot): Promise<void> {
  const [slot, bank] = [await repertoireSlot(lot), await games(lot)];
  const [leader] = await collaborators(lot);
  const events = await acceptedEventsAt(
    lot,
    [8, 12, 16, 20].map((days, i) => ({ date: dayPlus(days), ...(i === 2 ? {} : { activity: slot }) })),
  );
  const [, full, , withGame] = events as [SeededEvent, SeededEvent, SeededEvent, SeededEvent];

  for (const e of events) {
    await apiAssignCollaborator(lot.api, e.id, leader!.id, { isLeader: true });
    await apiConfirmCollaborator(lot.api, e.id, leader!.id);
  }

  const addMain = async (eventId: string, game: { gameId: string } | { title: string; durationMinutes: number }): Promise<void> => {
    const res = await lot.api.post(`/api/events/${eventId}/repertoire/items`, {
      data: {
        gameId: null,
        title: null,
        notes: null,
        durationMinutes: null,
        slotActivityId: slot.id,
        role: 'Main',
        indoorSuitability: null,
        materials: 'gameId' in game ? null : [],
        ...game,
      },
    });
    await assertOk(res, 'incluir brincadeira principal (massa 6.28)');
  };
  for (let i = 1; i <= 30; i++) await addMain(full.id, { title: `Brincadeira da lista ${i}`, durationMinutes: 5 });
  await addMain(withGame.id, { gameId: bank[2]!.id });

  const states = [
    `bloco ${slot.name}, repertório vazio`,
    `bloco ${slot.name}, com 30 brincadeiras principais (o máximo)`,
    'sem bloco de repertório',
    `bloco ${slot.name}, com ${bank[2]!.name} como principal, sem cadeado`,
  ];
  noteEvents(lot, 'brincadeira pedida', events, (_, i) => `${states[i]!} · líder ${leader!.name}, confirmado`);
}

export const eventSeeds: FlowSeed[] = [
  {
    flow: '6.1',
    summary: '3 orçamentos enviados com link público (aceitar cada um cria a festa sozinho) e 3 festas que já nasceram de um aceite, para comparar.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot));
      noteEvents(lot, 'criada pelo aceite', await acceptedEvents(lot, 50));
    },
  },
  {
    flow: '6.2',
    summary: '3 festas aceitas, em datas e locais diferentes, para abrir o detalhe e percorrer as abas.',
    run: async (lot) => noteEvents(lot, 'aceita', await acceptedEvents(lot)),
  },
  {
    flow: '6.3',
    summary: '3 festas aceitas com equipe escalada (aguardando confirmação) e o valor dividido em 3 parcelas, para mover os três eixos de situação: operação, equipe e financeiro.',
    run: async (lot) => {
      const events = await acceptedEvents(lot);
      const staff = await staffEvents(lot, events);
      for (const e of events) await splitInThree(lot, e);
      noteEvents(lot, 'aceita', events, (_, i) => `${staff[i]} · 3 parcelas em aberto`);
    },
  },
  {
    flow: '6.4',
    summary: '3 registros operacionais na agenda (compromisso externo, sem orçamento nem cliente), em dias diferentes.',
    run: async (lot) =>
      (await operationalEvents(lot)).forEach((e, i) => lot.note(`Registro operacional ${i + 1}`, `${e.location} · ${brDate(e.eventDate)} · 09:00 às 12:00`)),
  },
  {
    flow: '6.5',
    summary: '3 festas aceitas, cada uma com o link público do formulário pós-aceite ainda não preenchido, e 3 orçamentos em rascunho de clientes com telefone, para fechar e gerar o link na janela que se abre.',
    run: async (lot) => {
      const events = await acceptedEvents(lot);
      const links = await formLinks(lot, events);
      noteEvents(lot, 'aceita', events, (_, i) => `link do formulário: ${links[i]}`);
      // Festa sem link ainda: ele nasce na janela do "Fechar orçamento" (CF-02 e CE-05).
      noteBudgets(lot, 'rascunho', await draftBudgets(lot, 60));
    },
  },
  {
    flow: '6.6',
    summary: '3 eventos abertos ao público (com o add-on de ingressos ligado), cada um com um lote de ingresso e o link de venda.',
    run: async (lot) =>
      (await publicEvents(lot)).forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · link de venda: ${e.saleUrl}`)),
  },
  {
    flow: '6.7',
    summary: '3 festas aceitas cuja atividade usa um material do cadastro: a lista de materiais de cada festa já nasce com o item.',
    run: async (lot) => {
      const events = await checklistEvents(lot);
      noteEvents(lot, 'aceita', events, (_, i) => `material na lista: ${events[i]!.productName}`);
    },
  },
  {
    flow: '6.8',
    summary: '3 festas ao ar livre marcadas para amanhã, o dia em que o clima de teste prevê chuva, com atividade que só funciona a céu aberto, e 3 colaboradores para avisar.',
    run: async (lot) => {
      (await rainParties(lot)).forEach((p, i) => lot.note(`Festa ao ar livre ${i + 1}`, `Cliente ${p.clientName} · amanhã, 14:00 às 18:00 · local ao ar livre com 30 m² cobertos`));
      await noteCollaborators(lot);
    },
  },
  {
    flow: '6.12',
    summary: '3 orçamentos enviados com link público (aceitar cria a festa e a primeira linha do histórico), 3 festas já aceitas pelo cliente, com o histórico começado, e uma série semanal de 4 festas aceita pelo cliente, para mudar data e horário, cancelar, reativar, propagar pela série e filtrar.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot));
      noteEvents(lot, 'aceita pelo cliente', await acceptedEvents(lot, 30));

      // Série semanal: o "Editar e replicar" só aparece em festa de série.
      const [client, activity] = [(await clients(lot))[0]!, (await activities(lot))[0]!];
      // Longe das datas dos outros fluxos; as 3 semanas seguintes ficam marcadas
      // como usadas para nenhuma outra festa do lote cair no mesmo dia.
      const anchor = lot.freeDay(dayPlus(120 + lot.rng.int(0, 6)));
      for (const week of [1, 2, 3]) lot.freeDay(new Date(Date.parse(`${anchor}T00:00:00Z`) + week * 7 * 86_400_000).toISOString().slice(0, 10));
      const weekday = WEEKDAY_NAMES[new Date(`${anchor}T12:00:00Z`).getUTCDay()]!;
      await setupAcceptedEvent(lot.api, {
        clientId: client.id,
        activityIds: [activity.id],
        budget: {
          eventDate: anchor,
          startTime: '15:00',
          endTime: '19:00',
          childrenCount: 15,
          recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 },
        },
      });
      lot.note('Série semanal (aceita pelo cliente)', `Cliente ${client.name} · 4 festas, uma por semana, a partir de ${brDate(anchor)} · 15:00 às 19:00 · atividade ${activity.name}`);
    },
  },
  {
    flow: '6.13',
    summary: '3 contratos em rascunho, cada um numa festa aceita própria (o histórico dela já mostra "Contrato … criado"), com modelo e cláusula ativos e o add-on de assinatura digital ligado, 3 festas aceitas sem contrato, e 3 orçamentos enviados com link público, para enviar, formalizar, recolher, cancelar e arquivar contrato e aditivo, fechar o orçamento e gerar o link do formulário, e aceitar com outro endereço.',
    run: async (lot) => {
      // Etapa 315 — contrato e aditivo vivem na festa: o rascunho já grava a
      // primeira linha; a formalização (para o aditivo) fica com quem testa,
      // como no 9.4, porque a assinatura pelo provedor depende do simulador.
      (await draftContracts(lot)).forEach((c, i) =>
        lot.note(`Contrato ${i + 1} (rascunho)`, `abra pela aba Contrato da festa · identificador da festa: ${c.eventId}`),
      );
      noteEvents(lot, 'aceita, sem contrato', await acceptedEvents(lot, 60));
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 90));
    },
  },
  {
    flow: '6.14',
    summary: '3 festas aceitas numa categoria com 4 tarefas no modelo (2 liberadas para a equipe), cada uma com líder e apoio escalados aguardando confirmação (o histórico já mostra as escalas e as tarefas criadas a partir do modelo), e o acesso ao Portal de cada colaborador, para trocar o líder, tirar da equipe, confirmar, recusar, cancelar a festa, conferir a festa e marcar e desmarcar tarefas.',
    run: async (lot) => {
      // Etapa 316 — a categoria traz o modelo: o aceite clona as tarefas e grava
      // "4 tarefas criadas a partir do modelo"; o assign grava "entrou na equipe".
      const events = await taskEvents(lot);
      const staff = await staffEvents(lot, events);
      const category = await taskCategory(lot);
      lot.note(
        `Categoria ${category.name}`,
        `tarefas do modelo: ${CATEGORY_TASKS.map((t) => `${t.title}${t.team ? ' (equipe vê e marca)' : ''}`).join(', ')}`,
      );
      noteEvents(lot, 'aceita, com equipe e tarefas', events, (_, i) => staff[i]!);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.15',
    summary: '3 festas aceitas com o valor dividido em 3 parcelas (o histórico já mostra "Plano de pagamento criado") e equipe escalada, 3 festas aceitas sem plano de pagamento, 3 orçamentos enviados com link público e 3 ações comunitárias, para registrar e estornar pagamento, criar o plano, mudar o valor e o nº de crianças, reprecificar, lançar e pagar comissão e lançar e excluir despesa.',
    run: async (lot) => {
      // Etapa 317 — o plano criado pelo gestor já grava a primeira linha do
      // financeiro; a equipe dá a quem lançar a comissão.
      const planned = await acceptedEvents(lot, 100);
      const staff = await staffEvents(lot, planned);
      for (const e of planned) await splitInThree(lot, e);
      noteEvents(lot, 'aceita, com 3 parcelas', planned, (_, i) => `${staff[i]} · 3 parcelas em aberto`);
      noteEvents(lot, 'aceita, sem plano de pagamento', await acceptedEvents(lot, 140));
      // Aceitar depois de cadastrar a condição de pagamento padrão: o plano nasce "automático".
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 170));
      (await communityEvents(lot)).forEach((c, i) =>
        lot.note(`Ação comunitária ${i + 1}`, `${brDate(c.eventDate)} · sem cobrança · identificador da festa: ${c.eventId}`),
      );
    },
  },
  {
    flow: '6.16',
    summary: '3 festas aceitas cuja atividade usa um material do cadastro (a lista "o que levar" já nasce com o item), cada uma com líder e apoio escalados e um brinquedo reservado para ela, 3 eventos abertos ao público com um lote de ingresso e o link de venda (o histórico já mostra "Venda de ingressos aberta"), o acesso ao Portal de cada colaborador e um login de cada perfil interno, para separar o material, fazer check-in e check-out, registrar ocorrência, presentes, conferência e avaria e concluir a festa.',
    run: async (lot) => {
      // Etapa 317 — material, equipe e brinquedo na mesma festa: a lista "o que
      // levar", a execução pelo Portal e a avaria da locação caem no mesmo histórico.
      const events = await checklistEvents(lot);
      const staff = await staffEvents(lot, events);
      const rentals = await reservedRentals(lot, events);
      noteEvents(lot, 'aceita, com material, equipe e brinquedo', events, (_, i) =>
        `material na lista: ${events[i]!.productName} · ${staff[i]} · brinquedo ${rentals[i]!.typeName} (${rentals[i]!.assetCode})`,
      );
      (await publicEvents(lot)).forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · link de venda: ${e.saleUrl}`));
      await notePortalUsers(lot);
      // O perfil Financeiro não vê as avaliações: a categoria sai com cadeado (CE-26).
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.17',
    summary: '3 festas aceitas com o valor dividido em 3 parcelas (o histórico já mostra a criação pelo aceite e "Plano de pagamento criado") e um login de cada perfil interno, para escrever a nota, baixar o PDF do histórico e abrir o detalhe técnico na Auditoria.',
    run: async (lot) => {
      // Etapa 318 — a trilha já tem linhas com correlação (aceite e plano, pela
      // API) para o "Ver detalhe técnico" e para o PDF; o Financeiro não edita a
      // festa (sem "Adicionar nota") e o Gestor não vê a auditoria (sem o link).
      const events = await acceptedEvents(lot, 200);
      for (const e of events) await splitInThree(lot, e);
      noteEvents(lot, 'aceita, com 3 parcelas', events, () => '3 parcelas em aberto');
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.18',
    summary: '3 produtos retornáveis (entre eles o "Pula-pula Castelo"), 1 produto de consumo, 3 categorias de evento e os logins de Administrador, Gestor e Financeiro, para montar do zero o checkout da festa, que a empresa nova recebe desligado e sem itens.',
    run: async (lot) => {
      const reusable = await checkoutReusableProducts(lot);
      noteNamed(lot, 'Produto retornável', reusable, () => 'volta ao estoque: aceita regra por material');
      const consumable = await lot.once('checkoutConsumableProduct', async () => {
        const created = await apiCreateProduct(lot.api, { name: CHECKOUT_CONSUMABLE_PRODUCT, unitCost: lot.rng.int(1, 5) });
        return { id: created.id, name: CHECKOUT_CONSUMABLE_PRODUCT };
      });
      noteNamed(lot, 'Produto de consumo', [consumable], () => 'não volta ao estoque: some da busca da regra por material');
      noteNamed(lot, 'Categoria de evento', await eventCategories(lot), () => 'grupo Festa, para o item só de uma categoria');
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.19',
    summary: '4 festas com o checkout ligado (uma concluída pelo dono com um item acrescentado na festa, um descarte e a avaliação do cliente; uma concluída automaticamente pelo ciclo diário; uma com "Checkout não feito"; uma com o checkout ainda aberto) e os logins de Administrador, Gestor e Financeiro, o Administrador e o Gestor já com os avisos "Checkout para revisar" no sino.',
    run: async (lot) => {
      const parties = await checkoutReviewParties(lot);
      const states = [
        `checkout concluído pelo dono · acrescentado "${CHECKOUT_TEAM_ITEM}" · um descarte com motivo · avaliação do cliente 4`,
        'encerrada ontem · checkout "Concluído automaticamente" pelo ciclo diário',
        'encerrada ontem sem checkout · "Checkout não feito"',
        'checkout aberto (para concluir e para a revisão recusada)',
      ];
      parties.forEach((e, i) => {
        const when = i === 1 || i === 2 ? `ontem (${brDate(dayPlus(-1))})` : brDate(e.eventDate);
        lot.note(`Festa ${i + 1}`, `Cliente ${e.clientName} · ${when} · ${e.venue} · ${states[i]} · aba "Checkout"`);
      });
      lot.note('Checkouts a revisar', 'as festas 1 a 3, a mais antiga primeiro · card "Checkouts a revisar" no Início do dono, do Administrador e do Gestor');
    },
  },
  {
    flow: '6.20',
    summary: '3 festas aceitas, cada uma levando um produto retornável na lista "o que levar" (uma delas com regra por material), numa empresa com o checkout ligado, os seis itens sugeridos e o item obrigatório "Recolher o lixo da festa", e os logins de Administrador, Gestor e Financeiro.',
    run: async (lot) => {
      const parties = await checkoutParties(lot);
      noteEvents(lot, 'aceita', parties.map((p) => p.party), (_, i) => {
        const product = parties[i]!.product;
        const rule = product.name === CHECKOUT_REUSABLE_PRODUCTS[1] ? ` · com a regra "${CHECKOUT_RULE_TITLE}"` : '';
        return `leva ${product.name} (retornável)${rule} · aba "Checkout"`;
      });
      lot.note('Checkout da festa', `ligado · seis itens sugeridos + "${CHECKOUT_MANDATORY_ITEM}" (obrigatório)`);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.21',
    summary: '7 festas numa empresa com o checkout ligado, o add-on de IA e o recurso "Checkout da festa com IA" ligado na Central de IA: 3 com o checkout ainda não aberto (a primeira abertura pede as sugestões à IA), 3 com o checkout aberto e 3 sugestões da IA esperando avaliação (a última sugestão há 2 horas, há 10 minutos, e uma com a lista cheia de 60 itens) e 1 festa de hoje com as mesmas 3 sugestões, o líder e um colega confirmados com acesso ao Portal; e os logins de Administrador, Gestor e Financeiro. Sugestão nova (o bloco nas 3 festas não abertas e o "Sugerir de novo" que traz itens) só aparece com o provedor de IA de verdade configurado no back, com a chave dele: o simulador de IA da stack de teste não devolve itens de checkout, e a festa fica sem o bloco, como no CE-05.',
    run: async (lot) => {
      await noteRoleUsers(lot);
      const { fresh, prepared, today } = await aiCheckoutParties(lot);
      const suggestions = CHECKOUT_AI_SUGGESTIONS.map((s) => `"${s.title}"`).join(', ');
      fresh.forEach((e, i) =>
        lot.note(`Festa ${i + 1} (checkout não aberto)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · aba "Checkout" ainda não aberta: a primeira abertura gera a lista e pede as sugestões à IA`),
      );
      prepared.forEach(({ party: e, note }, i) =>
        lot.note(`Festa ${fresh.length + i + 1} (checkout aberto)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · ${note} · aba "Checkout"`),
      );
      today.parties.forEach((e, i) =>
        lot.note('Festa de hoje (Portal)', `Cliente ${e.clientName} · ${e.venue} · ${today.lines[i]} · 3 sugestões da IA no card "Checkout da festa" do Portal e na aba "Checkout"`),
      );
      lot.note('Sugestões da IA gravadas', `${suggestions} · uma em cada grupo: "Recolher", "Cliente" e "Tarefas"`);
      lot.note('Checkout da festa com IA', 'ligado em Configurações → Central de IA (desligue lá para o recurso desligado)');
      lot.note('Plano sem IA', 'esta empresa tem o add-on de IA; para a empresa sem ele, carregue um lote só do 6.20 (npm run seed -- 6.20)');
    },
  },
  {
    flow: '6.22',
    summary: '3 festas aceitas com o bloco "Brincadeiras dirigidas" (40 min, preenchido pelo repertório) e líder e apoio escalados, a primeira de um tipo de evento com modelo de repertório (duas brincadeiras, uma fixada, e uma reserva), uma festa sem bloco, uma vendida por pacote e as 3 brincadeiras ativas do banco.',
    run: async (lot) => {
      await repertoireParties(lot);
      await noteGames(lot);
    },
  },
  {
    flow: '6.23',
    summary: '3 festas dos próximos 7 dias com o bloco "Brincadeiras dirigidas" e líder e apoio escalados: uma com o repertório definido pelo escritório, uma definida pelo líder no Portal com uma sugestão do apoio esperando decisão e uma em montagem com uma sugestão do apoio; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco e o acesso ao Portal da equipe.',
    run: async (lot) => {
      await repertoireUnderReview(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.24',
    summary: '3 festas com o bloco "Brincadeiras dirigidas", "Pique-pega" (só ao ar livre) definida e líder e apoio escalados: a primeira amanhã, ao ar livre e com um Plano B pronto que não troca o bloco; a segunda ao ar livre com um Plano B pronto que troca o bloco inteiro; a terceira em local coberto; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco e o acesso ao Portal da equipe.',
    run: async (lot) => {
      await repertoireRainVersion(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.25',
    summary: 'O add-on de IA e o recurso "Repertório com IA" ligados; 3 festas com o bloco "Brincadeiras dirigidas" e líder e apoio escalados: a primeira amanhã, com o modelo da categoria; a segunda ao ar livre, com "Pique-pega" (só ao ar livre) definida, 23 min livres no bloco e um Plano B pronto que não troca o bloco; a terceira com a primeira brincadeira do banco definida; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco e o acesso ao Portal da equipe.',
    run: async (lot) => {
      await repertoireSuggestions(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.26',
    summary: '6 festas aceitas: 2 agendadas sem pedido, 1 agendada com líder escalado e dois pedidos (a cor da roupa e o recreador que o cliente não quer), 1 concluída e 1 cancelada com os mesmos dois pedidos e 1 agendada com 30 pedidos; 3 colaboradores, 3 habilidades, 3 brincadeiras do banco, 3 eventos abertos ao público e um usuário de cada perfil. Os 30 tipos "Combinado" da festa cheia ficam desligados no catálogo.',
    run: async (lot) => {
      // Etapa 533 — os pedidos entram antes de concluir e de cancelar: depois a festa não os aceita.
      const [first, second, withRequests] = await acceptedEvents(lot, 110);
      const [completed, canceled, full] = await acceptedEvents(lot, 140);
      const team = await collaborators(lot);
      const types = await readJson<{ id: string; name: string }[]>(await lot.api.get('/api/client-request-types'));
      const typeId = (name: string) => types.find((t) => t.name === name)!.id;
      for (const e of [withRequests!, completed!, canceled!]) {
        await createClientRequest(lot, e.id, typeId('Cor da roupa da equipe'), { selectedOptions: ['Azul'] });
        await createClientRequest(lot, e.id, typeId('Recreador que o cliente não quer'), { targetCollaboratorId: team[2]!.id });
      }
      const [staff] = await staffEvents(lot, [withRequests!]);
      completeEventInThePastDirect(completed!.id, 20);
      await apiCancelEvent(lot.api, canceled!.id, 'Cliente desistiu (massa 6.26)');
      await fillClientRequests(lot, full!.id);

      const states = [
        'agendada, sem pedido',
        'agendada, sem pedido',
        `agendada, com dois pedidos · ${staff}`,
        'concluída ontem, com dois pedidos',
        'cancelada, com dois pedidos',
        'agendada, com 30 pedidos',
      ];
      noteEvents(lot, 'pedidos do cliente', [first!, second!, withRequests!, completed!, canceled!, full!], (_, i) => states[i]!);
      await noteCollaborators(lot);
      await noteSkills(lot);
      await noteGames(lot);
      (await publicEvents(lot)).forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, brDate(e.eventDate)));
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.27',
    summary: '4 festas aceitas: 1 sem cuidado registrado, com o link do formulário; 1 com "Alergia: amendoim (Ana)", já conferida pelo líder e recusada pelo apoio; 1 com 10 cuidados; e 1 com o bloco "Brincadeiras dirigidas" e só um cuidado, sem nada em "Restrições"; o líder confirmado na primeira, na segunda e na quarta; mais 3 orçamentos enviados com o link do cliente, o acesso ao Portal de cada colaborador, um usuário de cada perfil e o assistente do WhatsApp ligado (número de teste).',
    run: async (lot) => {
      await safetyItemParties(lot);
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 210));
      await noteCollaborators(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot);
      // Por último: com o canal ligado antes, cada aceite acima mandaria mensagem ao cliente.
      const phoneNumberId = await whatsappChannel(lot);
      await apiEnableCollaboratorAssistant(lot.api);
      lot.note('WhatsApp da empresa', `número de teste ${phoneNumberId}, com o assistente do colaborador ligado, sem pedir vínculo do telefone`);
    },
  },
  {
    flow: '6.28',
    summary: '4 festas aceitas nas próximas semanas, com o mesmo líder confirmado e nenhum pedido do cliente: a primeira com o bloco "Brincadeiras dirigidas" e o repertório vazio; a segunda com o bloco e 30 brincadeiras principais; a terceira sem bloco; a quarta com o bloco e a terceira brincadeira do banco como principal, sem cadeado; mais as 3 brincadeiras ativas do banco e o acesso ao Portal de cada colaborador.',
    run: async (lot) => {
      await requestedGameParties(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.29',
    summary: '5 festas com o pedido obrigatório "Cor da roupa da equipe: Azul": 3 de hoje em andamento (uma com o líder e um colega confirmados, um pedido já marcado pelo gestor e um em aberto a mais; uma para cancelar durante o teste; uma com o líder ainda sem confirmar), 1 agendada com o líder confirmado e 1 encerrada ontem, com um pedido não atendido e a pesquisa a enviar; o add-on de IA com "Voz do cliente" ligado, o acesso ao Portal de cada colaborador e um usuário de cada perfil.',
    run: async (lot) => {
      await notMetRequestParties(lot);
      await feature(lot, 'feature_ai');
      await lot.once('voiceOfClientCard', async () => {
        await apiSetAiFeature(lot.api, 'ai_voice_of_client', true);
        return true;
      });
      await noteCollaborators(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot);
    },
  },
];
