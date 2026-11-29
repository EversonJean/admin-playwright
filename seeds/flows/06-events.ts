import { APIRequestContext } from '@playwright/test';

import { createApiContext, createBearerApiContext, loginViaApi } from '../../helpers/api-client';
import { apiCreateEventCategory, apiSetAiFeature } from '../../helpers/api-entities';
import { apiAssignCollaborator } from '../../helpers/api-event-flow';
import { apiPutRainPlan, apiSetOpenAirVenue, apiSetShelteredVenue } from '../../helpers/rain-plan';
import { assertOk } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  activities,
  checklistEvents,
  clients,
  collaborators,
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
  sentBudgets,
  splitInThree,
  staffEvents,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCollaborators, notePortalUsers } from '../lib/notes';
import { brDate, dayPlus, VENUES } from '../lib/random';
import { games, noteGames, repertoireSlot, SeededGame } from './02-catalog';

/**
 * Tipo de evento com modelo de repertório (PUT de estado completo): duas
 * brincadeiras no bloco, a primeira fixada, e uma reserva sem bloco (cai no
 * primeiro bloco da festa).
 */
function categoryWithRepertoireTemplate(lot: Lot, slot: Named, bank: SeededGame[]): Promise<Named> {
  // Etapa 301: cadastro, um por lote (`lot.once`), para o 6.12, o 6.13 e o
  // 13.10 carregados juntos não repetirem o nome do tipo de evento.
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
 * Etapa 300 (fluxo 6.12) — três festas aceitas com o bloco (a primeira do tipo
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
async function portalSession(lot: Lot, collaboratorId: string): Promise<APIRequestContext> {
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
 * Etapa 301 (fluxo 6.13) — o que o gestor avalia: a Festa 1 definida pelo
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
 * Etapa 303 (fluxo 6.14) — a versão de chuva do repertório nos três estados de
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
 * Etapa 304 (fluxo 6.15) — sugestões do repertório pelo banco e pela IA: o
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
    summary: '3 festas aceitas, cada uma com o link público do formulário pós-aceite ainda não preenchido.',
    run: async (lot) => {
      const events = await acceptedEvents(lot);
      const links = await formLinks(lot, events);
      noteEvents(lot, 'aceita', events, (_, i) => `link do formulário: ${links[i]}`);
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
    summary: '3 festas aceitas com o bloco "Brincadeiras dirigidas" (40 min, preenchido pelo repertório) e líder e apoio escalados, a primeira de um tipo de evento com modelo de repertório (duas brincadeiras, uma fixada, e uma reserva), uma festa sem bloco, uma vendida por pacote e as 3 brincadeiras ativas do banco.',
    run: async (lot) => {
      await repertoireParties(lot);
      await noteGames(lot);
    },
  },
  {
    flow: '6.13',
    summary: '3 festas dos próximos 7 dias com o bloco "Brincadeiras dirigidas" e líder e apoio escalados: uma com o repertório definido pelo escritório, uma definida pelo líder no Portal com uma sugestão do apoio esperando decisão e uma em montagem com uma sugestão do apoio; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco e o acesso ao Portal da equipe.',
    run: async (lot) => {
      await repertoireUnderReview(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.14',
    summary: '3 festas com o bloco "Brincadeiras dirigidas", "Pique-pega" (só ao ar livre) definida e líder e apoio escalados: a primeira amanhã, ao ar livre e com um Plano B pronto que não troca o bloco; a segunda ao ar livre com um Plano B pronto que troca o bloco inteiro; a terceira em local coberto; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco e o acesso ao Portal da equipe.',
    run: async (lot) => {
      await repertoireRainVersion(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.15',
    summary: 'O add-on de IA e o recurso "Repertório com IA" ligados; 3 festas com o bloco "Brincadeiras dirigidas" e líder e apoio escalados: a primeira amanhã, com o modelo da categoria; a segunda ao ar livre, com "Pique-pega" (só ao ar livre) definida, 23 min livres no bloco e um Plano B pronto que não troca o bloco; a terceira com a primeira brincadeira do banco definida; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco e o acesso ao Portal da equipe.',
    run: async (lot) => {
      await repertoireSuggestions(lot);
      await noteGames(lot);
      await notePortalUsers(lot);
    },
  },
];
