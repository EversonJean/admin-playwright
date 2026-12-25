import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { tenantDayPlus } from '../../helpers/rain-plan';
import {
  apiCreateEquipmentType,
  apiCreateEquipmentUnit,
  apiCreateRental,
  apiGetRentalPreparation,
  apiTransitionRental,
  inspectRentalBatch,
  INFLATABLE_STEPS,
  preparationChecks,
  completePreparationCheck,
  RentalStatus,
  setupReservedRental,
} from '../../helpers/rental-preparation';
import { assertOk, readJson } from '../../helpers/response';
import { acceptedEventsAt, clients, feature, ownCompany, reservedRentals, roleUsers, SeededEvent, SIGNUP_PLAN_CODE } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, noter, NotesFor } from '../lib/lot';
import { noteAccounts } from '../lib/notes';
import { brDate } from '../lib/random';
import { inOwnCompany, ownerLogin } from './06-events';

/** Três locações reservadas; com `events`, cada brinquedo vai para uma festa, no dia dela. */
export async function noteRentals(lot: Lot, events: SeededEvent[] = [], opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  (await reservedRentals(lot, events)).forEach((r, i) =>
    note(
      `Locação ${i + 1} (reservada)`,
      `${r.typeName} · patrimônio ${r.assetCode} · cliente ${r.clientName} · entrega em ${brDate(r.deliveryDate)}${events[i] ? ' · vinculada à festa do mesmo dia' : ' · avulsa'}`,
    ),
  );
}

/**
 * Etapa 566 — a massa da locação numa empresa própria por fluxo (o painel e a
 * lista contam todas as locações da empresa, e a do lote recebe as dos outros
 * fluxos): um tipo, uma unidade ou uma locação por cenário que consome o seu.
 */

interface Rec {
  label: string;
  detail: string;
}

/** Um tipo novo com `units` unidades; devolve o código do tipo (o POST não o devolve) e os patrimônios. */
async function typeWithUnits(own: Lot, name: string, units: number, steps = INFLATABLE_STEPS): Promise<{ id: string; name: string; code: string; units: Array<{ id: string; assetCode: string }> }> {
  const type = await apiCreateEquipmentType(own.api, { name, steps });
  const res = await own.api.get(`/api/equipment-types/${type.id}`);
  await assertOk(res, 'GET /api/equipment-types/{id} (massa 15)');
  const { code } = await readJson<{ code: string }>(res);
  const list: Array<{ id: string; assetCode: string }> = [];
  for (let i = 0; i < units; i++) list.push(await apiCreateEquipmentUnit(own.api, type.id));
  return { ...type, code, units: list };
}

/** Uma locação avulsa de uma unidade nova, sem itens de preparação, levada pelos status dados. */
async function rentalAt(own: Lot, typeName: string, day: number, clientIndex: number, statuses: RentalStatus[]) {
  const cs = await clients(own);
  const type = await typeWithUnits(own, typeName, 1, []);
  const deliveryDate = tenantDayPlus(day);
  const draft = await apiCreateRental(own.api, { clientId: cs[clientIndex % cs.length]!.id, deliveryDate, unitIds: [type.units[0]!.id] });
  await apiTransitionRental(own.api, draft.id, 'Reserved');
  for (const status of statuses) {
    if (status === 'Dispatched') await assertOk(await inspectRentalBatch(own.api, draft.id, { type: 'Outbound' }), 'inspeção de saída (massa 15)');
    if (status === 'Completed') await assertOk(await inspectRentalBatch(own.api, draft.id, { type: 'Inbound' }), 'inspeção de retorno (massa 15)');
    await apiTransitionRental(own.api, draft.id, status);
  }
  return {
    id: draft.id,
    number: draft.rentalNumber,
    line: `${draft.rentalNumber} · ${typeName} (${type.units[0]!.assetCode}) · cliente ${cs[clientIndex % cs.length]!.name} · entrega em ${brDate(deliveryDate)} · ${own.frontUrl}/app/rentals/${draft.id}`,
  };
}

/** 15.1 — tipos, unidades, uma reserva e uma manutenção em aberto, um por cenário. */
async function equipmentCompany(own: Lot): Promise<Record<string, Rec>> {
  await feature(own, 'feature_equipment_rental');
  const cs = await clients(own);
  const out: Record<string, Rec> = {};
  const units = (t: { units: Array<{ assetCode: string }> }): string => t.units.map((u) => u.assetCode).join(', ');

  const bed = await typeWithUnits(own, `Cama elástica ${own.id}`, 3);
  out.cf02 = { label: `Tipo ${bed.name}`, detail: `3 unidades disponíveis (${units(bed)}), patrimônios sem o nome do tipo · cliente para a locação: ${cs[0]!.name}` };

  const slide = await typeWithUnits(own, `Tobogã ${own.id}`, 1);
  out.cf03 = { label: `Tipo ${slide.name}`, detail: `1 unidade disponível (${units(slide)}), para parar em manutenção` };

  const castle = await typeWithUnits(own, `Castelo inflável ${own.id}`, 2);
  const delivery = tenantDayPlus(25);
  const draft = await apiCreateRental(own.api, { clientId: cs[1]!.id, deliveryDate: delivery, unitIds: [castle.units[0]!.id] });
  await apiTransitionRental(own.api, draft.id, 'Reserved');
  out.ce01 = {
    label: `Tipo ${castle.name} com uma unidade reservada`,
    detail: `${castle.units[0]!.assetCode} reservada pela ${draft.rentalNumber}: entrega em ${brDate(delivery)} às 10:00, retirada no mesmo dia às 20:00 · ${castle.units[1]!.assetCode} livre`,
  };

  const pool = await typeWithUnits(own, `Piscina de bolinhas ${own.id}`, 1);
  await assertOk(
    await own.api.post('/api/maintenance-records', {
      data: { equipmentUnitId: pool.units[0]!.id, type: 'Corrective', description: 'Rasgo na lona (massa de teste)', startDate: tenantDayPlus(-1), endDate: tenantDayPlus(30) },
    }),
    'POST /api/maintenance-records (massa 15.1)',
  );
  out.ce02 = { label: `Tipo ${pool.name} com a unidade em manutenção`, detail: `${units(pool)} com manutenção em aberto de ${brDate(tenantDayPlus(-1))} a ${brDate(tenantDayPlus(30))}` };

  const many = await typeWithUnits(own, `Pula-pula ${own.id}`, 3);
  out.ce04 = { label: `Tipo ${many.name}`, detail: `3 unidades disponíveis (${units(many)})` };

  const active = await typeWithUnits(own, `Gangorra ${own.id}`, 1);
  out.ce05 = { label: `Tipo ${active.name}`, detail: `1 unidade ativa (${units(active)})` };

  const coded = await typeWithUnits(own, `Escorregador ${own.id}`, 0);
  out.ce06 = { label: `Tipo ${coded.name}`, detail: `código ${coded.code}: use-o no tipo novo` };
  return out;
}

/** 15.2 — locações em cada etapa, um conjunto por cenário, e o Financeiro da empresa. */
async function rentalsCompany(own: Lot): Promise<Record<string, Rec>> {
  await feature(own, 'feature_equipment_rental');
  const out: Record<string, Rec> = {};
  const lines = async (prefix: string, firstDay: number): Promise<string[]> => {
    const list: string[] = [];
    for (let i = 0; i < 3; i++) list.push((await rentalAt(own, `${prefix} ${i + 1} ${own.id}`, firstDay + i * 9, i, [])).line);
    return list;
  };
  out.cf01 = { label: 'Locações do painel (reservadas)', detail: (await lines('Pula-pula do painel', 20)).join(' | ') };
  out.cf02 = { label: 'Locações da lista (reservadas)', detail: (await lines('Tobogã da lista', 50)).join(' | ') };
  out.cf03 = { label: 'Locação para levar até a conclusão (reservada)', detail: `${(await rentalAt(own, `Cama elástica ${own.id}`, 30, 0, [])).line} · sem item de preparação` };
  out.ce01 = { label: 'Locação pronta para sair (em preparação)', detail: `${(await rentalAt(own, `Castelo inflável ${own.id}`, 32, 1, ['Confirmed', 'Preparing'])).line} · sem inspeção de saída` };
  out.ce02 = {
    label: 'Locação retornada',
    detail: `${(await rentalAt(own, `Piscina de bolinhas ${own.id}`, 0, 2, ['Confirmed', 'Preparing', 'Dispatched', 'Delivered', 'InUse', 'Returned'])).line} · sem inspeção de retorno`,
  };
  out.ce03 = { label: 'Locação concluída', detail: (await rentalAt(own, `Gangorra ${own.id}`, 0, 0, ['Confirmed', 'Preparing', 'Dispatched', 'Delivered', 'InUse', 'Returned', 'Completed'])).line };
  out.ce05 = { label: 'Locação para o perfil de consulta (reservada)', detail: (await rentalAt(own, `Escorregador ${own.id}`, 34, 1, [])).line };
  out.ce06 = { label: 'Locação a cancelar (reservada)', detail: (await rentalAt(own, `Balanço ${own.id}`, 36, 2, [])).line };
  await roleUsers(own);
  return out;
}

/** 15.3 — festas com duas locações ligadas, cada uma com os passos de preparação do inflável (dois obrigatórios). */
async function preparationCompany(own: Lot): Promise<Record<string, Rec>> {
  await feature(own, 'feature_equipment_rental');
  const out: Record<string, Rec> = {};
  let n = 0;
  const steps = INFLATABLE_STEPS.map((s) => `"${s.title}"${s.isMandatory ? ' (obrigatório)' : ''}`).join(', ');

  const partyWithTwo = async (key: string, label: string, day: number): Promise<SeededEvent> => {
    const [party] = await acceptedEventsAt(own, [{ date: tenantDayPlus(day) }]);
    const numbers: string[] = [];
    for (const toy of ['Pula-pula', 'Tobogã inflável']) {
      const r = await setupReservedRental(own.api, own.company.tenantId, { eventId: party!.id, clientId: party!.clientId, deliveryDate: party!.eventDate, typeName: `${toy} ${own.id}-${++n}`, enableAddOn: false });
      numbers.push(`${r.rental.rentalNumber} (${own.frontUrl}/app/rentals/${r.rental.id}?tab=preparation)`);
    }
    out[key] = { label, detail: `${own.frontUrl}/app/events/${party!.id} · locações ${numbers.join(' e ')} · passos ${steps}, nenhum feito` };
    return party!;
  };
  await partyWithTwo('cf01', 'Festa da preparação pelo checklist', 20);
  await partyWithTwo('cf02', 'Festa da preparação a concluir', 24);
  await partyWithTwo('ce01', 'Festa do item sem caixa de marcar', 28);
  await partyWithTwo('ce02', 'Festa do perfil Financeiro', 32);
  await partyWithTwo('ce06', 'Festa do item com falha', 42);

  const single = async (key: string, label: string, day: number, statuses: RentalStatus[], note: string): Promise<void> => {
    const r = await setupReservedRental(own.api, own.company.tenantId, { deliveryDate: tenantDayPlus(day), typeName: `Cama elástica ${own.id}-${++n}`, enableAddOn: false });
    if (statuses.length) await apiTransitionRental(own.api, r.rental.id, ...statuses);
    out[key] = { label, detail: `${r.rental.rentalNumber} · ${own.frontUrl}/app/rentals/${r.rental.id}?tab=preparation · passos ${steps} · ${note}` };
  };
  await single('cf03', 'Locação para acrescentar um item', 36, [], 'reservada');
  await single('ce03', 'Locação em preparação com obrigatório pendente', 38, ['Confirmed', 'Preparing'], 'em preparação, nenhum passo feito');
  await single('ce04', 'Locação do "Não se aplica"', 40, [], 'reservada');

  // CE-05: a locação da festa já saiu (preparação feita e inspeção de saída).
  const [party] = await acceptedEventsAt(own, [{ date: tenantDayPlus(44) }]);
  const gone = await setupReservedRental(own.api, own.company.tenantId, { eventId: party!.id, clientId: party!.clientId, deliveryDate: party!.eventDate, typeName: `Castelo inflável ${own.id}`, enableAddOn: false });
  for (const check of preparationChecks(await apiGetRentalPreparation(own.api, gone.rental.id))) {
    await assertOk(await completePreparationCheck(own.api, gone.rental.id, check.id), 'marcar o passo da preparação (massa 15.3)');
  }
  await apiTransitionRental(own.api, gone.rental.id, 'Confirmed', 'Preparing');
  await assertOk(await inspectRentalBatch(own.api, gone.rental.id, { type: 'Outbound' }), 'inspeção de saída (massa 15.3)');
  await apiTransitionRental(own.api, gone.rental.id, 'Dispatched');
  out.ce05 = { label: 'Festa com a locação que já saiu', detail: `${own.frontUrl}/app/events/${party!.id} · ${gone.rental.rentalNumber} em trânsito: ${own.frontUrl}/app/rentals/${gone.rental.id}?tab=preparation` };
  await roleUsers(own);
  return out;
}

export const rentalSeeds: FlowSeed[] = [
  {
    flow: '15.1',
    summary: 'Uma empresa própria com o módulo de locação: 7 tipos de brinquedo, um por cenário (um com 3 unidades para a locação nova, um com a unidade reservada, um com a unidade em manutenção, um com 3 unidades para pedir 5…), e outra empresa própria sem o módulo.',
    run: async (lot) => {
      const main = await inOwnCompany(lot, 'f1', equipmentCompany);
      const r = main.result;
      lot.note(`Empresa da locação: ${main.company.name}`, `${ownerLogin(main.company)} · módulo de locação de equipamentos ligado`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-04', 'CE-05', 'CE-06'] });
      lot.note(r.cf02!.label, r.cf02!.detail, { for: ['CF-02'] });
      lot.note(r.cf03!.label, r.cf03!.detail, { for: ['CF-03'] });
      lot.note(r.ce01!.label, r.ce01!.detail, { for: ['CE-01'] });
      lot.note(r.ce02!.label, r.ce02!.detail, { for: ['CE-02'] });
      lot.note(r.ce04!.label, r.ce04!.detail, { for: ['CE-04'] });
      lot.note(r.ce05!.label, r.ce05!.detail, { for: ['CE-05'] });
      lot.note(r.ce06!.label, r.ce06!.detail, { for: ['CE-06'] });
      const off = await ownCompany(lot, 'semlocacao151');
      await off.api.dispose();
      noteAccounts(lot, 'Empresa sem o módulo de locação', [off.account], { for: [['CE-03']] });
    },
  },
  {
    flow: '15.2',
    summary: 'Uma empresa própria com o módulo de locação: 6 locações reservadas para o painel e a lista, uma para levar até a conclusão, uma em preparação, uma retornada, uma concluída, uma para o perfil de consulta e uma para cancelar, com o login de perfil Financeiro; e outra empresa própria com o módulo e nenhuma locação.',
    run: async (lot) => {
      const main = await inOwnCompany(lot, 'f2', rentalsCompany);
      const r = main.result;
      lot.note(`Empresa das locações: ${main.company.name}`, `${ownerLogin(main.company)} · o login "Perfil Financeiro" dela está em "Como entrar"`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-05', 'CE-06'] });
      lot.note(r.cf01!.label, r.cf01!.detail, { for: ['CF-01'] });
      lot.note(r.cf02!.label, r.cf02!.detail, { for: ['CF-02'] });
      lot.note(r.cf03!.label, r.cf03!.detail, { for: ['CF-03'] });
      lot.note(r.ce01!.label, r.ce01!.detail, { for: ['CE-01'] });
      lot.note(r.ce02!.label, r.ce02!.detail, { for: ['CE-02'] });
      lot.note(r.ce03!.label, r.ce03!.detail, { for: ['CE-03'] });
      lot.note(r.ce05!.label, r.ce05!.detail, { for: ['CE-05'] });
      lot.note(r.ce06!.label, r.ce06!.detail, { for: ['CE-06'] });
      const empty = await ownCompany(lot, 'semlocacoes152');
      await empty.api.dispose();
      enableFeatureFlagDirect(empty.account.tenantId, 'feature_equipment_rental');
      await apiChangeTenantPlanBySuperAdmin(empty.account.tenantId, SIGNUP_PLAN_CODE);
      noteAccounts(lot, 'Empresa com o módulo e nenhuma locação', [empty.account], { for: [['CE-04']] });
    },
  },
  {
    flow: '15.3',
    summary: 'Uma empresa própria com o módulo de locação: 5 festas com duas locações reservadas ligadas, cada locação com os passos de preparação do inflável (dois obrigatórios); 3 locações avulsas (uma em preparação) e uma festa com a locação que já saiu; o login de perfil Financeiro.',
    run: async (lot) => {
      const main = await inOwnCompany(lot, 'f3', preparationCompany);
      const r = main.result;
      lot.note(`Empresa da preparação: ${main.company.name}`, `${ownerLogin(main.company)} · o login "Perfil Financeiro" dela está em "Como entrar"`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-05', 'CE-06'] });
      lot.note(r.cf01!.label, r.cf01!.detail, { for: ['CF-01'] });
      lot.note(r.cf02!.label, r.cf02!.detail, { for: ['CF-02'] });
      lot.note(r.cf03!.label, r.cf03!.detail, { for: ['CF-03'] });
      lot.note(r.ce01!.label, r.ce01!.detail, { for: ['CE-01'] });
      lot.note(r.ce02!.label, r.ce02!.detail, { for: ['CE-02'] });
      lot.note(r.ce03!.label, r.ce03!.detail, { for: ['CE-03'] });
      lot.note(r.ce04!.label, r.ce04!.detail, { for: ['CE-04'] });
      lot.note(r.ce05!.label, r.ce05!.detail, { for: ['CE-05'] });
      lot.note(r.ce06!.label, r.ce06!.detail, { for: ['CE-06'] });
    },
  },
];
