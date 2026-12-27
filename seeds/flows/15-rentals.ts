import { createApiContext, createBearerApiContext, signupAndConfirm } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { apiCreateEquipmentUnitBatch, apiCreateRental } from '../../helpers/rental-preparation';
import { acceptedEvents, clients, feature, noteEvents, reservedRentals, SeededEvent } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, LOT_PASSWORD } from '../lib/lot';
import { noteClients, notePortalUsers, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomCompanyName, randomPeople } from '../lib/random';
import { completeRentalReturn, createReturnCheckType, ReturnProblem, takeRentalToUse } from '../lib/return-check';

/** Três locações reservadas; com `events`, cada brinquedo vai para uma festa, no dia dela. */
export async function noteRentals(lot: Lot, events: SeededEvent[] = []): Promise<void> {
  (await reservedRentals(lot, events)).forEach((r, i) =>
    lot.note(
      `Locação ${i + 1} (reservada)`,
      `${r.typeName} · patrimônio ${r.assetCode} · cliente ${r.clientName} · entrega em ${brDate(r.deliveryDate)}${events[i] ? ' · vinculada à festa do mesmo dia' : ' · avulsa'}`,
    ),
  );
}

/**
 * "Revisar unidade" (15.4, Etapa 393): sete pula-pulas de um tipo só e cinco
 * locações já concluídas, com a conferência da volta feita há 70, 30, 20, 10 e 5
 * dias. Cada unidade acaba num estado que o roteiro lê. Os passos são "só anotar"
 * (`NoteOnly`): "Abrir avaria" encheria a lista de avarias, e "Higienizar" travaria
 * a saída seguinte da mesma unidade.
 */
async function noteUnitsToReview(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  const cs = await clients(lot);
  const typeName = `Pula-pula da revisão ${lot.id}`;
  const [canvas, net] = ['Lona sem furo', 'Rede sem rasgo'];
  const typeId = await createReturnCheckType(lot, {
    name: typeName,
    code: 'RVO',
    category: 'Inflatable',
    stakes: 4,
    steps: [canvas, net].map((title) => ({
      title,
      category: 'Safety',
      isMandatory: true,
      requiresPhoto: false,
      failAction: 'NoteOnly',
    })),
  });
  const units = await apiCreateEquipmentUnitBatch(lot.api, { equipmentTypeId: typeId, quantity: 7, assetCodePrefix: 'RVO-' });
  const [same, mixed, two, old, toRetire, missing] = units.map((u) => u.id) as [string, string, string, string, string, string, string];
  const worn = (unitId: string, itemTitle = canvas!): ReturnProblem => ({ unitId, outcome: 'MinorWear', itemTitle });

  const returns: Array<{ daysAgo: number; unitIds: string[]; problems: ReturnProblem[] }> = [
    { daysAgo: 70, unitIds: [old], problems: [worn(old)] },
    {
      daysAgo: 30,
      unitIds: [same, mixed, two, old, toRetire, missing],
      problems: [same, mixed, two, old, toRetire, missing].map((id) => worn(id)),
    },
    {
      daysAgo: 20,
      unitIds: [same, mixed, two, old, toRetire, missing],
      problems: [
        ...[same, old, toRetire, missing].map((id) => worn(id)),
        { unitId: mixed, outcome: 'MissingParts', itemTitle: 'Estaca', missingQuantity: 2, notes: 'Ficaram enterradas no gramado' },
      ],
    },
    {
      daysAgo: 10,
      unitIds: [same, mixed, two, toRetire, missing],
      problems: [worn(mixed, net), ...[two, toRetire, missing].map((id) => worn(id))],
    },
    {
      daysAgo: 5,
      unitIds: [same, missing],
      problems: [worn(same), { unitId: missing, outcome: 'Lost', notes: 'Não estava na caminhonete' }],
    },
  ];
  for (const [i, { daysAgo, unitIds, problems }] of returns.entries()) {
    const day = dayPlus(-daysAgo);
    const client = cs[i % cs.length]!;
    const rental = await apiCreateRental(lot.api, { clientId: client.id, deliveryDate: day, unitIds });
    await takeRentalToUse(lot, rental.id);
    await completeRentalReturn(lot, rental.id, problems, daysAgo);
    lot.note(`Volta conferida em ${brDate(day)} (há ${daysAgo} dias)`, `${rental.rentalNumber} · ${unitIds.length} unidade(s) · cliente ${client.name}`);
  }

  lot.note('Tipo com conferência da volta', `${typeName} ("${canvas}", "${net}" e 4 estacas contadas na volta)`);
  [
    `"${canvas}" falhou 3 vezes, e uma volta sem problema: para revisar`,
    '3 problemas diferentes, um deles 2 estacas a menos: para revisar',
    '2 problemas e uma volta sem problema: sem selo',
    '3 problemas, o mais antigo há 70 dias: sem selo',
    `"${canvas}" falhou 3 vezes: para revisar, e para passar a "Inativa" no roteiro`,
    `"${canvas}" falhou 3 vezes e depois não voltou: extraviada`,
    'nunca passou pela conferência da volta',
  ].forEach((story, i) => lot.note(`Unidade ${units[i]!.assetCode}`, `${story} · ${lot.frontUrl}/app/rentals/equipment-units/${units[i]!.id}`));
}

/** Plano que o signup dá; reaplicado pelo painel depois do add-on por SQL (armadilha do `feature` em `seeds/CLAUDE.md`). */
const SIGNUP_PLAN_CODE = 'plan_professional';

/** Outra empresa, com a locação ligada e o onboarding concluído: a recusa que ela vê é a da unidade, não a do plano. */
async function noteOtherRentalCompany(lot: Lot): Promise<void> {
  const [owner] = randomPeople(lot.rng, lot.id, 1, 'locadora');
  const name = randomCompanyName(lot.rng, `${lot.id}-l`);
  const anon = await createApiContext();
  let signup;
  try {
    signup = await signupAndConfirm(anon, { companyName: name, adminName: owner!.name, adminEmail: owner!.email, adminPassword: LOT_PASSWORD });
  } finally {
    await anon.dispose();
  }
  const api = await createBearerApiContext(signup.accessToken);
  try {
    await apiCompleteOnboarding(api);
  } finally {
    await api.dispose();
  }
  enableFeatureFlagDirect(signup.tenantId, 'feature_equipment_rental');
  await apiChangeTenantPlanBySuperAdmin(signup.tenantId, SIGNUP_PLAN_CODE);
  lot.addLogin({ role: `Dono de OUTRA empresa: ${name}`, url: `${lot.frontUrl}/auth/login`, email: owner!.email, password: LOT_PASSWORD, note: 'com a locação de equipamentos, sem nenhuma unidade' });
  lot.note(`Outra empresa com a locação: ${name}`, `Login do dono: ${owner!.email} · Senha: ${LOT_PASSWORD}`);
}

export const rentalSeeds: FlowSeed[] = [
  {
    flow: '15.1',
    summary: '3 locações avulsas reservadas (com o add-on de locação ligado), cada uma de um brinquedo com patrimônio e checklist de preparação, para entregar, devolver e inspecionar.',
    run: async (lot) => noteRentals(lot),
  },
  {
    flow: '15.2',
    summary: '3 tipos de brinquedo com uma unidade cada e os mesmos três itens de preparação, 3 locações reservadas, 3 clientes para criar locação nova e um usuário de cada perfil (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteRentals(lot);
      await noteClients(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '15.3',
    summary: '3 festas aceitas, cada uma com uma locação reservada de brinquedo para o dia da festa: a preparação do brinquedo aparece na lista de materiais da festa.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 20);
      noteEvents(lot, 'aceita, com brinquedo', events);
      await noteRentals(lot, events);
    },
  },
  {
    flow: '15.4',
    summary: '7 unidades de um pula-pula com voltas já conferidas: 3 para revisar (duas com o mesmo problema três vezes, uma com três problemas diferentes), 1 extraviada, 1 com dois problemas, 1 com um problema antigo, de 70 dias, e 1 que nunca saiu para uma locação; um usuário de cada perfil, os acessos ao Portal e o dono de outra empresa, também com a locação.',
    run: async (lot) => {
      await noteUnitsToReview(lot);
      await noteRoleUsers(lot);
      await notePortalUsers(lot);
      await noteOtherRentalCompany(lot);
    },
  },
];
