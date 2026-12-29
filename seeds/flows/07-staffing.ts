import { APIRequestContext } from '@playwright/test';
import {
  apiAddCollaboratorSkill,
  apiFindOrCreateSkill,
  apiSetAiFeature,
  apiCreateActivity,
  apiCreateCollaborator,
  apiCreateCollaboratorLevel,
  apiCreateProduct,
  apiSetEventDepartureLocation,
  apiSetSettingParameter,
  apiUpdateStockLocation,
} from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator, apiConfirmCommunityBudget, apiCreateBudget, CreateBudgetInput } from '../../helpers/api-event-flow';
import {
  completeEventInThePastDirect,
  seedCollaboratorPortalUserDirect,
  enableFeatureFlagDirect,
  execSql,
  expireCollaboratorConfirmationDeadlineDirect,
  seedUserWithRoleDirect,
  seedWhatsappChannelDirect,
} from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import { assertOk, readJson } from '../../helpers/response';
import { type FakeLatLng, fakeGoogleMaps, fakeOpenAi, fakeWhatsApp, uniquePointNear } from '../../helpers/fake-providers';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { portalDeclareUnavailable, setupAcceptedEvent } from '../../helpers/setup-flows';
import { fakeAddress } from '../../helpers/test-data';
import { addressAt } from '../../helpers/week-staffing';
import { toE164Br } from '../../helpers/whatsapp-flow';
import {
  acceptedEvents,
  acceptedEventsAt,
  clients,
  feature,
  Named,
  noteEvents,
  staffEvents,
  collaborators,
  extraCompanyApi,
  noteOwnCompany,
  ownCompany,
  ownCollaborators,
  SIGNUP_PLAN_CODE,
  SeededEvent,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, NoteFor } from '../lib/lot';
import { noteCollaborators, noteRoleUsers, noteCompany } from '../lib/notes';
import { dayPlus, randomAddress, randomMobile, brDate, randomPeople, VENUES } from '../lib/random';
import { closedParty, VENUE_ON_MAP } from './05-budgets';
import { createClientRequest } from './06-events';

/** Dias até o sábado com pelo menos 2 dias de folga (a validade do orçamento vai até a véspera da festa). */
function daysToSaturday(): number {
  const days = (6 - new Date().getUTCDay() + 7) % 7;
  return days < 2 ? days + 7 : days;
}

/** Três festas no mesmo fim de semana: duas no sábado e uma no domingo. */
function weekendEvents(lot: Lot): Promise<SeededEvent[]> {
  const saturday = daysToSaturday();
  return acceptedEventsAt(lot, [
    { date: dayPlus(saturday), startTime: '09:00', endTime: '12:00', fixedDate: true },
    { date: dayPlus(saturday), startTime: '15:00', endTime: '18:00', fixedDate: true },
    { date: dayPlus(saturday + 1), startTime: '14:00', endTime: '18:00', fixedDate: true },
  ]);
}

/** Festas no mesmo dia (livre no lote), cada uma num horário. */
function sameDay(lot: Lot, firstDay: number, times: Array<[string, string]>) {
  const date = lot.freeDay(dayPlus(firstDay));
  return acceptedEventsAt(lot, times.map(([startTime, endTime]) => ({ date, startTime, endTime, fixedDate: true })));
}

/** Colaborador da empresa própria, com nome sorteado (e o mesmo endereço, quando dado). */
async function companyCollaborator(lot: Lot, api: APIRequestContext, tag: string, address?: Record<string, unknown>) {
  const [p] = randomPeople(lot.rng, lot.id, 1, tag);
  const created = await apiCreateCollaborator(api, { name: p!.name, email: p!.email, phone: p!.phone, ...(address ? { address } : {}) });
  return { id: created.id, name: p!.name, phone: p!.phone };
}

/**
 * Etapa 566 (fluxo 7.3) - empresa própria para o cenário que muda parâmetro ou
 * cadastro da empresa (antecedência, nível, modalidade): uma festa aceita e,
 * com `pair`, dois colaboradores com o mesmo endereço.
 */
async function noteParameterCompany(lot: Lot, tag: string, label: string, pair: boolean, noteFor?: NoteFor): Promise<void> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    const parts: string[] = [];
    if (pair) {
      const date = dayPlus(30);
      const e = await setupAcceptedEvent(api, { budget: { eventDate: date, startTime: '14:00', endTime: '17:00', eventLocation: lot.rng.pick(VENUES) } });
      const address = fakeAddress();
      const first = await companyCollaborator(lot, api, `${tag}.a`, address);
      const second = await companyCollaborator(lot, api, `${tag}.b`, address);
      parts.push(`festa aceita sem equipe em ${brDate(date)}, 14:00 às 17:00 (identificador ${e.eventId})`, `colaboradores ${first.name} e ${second.name}, com o mesmo endereço`);
    } else {
      parts.push('parâmetros, níveis e modalidades no padrão');
    }
    noteOwnCompany(lot, label, account, parts, noteFor);
  } finally {
    await api.dispose();
  }
}

/**
 * Etapa 566 (fluxo 7.4) - empresa da escalação da semana: a habilidade
 * "Pintura facial" exigida por uma atividade, a Carla (a única que a tem) e o
 * Bruno; duas festas no fim de semana com 2 vagas cada, exigindo a habilidade;
 * o Bruno reservado por outro orçamento no horário da primeira; duas festas no
 * mesmo horário no sábado seguinte, com a Dani confirmada numa delas; e o login
 * de Financeiro. Com `blockBySkill`, só uma festa e um colaborador sem a habilidade.
 */
async function noteWeekCompany(lot: Lot, tag: string, label: string, blockBySkill: boolean, noteFor?: NoteFor): Promise<void> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    const saturday = dayPlus(daysToSaturday());
    const sunday = dayPlus(daysToSaturday() + 1);
    const painting = await apiFindOrCreateSkill(api, 'Pintura facial');
    const activity = await apiCreateActivity(api, { name: `Pintura facial ${lot.id}` });
    await assertOk(
      await api.post(`/api/activities/${activity.id}/skill-requirements`, { data: { skillId: painting.id, isRequired: true } }),
      'POST activity skill-requirement (massa 7.4)',
    );
    const party = (date: string, startTime: string, endTime: string) =>
      setupAcceptedEvent(api, { activityIds: [activity.id], budget: { eventDate: date, startTime, endTime, teamSize: 2, eventLocation: lot.rng.pick(VENUES) } });
    const parts: string[] = [];
    if (blockBySkill) {
      await apiSetSettingParameter(api, 'COLLABORATOR_SKILL_VALIDATION_MODE', 'Blocking');
      const e = await party(saturday, '13:00', '16:00');
      const other = await companyCollaborator(lot, api, `${tag}.sem`);
      parts.push(
        `festa no sábado ${brDate(saturday)}, 13:00 às 16:00, exigindo "Pintura facial", com 2 vagas (identificador ${e.eventId})`,
        `colaborador ${other.name}, sem a habilidade`,
        'validação de habilidade em "Bloqueia" nos Parâmetros',
      );
    } else {
      const carla = await companyCollaborator(lot, api, `${tag}.carla`);
      await apiAddCollaboratorSkill(api, carla.id, painting.id);
      const bruno = await companyCollaborator(lot, api, `${tag}.bruno`);
      const dani = await companyCollaborator(lot, api, `${tag}.dani`);
      const a = await party(saturday, '13:00', '16:00');
      const b = await party(sunday, '14:00', '17:00');
      const hold = await apiCreateBudget(api, { clientId: a.clienteId, activityIds: [a.atividadeId], eventDate: saturday, startTime: '13:00', endTime: '16:00' });
      await assertOk(await api.post(`/api/budgets/${hold.id}/holds`, { data: { collaboratorIds: [bruno.id] } }), 'POST /api/budgets/{id}/holds (massa 7.4)');
      const nextSaturday = dayPlus(daysToSaturday() + 7);
      const x = await setupAcceptedEvent(api, { budget: { eventDate: nextSaturday, startTime: '10:00', endTime: '12:00', eventLocation: lot.rng.pick(VENUES) } });
      const y = await setupAcceptedEvent(api, { budget: { eventDate: nextSaturday, startTime: '10:00', endTime: '12:00', eventLocation: lot.rng.pick(VENUES) } });
      await apiAssignCollaborator(api, x.eventId, dani.id, { isLeader: true });
      await apiConfirmCollaborator(api, x.eventId, dani.id);
      const financial = seedUserWithRoleDirect({ tenantId: account.tenantId, role: 'Financial', emailPrefix: `financeiro.${tag}.${lot.id}` });
      parts.push(
        `festa A no sábado ${brDate(saturday)}, 13:00 às 16:00, e festa B no domingo ${brDate(sunday)}, 14:00 às 17:00, as duas exigindo "Pintura facial", com 2 vagas e sem equipe (identificadores ${a.eventId} e ${b.eventId})`,
        `${carla.name} (a Carla), a única com "Pintura facial"; ${bruno.name} (o Bruno), reservado por outro orçamento no sábado das 13:00 às 16:00`,
        `no sábado seguinte, ${brDate(nextSaturday)}, duas festas das 10:00 às 12:00, com ${dani.name} confirmada na primeira (identificadores ${x.eventId} e ${y.eventId})`,
        `a semana de ${brDate(dayPlus(daysToSaturday() + 21))} fica sem festa`,
        `Financeiro: ${financial.email} (senha ${financial.password})`,
      );
    }
    noteOwnCompany(lot, label, account, parts, noteFor);
  } finally {
    await api.dispose();
  }
}

/**
 * Etapa 566 (fluxo 7.6) - empresa da proposta da semana: três festas no sábado
 * sem equipe (A às 13:00, B e D às 17:30, só a B exigindo "Pintura facial"), a
 * Carla (a única com a habilidade, com acesso ao Portal), o Bruno e o Diego.
 * `ai`: `on` = IA contratada e o recurso de escala ótima ligado; `off` = IA
 * contratada, recurso desligado; `none` = plano sem IA. `hold` reserva o Bruno
 * por outro orçamento no horário da festa A.
 */
export async function noteProposalCompany(
  lot: Lot,
  tag: string,
  label: string,
  ai: 'on' | 'off' | 'none',
  hold: boolean,
  noteFor?: NoteFor,
  whatsapp = false,
  aiDown = false,
): Promise<void> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    if (whatsapp) enableFeatureFlagDirect(account.tenantId, 'feature_whatsapp');
    if (ai !== 'none' || whatsapp) {
      if (ai !== 'none') enableFeatureFlagDirect(account.tenantId, 'feature_ai');
      await apiChangeTenantPlanBySuperAdmin(account.tenantId, SIGNUP_PLAN_CODE);
    }
    if (ai !== 'none') {
      if (ai === 'on') await apiSetAiFeature(api, 'ai_optimal_staffing', true);
    }
    const saturday = dayPlus(daysToSaturday());
    const painting = await apiFindOrCreateSkill(api, 'Pintura facial');
    const paintingActivity = await apiCreateActivity(api, { name: `Pintura facial ${lot.id}` });
    await assertOk(
      await api.post(`/api/activities/${paintingActivity.id}/skill-requirements`, { data: { skillId: painting.id, isRequired: true } }),
      'POST activity skill-requirement (massa 7.6)',
    );
    const party = (startTime: string, endTime: string, activityIds?: string[]) =>
      setupAcceptedEvent(api, { ...(activityIds ? { activityIds } : {}), budget: { eventDate: saturday, startTime, endTime, eventLocation: lot.rng.pick(VENUES) } });
    const a = await party('13:00', '16:00');
    const b = await party('17:30', '20:30', [paintingActivity.id]);
    const d = await party('17:30', '20:30');
    const carla = await companyCollaborator(lot, api, `${tag}.carla`);
    await apiAddCollaboratorSkill(api, carla.id, painting.id);
    const carlaPortal = seedCollaboratorPortalUserDirect({ tenantId: account.tenantId, collaboratorId: carla.id, emailPrefix: `carla.${tag}.${lot.id}` });
    const bruno = await companyCollaborator(lot, api, `${tag}.bruno`);
    if (whatsapp) {
      // Etapa 566 - o Bruno falou com o número da empresa (janela de 24 h aberta), como o E9 do spec 7.6.
      const phoneNumberId = seedWhatsappChannelDirect(account.tenantId);
      const hook = await fakeWhatsApp.triggerWebhook({ kind: 'inbound', phoneNumberId, phone: toE164Br(bruno.phone), text: 'Oi, é o Bruno' });
      if (hook.backStatus !== 200) throw new Error(`webhook inbound (massa 7.6): ${hook.backStatus} ${hook.backBody}`);
    }
    const diego = await companyCollaborator(lot, api, `${tag}.diego`);
    const parts = [
      ai === 'on' ? 'IA contratada e "escala ótima" ligada na Central de IA' : ai === 'off' ? 'IA contratada e "escala ótima" desligada na Central de IA' : 'plano sem IA',
      `no sábado ${brDate(saturday)}: festa A das 13:00 às 16:00, festa B (exige "Pintura facial") e festa D das 17:30 às 20:30, sem equipe (identificadores ${a.eventId}, ${b.eventId} e ${d.eventId})`,
      `${carla.name} (a Carla, única com "Pintura facial", Portal: ${carlaPortal.email}, senha ${carlaPortal.password}); ${bruno.name} (o Bruno, sem Portal, ${whatsapp ? 'com conversa aberta no WhatsApp' : 'sem conversa no WhatsApp'}); ${diego.name} (o Diego, sem Portal e sem WhatsApp)`,
    ];
    if (aiDown) {
      // Etapa 566 (7.6 CE-03) - como o spec E8: o simulador da IA responde 500 a todo pedido com a festa B.
      await fakeOpenAi.failNext(b.eventId, 10);
      parts.push('a IA responde erro nos próximos 10 pedidos da proposta desta semana');
    }
    if (hold) {
      const reserve = await apiCreateBudget(api, { clientId: a.clienteId, activityIds: [a.atividadeId], eventDate: saturday, startTime: '13:00', endTime: '16:00' });
      await assertOk(await api.post(`/api/budgets/${reserve.id}/holds`, { data: { collaboratorIds: [bruno.id] } }), 'POST /api/budgets/{id}/holds (massa 7.6)');
      parts.push('o Bruno reservado por outro orçamento no horário da festa A');
    }
    noteOwnCompany(lot, label, account, parts, noteFor);
  } finally {
    await api.dispose();
  }
}

/**
 * Etapa 566 (fluxos 7.4 e 7.5) - empresa própria com o deslocamento montado no
 * simulador de mapas, como o spec 7.5: pontos únicos perto dos lugares do fake
 * (`uniquePointNear`) e os minutos gravados por `putDistances`, os
 * colaboradores nesses endereços e as festas no sábado.
 * - `chain`: a Carla escalada na festa A (Batel, 13:00); B (Água Verde, 17:30) a
 *   20 min de A, D (Colombo, 17:30) a 50 min e E (16:30) a 60 min; o Bruno, que
 *   sai de casa, a 12 min de B.
 * - `material`: festa B com material reservado no Local Principal (atividade com
 *   consumível e `feature_stock`), e o Bruno escalado, que passa lá (+33 min).
 * - `noCarrier`: festa B com material, a Carla escalada em A e em B e o Edu em A;
 *   nenhum dos dois passa no local a tempo.
 * - `mapsDown`: festa sem equipe, um colaborador com endereço e outro sem; o
 *   simulador de mapas recusa as matrizes com o ponto da festa (7.4 CE-03).
 */
async function noteChainCompany(lot: Lot, tag: string, label: string, kind: 'chain' | 'material' | 'noCarrier' | 'mapsDown', noteFor?: NoteFor): Promise<void> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    if (kind === 'material' || kind === 'noCarrier') {
      enableFeatureFlagDirect(account.tenantId, 'feature_stock');
      await apiChangeTenantPlanBySuperAdmin(account.tenantId, SIGNUP_PLAN_CODE);
    }
    const saturday = dayPlus(daysToSaturday());
    const places = await fakeGoogleMaps.places();
    const person = async (who: string, home: FakeLatLng, place: string) => {
      const [p] = randomPeople(lot.rng, lot.id, 1, `${tag}.${who}`);
      const c = await apiCreateCollaborator(api, { name: p!.name, email: p!.email, phone: p!.phone, address: addressAt(home, place) });
      return { id: c.id, name: p!.name };
    };
    const partyAt = async (start: string, end: string, point: FakeLatLng, place: string, teamSize = 2, activityIds?: string[]) =>
      (await setupAcceptedEvent(api, { ...(activityIds ? { activityIds } : {}), budget: { eventDate: saturday, startTime: start, endTime: end, teamSize, eventLocation: place, address: addressAt(point, place) } })).eventId;
    const materialParty = async (point: FakeLatLng, depot: FakeLatLng, teamSize: number) => {
      const product = await apiCreateProduct(api, { isReusable: false });
      const activity = await apiCreateActivity(api, { name: `Atividade com material ${lot.id}`, activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: false }] });
      const eventId = await partyAt('17:30', '20:30', point, 'Água Verde', teamSize, [activity.id]);
      await apiSetEventDepartureLocation(api, eventId, null);
      const res = await api.get('/api/stock/locations');
      await assertOk(res, 'GET /api/stock/locations (massa 7.5)');
      const body = await readJson<Array<{ id: string; name: string; isPrimary: boolean }> | { items: Array<{ id: string; name: string; isPrimary: boolean }> }>(res);
      const primary = (Array.isArray(body) ? body : body.items).find((l) => l.isPrimary);
      if (!primary) throw new Error('massa 7.5: a empresa com feature_stock não tem o Local Principal');
      await apiUpdateStockLocation(api, primary.id, { address: addressAt(depot, 'Centro') });
      await apiSetEventDepartureLocation(api, eventId, primary.id);
      return { eventId, depot: primary.name };
    };
    const parts: string[] = [];
    const pA = uniquePointNear(places.batel);
    const pB = uniquePointNear(places.aguaVerde);
    if (kind === 'mapsDown') {
      const measured = await person('com', uniquePointNear(places.centro), 'Centro');
      const [p] = randomPeople(lot.rng, lot.id, 1, `${tag}.sem`);
      await apiCreateCollaborator(api, { name: p!.name, email: p!.email, phone: p!.phone });
      const a = await partyAt('13:00', '16:00', pA, 'Batel');
      // Só as matrizes com o ponto desta festa falham: as outras empresas seguem medindo.
      await fakeGoogleMaps.failNext(1000, { coord: pA });
      parts.push(
        `no sábado ${brDate(saturday)}: festa no Batel, 13:00 às 16:00, com 2 vagas e sem equipe (identificador ${a})`,
        `${measured.name}, com endereço, e ${p!.name}, sem endereço`,
        'o simulador de mapas recusa as distâncias desta festa nas próximas 1000 consultas',
      );
    } else if (kind === 'chain') {
      const pD = uniquePointNear(places.colombo);
      const pE = uniquePointNear(places.colombo);
      const carlaHome = uniquePointNear(places.centro);
      const brunoHome = uniquePointNear(places.batel);
      await fakeGoogleMaps.putDistances([
        { from: pA, to: pB, minutes: 20 },
        { from: pA, to: pD, minutes: 50 },
        { from: pB, to: pD, minutes: 55 },
        { from: pA, to: pE, minutes: 60 },
        { from: carlaHome, to: pA, minutes: 12 },
        { from: carlaHome, to: pB, minutes: 15 },
        { from: carlaHome, to: pD, minutes: 40 },
        { from: carlaHome, to: pE, minutes: 40 },
        { from: brunoHome, to: pB, minutes: 12 },
      ]);
      const carla = await person('carla', carlaHome, 'Centro');
      const bruno = await person('bruno', brunoHome, 'Batel');
      const a = await partyAt('13:00', '16:00', pA, 'Batel');
      const b = await partyAt('17:30', '20:30', pB, 'Água Verde');
      const d = await partyAt('17:30', '20:30', pD, 'Colombo');
      const e = await partyAt('16:30', '18:30', pE, 'Colombo');
      await apiAssignCollaborator(api, a, carla.id);
      parts.push(
        `no sábado ${brDate(saturday)}: festa A no Batel, 13:00 às 16:00, com ${carla.name} (a Carla) escalada; festa B na Água Verde, 17:30 às 20:30, a 20 min de A (40 min de folga); festa D em Colombo, 17:30 às 20:30, a 50 min de A (10 min de folga); festa E em Colombo, 16:30 às 18:30, a 60 min de A (a Carla chegaria depois do início) (identificadores ${a}, ${b}, ${d} e ${e})`,
        `${bruno.name} (o Bruno), sem festa no dia, a 12 min de casa até a festa B`,
      );
    } else if (kind === 'material') {
      const depot = uniquePointNear(places.centro);
      const brunoHome = uniquePointNear(places.batel);
      await fakeGoogleMaps.putDistances([
        { from: brunoHome, to: depot, minutes: 10 },
        { from: depot, to: pB, minutes: 15 },
        { from: brunoHome, to: pB, minutes: 12 },
      ]);
      const bruno = await person('bruno', brunoHome, 'Batel');
      const other = await person('outro', uniquePointNear(places.centro), 'Centro');
      const m = await materialParty(pB, depot, 2);
      await apiAssignCollaborator(api, m.eventId, bruno.id);
      parts.push(
        `no sábado ${brDate(saturday)}: festa na Água Verde, 17:30 às 20:30, com o material saindo de "${m.depot}" e ${bruno.name} (o Bruno) escalado, que passa lá (identificador ${m.eventId})`,
        `${other.name}, com endereço e sem festa no dia`,
      );
    } else {
      const depot = uniquePointNear(places.centro);
      const carlaHome = uniquePointNear(places.centro);
      const eduHome = uniquePointNear(places.centro);
      await fakeGoogleMaps.putDistances([
        { from: pA, to: pB, minutes: 20 },
        { from: pA, to: depot, minutes: 40 },
        { from: depot, to: pB, minutes: 15 },
        { from: carlaHome, to: pA, minutes: 12 },
        { from: carlaHome, to: pB, minutes: 15 },
        { from: carlaHome, to: depot, minutes: 5 },
        { from: eduHome, to: pA, minutes: 14 },
        { from: eduHome, to: pB, minutes: 16 },
        { from: eduHome, to: depot, minutes: 6 },
      ]);
      const carla = await person('carla', carlaHome, 'Centro');
      const edu = await person('edu', eduHome, 'Centro');
      const a = await partyAt('13:00', '16:00', pA, 'Batel');
      const m = await materialParty(pB, depot, 3);
      await apiAssignCollaborator(api, a, carla.id);
      await apiAssignCollaborator(api, a, edu.id);
      await apiAssignCollaborator(api, m.eventId, carla.id, { overrideReason: 'Pré-condição da massa' });
      parts.push(
        `no sábado ${brDate(saturday)}: festa A no Batel, 13:00 às 16:00, com ${carla.name} (a Carla) e ${edu.name} (o Edu); festa B na Água Verde, 17:30 às 20:30, com o material saindo de "${m.depot}" e a Carla escalada; nenhum dos dois passa lá a tempo (identificadores ${a} e ${m.eventId})`,
      );
    }
    noteOwnCompany(lot, label, account, parts, noteFor);
  } finally {
    await api.dispose();
  }
}

type TeamPerson = Named & { gender: 'NotInformed' | 'Female' | 'Male' };

const GENDER_LABEL: Record<TeamPerson['gender'], string> = {
  NotInformed: 'Não informado',
  Female: 'Feminino',
  Male: 'Masculino',
};

/** Etapa 537: equipe com o gênero definido e nome fixo, porque os roteiros do 7.7, do 7.8 e do 12.6 citam cada pessoa. */
export async function teamWithGender(lot: Lot): Promise<TeamPerson[]> {
  const people: Array<Omit<TeamPerson, 'id'>> = [
    { name: 'Ana Ribeiro', gender: 'Female' },
    { name: 'Bia Nunes', gender: 'Female' },
    { name: 'Carlos Rocha', gender: 'Male' },
    { name: 'Dani Lima', gender: 'NotInformed' },
    { name: 'Pedro Dias', gender: 'Male' },
  ];
  const out: TeamPerson[] = [];
  for (const p of people) {
    const res = await lot.api.post('/api/collaborators', {
      data: {
        name: p.name,
        role: 'Recreador',
        email: `${p.name.split(' ')[0]!.toLowerCase()}.pedido${lot.currentFlow.replace('.', '')}.${lot.id}@massa.test`,
        phone: randomMobile(lot.rng),
        address: randomAddress(lot.rng),
        gender: p.gender,
      },
    });
    await assertOk(res, `cadastrar ${p.name}`);
    const { id } = await readJson<{ id: string }>(res);
    out.push({ ...p, id });
  }
  return out;
}

/** Registra pedidos do cliente pelo nome do tipo do catálogo. */
export async function clientRequestAdder(lot: Lot) {
  const res = await lot.api.get('/api/client-request-types');
  await assertOk(res, 'GET tipos de pedido');
  const types = await readJson<{ id: string; name: string }[]>(res);
  return (eventId: string, typeName: string, content: Parameters<typeof createClientRequest>[3] & { targetSkillId?: string }) =>
    createClientRequest(lot, eventId, types.find((t) => t.name === typeName)!.id, content);
}

/** Acesso ao Portal de uma pessoa da `teamWithGender`. */
export function notePortalLogin(lot: Lot, person: Named): void {
  const portal = seedCollaboratorPortalUserDirect({
    tenantId: lot.company.tenantId,
    collaboratorId: person.id,
    emailPrefix: `portal.${person.name.split(' ')[0]!.toLowerCase()}.${lot.id}`,
  });
  lot.addLogin({ role: `Portal do colaborador: ${person.name}`, url: `${lot.frontUrl}/auth/login`, ...portal, note: 'cai direto no Portal' });
  lot.note(`Acesso ao Portal de ${person.name}`, `Login: ${portal.email} · Senha: ${portal.password}`);
}

/**
 * Etapa 537 (fluxo 7.7): três festas do fim de semana que o quadro mostra. A 1
 * pede só mulheres e a Ana; a 2 não quer o Pedro e pede uma habilidade; a 3 pede
 * só mulheres e a Ana, não quer o Pedro e já tem a Ana confirmada. A 4 e a 5,
 * concluída e cancelada, têm pedido de equipe e não mostram o selo.
 */
async function teamRequestParties(lot: Lot): Promise<void> {
  const team = await teamWithGender(lot);
  const byFirstName = (first: string) => team.find((p) => p.name.startsWith(first))!;
  const [ana, bia, pedro] = [byFirstName('Ana'), byFirstName('Bia'), byFirstName('Pedro')];
  const skill = await apiFindOrCreateSkill(lot.api, 'Libras');
  await apiAddCollaboratorSkill(lot.api, bia.id, skill.id);

  const [womenOnly, vetoed, staffed] = await weekendEvents(lot);
  const [completed, canceled] = await acceptedEventsAt(lot, [{ date: dayPlus(110) }, { date: dayPlus(117) }]);

  const add = await clientRequestAdder(lot);

  for (const e of [womenOnly!, staffed!, completed!, canceled!]) {
    await add(e.id, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  }
  for (const e of [womenOnly!, staffed!]) {
    await add(e.id, 'Recreador pedido', { targetCollaboratorId: ana.id });
  }
  for (const e of [vetoed!, staffed!]) {
    await add(e.id, 'Recreador que o cliente não quer', { targetCollaboratorId: pedro.id });
  }
  await add(vetoed!.id, 'Habilidade na equipe', { targetSkillId: skill.id });
  await add(staffed!.id, 'Cor da roupa da equipe', { selectedOptions: ['Azul'], visibleToTeam: true });

  await apiAssignCollaborator(lot.api, staffed!.id, ana.id, { isLeader: true });
  await apiConfirmCollaborator(lot.api, staffed!.id, ana.id);
  completeEventInThePastDirect(completed!.id, 20);
  await apiCancelEvent(lot.api, canceled!.id, 'Cliente desistiu (massa 7.7)');

  const states = [
    'sábado, 09:00 às 12:00, sem equipe · "Só mulheres" e "Recreador pedido: Ana Ribeiro"',
    'sábado, 15:00 às 18:00, sem equipe · "Recreador que o cliente não quer: Pedro Dias" e "Habilidade na equipe: Libras"',
    'domingo, 14:00 às 18:00, Ana Ribeiro líder e confirmada · "Só mulheres", "Recreador pedido: Ana Ribeiro", "Recreador que o cliente não quer: Pedro Dias" e "Cor da roupa da equipe: Azul"',
    'concluída, com a data de ontem · "Só mulheres"',
    'cancelada · "Só mulheres"',
  ];
  noteEvents(lot, 'pedido de equipe', [womenOnly!, vetoed!, staffed!, completed!, canceled!], (_, i) => states[i]!);
  team.forEach((p) => {
    const ability = p.id === bia.id ? ' · habilidade Libras' : '';
    lot.note(`Colaborador: ${p.name}`, `gênero no cadastro: ${GENDER_LABEL[p.gender]}${ability}`);
  });

  notePortalLogin(lot, ana);
  await noteRoleUsers(lot);
}

/**
 * Etapa 538 (fluxo 7.8): a semana que a proposta monta com os pedidos. Cada festa
 * pede 2 pessoas. No domingo as três festas são no mesmo horário: a 5 prende a Ana,
 * a Bia e a Dani, então a 4 ("Só mulheres") só tem homens livres.
 */
async function weekProposalParties(lot: Lot): Promise<void> {
  await feature(lot, 'feature_ai');
  await apiSetAiFeature(lot.api, 'ai_optimal_staffing', true);
  const team = await teamWithGender(lot);
  const idOf = (first: string) => team.find((p) => p.name.startsWith(first))!.id;

  const [womenOnly, requested, menOnly] = await weekendEvents(lot);
  const sunday = { date: menOnly!.eventDate, startTime: '14:00', endTime: '18:00', fixedDate: true };
  const [uncovered, staffed] = await acceptedEventsAt(lot, [sunday, sunday]);

  const add = await clientRequestAdder(lot);
  await add(womenOnly!.id, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  await add(womenOnly!.id, 'Recreador que o cliente não quer', { targetCollaboratorId: idOf('Pedro') });
  await add(requested!.id, 'Recreador pedido', { targetCollaboratorId: idOf('Ana') });
  await add(menOnly!.id, 'Gênero da equipe', { selectedOptions: ['Só homens'] });
  await add(uncovered!.id, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  for (const first of ['Ana', 'Bia', 'Dani']) {
    await apiAssignCollaborator(lot.api, staffed!.id, idOf(first), { isLeader: first === 'Ana' });
  }

  const states = [
    'sábado, 09:00 às 12:00, sem equipe · "Só mulheres" e "Recreador que o cliente não quer: Pedro Dias"',
    'sábado, 15:00 às 18:00, sem equipe · "Recreador pedido: Ana Ribeiro"',
    'domingo, 14:00 às 18:00, sem equipe · "Só homens"',
    'domingo, 14:00 às 18:00, sem equipe · "Só mulheres"',
    'domingo, 14:00 às 18:00, com a Ana (líder), a Bia e a Dani · sem pedido',
  ];
  noteEvents(lot, 'proposta com pedidos', [womenOnly!, requested!, menOnly!, uncovered!, staffed!], (_, i) => states[i]!);
  team.forEach((p) => lot.note(`Colaborador: ${p.name}`, `gênero no cadastro: ${GENDER_LABEL[p.gender]}`));
}

/** Etapa 383 (fluxo 7.9) — as pessoas do lote, pelo papel que o cenário cita; o cachê sai do nível, salvo o valor próprio. */
const TEAM_COST_PEOPLE = [
  { role: 'Líder Pleno', level: 'lead', detail: 'nível Pleno, R$ 150,00' },
  { role: 'Segundo Pleno', level: 'lead', detail: 'nível Pleno, R$ 150,00' },
  { role: 'Júnior', level: 'support', detail: 'nível Júnior, R$ 100,00' },
  { role: 'Segundo Júnior', level: 'support', detail: 'nível Júnior, R$ 100,00' },
  { role: 'Júnior com valor próprio', level: 'support', ownValue: 60, detail: 'nível Júnior, com valor padrão por evento de R$ 60,00' },
  { role: 'Pessoa sem valor', detail: 'sem nível e sem valor padrão por evento' },
] as const;

type TeamCostRole = (typeof TEAM_COST_PEOPLE)[number]['role'];

/** Etapa 383 (fluxo 7.9) — 7 festas de 3 pessoas, cada uma num estado do previsto contra a escala atual. */
async function noteTeamCostParties(lot: Lot): Promise<void> {
  const cs = await clients(lot);
  const activity = await apiCreateActivity(lot.api, { name: `Oficina de dança ${lot.id}`, price: 50 });
  const party = (week: number): CreateBudgetInput & { eventDate: string } => ({
    clientId: cs[week % cs.length]!.id,
    activityIds: [activity.id],
    eventDate: lot.freeDay(dayPlus(15 + week * 7)),
    childrenCount: 20,
    teamSize: 3,
    teamPricePerCollaborator: 0,
    eventLocation: 'Rua da Festa, 100, Colombo',
    address: VENUE_ON_MAP,
  });

  // A festa 5 fecha antes de existir nível: a equipe fica "não estimada no aceite".
  const beforeLevels = party(4);
  const beforeLevelsId = await closedParty(lot, beforeLevels);

  const levels = {
    support: await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false }),
    lead: await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true }),
  };
  lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');

  const team = new Map<TeamCostRole, string>();
  const people = randomPeople(lot.rng, lot.id, TEAM_COST_PEOPLE.length, 'previsto');
  for (const [i, spec] of TEAM_COST_PEOPLE.entries()) {
    const person = people[i]!;
    const res = await lot.api.post('/api/collaborators', {
      data: {
        name: person.name,
        role: 'Recreador',
        email: person.email,
        phone: person.phone,
        address: fakeAddress(),
        levelId: 'level' in spec ? levels[spec.level].id : null,
        defaultPaymentPerEvent: 'ownValue' in spec ? spec.ownValue : null,
      },
    });
    await assertOk(res, `criar o colaborador "${spec.role}"`);
    team.set(spec.role, (await readJson<{ id: string }>(res)).id);
    lot.note(`Colaborador: ${spec.role}`, `${person.name} · ${spec.detail}`);
  }

  const staffed = async (label: string, input: { clientId: string; eventDate: string }, eventId: string, roles: TeamCostRole[]) => {
    for (const [i, role] of roles.entries()) await apiAssignCollaborator(lot.api, eventId, team.get(role)!, { isLeader: i === 0 });
    const client = cs.find((c) => c.id === input.clientId)!;
    lot.note(label, `Cliente ${client.name} · ${brDate(input.eventDate)} · escalados: ${roles.join(', ') || 'ninguém'}`);
  };

  const charged: Array<{ label: string; roles: TeamCostRole[] }> = [
    { label: 'Festa 1 (equipe completa)', roles: ['Líder Pleno', 'Júnior', 'Segundo Pleno'] },
    { label: 'Festa 2 (falta 1 pessoa)', roles: ['Líder Pleno', 'Júnior'] },
    { label: 'Festa 3 (com pessoa sem valor)', roles: ['Líder Pleno', 'Júnior', 'Pessoa sem valor'] },
    { label: 'Festa 4 (ninguém escalado)', roles: [] },
  ];
  for (const [i, { label, roles }] of charged.entries()) {
    const input = party(i);
    await staffed(label, input, await closedParty(lot, input), roles);
  }
  await staffed('Festa 5 (fechada antes dos níveis)', beforeLevels, beforeLevelsId, ['Líder Pleno', 'Júnior', 'Segundo Pleno']);

  // O aceite sempre congela a estimativa: a festa sem ela só existe tirando a linha do banco (como no 12.7).
  const unfrozen = party(5);
  const unfrozenId = await closedParty(lot, unfrozen);
  execSql(`DELETE FROM "EventCostSnapshots" WHERE "EventId" = '${unfrozenId.replace(/'/g, "''")}';`);
  await staffed('Festa 6 (sem estimativa congelada)', unfrozen, unfrozenId, ['Líder Pleno']);

  const community = party(6);
  const { id: communityBudgetId } = await apiCreateBudget(lot.api, { ...community, chargeMode: 'Community' });
  const { anchorEventId } = await apiConfirmCommunityBudget(lot.api, communityBudgetId);
  await staffed('Festa 7 (ação comunitária)', community, anchorEventId, ['Líder Pleno', 'Júnior', 'Segundo Júnior']);
}

export const staffingSeeds: FlowSeed[] = [
  {
    flow: '7.1',
    summary: '3 colaboradores ativos; 1 festa aceita sem equipe; 2 festas com líder e apoio escalados; 2 festas no mesmo dia e horário, uma com um colaborador confirmado; 3 festas no mesmo dia, as duas primeiras com o mesmo colaborador; 1 festa com um escalado que recusou; 1 festa cancelada com equipe; o login de Financeiro; e uma empresa própria sem colaborador, com uma festa.',
    run: async (lot) => {
      const team = await collaborators(lot);
      await noteCollaborators(lot);
      const free = await acceptedEvents(lot, 15, 1);
      noteEvents(lot, 'sem equipe', free, undefined, { for: [['CF-01', 'CF-02']] });
      const staffed = await acceptedEvents(lot, 22, 2);
      const lines = await staffEvents(lot, staffed);
      noteEvents(lot, 'com equipe', staffed, (_e, i) => lines[i]!, { for: [['CF-03'], ['CF-04']] });

      const [busy, other] = await sameDay(lot, 36, [['14:00', '17:00'], ['14:00', '17:00']]);
      await apiAssignCollaborator(lot.api, busy!.id, team[0]!.id, { isLeader: true });
      await apiConfirmCollaborator(lot.api, busy!.id, team[0]!.id);
      lot.note('Festa com escala confirmada', `Cliente ${busy!.clientName} · ${brDate(busy!.eventDate)}, 14:00 às 17:00 · ${team[0]!.name} confirmado`, { for: ['CE-01'] });
      lot.note('Festa no mesmo horário', `Cliente ${other!.clientName} · ${brDate(other!.eventDate)}, 14:00 às 17:00 · sem equipe; tente escalar ${team[0]!.name}`, { for: ['CE-01'] });

      const [morning, afternoon, third] = await sameDay(lot, 43, [['09:00', '11:00'], ['13:00', '15:00'], ['17:00', '19:00']]);
      await apiAssignCollaborator(lot.api, morning!.id, team[1]!.id, { isLeader: true });
      await apiAssignCollaborator(lot.api, afternoon!.id, team[1]!.id, { isLeader: true });
      lot.note(
        'Terceira festa do dia',
        `Cliente ${third!.clientName} · ${brDate(third!.eventDate)}, 17:00 às 19:00 · ${team[1]!.name} já está nas festas das 09:00 e das 13:00 desse dia; escale-o nesta`,
        { for: ['CE-02', 'CE-03'] },
      );

      const [declined] = await acceptedEvents(lot, 50, 1);
      await apiAssignCollaborator(lot.api, declined!.id, team[0]!.id, { isLeader: true });
      await apiAssignCollaborator(lot.api, declined!.id, team[2]!.id);
      await assertOk(
        await lot.api.post(`/api/events/${declined!.id}/collaborators/${team[2]!.id}/decline`, { data: { reason: 'Não posso nesse dia (massa 7.1)' } }),
        'POST decline (massa 7.1)',
      );
      lot.note('Festa com escalado que recusou', `Cliente ${declined!.clientName} · ${brDate(declined!.eventDate)} · líder ${team[0]!.name}; ${team[2]!.name} recusou`, { for: ['CE-04'] });

      const [cancelled] = await acceptedEvents(lot, 57, 1);
      const cancelledTeam = await staffEvents(lot, [cancelled!]);
      await apiCancelEvent(lot.api, cancelled!.id, 'Cliente desistiu (massa 7.1)');
      lot.note('Festa cancelada com equipe', `Cliente ${cancelled!.clientName} · ${brDate(cancelled!.eventDate)} · ${cancelledTeam[0]}; aparece em "Eventos" → "Cancelados"`, { for: ['CE-05'] });

      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
      const { account, api } = await ownCompany(lot, 'semequipe71');
      try {
        const date = dayPlus(30);
        const e = await setupAcceptedEvent(api, { budget: { eventDate: date, eventLocation: lot.rng.pick(VENUES) } });
        noteOwnCompany(lot, 'Empresa sem colaborador', account, [`nenhum colaborador cadastrado; festa aceita em ${brDate(date)} (identificador ${e.eventId})`], { for: ['CE-07'] });
      } finally {
        await api.dispose();
      }
    },
  },
  {
    flow: '7.2',
    summary: '3 colaboradores próprios do fluxo, os três com acesso ao Portal: o primeiro escalado e sem resposta em 3 festas futuras e numa festa cancelada, o segundo sem resposta em 2 festas e, em outra, com o prazo de resposta vencido e a escala já confirmada automaticamente, o terceiro já confirmado numa festa.',
    run: async (lot) => {
      const [first, second, third] = await ownCollaborators(lot, 'conf72', [{ portal: true }, { portal: true }, { portal: true }]);
      lot.note(`Portal de ${first!.name}`, `Login: ${first!.login!.email} · Senha: ${first!.login!.password} · escalado e sem resposta nas festas abaixo`, { for: ['CF-01', 'CE-01', 'CE-02', 'CE-04', 'CE-07'] });
      // Etapa 566 - o "Pedir confirmação (portal + WhatsApp)" do CF-03 responde 409 Escalation.Unreachable a quem não tem Portal nem WhatsApp.
      lot.note(`Portal de ${second!.name}`, `Login: ${second!.login!.email} · Senha: ${second!.login!.password} · escalado e sem resposta nas 2 festas abaixo e com o prazo vencido na outra`, { for: ['CF-02', 'CF-03', 'CE-05'] });
      lot.note(`Portal de ${third!.name}`, `Login: ${third!.login!.email} · Senha: ${third!.login!.password} · já confirmado numa festa`, { for: ['CE-03'] });
      const invite = async (events: Awaited<ReturnType<typeof acceptedEvents>>, who: { id: string }) => {
        for (const e of events) await apiAssignCollaborator(lot.api, e.id, who.id, { isLeader: true });
      };
      const forFirst = await acceptedEvents(lot, 15, 3);
      await invite(forFirst, first!);
      noteEvents(lot, `${first!.name} sem resposta`, forFirst, undefined, { for: [['CF-01'], ['CE-01'], ['CE-02']] });
      const forSecond = await acceptedEvents(lot, 36, 2);
      await invite(forSecond, second!);
      noteEvents(lot, `${second!.name} sem resposta`, forSecond, undefined, { for: [['CF-02'], ['CF-03']] });
      const [confirmed] = await acceptedEvents(lot, 50, 1);
      await invite([confirmed!], third!);
      await apiConfirmCollaborator(lot.api, confirmed!.id, third!.id);
      noteEvents(lot, `${third!.name} confirmado`, [confirmed!], undefined, { for: [['CE-03']] });
      const [cancelled] = await acceptedEvents(lot, 57, 1);
      await invite([cancelled!], first!);
      await apiCancelEvent(lot.api, cancelled!.id, 'Cliente desistiu (massa 7.2)');
      noteEvents(lot, `cancelada, ${first!.name} estava escalado`, [cancelled!], undefined, { for: [['CE-04']] });
      const [expired] = await acceptedEvents(lot, 64, 1);
      await invite([expired!], second!);
      expireCollaboratorConfirmationDeadlineDirect(expired!.id, second!.id);
      // A confirmação automática do prazo vencido não tem worker: só roda por este endpoint.
      await assertOk(await lot.api.post('/api/events/collaborators/auto-confirm'), 'confirmar a escala de prazo vencido (massa 7.2)');
      noteEvents(lot, `${second!.name} com o prazo de resposta vencido, confirmado automaticamente`, [expired!], undefined, { for: [['CE-05']] });
    },
  },
  {
    flow: '7.3',
    summary: '5 empresas próprias (uma com uma festa sem equipe e dois colaboradores com o mesmo endereço; quatro no padrão, para níveis, modalidades e parâmetros); na empresa do lote, 3 festas no mesmo dia sem choque de horário e 2 festas no mesmo dia com 10 minutos entre elas, com 2 colaboradores próprios do fluxo, e o login de Gestor.',
    run: async (lot) => {
      await noteParameterCompany(lot, 'param73a', 'Empresa para a antecedência', true, { for: ['CF-01', 'CE-05'] });
      await noteParameterCompany(lot, 'param73b', 'Empresa para o nível', false, { for: ['CF-03'] });
      await noteParameterCompany(lot, 'param73c', 'Empresa para a modalidade', false, { for: ['CF-04'] });
      await noteParameterCompany(lot, 'param73d', 'Empresa para o valor inválido', false, { for: ['CE-02'] });
      await noteParameterCompany(lot, 'param73e', 'Empresa para desistir da alteração', false, { for: ['CE-03'] });
      const [daily, buffer] = await ownCollaborators(lot, 'param73', [{}, {}]);
      const three = await sameDay(lot, 29, [['09:00', '11:00'], ['13:00', '15:00'], ['17:00', '19:00']]);
      noteEvents(lot, `sem equipe; escale ${daily!.name} nas três`, three, (_e, i) => ['09:00 às 11:00', '13:00 às 15:00', '17:00 às 19:00'][i]!, { for: [['CF-02'], ['CF-02'], ['CF-02']] });
      const [ending, starting] = await sameDay(lot, 36, [['13:00', '16:00'], ['16:10', '18:00']]);
      await apiAssignCollaborator(lot.api, ending!.id, buffer!.id, { isLeader: true });
      await apiConfirmCollaborator(lot.api, ending!.id, buffer!.id);
      lot.note('Festa que termina às 16:00', `Cliente ${ending!.clientName} · ${brDate(ending!.eventDate)}, 13:00 às 16:00 · ${ending!.venue} · ${buffer!.name} confirmado`, { for: ['CE-04'] });
      lot.note('Festa que começa às 16:10', `Cliente ${starting!.clientName} · ${brDate(starting!.eventDate)}, 16:10 às 18:00 · ${starting!.venue} · sem equipe; tente escalar ${buffer!.name}`, { for: ['CE-04'] });
      await noteRoleUsers(lot, { for: [[], ['CE-01'], []] });
      noteCompany(lot, { for: ['CE-05', 'CE-06'] });
    },
  },
  {
    flow: '7.4',
    summary: '4 empresas próprias: a da escalação da semana (a Carla, única com "Pintura facial", o Bruno reservado por outro orçamento, 2 festas no fim de semana exigindo a habilidade com 2 vagas, 2 festas no mesmo horário no sábado seguinte com uma colaboradora confirmada numa delas, uma semana vazia e o login de Financeiro); uma segunda, com uma festa no mesmo sábado exigindo a habilidade, um colaborador sem ela e a validação de habilidade em "Bloqueia"; e uma terceira com colaboradores com endereço e uma festa com material reservado no local de saída, com as distâncias no simulador de mapas; e uma quarta com uma festa sem equipe, um colaborador com endereço e outro sem, e o simulador de mapas recusando as distâncias dessa festa.',
    run: async (lot) => {
      await noteWeekCompany(lot, 'semana74a', 'Empresa da escalação da semana', false, { for: ['CF-01', 'CF-02', 'CE-02', 'CF-03', 'CE-01', 'CE-04', 'CE-05', 'CE-06'] });
      await noteWeekCompany(lot, 'semana74b', 'Segunda empresa (habilidade que bloqueia)', true, { for: ['CE-06', 'CE-07'] });
      await noteChainCompany(lot, 'material74', 'Empresa do material a bordo', 'material', { for: ['CF-04'] });
      await noteChainCompany(lot, 'mapas74', 'Empresa dos mapas fora do ar', 'mapsDown', { for: ['CE-03'] });
      noteCompany(lot);
    },
  },
  {
    flow: '7.5',
    summary: '4 empresas próprias com as distâncias no simulador de mapas (uma com a Carla na festa A e as festas B, D e E a 20, 50 e 60 minutos, e o Bruno saindo de casa; outra igual, para mudar o intervalo mínimo; uma com material reservado e o Bruno que passa no local; uma com material que ninguém da equipe busca a tempo); na empresa do lote, 1 colaborador próprio do fluxo sem endereço e 2 com acesso ao Portal (um que declarou não poder no dia de uma festa, outro que nunca declarou), cada grupo com uma festa aceita sem equipe na empresa do lote.',
    run: async (lot) => {
      const date = lot.freeDay(dayPlus(33));
      const [noAddress] = await acceptedEventsAt(lot, [{ date, fixedDate: true }]);
      const [person] = randomPeople(lot.rng, lot.id, 1, 'semendereco75');
      const created = await lot.api.post('/api/collaborators', { data: { name: person!.name, role: 'Recreador', email: person!.email, phone: person!.phone } });
      await assertOk(created, 'criar colaborador sem endereço (massa 7.5)');
      lot.note(`Colaborador sem endereço: ${person!.name}`, 'ativo, sem endereço cadastrado', { for: ['CE-03'] });
      noteEvents(lot, `sem equipe; escale ${person!.name}`, [noAddress!], undefined, { for: [['CE-03']] });

      const [diego, ana] = await ownCollaborators(lot, 'disp75', [{ portal: true }, { portal: true }]);
      const [party] = await acceptedEvents(lot, 40, 1);
      const portal = await extraCompanyApi(diego!.login!);
      try {
        await portalDeclareUnavailable(portal, party!.eventDate, 'Compromisso de família (massa 7.5)');
      } finally {
        await portal.dispose();
      }
      lot.note(`Colaborador que declarou não poder: ${diego!.name} (o Diego)`, `declarou no Portal que não pode em ${brDate(party!.eventDate)} · Portal: ${diego!.login!.email} · Senha: ${diego!.login!.password}`, { for: ['CE-04'] });
      lot.note(`Colaboradora que nunca declarou: ${ana!.name} (a Ana)`, `nunca declarou disponibilidade · Portal: ${ana!.login!.email} · Senha: ${ana!.login!.password}`, { for: ['CE-04'] });
      noteEvents(lot, 'sem equipe; escale o Diego e a Ana', [party!], undefined, { for: [['CE-04']] });

      await noteChainCompany(lot, 'cadeia75a', 'Empresa da cadeia entre festas', 'chain', { for: ['CF-01', 'CF-02', 'CE-01', 'CE-06'] });
      await noteChainCompany(lot, 'cadeia75b', 'Empresa para o intervalo mínimo', 'chain', { for: ['CE-02'] });
      await noteChainCompany(lot, 'cadeia75c', 'Empresa do material a bordo', 'material', { for: ['CF-03'] });
      await noteChainCompany(lot, 'cadeia75d', 'Empresa do material sem portador', 'noCarrier', { for: ['CE-05'] });
    },
  },
  {
    flow: '7.6',
    summary: '8 empresas próprias, cada uma com 3 festas no sábado sem equipe (A às 13:00, B e D às 17:30, só a B exigindo "Pintura facial"), a Carla (única com a habilidade, com acesso ao Portal), o Bruno e o Diego: seis com a IA contratada e a escala ótima ligada (uma com o WhatsApp ligado e o Bruno com conversa aberta, uma com a IA respondendo erro nos próximos 10 pedidos, outra com o Bruno reservado por outro orçamento), uma com a IA contratada e o recurso desligado e uma em plano sem IA; e o login de Financeiro da empresa do lote.',
    run: async (lot) => {
      await noteProposalCompany(lot, 'prop76a', 'Empresa da proposta da semana', 'on', false, { for: ['CF-01', 'CF-02', 'CE-04'] }, true);
      await noteProposalCompany(lot, 'prop76h', 'Empresa para aplicar a proposta de novo', 'on', false, { for: ['CF-03'] });
      await noteProposalCompany(lot, 'prop76b', 'Empresa da IA fora do ar', 'on', false, { for: ['CE-03'] }, false, true);
      await noteProposalCompany(lot, 'prop76c', 'Empresa da semana que muda', 'on', false, { for: ['CE-05'] });
      await noteProposalCompany(lot, 'prop76d', 'Empresa com reserva pendente', 'on', true, { for: ['CE-06'] });
      await noteProposalCompany(lot, 'prop76e', 'Empresa do rascunho em duas abas', 'on', false, { for: ['CE-07'] });
      await noteProposalCompany(lot, 'prop76f', 'Empresa com o recurso desligado', 'off', false, { for: ['CE-02'] });
      await noteProposalCompany(lot, 'prop76g', 'Empresa sem IA no plano', 'none', false, { for: ['CE-01'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-08']] });
    },
  },
  {
    flow: '7.7',
    summary: '5 festas aceitas com pedido do cliente sobre a equipe: 2 no sábado, sem equipe (uma pede só mulheres e a Ana; a outra não quer o Pedro e pede quem saiba Libras), 1 no domingo, com a Ana líder e confirmada (só mulheres, a Ana pedida, o Pedro que o cliente não quer e a cor da roupa, que a equipe vê), 1 concluída e 1 cancelada; 5 colaboradores (Ana e Bia, gênero Feminino, a Bia com Libras; Carlos e Pedro, Masculino; Dani, "Não informado"), o acesso da Ana ao Portal e um usuário de cada perfil.',
    run: teamRequestParties,
  },
  {
    flow: '7.8',
    summary: '5 festas aceitas no mesmo fim de semana, para pedir a proposta da semana: 2 no sábado, sem equipe (de manhã, só mulheres e o Pedro que o cliente não quer; à tarde, a Ana pedida), e 3 no domingo, no mesmo horário (só homens, sem equipe; só mulheres, sem equipe; e uma sem pedido, já com a Ana, a Bia e a Dani); 5 colaboradores (Ana e Bia, gênero Feminino; Carlos e Pedro, Masculino; Dani, "Não informado"), a IA contratada e a "Escala ótima" ligada.',
    run: weekProposalParties,
  },
  {
    flow: '7.9',
    summary: 'os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), 6 colaboradores (dois Plenos, dois Júniores, um Júnior com valor próprio de R$ 60,00 e um sem nível e sem valor) e 7 festas agendadas de R$ 1.000,00, com 20 crianças e 3 pessoas na equipe: a 1 completa; a 2 com 2 escalados; a 3 com a pessoa sem valor; a 4 sem ninguém; a 5 fechada antes de existirem os níveis; a 6 sem estimativa congelada; a 7 é ação comunitária, sem cobrança.',
    run: noteTeamCostParties,
  },
];
