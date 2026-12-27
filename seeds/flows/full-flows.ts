import {
  apiCreateEquipmentType,
  apiCreateEquipmentUnit,
  apiCreateEquipmentUnitBatch,
  apiCreateRental,
  apiCreateVehicle,
  apiTransitionRental,
  inspectRentalBatch,
  putRentalLogistics,
  scheduleRentalPreparation,
} from '../../helpers/rental-preparation';
import {
  apiCreateActivity,
  apiCreateProduct,
  apiSetAiFeature,
  apiSetSettingParameter,
  PreparationStepInput,
} from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiStartEvent,
  createPublicApiContext,
} from '../../helpers/api-event-flow';
import { apiCancelEvent } from '../../helpers/event-history';
import { tenantDayPlus } from '../../helpers/rain-plan';
import {
  apiAcceptRentalTermByLink,
  apiIssueRentalHandoverTerm,
  apiPutRentalTermTemplate,
  rentalTermPublicUrl,
} from '../../helpers/rental-handover-term';
import { assertOk } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  acceptedEventsAt,
  clients,
  communityEvents,
  draftBudgets,
  equipmentBudgets,
  expenses,
  feature,
  multiDaySentBudgets,
  noteBudgets,
  noteEvents,
  paidEvents,
  portalUsers,
  rainParties,
  RECORDS_PER_FLOW,
  rentalsWithReturnCleaning,
  sentBudgets,
  splitInThree,
} from '../lib/builders';
import {
  CHECKOUT_AI_SUGGESTIONS,
  CHECKOUT_MANDATORY_ITEM,
  fullFlowCheckoutParties,
  PORTAL_CHECKOUT_RULE_TITLE,
} from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import {
  noteActivities,
  noteClients,
  noteCollaborators,
  noteCompany,
  noteLeads,
  notePackages,
  notePortalUsers,
  noteRoleUsers,
} from '../lib/notes';
import { brDate, dayPlus, randomCnpj } from '../lib/random';
import { createReturnCheckProduct, createReturnCheckType, takeRentalToUse } from '../lib/return-check';
import { noteDateReviewEvents } from './12-dashboard';
import { noteChecklistWithPortal } from './13-portal';
import { noteRentals } from './15-rentals';

/**
 * Fluxos completos (`tests/fluxos-completos/NN-*.spec.ts`): cada um encadeia
 * várias áreas, então a massa é o PONTO DE PARTIDA do roteiro, três vezes.
 */

const money = (value: number) => `R$ ${value.toFixed(2).replace('.', ',')}`;

async function noteSent(lot: Lot): Promise<void> {
  noteBudgets(lot, 'enviado', await sentBudgets(lot));
}

async function noteInstallments(lot: Lot): Promise<void> {
  const events = await acceptedEvents(lot);
  for (const e of events) await splitInThree(lot, e);
  noteEvents(lot, 'com 3 parcelas em aberto', events, (e) => `total ${money(e.total)} · vencimentos em 3, 7 e 10 dias`);
}

async function notePaid(lot: Lot): Promise<void> {
  (await paidEvents(lot)).forEach((e, i) => lot.note(`Festa ${i + 1} (quitada)`, `Cliente ${e.clientName} · pago ${money(e.total)} por Pix`));
}

/** Três festas aceitas, cada uma com um brinquedo reservado para o dia. */
async function noteEventRentals(lot: Lot): Promise<void> {
  const events = await acceptedEvents(lot, 20);
  noteEvents(lot, 'aceita, com brinquedo', events);
  await noteRentals(lot, events);
}

async function noteMonthExpenses(lot: Lot): Promise<void> {
  const events = await acceptedEvents(lot);
  const lines = await expenses(lot, events);
  noteEvents(lot, 'com despesa', events, (_, i) => lines[i]!);
  lot.note('Despesas da empresa', '3 lançadas hoje: Transporte R$ 100,00, Lanche R$ 150,00 e Material R$ 200,00');
}

/** Passos do tipo da FC-22 (Etapa 328): o primeiro exige foto. */
const PHOTO_PROOF_STEPS: PreparationStepInput[] = [
  { title: 'Fotografar a lona inteira', category: 'Safety', isMandatory: true, requiresPhoto: true },
  { title: 'Higienizar a lona', category: 'Cleaning', isMandatory: true },
];

/**
 * Fotos como prova (FC-22, Etapa 328), três vezes:
 * - uma locação RESERVADA de um tipo cujo passo "Fotografar a lona inteira"
 *   exige foto, com a data da manutenção marcada para amanhã e um colaborador
 *   com acesso ao Portal como responsável (cada locação, um colaborador);
 * - uma locação EM USO de outro tipo, sem passo de preparação, já com a
 *   inspeção de saída: a volta com dano é registrada no teste.
 */
async function notePhotoProofRentals(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  const [cs, team] = [await clients(lot), await portalUsers(lot)];
  const castleName = `Castelo inflável ${lot.id}`;
  const bedName = `Cama elástica ${lot.id}`;
  const castle = await apiCreateEquipmentType(lot.api, { name: castleName, steps: PHOTO_PROOF_STEPS });
  const bed = await apiCreateEquipmentType(lot.api, { name: bedName });
  lot.note('Tipo com foto exigida', `${castleName} · passo "Fotografar a lona inteira" com "Exige foto" e "Higienizar a lona"`);
  lot.note('Tipo sem preparação', `${bedName} · para a volta com dano`);
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const responsible = team[i % team.length]!;
    const castleUnit = await apiCreateEquipmentUnit(lot.api, castle.id);
    const prepDate = dayPlus(10 + i * 5);
    const prep = await apiCreateRental(lot.api, { clientId: cs[i]!.id, deliveryDate: prepDate, unitIds: [castleUnit.id] });
    await apiTransitionRental(lot.api, prep.id, 'Reserved');
    await assertOk(
      await scheduleRentalPreparation(lot.api, prep.id, { date: dayPlus(1), responsibleCollaboratorId: responsible.collaboratorId }),
      'data da preparação',
    );
    lot.note(
      `Locação ${i + 1} para preparar (reservada)`,
      `${prep.rentalNumber} · ${castleName} · patrimônio ${castleUnit.assetCode} · cliente ${cs[i]!.name} · entrega em ${brDate(prepDate)} · responsável ${responsible.name} (Portal)`,
    );

    const bedUnit = await apiCreateEquipmentUnit(lot.api, bed.id);
    const useDate = dayPlus(2 + i * 7);
    const inUse = await apiCreateRental(lot.api, { clientId: cs[i]!.id, deliveryDate: useDate, unitIds: [bedUnit.id] });
    await apiTransitionRental(lot.api, inUse.id, 'Reserved', 'Confirmed', 'Preparing');
    await assertOk(await inspectRentalBatch(lot.api, inUse.id, { type: 'Outbound' }), 'inspeção de saída');
    await apiTransitionRental(lot.api, inUse.id, 'Dispatched', 'Delivered', 'InUse');
    lot.note(
      `Locação ${i + 1} para a volta com dano (em uso)`,
      `${inUse.rentalNumber} · ${bedName} · patrimônio ${bedUnit.assetCode} · cliente ${cs[i]!.name} · entrega em ${brDate(useDate)}`,
    );
  }
}

/**
 * Passos do tipo da FC-23 (Etapa 329): um "antes de sair do depósito",
 * opcional (a preparação existe e não segura a saída), e quatro "na montagem,
 * no local", o primeiro com foto exigida.
 */
const ON_SITE_SETUP_STEPS: PreparationStepInput[] = [
  { title: 'Higienizar a lona', category: 'Cleaning', isMandatory: false },
  { title: 'Ancorar com estacas ou sacos de areia', category: 'Safety', isMandatory: true, requiresPhoto: true, stage: 'OnSite' },
  { title: 'Soprador em piso seco, com extensão aterrada', category: 'Safety', isMandatory: true, stage: 'OnSite' },
  { title: 'Área livre de 2 m em volta', category: 'Safety', isMandatory: true, stage: 'OnSite' },
  { title: 'Explicar as regras e o limite de crianças ao responsável', category: 'Safety', isMandatory: false, stage: 'OnSite' },
];

/**
 * Montagem no local (FC-23, Etapa 329), três vezes: uma festa aceita para hoje
 * (o Portal só mostra a entrega de ontem a amanhã) com uma locação EM
 * PREPARAÇÃO de um castelo inflável com passos do local, já com a inspeção de
 * saída e o transporte planejado: na entrega, um colaborador com Portal como
 * motorista; na retirada, o colaborador da locação seguinte (que não é da
 * entrega desta). A saída ("Em trânsito") é o primeiro passo do roteiro.
 */
async function noteOnSiteSetupRentals(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  const team = await portalUsers(lot);
  const day = dayPlus(0);
  const events = await acceptedEventsAt(
    lot,
    ['09:00', '13:00', '17:00'].map((startTime, i) => ({
      date: day,
      startTime,
      endTime: `${String(11 + i * 4).padStart(2, '0')}:00`,
      fixedDate: true,
    })),
  );
  const castleName = `Castelo inflável ${lot.id}`;
  const castle = await apiCreateEquipmentType(lot.api, { name: castleName, steps: ON_SITE_SETUP_STEPS });
  const vehicle = await apiCreateVehicle(lot.api, { name: `Fiorino ${lot.id}` });
  lot.note(
    'Tipo com montagem no local',
    `${castleName} · "Antes de sair do depósito": Higienizar a lona (opcional) · "Na montagem, no local": Ancorar com estacas ou sacos de areia (obrigatório, exige foto), Soprador em piso seco, com extensão aterrada (obrigatório), Área livre de 2 m em volta (obrigatório), Explicar as regras e o limite de crianças ao responsável (opcional)`,
  );
  lot.note('Veículo', vehicle.name);
  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const event = events[i]!;
    const driver = team[i % team.length]!;
    const pickup = team[(i + 1) % team.length]!;
    const unit = await apiCreateEquipmentUnit(lot.api, castle.id);
    const rental = await apiCreateRental(lot.api, {
      clientId: event.clientId,
      eventId: event.id,
      deliveryDate: event.eventDate,
      unitIds: [unit.id],
    });
    await apiTransitionRental(lot.api, rental.id, 'Reserved', 'Confirmed', 'Preparing');
    await assertOk(await inspectRentalBatch(lot.api, rental.id, { type: 'Outbound' }), 'inspeção de saída');
    await assertOk(
      await putRentalLogistics(lot.api, rental.id, [
        { kind: 'Delivery', vehicleId: vehicle.id, departureDate: event.eventDate, departureTime: '07:00:00', loadingMinutes: 30, crew: [{ collaboratorId: driver.collaboratorId, isDriver: true }] },
        { kind: 'Pickup', vehicleId: vehicle.id, departureDate: event.eventDate, departureTime: '18:30:00', loadingMinutes: 15, crew: [{ collaboratorId: pickup.collaboratorId, isDriver: true }] },
      ]),
      'transporte da locação',
    );
    lot.note(
      `Locação ${i + 1} para sair (em preparação)`,
      `${rental.rentalNumber} · ${castleName} · patrimônio ${unit.assetCode} · festa de ${event.clientName} em ${brDate(event.eventDate)} · entrega às 10:00 · motorista da entrega: ${driver.name} (Portal) · retirada: ${pickup.name}`,
    );
  }
}

/** Modelo do termo de entrega da FC-24 (Etapa 330): só variáveis do catálogo do back. */
const HANDOVER_TERM_TEMPLATE = {
  title: 'Termo de entrega dos brinquedos',
  body:
    'Locação {locacao.numero} · uso em {festa.data}\n\n' +
    'Eu, {cliente.nome}, recebo da {empresa.nome} os brinquedos abaixo, no endereço {entrega.endereco}:\n{itens}\n\n' +
    'Regras de uso:\n{regras}\n\n' +
    'Caução: {caucao}\n\n' +
    'Respondo por dano que não seja desgaste natural e aviso a empresa de qualquer defeito assim que o perceber.',
};

const HANDOVER_TERM_USAGE_RULES =
  'Só com monitor presente. No máximo 8 crianças por vez, de 3 a 10 anos. Sem calçados, comida ou bebida dentro do brinquedo.';

/**
 * Termo de entrega (FC-24, Etapa 330), três vezes, com o modelo do termo da
 * empresa gravado e um castelo inflável com "Regras de uso" e caução:
 * - uma locação CONFIRMADA com o termo gerado e aguardando o aceite (o link do
 *   cliente vai no arquivo do lote);
 * - uma locação CONFIRMADA com o termo já aceito pelo link, com nome e CPF;
 * - uma locação RESERVADA, fora da janela em que o termo pode ser gerado;
 * - uma locação EM TRÂNSITO para hoje (o Portal só mostra a entrega de ontem a
 *   amanhã), com a inspeção de saída, um colaborador com Portal como motorista
 *   da entrega e o termo aguardando o aceite: o "Cliente aceitar agora". A
 *   terceira fica sem termo, para o Portal pedir o termo ao escritório.
 */
async function noteHandoverTermRentals(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  const [cs, team] = [await clients(lot), await portalUsers(lot)];
  await apiPutRentalTermTemplate(lot.api, HANDOVER_TERM_TEMPLATE);
  lot.note('Modelo do termo', `"${HANDOVER_TERM_TEMPLATE.title}", gravado pela empresa (Equipamentos → painel → "Termo de entrega")`);
  const castleName = `Castelo inflável ${lot.id}`;
  const castle = await apiCreateEquipmentType(lot.api, { name: castleName, depositAmount: 300, usageRules: HANDOVER_TERM_USAGE_RULES });
  lot.note('Tipo com regras de uso', `${castleName} · caução de R$ 300,00 · "Regras de uso": ${HANDOVER_TERM_USAGE_RULES}`);
  // Nome diferente do veículo da FC-23: carregadas juntas, as duas caem na mesma
  // empresa, e o nome do veículo é único (409 Vehicle.NameAlreadyExists).
  const vehicle = await apiCreateVehicle(lot.api, { name: `Kombi ${lot.id}` });
  lot.note('Veículo', vehicle.name);
  const today = dayPlus(0);
  const publicApi = await createPublicApiContext();
  try {
    for (let i = 0; i < RECORDS_PER_FLOW; i++) {
      const client = cs[i]!;

      const linkUnit = await apiCreateEquipmentUnit(lot.api, castle.id);
      const linkDate = dayPlus(4 + i * 3);
      const linkRental = await apiCreateRental(lot.api, { clientId: client.id, deliveryDate: linkDate, unitIds: [linkUnit.id] });
      await apiTransitionRental(lot.api, linkRental.id, 'Reserved', 'Confirmed');
      const linkTerm = await apiIssueRentalHandoverTerm(lot.api, linkRental.id);
      lot.note(
        `Locação ${i + 1} com o termo aguardando o aceite (confirmada)`,
        `${linkRental.rentalNumber} · ${castleName} · patrimônio ${linkUnit.assetCode} · cliente ${client.name} · entrega em ${brDate(linkDate)} · link do cliente: ${rentalTermPublicUrl(lot.frontUrl, linkTerm.publicToken!)}`,
      );

      const acceptedUnit = await apiCreateEquipmentUnit(lot.api, castle.id);
      const acceptedDate = dayPlus(5 + i * 3);
      const acceptedRental = await apiCreateRental(lot.api, { clientId: client.id, deliveryDate: acceptedDate, unitIds: [acceptedUnit.id] });
      await apiTransitionRental(lot.api, acceptedRental.id, 'Reserved', 'Confirmed');
      const acceptedTerm = await apiIssueRentalHandoverTerm(lot.api, acceptedRental.id);
      await apiAcceptRentalTermByLink(publicApi, acceptedTerm.publicToken!, {
        name: client.name,
        document: client.cpf,
        textSha256: acceptedTerm.textSha256,
      });
      lot.note(
        `Locação ${i + 1} com o termo aceito (confirmada)`,
        `${acceptedRental.rentalNumber} · ${castleName} · patrimônio ${acceptedUnit.assetCode} · cliente ${client.name} · entrega em ${brDate(acceptedDate)} · aceito pelo link por ${client.name}, com CPF`,
      );

      const reservedUnit = await apiCreateEquipmentUnit(lot.api, castle.id);
      const reservedDate = dayPlus(6 + i * 3);
      const reservedRental = await apiCreateRental(lot.api, { clientId: client.id, deliveryDate: reservedDate, unitIds: [reservedUnit.id] });
      await apiTransitionRental(lot.api, reservedRental.id, 'Reserved');
      lot.note(
        `Locação ${i + 1} reservada (o termo ainda não pode ser gerado)`,
        `${reservedRental.rentalNumber} · ${castleName} · patrimônio ${reservedUnit.assetCode} · cliente ${client.name} · entrega em ${brDate(reservedDate)}`,
      );

      const driver = team[i % team.length]!;
      const onSiteUnit = await apiCreateEquipmentUnit(lot.api, castle.id);
      const onSiteRental = await apiCreateRental(lot.api, { clientId: client.id, deliveryDate: today, unitIds: [onSiteUnit.id] });
      await apiTransitionRental(lot.api, onSiteRental.id, 'Reserved', 'Confirmed', 'Preparing');
      await assertOk(await inspectRentalBatch(lot.api, onSiteRental.id, { type: 'Outbound' }), 'inspeção de saída');
      await assertOk(
        await putRentalLogistics(lot.api, onSiteRental.id, [
          { kind: 'Delivery', vehicleId: vehicle.id, departureDate: today, departureTime: '07:00:00', loadingMinutes: 30, crew: [{ collaboratorId: driver.collaboratorId, isDriver: true }] },
        ]),
        'transporte da locação',
      );
      await apiTransitionRental(lot.api, onSiteRental.id, 'Dispatched');
      // A última fica sem termo: o Portal pede "Peça ao escritório para gerar o termo".
      const withTerm = i < RECORDS_PER_FLOW - 1;
      if (withTerm) await apiIssueRentalHandoverTerm(lot.api, onSiteRental.id);
      lot.note(
        `Locação ${i + 1} para aceitar no local (em trânsito)`,
        `${onSiteRental.rentalNumber} · ${castleName} · patrimônio ${onSiteUnit.assetCode} · cliente ${client.name} · entrega hoje (${brDate(today)}) às 10:00 · motorista da entrega: ${driver.name} (Portal) · ${withTerm ? 'termo aguardando o aceite' : 'sem termo gerado'}`,
      );
    }
  } finally {
    await publicApi.dispose();
  }
}

/**
 * Conferência da volta da locação (FC-43, Etapa 388), três vezes:
 * - uma locação EM USO com 20 cadeirinhas e um pula-pula, os dois tipos com
 *   passos "Ao guardar" e o pula-pula com 8 estacas contadas na volta;
 * - a PRÓXIMA locação, RESERVADA 3 dias depois, com a primeira cadeirinha e o
 *   pula-pula da anterior (as unidades que o roteiro perde na volta);
 * - uma locação EM USO de um tipo sem nada a conferir na volta.
 * Sobram 3 cadeirinhas e um pula-pula livres, para a troca.
 */
async function noteReturnCheckRentals(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  const cs = await clients(lot);
  const chairName = `Cadeirinha infantil ${lot.id}`;
  const bouncerName = `Pula-pula ${lot.id}`;
  const speakerName = `Caixa de som ${lot.id}`;
  const chairType = await createReturnCheckType(lot, {
    name: chairName,
    code: 'CVO',
    category: 'Furniture',
    steps: [
      { title: 'Assento e encosto sem rachadura', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' },
      { title: 'Limpa antes de empilhar', category: 'Cleaning', isMandatory: false, requiresPhoto: false, failAction: 'RequireCleaning' },
    ],
  });
  const bouncerType = await createReturnCheckType(lot, {
    name: bouncerName,
    code: 'PVO',
    category: 'Inflatable',
    stakes: 8,
    steps: [
      { title: 'Lona seca antes de dobrar', category: 'Cleaning', isMandatory: true, requiresPhoto: false, failAction: 'RequireCleaning' },
      { title: 'Fotografar a lona aberta', category: 'Safety', isMandatory: true, requiresPhoto: true, failAction: 'OpenDamage' },
    ],
  });
  const speakerType = (await apiCreateEquipmentType(lot.api, { name: speakerName })).id;
  lot.note(
    'Tipos com conferência da volta',
    `${chairName} ("Assento e encosto sem rachadura", obrigatório, e "Limpa antes de empilhar") · ${bouncerName} ("Lona seca antes de dobrar", "Fotografar a lona aberta", que exige foto, e 8 estacas contadas na volta)`,
  );
  lot.note('Tipo sem nada a conferir na volta', speakerName);

  const perRental = 20;
  const chairs = await apiCreateEquipmentUnitBatch(lot.api, {
    equipmentTypeId: chairType,
    quantity: perRental * RECORDS_PER_FLOW + 3,
    assetCodePrefix: 'CVO-',
  });
  const bouncers = await apiCreateEquipmentUnitBatch(lot.api, {
    equipmentTypeId: bouncerType,
    quantity: RECORDS_PER_FLOW + 1,
    assetCodePrefix: 'PVO-',
  });
  lot.note(
    'Unidades livres para a troca',
    [...chairs.slice(perRental * RECORDS_PER_FLOW), ...bouncers.slice(RECORDS_PER_FLOW)].map((u) => u.assetCode).join(', '),
  );

  for (let i = 0; i < RECORDS_PER_FLOW; i++) {
    const client = cs[i]!;
    const mine = chairs.slice(i * perRental, (i + 1) * perRental);
    const bouncer = bouncers[i]!;
    const useDate = dayPlus(2 + i * 7);
    const inUse = await apiCreateRental(lot.api, {
      clientId: client.id,
      deliveryDate: useDate,
      unitIds: [...mine.map((u) => u.id), bouncer.id],
    });
    await takeRentalToUse(lot, inUse.id);
    lot.note(
      `Locação ${i + 1} para a volta (em uso)`,
      `${inUse.rentalNumber} · 20 cadeirinhas (${mine[0]!.assetCode} a ${mine[perRental - 1]!.assetCode}) e o pula-pula ${bouncer.assetCode} · cliente ${client.name} · entrega em ${brDate(useDate)}`,
    );

    const nextDate = dayPlus(5 + i * 7);
    const next = await apiCreateRental(lot.api, {
      clientId: cs[(i + 1) % cs.length]!.id,
      deliveryDate: nextDate,
      unitIds: [mine[0]!.id, bouncer.id],
    });
    await apiTransitionRental(lot.api, next.id, 'Reserved');
    lot.note(
      `Próxima locação ${i + 1} (reservada)`,
      `${next.rentalNumber} · cadeirinha ${mine[0]!.assetCode} e pula-pula ${bouncer.assetCode}, os mesmos da Locação ${i + 1} · entrega em ${brDate(nextDate)}`,
    );

    const speaker = await apiCreateEquipmentUnit(lot.api, speakerType);
    const plain = await apiCreateRental(lot.api, { clientId: client.id, deliveryDate: useDate, unitIds: [speaker.id] });
    await takeRentalToUse(lot, plain.id);
    lot.note(
      `Locação ${i + 1} sem nada a conferir (em uso)`,
      `${plain.rentalNumber} · ${speakerName} · patrimônio ${speaker.assetCode} · cliente ${client.name}`,
    );
  }
}

/**
 * Conferência da volta do material da recreação (FC-44, Etapa 389). As quatro
 * festas são de HOJE, com os mesmos três produtos:
 * - fantasia: 12 un, com lançamento no estoque;
 * - túnel: sem quantidade na lista, com lançamento no estoque;
 * - tapete: 6 m, fora do material das atividades, sem lançamento no estoque.
 *
 * [NOTA] O vínculo "só checklist" entra na lista SEM quantidade; as 12 fantasias
 * vêm de um item acrescentado do mesmo produto, que a conferência soma.
 *
 * [NOTA] O atraso vai a 720 min (Etapa 390): com os 60 do padrão, a festa que já
 * acabou abriria a conferência sozinha antes de o roteiro clicar em "Iniciar".
 */
async function noteReturnCheckParties(lot: Lot): Promise<void> {
  await feature(lot, 'feature_stock');
  await apiSetSettingParameter(lot.api, 'EVENT_RETURN_CHECK_LAG_MINUTES', 720);
  const cs = await clients(lot);
  const leaders = await portalUsers(lot);
  const costumeName = `Fantasia de pirata ${lot.id}`;
  const tunnelName = `Túnel de tecido ${lot.id}`;
  const matName = `Tapete de EVA ${lot.id}`;
  const ballName = `Bola de vinil ${lot.id}`;
  const costume = await createReturnCheckProduct(lot, {
    name: costumeName,
    unit: 'un',
    unitCost: 25,
    stock: 40,
    steps: [
      { title: 'Costura e botões inteiros', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' },
      { title: 'Lavar antes de guardar', category: 'Cleaning', isMandatory: false, requiresPhoto: false, failAction: 'RequireCleaning' },
    ],
  });
  const tunnel = await createReturnCheckProduct(lot, {
    name: tunnelName,
    unit: 'un',
    unitCost: 80,
    stock: 10,
    steps: [{ title: 'Tecido sem rasgo', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
  });
  const mat = await createReturnCheckProduct(lot, {
    name: matName,
    unit: 'm',
    unitCost: 30,
    steps: [{ title: 'Seco antes de enrolar', category: 'Cleaning', isMandatory: true, requiresPhoto: false, failAction: 'RequireCleaning' }],
  });
  const ball = await createReturnCheckProduct(lot, { name: ballName, unit: 'un', unitCost: 5, steps: [] });
  lot.note(
    'Produtos com conferência da volta',
    `${costumeName} (12 un por festa; "Costura e botões inteiros", obrigatório, e "Lavar antes de guardar") · ${tunnelName} (sem quantidade na lista; "Tecido sem rasgo", obrigatório) · ${matName} (6 m por festa, sem lançamento no estoque; "Seco antes de enrolar", obrigatório)`,
  );
  lot.note('Produto reutilizável sem nada a conferir na volta', ballName);

  const pirates = await apiCreateActivity(lot.api, {
    name: `Caça ao tesouro pirata ${lot.id}`,
    activityProducts: [costume, tunnel].map((productId) => ({ productId, qtyPerChild: 1, isChecklistOnly: true })),
  });
  const games = await apiCreateActivity(lot.api, {
    name: `Jogos com bola ${lot.id}`,
    activityProducts: [{ productId: ball, qtyPerChild: 1, isChecklistOnly: true }],
  });

  const party = async (label: string, day: number, hour: number, activityId: string): Promise<string> => {
    const client = cs[hour % cs.length]!;
    const start = String(hour).padStart(2, '0');
    const end = String(hour + 2).padStart(2, '0');
    const { eventId } = await setupAcceptedEvent(lot.api, {
      clientId: client.id,
      activityIds: [activityId],
      budget: {
        eventDate: tenantDayPlus(day),
        startTime: `${start}:00`,
        endTime: `${end}:00`,
        childrenCount: 12,
        eventLocation: `Salão ${label} ${lot.id}`,
      },
    });
    if (activityId === pirates.id) {
      for (const extra of [
        { title: costumeName, quantity: 12, unit: 'un', productId: costume },
        { title: matName, quantity: 6, unit: 'm', productId: mat },
      ]) {
        await assertOk(
          await lot.api.post(`/api/events/${eventId}/material-checklist/items`, { data: { activityId, ...extra } }),
          'item extra do material',
        );
      }
    }
    return eventId;
  };
  // leaders[0] já lidera a festa do fluxo 6.29 no mesmo horário (Schedule.H1); as festas 1 e 3 não se cruzam.
  const leaderOf = (i: number) => leaders[i === 1 ? 1 : 2]!;
  const describe = (label: string, day: number, hour: number, i: number, detail: string): string =>
    `Salão ${label} ${lot.id} · cliente ${cs[hour % cs.length]!.name} · ${brDate(tenantDayPlus(day))} às ${String(hour).padStart(2, '0')}:00${i < 0 ? '' : ` · líder ${leaderOf(i).name}`} · ${detail}`;

  for (const [i, status] of (['em andamento', 'encerrada', 'encerrada'] as const).entries()) {
    const label = `Festa ${i + 1}`;
    const hour = 8 + i * 3;
    const leader = leaderOf(i);
    const eventId = await party(label, 0, hour, pirates.id);
    await apiAssignCollaborator(lot.api, eventId, leader.collaboratorId, {
      isLeader: true,
      overrideReason: 'Massa da conferência da volta',
    });
    await apiConfirmCollaborator(lot.api, eventId, leader.collaboratorId);
    await apiStartEvent(lot.api, eventId);
    if (status === 'encerrada') await apiCompleteEvent(lot.api, eventId);
    lot.note(`${label} (hoje, ${status})`, describe(label, 0, hour, i, 'conferência por iniciar'));
  }
  await party('Festa 4', 0, 17, pirates.id);
  lot.note('Festa 4 (hoje, agendada)', describe('Festa 4', 0, 17, -1, 'para remarcar e cancelar'));
  await party('Festa sem conferência', 0, 19, games.id);
  lot.note('Festa sem nada a conferir (hoje, agendada)', describe('Festa sem conferência', 0, 19, -1, `só ${ballName}`));
  await party('Festa futura', 5, 14, pirates.id);
  lot.note('Festa futura (agendada)', describe('Festa futura', 5, 14, -1, 'a conferência ainda não abre'));
}

/** FC-38: o checkout da festa, do Portal à revisão do gestor e à Voz do cliente. */
async function noteFullFlowCheckout(lot: Lot): Promise<void> {
  await noteRoleUsers(lot);
  const { today, withAi, next } = await fullFlowCheckoutParties(lot);
  const suggestions = CHECKOUT_AI_SUGGESTIONS.map((s) => `"${s.title}"`).join(', ');
  today.parties.forEach((e, i) =>
    lot.note(
      `Festa ${i + 1} de hoje (Portal)`,
      `Cliente ${e.clientName} · ${e.venue} · ${today.lines[i]} · ${
        e.id === withAi.id ? `3 sugestões da IA no card "Checkout da festa": ${suggestions}` : 'card "Checkout da festa" ainda não aberto'
      }`,
    ),
  );
  lot.note(
    'Próxima festa (checkout não aberto)',
    `Cliente ${next.clientName} · ${brDate(next.eventDate)} · ${next.venue} · abra a aba "Checkout" só depois da revisão: o item levado ao modelo aparece nela`,
  );
  lot.note('Checkout da festa', `ligado · seis itens sugeridos + "${CHECKOUT_MANDATORY_ITEM}" (obrigatório) · regra "${PORTAL_CHECKOUT_RULE_TITLE}" no tobogã locado`);
  lot.note('Voz do cliente', 'ligada em Configurações → Central de IA; menu "Voz do cliente", aba "Retornos", filtro "No local"');
  lot.note('Plano sem IA', 'esta empresa tem o add-on de IA; para o checkout sem sugestões, carregue um lote só do 13.10 (npm run seed -- 13.10)');
}

/** Data e hora cheia de `hours` horas atrás, no fuso do tenant (America/Sao_Paulo). */
function tenantHoursAgo(hours: number): { date: string; time: string } {
  const at = new Date(Date.now() - hours * 3_600_000);
  const timeZone = 'America/Sao_Paulo';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(at);
  return { date, time: `${hour}:00` };
}

/** `iso` (YYYY-MM-DD) deslocada de `days` dias. */
function shiftDay(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * A conferência que abre pelo horário (FC-45, Etapa 390). O sistema abre sozinho
 * só o que venceu nas últimas 48 h, então a massa nasce no passado:
 * - locações em uso: retirada há 2 h (com motorista na retirada), há 40 h (sem
 *   equipe, já atrasada), amanhã (para remarcar) e há 4 dias (fora da janela);
 * - festas: acabou há 14 h (com líder), há 40 h (líder sem confirmar, já
 *   atrasada) e há 14 h, cancelada.
 *
 * [NOTA] As 14 h e as 40 h valem com o atraso padrão (60 min) e com os 720 min que
 * o FC-44 grava, para os dois fluxos caberem no mesmo lote.
 */
async function noteScheduledReturnChecks(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  const cs = await clients(lot);
  const team = await portalUsers(lot);
  const chairName = `Cadeirinha da volta ${lot.id}`;
  const chairType = await createReturnCheckType(lot, {
    name: chairName,
    code: 'HVO',
    category: 'Furniture',
    steps: [
      { title: 'Assento e encosto sem rachadura', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' },
    ],
  });
  const chairs = await apiCreateEquipmentUnitBatch(lot.api, { equipmentTypeId: chairType, quantity: 4, assetCodePrefix: 'HVO-' });
  const driver = team[0]!;
  const recent = tenantHoursAgo(2);
  const late = tenantHoursAgo(40);
  const pickups = [
    { ...recent, crew: true, detail: `motorista da retirada ${driver.name}` },
    { ...late, crew: false, detail: 'sem equipe na retirada, já atrasada' },
    { date: tenantDayPlus(1), time: '20:00', crew: false, detail: 'para remarcar a retirada' },
    { date: tenantDayPlus(-4), time: '18:00', crew: false, detail: 'retirada há 4 dias: não abre sozinha' },
  ];
  for (const [i, pickup] of pickups.entries()) {
    const client = cs[i % cs.length]!;
    const unit = chairs[i]!;
    const rental = await apiCreateRental(lot.api, {
      clientId: client.id,
      deliveryDate: shiftDay(pickup.date, i === 2 ? -2 : -1),
      unitIds: [unit.id],
      pickupDate: pickup.date,
      pickupTime: `${pickup.time}:00`,
    });
    if (pickup.crew) {
      await assertOk(
        await putRentalLogistics(lot.api, rental.id, [
          { kind: 'Pickup', crew: [{ collaboratorId: driver.collaboratorId, isDriver: true }] },
        ]),
        'equipe da retirada',
      );
    }
    await takeRentalToUse(lot, rental.id);
    lot.note(
      `Locação ${i + 1} (em uso)`,
      `${rental.rentalNumber} · ${chairName} · patrimônio ${unit.assetCode} · cliente ${client.name} · retirada em ${brDate(pickup.date)} às ${pickup.time} · ${pickup.detail}`,
    );
  }

  const tunnelName = `Túnel da volta ${lot.id}`;
  const tunnel = await createReturnCheckProduct(lot, {
    name: tunnelName,
    unit: 'un',
    unitCost: 80,
    steps: [{ title: 'Tecido sem rasgo', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
  });
  const activity = await apiCreateActivity(lot.api, {
    name: `Circuito do túnel ${lot.id}`,
    activityProducts: [{ productId: tunnel, qtyPerChild: 1, isChecklistOnly: true }],
  });
  const leader = team[1]!;
  const parties = [
    { endedAgo: 14, state: 'encerrada', leader: true, detail: `líder ${leader.name}` },
    { endedAgo: 40, state: 'encerrada', leader: false, detail: 'líder sem confirmar a escala, já atrasada' },
    { endedAgo: 14, state: 'cancelada', leader: false, detail: 'a conferência não abre' },
  ];
  for (const [i, p] of parties.entries()) {
    const client = cs[i % cs.length]!;
    const start = tenantHoursAgo(p.endedAgo + 2);
    const end = tenantHoursAgo(p.endedAgo);
    // Festa que viraria o dia termina às 23:59: o fim continua dentro das 48 h.
    const endTime = end.date === start.date ? end.time : '23:59';
    const venue = `Salão Volta ${i + 1} ${lot.id}`;
    const { eventId } = await setupAcceptedEvent(lot.api, {
      clientId: client.id,
      activityIds: [activity.id],
      budget: { eventDate: start.date, startTime: start.time, endTime, childrenCount: 12, eventLocation: venue },
    });
    await assertOk(
      await lot.api.post(`/api/events/${eventId}/material-checklist/items`, {
        data: { activityId: activity.id, title: tunnelName, quantity: 2, unit: 'un', productId: tunnel },
      }),
      'item extra do material',
    );
    // Iniciar a festa exige líder; o que não confirma não recebe o aviso.
    if (p.state === 'encerrada') {
      await apiAssignCollaborator(lot.api, eventId, leader.collaboratorId, {
        isLeader: true,
        overrideReason: 'Massa da conferência pelo horário',
      });
      if (p.leader) await apiConfirmCollaborator(lot.api, eventId, leader.collaboratorId);
    }
    if (p.state === 'cancelada') {
      await apiCancelEvent(lot.api, eventId, 'Massa da conferência pelo horário');
    } else {
      await apiStartEvent(lot.api, eventId);
      await apiCompleteEvent(lot.api, eventId);
    }
    lot.note(
      `Festa ${i + 1} (${p.state})`,
      `${venue} · cliente ${client.name} · ${brDate(start.date)}, das ${start.time} às ${endTime} · ${p.detail}`,
    );
  }
}

/**
 * FC-46 (Etapa 392) — cadastros sem checklist para a IA montar o rascunho. A função
 * nasce desligada na Central de IA, e a foto exige o complemento multimodal: os
 * dois são ligados aqui. As exceções de plano usam um lote do 2.4, que não liga
 * add-on nenhum.
 */
async function noteToyChecklistAi(lot: Lot): Promise<void> {
  await feature(lot, 'feature_equipment_rental');
  await feature(lot, 'feature_ai');
  await feature(lot, 'feature_ai_multimodal');
  await lot.once('aiToyChecklistCard', () => apiSetAiFeature(lot.api, 'ai_toy_checklist', true));
  lot.note(
    'Montar o checklist do brinquedo com IA',
    'função ligada na Central de IA · complemento de IA multimodal ligado, para a foto',
  );
  for (const [i, label] of ['Pula-pula', 'Castelo inflável', 'Tobogã inflável'].entries()) {
    const type = await apiCreateEquipmentType(lot.api, { name: `${label} ${lot.id}` });
    lot.note(`Tipo de brinquedo ${i + 1}`, `${type.name} · sem passos no checklist e sem requisitos operacionais`);
  }
  for (const [i, label] of ['Túnel de tecido', 'Fantasia de pirata'].entries()) {
    const name = `${label} ${lot.id}`;
    await apiCreateProduct(lot.api, { name, unitCost: 80, isReusable: true, lifeExpectancyEvents: 20 });
    lot.note(`Produto reutilizável ${i + 1}`, `${name} · sem passos na "Preparação"`);
  }
}

export const fullFlowSeeds: FlowSeed[] = [
  {
    flow: 'FC-00',
    summary: 'O ponto de partida do ciclo inteiro, três vezes: 3 clientes, 3 atividades, 3 pacotes e 3 colaboradores cadastrados, e 3 orçamentos enviados com link público para aceitar e seguir até a festa paga.',
    run: async (lot) => {
      await noteClients(lot);
      await noteActivities(lot);
      await notePackages(lot);
      await noteCollaborators(lot);
      await noteSent(lot);
    },
  },
  {
    flow: 'FC-01',
    summary: '3 orçamentos enviados com link público, para o caminho em que o cliente não fecha e o gestor registra a recusa.',
    run: noteSent,
  },
  {
    flow: 'FC-02',
    summary: '3 orçamentos enviados com link público, para editar, reenviar em versão nova e aceitar a versão certa.',
    run: noteSent,
  },
  {
    flow: 'FC-03',
    summary: '3 festas aceitas com o total dividido em 3 parcelas em aberto (vencimentos em 3, 7 e 10 dias), para receber parcela por parcela até quitar.',
    run: noteInstallments,
  },
  {
    flow: 'FC-04',
    summary: '3 festas aceitas com 3 parcelas em aberto cada (a primeira vence em 3 dias); a carga não cria parcela já vencida, então o atraso é observado depois do vencimento.',
    run: noteInstallments,
  },
  {
    flow: 'FC-05',
    summary: '3 orçamentos enviados de festa de dois dias (começa num dia e termina no seguinte), com link público para aceitar.',
    run: async (lot) => noteBudgets(lot, 'enviado, dois dias', await multiDaySentBudgets(lot)),
  },
  {
    flow: 'FC-06',
    summary: '3 festas aceitas e quitadas por Pix, para tentar ajustes financeiros que quebram as regras (estorno, devolução e crédito acima do pago).',
    run: notePaid,
  },
  {
    flow: 'FC-07',
    summary: '3 festas aceitas para espelhar na agenda externa; a agenda é conectada no teste (simulador do Google na stack de e2e).',
    run: async (lot) => {
      noteCompany(lot);
      noteEvents(lot, 'aceita', await acceptedEvents(lot));
    },
  },
  {
    flow: 'FC-08',
    summary: '3 orçamentos enviados e sem resposta, para registrar a recusa com motivo e ver o efeito no raio-x comercial.',
    run: noteSent,
  },
  {
    flow: 'FC-09',
    summary: '3 festas quitadas por Pix (para gerar crédito ao cliente) e 3 orçamentos enviados dos mesmos clientes (a outra festa que o crédito vai pagar).',
    run: async (lot) => {
      await notePaid(lot);
      await noteSent(lot);
    },
  },
  {
    flow: 'FC-10',
    summary: '3 festas ao ar livre marcadas para amanhã (dia de chuva no clima de teste) e 3 colaboradores com acesso ao Portal, para percorrer o plano B do aviso até a festa.',
    run: async (lot) => {
      (await rainParties(lot)).forEach((p, i) => lot.note(`Festa ao ar livre ${i + 1}`, `Cliente ${p.clientName} · amanhã, 14:00 às 18:00 · local ao ar livre com 30 m² cobertos`));
      await notePortalUsers(lot);
    },
  },
  {
    flow: 'FC-11',
    summary: '3 ações comunitárias (evento sem cobrança) já confirmadas e 3 colaboradores, para escalar, registrar despesa e encerrar.',
    run: async (lot) => {
      (await communityEvents(lot)).forEach((e, i) => lot.note(`Ação comunitária ${i + 1} (confirmada)`, `evento em ${brDate(e.eventDate)}, sem cobrança`));
      await noteCollaborators(lot);
    },
  },
  {
    flow: 'FC-12',
    summary: '3 festas aceitas, cada uma com uma locação reservada de brinquedo para o dia, para preparar o brinquedo pelo checklist até liberar a entrega.',
    run: noteEventRentals,
  },
  {
    flow: 'FC-13',
    summary: '3 locações avulsas reservadas com entrega em 20, 25 e 30 dias; o lembrete de preparação sai quando a entrega entra na janela de aviso.',
    run: async (lot) => noteRentals(lot),
  },
  {
    flow: 'FC-14',
    summary: '3 festas aceitas com material na lista e equipe escalada, e o acesso ao Portal de cada colaborador, para preparar o material pelo Portal.',
    run: noteChecklistWithPortal,
  },
  {
    flow: 'FC-15',
    summary: '3 festas aceitas com material na lista e equipe escalada, e o acesso ao Portal de cada colaborador, para enviar aviso e registrar a ciência.',
    run: noteChecklistWithPortal,
  },
  {
    flow: 'FC-16',
    summary: '3 festas aceitas, cada uma com um brinquedo reservado para o dia, e 3 colaboradores, para montar o transporte de ida e de volta.',
    run: async (lot) => {
      await noteEventRentals(lot);
      await noteCollaborators(lot);
    },
  },
  {
    flow: 'FC-17',
    summary: '3 tipos de brinquedo com uma unidade cada e 3 locações reservadas, para testar a locação por quantidade e a falta de unidade disponível.',
    run: async (lot) => noteRentals(lot),
  },
  {
    flow: 'FC-18',
    summary: '3 locações avulsas reservadas, para entregar, receber de volta com avaria e cobrar o cliente.',
    run: async (lot) => noteRentals(lot),
  },
  {
    flow: 'FC-19',
    summary: '3 ações comunitárias confirmadas e 3 locações reservadas, para registrar avaria de brinquedo usado em evento sem cobrança.',
    run: async (lot) => {
      (await communityEvents(lot)).forEach((e, i) => lot.note(`Ação comunitária ${i + 1} (confirmada)`, `evento em ${brDate(e.eventDate)}, sem cobrança`));
      await noteRentals(lot);
    },
  },
  {
    flow: 'FC-20',
    summary: 'Locação de equipamentos ligada, 3 clientes, 3 atividades e 2 tipos de brinquedo (3 camas elásticas com caução e 1 piscina de bolinhas), e 3 orçamentos enviados com brinquedo e endereço da festa, com link público para aceitar; o terceiro pede 2 piscinas, uma a mais do que existe; e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteClients(lot);
      await noteActivities(lot);
      const { types, budgets } = await equipmentBudgets(lot);
      types.forEach((t, i) => lot.note(`Tipo de brinquedo ${i + 1}`, t));
      budgets.forEach((b, i) =>
        lot.note(
          `Orçamento ${i + 1} (enviado, com brinquedo)`,
          `Cliente ${b.clientName} · festa em ${brDate(b.eventDate)} · ${b.venue} · atividade ${b.activityName} · ${b.equipment} · link do cliente: ${b.publicUrl}`,
        ),
      );
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-21',
    summary: 'Locação de equipamentos ligada, 1 tipo de brinquedo com tempo de giro de 24 h e "Higienizar na volta" com 3 unidades e, para cada unidade, uma locação em uso e a próxima locação da mesma unidade reservada 3 dias depois; e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      const { typeName, pairs } = await rentalsWithReturnCleaning(lot);
      lot.note('Tipo de brinquedo', `${typeName} · tempo de giro de 24 h · "Higienizar na volta" marcado · 3 unidades`);
      pairs.forEach((p, i) =>
        lot.note(
          `Unidade ${i + 1}: ${p.assetCode}`,
          `${p.inUseNumber} em uso (cliente ${p.clientName}, entrega em ${brDate(p.inUseDate)}) · a próxima, ${p.nextNumber}, reservada com entrega em ${brDate(p.nextDate)}`,
        ),
      );
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-22',
    summary: 'Locação de equipamentos ligada, 3 locações reservadas de um castelo inflável cujo passo "Fotografar a lona inteira" exige foto, cada uma com a data da manutenção marcada e um colaborador com acesso ao Portal como responsável, e 3 locações em uso de uma cama elástica (sem preparação), já com a inspeção de saída, para a volta com dano; e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await notePhotoProofRentals(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-23',
    summary: 'Locação de equipamentos ligada, um castelo inflável com um passo "Antes de sair do depósito" (opcional) e quatro "Na montagem, no local" (o primeiro, "Ancorar com estacas ou sacos de areia", exige foto), e 3 festas aceitas para o dia da carga, cada uma com uma locação em preparação desse brinquedo, já com a inspeção de saída e o transporte planejado (na entrega, um colaborador com acesso ao Portal como motorista; na retirada, outro); e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteOnSiteSetupRentals(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-24',
    summary: 'Locação de equipamentos ligada, o modelo do termo de entrega gravado pela empresa, um castelo inflável com "Regras de uso" e caução de R$ 300,00 e, três vezes: uma locação confirmada com o termo aguardando o aceite (com o link do cliente), uma confirmada com o termo já aceito pelo link, uma reservada (fora da janela do termo) e uma em trânsito para hoje, com um colaborador com acesso ao Portal como motorista da entrega e o termo aguardando o aceite (a terceira em trânsito, sem termo gerado); e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteHandoverTermRentals(lot);
      await notePortalUsers(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-25',
    summary: '3 festas aceitas, cada uma com uma despesa lançada, e 3 despesas da empresa no mês corrente, para o relatório de despesas do mês e os custos repassados.',
    run: noteMonthExpenses,
  },
  {
    flow: 'FC-26',
    summary: '3 festas aceitas com despesa, 3 despesas da empresa no mês e 3 locações reservadas (base para avaria), para o relatório do mês com tendência e exportação.',
    run: async (lot) => {
      await noteMonthExpenses(lot);
      await noteRentals(lot);
    },
  },
  {
    flow: 'FC-27',
    summary: '3 CNPJs válidos sorteados para digitar no cadastro de empresa e de cliente (na stack de e2e a consulta do CNPJ é respondida pelo simulador) e a empresa do lote.',
    run: async (lot) => {
      for (let i = 1; i <= 3; i++) lot.note(`Ficha ${i} para digitar (CNPJ)`, randomCnpj(lot.rng));
      noteCompany(lot);
    },
  },
  {
    flow: 'FC-38',
    summary: 'Checkout da festa ligado, com os seis itens sugeridos, o obrigatório "Recolher o lixo da festa" e a regra "Esvaziar o tobogã e enrolar a lona" no brinquedo locado; o add-on de IA, a "Voz do cliente" e o "Checkout da festa com IA" ligados na Central de IA; 3 festas de hoje, cada uma levando um produto retornável e um tobogã locado, com o líder e um colega confirmados com acesso ao Portal (e um escalado sem responder e um que recusou), a terceira já com 3 sugestões da IA esperando o líder; 1 festa futura com o checkout ainda não aberto; e os logins de Administrador, Gestor e Financeiro.',
    run: noteFullFlowCheckout,
  },
  {
    flow: 'FC-40',
    summary: '3 clientes e 3 atividades para montar orçamento novo, 3 orçamentos em rascunho com a festa daqui a cerca de 11 meses (já confirmada), 3 orçamentos enviados com o link público do cliente para aceitar conferindo a data, 3 leads novos com a data desejada daqui a cerca de 6 semanas, 3 festas aceitas com aviso na data ainda não conferidas e os logins de Administrador, Gestor e Financeiro; a empresa nova não tem festas fechadas, então a régua da antecedência é o parâmetro de 300 dias.',
    run: async (lot) => {
      await noteClients(lot);
      await noteActivities(lot);
      // PLANO-CONFERENCIA-DA-DATA-DO-EVENTO (e2e FC-40): o ponto de partida de
      // cada trecho do roteiro. Rascunho longe (CD-B, CF-01), enviado para o
      // passo da data no aceite (CD-C, CF-02 e CE-02), lead com a data pedida
      // (CD-E, CF-04) e festas a conferir no Início (CD-H, CF-03).
      noteBudgets(lot, 'rascunho com a data longe, já confirmada', await draftBudgets(lot, 330));
      await noteSent(lot);
      await noteLeads(lot, 40);
      await noteDateReviewEvents(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-43',
    summary: 'Locação de equipamentos ligada, uma cadeirinha infantil e um pula-pula com passos "Ao guardar, na volta" (o pula-pula com 8 estacas contadas na volta e um passo que exige foto), uma caixa de som sem nada a conferir e, três vezes: uma locação em uso com 20 cadeirinhas e um pula-pula, a próxima locação reservada 3 dias depois com a primeira cadeirinha e o mesmo pula-pula, e uma locação em uso só com a caixa de som; 3 cadeirinhas e um pula-pula livres para a troca; e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteReturnCheckRentals(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-44',
    summary: 'Estoque avançado ligado, três produtos reutilizáveis com passos "Ao guardar, na volta" (fantasia de pirata, 12 un por festa; túnel de tecido, sem quantidade na lista; tapete de EVA, 6 m por festa, sem lançamento no estoque) e uma bola sem passo de volta; quatro festas de hoje com os três produtos: a Festa 1 em andamento e as Festas 2 e 3 encerradas, cada uma com um líder confirmado que tem login do Portal, e a Festa 4 agendada; uma festa de hoje só com a bola; uma festa daqui a 5 dias; a conferência da volta do material aberta sozinha só 12 horas depois do fim da festa; e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteReturnCheckParties(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-45',
    summary: 'Locação de equipamentos ligada; quatro locações em uso, com uma cadeirinha cada: a 1 com a retirada há 2 horas e motorista com login do Portal, a 2 com a retirada há 40 horas e sem equipe, a 3 com a retirada amanhã e a 4 com a retirada há 4 dias; três festas com um túnel que se confere na volta: a 1 encerrada há 14 horas, com líder que tem login do Portal, a 2 encerrada há 40 horas, com líder que não confirmou a escala, e a 3 do horário da 1, cancelada; e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteScheduledReturnChecks(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: 'FC-46',
    summary: 'Locação de equipamentos, o add-on de IA e o complemento de IA multimodal ligados, e a função "Montar o checklist do brinquedo com IA" ligada na Central de IA; 3 tipos de brinquedo infláveis (pula-pula, castelo e tobogã) sem passos no checklist e sem requisitos operacionais; 2 produtos reutilizáveis (túnel de tecido e fantasia de pirata) sem passos na "Preparação"; e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteToyChecklistAi(lot);
      await noteRoleUsers(lot);
    },
  },
];
