import { APIRequestContext } from '@playwright/test';
import { createApiContext, createBearerApiContext, loginViaApi } from '../../helpers/api-client';
import {
  apiCreateEventCategory,
  apiCreateProduct,
  apiSetAiFeature,
  apiCreateActivity,
  apiCreateClient,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiConfirmCollaborator,
  apiStartEvent,
  apiCompleteEvent,
  apiCreateBudget,
  apiCreatePublicEvent,
  apiCreatePublicTicketOrder,
  apiCreateTicketOrderStatusLink,
  apiCreateTicketSaleLink,
  apiCreateTicketType,
  apiListTicketParticipants,
  apiRegisterDeferredTicketSale,
  apiCreatePaymentPlan,
  apiPatchEvent,
  apiSendBudget,
  budgetRequestBody,
} from '../../helpers/api-event-flow';
import {
  completeEventInThePastDirect,
  disableFeatureFlagDirect,
  enableFeatureFlagDirect,
  enableTicketingGatewayDirect,
  expireCollaboratorConfirmationDeadlineDirect,
  fillCheckoutItemsDirect,
  seedCheckoutAiSuggestionsDirect,
  seedUserWithRoleDirect,
  setInstallmentDueDateDirect,
} from '../../helpers/db-helper';
import { apiCancelEvent, apiEnableCollaboratorAssistant } from '../../helpers/event-history';
import { apiReviewEventInfo } from '../../helpers/event-info-review';
import {
  apiPatchFormData,
  apiPutRainPlan,
  apiSetOpenAirVenue,
  apiSetShelteredVenue,
  apiTriggerDailyJob,
  tenantDayPlus,
  apiCreateRainActivity,
  setupRainParty,
} from '../../helpers/rain-plan';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { setupAcceptedEvent, portalDeclineEvent, setupDraftContract, setupFormalizedContract } from '../../helpers/setup-flows';
import { fakeClicksign, fakeOpenAi } from '../../helpers/fake-providers';
import { apiPurchase, apiRegisterActualChildren, putMaterialMargin } from '../../helpers/material-margin';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { completeEventWithMaterialLoss, setupReservedRental } from '../../helpers/rental-preparation';
import {
  addItemBody,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateHomeLocation,
  apiPutRepertoireSettings,
  apiStockIn,
  EventRepertoire,
  itemByTitle,
  itemWithMaterialsBody,
  rainSubstituteBody,
} from '../../helpers/repertoire';
import { receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import {
  contractTemplateName,
  acceptedEvents,
  acceptedEventsAt,
  activities,
  completedEvents,
  completePartyDaysAgo,
  CATEGORY_TASKS,
  checklistEvents,
  clients,
  collaborators,
  communityEvents,
  companyAccounts,
  draftBudgets,
  draftContracts,
  eventCategories,
  extraCompanyApi,
  feature,
  formLinks,
  Named,
  noteBudgets,
  noteEvents,
  noteOwnCompany,
  operationalEvents,
  otherCompanyWithData,
  ownCollaborators,
  ownCompany,
  packages,
  portalUsers,
  products,
  publicEvents,
  reservedRentals,
  roleUsers,
  SeededAccount,
  SeededEvent,
  sentBudgets,
  SIGNUP_PLAN_CODE,
  splitInThree,
  staffEvents,
  startParty,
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
  checkoutCompany,
  checkoutParties,
  checkoutPost,
  checkoutReusableProducts,
  openCheckout,
} from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot, frontLink, noter, NotesFor, openLot } from '../lib/lot';
import { noteCollaborators, noteNamed, notePortalUsers, noteRoleUsers, noteSkills, noteCompany, noteOtherCompany } from '../lib/notes';
import { brDate, dayPlus, VENUES } from '../lib/random';
import { games, noteGames, repertoireSlot, SeededGame } from './02-catalog';
import { noteProposalCompany } from './07-staffing';
import { formalizeManually } from './09-contracts';
import { createTemplate } from './10-finance';

/**
 * Tipo de evento com modelo de repertório (PUT de estado completo): duas
 * brincadeiras no bloco, a primeira fixada, e uma reserva sem bloco (cai no
 * primeiro bloco da festa).
 */
export function categoryWithRepertoireTemplate(lot: Lot, slot: Named, bank: SeededGame[]): Promise<Named> {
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
  /** O nome do `layout` (`Festa 2B`), que diz o estado que a festa recebe. */
  name: string;
  eventId: string;
  eventDate: string;
  leader: Named | null;
  helper: Named | null;
}

/** Etapa 566 — o tipo de cada festa da massa do repertório e o nome dela na anotação. */
export type RepertoireKind = 'template' | 'block' | 'plain' | 'package';

/** As cinco festas de sempre: a do modelo, duas com bloco, uma sem bloco e uma por pacote. */
const REPERTOIRE_LAYOUT: Array<[RepertoireKind, string]> = [
  ['template', 'Festa 1'],
  ['block', 'Festa 2'],
  ['block', 'Festa 3'],
  ['plain', 'Festa 4'],
  ['package', 'Festa 5'],
];

const REPERTOIRE_KIND_LABEL: Record<RepertoireKind, string> = {
  template: 'com bloco e modelo',
  block: 'com bloco',
  plain: 'sem bloco',
  package: 'vendida por pacote',
};

/**
 * Etapa 300 (fluxo 6.22) — três festas aceitas com o bloco (a primeira do tipo
 * de evento com modelo), cada uma com líder e apoio escalados, e duas para os
 * vazios: uma sem bloco e uma vendida também por pacote. Etapa 301: `prefix`
 * separa as anotações de cada fluxo no mesmo lote e `dayOffsets` põe as festas
 * dentro da janela dos avisos (`REPERTOIRE_LOOKAHEAD_DAYS`, 7 dias) quando o
 * fluxo precisa dela. Etapa 566: `layout` troca as cinco por uma festa para
 * cada cenário que consome a sua (nome de cada uma na anotação), e `notes`
 * repassa o `for` de cada festa, na ordem do `layout`.
 */
export async function repertoireParties(
  lot: Lot,
  opts: { prefix?: string; dayOffsets?: number[]; layout?: Array<[RepertoireKind, string]>; notes?: NotesFor } = {},
): Promise<RepertoireParty[]> {
  const [cs, team, bank, slot] = [await clients(lot), await collaborators(lot), await games(lot), await repertoireSlot(lot)];
  const category = await categoryWithRepertoireTemplate(lot, slot, bank);
  const plain = (await activities(lot))[0]!;
  const pkg = (await packages(lot))[0]!;
  const prefix = opts.prefix ?? '';
  const note = noter(lot, opts.notes);
  const kinds: Record<RepertoireKind, { activityIds: string[]; eventCategoryId?: string; packageId?: string; detail: string }> = {
    template: { activityIds: [slot.id], eventCategoryId: category.id, detail: `bloco ${slot.name} (40 min) · tipo de evento ${category.name}: a aba abre com o modelo` },
    block: { activityIds: [slot.id], detail: `bloco ${slot.name} (40 min)` },
    plain: { activityIds: [plain.id], detail: `só a atividade ${plain.name}, sem a marca de bloco` },
    package: { activityIds: [plain.id], packageId: pkg.id, detail: `pacote ${pkg.name} e a atividade ${plain.name}, nenhuma marcada como bloco` },
  };
  const layout = opts.layout ?? REPERTOIRE_LAYOUT;
  const venues = lot.rng.take(VENUES, layout.length);
  const out: RepertoireParty[] = [];
  for (let i = 0; i < layout.length; i++) {
    const [kind, name] = layout[i]!;
    const party = { label: `${prefix}${name} (${REPERTOIRE_KIND_LABEL[kind]})`, ...kinds[kind] };
    const client = cs[i % cs.length]!;
    // Etapa 566 — no fuso da empresa: "amanhã" é o dia em que o clima de teste chove (6.24, 6.25).
    const date = lot.freeDay(tenantDayPlus(opts.dayOffsets?.[i] ?? 22 + i * 7));
    const accepted = await setupAcceptedEvent(lot.api, {
      clientId: client.id,
      activityIds: party.activityIds,
      budget: {
        eventDate: date,
        childrenCount: 12,
        eventLocation: venues[i % venues.length]!,
        ...(party.eventCategoryId ? { eventCategoryId: party.eventCategoryId } : {}),
        ...(party.packageId ? { packageId: party.packageId } : {}),
      },
    });
    let staff = '';
    let leader: Named | null = null;
    let helper: Named | null = null;
    if (kind === 'template' || kind === 'block') {
      leader = team[i % team.length]!;
      helper = team[(i + 1) % team.length]!;
      await apiAssignCollaborator(lot.api, accepted.eventId, leader.id, { isLeader: true });
      await apiAssignCollaborator(lot.api, accepted.eventId, helper.id);
      staff = ` · líder ${leader.name}, apoio ${helper.name} (aguardando confirmação)`;
    }
    note(party.label, `Cliente ${client.name} · ${brDate(date)} · ${venues[i % venues.length]!} · ${party.detail}${staff}`);
    out.push({ label: party.label, name, eventId: accepted.eventId, eventDate: date, leader, helper });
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
export async function portalAddGame(api: APIRequestContext, eventId: string, gameId: string, slotActivityId: string, what: string): Promise<void> {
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
 * do Início. Etapa 566: o estado vai pelo nome do `layout` ("Festa 1…",
 * "Festa 2…", "Festa 3…"), uma festa por cenário que consome a sua.
 */
async function repertoireUnderReview(
  lot: Lot,
  opts: { layout?: Array<[RepertoireKind, string]>; dayOffsets?: number[]; notes?: NotesFor } = {},
): Promise<RepertoireParty[]> {
  const parties = await repertoireParties(lot, { prefix: 'Avaliação: ', dayOffsets: opts.dayOffsets ?? [5, 6, 7, 40, 47], layout: opts.layout, notes: opts.notes });
  const [bank, slot] = [await games(lot), await repertoireSlot(lot)];

  for (const party of parties.filter((p) => p.name.startsWith('Festa 1'))) {
    await assertOk(await lot.api.post(`/api/events/${party.eventId}/repertoire/define`), `definir o repertório da ${party.name}`);
    lot.note(`${party.label}: situação`, 'Definido pelo escritório: "Aguardando sua avaliação" na aba');
  }

  for (const party of parties.filter((p) => p.name.startsWith('Festa 2'))) {
    const leader = await portalSession(lot, party.leader!.id);
    const helper = await portalSession(lot, party.helper!.id);
    try {
      await portalAddGame(helper, party.eventId, bank[1]!.id, slot.id, `sugerir pelo Portal na ${party.name}`);
      await portalAddGame(leader, party.eventId, bank[0]!.id, slot.id, `incluir pelo Portal na ${party.name}`);
      await assertOk(await leader.post(`/api/portal/my-events/${party.eventId}/repertoire/define`), `marcar definido na ${party.name}`);
    } finally {
      await leader.dispose();
      await helper.dispose();
    }
    lot.note(`${party.label}: situação`, `Definido por ${party.leader!.name} no Portal, com ${bank[0]!.name}; sugestão de ${party.helper!.name} (${bank[1]!.name}) esperando decisão`);
  }

  for (const party of parties.filter((p) => p.name.startsWith('Festa 3'))) {
    const helper = await portalSession(lot, party.helper!.id);
    try {
      await portalAddGame(helper, party.eventId, bank[2]!.id, slot.id, `sugerir pelo Portal na ${party.name}`);
    } finally {
      await helper.dispose();
    }
    lot.note(`${party.label}: situação`, `Em montagem, com a sugestão de ${party.helper!.name} (${bank[2]!.name}) esperando decisão`);
  }
  return parties;
}

/** Etapa 303 — a brincadeira só ao ar livre que a versão de chuva cobra. */
const OUTDOOR_GAME = { title: 'Pique-pega', durationMinutes: 15 };

/** Etapa 303 — o gestor inclui "Pique-pega" (livre, só ao ar livre) como principal definida; devolve o id do item. */
async function addOutdoorGame(lot: Lot, eventId: string, slotActivityId: string, label: string): Promise<string> {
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
  return itemByTitle(await readJson<EventRepertoire>(res), OUTDOOR_GAME.title).id!;
}

/**
 * Etapa 303 (fluxo 6.24) — a versão de chuva do repertório nos três estados de
 * partida: a Festa 1 amanhã (o dia em que o clima de teste chove), ao ar livre
 * e com um Plano B pronto que não troca o bloco (versão aberta, para
 * escolher a substituta, ativar o Plano B e receber o aviso de chuva); a Festa
 * 2 ao ar livre com um Plano B pronto que troca o bloco inteiro; a Festa 3 em local
 * coberto (versão recolhida). As três com "Pique-pega" (só ao ar livre)
 * definida no bloco e líder e apoio com acesso ao Portal. Etapa 566: o estado
 * vai pelo nome do `layout`, uma festa por cenário que consome a sua: a
 * "Festa 1C" com uma segunda brincadeira só ao ar livre (6.24 CF-07) e a
 * "Festa 1F" com uma substituta livre (CF-08).
 */
async function repertoireRainVersion(
  lot: Lot,
  opts: { layout?: Array<[RepertoireKind, string]>; dayOffsets?: number[]; notes?: NotesFor; withBankSubstitute?: string } = {},
): Promise<RepertoireParty[]> {
  const parties = await repertoireParties(lot, { prefix: 'Chuva: ', dayOffsets: opts.dayOffsets ?? [1, 6, 7, 40, 47], layout: opts.layout, notes: opts.notes });
  const slot = await repertoireSlot(lot);
  const url = (party: RepertoireParty) => adminRepertoireUrl(party.eventId);
  const planB = 'Plano B pronto com "Cinema de almofadas" (não troca o bloco)';

  for (const party of parties) {
    if (party.name.startsWith('Festa 1')) {
      await apiSetOpenAirVenue(lot.api, party.eventId);
      const outdoorId = await addOutdoorGame(lot, party.eventId, slot.id, party.label);
      await apiPutRainPlan(lot.api, party.eventId, [{ title: 'Cinema de almofadas', durationMinutes: 30 }]);
      if (party.name === opts.withBankSubstitute) {
        // Etapa 566 (6.24 CF-06) — como o spec E31: substituta do banco, de local fechado, com material.
        const product = await apiCreateProduct(lot.api, { name: `Lenço da chuva ${lot.id}` });
        const game = await apiCreateGame(lot.api, {
          name: `Mímica com lenço ${lot.id}`,
          durationMinutes: 15,
          indoorSuitability: 'Indoor',
          materials: [{ productId: product.id, title: product.name, quantityMode: 'Fixed', quantity: 3 }],
        });
        await apiAddItem(lot.api, url(party), rainSubstituteBody({ slotActivityId: slot.id, replacesItemId: outdoorId, gameId: game.id }), game.name);
        lot.note(`${party.label}: chuva`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida, com a substituta "${game.name}" do banco (local fechado, 3 "${product.name}") escolhida pelo gestor · ${planB}: "Se chover" aberta e completa`);
      } else if (party.name === 'Festa 1C') {
        // Etapa 566 (6.24 CF-07) — duas só ao ar livre: o apoio sugere a substituta de uma e o líder escolhe a da outra.
        const second = `Pega-bandeira ${lot.id}`;
        await apiAddItem(lot.api, url(party), addItemBody({ slotActivityId: slot.id, title: second, durationMinutes: 15, indoorSuitability: 'OutdoorOnly' }), second);
        lot.note(`${party.label}: chuva`, `Local ao ar livre · ${OUTDOOR_GAME.title} e "${second}" (15 min, só ao ar livre) definidas, as duas sem substituta · ${planB}: "Se chover" aberta e incompleta`);
      } else if (party.name === 'Festa 1F') {
        // Etapa 566 (6.24 CF-08) — a substituta que sai junto quando a principal é removida.
        const substitute = `Mímica sem material ${lot.id}`;
        await apiAddItem(lot.api, url(party), rainSubstituteBody({ slotActivityId: slot.id, replacesItemId: outdoorId, title: substitute, durationMinutes: 15 }), substitute);
        lot.note(`${party.label}: chuva`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida, com a substituta livre "${substitute}" (15 min) escolhida pela carga · ${planB}: "Se chover" aberta e completa`);
      } else {
        lot.note(`${party.label}: chuva`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida, sem substituta · ${planB}: "Se chover" aberta e incompleta`);
      }
    } else if (party.name.startsWith('Festa 2')) {
      await apiSetOpenAirVenue(lot.api, party.eventId);
      await addOutdoorGame(lot, party.eventId, slot.id, party.label);
      await apiPutRainPlan(lot.api, party.eventId, [{ title: 'Oficina de massinha', replacesActivityId: slot.id, durationMinutes: 40 }]);
      lot.note(`${party.label}: chuva`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida · Plano B pronto com "Oficina de massinha" no lugar de ${slot.name}: o bloco aparece como substituído`);
    } else if (party.name.startsWith('Festa 3')) {
      await apiSetShelteredVenue(lot.api, party.eventId);
      await addOutdoorGame(lot, party.eventId, slot.id, party.label);
      lot.note(`${party.label}: chuva`, `Local coberto · ${OUTDOOR_GAME.title} definida: "Se chover" recolhida, opcional`);
    }
  }
  return parties;
}

/**
 * Etapa 304 (fluxo 6.25) — sugestões do repertório pelo banco e pela IA: o
 * add-on de IA e o recurso "Repertório com IA" ligados na Central de IA; a
 * Festa 1 amanhã, com o modelo da categoria (rascunho), para o Portal e a lista
 * congelada; a Festa 2 ao ar livre, com "Pique-pega" definida e um Plano B
 * pronto que não troca o bloco (sobram 23 dos 40 min, para "Sugerir com IA",
 * "Completar materiais" e "Tornar à prova de chuva"); a Festa 3 com a primeira
 * brincadeira do banco definida, para as reservas de energia diferente e o
 * teto de sugestões com IA. Etapa 566: o estado vai pelo nome do `layout`,
 * uma festa por cenário que consome a sua.
 */
async function repertoireSuggestions(
  lot: Lot,
  opts: { layout?: Array<[RepertoireKind, string]>; dayOffsets?: number[]; notes?: NotesFor } = {},
): Promise<RepertoireParty[]> {
  await feature(lot, 'feature_ai');
  await apiSetAiFeature(lot.api, 'ai_repertoire', true);
  lot.note('Repertório com IA', 'add-on de IA ligado e o recurso "Repertório com IA" ligado na Central de IA');

  const parties = await repertoireParties(lot, { prefix: 'Sugestões: ', dayOffsets: opts.dayOffsets ?? [1, 5, 6, 40, 47], layout: opts.layout, notes: opts.notes });
  const [bank, slot] = [await games(lot), await repertoireSlot(lot)];

  for (const party of parties.filter((p) => p.name.startsWith('Festa 2'))) {
    await apiSetOpenAirVenue(lot.api, party.eventId);
    await addOutdoorGame(lot, party.eventId, slot.id, party.label);
    await apiPutRainPlan(lot.api, party.eventId, [{ title: 'Cinema de almofadas', durationMinutes: 30 }]);
    lot.note(`${party.label}: sugestões`, `Local ao ar livre · ${OUTDOOR_GAME.title} definida (${OUTDOOR_GAME.durationMinutes} min + 2 de troca): sobram 23 dos 40 min do bloco · Plano B pronto com "Cinema de almofadas" (não troca o bloco): a aba "Se chover" existe`);
    if (party.name === 'Festa 2A') {
      const own = await suggestionGames(lot);
      lot.note(`${party.label}: brincadeiras do banco`, `cabem nos 23 min: "${own.defined.name}", "${own.sameEnergy.name}" e "${own.otherEnergy.name}" (10 min cada); passa do tempo do bloco: "${own.long.name}" (30 min)`);
    }
  }

  for (const party of parties.filter((p) => p.name.startsWith('Festa 3'))) {
    // Etapa 566 (6.25 CF-02) — a ordem das reservas por energia se compara entre brincadeiras do fluxo.
    const own = party.name === 'Festa 3A' ? await suggestionGames(lot) : null;
    const game = own ? own.defined : bank[0]!;
    const res = await lot.api.post(`/api/events/${party.eventId}/repertoire/items`, {
      data: { gameId: game.id, title: null, notes: null, durationMinutes: null, slotActivityId: slot.id, role: 'Main', indoorSuitability: null, materials: null },
    });
    await assertOk(res, `incluir ${game.name} na ${party.label}`);
    lot.note(
      `${party.label}: sugestões`,
      own
        ? `"${own.defined.name}" (Calma) definida no bloco · no banco, "${own.otherEnergy.name}" (Agitada) e "${own.sameEnergy.name}" (Calma), as duas de 10 min: nas sugestões de reserva, a de energia diferente vem antes`
        : `${bank[0]!.name} definida no bloco: nas sugestões de reserva, a energia diferente da dela vem antes`,
    );
  }
  return parties;
}

/**
 * Etapa 566 (6.25, CF-01 e CF-02) — brincadeiras do banco criadas pelo fluxo,
 * para o resultado não depender das 3 sorteadas pelo `games`: uma de 30 min
 * (passa dos 23 min livres da Festa 2A) e três de 10 min, uma calma para
 * definir na Festa 3A, outra calma e uma agitada. Cadastro, uma vez por lote.
 */
function suggestionGames(lot: Lot): Promise<{ long: Named; defined: Named; sameEnergy: Named; otherEnergy: Named }> {
  return lot.once('suggestionGames', async () => {
    const create = async (name: string, durationMinutes: number, energy: 'Calm' | 'Moderate' | 'Agitated'): Promise<Named> => {
      const res = await lot.api.post('/api/repertoire/games', {
        data: { name, rules: 'Brincadeira da massa de teste.', minAge: 3, maxAge: 12, minChildren: 4, maxChildren: 20, durationMinutes, indoorSuitability: 'Indoor', energy, materials: [] },
      });
      await assertOk(res, `criar a brincadeira ${name} (massa 6.25)`);
      return { id: (await readJson<{ id: string }>(res)).id, name };
    };
    return {
      long: await create(`Gincana longa ${lot.id}`, 30, 'Moderate'),
      defined: await create(`Seu mestre mandou ${lot.id}`, 10, 'Calm'),
      sameEnergy: await create(`Escravos de Jó ${lot.id}`, 10, 'Calm'),
      otherEnergy: await create(`Morto-vivo ${lot.id}`, 10, 'Agitated'),
    };
  });
}

/**
 * Etapa 566 — empresa própria com a massa inteira de um cenário (outro lote,
 * pelo `openLot`, com o id derivado do lote para a carga refeita com `--lot`
 * sair igual), para o cenário que muda parâmetro, add-on, recurso da Central
 * de IA ou o modelo do checkout, ou que soma um conjunto: a empresa do lote
 * fica no padrão com que os outros fluxos contam. `tag`: dois dígitos hex
 * (o id do lote vira a semente do sorteio). As anotações do outro lote não vão
 * ao relatório: quem chama anota no lote e os logins dele entram em "Como entrar".
 */
export async function inOwnCompany<T>(lot: Lot, tag: string, build: (own: Lot) => Promise<T>): Promise<{ company: Lot['company']; result: T }> {
  const own = await openLot(`${lot.id}${tag}`);
  try {
    const result = await build(own);
    for (const login of own.logins) lot.addLogin({ ...login, role: `${login.role} (empresa ${own.company.name})` });
    return { company: own.company, result };
  } finally {
    await own.dispose();
  }
}

/** O login do dono de uma empresa própria, para a anotação. */
export function ownerLogin(company: { email: string; password: string }): string {
  return `Login do dono: ${company.email} · Senha: ${company.password}`;
}

/**
 * Etapa 566 (6.23, CF-07 e CE-08) — a brincadeira "Pintura coletiva" definida
 * no bloco com quatro materiais para 6 unidades cada: um produto com 12 no
 * Principal, um com 4 no Principal e 2 na casa do apoio da festa, um sem saldo
 * e um em texto livre. Devolve a anotação.
 */
export async function stockMaterialParty(lot: Lot, party: RepertoireParty): Promise<string> {
  const slot = await repertoireSlot(lot);
  const names = [`Giz de cera ${lot.id}`, `Fita crepe ${lot.id}`, `Tinta guache ${lot.id}`];
  const ids: string[] = [];
  for (const name of names) ids.push((await apiCreateProduct(lot.api, { name, unitCost: 3 })).id);
  await apiStockIn(lot.api, ids[0]!, 12);
  await apiStockIn(lot.api, ids[1]!, 4);
  const home = await apiCreateHomeLocation(lot.api, party.helper!.id, `Casa de ${party.helper!.name}`);
  await apiStockIn(lot.api, ids[1]!, 2, home);
  const res = await lot.api.post(`/api/events/${party.eventId}/repertoire/items`, {
    data: itemWithMaterialsBody({
      slotActivityId: slot.id,
      title: 'Pintura coletiva',
      durationMinutes: 20,
      materials: [
        ...names.map((title, i) => ({ productId: ids[i]!, title, quantityMode: 'Fixed' as const, quantity: 6 })),
        { productId: null, title: 'Papel kraft', quantityMode: 'Reusable' as const },
      ],
    }),
  });
  await assertOk(res, `incluir "Pintura coletiva" na ${party.label}`);
  return `"Pintura coletiva" definida com 6 de cada material: ${names[0]} (12 no Principal), ${names[1]} (4 no Principal e 2 na "Casa de ${party.helper!.name}", o apoio), ${names[2]} (sem saldo) e "Papel kraft" (texto livre)`;
}

/**
 * Etapa 566 (6.16) — um material retornável com saldo no estoque e a atividade
 * que o leva na lista "o que levar": a festa concluída gera a conferência de
 * materiais (o molde é o `setupReusableMaterialActivity` do e2e, com os nomes
 * da massa no lugar dos sorteados por hora).
 */
export async function reusableMaterialActivity(api: APIRequestContext, lotId: string): Promise<{ productId: string; productName: string; activity: Named }> {
  const productName = `Cadeirinha dobrável ${lotId}`;
  const product = await apiCreateProduct(api, { name: productName, unitCost: 20, isReusable: true });
  await apiStockIn(api, product.id, 30);
  const name = `Gincana com cadeirinhas ${lotId}`;
  const activity = await apiCreateActivity(api, { name, activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: true }] });
  return { productId: product.id, productName, activity: { id: activity.id, name } };
}

/**
 * Etapa 566 (6.7, CF-05 a CF-07 e CE-08) — festa de 20 crianças com o bloco do
 * repertório e duas brincadeiras principais e uma de reserva, cada uma com
 * "Bexiga" a 1 por criança, e a margem da festa zerada: a linha principal soma 40.
 */
async function balloonRepertoireParty(lot: Lot, label: string, dayOffset: number, noteFor: { for: string[] }): Promise<void> {
  const slot = await repertoireSlot(lot);
  const balloon = await lot.once('balloonProduct67', async () => {
    const name = `Bexiga ${lot.id}`;
    return { id: (await apiCreateProduct(lot.api, { name, unitCost: 1 })).id, name };
  });
  const client = (await clients(lot))[0]!;
  const date = lot.freeDay(dayPlus(dayOffset));
  const { eventId } = await setupAcceptedEvent(lot.api, { clientId: client.id, activityIds: [slot.id], budget: { eventDate: date, childrenCount: 20, eventLocation: lot.rng.pick(VENUES) } });
  const material = [{ productId: balloon.id, title: balloon.name, quantityMode: 'PerChild' as const, quantity: 1 }];
  for (const [title, role] of [['Corrida das bexigas', 'Main'], ['Estoura-bexiga', 'Main'], ['Bexiga no ar', 'Reserve']] as const) {
    const res = await lot.api.post(`/api/events/${eventId}/repertoire/items`, { data: itemWithMaterialsBody({ slotActivityId: slot.id, title, role, materials: material }) });
    await assertOk(res, `incluir "${title}" na ${label} (massa 6.7)`);
  }
  await assertOk(await putMaterialMargin(lot.api, eventId, 0), `zerar a margem da ${label} (massa 6.7)`);
  lot.note(label, `Cliente ${client.name} · ${brDate(date)} · 20 crianças · bloco ${slot.name} com "Corrida das bexigas" e "Estoura-bexiga" (principais) e "Bexiga no ar" (reserva), cada uma com ${balloon.name} a 1 por criança · margem da festa: 0`, noteFor);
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
 * Etapa 566: `kinds` diz o estado de cada festa, uma por cenário que consome a
 * sua (`owner` = a 1, `auto` = a 2, `notDone` = a 3, `open` = a 4).
 */
type ReviewKind = 'owner' | 'auto' | 'notDone' | 'open';

async function checkoutReviewParties(lot: Lot, kinds: ReviewKind[]): Promise<SeededEvent[]> {
  await roleUsers(lot);
  const parties = (await checkoutParties(lot, kinds.length, 46, 'R')).map((p) => p.party);
  for (let i = 0; i < parties.length; i++) {
    const party = parties[i]!;
    if (kinds[i] === 'owner') await concludeByOwner(lot, party.id);
    if (kinds[i] === 'auto' || kinds[i] === 'open') await openCheckout(lot, party.id);
    if (kinds[i] === 'auto' || kinds[i] === 'notDone') completeEventInThePastDirect(party.id, CHECKOUT_COMPLETED_HOURS_AGO);
  }
  await apiTriggerDailyJob(lot.api);
  return parties;
}

/** O que dizer de cada festa do `checkoutReviewParties`, pelo estado. */
const REVIEW_KIND_TEXT: Record<ReviewKind, string> = {
  owner: `checkout concluído pelo dono · acrescentado "${CHECKOUT_TEAM_ITEM}" · um descarte com motivo · avaliação do cliente 4`,
  auto: 'encerrada ontem · checkout "Concluído automaticamente" pelo ciclo diário',
  notDone: 'encerrada ontem sem checkout · "Checkout não feito"',
  open: 'checkout aberto',
};

/** Etapa 296 (6.19): o dono acrescenta o item da equipe, avalia, descarta com motivo e conclui. */
async function concludeByOwner(lot: Lot, eventId: string): Promise<void> {
  await checkoutPost(lot, eventId, 'items', { title: CHECKOUT_TEAM_ITEM, description: null, kind: 'Task' });
  const items = await openCheckout(lot, eventId);
  const team = items.find((i) => i.title === CHECKOUT_TEAM_ITEM);
  if (team) await checkoutPost(lot, eventId, `items/${team.id}/resolve`, { status: 'Done', note: null, rating: null });
  const rating = items.find((i) => i.kind === 'ClientRating');
  if (rating) {
    await checkoutPost(lot, eventId, `items/${rating.id}/resolve`, { status: 'Done', note: 'Adorou a equipe', rating: 4 });
  }
  const dismissible = items.find((i) => i.title === 'Combinar a retirada dos brinquedos que ficaram');
  if (dismissible) {
    await checkoutPost(lot, eventId, `items/${dismissible.id}/dismiss`, { reason: 'Nenhum brinquedo ficou no local' });
  }
  await checkoutPost(lot, eventId, 'conclude');
}

/** Anota as festas do `checkoutReviewParties` (`prefix` separa as de cada empresa). */
function noteReviewParties(lot: Lot, prefix: string, parties: SeededEvent[], kinds: ReviewKind[], opts?: NotesFor): void {
  const note = noter(lot, opts);
  parties.forEach((e, i) => {
    const kind = kinds[i]!;
    // "Ontem" do `completeEventInThePastDirect` (`current_date - 1` no fuso do Postgres, o da empresa): o dayPlus é UTC.
    const when = kind === 'auto' || kind === 'notDone' ? `ontem (${brDate(tenantDayPlus(-1))})` : brDate(e.eventDate);
    note(`${prefix}Festa ${i + 1}`, `Cliente ${e.clientName} · ${when} · ${e.venue} · ${REVIEW_KIND_TEXT[kind]} · aba "Checkout"`);
  });
}

/**
 * Quatro segundas-feiras seguidas a partir de `fromDay` dias, marcadas como
 * usadas no lote (massa 6.4): nenhuma outra festa do lote cai nelas.
 */
function mondays(lot: Lot, fromDay: number): string[] {
  const start = new Date(`${dayPlus(fromDay)}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() + ((8 - start.getUTCDay()) % 7));
  return [0, 1, 2, 3].map((week) => {
    const date = new Date(start.getTime() + week * 7 * 86_400_000).toISOString().slice(0, 10);
    lot.freeDay(date);
    return date;
  });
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

/** `yyyy-MM-dd`, `weeks` semanas depois. */
function weeksAfter(date: string, weeks: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + weeks * 7 * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Primeira data de uma série semanal de 4, longe das datas dos outros fluxos;
 * as 3 semanas seguintes ficam marcadas como usadas para nenhuma outra festa do
 * lote cair no mesmo dia.
 */
function weeklyAnchor(lot: Lot, firstDay: number): { anchor: string; weekday: (typeof WEEKDAY_NAMES)[number] } {
  const anchor = lot.freeDay(dayPlus(firstDay + lot.rng.int(0, 6)));
  for (const week of [1, 2, 3]) lot.freeDay(weeksAfter(anchor, week));
  return { anchor, weekday: WEEKDAY_NAMES[new Date(`${anchor}T12:00:00Z`).getUTCDay()]! };
}

/** Série semanal de 4 festas aceita pelo cliente (6.12 e 6.30): a frase da nota e a primeira festa. */
async function weeklySeries(lot: Lot, client: Named, activity: Named, firstDay: number): Promise<{ line: string; eventId: string }> {
  const { anchor, weekday } = weeklyAnchor(lot, firstDay);
  const { eventId } = await setupAcceptedEvent(lot.api, {
    clientId: client.id,
    activityIds: [activity.id],
    budget: { eventDate: anchor, startTime: '15:00', endTime: '19:00', childrenCount: 15, recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 } },
  });
  return { line: `Cliente ${client.name} · 4 festas, uma por semana, a partir de ${brDate(anchor)} · 15:00 às 19:00 · atividade ${activity.name}`, eventId };
}

function seriesUrl(lot: Lot, seriesId: string): string {
  return `${lot.frontUrl}/app/events/series/${seriesId}`;
}

/** Etapa 569 (6.30) — a série semanal com o endereço do detalhe dela. */
async function weeklySeriesWithUrl(lot: Lot, index: number, firstDay: number): Promise<string> {
  const [cs, acts] = [await clients(lot), await activities(lot)];
  const { line, eventId } = await weeklySeries(lot, cs[index % cs.length]!, acts[index % acts.length]!, firstDay);
  const res = await lot.api.get(`/api/events/${eventId}`);
  await assertOk(res, 'GET /api/events/{id} (massa 6.30)');
  return `${line} · ${seriesUrl(lot, (await readJson<{ seriesId: string }>(res)).seriesId)}`;
}

/** Etapa 569 (6.30 CF-01) — série da agenda, sem orçamento: 4 compromissos externos semanais. */
async function agendaSeries(lot: Lot, firstDay: number): Promise<string> {
  const { anchor, weekday } = weeklyAnchor(lot, firstDay);
  const location = lot.rng.pick(VENUES);
  const res = await lot.api.post('/api/events/operational/recurrence', {
    data: {
      event: { kind: 'ExternalCommitment', eventDate: anchor, startTime: '09:00', endTime: '12:00', location, clientId: null, childrenCount: 10 },
      recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 },
      selectedDates: [0, 1, 2, 3].map((week) => weeksAfter(anchor, week)),
    },
  });
  await assertOk(res, 'POST /api/events/operational/recurrence (massa 6.30)');
  return `4 compromissos externos, um por semana, a partir de ${brDate(anchor)} · 09:00 às 12:00 · ${location} · ${seriesUrl(lot, (await readJson<{ seriesId: string }>(res)).seriesId)}`;
}

/**
 * Etapa 569 (6.31) — empresa própria com a venda de ingressos, um evento, o
 * lote de ingresso, o link de venda e um pedido Pix à espera do pagamento (a
 * página que mostra ou não o "Pagar com cartão"). `gateway`: sem credencial,
 * com uma chave inventada salva (sem teste) ou com o cartão ativo; o teste de
 * conexão chama o Asaas de verdade, então o ativo vai por SQL.
 */
async function cardCompany(lot: Lot, tag: string, gateway: 'none' | 'saved' | 'active'): Promise<{ account: SeededAccount; parts: string[] }> {
  const { account, api } = await ownCompany(lot, tag);
  const anon = await createApiContext();
  try {
    enableFeatureFlagDirect(account.tenantId, 'feature_ticketing');
    await apiSetSettingParameter(api, 'TICKETING_PIX_KEY', account.email);
    const title = `Festa na praça ${lot.id}`;
    const date = dayPlus(50);
    const event = await apiCreatePublicEvent(api, { title, eventDate: date });
    const type = await apiCreateTicketType(api, event.id, { name: 'Pulseira criança', price: 40 });
    const link = await apiCreateTicketSaleLink(api, event.id);
    const order = await apiCreatePublicTicketOrder(anon, link.token, type.id, { intent: 'PixNow', responsibleName: `Comprador do cartão ${lot.id}` });
    if (gateway !== 'none') {
      await assertOk(
        await api.put('/api/ticketing/gateway', { data: { kind: 'Asaas', apiKey: 'fake-asaas-key-e2e', webhookSecret: 'fake-webhook-secret-e2e', isSandbox: true } }),
        'PUT /api/ticketing/gateway (massa 6.31)',
      );
    }
    if (gateway === 'active') enableTicketingGatewayDirect(account.tenantId);
    return { account, parts: [`evento "${title}" em ${brDate(date)}, com a venda aberta`, `página do pedido pendente (Pix): ${frontLink(lot, link.url)}?order=${order.statusToken}`] };
  } finally {
    await anon.dispose();
    await api.dispose();
  }
}

export const eventSeeds: FlowSeed[] = [
  {
    flow: '6.1',
    summary: '4 orçamentos enviados com link público (aceitar cada um cria a festa sozinho), um deles com o modelo de parcelas "Parcelado em 2", 3 orçamentos em rascunho, 3 festas que já nasceram de um aceite, os logins do Portal e uma empresa própria sem nenhuma festa.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot), { for: [['CF-01', 'CF-02', 'CE-04', 'CE-05'], [], ['CE-02']] });
      // CF-03: um modelo de parcelas que não é o padrão (a empresa do lote segue sem padrão) e um orçamento enviado com ele.
      const termsName = `Parcelado em 2 ${lot.id}`;
      const termsId = await createTemplate(lot.api, termsName, false);
      const [termsClient] = await clients(lot);
      const [termsActivity] = await activities(lot);
      const termsDate = lot.freeDay(dayPlus(37));
      const termsBody = { ...budgetRequestBody({ clientId: termsClient!.id, activityIds: [termsActivity!.id], eventDate: termsDate, eventLocation: lot.rng.pick(VENUES) }), paymentTermsTemplateId: termsId };
      const termsRes = await lot.api.post('/api/budgets', { data: termsBody });
      await assertOk(termsRes, 'criar o orçamento com o modelo de parcelas');
      const termsSent = await apiSendBudget(lot.api, (await readJson<{ id: string }>(termsRes)).id);
      lot.note(
        'Orçamento parcelado (enviado)',
        `Cliente ${termsClient!.name} · ${brDate(termsDate)} · atividade ${termsActivity!.name} · modelo de parcelas "${termsName}" (Sinal 50% no aceite, Saldo 50% 7 dias antes da festa) · link do cliente: ${frontLink(lot, termsSent.publicUrl)}`,
        { for: ['CF-03'] },
      );
      noteBudgets(lot, 'rascunho, nunca enviado', await draftBudgets(lot, 75), { for: [['CE-01'], [], []] });
      noteEvents(lot, 'criada pelo aceite', await acceptedEvents(lot, 50));
      noteCompany(lot, { for: ['CE-03'] });
      await notePortalUsers(lot, { for: [['CE-04'], [], []] });
      const [empty] = await companyAccounts(lot, 'semfesta61', 1, { confirmed: true, onboarded: true });
      lot.note(`Empresa sem festa: ${empty!.name}`, `Login do dono: ${empty!.email} · Senha: ${empty!.password} · nenhuma festa`, { for: ['CE-05'] });
    },
  },
  {
    flow: '6.2',
    summary: '1 festa aceita com equipe escalada e um brinquedo reservado para ela (com o add-on de locação ligado), 3 bloqueios de agenda, 1 festa cancelada com motivo, 1 festa com contrato formalizado, 1 festa concluída com a data de ontem, 3 festas concluídas com a data ainda à frente, os logins de Administrador, Gestor e Financeiro e a outra empresa da massa, com uma festa e um pacote.',
    run: async (lot) => {
      const [main] = await acceptedEvents(lot, 15, 1);
      const team = await staffEvents(lot, [main!]);
      noteEvents(lot, 'aceita, com equipe', [main!], () => team[0]!, { for: [['CF-01', 'CF-02']] });
      // CE-07: o quadro "Transporte dos brinquedos" pede uma locação ligada à festa do CF-01.
      // O add-on de locação liga para o lote inteiro, como nos fluxos 6.14 e 6.16 (nenhum cenário do lote conta com a empresa sem ele).
      await feature(lot, 'feature_equipment_rental');
      const typeName = `Pula-pula da festa ${lot.id}`;
      const rental = await setupReservedRental(lot.api, lot.company.tenantId, { clientId: main!.clientId, eventId: main!.id, typeName, deliveryDate: main!.eventDate, enableAddOn: false });
      lot.note('Locação da festa com equipe', `brinquedo ${typeName} (${rental.unit.assetCode}) reservado para a festa de ${main!.clientName}, entrega em ${brDate(main!.eventDate)}`, { for: ['CE-07'] });
      const blocks = await operationalEvents(lot);
      blocks.forEach((e, i) => lot.note(`Bloqueio ${i + 1}`, `${e.location} · ${brDate(e.eventDate)} · 09:00 às 12:00`, { for: [['CF-03'], [], []][i] }));
      const [cancelled] = await acceptedEvents(lot, 22, 1);
      await apiCancelEvent(lot.api, cancelled!.id, 'O cliente mudou de cidade (massa 6.2)');
      noteEvents(lot, 'cancelada, motivo "O cliente mudou de cidade (massa 6.2)"', [cancelled!], undefined, { for: [['CE-03']] });
      await feature(lot, 'feature_digital_signature');
      const signed = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      // CE-04: o "Reprecificar e registrar novo aceite" só aparece com a festa marcada para
      // reprecificar (`RepricingRequired`), que o PATCH de crianças grava; depois de formalizar ele recusa.
      await apiPatchEvent(lot.api, signed.eventId, { childrenCount: 25 });
      await formalizeManually(lot, signed.contractId, 'massa 6.2');
      lot.note('Festa com contrato formalizado', `identificador da festa: ${signed.eventId} · 25 crianças, com a reprecificação pendente (o número de crianças mudou antes de formalizar)`, { for: ['CE-04'] });
      // CF-04: a data da festa tem de ter passado; o completedEvents só recua o CompletedAt.
      const [past] = await acceptedEvents(lot, 26, 1);
      completeEventInThePastDirect(past!.id, 30);
      noteEvents(lot, 'concluída, com a data de ontem', [{ ...past!, eventDate: tenantDayPlus(-1) }], undefined, { for: [['CF-04']] });
      noteEvents(lot, 'concluída (a data da festa ainda à frente)', await completedEvents(lot, 29));
      await noteRoleUsers(lot, { for: [[], [], ['CE-02']] });
      noteCompany(lot, { for: ['CE-01'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-05'] });
      await noteOtherCompany(lot, 'package', { for: ['CE-06'] });
    },
  },
  {
    flow: '6.3',
    summary: '6 festas aceitas, uma por cenário: com líder e apoio escalados, para cancelar e reativar, recém-criada pelo aceite, sem ninguém escalado, com equipe e sem líder e para o motivo longo; 3 festas concluídas, 3 bloqueios de agenda e os logins de Administrador, Gestor e Financeiro.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 15, 6);
      const team = await staffEvents(lot, [events[0]!]);
      const helper = (await collaborators(lot))[1]!;
      await apiAssignCollaborator(lot.api, events[4]!.id, helper.id);
      const extra = ['', '', 'sem parcelas e sem contrato', 'ninguém escalado', `${helper.name} escalado, sem líder`, ''];
      noteEvents(lot, 'aceita', events, (_e, i) => (i === 0 ? team[0]! : extra[i]!), {
        for: [['CF-01', 'CF-02'], ['CF-03', 'CE-03'], ['CF-04'], ['CE-01'], ['CE-02'], ['CE-07']],
      });
      noteEvents(lot, 'concluída', await completedEvents(lot, 64), undefined, { for: [['CE-04'], [], []] });
      (await operationalEvents(lot)).forEach((e, i) => lot.note(`Bloqueio ${i + 1}`, `${e.location} · ${brDate(e.eventDate)} · 09:00 às 12:00`, { for: [['CE-06'], [], []][i] }));
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
    },
  },
  {
    flow: '6.4',
    summary: '3 registros operacionais na agenda, uma data livre daqui a cerca de 60 dias, um cliente e uma data livre daqui a cerca de 90 dias, quatro segundas-feiras seguidas livres, outras quatro com uma festa na segunda delas, e os logins de Administrador, Gestor e Financeiro.',
    run: async (lot) => {
      (await operationalEvents(lot)).forEach((e, i) => lot.note(`Registro operacional ${i + 1}`, `${e.location} · ${brDate(e.eventDate)} · 09:00 às 12:00`));
      lot.note('Data livre para o bloqueio', brDate(lot.freeDay(dayPlus(60))), { for: ['CF-01'] });
      const client = (await clients(lot))[0]!;
      lot.note('Cliente e data livre para a reserva externa', `Cliente ${client.name} · ${brDate(lot.freeDay(dayPlus(90)))}`, { for: ['CF-02'] });
      const free = mondays(lot, 210);
      lot.note('Quatro segundas-feiras livres', free.map(brDate).join(', '), { for: ['CF-03'] });
      const busy = mondays(lot, 250);
      const [conflict] = await acceptedEventsAt(lot, [{ date: busy[1]!, fixedDate: true, startTime: '09:00', endTime: '12:00' }]);
      lot.note('Quatro segundas-feiras com uma festa na segunda delas', `${busy.map(brDate).join(', ')} · festa de ${conflict!.clientName} em ${brDate(busy[1]!)}, 09:00 às 12:00`, { for: ['CE-04'] });
      noteCompany(lot, { for: ['CE-01', 'CE-02', 'CE-03', 'CE-06', 'CE-07'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
    },
  },
  {
    flow: '6.5',
    summary: '4 festas aceitas com o link público do formulário pós-aceite ainda não preenchido, 3 festas aceitas sem link, 3 orçamentos em rascunho de clientes com telefone, para fechar e gerar o link na janela que se abre, 1 festa cancelada que tinha link, 3 festas concluídas e os logins de Administrador, Gestor e Financeiro.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 15, 4);
      const links = await formLinks(lot, events);
      noteEvents(lot, 'aceita', events, (_, i) => `link do formulário: ${frontLink(lot, links[i]!)}`, { for: [['CF-01'], ['CE-02', 'CE-03'], ['CF-04', 'CF-05', 'CF-06', 'CE-08', 'CE-09'], ['CE-07']] });
      noteEvents(lot, 'aceita, sem link do formulário', await acceptedEvents(lot, 43, 3), undefined, { for: [['CF-03'], ['CE-06'], []] });
      // O link nasce na janela do "Fechar orçamento" (CF-02 e CE-05).
      noteBudgets(lot, 'rascunho', await draftBudgets(lot, 60), { for: [['CF-02'], ['CE-05'], []] });
      const [cancelled] = await acceptedEvents(lot, 64, 1);
      const [oldLink] = await formLinks(lot, [cancelled!]);
      await apiCancelEvent(lot.api, cancelled!.id, 'O cliente desistiu (massa 6.5)');
      noteEvents(lot, 'cancelada', [cancelled!], () => `link antigo do formulário: ${frontLink(lot, oldLink!)}`, { for: [['CE-04']] });
      noteEvents(lot, 'concluída', await completedEvents(lot), undefined, { for: [['CE-06'], [], []] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
    },
  },
  {
    flow: '6.6',
    summary: '3 eventos abertos ao público (com o add-on de ingressos ligado), cada um com um lote de ingresso e o link de venda; 1 evento público de hoje, com um lote e um colaborador próprio escalado; 1 evento com o único lote (1 vaga) já reservado; 1 evento com um pedido aguardando confirmação e uma venda fiada; os logins de Administrador, Gestor e Financeiro; uma empresa própria sem a venda de ingressos; e uma segunda empresa própria com a venda de ingressos e uma venda fiada.',
    run: async (lot) => {
      (await publicEvents(lot)).forEach((e, i) =>
        lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · link de venda: ${frontLink(lot, e.saleUrl)}`, { for: [['CF-02', 'CF-03', 'CE-01'], ['CE-03'], ['CE-08']][i] }),
      );
      // Etapa 566 — CF-04, CE-02 e CE-04: um evento para cada um, montado pela API.
      const anon = await createApiContext();
      try {
        const [staff] = await ownCollaborators(lot, 'pdv66', [{}]);
        const today = await apiCreatePublicEvent(lot.api, { title: `Recreação de hoje ${lot.id}`, eventDate: tenantDayPlus(0), startTime: '08:00', endTime: '23:00' });
        await apiCreateTicketType(lot.api, today.id, { name: 'Pulseira criança', price: 30 });
        await apiCreateTicketSaleLink(lot.api, today.id);
        await apiAssignCollaborator(lot.api, today.id, staff!.id, { isLeader: true });
        lot.note(`Evento público de hoje: Recreação de hoje ${lot.id}`, `hoje, 08:00 às 23:00 · lote "Pulseira criança" (R$ 30) · ${staff!.name} escalado como líder`, { for: ['CF-04'] });

        const soldOutDate = lot.freeDay(dayPlus(40));
        const soldOut = await apiCreatePublicEvent(lot.api, { title: `Oficina lotada ${lot.id}`, eventDate: soldOutDate });
        const typeRes = await lot.api.post(`/api/events/${soldOut.id}/ticketing/types`, { data: { name: 'Vaga única', price: 25, maxQuantity: 1 } });
        await assertOk(typeRes, 'criar o lote de 1 vaga (massa 6.6)');
        const single = await readJson<{ id: string }>(typeRes);
        const soldOutLink = await apiCreateTicketSaleLink(lot.api, soldOut.id);
        await apiCreatePublicTicketOrder(anon, soldOutLink.token, single.id, { responsibleName: `Comprador da vaga ${lot.id}` });
        lot.note(`Evento esgotado: Oficina lotada ${lot.id}`, `${brDate(soldOutDate)} · lote "Vaga única" com 1 vaga, já reservada · link de venda: ${frontLink(lot, soldOutLink.url)}`, { for: ['CE-02'] });

        const deferred = await apiCreatePublicEvent(lot.api, { title: `Tarde do fiado ${lot.id}`, eventDate: lot.freeDay(dayPlus(47)) });
        const deferredType = await apiCreateTicketType(lot.api, deferred.id, { name: 'Pulseira criança', price: 35 });
        const deferredLink = await apiCreateTicketSaleLink(lot.api, deferred.id);
        await apiCreatePublicTicketOrder(anon, deferredLink.token, deferredType.id, { responsibleName: `Comprador aguardando ${lot.id}` });
        await apiRegisterDeferredTicketSale(lot.api, deferred.id, deferredType.id, `Comprador fiado ${lot.id}`);
        lot.note(`Evento com venda fiada: Tarde do fiado ${lot.id}`, `pedido de "Comprador aguardando ${lot.id}" em "Aguardando confirmação" · venda fiada de "Comprador fiado ${lot.id}" em "A receber"`, { for: ['CE-04'] });
      } finally {
        await anon.dispose();
      }
      noteCompany(lot, { for: ['CF-01'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
      const [noTickets] = await companyAccounts(lot, 'semingresso66', 1, { confirmed: true, onboarded: true });
      noteOwnCompany(lot, 'Empresa sem a venda de ingressos', noTickets!, ['sem o add-on de ingressos'], { for: ['CE-05'] });

      // CE-07: o pedido de outra empresa, numa empresa própria com o add-on (a outra empresa da massa fica sem ele).
      const second = await ownCompany(lot, 'ingresso66b');
      try {
        enableFeatureFlagDirect(second.account.tenantId, 'feature_ticketing');
        await apiChangeTenantPlanBySuperAdmin(second.account.tenantId, SIGNUP_PLAN_CODE);
        const event = await apiCreatePublicEvent(second.api, { title: `Evento da segunda empresa ${lot.id}`, eventDate: dayPlus(45) });
        const type = await apiCreateTicketType(second.api, event.id, { name: 'Pulseira criança', price: 30 });
        await apiCreateTicketSaleLink(second.api, event.id);
        const buyer = `Comprador da segunda empresa ${lot.id}`;
        await apiRegisterDeferredTicketSale(second.api, event.id, type.id, buyer);
        const order = (await apiListTicketParticipants(second.api, event.id)).find((p) => p.responsibleName === buyer)!;
        const status = await apiCreateTicketOrderStatusLink(second.api, event.id, order.orderId);
        noteOwnCompany(lot, 'Segunda empresa com ingressos', second.account, [`evento "Evento da segunda empresa ${lot.id}" com a venda fiada de "${buyer}"`, `página do pedido: ${frontLink(lot, status.url)}`, `código do pedido para montar o endereço: ?order=${status.statusToken}`], { for: ['CE-07'] });
      } finally {
        await second.api.dispose();
      }
    },
  },
  {
    flow: '6.7',
    summary: '3 festas aceitas cuja atividade usa um material do cadastro (a lista de materiais já nasce com o item): uma com a equipe confirmada, uma para o item extra e uma com a equipe escalada sem ninguém confirmado; 1 festa com a mesma atividade da festa do item extra; 1 festa de atividade sem material; 1 festa de atividade com material, concluída há um dia; 2 festas de 20 crianças com o bloco do repertório e três brincadeiras que pedem "Bexiga" (duas principais e uma de reserva); os logins de Administrador, Gestor e Financeiro; e a outra empresa da massa, com um produto.',
    run: async (lot) => {
      const events = await checklistEvents(lot);
      const team = await collaborators(lot);
      for (const [i, e] of [events[0]!, events[2]!].entries()) {
        await apiAssignCollaborator(lot.api, e.id, team[0]!.id, { isLeader: true });
        await apiAssignCollaborator(lot.api, e.id, team[1]!.id);
        if (i === 0) {
          await apiConfirmCollaborator(lot.api, e.id, team[0]!.id);
          await apiConfirmCollaborator(lot.api, e.id, team[1]!.id);
        }
      }
      const staffing = [`${team[0]!.name} e ${team[1]!.name} confirmados`, '', `${team[0]!.name} e ${team[1]!.name} escalados, sem confirmar`];
      noteEvents(lot, 'aceita', events, (_, i) => `material na lista: ${events[i]!.productName}${staffing[i] ? ` · ${staffing[i]}` : ''}`, {
        for: [['CF-01', 'CF-02', 'CF-04'], ['CF-03', 'CE-01', 'CE-02'], ['CE-03']],
      });
      // CF-03: a sugestão conta festas distintas da MESMA atividade; o checklistEvents cria uma atividade por festa.
      const twinOf = events[1]!;
      const [twin] = await acceptedEventsAt(lot, [{ date: dayPlus(44), activity: { id: twinOf.activityId, name: twinOf.activityName } }]);
      lot.note('Festa com a mesma atividade da Festa 2', `Cliente ${twin!.clientName} · ${brDate(twin!.eventDate)} · ${twin!.venue} · atividade ${twin!.activityName} · material na lista: ${twinOf.productName}`, { for: ['CF-03'] });
      noteEvents(lot, 'aceita, atividade sem material ligado', await acceptedEvents(lot, 71, 1), undefined, { for: [['CE-04']] });

      // CE-05: uma festa de atividade com material, concluída há um dia.
      const product = (await products(lot))[0]!;
      const doneName = `Oficina concluída com material ${lot.id}`;
      const doneActivity = await apiCreateActivity(lot.api, { name: doneName, activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: true }] });
      const [done] = await acceptedEventsAt(lot, [{ date: dayPlus(85), activity: { id: doneActivity.id, name: doneName } }]);
      await apiAssignCollaborator(lot.api, done!.id, team[0]!.id, { isLeader: true });
      await startParty(lot, done!.id, team[0]!.id);
      await completePartyDaysAgo(lot, done!.id, 1);
      noteEvents(lot, 'concluída há um dia', [done!], () => `material na lista: ${product.name} · líder ${team[0]!.name}`, { for: [['CE-05']] });

      // CF-05 a CF-07 (encadeados, nessa ordem) e CE-08: o material do repertório.
      await balloonRepertoireParty(lot, 'Festa das bexigas', 92, { for: ['CF-05', 'CF-06', 'CF-07'] });
      await balloonRepertoireParty(lot, 'Festa das bexigas para "Não levar"', 99, { for: ['CE-08'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-07'] });
      await noteOtherCompany(lot, 'product', { for: ['CE-09'] });
    },
  },
  {
    flow: '6.8',
    summary: '3 festas ao ar livre marcadas para amanhã, o dia em que o clima de teste prevê chuva, com atividade que só funciona a céu aberto (a da primeira com uma substituta cadastrada e um líder próprio confirmado, com acesso ao Portal); 2 atividades de local fechado no catálogo (a substituta "Mímica de chuva" e o "Teatro de fantoches"); 1 festa aceita sem os dados do local; 1 festa ao ar livre amanhã com o Plano B pronto e líder e apoio próprios confirmados, com acesso ao Portal, com o aviso de chuva já no sino (a carga dispara a rotina diária); 1 festa concluída há um dia com Plano B; 1 evento público; 3 bloqueios de agenda; 3 colaboradores para avisar; os logins de Administrador, Gestor e Financeiro; 3 empresas próprias, cada uma com uma festa ao ar livre amanhã sem Plano B (uma para a previsão do tempo, com o login de Financeiro e o aviso de chuva já no sino; uma com o add-on de IA; uma sem ele); e a outra empresa da massa.',
    run: async (lot) => {
      // CF-02: a substituta cadastrada da atividade contratada (1,5 m² por criança: 26 crianças em 30 m² = 2 turmas de 13).
      // CF-03: "Acrescentar atividade do catálogo" só lista atividade de local fechado.
      // Nome único no lote: o 2.1 cria a "Mímica <lote>" e manda excluí-la.
      const mimicaName = `Mímica de chuva ${lot.id}`;
      const puppetsName = `Teatro de fantoches ${lot.id}`;
      const mimica = await apiCreateRainActivity(lot.api, mimicaName, { indoorSuitability: 'IndoorAdapted', minSquareMetersPerChild: 1.5 });
      await apiCreateRainActivity(lot.api, puppetsName, { indoorSuitability: 'Indoor', minSquareMetersPerChild: 2 });
      lot.note(`Atividade substituta: ${mimicaName}`, 'local fechado com adaptação, 1,5 m² por criança · cadastrada como substituta da atividade contratada da "Festa ao ar livre 1"', { for: ['CF-02'] });
      lot.note(`Atividade de local fechado: ${puppetsName}`, 'local fechado, 2 m² por criança · aparece em "Acrescentar atividade do catálogo"', { for: ['CF-03'] });
      // Etapa 566 — equipe própria com Portal, confirmada: o líder da "Festa ao ar livre 1" (o Portal
      // depois do CF-02) e o líder e o apoio da "Festa com Plano B pronto" (o Portal depois do CF-04).
      const [outdoorLeader, leader, helper] = await ownCollaborators(lot, 'chuva68', [{ portal: true }, { portal: true }, { portal: true }]);
      const rainClients = await clients(lot);
      for (let i = 0; i < 3; i++) {
        const party = await setupRainParty(lot.api, { clientId: rainClients[i]!.id, contractedSubstitutes: [[mimica.id], [], []][i] });
        let extra = '';
        if (i === 0) {
          await apiAssignCollaborator(lot.api, party.eventId, outdoorLeader!.id, { isLeader: true });
          await apiConfirmCollaborator(lot.api, party.eventId, outdoorLeader!.id);
          extra = ` · a atividade contratada tem "${mimicaName}" como substituta · líder ${outdoorLeader!.name}, confirmado, com acesso ao Portal`;
        }
        lot.note(`Festa ao ar livre ${i + 1}`, `Cliente ${rainClients[i]!.name} · amanhã, 14:00 às 18:00, 26 crianças · local "Quintal E2E ${party.suffix}", ao ar livre com 30 m² cobertos${extra}`, { for: [['CF-02'], ['CF-03'], ['CE-03', 'CE-01']][i] });
      }
      noteEvents(lot, 'aceita, sem os dados do local', await acceptedEvents(lot, 78, 1), undefined, { for: [['CF-01']] });

      // Etapa 566 — CF-04 e depois CE-04 (encadeados): Plano B pronto e equipe própria, amanhã.
      const ready = await setupRainParty(lot.api, { clientId: rainClients[0]!.id });
      await apiPutRainPlan(lot.api, ready.eventId, [{ title: 'Cinema de almofadas', durationMinutes: 30 }]);
      await apiAssignCollaborator(lot.api, ready.eventId, leader!.id, { isLeader: true });
      await apiAssignCollaborator(lot.api, ready.eventId, helper!.id);
      await apiConfirmCollaborator(lot.api, ready.eventId, leader!.id);
      await apiConfirmCollaborator(lot.api, ready.eventId, helper!.id);
      lot.note(
        'Festa com Plano B pronto',
        `Cliente ${rainClients[0]!.name} (o mesmo da "Festa ao ar livre 1") · amanhã, 14:00 às 18:00 · local "Quintal E2E ${ready.suffix}", ao ar livre · Plano B "Pronto" com "Cinema de almofadas" · líder ${leader!.name} e apoio ${helper!.name}, confirmados, com acesso ao Portal`,
        { for: ['CF-04', 'CE-04', 'CE-01'] },
      );
      for (const [who, role] of [[outdoorLeader!, 'líder da "Festa ao ar livre 1"'], [leader!, 'líder da "Festa com Plano B pronto"'], [helper!, 'apoio da "Festa com Plano B pronto"']] as const) {
        lot.addLogin({ role: `Portal do colaborador: ${who.name} (${role}, 6.8)`, url: `${lot.frontUrl}/auth/login`, email: who.login!.email, password: who.login!.password, note: 'cai direto no Portal' });
      }

      // CE-02: festa concluída com Plano B, um evento público e um bloqueio.
      const [done] = await acceptedEvents(lot, 86, 1);
      await apiSetOpenAirVenue(lot.api, done!.id);
      await apiPutRainPlan(lot.api, done!.id, [{ title: 'Oficina de massinha', durationMinutes: 30 }]);
      await apiAssignCollaborator(lot.api, done!.id, leader!.id, { isLeader: true });
      await startParty(lot, done!.id, leader!.id);
      await completePartyDaysAgo(lot, done!.id, 1);
      noteEvents(lot, 'concluída há um dia, com Plano B', [done!], () => 'Plano B "Pronto" com "Oficina de massinha"', { for: [['CE-02']] });
      await feature(lot, 'feature_ticketing');
      const publicTitle = `Recreação na praça ${lot.id}`;
      const publicDate = lot.freeDay(dayPlus(93));
      await apiCreatePublicEvent(lot.api, { title: publicTitle, eventDate: publicDate });
      lot.note(`Evento público: ${publicTitle}`, `${brDate(publicDate)} · sem aba de Plano B`, { for: ['CE-02'] });
      (await operationalEvents(lot)).forEach((b, i) =>
        lot.note(`Bloqueio de agenda ${i + 1}`, `${b.location} · ${brDate(b.eventDate)} · 09:00 às 12:00`, { for: [['CE-02'], [], []][i] }),
      );

      await noteCollaborators(lot);
      await noteRoleUsers(lot, { for: [[], [], ['CE-01']] });
      // CF-04: o aviso "Chuva prevista" sai da rotina diária, e o worker roda uma vez por dia por empresa,
      // talvez antes da festa existir; a carga dispara a rotina depois da festa e dos logins de gestor.
      await apiTriggerDailyJob(lot.api);

      // CE-05 muda um parâmetro e CE-06 liga o recurso da Central de IA: cada um na própria empresa.
      const forecast = await ownCompany(lot, 'previsao68');
      try {
        await setupRainParty(forecast.api);
        const financial = seedUserWithRoleDirect({ tenantId: forecast.account.tenantId, role: 'Financial', emailPrefix: `financeiro.previsao68.${lot.id}` });
        // CE-05 parte do aviso de chuva já no sino: o worker pode ter passado pela empresa antes da festa.
        await apiTriggerDailyJob(forecast.api);
        noteOwnCompany(
          lot,
          'Empresa da previsão do tempo',
          forecast.account,
          ['1 festa ao ar livre amanhã, 14:00 às 18:00, sem Plano B', 'a rotina diária já rodou: o aviso de chuva está no sino', `Financeiro: ${financial.email} · Senha: ${financial.password}`],
          { for: ['CE-05'] },
        );
      } finally {
        await forecast.api.dispose();
      }
      const ai = await ownCompany(lot, 'iachuva68');
      try {
        enableFeatureFlagDirect(ai.account.tenantId, 'feature_ai');
        await apiChangeTenantPlanBySuperAdmin(ai.account.tenantId, SIGNUP_PLAN_CODE);
        await setupRainParty(ai.api);
        noteOwnCompany(lot, 'Empresa com a IA (Plano B)', ai.account, ['add-on de IA no plano', '"Plano B de chuva com IA" desligado na Central de IA', '1 festa ao ar livre amanhã, sem Plano B'], { for: ['CE-06'] });
      } finally {
        await ai.api.dispose();
      }
      const noAi = await ownCompany(lot, 'semiachuva68');
      try {
        await setupRainParty(noAi.api);
        noteOwnCompany(lot, 'Empresa sem a IA (Plano B)', noAi.account, ['sem o add-on de IA', '1 festa ao ar livre amanhã, sem Plano B'], { for: ['CE-06'] });
      } finally {
        await noAi.api.dispose();
      }
      await noteOtherCompany(lot, undefined, { for: ['CE-08'] });
    },
  },
  {
    flow: '6.12',
    summary: '3 orçamentos enviados com link público (aceitar cria a festa e a primeira linha do histórico), 3 festas já aceitas pelo cliente, com o histórico começado, duas séries semanais de 4 festas aceitas pelo cliente, 1 festa de hoje com um líder próprio confirmado e com acesso ao Portal, 1 festa em andamento, 1 festa com 51 notas no histórico e a outra empresa da massa, para mudar data e horário, cancelar, reativar, propagar pela série, iniciar pelo Portal e filtrar.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot), { for: [['CF-01'], ['CF-02'], []] });
      noteEvents(lot, 'aceita pelo cliente', await acceptedEvents(lot, 30), undefined, { for: [['CF-04', 'CF-09'], ['CF-08'], ['CE-01']] });

      // Série semanal: o "Editar e replicar" só aparece em festa de série. Etapa 566:
      // uma série para o CF-03 e outra para o CF-06, que mexem cada um na sua.
      const [client, activity] = [(await clients(lot))[0]!, (await activities(lot))[0]!];
      lot.note('Série semanal 1 (aceita pelo cliente)', (await weeklySeries(lot, client, activity, 120)).line, { for: ['CF-03'] });
      lot.note('Série semanal 2 (aceita pelo cliente)', (await weeklySeries(lot, client, activity, 150)).line, { for: ['CF-06'] });

      // CF-05: festa de hoje com um líder próprio confirmado e com Portal (como no 6.16); CE-02: festa em andamento.
      const [own] = await ownCollaborators(lot, 'historico612', [{ portal: true }]);
      const [today] = await acceptedEventsAt(lot, [{ date: tenantDayPlus(0), startTime: '15:00', endTime: '23:00', fixedDate: true }]);
      await apiAssignCollaborator(lot.api, today!.id, own!.id, { isLeader: true });
      await apiConfirmCollaborator(lot.api, today!.id, own!.id);
      lot.addLogin({ role: `Portal do colaborador: ${own!.name} (líder da festa de hoje, 6.12)`, url: `${lot.frontUrl}/auth/login`, email: own!.login!.email, password: own!.login!.password, note: 'cai direto no Portal' });
      noteEvents(lot, 'de hoje, 15:00 às 23:00', [today!], () => `líder ${own!.name}, confirmado · Portal: ${own!.login!.email} · Senha: ${own!.login!.password}`, { for: [['CF-05']] });
      const [running] = await acceptedEvents(lot, 180, 1);
      await apiAssignCollaborator(lot.api, running!.id, own!.id, { isLeader: true });
      await startParty(lot, running!.id, own!.id);
      noteEvents(lot, 'em andamento', [running!], () => `iniciada, líder ${own!.name}`, { for: [['CE-02']] });
      // CF-09, passo 3: a página do histórico traz 50 linhas; nota com texto não se junta na rajada.
      const [longHistory] = await acceptedEvents(lot, 195, 1);
      for (let n = 1; n <= 51; n++) {
        await assertOk(await lot.api.post(`/api/events/${longHistory!.id}/history/notes`, { data: { text: `Nota ${n} de 51 da massa (6.12)` } }), 'gravar nota no histórico (massa 6.12)');
      }
      noteEvents(lot, 'com mais de 50 linhas no histórico', [longHistory!], () => '51 notas ("Nota 1 de 51 da massa (6.12)" a "Nota 51 de 51 …") além das linhas do aceite', { for: [['CF-09']] });
      noteCompany(lot, { for: ['CF-07'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-03'] });
    },
  },
  {
    flow: '6.13',
    summary: '3 contratos em rascunho, cada um numa festa aceita própria (o histórico dela já mostra "Contrato … criado"), com modelo e cláusula ativos e o add-on de assinatura digital ligado, 1 contrato formalizado numa festa própria (para o aditivo), 1 contrato enviado pela assinatura digital e assinado pelo cliente e 1 enviado e com a assinatura recusada pelo cliente (cada um numa festa própria), 3 festas aceitas sem contrato, 3 orçamentos enviados e ainda não aceitos com link público (um para o cliente aceitar, dois para fechar), uma série semanal de 4 festas sem contrato, um orçamento enviado na outra empresa da massa (que usa contrato no aceite) e os logins de Administrador, Gestor e Financeiro, para enviar, formalizar, recolher, cancelar e arquivar contrato e aditivo, gerar o link do formulário e aceitar com outro endereço.',
    run: async (lot) => {
      // Etapa 315 — contrato e aditivo vivem na festa: o rascunho já grava a
      // primeira linha.
      (await draftContracts(lot)).forEach((c, i) =>
        lot.note(`Contrato ${i + 1} (rascunho)`, `abra pela aba Contrato da festa · identificador da festa: ${c.eventId}`, { for: [['CF-10', 'CF-13', 'CE-08'], ['CF-13'], []][i] }),
      );
      // Etapa 566 — CF-12 e CE-09: a carga envia pela assinatura digital e dispara o simulador do
      // provedor (assinar num, recusar no outro), como o setupFormalizedContract; quem testa só abre o "Histórico".
      const signedByClient = await setupFormalizedContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      lot.note('Contrato 5 (assinado pelo cliente)', `enviado pela assinatura digital e assinado pelo cliente no simulador do provedor · identificador da festa: ${signedByClient.eventId}`, { for: ['CF-12'] });
      const refusedByClient = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      await assertOk(
        await lot.api.post(`/api/contracts/${refusedByClient.contractId}/digital-signature/send`, { data: { signerName: 'Cliente da massa', signerEmail: `cliente613-${lot.id}@massa.test`, deliveryChannel: 'Email', message: 'Por favor, assine.' } }),
        'enviar para assinatura digital (massa 6.13)',
      );
      const envelope = await readJson<{ providerDocumentKey: string; providerSignerKey?: string }>(await lot.api.get(`/api/contracts/${refusedByClient.contractId}/digital-signature`));
      const refusal = await fakeClicksign.triggerWebhook({ event: 'refusal', providerDocumentKey: envelope.providerDocumentKey, providerSignerKey: envelope.providerSignerKey, reason: 'Não concordo com a multa (massa 6.13)' });
      if (refusal.backStatus !== 200) throw new Error(`6.13: a recusa da assinatura voltou ${refusal.backStatus}: ${refusal.backBody}`);
      lot.note('Contrato 6 (assinatura recusada)', `enviado pela assinatura digital e recusado pelo cliente no simulador do provedor, com o motivo "Não concordo com a multa (massa 6.13)" · identificador da festa: ${refusedByClient.eventId}`, { for: ['CE-09'] });
      // Etapa 566 — CF-14: um contrato só dele, já formalizado como no CF-10.
      const forAddendum = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      await formalizeManually(lot, forAddendum.contractId, 'massa 6.13');
      lot.note('Contrato 4 (formalizado)', `formalizado por aceite manual, sem aditivo · identificador da festa: ${forAddendum.eventId}`, { for: ['CF-14'] });
      noteEvents(lot, 'aceita, sem contrato', await acceptedEvents(lot, 60), undefined, { for: [[], [], []] });
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 90), { for: [['CF-18'], ['CF-16', 'CF-17', 'CE-08'], ['CE-39']] });

      // CF-15: uma série semanal do próprio fluxo, sem contrato (o modelo ativo veio com os contratos acima).
      const [seriesClient, seriesActivity] = [(await clients(lot))[1]!, (await activities(lot))[1]!];
      const anchor = lot.freeDay(dayPlus(135 + lot.rng.int(0, 6)));
      for (const week of [1, 2, 3]) lot.freeDay(new Date(Date.parse(`${anchor}T00:00:00Z`) + week * 7 * 86_400_000).toISOString().slice(0, 10));
      await setupAcceptedEvent(lot.api, {
        clientId: seriesClient.id,
        activityIds: [seriesActivity.id],
        budget: { eventDate: anchor, startTime: '15:00', endTime: '19:00', childrenCount: 15, recurrence: { daysOfWeek: [WEEKDAY_NAMES[new Date(`${anchor}T12:00:00Z`).getUTCDay()]!], occurrenceCount: 4 } },
      });
      lot.note('Série semanal sem contrato', `Cliente ${seriesClient.name} · 4 festas, uma por semana, a partir de ${brDate(anchor)} · 15:00 às 19:00`, { for: ['CF-15'] });

      // CF-11: um orçamento enviado na outra empresa da massa, que usa contrato no aceite (os dois do 5.3 ficam com ele).
      const other = await otherCompanyWithData(lot);
      const otherApi = await extraCompanyApi(other);
      try {
        const categories = await unwrapList<{ id: string; name: string }>(await otherApi.get('/api/event-categories'));
        const category = categories.find((c) => c.name === `Aniversário com contrato ${lot.id}`);
        if (!category) throw new Error('6.13: a outra empresa não tem a categoria com contrato no aceite.');
        const budget = await apiCreateBudget(otherApi, { clientId: other.clientId, activityIds: [other.activityId], eventDate: dayPlus(64), eventLocation: lot.rng.pick(VENUES), eventCategoryId: category.id });
        const sent = await apiSendBudget(otherApi, budget.id);
        lot.note('Orçamento com contrato no aceite (outra empresa)', `da outra empresa ${other.name} · Login do dono: ${other.email} · Senha: ${other.password} · link do cliente: ${frontLink(lot, sent.publicUrl)}`, { for: ['CF-11'] });
      } finally {
        await otherApi.dispose();
      }
      await noteRoleUsers(lot, { for: [[], [], ['CE-08']] });
    },
  },
  {
    flow: '6.14',
    summary: '12 festas aceitas numa categoria com 4 tarefas no modelo (2 liberadas para a equipe), cada uma com líder e apoio escalados (o histórico já mostra as escalas e as tarefas criadas a partir do modelo): oito aguardando confirmação, uma com o prazo de confirmação vencido e a equipe já confirmada automaticamente, duas com a equipe confirmada pelo Portal e uma em que o líder já marcou "Montar a decoração" pelo Portal; 1 festa com um brinquedo reservado (a preparação dele é um item do sistema no "Checklist"); o acesso ao Portal de cada colaborador; uma empresa própria com a IA e as sugestões do checklist ligadas, com uma festa aceita; e uma empresa própria da proposta da semana (3 festas no sábado sem equipe, IA contratada e "escala ótima" ligada).',
    run: async (lot) => {
      // Etapa 316 — a categoria traz o modelo: o aceite clona as tarefas e grava
      // "4 tarefas criadas a partir do modelo"; o assign grava "entrou na equipe".
      // Etapa 566 — uma festa por cenário que mexe na equipe ou nas tarefas.
      const events = await taskEvents(lot, 75, 12);
      const staff = await staffEvents(lot, events);
      const team = await collaborators(lot);
      const leaderOf = (i: number) => team[i % team.length]!;
      const helperOf = (i: number) => team[(i + 1) % team.length]!;
      const category = await taskCategory(lot);
      lot.note(
        `Categoria ${category.name}`,
        `tarefas do modelo: ${CATEGORY_TASKS.map((t) => `${t.title}${t.team ? ' (equipe vê e marca)' : ''}`).join(', ')}`,
      );
      // CF-23: o prazo de confirmação vencido nas duas escalas. A confirmação automática não tem
      // worker: só roda pelo POST /collaborators/auto-confirm, que a carga chama (só pega prazo vencido).
      expireCollaboratorConfirmationDeadlineDirect(events[4]!.id, leaderOf(4).id);
      expireCollaboratorConfirmationDeadlineDirect(events[4]!.id, helperOf(4).id);
      await assertOk(await lot.api.post('/api/events/collaborators/auto-confirm'), 'confirmar as escalas de prazo vencido (massa 6.14)');
      // CF-27, CF-31 e CE-16: a equipe confirma pelo Portal; no CE-16 o líder já marcou "Montar a decoração".
      for (const i of [7, 8, 11]) {
        for (const who of [leaderOf(i), helperOf(i)]) {
          const portal = await portalSession(lot, who.id);
          try {
            await assertOk(await portal.post(`/api/portal/my-events/${events[i]!.id}/confirm`), 'confirmar a escala pelo Portal (massa 6.14)');
            if (i === 11 && who === leaderOf(i)) {
              const checklist = await readJson<{ items: Array<{ id: string; title: string }> }>(await lot.api.get(`/api/events/${events[i]!.id}/checklist`));
              const task = checklist.items.find((t) => t.title === 'Montar a decoração');
              if (!task) throw new Error('6.14: a festa não tem a tarefa "Montar a decoração" do modelo.');
              await assertOk(await portal.post(`/api/portal/my-events/${events[i]!.id}/tasks/${task.id}/check`), 'marcar a tarefa pelo Portal (massa 6.14)');
            }
          } finally {
            await portal.dispose();
          }
        }
      }
      const state = (i: number): string => {
        if (i === 4) return 'prazo de confirmação das duas escalas vencido e as duas confirmadas automaticamente';
        if (i === 7 || i === 8) return `${leaderOf(i).name} e ${helperOf(i).name} confirmados pelo Portal`;
        if (i === 11) return `${leaderOf(i).name} e ${helperOf(i).name} confirmados pelo Portal · "Montar a decoração" marcada por ${leaderOf(i).name} no Portal`;
        return '';
      };
      noteEvents(lot, 'aceita, com equipe e tarefas', events, (_, i) => (state(i) ? `líder ${leaderOf(i).name}, apoio ${helperOf(i).name} · ${state(i)}` : staff[i]!), {
        for: [['CF-19'], ['CF-20'], ['CF-21'], ['CF-22'], ['CF-23'], ['CF-24'], ['CF-26', 'CF-30'], ['CF-27'], ['CF-31'], ['CE-13'], ['CE-14'], ['CE-16']],
      });

      // CF-29 e CE-17: a preparação do brinquedo é o item do sistema da festa.
      const [rentalParty] = await acceptedEvents(lot, 170, 1);
      await feature(lot, 'feature_equipment_rental');
      const rental = await setupReservedRental(lot.api, lot.company.tenantId, {
        clientId: rentalParty!.clientId,
        eventId: rentalParty!.id,
        typeName: `Pula-pula do histórico ${lot.id}`,
        deliveryDate: rentalParty!.eventDate,
        enableAddOn: false,
      });
      noteEvents(lot, 'aceita, com brinquedo reservado', [rentalParty!], () => `brinquedo Pula-pula do histórico ${lot.id} (${rental.unit.assetCode}) · a preparação dele aparece no "Checklist" como item do sistema`, {
        for: [['CF-29', 'CE-17']],
      });
      await notePortalUsers(lot);

      // CF-28: a IA e as sugestões do checklist numa empresa própria; a do lote fica sem.
      const [aiCompany] = await companyAccounts(lot, 'checklistia614', 1, { confirmed: true, onboarded: true });
      enableFeatureFlagDirect(aiCompany!.tenantId, 'feature_ai');
      await apiChangeTenantPlanBySuperAdmin(aiCompany!.tenantId, SIGNUP_PLAN_CODE);
      const aiApi = await extraCompanyApi(aiCompany!);
      let aiEventDate = '';
      try {
        await apiSetAiFeature(aiApi, 'ai_checklist', true);
        aiEventDate = dayPlus(40);
        await setupAcceptedEvent(aiApi, { budget: { eventDate: aiEventDate, childrenCount: 12, eventLocation: lot.rng.pick(VENUES) } });
      } finally {
        await aiApi.dispose();
      }
      lot.note(`Empresa com a IA no checklist: ${aiCompany!.name}`, `${ownerLogin(aiCompany!)} · add-on de IA e "Sugerir itens (IA)" ligados · 1 festa aceita em ${brDate(aiEventDate)} (Eventos → Lista)`, { for: ['CF-28'] });

      // CF-25: a proposta da semana numa empresa própria, como no 7.6.
      await noteProposalCompany(lot, 'prop614', 'Empresa da escala sugerida', 'on', false, { for: ['CF-25'] });
    },
  },
  {
    flow: '6.15',
    summary: '3 festas aceitas com o valor dividido em 3 parcelas (o histórico já mostra "Plano de pagamento criado") e equipe escalada, 4 festas aceitas sem plano de pagamento, 1 festa aceita com uma parcela vencida ontem (a rotina diária já rodou e o histórico mostra "Parcela 1 venceu"), 3 orçamentos enviados com link público, 3 ações comunitárias e uma empresa própria com uma condição de pagamento padrão e um orçamento enviado, para registrar e estornar pagamento, criar o plano, mudar o valor e o nº de crianças, reprecificar, lançar e pagar comissão e lançar e excluir despesa.',
    run: async (lot) => {
      // Etapa 317 — o plano criado pelo gestor já grava a primeira linha do
      // financeiro; a equipe dá a quem lançar a comissão.
      const planned = await acceptedEvents(lot, 100);
      const staff = await staffEvents(lot, planned);
      for (const e of planned) await splitInThree(lot, e);
      noteEvents(lot, 'aceita, com 3 parcelas', planned, (_, i) => `${staff[i]} · 3 parcelas em aberto`, { for: [['CF-32', 'CF-35', 'CE-24'], ['CF-33'], ['CF-39', 'CE-25']] });
      noteEvents(lot, 'aceita, sem plano de pagamento', await acceptedEvents(lot, 140, 4), undefined, { for: [['CF-34'], ['CF-37'], ['CF-40', 'CE-22'], ['CF-38']] });
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 170));
      // CF-36: a parcela criada no passado nasce Overdue, e a rotina diária só lê
      // Pending/PartiallyPaid; então nasce no futuro, a data volta para ontem (fica
      // Pending) e a carga dispara a rotina, que grava "Parcela 1 venceu" no histórico.
      // "Ontem" no fuso da empresa (tenantDayPlus), como a rotina compara: o dayPlus é UTC.
      const [due] = await acceptedEvents(lot, 160, 1);
      const duePlan = await apiCreatePaymentPlan(lot.api, due!.id, [{ order: 1, label: 'Parcela única', expectedAmount: due!.total, dueDate: dayPlus(3) }]);
      setInstallmentDueDateDirect(duePlan.installments[0]!.id, tenantDayPlus(-1));
      await apiTriggerDailyJob(lot.api);
      noteEvents(lot, 'aceita, com a parcela 1 vencida ontem', [due!], () => `parcela 1 (Parcela única) vencida em ${brDate(tenantDayPlus(-1))}, sem pagamento · a rotina diária já rodou: o "Histórico" mostra "Parcela 1 venceu"`, { for: [['CF-36']] });
      // CF-34, segunda parte: a condição padrão vale para a empresa inteira, então vive numa empresa própria.
      const terms = await ownCompany(lot, 'condicao615');
      try {
        // Só cliente e atividade: nenhuma festa de apoio, para "a festa que nasceu" do aceite ser a única.
        const client = await apiCreateClient(terms.api);
        const activity = await apiCreateActivity(terms.api);
        await createTemplate(terms.api, `Condição padrão ${lot.id}`, true);
        const budget = await apiCreateBudget(terms.api, { clientId: client.id, activityIds: [activity.id], eventDate: dayPlus(54), eventLocation: lot.rng.pick(VENUES) });
        const sent = await apiSendBudget(terms.api, budget.id);
        noteOwnCompany(lot, 'Empresa da condição de pagamento padrão', terms.account, [`condição de pagamento padrão "Condição padrão ${lot.id}" (Sinal 50% no aceite, Saldo 50% 7 dias antes)`, `orçamento enviado, pronto para aceitar: ${frontLink(lot, sent.publicUrl)}`], { for: ['CF-34'] });
      } finally {
        await terms.api.dispose();
      }
      (await communityEvents(lot)).forEach((c, i) =>
        lot.note(`Ação comunitária ${i + 1}`, `${brDate(c.eventDate)} · sem cobrança · identificador da festa: ${c.eventId}`, { for: [['CE-23'], [], []][i] }),
      );
    },
  },
  {
    flow: '6.16',
    summary: '3 festas aceitas cuja atividade usa um material do cadastro (a lista "o que levar" já nasce com o item), cada uma com líder e apoio escalados e um brinquedo reservado para ela; 1 festa concluída há um dia, de atividade com um material retornável, com o líder confirmado; 1 festa de hoje, das 15:00 às 23:00, com um líder próprio confirmado e com acesso ao Portal; 3 eventos abertos ao público com um lote de ingresso e o link de venda (o histórico já mostra "Venda de ingressos aberta"); o acesso ao Portal de cada colaborador, um login de cada perfil interno e uma empresa própria sem o estoque, com uma festa concluída cuja conferência de materiais já foi enviada.',
    run: async (lot) => {
      // Etapa 317 — material, equipe e brinquedo na mesma festa: a lista "o que
      // levar", a execução pelo Portal e a avaria da locação caem no mesmo histórico.
      const events = await checklistEvents(lot);
      const staff = await staffEvents(lot, events);
      const rentals = await reservedRentals(lot, events);
      noteEvents(lot, 'aceita, com material, equipe e brinquedo', events, (_, i) =>
        `material na lista: ${events[i]!.productName} · ${staff[i]} · brinquedo ${rentals[i]!.typeName} (${rentals[i]!.assetCode})`,
      { for: [['CF-41'], ['CF-43'], []] });

      // CF-42: festa concluída com material retornável, para a conferência pelo Portal.
      const team = await collaborators(lot);
      const material = await reusableMaterialActivity(lot.api, lot.id);
      const [concluded] = await acceptedEventsAt(lot, [{ date: dayPlus(33), activity: material.activity }]);
      await apiAssignCollaborator(lot.api, concluded!.id, team[0]!.id, { isLeader: true });
      await startParty(lot, concluded!.id, team[0]!.id);
      await completePartyDaysAgo(lot, concluded!.id, 1);
      noteEvents(lot, 'concluída há um dia', [concluded!], () => `material retornável ${material.productName} na lista · líder ${team[0]!.name} confirmado (Portal) · conferência de materiais ainda não enviada`, { for: [['CF-42']] });

      // CF-44 a CF-49: a festa de hoje, encadeada no próprio arquivo (a "festa do CF-44").
      const [own] = await ownCollaborators(lot, 'execucao616', [{ portal: true }]);
      const [today] = await acceptedEventsAt(lot, [{ date: tenantDayPlus(0), startTime: '15:00', endTime: '23:00', fixedDate: true }]);
      await apiAssignCollaborator(lot.api, today!.id, own!.id, { isLeader: true });
      await apiConfirmCollaborator(lot.api, today!.id, own!.id);
      lot.addLogin({ role: `Portal do colaborador: ${own!.name} (líder da festa de hoje, 6.16)`, url: `${lot.frontUrl}/auth/login`, email: own!.login!.email, password: own!.login!.password, note: 'cai direto no Portal' });
      noteEvents(lot, 'de hoje, 15:00 às 23:00', [today!], () => `líder ${own!.name}, confirmado · Portal: ${own!.login!.email} · Senha: ${own!.login!.password}`, { for: [['CF-44', 'CF-45', 'CF-46', 'CF-48', 'CF-49']] });

      (await publicEvents(lot)).forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · link de venda: ${frontLink(lot, e.saleUrl)}`, { for: [['CF-47'], [], []][i] }));
      await notePortalUsers(lot);
      // O perfil Financeiro não vê as avaliações: a categoria sai com cadeado (CF-48).
      await noteRoleUsers(lot, { for: [[], [], ['CF-48']] });

      // CE-27: a conferência enviada antes, e o estoque tirado da empresa depois.
      const [noStock] = await companyAccounts(lot, 'semestoque616', 1, { confirmed: true, onboarded: true });
      const noStockApi = await extraCompanyApi(noStock!);
      try {
        const reusable = await reusableMaterialActivity(noStockApi, lot.id);
        const { eventId } = await setupAcceptedEvent(noStockApi, { activityIds: [reusable.activity.id], budget: { eventDate: dayPlus(30), childrenCount: 10 } });
        await completeEventWithMaterialLoss(noStockApi, noStock!.tenantId, eventId, { productId: reusable.productId, extra: 1 });
      } finally {
        await noStockApi.dispose();
      }
      disableFeatureFlagDirect(noStock!.tenantId, 'feature_stock');
      await apiChangeTenantPlanBySuperAdmin(noStock!.tenantId, 'plan_free');
      lot.note(`Empresa sem o estoque: ${noStock!.name}`, `${ownerLogin(noStock!)} · plano gratuito, sem o estoque · 1 festa concluída com a conferência de materiais enviada (Eventos → Lista)`, { for: ['CE-27'] });
    },
  },
  {
    flow: '6.17',
    summary: '3 festas aceitas com o valor dividido em 3 parcelas (o histórico já mostra a criação pelo aceite e "Plano de pagamento criado") um login de cada perfil interno e a outra empresa da massa, para escrever a nota, baixar o PDF do histórico e abrir o detalhe técnico na Auditoria.',
    run: async (lot) => {
      // Etapa 318 — a trilha já tem linhas com correlação (aceite e plano, pela
      // API) para o "Ver detalhe técnico" e para o PDF; o Financeiro não edita a
      // festa (sem "Adicionar nota") e o Gestor não vê a auditoria (sem o link).
      const events = await acceptedEvents(lot, 200);
      for (const e of events) await splitInThree(lot, e);
      noteEvents(lot, 'aceita, com 3 parcelas', events, () => '3 parcelas em aberto', { for: [['CF-50', 'CF-51', 'CF-52'], ['CE-29', 'CE-30'], []] });
      await noteRoleUsers(lot, { for: [[], ['CE-33'], ['CE-31']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-35'] });
    },
  },
  {
    flow: '6.18',
    summary: 'Uma empresa própria, com o checkout desligado e sem itens, 3 produtos retornáveis (entre eles o "Pula-pula Castelo"), o produto de consumo "Balão de festa", 3 categorias de evento e os logins de Administrador, Gestor e Financeiro, para montar o checkout do zero; uma segunda empresa própria com 30 itens de toda festa e 10 itens de regra no "Pula-pula Castelo"; e a outra empresa da massa, com um produto.',
    run: async (lot) => {
      // Etapa 566 — o checkout liga e ganha itens na empresa que quem testa monta:
      // na carga de tudo, a do lote recebe o checkout ligado pelos fluxos 6.19 a 6.21.
      const setup = await inOwnCompany(lot, 'c1', async (own) => {
        const reusable = await checkoutReusableProducts(own);
        const created = await apiCreateProduct(own.api, { name: CHECKOUT_CONSUMABLE_PRODUCT, unitCost: own.rng.int(1, 5) });
        return { reusable, consumable: { id: created.id, name: CHECKOUT_CONSUMABLE_PRODUCT }, categories: await eventCategories(own), roles: await roleUsers(own) };
      });
      lot.note(`Empresa do checkout do zero: ${setup.company.name}`, `${ownerLogin(setup.company)} · checkout desligado, sem nenhum item · sem o add-on de locação`, {
        for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-01', 'CE-03', 'CE-04', 'CE-06', 'CE-09'],
      });
      noteNamed(lot, 'Produto retornável (empresa do checkout do zero)', setup.result.reusable, () => 'volta ao estoque: aceita regra por material');
      noteNamed(lot, 'Produto de consumo (empresa do checkout do zero)', [setup.result.consumable], () => 'não volta ao estoque: some da busca da regra por material');
      noteNamed(lot, 'Categoria de evento (empresa do checkout do zero)', setup.result.categories, () => 'grupo Festa, para o item só de uma categoria');
      setup.result.roles.forEach((u, i) =>
        lot.note(`Usuário com perfil ${u.role} (empresa do checkout do zero)`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], ['CE-07', 'CE-08'], ['CE-07', 'CE-08']][i] }),
      );

      // CE-02 e CE-05: os tetos já cheios, noutra empresa, para a do CF-01 começar vazia.
      const full = await inOwnCompany(lot, 'c2', async (own) => {
        const [castle] = await checkoutReusableProducts(own);
        for (let n = 1; n <= 30; n++) {
          await assertOk(
            await own.api.post('/api/checkout/template-items', { data: { title: `Item de toda festa ${n}`, description: null, kind: 'Task', isMandatory: false, eventCategoryId: null, sortOrder: null } }),
            'POST /api/checkout/template-items (massa 6.18)',
          );
        }
        for (let n = 1; n <= 10; n++) {
          await assertOk(
            await own.api.post('/api/checkout/material-rules', { data: { targetType: 'Product', targetId: castle!.id, title: `Item da regra ${n}`, description: null, kind: 'Task', isMandatory: false, sortOrder: null } }),
            'POST /api/checkout/material-rules (massa 6.18)',
          );
        }
        return castle!.name;
      });
      lot.note(`Empresa dos tetos do checkout: ${full.company.name}`, `${ownerLogin(full.company)} · 30 itens de toda festa ("Item de toda festa 1" a "30") · 10 itens de regra no "${full.result}" ("Item da regra 1" a "10")`, { for: ['CE-02', 'CE-05'] });
      await noteOtherCompany(lot, 'product', { for: ['CE-10'] });
    },
  },
  {
    flow: '6.19',
    summary: 'Na empresa do lote, com o checkout ligado: 5 festas (uma com o checkout aberto; duas concluídas pelo dono com um item acrescentado na festa, um descarte e a avaliação do cliente; uma concluída automaticamente pelo ciclo diário; uma com "Checkout não feito") e os logins de Administrador, Gestor e Financeiro, o Administrador e o Gestor já com os avisos "Checkout para revisar" no sino. Numa empresa própria da revisão, só com elas a revisar: 4 festas (duas concluídas pelo dono, uma concluída automaticamente e uma com "Checkout não feito"). Numa segunda empresa própria, o checkout ligado e uma festa com o checkout aberto; e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      // Etapa 566 — o card soma as festas a revisar e o CF-02 leva um item ao
      // modelo do checkout: esse conjunto vive numa empresa própria; a do lote
      // tem uma festa para cada cenário que conclui, reabre ou revisa.
      const reviewKinds: ReviewKind[] = ['owner', 'auto', 'notDone', 'owner'];
      const review = await inOwnCompany(lot, 'd1', (own) => checkoutReviewParties(own, reviewKinds));
      lot.note(`Empresa da revisão do checkout: ${review.company.name}`, `${ownerLogin(review.company)} · só as 4 festas abaixo a revisar`, { for: ['CF-02', 'CF-03', 'CF-04', 'CF-05', 'CE-06'] });
      noteReviewParties(lot, 'Empresa da revisão: ', review.result, reviewKinds, { for: [['CF-02', 'CF-03'], ['CF-03', 'CF-04'], ['CF-03', 'CF-05'], ['CF-03', 'CE-06']] });

      const lotKinds: ReviewKind[] = ['open', 'owner', 'owner', 'auto', 'notDone'];
      const parties = await checkoutReviewParties(lot, lotKinds);
      noteReviewParties(lot, '', parties, lotKinds, { for: [['CF-01'], ['CE-04'], ['CE-03', 'CE-05', 'CE-07'], ['CE-01'], ['CE-02']] });
      await noteRoleUsers(lot, { for: [[], ['CF-01', 'CE-04'], ['CE-07']] });

      // CE-08: quem testa desliga o checkout, que vale para a empresa inteira.
      const off = await checkoutCompany(lot, 'semcheckout619', false);
      lot.note(`Empresa para desligar o checkout: ${off.account.name}`, `${ownerLogin(off.account)} · checkout ligado com os itens sugeridos · 1 festa com o checkout aberto (Eventos → Lista)`, { for: ['CE-08'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-09'] });
    },
  },
  {
    flow: '6.20',
    summary: '14 festas aceitas, cada uma levando um produto retornável na lista "o que levar" (as da "Cama elástica" com regra por material), numa empresa com o checkout ligado, os seis itens sugeridos e o item obrigatório "Recolher o lixo da festa": duas com o checkout nunca aberto, sete com o checkout aberto e tudo pendente, uma com o "Recolher" já marcado, uma com um item já marcado, uma concluída, uma com 60 itens e uma cancelada depois de aberta; os logins de Administrador, Gestor e Financeiro, o acesso ao Portal de cada colaborador e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      // Etapa 566 — uma festa por cenário que marca, descarta, conclui ou soma itens.
      const parties = await checkoutParties(lot, 14);
      const states: string[] = [];
      for (let i = 0; i < parties.length; i++) {
        const { party, product } = parties[i]!;
        if (i < 2) {
          states.push('aba "Checkout" nunca aberta');
          continue;
        }
        const items = await openCheckout(lot, party.id);
        let state = 'checkout aberto, tudo pendente';
        if (i === 3) {
          const collect = items.find((it) => it.title.startsWith(`Recolher ${product.name}`));
          if (!collect) throw new Error(`6.20: o checkout não tem "Recolher ${product.name}".`);
          await checkoutPost(lot, party.id, `items/${collect.id}/resolve`, { status: 'Done', note: null, rating: null });
          state = `checkout aberto, "${collect.title}" já marcado`;
        } else if (i === 7) {
          const task = items.find((it) => it.kind === 'Task');
          await checkoutPost(lot, party.id, `items/${task!.id}/resolve`, { status: 'Done', note: null, rating: null });
          state = `checkout aberto, "${task!.title}" marcado e os outros pendentes`;
        } else if (i === 10) {
          await checkoutPost(lot, party.id, 'conclude');
          state = 'checkout concluído';
        } else if (i === 11) {
          fillCheckoutItemsDirect(party.id, 60);
          state = 'checkout aberto, com 60 itens';
        } else if (i === 13) {
          await apiCancelEvent(lot.api, party.id, 'O cliente desmarcou (massa 6.20)');
          state = 'cancelada depois de o checkout ser aberto';
        }
        states.push(state);
      }
      noteEvents(lot, 'aceita', parties.map((p) => p.party), (_, i) => {
        const product = parties[i]!.product;
        const rule = product.name === CHECKOUT_REUSABLE_PRODUCTS[1] ? ` · com a regra "${CHECKOUT_RULE_TITLE}"` : '';
        return `leva ${product.name} (retornável)${rule} · ${states[i]} · aba "Checkout"`;
      }, {
        for: [['CF-05'], ['CF-05'], ['CF-09'], ['CF-09'], ['CF-07'], ['CF-08'], ['CF-06'], ['CF-10'], ['CE-11', 'CE-12', 'CE-13', 'CE-14', 'CE-18', 'CE-21'], ['CE-15'], ['CE-16'], ['CE-17'], ['CE-20'], ['CE-19']],
      });
      lot.note('Checkout da festa', `ligado · seis itens sugeridos + "${CHECKOUT_MANDATORY_ITEM}" (obrigatório)`);
      await noteRoleUsers(lot, { for: [[], [], ['CE-21']] });
      await notePortalUsers(lot, { for: [['CE-21'], [], []] });
      await noteOtherCompany(lot, 'event', { for: ['CE-22'] });
    },
  },
  {
    flow: '6.21',
    summary: '12 festas numa empresa com o checkout ligado, o add-on de IA e o recurso "Checkout da festa com IA" ligado na Central de IA: 3 com o checkout ainda não aberto (a primeira abertura pede as sugestões à IA), 7 com o checkout aberto e 3 sugestões da IA esperando avaliação (cinco com a última sugestão há 2 horas, uma há 10 minutos e uma com a lista cheia de 60 itens), o provedor de IA de teste respondendo erro para uma não aberta e uma aberta, e 2 festas de hoje com as mesmas 3 sugestões, o líder e um colega confirmados com acesso ao Portal; os logins de Administrador, Gestor e Financeiro; três empresas próprias com o checkout ligado e uma festa com o checkout aberto (sem IA no plano, com as 3 sugestões gravadas; com a IA e o recurso desligado; sem IA, com as 3 sugestões, para desligar o checkout); e a outra empresa da massa, com uma festa. Sugestão nova (o bloco nas 3 festas não abertas e o "Sugerir de novo" que traz itens) só aparece com o provedor de IA de verdade configurado no back, com a chave dele: o simulador de IA da stack de teste não devolve itens de checkout, e a festa fica sem o bloco, como no CE-05.',
    run: async (lot) => {
      await noteRoleUsers(lot, { for: [[], [], ['CE-11']] });
      const { fresh, prepared, today } = await aiCheckoutParties(lot);
      // CE-05 (Festa 2) e CE-06 (Festa 7): o provedor de IA de teste responde erro para a atividade
      // de cada uma (o nome dela vai no pedido à IA), como o spec 6.21 E16. Vive na memória do simulador.
      for (const match of [`${lot.id}IA-2`, `${lot.id}IA-7`]) await fakeOpenAi.failNext(match, 20);
      const downNote = ' · o provedor de IA de teste responde erro para esta festa (as próximas 20 chamadas; vale enquanto a stack do e2e não reiniciar)';
      const suggestions = CHECKOUT_AI_SUGGESTIONS.map((s) => `"${s.title}"`).join(', ');
      fresh.forEach((e, i) =>
        lot.note(`Festa ${i + 1} (checkout não aberto)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · aba "Checkout" ainda não aberta: a primeira abertura gera a lista e pede as sugestões à IA${i === 1 ? downNote : ''}`, {
          for: [['CF-01'], ['CE-05'], []][i],
        }),
      );
      prepared.forEach(({ party: e, note }, i) =>
        lot.note(`Festa ${fresh.length + i + 1} (checkout aberto)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · ${note} · aba "Checkout"${i === 3 ? downNote : ''}`, {
          for: [['CF-02'], ['CF-03'], ['CF-05'], ['CE-06'], ['CE-08'], ['CE-01'], ['CE-07', 'CE-11']][i],
        }),
      );
      today.parties.forEach((e, i) =>
        lot.note(`Festa de hoje ${i + 1} (Portal)`, `Cliente ${e.clientName} · ${e.venue} · ${today.lines[i]} · 3 sugestões da IA no card "Checkout da festa" do Portal e na aba "Checkout"`, {
          for: [['CF-04', 'CE-10'], ['CE-09']][i],
        }),
      );
      lot.note('Sugestões da IA gravadas', `${suggestions} · uma em cada grupo: "Recolher", "Cliente" e "Tarefas"`);
      lot.note('Checkout da festa com IA', 'ligado em Configurações → Central de IA');

      // CE-02, CE-03 e CE-14: plano, recurso e checkout valem para a empresa inteira.
      const noAi = await checkoutCompany(lot, 'semia621', false);
      seedCheckoutAiSuggestionsDirect(noAi.partyId, CHECKOUT_AI_SUGGESTIONS, 120);
      lot.note(`Empresa sem IA no plano: ${noAi.account.name}`, `${ownerLogin(noAi.account)} · checkout ligado · 1 festa com o checkout aberto e as 3 sugestões da IA gravadas (Eventos → Lista)`, { for: ['CE-02'] });
      const aiOff = await checkoutCompany(lot, 'iadesligada621', true);
      lot.note(`Empresa com o recurso desligado: ${aiOff.account.name}`, `${ownerLogin(aiOff.account)} · add-on de IA no plano · "Checkout da festa com IA" desligado na Central de IA · 1 festa com o checkout aberto`, { for: ['CE-03'] });
      const toTurnOff = await checkoutCompany(lot, 'desligar621', false);
      seedCheckoutAiSuggestionsDirect(toTurnOff.partyId, CHECKOUT_AI_SUGGESTIONS, 120);
      lot.note(`Empresa para desligar o checkout: ${toTurnOff.account.name}`, `${ownerLogin(toTurnOff.account)} · checkout ligado · 1 festa com o checkout aberto e as 3 sugestões da IA gravadas`, { for: ['CE-14'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-12'] });
    },
  },
  {
    flow: '6.22',
    summary: '9 festas aceitas com o bloco "Brincadeiras dirigidas" (40 min, preenchido pelo repertório) e líder e apoio escalados: duas de um tipo de evento com modelo de repertório (duas brincadeiras, uma fixada, e uma reserva), cinco com o repertório vazio, uma com uma brincadeira livre definida e uma com 30 principais e 5 reservas; 1 festa com um bloco próprio do fluxo e duas brincadeiras do banco nele; uma festa sem bloco, uma vendida por pacote, as 3 brincadeiras ativas do banco e uma brincadeira própria para inativar; os logins de Administrador, Gestor e Financeiro e a outra empresa da massa, com uma festa e uma brincadeira.',
    run: async (lot) => {
      // Etapa 566 — uma festa por cenário que mexe no repertório dela.
      const parties = await repertoireParties(lot, {
        layout: [
          ['template', 'Festa 1'],
          ['template', 'Festa 1B'],
          ['block', 'Festa 2A'],
          ['block', 'Festa 2B'],
          ['block', 'Festa 2C'],
          ['block', 'Festa 2D'],
          ['block', 'Festa 3A'],
          ['block', 'Festa 3B'],
          ['block', 'Festa 3C'],
          ['plain', 'Festa 4'],
          ['package', 'Festa 5'],
        ],
        notes: { for: [['CF-01', 'CF-05'], ['CE-08'], ['CF-06'], ['CE-03'], ['CE-04'], ['CE-05'], ['CF-02', 'CF-03', 'CF-04'], ['CE-02'], ['CE-06'], ['CE-01'], ['CE-01']] },
      });
      const [bank, slot] = [await games(lot), await repertoireSlot(lot)];

      // CE-02: os tetos de principais e de reservas já cheios.
      const full = parties.find((p) => p.name === 'Festa 3B')!;
      for (let n = 1; n <= 30; n++) {
        const res = await lot.api.post(`/api/events/${full.eventId}/repertoire/items`, {
          data: { gameId: null, title: `Principal ${n}`, notes: null, durationMinutes: 5, slotActivityId: slot.id, role: 'Main', indoorSuitability: 'Indoor', materials: [] },
        });
        await assertOk(res, `incluir a principal ${n} na ${full.label}`);
      }
      for (let n = 1; n <= 5; n++) {
        const res = await lot.api.post(`/api/events/${full.eventId}/repertoire/items`, {
          data: { gameId: null, title: `Reserva ${n}`, notes: null, durationMinutes: 10, slotActivityId: slot.id, role: 'Reserve', indoorSuitability: 'Indoor', materials: [] },
        });
        await assertOk(res, `incluir a reserva ${n} na ${full.label}`);
      }
      lot.note(`${full.label}: situação`, '30 principais livres ("Principal 1" a "Principal 30", 5 min cada) e 5 reservas livres ("Reserva 1" a "Reserva 5"): o topo diz "30 de 30 principais · 5 de 5 reservas"');

      // CE-05: a brincadeira que a aba B edita enquanto a aba A a remove.
      const twoTabs = parties.find((p) => p.name === 'Festa 2D')!;
      const twoTabsGame = `Roda de música ${lot.id}`;
      await apiAddItem(lot.api, adminRepertoireUrl(twoTabs.eventId), addItemBody({ slotActivityId: slot.id, title: twoTabsGame, durationMinutes: 10 }), twoTabsGame);
      lot.note(`${twoTabs.label}: situação`, `"${twoTabsGame}" (livre, 10 min) definida no bloco`);

      // CE-06: uma brincadeira própria, para quem testa inativar sem tirar a do banco dos outros fluxos.
      const gameName = `Brincadeira para inativar ${lot.id}`;
      await assertOk(
        await lot.api.post('/api/repertoire/games', {
          data: {
            name: gameName, rules: 'Brincadeira da massa de teste.', minAge: 3, maxAge: 10, minChildren: 4, maxChildren: 20, durationMinutes: 10,
            indoorSuitability: 'Indoor', energy: 'Moderate', materials: [{ productId: null, title: 'Bola', quantityMode: 'Reusable', quantity: null, unit: null }],
          },
        }),
        'criar a brincadeira do CE-06 (massa 6.22)',
      );
      lot.note(`Brincadeira para inativar: ${gameName}`, 'ativa no banco (Catálogo → Brincadeiras), só deste cenário', { for: ['CE-06'] });

      // CE-07: um bloco próprio, para quem testa tirar a marca sem mexer no bloco das outras festas do lote.
      const ownSlotName = `Brincadeiras dirigidas do 6.22 ${lot.id}`;
      const ownSlot = await apiCreateActivity(lot.api, { name: ownSlotName, durationMinutes: 40, status: 'Active', filledByRepertoire: true, description: 'Bloco próprio do cenário CE-07 da massa' });
      const [client] = await clients(lot);
      const ownDate = lot.freeDay(dayPlus(110));
      const ownVenue = lot.rng.pick(VENUES);
      const { eventId: ownEventId } = await setupAcceptedEvent(lot.api, { clientId: client!.id, activityIds: [ownSlot.id], budget: { eventDate: ownDate, childrenCount: 12, eventLocation: ownVenue } });
      for (const game of [bank[0]!, bank[1]!]) {
        const res = await lot.api.post(`/api/events/${ownEventId}/repertoire/items`, {
          data: { gameId: game.id, title: null, notes: null, durationMinutes: null, slotActivityId: ownSlot.id, role: 'Main', indoorSuitability: null, materials: null },
        });
        await assertOk(res, `incluir ${game.name} no bloco próprio (massa 6.22)`);
      }
      lot.note('Festa 6 (com bloco próprio)', `Cliente ${client!.name} · ${brDate(ownDate)} · ${ownVenue} · bloco ${ownSlotName} (40 min) com ${bank[0]!.name} e ${bank[1]!.name}`, { for: ['CE-07'] });

      await noteGames(lot);
      await noteRoleUsers(lot, { for: [[], [], ['CE-08']] });
      await noteOtherCompany(lot, 'event', { for: ['CE-09'] });
      await noteOtherCompany(lot, 'game', { for: ['CE-09'] });
    },
  },
  {
    flow: '6.23',
    summary: '11 festas com o bloco "Brincadeiras dirigidas" e líder e apoio escalados (as três primeiras nos próximos 7 dias): três com o repertório definido pelo escritório, quatro definidas pelo líder no Portal com uma sugestão do apoio esperando decisão (uma delas com tema, faixa etária e uma restrição gravados no formulário pós-aceite), três em montagem com uma sugestão do apoio e uma com uma brincadeira de quatro materiais (um produto com 12 no Principal, um com 4 no Principal e 2 na casa do apoio, um sem saldo e um em texto livre); mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco, o acesso ao Portal da equipe, os logins de Administrador, Gestor e Financeiro, uma empresa própria com as festas do repertório (para mudar o prazo), uma empresa própria sem o estoque, com a festa dos quatro materiais, e a outra empresa da massa, com uma festa e um produto.',
    run: async (lot) => {
      // Etapa 566 — uma festa por cenário que aprova, pede ajuste, decide, define ou cancela.
      const parties = await repertoireUnderReview(lot, {
        layout: [
          ['template', 'Festa 1A'],
          ['block', 'Festa 2A'],
          ['block', 'Festa 3A'],
          ['template', 'Festa 1B'],
          ['template', 'Festa 1C'],
          ['block', 'Festa 2B'],
          ['block', 'Festa 2C'],
          ['block', 'Festa 2D'],
          ['block', 'Festa 3B'],
          ['block', 'Festa 3C'],
          ['block', 'Festa 6'],
          ['plain', 'Festa 4'],
          ['package', 'Festa 5'],
        ],
        dayOffsets: [5, 6, 7, 30, 33, 36, 39, 42, 45, 48, 51, 40, 47],
        notes: { for: [['CE-03', 'CE-05', 'CF-06'], ['CF-03', 'CF-06'], ['CE-01', 'CE-02'], ['CF-02'], ['CE-06'], ['CF-01'], ['CE-01'], ['CE-04'], ['CF-03', 'CF-04'], ['CF-09'], ['CF-07', 'CF-08', 'CE-09'], ['CF-09'], []] },
      });
      // CF-06: o que a família informou no formulário pós-aceite.
      const informed = parties.find((p) => p.name === 'Festa 2A')!;
      await apiPatchFormData(lot.api, informed.eventId, { eventTheme: 'Fundo do mar', childrenAgeRange: '4 a 7 anos', restrictions: 'Uma criança com alergia a amendoim' });
      lot.note(`${informed.label}: formulário`, 'Tema "Fundo do mar", faixa informada "4 a 7 anos" e uma restrição alimentar gravados no formulário pós-aceite');
      const stock = parties.find((p) => p.name === 'Festa 6')!;
      lot.note(`${stock.label}: materiais`, await stockMaterialParty(lot, stock));
      await noteGames(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });

      // CF-05: o prazo para definir vale para a empresa inteira.
      const deadline = await inOwnCompany(lot, 'b2', (own) => repertoireUnderReview(own));
      lot.note(`Empresa do prazo do repertório: ${deadline.company.name}`, `${ownerLogin(deadline.company)} · "Avaliação: Festa 1" definida pelo escritório e "Avaliação: Festa 2" definida pelo líder, nos próximos 7 dias, ninguém avaliou · "Avaliação: Festa 3" em montagem`, { for: ['CF-05'] });

      // CE-08: o estoque sai do plano da empresa inteira.
      const noStock = await inOwnCompany(lot, 'b3', async (own) => {
        const [party] = await repertoireParties(own, { prefix: 'Estoque: ', layout: [['block', 'Festa 6']] });
        return stockMaterialParty(own, party!);
      });
      const noStockTenant = noStock.company.tenantId;
      disableFeatureFlagDirect(noStockTenant, 'feature_stock');
      await apiChangeTenantPlanBySuperAdmin(noStockTenant, 'plan_free');
      lot.note(`Empresa sem o estoque: ${noStock.company.name}`, `${ownerLogin(noStock.company)} · plano gratuito, sem o estoque · "Estoque: Festa 6 (com bloco)": ${noStock.result}`, { for: ['CE-08'] });

      await noteOtherCompany(lot, 'event', { for: ['CE-07'] });
      await noteOtherCompany(lot, 'product', { for: ['CE-09'] });
    },
  },
  {
    flow: '6.24',
    summary: '11 festas com o bloco "Brincadeiras dirigidas", "Pique-pega" (só ao ar livre) definida e líder e apoio escalados: nove ao ar livre e com um Plano B pronto que não troca o bloco, sem modelo de repertório (a "Festa 1" amanhã, com o aviso de chuva já no sino: a carga dispara a rotina diária; a "Festa 1C" com uma segunda brincadeira só ao ar livre, "Pega-bandeira"; a "Festa 1F" com a substituta livre "Mímica sem material"; a "Festa 1H" já com a substituta "Mímica com lenço", do banco e com material; a "Festa 1I" com a lista "Fechado" sem sugestões da equipe); uma ao ar livre com um Plano B pronto que troca o bloco inteiro; uma em local coberto; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco, o acesso ao Portal da equipe, os logins de Administrador, Gestor e Financeiro e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      // Etapa 566 — uma festa por cenário que escolhe a substituta, ativa o Plano B ou grava em duas abas.
      // Sem modelo (`block`): o modelo do tipo de evento põe duas brincadeiras do banco sorteado, e a
      // "Caça ao tesouro" (só ao ar livre) entre elas muda a contagem do aviso de chuva.
      const parties = await repertoireRainVersion(lot, {
        layout: [
          ['block', 'Festa 1'],
          ['block', 'Festa 1B'],
          ['block', 'Festa 1C'],
          ['block', 'Festa 1D'],
          ['block', 'Festa 1E'],
          ['block', 'Festa 1F'],
          ['block', 'Festa 1G'],
          ['block', 'Festa 1H'],
          ['block', 'Festa 1I'],
          ['block', 'Festa 2'],
          ['block', 'Festa 3'],
          ['plain', 'Festa 4'],
          ['package', 'Festa 5'],
        ],
        dayOffsets: [1, 30, 33, 36, 39, 42, 2, 3, 45, 6, 7, 40, 47],
        notes: { for: [['CF-04'], ['CF-05'], ['CF-07'], ['CE-02'], ['CE-01'], ['CF-08'], ['CF-01'], ['CF-06'], ['CE-03'], ['CF-03'], ['CF-02'], [], []] },
        withBankSubstitute: 'Festa 1H',
      });
      // CE-03: a lista fechada pelo gestor, sem sugestões: no Portal ninguém escolhe nem sugere substituta.
      const locked = parties.find((p) => p.name === 'Festa 1I')!;
      await apiPutRepertoireSettings(lot.api, locked.eventId, { editMode: 'Locked', acceptsSuggestions: false, responsibleCollaboratorId: null });
      lot.note(`${locked.label}: configuração`, 'Modo "Fechado: só o gestor altera", sem "Aceitar sugestões da equipe", gravado pela carga em "Configurar repertório"');
      await noteGames(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot, { for: [[], [], ['CE-03']] });
      await noteOtherCompany(lot, 'event', { for: ['CE-04'] });
      // CF-04: o aviso de chuva e o "Complete a versão de chuva" saem da rotina diária, que roda uma vez
      // por dia por empresa e pode ter passado antes da "Festa 1"; o "Rodar agora" não roda de novo.
      await apiTriggerDailyJob(lot.api);
    },
  },
  {
    flow: '6.25',
    summary: 'O add-on de IA e o recurso "Repertório com IA" ligados; 12 festas com o bloco "Brincadeiras dirigidas" e líder e apoio escalados: a "Festa 1" amanhã, com o modelo da categoria; sete ao ar livre, com "Pique-pega" (só ao ar livre) definida, 23 min livres no bloco e um Plano B pronto que não troca o bloco, numa delas a lista "Fechado" sem sugestões da equipe; três com a primeira brincadeira do banco definida, numa delas o apoio já recusou a escala; uma com "Seu mestre mandou" (calma, do fluxo) definida; mais uma festa sem bloco, uma por pacote, as 3 brincadeiras do banco e 4 do fluxo (uma de 30 min e três de 10 min, duas calmas e uma agitada), o acesso ao Portal da equipe, os logins de Administrador, Gestor e Financeiro, quatro empresas próprias com o repertório com IA (uma passada para o plano gratuito, sem IA; uma para desligar o recurso; uma para baixar o teto de sugestões; uma com a festa de amanhã, para fechar a lista na véspera) e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      // Etapa 566 — uma festa por cenário que aceita sugestão, completa, troca ou cancela.
      const parties = await repertoireSuggestions(lot, {
        layout: [
          ['template', 'Festa 1'],
          ['block', 'Festa 2A'],
          ['block', 'Festa 3A'],
          ['block', 'Festa 2B'],
          ['block', 'Festa 2C'],
          ['block', 'Festa 2D'],
          ['block', 'Festa 2E'],
          ['block', 'Festa 2F'],
          ['block', 'Festa 2G'],
          ['block', 'Festa 3B'],
          ['block', 'Festa 3C'],
          ['block', 'Festa 3D'],
          ['plain', 'Festa 4'],
          ['package', 'Festa 5'],
        ],
        dayOffsets: [1, 5, 6, 30, 33, 36, 39, 42, 45, 48, 51, 54, 40, 47],
        notes: { for: [[], ['CF-01'], ['CF-02'], ['CF-03'], ['CF-04'], ['CF-05'], ['CF-06'], ['CE-07'], ['CE-12'], ['CE-05'], ['CE-06'], ['CE-14'], [], []] },
      });
      // CE-14: o apoio da festa já recusou a escala pelo Portal.
      const declined = parties.find((p) => p.name === 'Festa 3D')!;
      const helper = await portalSession(lot, declined.helper!.id);
      try {
        await portalDeclineEvent(helper, declined.eventId, 'Não vou conseguir ir (massa 6.25)');
      } finally {
        await helper.dispose();
      }
      lot.note(`${declined.label}: escala`, `${declined.helper!.name} (apoio) recusou a escala pelo Portal`);
      // CE-12: a lista fechada pelo gestor, sem sugestões da equipe.
      const locked = parties.find((p) => p.name === 'Festa 2G')!;
      await apiPutRepertoireSettings(lot.api, locked.eventId, { editMode: 'Locked', acceptsSuggestions: false, responsibleCollaboratorId: null });
      lot.note(`${locked.label}: configuração`, 'Modo "Fechado: só o gestor altera", sem "Aceitar sugestões da equipe", gravado pela carga em "Configurar repertório"');
      await noteGames(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot, { for: [[], [], ['CE-11']] });

      // CE-01, CE-02, CE-03 e CE-13: plano, recurso e parâmetros valem para a empresa inteira.
      const noAi = await inOwnCompany(lot, 'e1', (own) => repertoireSuggestions(own, { layout: [['block', 'Festa 2']] }));
      disableFeatureFlagDirect(noAi.company.tenantId, 'feature_ai');
      await apiChangeTenantPlanBySuperAdmin(noAi.company.tenantId, 'plan_free');
      lot.note(`Empresa sem IA no plano: ${noAi.company.name}`, `${ownerLogin(noAi.company)} · passada para o plano gratuito, sem IA · "Sugestões: Festa 2 (com bloco)" ao ar livre, com Pique-pega`, { for: ['CE-01'] });
      const aiOff = await inOwnCompany(lot, 'e2', (own) => repertoireSuggestions(own, { layout: [['block', 'Festa 2']] }));
      lot.note(`Empresa para desligar o recurso: ${aiOff.company.name}`, `${ownerLogin(aiOff.company)} · "Repertório com IA" ligado · "Sugestões: Festa 2 (com bloco)" ao ar livre, com Pique-pega`, { for: ['CE-02'] });
      const ceiling = await inOwnCompany(lot, 'e3', (own) => repertoireSuggestions(own, { layout: [['block', 'Festa 3']] }));
      lot.note(`Empresa para baixar o teto de sugestões: ${ceiling.company.name}`, `${ownerLogin(ceiling.company)} · "Repertório com IA" ligado · "Sugestões: Festa 3 (com bloco)" com a primeira brincadeira do banco definida`, { for: ['CE-03'] });
      const frozen = await inOwnCompany(lot, 'e4', async (own) => {
        await repertoireSuggestions(own, { layout: [['template', 'Festa 1']], dayOffsets: [1] });
        return portalUsers(own);
      });
      lot.note(`Empresa para fechar a lista na véspera: ${frozen.company.name}`, `${ownerLogin(frozen.company)} · "Sugestões: Festa 1 (com bloco e modelo)" amanhã (${brDate(tenantDayPlus(1))}), com líder e apoio com acesso ao Portal`, { for: ['CE-13'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-15'] });
    },
  },
  {
    flow: '6.9',
    summary: '5 festas: 4 agendadas e 1 concluída, cada uma com a equipe num estado: a Ana desatualizada (conferiu antes de o horário mudar, com a conversa do WhatsApp aberta) e a Bia pendente, as duas com acesso ao Portal; a equipe em dia; a festa concluída; ninguém confirmado; o confirmado sem Portal. Mais o usuário Financeiro e a outra empresa da massa.',
    run: async (lot) => {
      const phoneNumberId = await whatsappChannel(lot);
      const [ana, bia, carla, davi, edu, fabi] = await ownCollaborators(lot, 'conf69', [
        { portal: true, firstName: 'Ana' },
        { portal: true, firstName: 'Bia' },
        { portal: true, firstName: 'Carla' },
        { portal: true, firstName: 'Davi' },
        { firstName: 'Edu' },
        { portal: true, firstName: 'Fabi' },
      ]);
      const parties = await acceptedEventsAt(lot, [6, 8, 10, 12, 14].map((d) => ({ date: dayPlus(d), startTime: '14:00', endTime: '18:00' })));
      const [a, b, c, d, e] = parties;
      await confirmTeam(lot, a!.id, [ana!]);
      await reviewPartyByPortal(ana!, a!.id);
      await apiPatchEvent(lot.api, a!.id, { startTime: '15:00', endTime: '19:00' });
      await confirmTeam(lot, a!.id, [bia!], false);
      await receiveInbound(phoneNumberId, toE164Br(ana!.phone), 'Oi, sou da equipe');
      await confirmTeam(lot, b!.id, [carla!]);
      await reviewPartyByPortal(carla!, b!.id);
      await apiAssignCollaborator(lot.api, c!.id, davi!.id, { isLeader: true });
      await startParty(lot, c!.id, davi!.id);
      await apiCompleteEvent(lot.api, c!.id);
      await apiAssignCollaborator(lot.api, d!.id, fabi!.id, { isLeader: true });
      await confirmTeam(lot, e!.id, [edu!]);
      const url = (ev: SeededEvent) => `${brDate(ev.eventDate)} · ${lot.frontUrl}/app/events/${ev.id}`;
      lot.note('Festa A (Ana desatualizada, Bia pendente)', `${url(a!)} · horário mudado para 15:00 às 19:00 depois da conferência da Ana · ${portalLine(ana!)} · ${portalLine(bia!)}`, { for: ['CF-01'] });
      lot.note('Festa B (equipe em dia)', `${url(b!)} · ${portalLine(carla!)}, conferiu a versão atual`, { for: ['CE-01', 'CE-05', 'CE-06'] });
      lot.note('Festa C (concluída)', `${url(c!)} · líder ${davi!.name}, confirmado`, { for: ['CE-02'] });
      lot.note('Festa D (ninguém confirmou)', `${url(d!)} · ${fabi!.name} escalada, sem responder`, { for: ['CE-03'] });
      lot.note('Festa E (equipe sem Portal)', `${url(e!)} · ${edu!.name} confirmado, sem acesso ao Portal, nunca conferiu`, { for: ['CE-04'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-06'] });
    },
  },
  {
    flow: '6.10',
    summary: '3 festas agendadas de 20 crianças, cada uma com a "Bexiga" a 1 por criança e 100 no estoque: uma sem margem, uma com 5 crianças a mais ajustadas nesta festa e uma com 5 a mais e a recreadora confirmada com acesso ao Portal.',
    run: async (lot) => {
      const plain = await marginParty(lot, '610a', 30);
      const back = await marginParty(lot, '610b', 32);
      const portal = await marginParty(lot, '610c', 34);
      for (const p of [back, portal]) await assertOk(await putMaterialMargin(lot.api, p.eventId, 5), 'ajustar a margem da festa (massa 6.10)');
      const [gabi] = await ownCollaborators(lot, 'margem610', [{ portal: true, firstName: 'Gabi' }]);
      await confirmTeam(lot, portal.eventId, [gabi!]);
      lot.note('Festa 1 (sem margem)', marginLine(lot, plain), { for: ['CF-01'] });
      lot.note('Festa 2 (+5 crianças nesta festa)', marginLine(lot, back), { for: ['CF-02'] });
      lot.note('Festa 3 (+5 crianças, com a recreadora no Portal)', `${marginLine(lot, portal)} · ${portalLine(gabi!)} · no Portal: ${lot.frontUrl}/portal/events/${portal.eventId}/material-checklist`, { for: ['CF-03', 'CF-04', 'CE-01'] });
    },
  },
  {
    flow: '6.11',
    summary: '2 festas de 20 crianças com a "Bexiga" a 1 por criança: uma agendada, sem ajuste da margem, e uma concluída com 23 presentes lançados. Mais o usuário Financeiro e a outra empresa da massa.',
    run: async (lot) => {
      const open = await marginParty(lot, '611a', 36);
      const done = await marginParty(lot, '611b', 38);
      const [leader] = await ownCollaborators(lot, 'margem611', [{ firstName: 'Hugo' }]);
      await apiAssignCollaborator(lot.api, done.eventId, leader!.id, { isLeader: true });
      await startParty(lot, done.eventId, leader!.id);
      await apiCompleteEvent(lot.api, done.eventId);
      await apiRegisterActualChildren(lot.api, done.eventId, 23);
      lot.note('Festa 1 (agendada, sem ajuste)', marginLine(lot, open), { for: ['CF-01', 'CE-01', 'CE-03'] });
      lot.note('Festa 2 (concluída, com 23 presentes)', `${marginLine(lot, done)} · líder ${leader!.name} · concluída pela carga`, { for: ['CE-02', 'CE-04'] });
      await noteRoleUsers(lot, { for: [[], [], ['CF-01', 'CE-01']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-03', 'CE-04'] });
    },
  },
  {
    flow: '6.30',
    summary: '7 séries semanais de 4 festas aceitas pelo cliente, sem contrato, uma para cada mudança (cancelar datas, encerrar, replicar e as recusas), 1 série da agenda de 4 compromissos externos, sem orçamento, os logins de Administrador, Gestor e Financeiro e uma empresa própria com uma série, para abrir o endereço dela.',
    run: async (lot) => {
      lot.note('Série da agenda (sem orçamento)', await agendaSeries(lot, 200), { for: ['CF-01'] });
      for (let i = 0; i < 7; i++) {
        lot.note(`Série de orçamento ${i + 1}`, await weeklySeriesWithUrl(lot, i, 210 + i * 7), {
          for: [['CF-02'], ['CF-03'], ['CF-04', 'CE-03'], ['CE-01'], ['CE-02', 'CE-10'], ['CE-04', 'CE-05'], ['CE-07', 'CE-09']][i],
        });
      }
      await noteRoleUsers(lot, { for: [[], [], ['CE-07']] });
      const other = await inOwnCompany(lot, 'd2', (own) => weeklySeriesWithUrl(own, 0, 60));
      lot.note(`Empresa com uma série própria: ${other.company.name}`, `${ownerLogin(other.company)} · ${other.result}`, { for: ['CE-08'] });
    },
  },
  {
    flow: '6.31',
    summary: '4 empresas próprias com a venda de ingressos, um evento público com o link de venda e um pedido Pix à espera do pagamento: uma sem credencial do cartão, uma com uma chave inventada já salva e sem teste e duas com o cartão ativo; uma empresa própria com a venda de ingressos que nunca configurou o cartão, uma sem a venda de ingressos no plano e a empresa do lote com a venda de ingressos e os logins de Administrador, Gestor e Financeiro.',
    run: async (lot) => {
      const toSet = await cardCompany(lot, 'cartao631', 'none');
      noteOwnCompany(lot, 'Empresa do cartão a configurar', toSet.account, ['sem credencial do cartão', ...toSet.parts, 'a chave de API é a de uma conta de teste do Asaas de quem testa: a carga não a cria'], { for: ['CF-01'] });
      const never = await ownCompany(lot, 'semcred631');
      await never.api.dispose();
      enableFeatureFlagDirect(never.account.tenantId, 'feature_ticketing');
      noteOwnCompany(lot, 'Empresa sem credencial', never.account, ['com a venda de ingressos, sem credencial do cartão'], { for: ['CE-01', 'CE-02', 'CE-03', 'CE-04'] });
      const invented = await cardCompany(lot, 'inventada631', 'saved');
      noteOwnCompany(lot, 'Empresa com chave inventada', invented.account, ['credencial salva com uma chave que o Asaas não conhece, "Falta testar a conexão"', ...invented.parts, 'o teste de conexão chama o Asaas: precisa de internet'], { for: ['CE-07'] });
      for (let i = 0; i < 2; i++) {
        const active = await cardCompany(lot, `ativo631${i + 1}`, 'active');
        noteOwnCompany(lot, `Empresa com o cartão ativo ${i + 1}`, active.account, ['cartão "Ativo", gravado pela carga', ...active.parts], { for: [['CF-02'], ['CF-03']][i] });
      }
      const [noTickets] = await companyAccounts(lot, 'semingresso631', 1, { confirmed: true, onboarded: true });
      noteOwnCompany(lot, 'Empresa sem a venda de ingressos', noTickets!, ['sem o add-on de ingressos'], { for: ['CE-05'] });
      await feature(lot, 'feature_ticketing');
      noteCompany(lot, { for: ['CE-08'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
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

// ───────────── 6.9 a 6.11 e FC-35/FC-36 — conferência e margem da festa (Etapa 454) ─────────────

type PortalPerson = { id: string; name: string; login: { email: string; password: string } | null };

/** Nome e login do Portal de quem tem acesso; só o nome de quem não tem. */
export function portalLine(p: PortalPerson): string {
  return p.login ? `${p.name} · Login: ${p.login.email} · Senha: ${p.login.password}` : p.name;
}

/** Escala na festa e confirma; o primeiro é o líder quando `leaderFirst`. */
export async function confirmTeam(lot: Lot, eventId: string, team: PortalPerson[], leaderFirst = true): Promise<void> {
  for (let i = 0; i < team.length; i++) {
    await apiAssignCollaborator(lot.api, eventId, team[i]!.id, { isLeader: leaderFirst && i === 0 });
    await apiConfirmCollaborator(lot.api, eventId, team[i]!.id);
  }
}

/** A pessoa confere a festa pelo Portal ("Conferi tudo" na versão de agora). */
export async function reviewPartyByPortal(p: PortalPerson, eventId: string): Promise<void> {
  const portal = await extraCompanyApi(p.login!);
  try {
    await apiReviewEventInfo(portal, eventId);
  } finally {
    await portal.dispose();
  }
}

export interface MarginParty {
  eventId: string;
  date: string;
  balloon: string;
  balloonId: string;
  giz: string | null;
}

/**
 * Festa aceita de 20 crianças com a "Bexiga <tag>" a 1 por criança e 100 no
 * estoque (molde do `setupMarginParty` do e2e, com os nomes da massa); `withGiz`
 * põe na mesma atividade o "Giz <tag>", com 1 só no estoque, para a lista de compras.
 */
export async function marginParty(lot: Lot, tag: string, day: number, opts: { withGiz?: boolean; date?: string } = {}): Promise<MarginParty> {
  const balloon = `Bexiga ${tag} ${lot.id}`;
  const balloonId = (await apiCreateProduct(lot.api, { name: balloon })).id;
  await apiPurchase(lot.api, balloonId, 100);
  const productIds = [balloonId];
  let giz: string | null = null;
  if (opts.withGiz) {
    giz = `Giz ${tag} ${lot.id}`;
    const gizId = (await apiCreateProduct(lot.api, { name: giz })).id;
    await apiPurchase(lot.api, gizId, 1);
    productIds.push(gizId);
  }
  const activity = await apiCreateActivity(lot.api, {
    name: `Oficina de bexiga ${tag} ${lot.id}`,
    status: 'Active',
    activityProducts: productIds.map((productId) => ({ productId, qtyPerChild: 1, isChecklistOnly: false })),
  });
  const client = (await clients(lot))[0]!;
  const date = opts.date ?? lot.freeDay(dayPlus(day));
  const { eventId } = await setupAcceptedEvent(lot.api, {
    clientId: client.id,
    activityIds: [activity.id],
    budget: { eventDate: date, startTime: '14:00', endTime: '18:00', childrenCount: 20, eventLocation: lot.rng.pick(VENUES) },
  });
  return { eventId, date, balloon, balloonId, giz };
}

export function marginLine(lot: Lot, p: MarginParty): string {
  return `${brDate(p.date)} · 20 crianças · ${p.balloon} a 1 por criança, 100 no estoque${p.giz ? ` · ${p.giz} a 1 por criança, 1 no estoque` : ''} · ${lot.frontUrl}/app/events/${p.eventId}`;
}
