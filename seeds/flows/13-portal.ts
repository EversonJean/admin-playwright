import {
  apiAddCollaboratorSkill,
  apiCreateCollaborator,
  apiCreateProduct,
  apiCreateSkill,
  apiSetCollaboratorStatus,
  apiSetSettingParameter,
  apiCreateActivity,
} from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiStartEvent,
  setupCommunityEvent,
} from '../../helpers/api-event-flow';
import {
  execSql,
  seedCollaboratorPortalUserDirect,
  disableFeatureFlagDirect,
  expireCollaboratorWhatsappLinkCodesDirect,
  seedConnectedWhatsappTenantDirect,
  seedUserWithRoleDirect,
} from '../../helpers/db-helper';
import { apiEnableCollaboratorAssistant } from '../../helpers/event-history';
import { apiReviewEventInfo } from '../../helpers/event-info-review';
import {
  apiPatchFormData,
  apiTriggerDailyJob,
  tenantDayPlus,
  apiCreateRainActivity,
  apiPutRainPlan,
  setupRainParty,
} from '../../helpers/rain-plan';
import { apiCreateEquipmentUnitBatch, apiCreateRental, putRentalLogistics } from '../../helpers/rental-preparation';
import { createStockCorrection, MyStockCount, requestStockCount, StockCount, StockCountLineReason } from '../../helpers/home-stock';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import {
  adminRepertoireUrl,
  apiCreateHomeLocation,
  apiGetRepertoire,
  apiPutRepertoireSettings,
  apiStockIn,
  itemWithMaterialsBody,
  portalRepertoireUrl,
} from '../../helpers/repertoire';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent, portalDeclineEvent } from '../../helpers/setup-flows';
import { receiveInbound, toE164Br, enableWhatsAppFeaturesDirect } from '../../helpers/whatsapp-flow';
import {
  acceptedEventsAt,
  checklistEvents,
  clients,
  collaborators,
  feature,
  noteEvents,
  partners,
  RECORDS_PER_FLOW,
  SeededEvent,
  staffEvents,
  superAdminLogin,
  whatsappChannel,
  completePartyDaysAgo,
  extraCompanyApi,
  otherCompanyScreens,
  ownCollaborators,
  ownCompany,
  SeededLogin,
  startParty,
} from '../lib/builders';
import { CHECKOUT_MANDATORY_ITEM, PORTAL_CHECKOUT_RULE_TITLE, todayCheckoutParties, checkoutPost, openCheckout } from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot, noter, NotesFor } from '../lib/lot';
import { noteCollaborators, noteCompany, notePortalUsers, noteRoleUsers, noteOtherCompany } from '../lib/notes';
import { brDate, dayPlus, randomPeople, VENUES, Person } from '../lib/random';
import { createReturnCheckProduct, createReturnCheckType, takeRentalToUse } from '../lib/return-check';
import { games, repertoireSlot } from './02-catalog';
import {
  createClientRequest,
  portalSession,
  categoryWithRepertoireTemplate,
  confirmTeam,
  inOwnCompany,
  ownerLogin,
  portalAddGame,
  portalLine,
} from './06-events';
import { dayOfWeekName } from './09-contracts';
import { say } from './17-security';
import { completeDaysAgo, createPromotion, partyWithInstallments, publicAddress } from './19-promotions';

/**
 * Etapa 566 — a massa do Portal com um registro por cenário: colaboradores
 * próprios de cada fluxo (`ownCollaborators`, com o acesso ao Portal), cada um
 * na festa dele, e empresas próprias (`inOwnCompany`, `ownCompany`) quando o
 * cenário muda o que vale para a empresa inteira (habilidades, checkout,
 * congelamento do repertório) ou conta o que o banco de brincadeiras aprendeu.
 */

/** Colaborador próprio do fluxo com o acesso ao Portal. */
type PortalPerson = Person & { id: string; login: SeededLogin };

export async function portalPeople(lot: Lot, tag: string, count: number): Promise<PortalPerson[]> {
  const list = await ownCollaborators(lot, tag, Array.from({ length: count }, () => ({ portal: true })));
  return list.map((p) => ({ ...p, login: p.login! }));
}

function access(p: { name: string; login: SeededLogin }): string {
  return `${p.name} · Login: ${p.login.email} · Senha: ${p.login.password}`;
}

/** Uma festa aceita com a equipe dada; ninguém confirmou. */
async function staffedParty(lot: Lot, day: number, staff: Array<{ person: { id: string }; leader?: boolean }>): Promise<SeededEvent> {
  const [party] = await acceptedEventsAt(lot, [{ date: dayPlus(day) }]);
  for (const s of staff) {
    await apiAssignCollaborator(lot.api, party!.id, s.person.id, { isLeader: !!s.leader });
  }
  return party!;
}

function partyLine(lot: Lot, e: SeededEvent): string {
  return `festa de ${brDate(e.eventDate)} em ${e.venue} (cliente ${e.clientName}) · no Portal: ${lot.frontUrl}/portal/events/${e.id}`;
}

/** Um colaborador da outra empresa da massa com o acesso ao Portal dela (um por chamada). */
async function otherCompanyPortalUser(lot: Lot, tag: string): Promise<{ name: string; login: SeededLogin; companyName: string; eventId: string }> {
  const other = (await otherCompanyScreens(lot)).company;
  const api = await extraCompanyApi(other);
  try {
    const [p] = randomPeople(lot.rng, lot.id, 1, tag);
    const created = await apiCreateCollaborator(api, { name: p!.name, email: p!.email, phone: p!.phone });
    const user = seedCollaboratorPortalUserDirect({ tenantId: other.tenantId, collaboratorId: created.id, emailPrefix: `${tag}.${lot.id}` });
    return { name: p!.name, login: { role: 'Portal', email: user.email, password: user.password }, companyName: other.name, eventId: other.eventId };
  } finally {
    await api.dispose();
  }
}

// ───────────── 13.10 — checkout da festa ─────────────

/** Horários das festas de hoje do 13.10, uma por cenário que consome a sua. */
const PORTAL_CHECKOUT_PARTY_TIMES: ReadonlyArray<readonly [string, string]> = [
  ['09:00', '10:00'],
  ['10:15', '11:15'],
  ['11:30', '12:10'],
  ['14:00', '15:00'],
  ['15:15', '16:15'],
  ['16:30', '17:10'],
  ['18:00', '19:00'],
  ['19:15', '20:15'],
  ['20:30', '21:10'],
  ['09:30', '10:30'],
  ['21:20', '22:00'],
];

/** Empresa própria com o checkout ligado, uma festa de hoje e o colega confirmado com o Portal (o CE-01 desliga o checkout). */
async function checkoutOffCompany(lot: Lot): Promise<{ owner: string; colleague: string; companyName: string }> {
  const { account, api } = await ownCompany(lot, 'semcheckout1310');
  try {
    await apiSetSettingParameter(api, 'EVENT_CHECKOUT_ENABLED', 'true');
    await assertOk(await api.post('/api/checkout/template-items/starter'), 'POST /api/checkout/template-items/starter (massa 13.10)');
    const { eventId } = await setupAcceptedEvent(api, { budget: { eventDate: tenantDayPlus(0), startTime: '10:00', endTime: '11:00', childrenCount: 12 } });
    const [leader, colleague] = randomPeople(lot.rng, lot.id, 2, 'semcheckout1310');
    const leaderId = (await apiCreateCollaborator(api, { name: leader!.name, email: leader!.email, phone: leader!.phone })).id;
    const colleagueId = (await apiCreateCollaborator(api, { name: colleague!.name, email: colleague!.email, phone: colleague!.phone })).id;
    await apiAssignCollaborator(api, eventId, leaderId, { isLeader: true });
    await apiAssignCollaborator(api, eventId, colleagueId);
    await apiConfirmCollaborator(api, eventId, leaderId);
    await apiConfirmCollaborator(api, eventId, colleagueId);
    const user = seedCollaboratorPortalUserDirect({ tenantId: account.tenantId, collaboratorId: colleagueId, emailPrefix: `semcheckout.${lot.id}` });
    return {
      companyName: account.name,
      owner: ownerLogin(account),
      colleague: `colega confirmado ${colleague!.name} · Login: ${user.email} · Senha: ${user.password} · festa de hoje, 10:00 às 11:00, com o checkout ligado e os seis itens sugeridos`,
    };
  } finally {
    await api.dispose();
  }
}

/** O checkout da festa do CE-06 aberto, com a marca do escritório num item e um item descartado pelo escritório. */
async function officeMarks(lot: Lot, eventId: string): Promise<string> {
  const items = await openCheckout(lot, eventId);
  const talk = items.find((i) => i.title.startsWith('Conversar com o responsável'));
  const pickup = items.find((i) => i.title.startsWith('Combinar a retirada'));
  if (!talk || !pickup) throw new Error('massa 13.10: o checkout não tem os itens sugeridos de conversa e retirada');
  await checkoutPost(lot, eventId, `items/${talk.id}/resolve`, { status: 'Done', note: null, rating: null });
  await checkoutPost(lot, eventId, `items/${pickup.id}/dismiss`, { reason: 'Nada ficou no local' });
  return `checkout aberto: "${talk.title}" feito pelo escritório e "${pickup.title}" descartado pelo escritório`;
}

// ───────────── 13.4 — minhas habilidades ─────────────

/** Habilidades da empresa própria do 13.4: 13 deixam a lista longa o bastante para o campo de busca (mais de 12). */
async function skillCatalog(lot: Lot, count: number): Promise<Array<{ id: string; name: string }>> {
  const out: Array<{ id: string; name: string }> = [];
  for (let i = 1; i <= count; i++) {
    const name = `Habilidade ${String(i).padStart(2, '0')} ${lot.id}`;
    out.push({ id: (await apiCreateSkill(lot.api, { name })).id, name });
  }
  return out;
}

/** Revisa as habilidades pelo Portal (o colaborador fica "Revisado em" hoje). */
async function reviewSkills(p: PortalPerson, skillIds: string[]): Promise<void> {
  const api = await extraCompanyApi(p.login);
  try {
    await assertOk(await api.put('/api/portal/skills', { data: { skillIds } }), 'PUT /api/portal/skills (massa 13.4)');
  } finally {
    await api.dispose();
  }
}

// ───────────── 13.11 e 13.12 — repertório ─────────────

/** Uma anotação montada dentro da empresa própria e gravada no lote. */
interface Rec {
  label: string;
  detail: string;
}

/** Brincadeiras extras no banco da empresa, para encher as sugestões até o teto de 10. */
function extraGames(lot: Lot, count: number): Promise<Array<{ id: string; name: string }>> {
  return lot.once('portalExtraGames', async () => {
    const out: Array<{ id: string; name: string }> = [];
    for (let i = 1; i <= count; i++) {
      const name = `Brincadeira extra ${i} ${lot.id}`;
      const res = await lot.api.post('/api/repertoire/games', {
        data: { name, rules: 'Brincadeira da massa de teste.', minAge: 3, maxAge: 12, minChildren: 4, maxChildren: 20, durationMinutes: 10, indoorSuitability: 'Indoor', energy: 'Calm', materials: [] },
      });
      await assertOk(res, `criar ${name}`);
      out.push({ id: (await readJson<{ id: string }>(res)).id, name });
    }
    return out;
  });
}

/** Uma festa com o bloco do repertório (ou o tipo de evento com modelo) e a equipe dada. */
export async function blockParty(
  lot: Lot,
  day: number,
  staff: Array<{ person: { id: string }; leader?: boolean }>,
  eventCategoryId?: string,
): Promise<{ id: string; date: string; line: string }> {
  const [cs, slot] = [await clients(lot), await repertoireSlot(lot)];
  const date = lot.freeDay(tenantDayPlus(day));
  const venue = lot.rng.pick(VENUES);
  const client = lot.rng.pick(cs);
  const accepted = await setupAcceptedEvent(lot.api, {
    clientId: client.id,
    activityIds: [slot.id],
    budget: { eventDate: date, childrenCount: 12, eventLocation: venue, ...(eventCategoryId ? { eventCategoryId } : {}) },
  });
  for (const s of staff) await apiAssignCollaborator(lot.api, accepted.eventId, s.person.id, { isLeader: !!s.leader });
  return { id: accepted.eventId, date, line: `Cliente ${client.name} · ${brDate(date)} · ${venue} · bloco ${slot.name} (40 min) · ${lot.frontUrl}/portal/events/${accepted.eventId}/repertoire` };
}

/** Inclui uma brincadeira do banco pelo Portal (o líder entra definida; o apoio, sugestão). */
export async function portalAdd(lot: Lot, p: PortalPerson, eventId: string, gameIds: string[], what: string): Promise<void> {
  const slot = await repertoireSlot(lot);
  const api = await extraCompanyApi(p.login);
  try {
    for (const gameId of gameIds) await portalAddGame(api, eventId, gameId, slot.id, what);
  } finally {
    await api.dispose();
  }
}

export async function portalDefine(p: PortalPerson, eventId: string): Promise<void> {
  const api = await extraCompanyApi(p.login);
  try {
    await assertOk(await api.post(`${portalRepertoireUrl(eventId)}/define`), 'marcar definido pelo Portal (massa)');
  } finally {
    await api.dispose();
  }
}

async function firstItemId(lot: Lot, eventId: string): Promise<string> {
  const repertoire = await apiGetRepertoire(lot.api, adminRepertoireUrl(eventId));
  const item = repertoire.items.find((i) => i.status === 'Defined' && i.role === 'Main');
  if (!item?.id) throw new Error('massa: a festa não tem brincadeira principal definida');
  return item.id;
}

function pair(p: PortalPerson[]): string {
  return `líder ${access(p[0]!)} · apoio ${access(p[1]!)}`;
}

/**
 * 13.11 — a empresa própria do repertório no Portal: uma festa por cenário,
 * cada uma com o líder e o apoio dela (aguardando confirmação). A rotina
 * diária roda no fim da carga, com as festas do CF-03 e do CF-05 nos próximos
 * 7 dias.
 */
async function portalRepertoireCompany(own: Lot): Promise<Record<string, Rec>> {
  const [bank, slot] = [await games(own), await repertoireSlot(own)];
  const extra = await extraGames(own, 11);
  const category = await categoryWithRepertoireTemplate(own, slot, bank);
  const out: Record<string, Rec> = {};
  const team = async (key: string, count = 2): Promise<PortalPerson[]> => portalPeople(own, `rep1311${key}`, count);

  const cf01 = await team('a');
  const f1 = await blockParty(own, 20, [{ person: cf01[0]!, leader: true }, { person: cf01[1]! }]);
  out.cf01 = { label: 'Festa do CF-01 (repertório vazio)', detail: `${f1.line} · ${pair(cf01)}` };

  const cf02 = await team('b');
  const f2 = await blockParty(own, 22, [{ person: cf02[0]!, leader: true }, { person: cf02[1]! }]);
  out.cf02 = { label: 'Festa do CF-02 (repertório vazio)', detail: `${f2.line} · ${pair(cf02)}` };

  const cf03 = await team('c');
  const f3 = await blockParty(own, 4, [{ person: cf03[0]!, leader: true }, { person: cf03[1]! }]);
  await portalAdd(own, cf03[0]!, f3.id, [bank[0]!.id], 'o líder inclui (massa 13.11 CF-03)');
  await portalDefine(cf03[0]!, f3.id);
  const asked = await firstItemId(own, f3.id);
  const note = 'Trocar por uma brincadeira mais calma';
  await assertOk(await own.api.post(`${adminRepertoireUrl(f3.id)}/items/${asked}/request-change`, { data: { note } }), 'pedir ajuste (massa 13.11)');
  out.cf03 = { label: 'Festa do CF-03 (ajuste pedido)', detail: `${f3.line} · nos próximos 7 dias · ${bank[0]!.name} definida pelo líder, repertório marcado definido e o gestor pediu ajuste: "${note}" · ${pair(cf03)}` };

  const cf04 = await team('d');
  const f4 = await blockParty(own, 24, [{ person: cf04[0]!, leader: true }, { person: cf04[1]! }]);
  await portalAdd(own, cf04[0]!, f4.id, [bank[0]!.id, bank[1]!.id], 'o líder inclui (massa 13.11 CF-04)');
  await portalDefine(cf04[0]!, f4.id);
  await assertOk(await own.api.post(`${adminRepertoireUrl(f4.id)}/approve`), 'aprovar o repertório (massa 13.11)');
  out.cf04 = { label: 'Festa do CF-04 (aprovado)', detail: `${f4.line} · ${bank[0]!.name} e ${bank[1]!.name} definidas e o repertório aprovado pelo gestor · ${pair(cf04)}` };

  const cf05 = await team('e');
  const f5 = await blockParty(own, 3, [{ person: cf05[0]!, leader: true }, { person: cf05[1]! }]);
  out.cf05 = { label: 'Festa do CF-05 (próximos 7 dias, sem definição)', detail: `${f5.line} · a carga rodou a rotina diária de avisos depois de criar a festa · ${pair(cf05)}` };

  const cf06 = await team('f');
  const f6 = await blockParty(own, 26, [{ person: cf06[0]!, leader: true }, { person: cf06[1]! }]);
  const [glue, paint] = [`Giz de cera ${own.id}`, `Tinta guache ${own.id}`];
  const glueId = (await apiCreateProduct(own.api, { name: glue, unitCost: 3 })).id;
  const paintId = (await apiCreateProduct(own.api, { name: paint, unitCost: 4 })).id;
  await apiStockIn(own.api, glueId, 12);
  const home = await apiCreateHomeLocation(own.api, cf06[1]!.id, `Casa de ${cf06[1]!.name}`);
  await apiStockIn(own.api, paintId, 6, home);
  const items = [
    { title: 'Desenho coletivo', role: 'Main' as const, materials: [{ productId: glueId, title: glue, quantityMode: 'Fixed' as const, quantity: 6 }] },
    { title: 'Pintura com as mãos', role: 'Main' as const, materials: [{ productId: paintId, title: paint, quantityMode: 'Fixed' as const, quantity: 6 }] },
    { title: 'Bexiga no ar', role: 'Reserve' as const, materials: [{ productId: null, title: 'Bexigas', quantityMode: 'Fixed' as const, quantity: 10 }] },
  ];
  for (const it of items) {
    await assertOk(
      await own.api.post(`${adminRepertoireUrl(f6.id)}/items`, { data: itemWithMaterialsBody({ slotActivityId: slot.id, title: it.title, durationMinutes: 15, role: it.role, materials: it.materials }) }),
      `incluir ${it.title} (massa 13.11 CF-06)`,
    );
  }
  out.cf06 = {
    label: 'Festa do CF-06 (material com estoque)',
    detail: `${f6.line} · em montagem · "Desenho coletivo" pede 6 de ${glue} (12 no Principal), "Pintura com as mãos" pede 6 de ${paint} (6 na "Casa de ${cf06[1]!.name}", o apoio) e a reserva "Bexiga no ar" pede 10 "Bexigas" · ${pair(cf06)}`,
  };

  const ce01 = await team('g', 3);
  const g1 = await blockParty(own, 28, [{ person: ce01[0]!, leader: true }, { person: ce01[1]! }, { person: ce01[2]! }]);
  await portalAdd(own, ce01[2]!, g1.id, [bank[0]!.id], 'o colega sugere (massa 13.11 CE-01)');
  out.ce01 = { label: 'Festa do CE-01 (sugestão de um colega)', detail: `${g1.line} · ${bank[0]!.name} sugerida pelo colega ${ce01[2]!.name} · ${pair(ce01)}` };

  const ce02 = await team('h');
  const g2 = await blockParty(own, 30, [{ person: ce02[0]!, leader: true }, { person: ce02[1]! }]);
  await apiPutRepertoireSettings(own.api, g2.id, { editMode: 'Locked', acceptsSuggestions: false, responsibleCollaboratorId: null });
  out.ce02 = { label: 'Festa do CE-02 (lista fechada)', detail: `${g2.line} · modo "Fechado: só o gestor altera" e "Aceitar sugestões da equipe" desligado · ${pair(ce02)}` };

  const ce03 = await team('i');
  const g3 = await blockParty(own, 32, [{ person: ce03[0]!, leader: true }, { person: ce03[1]! }], category.id);
  await apiPutRepertoireSettings(own.api, g3.id, { editMode: 'ManagerBase', acceptsSuggestions: true, responsibleCollaboratorId: null });
  await assertOk(
    await own.api.post(`${adminRepertoireUrl(g3.id)}/items`, {
      data: { gameId: extra[0]!.id, title: null, notes: null, durationMinutes: null, slotActivityId: slot.id, role: 'Main', indoorSuitability: null, materials: null },
    }),
    'o gestor inclui (massa 13.11 CE-03)',
  );
  out.ce03 = {
    label: 'Festa do CE-03 (base do gestor)',
    detail: `${g3.line} · tipo de evento ${category.name} (modelo com ${bank[0]!.name} fixada, ${bank[1]!.name} e a reserva ${bank[2]!.name}) · modo "Base do gestor" e ${extra[0]!.name} incluída pelo gestor · ${pair(ce03)}`,
  };

  const ce05 = await team('j', 3);
  const [outsider] = await team('k', 1);
  const g5 = await blockParty(own, 34, [{ person: ce05[0]!, leader: true }, { person: ce05[1]! }, { person: ce05[2]! }]);
  const declining = await extraCompanyApi(ce05[2]!.login);
  try {
    await portalDeclineEvent(declining, g5.id, 'Não vou conseguir nesse dia.');
  } finally {
    await declining.dispose();
  }
  out.ce05 = {
    label: 'Festa do CE-05 (escala recusada)',
    detail: `${g5.line} · ${pair(ce05)} · recusou a escala no Portal: ${access(ce05[2]!)} · fora da festa: ${access(outsider!)}`,
  };

  const ce06 = await team('l');
  const g6 = await blockParty(own, 36, [{ person: ce06[0]!, leader: true }, { person: ce06[1]! }]);
  await portalAdd(own, ce06[1]!, g6.id, extra.slice(1, 11).map((g) => g.id), 'o apoio sugere (massa 13.11 CE-06)');
  out.ce06 = { label: 'Festa do CE-06 (10 sugestões esperando)', detail: `${g6.line} · o apoio tem 10 sugestões sem decisão (as "Brincadeira extra" 2 a 11); ${bank[0]!.name}, ${bank[1]!.name} e ${bank[2]!.name} seguem livres para sugerir · ${pair(ce06)}` };

  const ce07 = await team('m');
  const g7 = await blockParty(own, 38, [{ person: ce07[0]!, leader: true }, { person: ce07[1]! }]);
  await portalAdd(own, ce07[1]!, g7.id, [bank[1]!.id], 'o apoio sugere (massa 13.11 CE-07)');
  out.ce07 = { label: 'Festa do CE-07 (só sugestões)', detail: `${g7.line} · ${bank[1]!.name} sugerida pelo apoio, nenhuma principal definida · ${pair(ce07)}` };

  const ce08 = await team('n');
  const g8 = await blockParty(own, 40, [{ person: ce08[0]!, leader: true }, { person: ce08[1]! }]);
  await portalAdd(own, ce08[0]!, g8.id, [bank[0]!.id], 'o líder inclui (massa 13.11 CE-08)');
  await portalAdd(own, ce08[1]!, g8.id, [bank[2]!.id], 'o apoio sugere (massa 13.11 CE-08)');
  out.ce08 = { label: 'Festa do CE-08 (sugestão do apoio e uma definida)', detail: `${g8.line} · ${bank[0]!.name} definida pelo líder e ${bank[2]!.name} sugerida pelo apoio · ${pair(ce08)}` };

  const [ce10] = await team('o', 1);
  out.ce10 = { label: 'Colaborador do CE-10', detail: `${access(ce10!)} · sem festa nesta empresa · festa da outra empresa para digitar` };

  // Rotina diária depois de todas as festas: o aviso "Defina o repertório" das festas dos próximos 7 dias.
  await apiTriggerDailyJob(own.api);
  return out;
}

/** 13.11 CE-04 — empresa própria com o congelamento na véspera ligado: uma festa amanhã e outra em 10 dias, com o mesmo líder. */
async function frozenRepertoireCompany(own: Lot): Promise<Rec> {
  await apiSetSettingParameter(own.api, 'REPERTOIRE_FREEZE_DAY_BEFORE', 'true');
  const staff = await portalPeople(own, 'congela1311', 2);
  const tomorrow = await blockParty(own, 1, [{ person: staff[0]!, leader: true }, { person: staff[1]! }]);
  const later = await blockParty(own, 10, [{ person: staff[0]!, leader: true }, { person: staff[1]! }]);
  return { label: 'Festas', detail: `"Festa 1", amanhã: ${tomorrow.line} · "Festa 2": ${later.line} · ${pair(staff)}` };
}

// ───────────── 13.12 — o repertório no dia da festa e depois ─────────────

/** A brincadeira livre que o gestor promove ao banco (CF-05 do 13.12). */
const FREE_GAME = { title: 'Caça ao tesouro do tema', durationMinutes: 15 };

interface SeededRepertoireItem {
  id: string | null;
  gameId: string | null;
  title: string;
  role: string;
}

/** O gestor inclui uma brincadeira (do banco, ou a livre com um material) e ela entra definida; devolve o id do item gravado. */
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

/** Uma série de duas ocorrências semanais com o bloco; devolve os ids na ordem das datas. */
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
 * 13.12 — o dia da festa e depois, numa empresa própria, com uma festa por
 * cenário e o líder e o apoio dela no Portal: festas iniciadas pelo gestor
 * (duas principais, a primeira fixada, uma reserva e a brincadeira livre),
 * festas encerradas há 2 dias com a troca feita no dia, uma encerrada há 9 dias
 * já avaliada, festas que não começaram e as séries de duas ocorrências.
 */
async function repertoireOnTheDay(own: Lot): Promise<Record<string, Rec>> {
  const [cs, bank, slot] = [await clients(own), await games(own), await repertoireSlot(own)];
  const extra = await extraGames(own, 10);
  const out: Record<string, Rec> = {};
  let n = 0;

  async function party(staff: PortalPerson[], dayOffset: number): Promise<{ id: string; line: string }> {
    const date = own.freeDay(dayPlus(dayOffset));
    const venue = VENUES[n % VENUES.length]!;
    const client = cs[n++ % cs.length]!;
    const accepted = await setupAcceptedEvent(own.api, { clientId: client.id, activityIds: [slot.id], budget: { eventDate: date, childrenCount: 12, eventLocation: venue } });
    await apiAssignCollaborator(own.api, accepted.eventId, staff[0]!.id, { isLeader: true });
    await apiAssignCollaborator(own.api, accepted.eventId, staff[1]!.id);
    return { id: accepted.eventId, line: `Cliente ${client.name} · ${brDate(date)} · ${venue} · bloco ${slot.name} (40 min) · ${pair(staff)}` };
  }

  async function fullRepertoire(eventId: string, label: string): Promise<{ mainId: string; reserveId: string }> {
    const mainId = await addDefinedItem(own, eventId, slot.id, { gameId: bank[0]!.id, role: 'Main' }, `incluir ${bank[0]!.name} na ${label}`);
    await addDefinedItem(own, eventId, slot.id, { gameId: bank[1]!.id, role: 'Main' }, `incluir ${bank[1]!.name} na ${label}`);
    const reserveId = await addDefinedItem(own, eventId, slot.id, { gameId: bank[2]!.id, role: 'Reserve' }, `incluir a reserva ${bank[2]!.name} na ${label}`);
    return { mainId, reserveId };
  }

  const items = `principais ${bank[0]!.name} e ${bank[1]!.name}, reserva ${bank[2]!.name}`;

  /** Festa em andamento: a primeira principal fixada e a brincadeira livre. */
  async function inProgress(key: string, label: string, staff: PortalPerson[], dayOffset: number): Promise<string> {
    const p = await party(staff, dayOffset);
    const { mainId } = await fullRepertoire(p.id, label);
    await addDefinedItem(own, p.id, slot.id, { role: 'Main' }, `incluir ${FREE_GAME.title} na ${label}`);
    await assertOk(await own.api.post(`${adminRepertoireUrl(p.id)}/items/${mainId}/pin`), `fixar a primeira principal na ${label}`);
    await startParty(own, p.id, staff[0]!.id);
    out[key] = {
      label,
      detail: `${p.line} · iniciada pelo gestor · ${items}; ${bank[0]!.name} fixada pelo gestor; ${FREE_GAME.title} livre, com "Envelopes de pista" · ${own.frontUrl}/portal/events/${p.id}/repertoire`,
    };
    return p.id;
  }

  /** Festa encerrada há 2 dias, com a reserva que entrou no lugar da primeira principal. */
  async function swappedAndDone(key: string, label: string, staff: PortalPerson[], dayOffset: number): Promise<void> {
    const p = await party(staff, dayOffset);
    const { mainId, reserveId } = await fullRepertoire(p.id, label);
    await startParty(own, p.id, staff[0]!.id);
    await assertOk(await own.api.post(`${adminRepertoireUrl(p.id)}/items/${mainId}/swap`, { data: { reserveItemId: reserveId } }), `trocar pela reserva na ${label}`);
    await completePartyDaysAgo(own, p.id, 2);
    out[key] = { label, detail: `${p.line} · encerrada há 2 dias · ${bank[2]!.name} entrou no lugar de ${bank[0]!.name} no dia; nenhuma avaliação: o prazo vai até 5 dias a partir de hoje · ${own.frontUrl}/portal/events/${p.id}` };
  }

  const people = async (key: string): Promise<PortalPerson[]> => portalPeople(own, `dia1312${key}`, 2);

  await inProgress('f1', 'No dia: Festa 1 (em andamento)', await people('a'), 3);
  await inProgress('f1b', 'No dia: Festa 1B (em andamento)', await people('b'), 4);
  await inProgress('f1c', 'No dia: Festa 1C (em andamento)', await people('c'), 5);
  await inProgress('f1d', 'No dia: Festa 1D (em andamento)', await people('d'), 6);
  await inProgress('f1e', 'No dia: Festa 1E (em andamento)', await people('e'), 7);
  await inProgress('f1g', 'No dia: Festa 1G (em andamento)', await people('g'), 8);
  await inProgress('f1h', 'No dia: Festa 1H (em andamento)', await people('n'), 14);
  await swappedAndDone('f2', 'No dia: Festa 2 (encerrada há 2 dias)', await people('h'), 9);
  await swappedAndDone('f2b', 'No dia: Festa 2B (encerrada há 2 dias)', await people('i'), 10);
  // CE-07: o mesmo apoio numa festa encerrada (2C) e numa em andamento (1F); a encerrada fecha antes da outra começar.
  const ce07 = await people('f');
  await swappedAndDone('f2c', 'No dia: Festa 2C (encerrada há 2 dias)', ce07, 11);
  await inProgress('f1f', 'No dia: Festa 1F (em andamento)', ce07, 12);

  // Festa 3 — encerrada há 9 dias, já avaliada: só leitura.
  const third = await people('j');
  const f3 = await party(third, 13);
  const f3Items = await fullRepertoire(f3.id, 'Festa 3');
  await startParty(own, f3.id, third[0]!.id);
  await apiCompleteEvent(own.api, f3.id);
  await assertOk(await own.api.post(`${adminRepertoireUrl(f3.id)}/items/${f3Items.mainId}/outcome`, { data: { outcome: 'Played', rating: 'Up' } }), 'avaliar a Festa 3');
  execSql(`UPDATE "Events" SET "CompletedAt" = "CompletedAt" - interval '9 days' WHERE "Id" = '${f3.id.replace(/'/g, "''")}';`);
  out.f3 = { label: 'No dia: Festa 3 (encerrada há 9 dias)', detail: `${f3.line} · ${bank[0]!.name} avaliada "Jogada" e positiva; o prazo de 7 dias passou · ${own.frontUrl}/portal/events/${f3.id}` };

  // Festas que ainda não começaram.
  const notStarted = await people('k');
  const ce01 = await party(notStarted, 40);
  await fullRepertoire(ce01.id, 'festa do CE-01');
  out.ce01 = { label: 'No dia: festa ainda não iniciada', detail: `${ce01.line} · ${items} · ${own.frontUrl}/portal/events/${ce01.id}/repertoire` };

  const declining = await people('l');
  const ce11 = await party(declining, 42);
  await fullRepertoire(ce11.id, 'festa do CE-11');
  out.ce11 = { label: 'No dia: festa da recusa', detail: `${ce11.line} · ${items} · o apoio recusa a escala no CE-11 · ${own.frontUrl}/portal/events/${ce11.id}/repertoire` };

  const single = await people('m');
  const ce08 = await party(single, 44);
  out.ce08 = { label: 'No dia: festa avulsa', detail: `${ce08.line} · fora de série · ${own.frontUrl}/portal/events/${ce08.id}/repertoire` };

  const [ce12] = await portalPeople(own, 'outra1312', 1);
  out.ce12 = { label: 'Colaborador do CE-12', detail: `${access(ce12!)} · festa da outra empresa para digitar` };

  // Séries — a segunda ocorrência copia da primeira.
  const series = [
    { key: 'A', offset: 60, defined: true, presentInSecond: true, flood: false, who: 'o líder copia: entram definidas, e a que já está é pulada' },
    { key: 'B', offset: 75, defined: true, presentInSecond: false, flood: false, who: 'o apoio copia (entram como sugestões); depois o gestor fecha a lista aceitando sugestões e o líder copia' },
    { key: 'C', offset: 90, defined: false, presentInSecond: false, flood: false, who: 'a 1ª não tem repertório: a cópia é recusada' },
    { key: 'E', offset: 105, defined: false, presentInSecond: false, flood: false, who: 'a 1ª é a que não tem festa anterior' },
    { key: 'F', offset: 120, defined: true, presentInSecond: false, flood: true, who: 'o apoio já tem 10 sugestões esperando decisão (as "Brincadeira extra"): a cópia passa do teto' },
    { key: 'G', offset: 135, defined: true, presentInSecond: false, flood: false, who: 'o líder copia: a 2ª já tem 28 principais, e as 3 principais da 1ª passam do teto de 30' },
  ];
  for (const s of series) {
    const staff = await people(`s${s.key.toLowerCase()}`); // e-mail do Portal em minúsculas: o login não casa com a maiúscula do prefixo
    const anchor = own.freeDay(dayPlus(s.offset));
    const [previous, next] = await seriesWithSlot(own, slot.id, cs[n++ % cs.length]!.id, anchor, VENUES[n % VENUES.length]!);
    if (s.defined) await fullRepertoire(previous, `série ${s.key}, 1ª ocorrência`);
    for (const id of [previous, next]) {
      await apiAssignCollaborator(own.api, id, staff[0]!.id, { isLeader: true });
      await apiAssignCollaborator(own.api, id, staff[1]!.id);
    }
    if (s.presentInSecond) await addDefinedItem(own, next, slot.id, { gameId: bank[1]!.id, role: 'Main' }, `incluir ${bank[1]!.name} na série ${s.key}`);
    if (s.flood) await portalAdd(own, staff[1]!, next, extra.map((g) => g.id), `o apoio sugere (série ${s.key})`);
    // CE-10 (`Repertoire.TooManyItems`): a 1ª com uma terceira principal e a 2ª com 28 livres; a cópia das 3 levaria a 31.
    const ceiling = s.key === 'G';
    if (ceiling) {
      await addDefinedItem(own, previous, slot.id, { gameId: extra[0]!.id, role: 'Main' }, `incluir ${extra[0]!.name} na série G`);
      for (let i = 1; i <= 28; i++) {
        const data = { gameId: null, title: `Brincadeira livre ${i}`, notes: null, durationMinutes: 5, slotActivityId: slot.id, role: 'Main', indoorSuitability: 'Indoor', materials: [] };
        await assertOk(await own.api.post(`/api/events/${next}/repertoire/items`, { data }), `incluir a Brincadeira livre ${i} na 2ª da série G`);
      }
    }
    const firstItems = ceiling ? `principais ${bank[0]!.name}, ${bank[1]!.name} e ${extra[0]!.name}, reserva ${bank[2]!.name}` : items;
    out[`s${s.key}`] = {
      label: `No dia: Série ${s.key}`,
      detail: `2 festas semanais a partir de ${brDate(anchor)} com o bloco ${slot.name} · 1ª ${s.defined ? `com ${firstItems} definidas` : 'sem repertório'}${s.presentInSecond ? ` · 2ª já com ${bank[1]!.name}` : ''}${ceiling ? ' · 2ª já com 28 principais ("Brincadeira livre 1" a "28")' : ''} ·${pair(staff)}: ${s.who} · 1ª: ${own.frontUrl}/portal/events/${previous}/repertoire · 2ª: ${own.frontUrl}/portal/events/${next}/repertoire`,
    };
  }
  return out;
}

/**
 * 13.12 CF-03 — o que a festa ensina ao banco, numa empresa própria (as
 * contagens são do banco inteiro): uma festa encerrada há 2 dias com a reserva
 * que entrou no lugar da primeira principal e a segunda avaliada positiva, e
 * uma festa futura com o bloco para abrir as "Sugestões".
 */
async function bankLearning(own: Lot): Promise<Rec> {
  const [bank, slot] = [await games(own), await repertoireSlot(own)];
  const staff = await portalPeople(own, 'banco1312', 2);
  const done = await blockParty(own, 5, [{ person: staff[0]!, leader: true }, { person: staff[1]! }]);
  const mainId = await addDefinedItem(own, done.id, slot.id, { gameId: bank[0]!.id, role: 'Main' }, 'incluir a primeira principal (CF-03)');
  const secondId = await addDefinedItem(own, done.id, slot.id, { gameId: bank[1]!.id, role: 'Main' }, 'incluir a segunda principal (CF-03)');
  const reserveId = await addDefinedItem(own, done.id, slot.id, { gameId: bank[2]!.id, role: 'Reserve' }, 'incluir a reserva (CF-03)');
  await startParty(own, done.id, staff[0]!.id);
  await assertOk(await own.api.post(`${adminRepertoireUrl(done.id)}/items/${mainId}/swap`, { data: { reserveItemId: reserveId } }), 'trocar pela reserva (CF-03)');
  await completePartyDaysAgo(own, done.id, 2);
  await assertOk(await own.api.post(`${adminRepertoireUrl(done.id)}/items/${secondId}/outcome`, { data: { outcome: 'Played', rating: 'Up' } }), 'avaliar a segunda principal (CF-03)');
  const open = await blockParty(own, 30, [{ person: staff[0]!, leader: true }]);
  return {
    label: 'Festas',
    detail: `encerrada há 2 dias: ${bank[2]!.name} entrou no lugar de ${bank[0]!.name} e ${bank[1]!.name} avaliada "Jogada" e positiva · festa futura com o bloco, repertório vazio: ${own.frontUrl}/app/events/${open.id}?tab=repertoire`,
  };
}

// ───────────── as entradas ─────────────

// ───────────────────────────── 13.15 — assistente do colaborador ─────────────────────────────

const ASSISTANT_URL = '/api/collaborator-assistant';

/** WhatsApp da empresa própria conectado num número só dela, com o assistente ligado; devolve o número. */
async function assistantOn(own: Lot, requirePhoneVerification: boolean): Promise<string> {
  enableWhatsAppFeaturesDirect(own.company.tenantId);
  const { phoneNumberId } = seedConnectedWhatsappTenantDirect(own.company.tenantId, [], { businessAccountId: `waba_${own.id.toLowerCase()}` });
  await assertOk(
    await own.api.put(`${ASSISTANT_URL}/whatsapp-config`, { data: { enabled: true, requirePhoneVerification, whatsappCommissionsEnabled: true, whatsappLeaderPhoneEnabled: true } }),
    'ligar o assistente do colaborador (massa 13.15)',
  );
  return phoneNumberId;
}

/** "Novo comando" pela API: a palavra e a resposta fixa. */
async function assistantCommand(own: Lot, keyword: string, staticResponse: string): Promise<void> {
  await assertOk(
    await own.api.post(`${ASSISTANT_URL}/commands`, { data: { keyword, staticResponse, extraAliases: null, enabled: true, helpText: null, sortOrder: null } }),
    `criar o comando "${keyword}" (massa 13.15)`,
  );
}

/** "Gerar código" no Portal do colaborador. */
async function whatsappLinkCode(p: PortalPerson): Promise<string> {
  const portal = await extraCompanyApi(p.login);
  try {
    const res = await portal.post('/api/portal/whatsapp-link-code');
    await assertOk(res, 'POST /api/portal/whatsapp-link-code (massa 13.15)');
    return (await readJson<{ code: string }>(res)).code;
  } finally {
    await portal.dispose();
  }
}

/** Onde quem testa lê as respostas: a caixa do simulador filtra pelo número da empresa, nunca pelo telefone. */
function inboxLine(phoneNumberId: string): string {
  return `respostas na caixa do simulador: http://localhost:1512/_control/inbox?path=${phoneNumberId} (procure o celular no corpo)`;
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
 * Etapa 391 (13.17): a conferência da volta feita pela equipe, com colaboradores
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
  await apiAssignCollaborator(lot.api, today, leader!.id, { isLeader: true, overrideReason: 'Massa de teste' });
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
    summary: '6 colaboradores com acesso ao Portal, um por cenário (um deles escalado numa festa, aguardando confirmação), e um usuário de cada perfil (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      const people = await portalPeople(lot, 'portal13', 6);
      const party = await staffedParty(lot, 20, [{ person: people[1]!, leader: true }]);
      lot.note('Colaborador para entrar e ver as abas', access(people[0]!), { for: ['CF-01'] });
      lot.note('Colaborador escalado numa festa', `${access(people[1]!)} · líder (aguardando confirmação) na ${partyLine(lot, party)}`, { for: ['CF-02'] });
      lot.note('Colaborador sem disponibilidade informada', access(people[2]!), { for: ['CF-03'] });
      lot.note('Colaborador para comissões, perfil e sair', access(people[3]!), { for: ['CF-04'] });
      lot.note('Colaborador para a exceção pela metade', access(people[4]!), { for: ['CE-03'] });
      lot.note('Colaborador sem comissão', `${access(people[5]!)} · nunca trabalhou em festa encerrada`, { for: ['CE-04'] });
      await noteRoleUsers(lot, { for: [[], ['CE-02'], []] });
    },
  },
  {
    flow: '13.2',
    summary: '6 colaboradores com acesso ao Portal, cinco deles cada um escalado numa festa só dele, mais duas festas sem equipe, e um colaborador da outra empresa da massa com acesso ao Portal dela.',
    run: async (lot) => {
      const people = await portalPeople(lot, 'isola132', 6);
      const parties: SeededEvent[] = [];
      for (const p of people.slice(0, 5)) parties.push(await staffedParty(lot, 20 + parties.length * 3, [{ person: p, leader: true }]));
      const alone = (await acceptedEventsAt(lot, [{ date: dayPlus(40) }]))[0]!;
      lot.note('Colaborador A do CF-01', `${access(people[0]!)} · líder na ${partyLine(lot, parties[0]!)}`, { for: ['CF-01'] });
      lot.note('Colaborador A do CF-02', `${access(people[1]!)} · líder na ${partyLine(lot, parties[1]!)}`, { for: ['CF-02'] });
      lot.note('Colaborador B do CF-02', `${access(people[2]!)} · líder na ${partyLine(lot, parties[2]!)}`, { for: ['CF-02'] });
      lot.note('Festa do colaborador A do CE-01', `${partyLine(lot, parties[3]!)} · líder: ${people[3]!.name}`, { for: ['CE-01'] });
      lot.note('Colaborador B do CE-01', `${access(people[4]!)} · líder na ${partyLine(lot, parties[4]!)}`, { for: ['CE-01'] });
      lot.note('Colaborador do CE-02', `${access(people[5]!)} · sem festa`, { for: ['CE-02'] });
      const outsider = await otherCompanyPortalUser(lot, 'outra132');
      lot.note(`Colaborador da outra empresa: ${outsider.companyName}`, `${access(outsider)} · festa da empresa do lote para colar: ${lot.frontUrl}/portal/events/${alone.id}`, { for: ['CE-03'] });
      const anonymous = (await acceptedEventsAt(lot, [{ date: dayPlus(43) }]))[0]!;
      lot.note('Festa para abrir sem login', `${lot.frontUrl}/portal/events/${anonymous.id}`, { for: ['CE-04'] });
    },
  },
  {
    flow: '13.3',
    summary: '8 colaboradores com acesso ao Portal, um por cenário (três deles escalados numa festa só deles, aguardando resposta; nenhum com chave Pix), e um colega sem Portal, cujo telefone o CE-03 digita.',
    run: async (lot) => {
      const people = await portalPeople(lot, 'escreve133', 8);
      const [colleague] = await ownCollaborators(lot, 'colega133', [{}]);
      const awaiting = async (i: number): Promise<string> => partyLine(lot, await staffedParty(lot, 20 + i * 3, [{ person: people[i]!, leader: true }]));
      lot.note('Colaborador do CF-01', `${access(people[0]!)} · aguardando resposta na ${await awaiting(0)}`, { for: ['CF-01', 'CE-05'] });
      lot.note('Colaborador do CF-02', `${access(people[1]!)} · aguardando resposta na ${await awaiting(1)}`, { for: ['CF-02'] });
      lot.note('Colaborador do CE-01', `${access(people[2]!)} · aguardando resposta na ${await awaiting(2)}`, { for: ['CE-01'] });
      lot.note('Colaborador do CF-03', `${access(people[3]!)} · telefone atual ${people[3]!.phone}`, { for: ['CF-03'] });
      lot.note('Colaborador do CE-02', `${access(people[4]!)} · telefone atual ${people[4]!.phone}`, { for: ['CE-02'] });
      lot.note('Colaborador do CE-03', `${access(people[5]!)} · telefone do colega ${colleague!.name} para digitar: ${colleague!.phone}`, { for: ['CE-03'] });
      lot.note('Colaborador do CF-04', `${access(people[6]!)} · sem chave Pix`, { for: ['CF-04'] });
      lot.note('Colaborador do CE-04', `${access(people[7]!)} · sem chave Pix`, { for: ['CE-04'] });
    },
  },
  {
    flow: '13.4',
    summary: '3 empresas próprias: uma com 13 habilidades (o campo de busca aparece) e 5 colaboradores com acesso ao Portal, cada um já com uma habilidade marcada pelo gestor (um deles já revisou); uma com 2 habilidades e um colaborador que já revisou; e uma sem nenhuma habilidade, com um colaborador.',
    run: async (lot) => {
      const main = await inOwnCompany(lot, 'a1', async (own) => {
        const catalog = await skillCatalog(own, 13);
        const people = await portalPeople(own, 'habil134', 5);
        for (let i = 0; i < people.length; i++) await apiAddCollaboratorSkill(own.api, people[i]!.id, catalog[i]!.id);
        await reviewSkills(people[1]!, [catalog[1]!.id]);
        return { people, catalog };
      });
      const [s1, s2, s3, s4, s5] = main.result.people;
      lot.note(`Empresa das habilidades: ${main.company.name}`, `${ownerLogin(main.company)} · 13 habilidades na lista ("Habilidade 01" a "Habilidade 13")`, { for: ['CF-03', 'CE-05'] });
      lot.note('Colaborador do CF-01', `${access(s1!)} · "Habilidade 01" marcada pelo gestor · nunca revisou`, { for: ['CF-01'] });
      lot.note('Colaborador do CF-03', `${access(s2!)} · "Habilidade 02" marcada · já revisou pelo Portal`, { for: ['CF-03'] });
      lot.note('Colaborador do CE-01', `${access(s3!)} · "Habilidade 03" marcada pelo gestor · nunca revisou`, { for: ['CE-01', 'CE-03'] });
      lot.note('Colaborador do CE-02', `${access(s4!)} · "Habilidade 04" marcada pelo gestor · nunca revisou`, { for: ['CE-02'] });
      lot.note('Colaborador do CE-05', `${access(s5!)} · "Habilidade 05" marcada pelo gestor · nunca revisou`, { for: ['CE-05'] });
      const fresh = await inOwnCompany(lot, 'a2', async (own) => {
        const catalog = await skillCatalog(own, 2);
        const [p] = await portalPeople(own, 'nova134', 1);
        await apiAddCollaboratorSkill(own.api, p!.id, catalog[0]!.id);
        await reviewSkills(p!, [catalog[0]!.id]);
        return p!;
      });
      lot.note(`Empresa da habilidade nova: ${fresh.company.name}`, `${ownerLogin(fresh.company)} · 2 habilidades · colaborador ${access(fresh.result)} · já revisou`, { for: ['CF-02'] });
      const empty = await inOwnCompany(lot, 'a3', async (own) => (await portalPeople(own, 'semhabil134', 1))[0]!);
      lot.note(`Empresa sem habilidades: ${empty.company.name}`, `${ownerLogin(empty.company)} · nenhuma habilidade cadastrada · colaborador ${access(empty.result)}`, { for: ['CE-04'] });
    },
  },
  {
    flow: '13.5',
    summary: '5 festas ao ar livre marcadas para amanhã (dia de chuva no clima de teste), cada uma com os colaboradores dela no Portal: duas sem Plano B e três com o Plano B pronto ("Usar a garagem do prédio"), mais um colaborador sem festa e um da outra empresa da massa.',
    run: async (lot) => {
      const people = await portalPeople(lot, 'chuva135', 5);
      const indoor = await apiCreateRainActivity(lot.api, `Oficina de massinha ${lot.id}`, { indoorSuitability: 'Indoor', rainSubstituteActivityIds: [] });
      const parties: Array<{ eventId: string; contractedName: string }> = [];
      for (let i = 0; i < 5; i++) {
        const party = await setupRainParty(lot.api, { clientId: (await clients(lot))[i % RECORDS_PER_FLOW]!.id });
        if (i >= 2) {
          await apiPutRainPlan(lot.api, party.eventId, [{ activityId: indoor.id, replacesActivityId: party.contracted.id, durationMinutes: 40, groups: 2, source: 'Manual' }], 'Usar a garagem do prédio');
        }
        if (i < 4) await apiAssignCollaborator(lot.api, party.eventId, people[i]!.id, { isLeader: true });
        parties.push({ eventId: party.eventId, contractedName: party.contracted.name });
      }
      const url = (i: number): string => `${lot.frontUrl}/portal/events/${parties[i]!.eventId}`;
      const plan = (i: number): string => `Plano B pronto: ${indoor.name} no lugar de ${parties[i]!.contractedName}, 2 turmas, 40 min, "Usar a garagem do prédio"`;
      lot.note('Festa ao ar livre 1 (sem Plano B)', `amanhã, 14:00 às 18:00 · atividade ${parties[0]!.contractedName} · colaborador A escalado: ${access(people[0]!)} · ${url(0)} · painel: ${lot.frontUrl}/app/events/${parties[0]!.eventId}`, { for: ['CF-01', 'CF-02'] });
      lot.note('Festa ao ar livre 2 (sem Plano B)', `amanhã, 14:00 às 18:00 · colaborador A escalado: ${access(people[1]!)} · ${url(1)} · painel: ${lot.frontUrl}/app/events/${parties[1]!.eventId}`, { for: ['CE-01'] });
      lot.note('Festa ao ar livre 3 (Plano B pronto)', `amanhã · ${plan(2)} · colaborador A escalado: ${access(people[2]!)} · ${url(2)}`, { for: ['CE-02'] });
      lot.note('Colaborador B, fora das festas', access(people[4]!), { for: ['CE-02'] });
      lot.note('Festa ao ar livre 4 (Plano B pronto)', `amanhã · ${plan(3)} · colaborador C escalado, aguardando resposta: ${access(people[3]!)} · ${url(3)}`, { for: ['CE-03'] });
      lot.note('Festa ao ar livre 5 (Plano B pronto)', `amanhã · ${plan(4)} · sem equipe · ${url(4)}`, { for: ['CE-04'] });
      const outsider = await otherCompanyPortalUser(lot, 'outra135');
      lot.note(`Colaborador da outra empresa: ${outsider.companyName}`, access(outsider), { for: ['CE-04'] });
    },
  },
  {
    flow: '13.6',
    summary: '9 colaboradores com acesso ao Portal: 7 um por cenário (dois inativos; dos ativos, três escalados em festas próprias, um deles em duas) e 2 numa festa com o bloco do repertório, o estoque avançado e, na casa de um dos escalados, o produto que a brincadeira definida pede.',
    run: async (lot) => {
      const people = await portalPeople(lot, 'deslig136', 7);
      const [a, c, b1, b2, b3, c4, c5] = people;
      const aParty = await staffedParty(lot, 20, [{ person: a!, leader: true }]);
      const cFirst = await staffedParty(lot, 23, [{ person: c!, leader: true }]);
      const cSecond = await staffedParty(lot, 26, [{ person: c!, leader: true }]);
      const c4Party = await staffedParty(lot, 29, [{ person: c4!, leader: true }]);
      await apiSetCollaboratorStatus(lot.api, b1!.id, 'Inactive');
      await apiSetCollaboratorStatus(lot.api, b2!.id, 'Inactive');
      lot.note('Colaborador A (ativo)', `${access(a!)} · líder (aguardando resposta) na ${partyLine(lot, aParty)}`, { for: ['CF-01', 'CF-02'] });
      lot.note('Colaborador C (ativo, duas festas)', `${access(c!)} · aguardando resposta na ${partyLine(lot, cFirst)} e na ${partyLine(lot, cSecond)}`, { for: ['CF-03'] });
      lot.note('Colaborador B (inativo)', access(b1!), { for: ['CE-01'] });
      lot.note('Colaborador B (inativo, para o link)', access(b2!), { for: ['CE-02'] });
      lot.note('Colaborador B (ativo, para o link)', access(b3!), { for: ['CE-03'] });
      lot.note('Colaborador C (ativo, com vínculo)', `${access(c4!)} · escalado na ${partyLine(lot, c4Party)}`, { for: ['CE-04'] });
      lot.note('Colaborador C (ativo, no Portal)', access(c5!), { for: ['CE-05'] });
      // CE-06: a casa de C tem o produto que a brincadeira definida pede.
      const [leader, home] = await portalPeople(lot, 'casa136', 2);
      const slot = await repertoireSlot(lot);
      const product = `Massinha de modelar ${lot.id}`;
      const productId = (await apiCreateProduct(lot.api, { name: product, unitCost: 5 })).id;
      const location = await apiCreateHomeLocation(lot.api, home!.id, `Casa de ${home!.name}`);
      await apiStockIn(lot.api, productId, 6, location);
      const stockParty = await blockParty(lot, 32, [{ person: leader!, leader: true }, { person: home! }]);
      await assertOk(
        await lot.api.post(`${adminRepertoireUrl(stockParty.id)}/items`, {
          data: itemWithMaterialsBody({ slotActivityId: slot.id, title: 'Escultura de massinha', durationMinutes: 15, materials: [{ productId, title: product, quantityMode: 'Fixed', quantity: 6 }] }),
        }),
        'incluir a brincadeira com material (massa 13.6 CE-06)',
      );
      lot.note(
        'Festa do repertório com estoque',
        `${stockParty.line} · "Escultura de massinha" definida, pede 6 de ${product} · 6 na "Casa de ${home!.name}" · líder A: ${access(leader!)} · C escalado: ${access(home!)}`,
        { for: ['CE-06'] },
      );
    },
  },
  {
    flow: '13.10',
    summary: '11 festas de hoje na empresa do lote com o checkout ligado, uma por cenário, cada uma levando um produto retornável e um brinquedo locado com regra de checkout, e em cada festa 4 colaboradores com acesso ao Portal (o líder e um colega confirmados, um escalado que ainda não respondeu e um que recusou); mais uma empresa própria com o checkout ligado e uma festa de hoje, um colaborador sem festa e a outra empresa da massa.',
    run: async (lot) => {
      const { parties, lines, equipment } = await todayCheckoutParties(lot, PORTAL_CHECKOUT_PARTY_TIMES, '1310', (i) => `Festa ${i + 1}`);
      const opened = (await openCheckout(lot, parties[3]!.id)).length;
      lines[3] = `${lines[3]} · checkout aberto, ${opened} itens pendentes`;
      lines[8] = `${lines[8]} · ${await officeMarks(lot, parties[8]!.id)}`;
      noteEvents(lot, 'hoje, checkout ligado', parties, (_, i) => lines[i]!, {
        for: [['CF-01', 'CF-04', 'CE-07'], ['CF-02', 'CF-05'], ['CF-03'], ['CF-06'], ['CE-02'], ['CE-03'], ['CE-04'], ['CE-05'], ['CE-06'], ['CE-09'], ['CE-10']],
      });
      lot.note('Checkout da festa', `ligado · seis itens sugeridos + "${CHECKOUT_MANDATORY_ITEM}" (obrigatório) · regra "${PORTAL_CHECKOUT_RULE_TITLE}" no ${equipment.name} · os logins de cada festa estão em "Como entrar" ("Portal do colaborador: … (Festa N, …)")`);
      const off = await checkoutOffCompany(lot);
      lot.note(`Empresa do checkout a desligar: ${off.companyName}`, `${off.owner} · ${off.colleague}`, { for: ['CE-01'] });
      lot.note(`Escritório: ${lot.company.name}`, `Login do dono: ${lot.company.email} · Senha: ${lot.company.password}`, { for: ['CE-11'] });
      const [loner] = await portalPeople(lot, 'semfesta1310', 1);
      const other = (await otherCompanyScreens(lot)).company;
      lot.note('Colaborador para a festa de outra empresa', `${access(loner!)} · festa da outra empresa (${other.name}): ${lot.frontUrl}/portal/events/${other.eventId}`, { for: ['CE-12'] });
    },
  },
  {
    flow: '13.11',
    summary: '2 empresas próprias: uma com o banco de brincadeiras (3 da massa e 11 extras), o tipo de evento com modelo de repertório e uma festa por cenário com o bloco "Brincadeiras dirigidas" e o líder e o apoio dela no Portal (aguardando confirmação), duas delas nos próximos 7 dias com a rotina diária de avisos já rodada; outra com o "fechar a lista na véspera" ligado, uma festa amanhã e outra em 10 dias; mais a outra empresa da massa.',
    run: async (lot) => {
      const main = await inOwnCompany(lot, 'a4', portalRepertoireCompany);
      const r = main.result;
      lot.note(`Empresa do repertório no Portal: ${main.company.name}`, `${ownerLogin(main.company)} · estoque avançado ligado (plano do cadastro)`, { for: ['CF-01', 'CF-03', 'CF-04', 'CE-02'] });
      lot.note(r.cf01!.label, r.cf01!.detail, { for: ['CF-01'] });
      lot.note(r.cf02!.label, r.cf02!.detail, { for: ['CF-02'] });
      lot.note(r.cf03!.label, r.cf03!.detail, { for: ['CF-03'] });
      lot.note(r.cf04!.label, r.cf04!.detail, { for: ['CF-04'] });
      lot.note(r.cf05!.label, r.cf05!.detail, { for: ['CF-05'] });
      lot.note(r.cf06!.label, r.cf06!.detail, { for: ['CF-06'] });
      lot.note(r.ce01!.label, r.ce01!.detail, { for: ['CE-01'] });
      lot.note(r.ce02!.label, r.ce02!.detail, { for: ['CE-02'] });
      lot.note(r.ce03!.label, r.ce03!.detail, { for: ['CE-03'] });
      lot.note(r.ce05!.label, r.ce05!.detail, { for: ['CE-05'] });
      lot.note(r.ce06!.label, r.ce06!.detail, { for: ['CE-06'] });
      lot.note(r.ce07!.label, r.ce07!.detail, { for: ['CE-07'] });
      lot.note(r.ce08!.label, r.ce08!.detail, { for: ['CE-08'] });
      const other = (await otherCompanyScreens(lot)).company;
      lot.note(r.ce10!.label, `${r.ce10!.detail} (${other.name}): ${lot.frontUrl}/portal/events/${other.eventId}/repertoire`, { for: ['CE-10'] });
      const frozen = await inOwnCompany(lot, 'a5', frozenRepertoireCompany);
      lot.note(`Empresa da lista fechada na véspera: ${frozen.company.name}`, `${ownerLogin(frozen.company)} · "Repertório: fechar a lista na véspera da festa" ligado · ${frozen.result.detail}`, { for: ['CE-04'] });
    },
  },
  {
    flow: '13.12',
    summary: '2 empresas próprias: uma com uma festa por cenário com o bloco "Brincadeiras dirigidas", duas principais, uma reserva e o líder e o apoio dela no Portal (8 iniciadas, com uma principal fixada e a brincadeira livre; 3 encerradas há 2 dias com a troca feita no dia; uma encerrada há 9 dias e já avaliada; 3 que não começaram; 6 séries de duas festas semanais, uma delas com 28 principais na 2ª), 10 brincadeiras extras e um usuário de cada perfil; outra com o que uma festa encerrada ensinou ao banco; mais a outra empresa da massa.',
    run: async (lot) => {
      const main = await inOwnCompany(lot, 'a6', async (own) => {
        const records = await repertoireOnTheDay(own);
        await noteRoleUsers(own);
        return records;
      });
      const r = main.result;
      lot.note(`Empresa do repertório no dia: ${main.company.name}`, `${ownerLogin(main.company)} · os logins de Administrador, Gestor e Financeiro estão em "Como entrar" ("Perfil … (empresa ${main.company.name})")`, { for: ['CF-01', 'CF-04', 'CF-05', 'CE-01', 'CE-08', 'CE-13', 'CE-14', 'CE-15'] });
      lot.note(r.f1!.label, r.f1!.detail, { for: ['CF-01', 'CE-02'] });
      lot.note(r.f1b!.label, r.f1b!.detail, { for: ['CF-05', 'CE-13'] });
      lot.note(r.f1c!.label, r.f1c!.detail, { for: ['CE-14'] });
      lot.note(r.f1d!.label, r.f1d!.detail, { for: ['CE-03'] });
      lot.note(r.f1e!.label, r.f1e!.detail, { for: ['CE-04'] });
      lot.note(r.f1f!.label, r.f1f!.detail, { for: ['CE-07'] });
      lot.note(r.f1g!.label, r.f1g!.detail, { for: ['CE-15'] });
      lot.note(r.f1h!.label, `${r.f1h!.detail} · para o gestor trocar a principal fixada no painel`, { for: ['CF-01'] });
      lot.note(r.f2!.label, r.f2!.detail, { for: ['CF-02'] });
      lot.note(r.f2b!.label, r.f2b!.detail, { for: ['CE-06'] });
      lot.note(r.f2c!.label, r.f2c!.detail, { for: ['CE-07'] });
      lot.note(r.f3!.label, r.f3!.detail, { for: ['CE-05'] });
      lot.note(r.ce01!.label, r.ce01!.detail, { for: ['CE-01'] });
      lot.note(r.ce11!.label, r.ce11!.detail, { for: ['CE-11'] });
      lot.note(r.ce08!.label, r.ce08!.detail, { for: ['CE-08'] });
      lot.note(r.sA!.label, r.sA!.detail, { for: ['CF-04'] });
      lot.note(r.sB!.label, r.sB!.detail, { for: ['CF-04'] });
      lot.note(r.sC!.label, r.sC!.detail, { for: ['CE-09'] });
      lot.note(r.sE!.label, r.sE!.detail, { for: ['CE-08'] });
      lot.note(r.sF!.label, r.sF!.detail, { for: ['CE-10'] });
      lot.note(r.sG!.label, r.sG!.detail, { for: ['CE-10'] });
      const bank = await inOwnCompany(lot, 'a7', bankLearning);
      lot.note(`Empresa do banco que aprende: ${bank.company.name}`, `${ownerLogin(bank.company)} · ${bank.result.detail}`, { for: ['CF-03'] });
      const other = (await otherCompanyScreens(lot)).company;
      lot.note(r.ce12!.label, `${r.ce12!.detail} (${other.name}): ${lot.frontUrl}/portal/events/${other.eventId}/repertoire`, { for: ['CE-12'] });
    },
  },
  {
    flow: '13.7',
    summary: '3 casas de recreadoras com acesso ao Portal, cada uma com 5 bolas: a da Ana e a da Duda com a correção pedida pelo Portal aguardando revisão (3 bolas, motivo "Perdi"), e a da Bia, sem correção. Mais os usuários de cada perfil, a outra empresa da massa e um recreador dela com acesso ao Portal.',
    run: async (lot) => {
      const ana = await homeStock(lot, 'corr137a', 'Ana');
      const duda = await homeStock(lot, 'corr137d', 'Duda');
      const bia = await homeStock(lot, 'corr137b', 'Bia');
      lot.note('Correção da Ana (aguardando revisão)', `${countLinks(lot, await portalCorrection(ana, 3, 'Lost'))} · ${homeLine(ana)}`, { for: ['CF-01'] });
      lot.note('Correção da Duda (aguardando revisão)', `${countLinks(lot, await portalCorrection(duda, 3, 'Lost'))} · ${homeLine(duda)}`, { for: ['CE-01', 'CE-02', 'CE-03'] });
      lot.note('Bia, recreadora de outra casa', homeLine(bia), { for: ['CE-02'] });
      await noteRoleUsers(lot, { for: [[], ['CF-01'], ['CE-01']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-03'] });
      const outsider = await otherCompanyPortalUser(lot, 'outra137');
      lot.note(`Recreador da outra empresa: ${outsider.companyName}`, access(outsider), { for: ['CE-03'] });
    },
  },
  {
    flow: '13.8',
    summary: '3 casas de recreadores com acesso ao Portal, cada uma com 5 bolas: a da Ana sem contagem aberta, a da Bia com a contagem completa pedida pelo dono e sem resposta, e a do Caio. Mais o usuário Financeiro, a outra empresa da massa e uma empresa própria passada para o plano gratuito, sem o estoque avançado, com uma contagem aberta na casa da recreadora dela.',
    run: async (lot) => {
      const ana = await homeStock(lot, 'cont138a', 'Ana');
      const bia = await homeStock(lot, 'cont138b', 'Bia');
      const caio = await homeStock(lot, 'cont138c', 'Caio');
      lot.note('Casa da Ana (sem contagem aberta)', homeLine(ana), { for: ['CE-01', 'CE-02'] });
      lot.note('Contagem aberta da casa da Bia', `${countLinks(lot, await openFullCount(lot, bia.locationId))} · ${homeLine(bia)}`, { for: ['CE-03'] });
      lot.note('Caio, recreador de outra casa', homeLine(caio), { for: ['CE-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-01']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-02'] });
      // CE-04: sem o add-on depois de a empresa usar o sistema, o SQL só vale com o plano reaplicado pelo painel.
      const gated = await inOwnCompany(lot, 'b4', async (own) => {
        const home = await homeStock(own, 'semestoque138', 'Lia');
        const line = `${countLinks(own, await openFullCount(own, home.locationId))} · ${homeLine(home)}`;
        disableFeatureFlagDirect(own.company.tenantId, 'feature_stock');
        await apiChangeTenantPlanBySuperAdmin(own.company.tenantId, 'plan_free');
        return line;
      });
      lot.note(`Empresa sem o estoque avançado: ${gated.company.name}`, `${ownerLogin(gated.company)} · passada para o plano gratuito depois de pedir a contagem · ${gated.result}`, { for: ['CE-04'] });
    },
  },
  {
    flow: '13.9',
    summary: 'Uma festa agendada com um recreador escalado sem responder, uma recreadora confirmada e um recreador que recusou a escala, todos com acesso ao Portal; outra festa com um recreador confirmado; e um recreador da outra empresa da massa com acesso ao Portal dela.',
    run: async (lot) => {
      const [pending, team, declined, elsewhere] = await ownCollaborators(lot, 'conf139', [
        { portal: true, firstName: 'Igor' },
        { portal: true, firstName: 'Júlia' },
        { portal: true, firstName: 'Kauã' },
        { portal: true, firstName: 'Lara' },
      ]);
      const [party, other] = await acceptedEventsAt(lot, [
        { date: dayPlus(16), startTime: '14:00', endTime: '18:00' },
        { date: dayPlus(18), startTime: '09:00', endTime: '12:00' },
      ]);
      await confirmTeam(lot, party!.id, [team!]);
      await apiAssignCollaborator(lot.api, party!.id, pending!.id, { isLeader: false });
      await apiAssignCollaborator(lot.api, party!.id, declined!.id, { isLeader: false });
      const declinedPortal = await extraCompanyApi(declined!.login!);
      try {
        await portalDeclineEvent(declinedPortal, party!.id, 'Não vou conseguir ir (massa 13.9)');
      } finally {
        await declinedPortal.dispose();
      }
      await confirmTeam(lot, other!.id, [elsewhere!]);
      lot.note('Festa da conferência', `${brDate(party!.eventDate)} · no Portal: ${lot.frontUrl}/portal/events/${party!.id} · no escritório: ${lot.frontUrl}/app/events/${party!.id}`, { for: ['CE-01', 'CE-02', 'CE-03'] });
      lot.note('Recreador com a escala pendente', portalLine(pending!), { for: ['CE-01'] });
      lot.note('Recreadora confirmada da festa', portalLine(team!), { for: ['CE-03'] });
      lot.note('Recreador de outra festa', `${portalLine(elsewhere!)} · confirmado na festa de ${brDate(other!.eventDate)}`, { for: ['CE-02'] });
      lot.note('Recreador que recusou a escala', portalLine(declined!), { for: ['CE-02'] });
      const outsider = await otherCompanyPortalUser(lot, 'outra139');
      lot.note(`Recreador de outra empresa: ${outsider.companyName}`, access(outsider), { for: ['CE-02'] });
    },
  },
  {
    flow: '13.15',
    summary: 'Uma empresa própria com o assistente do WhatsApp desligado, o comando "pix" criado, um Gestor, um Financeiro e um colaborador com acesso ao Portal; uma com o assistente ligado, a exigência de vínculo, o comando "uniforme" e 4 colaboradores com acesso ao Portal (um vinculado e escalado numa festa próxima, que já mandou "agenda" e "uniforme", um que mandou "oi" sem vínculo, um que mandou um código vencido e um que mandou 5 códigos errados e depois o certo); e uma em que a carga desligou o comando "agenda" e um colaborador o mandou.',
    run: async (lot) => {
      const off = await inOwnCompany(lot, 'b0', async (own) => {
        // Os valores que a tela mostra, gravados uma vez: a empresa já tem a configuração dela.
        const current = await own.api.get(`${ASSISTANT_URL}/config`);
        await assertOk(current, 'GET /api/collaborator-assistant/config (massa 13.15)');
        const { allowStartFinishByLeaderOnly, feedbackEditWindowDays, agendaDaysAhead, checkInToleranceHours } = await readJson<Record<string, unknown>>(current);
        await assertOk(await own.api.put(`${ASSISTANT_URL}/config`, { data: { allowStartFinishByLeaderOnly, feedbackEditWindowDays, agendaDaysAhead, checkInToleranceHours } }), 'PUT /api/collaborator-assistant/config (massa 13.15)');
        await assistantCommand(own, 'pix', 'Chave Pix da equipe: financeiro@empresa.test');
        const [person] = await portalPeople(own, 'zapoff1315', 1);
        const manager = seedUserWithRoleDirect({ tenantId: own.company.tenantId, role: 'Manager', emailPrefix: `gestor1315.${lot.id}` });
        const financial = seedUserWithRoleDirect({ tenantId: own.company.tenantId, role: 'Financial', emailPrefix: `financeiro1315.${lot.id}` });
        return { person: person!, manager, financial };
      });
      lot.note(
        `Empresa do assistente desligado: ${off.company.name}`,
        `${ownerLogin(off.company)} · Gestor: ${off.result.manager.email} · Senha: ${off.result.manager.password} · comando "pix" já criado · sem o add-on do modo IA · ${lot.frontUrl}/app/collaborator-assistant/config`,
        { for: ['CF-01', 'CF-04', 'CF-05', 'CE-01', 'CE-02', 'CE-03', 'CE-06'] },
      );
      lot.note(`Colaborador da ${off.company.name}`, access(off.result.person), { for: ['CF-01'] });
      lot.note(`Financeiro da ${off.company.name}`, `Login: ${off.result.financial.email} · Senha: ${off.result.financial.password}`, { for: ['CE-07'] });

      // O simulador do WhatsApp não tem tela: o que sai do celular a carga manda, e quem testa lê a resposta.
      const on = await inOwnCompany(lot, 'b1', async (own) => {
        const phoneNumberId = await assistantOn(own, true);
        const uniform = 'Camiseta amarela da empresa, calça preta e tênis.';
        await assistantCommand(own, 'uniforme', uniform);
        const [linked, unlinked, expired, guesser] = await portalPeople(own, 'zapon1315', 4);
        const [party] = await acceptedEventsAt(own, [{ date: tenantDayPlus(3), startTime: '15:00', endTime: '19:00', fixedDate: true }]);
        await confirmTeam(own, party!.id, [linked!]);
        const from = (p: PortalPerson, text: string, expected: string) => say(phoneNumberId, toE164Br(p.phone), text, expected);
        await from(linked!, `vincular ${await whatsappLinkCode(linked!)}`, 'vinculado');
        await from(linked!, 'agenda', 'Sua agenda');
        await from(linked!, 'uniforme', uniform);
        await from(unlinked!, 'oi', 'vincule seu WhatsApp');
        const expiredCode = await whatsappLinkCode(expired!);
        expireCollaboratorWhatsappLinkCodesDirect(expired!.id);
        await from(expired!, `vincular ${expiredCode}`, 'Código inválido');
        const rightCode = await whatsappLinkCode(guesser!);
        for (const code of ['ERRAD2', 'ERRAD3', 'ERRAD4', 'ERRAD5', 'ERRAD6', rightCode]) await from(guesser!, `vincular ${code}`, 'Código inválido');
        return { phoneNumberId, uniform, linked: linked!, unlinked: unlinked!, expired: expired!, guesser: guesser!, party: party! };
      });
      const r = on.result;
      const withPhone = (p: PortalPerson) => `${access(p)} · celular ${toE164Br(p.phone)}`;
      lot.note(`Empresa do assistente ligado: ${on.company.name}`, `${ownerLogin(on.company)} · exige o vínculo · comando "uniforme": "${r.uniform}" · ${inboxLine(r.phoneNumberId)}`, { for: ['CF-01', 'CF-02', 'CF-03'] });
      lot.note('Colaborador vinculado', `${withPhone(r.linked)} · mandou o código, "agenda" e "uniforme" · escalado e confirmado na festa de ${brDate(r.party.eventDate)}, 15:00 às 19:00, em ${r.party.venue}`, { for: ['CF-01', 'CF-02', 'CF-03'] });
      lot.note('Colaborador sem vínculo', `${withPhone(r.unlinked)} · mandou "oi" · ${inboxLine(r.phoneNumberId)}`, { for: ['CE-08'] });
      lot.note('Colaborador do código vencido', `${withPhone(r.expired)} · mandou um código gerado há mais de 15 minutos · ${inboxLine(r.phoneNumberId)}`, { for: ['CE-04'] });
      lot.note('Colaborador dos códigos errados', `${withPhone(r.guesser)} · mandou 5 códigos inventados e depois o certo · ${inboxLine(r.phoneNumberId)}`, { for: ['CE-05'] });

      const disabled = await inOwnCompany(lot, 'c3', async (own) => {
        const phoneNumberId = await assistantOn(own, false);
        await assertOk(await own.api.put(`${ASSISTANT_URL}/commands/system`, { data: { systemKey: 'Agenda', extraAliases: null, enabled: false, helpText: null, sortOrder: null } }), 'desligar o comando "agenda" (massa 13.15)');
        const [person] = await portalPeople(own, 'zapcmd1315', 1);
        await say(phoneNumberId, toE164Br(person!.phone), 'agenda', 'Sou o assistente da');
        return { phoneNumberId, person: person! };
      });
      lot.note(
        `Empresa do comando desligado: ${disabled.company.name}`,
        `${ownerLogin(disabled.company)} · assistente ligado, comando "agenda" desligado · ${withPhone(disabled.result.person)}, mandou "agenda" · ${inboxLine(disabled.result.phoneNumberId)}`,
        { for: ['CF-05'] },
      );
    },
  },
  {
    flow: '13.16',
    summary: '8 colaboradores próprios com acesso ao Portal, um por pedido de exclusão da conta: 7 com senha, um deles confirmado numa festa futura, e um sem senha, que entra só pelo link do e-mail.',
    run: async (lot) => {
      const [asks, screen, link, staffed, text, password, cancels, passwordless] = await portalPeople(lot, 'exclui1316', 8);
      lot.note('Colaborador que pede a exclusão', access(asks!), { for: ['CF-01'] });
      lot.note('Colaborador que desiste na tela', access(screen!), { for: ['CF-03'] });
      lot.note('Colaborador que desiste pelo e-mail', access(link!), { for: ['CF-04'] });
      const [party] = await acceptedEventsAt(lot, [{ date: dayPlus(21) }]);
      await confirmTeam(lot, party!.id, [staffed!]);
      lot.note('Colaborador com festa futura', `${access(staffed!)} · confirmado na festa de ${brDate(party!.eventDate)} em ${party!.venue}: ${lot.frontUrl}/app/events/${party!.id}`, { for: ['CF-05'] });
      lot.note('Colaborador do texto errado', access(text!), { for: ['CE-01'] });
      lot.note('Colaborador da senha errada', access(password!), { for: ['CE-02'] });
      lot.note('Colaborador que cancela a confirmação', access(cancels!), { for: ['CE-03', 'CE-05'] });
      // Nenhum endpoint cria o acesso ao Portal sem senha: a marca sai direto no banco.
      execSql(`UPDATE "Users" SET "HasPasswordCredential" = false WHERE "Email" = '${passwordless!.login.email.replace(/'/g, "''")}';`);
      lot.note('Colaborador sem senha', `${passwordless!.name} · E-mail: ${passwordless!.login.email} · entra pelo link do e-mail`, { for: ['CE-04'] });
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
    flow: '13.17',
    summary: 'Locação de equipamentos e estoque ligados; três locações em uso, entregues ontem e com a retirada hoje às 23:00, cada uma com 4 cadeirinhas e um pula-pula (8 estacas contadas e um passo com foto), com o Colaborador 1 de motorista e o 2 de ajudante na retirada; três festas de hoje com uma fantasia (12 un) e um túnel (sem quantidade) que se conferem na volta, a 1 em andamento e as 2 e 3 encerradas, todas com o Colaborador 1 de líder, o 2 confirmado e o 3 sem responder a escala; e o acesso ao Portal dos três. Nenhuma conferência iniciada.',
    run: noteReturnChecksOnPortal,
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

// ───────────── 13.7, 13.8 e FC-28/FC-29/FC-34 — estoque de casa do recreador (Etapa 454) ─────────────

export interface HomeStock {
  /** O nome do local na tela: leva a tag do fluxo, porque o primeiro nome fixo repete entre fluxos do lote. */
  name: string;
  person: Person & { id: string; login: SeededLogin | null };
  locationId: string;
  products: Array<{ id: string; name: string; quantity: number }>;
}

/**
 * A casa do recreador (local do tipo casa, com ele de responsável) com a compra
 * de cada item direto nela: o molde do `setupHomeStock` do e2e, com os nomes da
 * massa. `portal: false` = o responsável sem acesso ao Portal.
 */
export async function homeStock(lot: Lot, tag: string, firstName: string, opts: { portal?: boolean; items?: Array<[string, number]> } = {}): Promise<HomeStock> {
  const [person] = await ownCollaborators(lot, tag, [{ portal: opts.portal ?? true, firstName }]);
  const name = `Casa de ${person!.name} (${tag})`;
  const locationId = await apiCreateHomeLocation(lot.api, person!.id, name);
  const products: HomeStock['products'] = [];
  for (const [base, quantity] of opts.items ?? [['Bola de vinil', 5]]) {
    const name = `${base} ${tag} ${lot.id}`;
    const id = (await apiCreateProduct(lot.api, { name, unitCost: 10, isReusable: base.startsWith('Bola') })).id;
    await apiStockIn(lot.api, id, quantity, locationId);
    products.push({ id, name, quantity });
  }
  return { name, person: person!, locationId, products };
}

export function homeLine(h: HomeStock): string {
  const items = h.products.map((p) => `${p.quantity} de ${p.name}`).join(' e ');
  return `${h.name}: ${items} · ${h.person.login ? access({ name: h.person.name, login: h.person.login }) : 'sem acesso ao Portal'}`;
}

/** Os dois endereços de uma contagem ou correção: o do escritório e o do Portal. */
export function countLinks(lot: Lot, count: { id: string; number: number }): string {
  return `#${count.number} · no escritório: ${lot.frontUrl}/app/stock/counts/${count.id} · no Portal: ${lot.frontUrl}/portal/my-stock/count/${count.id}`;
}

/** A correção do primeiro item, pedida pelo Portal do responsável (fica aguardando a revisão). */
export async function portalCorrection(h: HomeStock, counted: number, reason: StockCountLineReason): Promise<{ id: string; number: number }> {
  const portal = await extraCompanyApi(h.person.login!);
  try {
    const res = await createStockCorrection(portal, [{ productId: h.products[0]!.id, countedQuantity: counted, reason }]);
    await assertOk(res, 'POST /api/portal/my-stock/corrections (massa)');
    return readJson<MyStockCount>(res);
  } finally {
    await portal.dispose();
  }
}

/** "Pedir contagem" do dono na casa (contagem completa aberta, sem resposta). */
export async function openFullCount(lot: Lot, locationId: string): Promise<{ id: string; number: number }> {
  const res = await requestStockCount(lot.api, locationId);
  await assertOk(res, 'POST /api/stock/locations/{id}/counts (massa)');
  return readJson<StockCount>(res);
}

/** Usado pelos fluxos completos de preparação de material pelo Portal. */
export async function noteChecklistWithPortal(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  const events = await checklistEvents(lot);
  const staff = await staffEvents(lot, events);
  noteEvents(lot, 'com material e equipe', events, (_, i) => `material: ${events[i]!.productName} · ${staff[i]}`, note.take(events.length));
  await notePortalUsers(lot, note.take(RECORDS_PER_FLOW));
}
