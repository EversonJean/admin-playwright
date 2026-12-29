import { APIRequestContext } from '@playwright/test';
import { pngBytes } from '../../helpers/binary-files';
import {
  apiCreateEquipmentType,
  apiCreateEquipmentUnit,
  apiCreateEquipmentUnitBatch,
  apiCreateRental,
  apiCreateVehicle,
  apiGetRental,
  apiGetRentalPreparation,
  apiListRentalPhotos,
  apiPutRentalLogistics,
  apiTransitionRental,
  apiUploadRentalPhoto,
  completeEventWithMaterialLoss,
  completeLegs,
  apiGetConsumptionReview,
  completePreparationCheck,
  confirmConsumptionReview,
  DamageReport,
  fakeAddressWithCoordinates,
  INFLATABLE_STEPS,
  inspectRentalBatch,
  markDamageRepaired,
  preparationChecks,
  putRentalLogistics,
  RentalStatus,
  resolveDamageReport,
  returnRentalWithDamages,
  scheduleRentalPreparation,
  SetupRequirementInput,
  setupReservedRental,
  setupReusableMaterialActivity,
  startDamageRepair,
  writeOffDamageReport,
} from '../../helpers/rental-preparation';
import {
  apiCreateActivity,
  apiCreateProduct,
  apiSetAiFeature,
  apiSetSettingParameter,
  PreparationStepInput,
  apiCreateClient,
  apiCreateCollaborator,
  apiCreateContactIdentity,
  apiCreateEventCategory,
  apiListNotifications,
  apiSetCollaboratorStatus,
} from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiStartEvent,
  createPublicApiContext,
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiCreatePaymentPlan,
  apiCreatePublicEvent,
  apiGetPaymentSummary,
  apiIssueCredit,
  apiIssueEventFormLink,
  apiListClientCredits,
  apiPatchEvent,
  apiRegisterPayment,
  apiSendBudget,
  extractTokenFromPublicUrl,
  publicAcceptBody,
  setupCommunityEvent,
} from '../../helpers/api-event-flow';
import {
  apiCancelEvent,
  apiEnableCollaboratorAssistant,
  apiEventIdsOfClient,
  timesAroundNow,
  waitForHistoryType,
} from '../../helpers/event-history';
import {
  tenantDayPlus,
  apiActivateRainPlan,
  apiCreateRainActivity,
  apiGetMaterialChecklist,
  apiPutRainPlan,
  apiTriggerDailyJob,
  setupRainParty,
} from '../../helpers/rain-plan';
import {
  disableFeatureFlagDirect,
  enableFeatureFlagDirect,
  ensureTriggerWhatsAppTemplateDirect,
  expireCollaboratorConfirmationDeadlineDirect,
  seedCollaboratorPortalUserDirect,
  seedConnectedWhatsappTenantDirect,
  seedOpenAirFormDataDirect,
  seedUserWithRoleDirect,
  seedWhatsappChannelDirect,
  setCreditExpiresAtDirect,
  setEventAddressDirect,
  setInstallmentDueDateDirect,
  setSubscriptionPlanDirect,
  setUserRoleDirect,
  userIdByEmailDirect,
} from '../../helpers/db-helper';
import { seedPaymentReminderWhatsApp, waitForPendingMessage } from '../../helpers/client-messages';
import { apiGetPortalCheckout, apiPortalCheckoutPost } from '../../helpers/event-checkout';
import { apiReviewEventInfo } from '../../helpers/event-info-review';
import {
  addItemBody,
  apiAddItem,
  itemWithMaterialsBody,
  portalRepertoireUrl,
  repertoireChangedOutboxDirect,
} from '../../helpers/repertoire';
import { acceptedParty, addCompanyExpense, addEventExpense, damagedRental, dayOf, tenantMonth } from '../../helpers/monthly-expenses';
import { apiConnectGoogleCalendar, waitForGoogleSyncIdle } from '../../helpers/external-calendar';
import { fakeGoogleCalendar, fakeOpenAi } from '../../helpers/fake-providers';
import {
  apiAcceptRentalTermByLink,
  apiIssueRentalHandoverTerm,
  apiPutRentalTermTemplate,
  rentalTermPublicUrl,
} from '../../helpers/rental-handover-term';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { setupAcceptedEvent, apiCreateActiveContractTemplate, setupFormalizedContract, setupPaidEvent } from '../../helpers/setup-flows';
import { backdateStockLocationCreatedAtDirect } from '../../helpers/home-stock';
import { apiPurchase, apiRegisterActualChildren, MATERIAL_MARGIN_SETTING_KEY, startWithLeader } from '../../helpers/material-margin';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { fakeAddress } from '../../helpers/test-data';
import { apiConversationIdByPhone, enableWhatsAppFeaturesDirect, fakeTextsTo, receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import {
  contractTemplateName,
  acceptedEvents,
  acceptedEventsAt,
  activities,
  budgetsIn,
  BudgetState,
  clients,
  collaborators,
  companyAccounts,
  completedEvents,
  draftBudgets,
  extraCompanyApi,
  feature,
  installmentDueEvents,
  leads,
  noteBudgetStates,
  noteEvents,
  noteOwnCompany,
  OtherCompany,
  otherCompanyWithData,
  ownClient,
  ownCollaborators,
  ownCompany,
  partners,
  publicEvents,
  roleUsers,
  SeededBudget,
  SeededEvent,
  SeededLogin,
  SentBudget,
  sentBudgets,
  whatsappChannel,
  SIGNUP_PLAN_CODE,
  portalUsers,
  RECORDS_PER_FLOW,
} from '../lib/builders';
import {
  CHECKOUT_AI_SUGGESTIONS,
  CHECKOUT_MANDATORY_ITEM,
  fullFlowCheckoutParties,
  PORTAL_CHECKOUT_RULE_TITLE,
  todayCheckoutParties,
} from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { frontLink, Lot, LOT_PASSWORD, lotFile, NoteFor, noter } from '../lib/lot';
import { noteAccounts, noteActivities, noteClients, noteCompany, noteOtherCompany, notePortalUsers, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, ACTIVITY_NAMES, randomAddress, randomMobile, randomPeople, VENUES } from '../lib/random';
import { createReturnCheckProduct, createReturnCheckType, takeRentalToUse } from '../lib/return-check';
import { countLinks, homeLine, homeStock, openFullCount, portalCorrection } from './13-portal';
import { partyActivity, pricedPackage, repertoireSlot } from './02-catalog';
import {
  confirmTeam,
  inOwnCompany,
  marginLine,
  marginParty,
  ownerLogin,
  repertoireParties,
  RepertoireParty,
  reusableMaterialActivity,
  reviewPartyByPortal,
  stockMaterialParty,
} from './06-events';
import { dayOfWeekName } from './09-contracts';
import { creditClientEvent } from './10-finance';

/**
 * Fluxos completos (`tests/fluxos-completos/NN-*.spec.ts`): cada um encadeia
 * várias áreas, então a massa é o PONTO DE PARTIDA do roteiro, três vezes.
 */

const money = (value: number) => `R$ ${value.toFixed(2).replace('.', ',')}`;
const eventUrl = (lot: Lot, id: string) => `${lot.frontUrl}/app/events/${id}`;
/** O aviso da data longe (FC-40), como o 12.5 o anota. */
const FAR_FROM_USUAL_LABEL = 'Data bem mais distante que o normal da empresa';
const budgetUrl = (lot: Lot, id: string) => `${lot.frontUrl}/app/budgets/${id}`;

/** Modelo de pagamento PADRÃO da empresa com uma parcela do total no aceite (FC-00). */
async function singleInstallmentTemplate(api: APIRequestContext, name: string): Promise<void> {
  const res = await api.post('/api/payment-terms-templates', {
    data: { name, description: null, isDefault: true, installments: [{ order: 1, label: 'Parcela única', percentage: 100, dueRule: 'OnAcceptance' }] },
  });
  await assertOk(res, 'POST /api/payment-terms-templates (massa)');
}

/** Uma festa aceita do lote, anotada pelo orçamento dela (o cenário que pede um orçamento "Aceito"). */
async function noteAcceptedBudget(lot: Lot, noteFor: NoteFor): Promise<void> {
  const [e] = await acceptedEvents(lot, 15, 1);
  lot.note(`Orçamento aceito: ${e!.clientName}`, `festa em ${brDate(e!.eventDate)} · ${budgetUrl(lot, e!.budgetId)}`, noteFor);
}

/**
 * FC-06: uma identidade de contato "sobrevivente" com 1 telefone e uma
 * "absorvida" com `absorbedPhones` telefones, cada telefone com uma conversa
 * de WhatsApp aberta pelo simulador (o resolver liga a conversa à identidade).
 */
async function contactPair(lot: Lot, phoneNumberId: string, n: string, absorbedPhones: number) {
  const phones = Array.from({ length: absorbedPhones + 1 }, () => toE164Br(randomMobile(lot.rng)));
  const survivor = await apiCreateContactIdentity(lot.api, { displayName: `Contato sobrevivente ${n} ${lot.id}`, whatsappPhones: [phones[0]!] });
  const absorbed = await apiCreateContactIdentity(lot.api, { displayName: `Contato absorvido ${n} ${lot.id}`, whatsappPhones: phones.slice(1) });
  for (const phone of phones) await receiveInbound(phoneNumberId, phone, 'Oi, quero orçamento');
  const url = (id: string) => `${lot.frontUrl}/app/contacts/${id}`;
  return {
    survivor: { name: survivor.displayName, url: url(survivor.id) },
    absorbed: { id: absorbed.id, name: absorbed.displayName, url: url(absorbed.id), phones: absorbedPhones },
  };
}

/**
 * FC-07: empresa própria com um cliente com telefone, CPF e e-mail, uma
 * atividade e um orçamento enviado (`recurring`: série de 2 datas semanais, das
 * 15:00 às 19:00, 20 crianças, daqui a 5 semanas). `connect`: a agenda do
 * Google conectada pelo simulador, com a sincronização da conexão terminada;
 * `googleDown`: o Google da conta responde erro nas próximas N chamadas;
 * `manager`: um login de Gerente. Devolve a conta e a linha da anotação.
 */
async function calendarCompany(lot: Lot, tag: string, opts: { connect: boolean; recurring?: boolean; googleDown?: number; manager?: boolean }) {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  const parts: string[] = [];
  if (opts.manager) {
    const manager = seedUserWithRoleDirect({ tenantId: account!.tenantId, role: 'Manager', emailPrefix: `gerente.${tag}.${lot.id}` });
    parts.push(`Gerente: ${manager.email} · Senha: ${manager.password}`);
  }
  const api = await extraCompanyApi(account!);
  try {
    const [p] = randomPeople(lot.rng, lot.id, 1, `${tag}.cliente`);
    const client = await apiCreateClient(api, { name: p!.name, email: p!.email, phone: p!.phone, document: p!.cpf });
    const activityName = `${lot.rng.pick(ACTIVITY_NAMES)} ${lot.id}`;
    const activity = await apiCreateActivity(api, { name: activityName, price: 40 });
    parts.push(`cliente ${p!.name} (telefone ${p!.phone}, CPF ${p!.cpf}, e-mail ${p!.email}) · atividade ${activityName}`);
    const eventDate = dayPlus(35);
    const budget = await apiCreateBudget(api, {
      clientId: client.id,
      activityIds: [activity.id],
      eventDate,
      startTime: '15:00',
      endTime: '19:00',
      childrenCount: 20,
      eventLocation: lot.rng.pick(VENUES),
      ...(opts.recurring ? { recurrence: { daysOfWeek: [dayOfWeekName(eventDate)], occurrenceCount: 2 } } : {}),
    });
    const sent = await apiSendBudget(api, budget.id);
    parts.push(`orçamento enviado${opts.recurring ? ' de série (2 datas semanais)' : ''} para ${brDate(eventDate)}, 15:00 às 19:00, 20 crianças · link do cliente: ${frontLink(lot, sent.publicUrl)}`);
    if (opts.connect) {
      const connected = await apiConnectGoogleCalendar(api, LOT_PASSWORD, { email: `agenda.${tag}.${lot.id}@example.com` });
      await waitForGoogleSyncIdle(api, { description: `sincronização da conexão (massa ${tag})` });
      parts.push(`agenda do Google conectada pelo simulador (conta ${connected.email})`);
      if (opts.googleDown) {
        await fakeGoogleCalendar.setFailure(connected.sub, '500', opts.googleDown);
        parts.push(`o Google desta conta responde erro nas ${opts.googleDown} próximas chamadas e depois volta`);
      }
    } else parts.push('sem agenda externa conectada');
  } finally {
    await api.dispose();
  }
  return { account: account!, line: parts.join(' · ') };
}

/**
 * FC-10, na empresa própria (`inOwnCompany`): o lembrete de material 2 dias
 * antes, o WhatsApp, a Torre de controle e o roteiro da equipe mudam a empresa
 * inteira. Uma festa por cenário que a consome, cada uma com a equipe própria
 * confirmada e com acesso ao Portal; no fim, a rotina diária duas vezes (o
 * aviso de chuva e o lembrete de material já no sino; o segundo disparo não repete).
 */
async function rainPlanParties(own: Lot) {
  const t = own.company.tenantId;
  // Logo depois do signup o cache de entitlements está vazio: o SQL vale na hora.
  enableFeatureFlagDirect(t, 'feature_ticketing');
  enableWhatsAppFeaturesDirect(t);
  const { phoneNumberId } = seedConnectedWhatsappTenantDirect(t);
  await apiSetSettingParameter(own.api, 'EVENT_MATERIAL_CHECKLIST_REMINDER_DAYS', 2);
  await apiSetAiFeature(own.api, 'ai_collaborator_briefing', true);
  await apiSetAiFeature(own.api, 'ai_control_tower', true);
  const manager = seedUserWithRoleDirect({ tenantId: t, role: 'Manager', emailPrefix: `gestor2.${own.id}` });
  const lonaName = `Lona ${own.id}`;
  const lona = await apiCreateProduct(own.api, { name: lonaName });
  const giz = await apiCreateProduct(own.api, { name: `Giz ${own.id}` });
  const indoorName = `Mímica com lona ${own.id}`;
  const indoor = await apiCreateRainActivity(own.api, indoorName, { indoorSuitability: 'Indoor', activityProducts: [{ productId: lona.id, qtyPerChild: 1, isChecklistOnly: false }] });
  // CE-05: produtos só das duas festas do estoque, com compra (sem compra não há linha de saldo).
  const STOCK_QTY = 100;
  const stockLona = await apiCreateProduct(own.api, { name: `Lona do estoque ${own.id}` });
  const stockGiz = await apiCreateProduct(own.api, { name: `Giz do estoque ${own.id}` });
  await apiPurchase(own.api, stockLona.id, STOCK_QTY);
  await apiPurchase(own.api, stockGiz.id, STOCK_QTY);
  const stockBoth = await apiCreateRainActivity(own.api, `Mímica com lona e giz do estoque ${own.id}`, {
    indoorSuitability: 'Indoor',
    activityProducts: [{ productId: stockLona.id, qtyPerChild: 1, isChecklistOnly: false }, { productId: stockGiz.id, qtyPerChild: 1, isChecklistOnly: false }],
  });
  const stockWithGiz = await apiCreateRainActivity(own.api, `Caça ao tesouro com giz do estoque ${own.id}`, {
    indoorSuitability: 'OutdoorOnly',
    activityProducts: [{ productId: stockGiz.id, qtyPerChild: 1, isChecklistOnly: false }],
  });
  const withGiz = await apiCreateRainActivity(own.api, `Caça ao tesouro com giz ${own.id}`, { indoorSuitability: 'OutdoorOnly', activityProducts: [{ productId: giz.id, qtyPerChild: 1, isChecklistOnly: false }] });
  const team = await ownCollaborators(own, 'chuva10', Array.from({ length: 11 }, () => ({ portal: true })));
  let next = 0;
  const staff = async (eventId: string, count: number) => {
    const people = team.slice(next, (next += count));
    for (let i = 0; i < people.length; i++) {
      await apiAssignCollaborator(own.api, eventId, people[i]!.id, { isLeader: i === 0 });
      await apiConfirmCollaborator(own.api, eventId, people[i]!.id);
    }
    return people;
  };
  const who = (people: typeof team) => people.map((p) => `${p.name} (Portal: ${p.login!.email} · Senha: ${p.login!.password})`).join(' e ');
  const parties: Array<{ label: string; detail: string }> = [];
  const add = (label: string, day: number, p: { eventId: string; suffix: string }, what: string, people: typeof team) =>
    parties.push({
      label,
      detail: `${brDate(tenantDayPlus(day))}, 14:00 às 18:00 · local "Quintal E2E ${p.suffix}" · ${what}${people.length ? ` · equipe confirmada: ${who(people)}` : ''} · ${eventUrl(own, p.eventId)}`,
    });

  const cf01 = await setupRainParty(own.api);
  await apiPutRainPlan(own.api, cf01.eventId, [{ activityId: indoor.id }]);
  add('Festa com Plano B pronto (material)', 1, cf01, `ao ar livre · Plano B "Pronto" com "${indoorName}"`, await staff(cf01.eventId, 1));

  const cf03 = await setupRainParty(own.api);
  await apiPutRainPlan(own.api, cf03.eventId, [{ activityId: indoor.id, replacesActivityId: cf03.contracted.id, groups: 2 }], 'Usar a garagem');
  const cf03Team = await staff(cf03.eventId, 1);
  await assertOk(await own.api.post(`/api/events/${cf03.eventId}/playbook/generate`, { timeout: 120_000 }), 'gerar o roteiro da equipe (massa)');
  await assertOk(await own.api.post(`/api/events/${cf03.eventId}/playbook/publish`), 'publicar o roteiro da equipe (massa)');
  add('Festa para ativar o Plano B', 1, cf03, `ao ar livre · Plano B "Pronto" com "${indoorName}" no lugar de "${cf03.contracted.name}", instruções "Usar a garagem" · roteiro da equipe publicado`, cf03Team);

  const cf04 = await setupRainParty(own.api);
  await apiPutRainPlan(own.api, cf04.eventId, [{ activityId: indoor.id }]);
  const cf04Team = await staff(cf04.eventId, 1);
  await apiActivateRainPlan(own.api, cf04.eventId, 'Previsão de chuva (massa)');
  add('Festa com o Plano B ativo', 1, cf04, `ao ar livre · Plano B ativado pela carga com o motivo "Previsão de chuva (massa)"`, cf04Team);

  const ce02 = await setupRainParty(own.api);
  add('Festa sem Plano B', 1, ce02, 'ao ar livre · sem Plano B', []);

  const ce03 = await setupRainParty(own.api);
  await apiPutRainPlan(own.api, ce03.eventId, [{ activityId: indoor.id }]);
  const ce03Team = await staff(ce03.eventId, 2);
  await apiSetCollaboratorStatus(own.api, ce03Team[1]!.id, 'Inactive');
  add('Festa com um colaborador inativado', 1, ce03, `ao ar livre · Plano B "Pronto" · ${ce03Team[1]!.name} foi inativado no cadastro depois de escalado`, ce03Team);

  for (const label of ['Festa do estoque 1 (concluir sem ativar)', 'Festa do estoque 2 (ativar e concluir)']) {
    const p = await setupRainParty(own.api, { contracted: stockWithGiz });
    await apiPutRainPlan(own.api, p.eventId, [{ activityId: stockBoth.id, replacesActivityId: stockWithGiz.id }]);
    add(
      label,
      1,
      p,
      `ao ar livre · atividade "${stockWithGiz.name}" (usa ${stockGiz.name}) · Plano B "Pronto" com "${stockBoth.name}" (usa ${stockLona.name} e ${stockGiz.name}) · ${stockLona.name} e ${stockGiz.name} só destas duas festas, com saldo inicial de ${STOCK_QTY} cada (compra da carga)`,
      await staff(p.eventId, 1),
    );
  }

  const cf02 = await setupRainParty(own.api, { eventDate: tenantDayPlus(2), contracted: withGiz });
  await apiPutRainPlan(own.api, cf02.eventId, [{ activityId: indoor.id }]);
  for (const item of (await apiGetMaterialChecklist(own.api, cf02.eventId)).groups.flatMap((g) => g.items).filter((i) => i.scope === 'Main')) {
    await assertOk(await own.api.post(`/api/events/${cf02.eventId}/material-checklist/items/${item.id}/check`, { data: {} }), 'conferir a lista principal (massa)');
  }
  const cf02Team = await staff(cf02.eventId, 1);
  // A conversa simulada abre a janela de 24 horas do WhatsApp do colaborador.
  await receiveInbound(phoneNumberId, toE164Br(cf02Team[0]!.phone), 'Oi, sou da equipe');
  add('Festa do lembrete com o Plano B', 2, cf02, `ao ar livre · Plano B "Pronto" com "${indoorName}" · lista principal toda conferida · ${cf02Team[0]!.name} escreveu para o WhatsApp da empresa na carga`, cf02Team);

  const covered = await setupRainParty(own.api, { eventDate: tenantDayPlus(2), contracted: withGiz, venue: 'Sheltered' });
  await apiPutRainPlan(own.api, covered.eventId, [{ activityId: indoor.id }]);
  add('Festa em local coberto', 2, covered, `local coberto · Plano B "Pronto" · ${giz.name} pendente na lista principal`, await staff(covered.eventId, 1));
  const empty = await setupRainParty(own.api, { eventDate: tenantDayPlus(2), contracted: withGiz });
  await apiPutRainPlan(own.api, empty.eventId, []);
  add('Festa com o Plano B vazio', 2, empty, `ao ar livre · Plano B salvo sem atividades · ${giz.name} pendente na lista principal`, await staff(empty.eventId, 1));

  const publicTitle = `Recreação na praça ${own.id}`;
  const pub = await apiCreatePublicEvent(own.api, { title: publicTitle, eventDate: tenantDayPlus(1), startTime: '14:00', endTime: '18:00' });
  setEventAddressDirect(pub.id, 'Curitiba', 'PR');
  seedOpenAirFormDataDirect(pub.id);
  parties.push({ label: `Evento público ao ar livre: ${publicTitle}`, detail: `${brDate(tenantDayPlus(1))}, 14:00 às 18:00 · ${eventUrl(own, pub.id)}` });

  await apiTriggerDailyJob(own.api);
  await apiTriggerDailyJob(own.api);
  return { indoorName, lonaName, manager, parties, phoneNumberId };
}

/**
 * Orçamentos de festa das 20:00 às 02:00 do dia seguinte (FC-05), um por estado
 * pedido, cada um num dia livre do lote: `Sent` com o link do cliente;
 * `Accepted` enviado e aceito pelo link (a festa nasce nos dois dias).
 */
async function overnightBudgets(lot: Lot, states: Array<'Draft' | 'Sent' | 'Accepted'>): Promise<Array<SentBudget & { endDate: string; eventId: string | null }>> {
  const [cs, acts] = [await clients(lot), await activities(lot)];
  const out: Array<SentBudget & { endDate: string; eventId: string | null }> = [];
  const publicApi = await createPublicApiContext();
  try {
    for (let i = 0; i < states.length; i++) {
      const eventDate = lot.freeDay(dayPlus(30 + i * 7 + lot.rng.int(0, 2)));
      const endDate = new Date(Date.parse(`${eventDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      const venue = lot.rng.pick(VENUES);
      const created = await apiCreateBudget(lot.api, {
        clientId: cs[i % cs.length]!.id,
        activityIds: [acts[i % acts.length]!.id],
        eventDate,
        eventEndDate: endDate,
        startTime: '20:00',
        endTime: '02:00',
        childrenCount: 20,
        eventLocation: venue,
      });
      let publicUrl = '';
      let eventId: string | null = null;
      if (states[i] !== 'Draft') publicUrl = (await apiSendBudget(lot.api, created.id)).publicUrl;
      if (states[i] === 'Accepted') eventId = (await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(publicUrl))).eventId;
      out.push({ id: created.id, clientName: cs[i % cs.length]!.name, eventDate, endDate, venue, activityName: acts[i % acts.length]!.name, publicUrl, eventId });
    }
  } finally {
    await publicApi.dispose();
  }
  return out;
}

/** Passos do tipo da FC-22 (Etapa 328): o primeiro exige foto. */
const PHOTO_PROOF_STEPS: PreparationStepInput[] = [
  { title: 'Fotografar a lona inteira', category: 'Safety', isMandatory: true, requiresPhoto: true },
  { title: 'Higienizar a lona', category: 'Cleaning', isMandatory: true },
];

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

/** `yyyy-MM` como a pessoa lê no seletor do relatório (`MM/yyyy`). */
const brMonth = (month: string) => `${month.slice(5, 7)}/${month.slice(0, 4)}`;

/** Líder do cadastro da empresa escalado e confirmado, festa iniciada e concluída (como o spec do FC-25). */
async function completeWithLeader(own: Lot, eventId: string): Promise<void> {
  const [leader] = await collaborators(own);
  await apiAssignCollaborator(own.api, eventId, leader!.id, { isLeader: true });
  await apiConfirmCollaborator(own.api, eventId, leader!.id);
  await apiStartEvent(own.api, eventId);
  await apiCompleteEvent(own.api, eventId);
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

/**
 * FC-25 na empresa própria: no mês seguinte ao da carga, a festa A (repasse de
 * R$ 50,00, R$ 40,00 por conta da empresa e despesa de R$ 200,00), a B (despesa
 * de R$ 80,00), a despesa da empresa de R$ 300,00 e a C concluída sem despesa; no
 * mês depois dele, a ação comunitária com a linha marcada para repassar e a festa
 * com repasse para cancelar, para não mexer nos números do primeiro mês.
 */
async function passThroughCosts(own: Lot): Promise<{ month: string; later: string; ids: Record<'a' | 'b' | 'c' | 'community' | 'cancel', string> }> {
  const [month, later] = [tenantMonth(1), tenantMonth(2)];
  const a = await acceptedParty(own.api, dayOf(month, 10), [
    { name: `Presente da aniversariante ${own.id}`, amount: 50, passThroughToClient: true },
    { name: `Manutenção de materiais ${own.id}`, amount: 40, passThroughToClient: false },
  ]);
  await addEventExpense(own.api, a, 200, 'Transporte', dayOf(month, 10));
  const b = await acceptedParty(own.api, dayOf(month, 12));
  await addEventExpense(own.api, b, 80, 'Lanche', dayOf(month, 12));
  await addCompanyExpense(own.api, 300, 'Material', dayOf(month, 15));
  const c = await acceptedParty(own.api, dayOf(month, 14));
  await completeWithLeader(own, c);
  const { eventId: community } = await setupCommunityEvent(own.api, {
    eventDate: dayOf(later, 12),
    additionalCostLines: [{ name: `Brinde ${own.id}`, amount: 30, passThroughToClient: true }],
  });
  await addEventExpense(own.api, community, 70, 'Lanche', dayOf(later, 12));
  const cancel = await acceptedParty(own.api, dayOf(later, 14), [{ name: `Lembrancinha ${own.id}`, amount: 60, passThroughToClient: true }]);
  await addEventExpense(own.api, cancel, 90, 'Transporte', dayOf(later, 14));
  return { month, later, ids: { a, b, c, community, cancel } };
}

/** FC-25 CF-04 na empresa própria: festa paga no mês seguinte, despesa de R$ 50,00 e duas avarias, uma cobrada (R$ 180,00) e uma assumida e consertada (R$ 120,00). */
async function chargedAndAbsorbedDamages(own: Lot): Promise<{ month: string; eventId: string }> {
  const month = tenantMonth(1);
  const date = dayOf(month, 15);
  const paid = await setupPaidEvent(own.api, { budget: { eventDate: date } });
  await addEventExpense(own.api, paid.eventId, 50, 'Lanche', date);
  const [toCharge, toAbsorb] = await damagedRental(own.api, { clientId: paid.clienteId, eventId: paid.eventId, deliveryDate: date, damaged: ['Damaged', 'Damaged'] });
  await assertOk(await resolveDamageReport(own.api, toCharge!.id, { resolution: 'ChargeClient', amount: 180, dueOn: tenantDayPlus(25), reason: 'Mau uso (massa)' }), 'cobrar a avaria (massa)');
  await assertOk(await resolveDamageReport(own.api, toAbsorb!.id, { resolution: 'Absorb', reason: 'Desgaste (massa)' }), 'assumir a avaria (massa)');
  await assertOk(await startDamageRepair(own.api, toAbsorb!.id), 'abrir o conserto (massa)');
  await assertOk(await markDamageRepaired(own.api, toAbsorb!.id, 120), 'concluir o conserto (massa)');
  return { month, eventId: paid.eventId };
}

/** FC-25 CE-06 na empresa própria: festa no mês seguinte com uma despesa datada do mês da carga, e uma despesa da empresa datada do mês da carga. */
async function expensesInAnotherMonth(own: Lot): Promise<{ month: string; previous: string; eventId: string }> {
  const [month, previous] = [tenantMonth(1), tenantMonth(0)];
  const eventId = await acceptedParty(own.api, dayOf(month, 10));
  await addEventExpense(own.api, eventId, 100, 'Transporte', tenantDayPlus(0));
  await addCompanyExpense(own.api, 75, 'Material', tenantDayPlus(0));
  return { month, previous, eventId };
}

// ──────────────── FC-11 a FC-18 (Etapa 566): um registro por cenário ────────────────

const rentalUrl = (lot: Lot, id: string, tab?: string) => `${lot.frontUrl}/app/rentals/${id}${tab ? `?tab=${tab}` : ''}`;
const portalLine = (c: { name: string; login: SeededLogin | null }) => `${c.name} (Portal: ${c.login!.email} · Senha: ${c.login!.password})`;

/**
 * A outra empresa COM o módulo de locação, para os cenários de isolamento que
 * pedem o módulo dos dois lados (FC-13 CE-05, FC-16 CE-03, FC-17 CE-05, FC-18 CE-03,
 * FC-19 CE-05, FC-20 CE-09, FC-21 CE-08, FC-22 CE-10, FC-23 CE-10, FC-24 CF-04 e CE-09): a
 * outra empresa da massa não tem a locação, e ligá-la lá mudaria a empresa que
 * os outros fluxos contam sem o módulo. Uma empresa própria, uma vez por lote,
 * com um colaborador com Portal e uma cadeira com uma unidade.
 */
function rentalOtherCompany(lot: Lot) {
  return lot.once('rentalOtherCompany', () =>
    inOwnCompany(lot, 'kloc', async (own) => {
      // Logo depois do signup o cache de entitlements está vazio: o SQL vale na hora.
      enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
      const [collaborator] = await ownCollaborators(own, 'outraloc', [{ portal: true }]);
      const typeName = `Cadeira de balanço ${own.id}`;
      const type = await apiCreateEquipmentType(own.api, { name: typeName, steps: CHAIR_STEPS });
      const unit = await apiCreateEquipmentUnit(own.api, type.id);
      return { collaborator: collaborator!, typeName, assetCode: unit.assetCode };
    }),
  );
}

/** A empresa SEM o módulo de locação (FC-13 CE-06, FC-18 CE-05, FC-20 CE-01, FC-21 CE-08, FC-23 CE-10), uma vez por lote: o estoque, um colaborador com Portal e uma festa aceita. */
function noRentalCompany(lot: Lot) {
  return lot.once('noRentalCompany', () =>
    inOwnCompany(lot, 'ksem', async (own) => {
      enableFeatureFlagDirect(own.company.tenantId, 'feature_stock');
      const [collaborator] = await ownCollaborators(own, 'semloc', [{ portal: true }]);
      const [party] = await acceptedEvents(own, 20, 1);
      return { collaborator: collaborator!, party: party! };
    }),
  );
}

/**
 * FC-11 na empresa do lote: a categoria do grupo Comunitário, uma festa paga
 * (aceita) para comparar, o orçamento comunitário em rascunho de uma escola e
 * três ações comunitárias já confirmadas com 10 crianças: a primeira com o
 * líder confirmado com Portal, a segunda com um colaborador só escalado e a
 * terceira concluída. A festa paga vem antes do colaborador novo, como no spec.
 */
async function communityActions(lot: Lot) {
  const categoryName = `Escola pública ${lot.id}`;
  const category = await apiCreateEventCategory(lot.api, { group: 'Comunitario', name: categoryName });
  const [paid] = await acceptedEvents(lot, 15, 1);
  const acts = await activities(lot);
  const school = await ownClient(lot, 'escola11');
  const draft = await apiCreateBudget(lot.api, { clientId: school.id, activityIds: [acts[0]!.id], eventDate: lot.freeDay(dayPlus(40)), childrenCount: 20, chargeMode: 'Community', eventCategoryId: category.id });
  const team = await ownCollaborators(lot, 'acao11', [{ portal: true }, {}, {}]);
  const action = async (day: number) => (await setupCommunityEvent(lot.api, { eventDate: lot.freeDay(dayPlus(day)), activityIds: [acts[1]!.id], childrenCount: 10 })).eventId;
  const withLeader = await action(20);
  await apiAssignCollaborator(lot.api, withLeader, team[0]!.id, { isLeader: true });
  await apiConfirmCollaborator(lot.api, withLeader, team[0]!.id);
  const escalated = await action(27);
  await apiAssignCollaborator(lot.api, escalated, team[1]!.id);
  const done = await action(34);
  await apiAssignCollaborator(lot.api, done, team[2]!.id, { isLeader: true });
  await apiConfirmCollaborator(lot.api, done, team[2]!.id);
  await apiStartEvent(lot.api, done);
  await apiCompleteEvent(lot.api, done);
  return { categoryName, paid: paid!, school: school.name, draftId: draft.id, team, withLeader, escalated, done };
}

/** FC-11 CE-06: na outra empresa da massa, uma ação comunitária de hoje com despesa de R$ 999,00. */
async function otherCompanyCommunityAction(lot: Lot): Promise<OtherCompany> {
  const other = await otherCompanyWithData(lot);
  const api = await extraCompanyApi(other);
  try {
    const today = tenantDayPlus(0);
    const action = await setupCommunityEvent(api, { eventDate: tenantDayPlus(10) });
    await apiPatchEvent(api, action.eventId, { eventDate: today });
    await addEventExpense(api, action.eventId, 999, 'Transporte', today);
  } finally {
    await api.dispose();
  }
  return other;
}

/**
 * FC-12 na empresa do lote, com a locação ligada: o tipo principal (três
 * passos e dois acessórios), a "Caixa de som" sem nada a preparar com uma
 * unidade livre, o tipo com o passo que exige foto e o tipo com o passo da
 * montagem no local; quatro festas aceitas, cada uma com uma locação do tipo
 * principal, e quatro locações avulsas, cada uma no estado do cenário dela.
 */
async function rentalPreparation(lot: Lot) {
  await feature(lot, 'feature_equipment_rental');
  const main = await apiCreateEquipmentType(lot.api, { name: `Pula-pula da preparação ${lot.id}`, steps: INFLATABLE_STEPS, requirements: PARTY_RENTAL_REQUIREMENTS });
  const plainName = `Caixa de som ${lot.id}`;
  const plain = await apiCreateEquipmentType(lot.api, { name: plainName, steps: [], requirements: [] });
  await apiCreateEquipmentUnit(lot.api, plain.id);
  const photo = await apiCreateEquipmentType(lot.api, { name: `Tobogã com foto ${lot.id}`, steps: INFLATABLE_STEPS.map((s, i) => (i === 0 ? { ...s, requiresPhoto: true } : s)) });
  const onSite = await apiCreateEquipmentType(lot.api, {
    name: `Castelo com montagem ${lot.id}`,
    steps: [...INFLATABLE_STEPS, { title: 'Ancorar com estacas ou sacos de areia', category: 'Safety', isMandatory: true, stage: 'OnSite' }],
  });
  const preparing: RentalStatus[] = ['Reserved', 'Confirmed', 'Preparing'];
  const parties = await acceptedEvents(lot, 20, 4);
  return {
    mainName: main.name,
    plainName,
    parties,
    cf01: await prepRental(lot, main, { event: parties[0]! }, []),
    cf02: await prepRental(lot, main, { event: parties[1]! }, preparing),
    ce02: await prepRental(lot, main, { event: parties[2]! }, ['Reserved']),
    ce04: await prepRental(lot, main, { event: parties[3]! }, ['Reserved']),
    ce01: await prepRental(lot, main, { day: 25 }, preparing),
    ce03: await prepRental(lot, main, { day: 26 }, preparing, true),
    ce06: await prepRental(lot, photo, { day: 27 }, ['Reserved']),
    ce07: await prepRental(lot, onSite, { day: 28 }, []),
  };
}

/**
 * FC-11 na empresa própria: no dia da carga, a festa paga (antes do nível de
 * colaborador, como no spec), a ação comunitária concluída com o líder do
 * fluxo, cachê fixo de R$ 150,00, bônus de R$ 50,00 e despesa de transporte de
 * R$ 80,00, e a segunda ação, cancelada, com despesa de R$ 500,00. As ações
 * nascem no futuro (a confirmação pede data à frente) e a data volta para hoje.
 */
async function communityMonth(own: Lot) {
  const today = tenantDayPlus(0);
  const [cs, acts] = [await clients(own), await activities(own)];
  const paid = await setupAcceptedEvent(own.api, { clientId: cs[0]!.id, activityIds: [acts[0]!.id], budget: { eventDate: today, eventLocation: own.rng.pick(VENUES) } });
  const paidTotal = (await apiGetPaymentSummary(own.api, paid.eventId)).eventTotal;
  const [leader] = await ownCollaborators(own, 'lider11', [{}]);
  const action = await setupCommunityEvent(own.api, { eventDate: tenantDayPlus(10), activityIds: [acts[1]!.id] });
  await apiPatchEvent(own.api, action.eventId, { eventDate: today });
  await apiAssignCollaborator(own.api, action.eventId, leader!.id, { isLeader: true });
  await apiConfirmCollaborator(own.api, action.eventId, leader!.id);
  for (const [kind, value] of [['FixedAmount', 150], ['Bonus', 50]] as const) {
    const notes = kind === 'Bonus' ? 'Ficou além do horário (massa)' : null;
    await assertOk(await own.api.post(`/api/events/${action.eventId}/commissions`, { data: { collaboratorId: leader!.id, kind, value, notes } }), 'lançar o cachê (massa FC-11)');
  }
  await addEventExpense(own.api, action.eventId, 80, 'Transporte', today);
  await apiStartEvent(own.api, action.eventId);
  await apiCompleteEvent(own.api, action.eventId);
  const cancelled = await setupCommunityEvent(own.api, { eventDate: tenantDayPlus(12), activityIds: [acts[2]!.id] });
  await apiPatchEvent(own.api, cancelled.eventId, { eventDate: today });
  await addEventExpense(own.api, cancelled.eventId, 500, 'Transporte', today);
  await apiCancelEvent(own.api, cancelled.eventId, 'Escola remarcou (massa)');
  return { paid: { id: paid.eventId, clientName: cs[0]!.name, total: paidTotal }, leader: leader!.name, actionId: action.eventId, cancelledId: cancelled.eventId };
}

/** Os acessórios do tipo principal da FC-12: um obrigatório e um de transporte, opcional. */
const PARTY_RENTAL_REQUIREMENTS: SetupRequirementInput[] = [
  { name: 'Extensão', category: 'Power', isMandatory: true },
  { name: 'Lona de chão', category: 'Transport', isMandatory: false },
];

/**
 * FC-12: uma locação de uma unidade nova do tipo, ligada à festa (ou avulsa,
 * entregue em `day` dias), levada pelos status dados; `doneMandatory` marca
 * como feitos os itens obrigatórios da preparação. Devolve a linha da nota.
 */
async function prepRental(lot: Lot, type: { id: string; name: string }, where: { event?: SeededEvent; day?: number }, statuses: RentalStatus[], doneMandatory = false): Promise<string> {
  const [client] = await clients(lot);
  const unit = await apiCreateEquipmentUnit(lot.api, type.id);
  const deliveryDate = where.event?.eventDate ?? dayPlus(where.day!);
  const rental = await apiCreateRental(lot.api, { clientId: where.event?.clientId ?? client!.id, eventId: where.event?.id ?? null, deliveryDate, unitIds: [unit.id] });
  if (statuses.length) await apiTransitionRental(lot.api, rental.id, ...statuses);
  if (doneMandatory) {
    for (const check of preparationChecks(await apiGetRentalPreparation(lot.api, rental.id)).filter((c) => c.isMandatory)) {
      await assertOk(await completePreparationCheck(lot.api, rental.id, check.id, 'Done'), 'marcar o obrigatório da preparação (massa FC-12)');
    }
  }
  const party = where.event ? ` · ligada à festa de ${where.event.clientName}: ${eventUrl(lot, where.event.id)}` : ' · avulsa';
  return `${rental.rentalNumber} · ${type.name} (patrimônio ${unit.assetCode}) · entrega em ${brDate(deliveryDate)}${party} · ${rentalUrl(lot, rental.id)}`;
}

/** Os acessórios do tipo da locação C do FC-13: só "Levar", sem limpeza nem revisão. */
const CARRY_ONLY_REQUIREMENTS: SetupRequirementInput[] = [
  { name: 'carregador', category: 'Equipment', isMandatory: true },
  { name: 'extensão', category: 'Power', isMandatory: true },
  { name: 'microfone', category: 'Accessory', isMandatory: true },
];

/**
 * FC-13 na empresa própria (o sino de quem gerencia recebe os avisos de todas
 * as locações da empresa, e o CE-02 marca todos como lidos): a locação e o
 * WhatsApp ligados, os logins de perfil, o responsável (Portal e telefone, com
 * a conversa aberta no WhatsApp da empresa) e um segundo colaborador com
 * Portal; cinco locações com entrega em 7 dias (a A3 com a manutenção marcada
 * para hoje e a A5 para daqui a 3 dias, as duas com o responsável), a B com
 * entrega amanhã e a C amanhã, só com acessórios; e a rotina diária disparada.
 */
async function preparationReminders(own: Lot) {
  const t = own.company.tenantId;
  enableFeatureFlagDirect(t, 'feature_equipment_rental');
  enableWhatsAppFeaturesDirect(t);
  const { phoneNumberId } = seedConnectedWhatsappTenantDirect(t);
  const logins = await roleUsers(own);
  const cs = await clients(own);
  const [responsible, second] = await ownCollaborators(own, 'resp13', [{ portal: true }, { portal: true }]);
  await receiveInbound(phoneNumberId, toE164Br(responsible!.phone), 'Oi, sou da equipe');
  let n = 0;
  const reserve = async (label: string, day: number, opts: { requirements?: SetupRequirementInput[] } = {}) => {
    const r = await setupReservedRental(own.api, t, {
      clientId: cs[n++ % cs.length]!.id,
      deliveryDate: tenantDayPlus(day),
      typeName: `Pula-pula ${label} ${own.id}`,
      enableAddOn: false,
      ...(opts.requirements ? { steps: [], requirements: opts.requirements } : {}),
    });
    return { id: r.rental.id, line: `${r.rental.rentalNumber} · ${r.type.name} (patrimônio ${r.unit.assetCode}) · entrega em ${brDate(tenantDayPlus(day))} · ${rentalUrl(own, r.rental.id, 'preparation')}` };
  };
  const a = [await reserve('A1', 7), await reserve('A2', 7), await reserve('A3', 7), await reserve('A4', 7), await reserve('A5', 7)];
  const b = await reserve('B', 1);
  const c = await reserve('C', 1, { requirements: CARRY_ONLY_REQUIREMENTS });
  await assertOk(await scheduleRentalPreparation(own.api, a[2]!.id, { date: tenantDayPlus(0), responsibleCollaboratorId: responsible!.id, notifyChannels: ['Portal'] }), 'marcar a manutenção da A3 (massa FC-13)');
  await assertOk(await scheduleRentalPreparation(own.api, a[4]!.id, { date: tenantDayPlus(3), responsibleCollaboratorId: responsible!.id, notifyChannels: ['Portal'] }), 'marcar a manutenção da A5 (massa FC-13)');
  await apiTriggerDailyJob(own.api);
  return { phoneNumberId, logins, responsible: responsible!, second: second!, a, b, c };
}

/** Os passos do produto reutilizável da FC-14: dois obrigatórios e um opcional. */
const BALL_PIT_STEPS: PreparationStepInput[] = [
  { title: 'Lavar as bolinhas', category: 'Cleaning', isMandatory: true },
  { title: 'Conferir a rede de proteção', category: 'Safety', isMandatory: true },
  { title: 'Secar ao sol', category: 'Cleaning', isMandatory: false },
];

interface MaterialPrepItem {
  id: string;
  productId: string | null;
  preparation: Array<{ id: string; title: string; isMandatory: boolean }>;
}

/**
 * FC-14 na empresa própria (o lembrete de material 2 dias antes vale para a
 * empresa inteira): o WhatsApp ligado, os logins de perfil, uma atividade e,
 * DEPOIS das festas, o reutilizável "Piscina de bolinhas" vinculado a ela, com
 * a mudança de crianças que leva os passos ao item de cada festa (como no
 * spec). Três festas daqui a 10 dias e quatro daqui a 2, cada uma na equipe e
 * no estado que o cenário dela pede; no fim, a rotina diária (o lembrete D-2).
 */
async function reusablePreparation(own: Lot) {
  const t = own.company.tenantId;
  enableWhatsAppFeaturesDirect(t);
  const { phoneNumberId } = seedConnectedWhatsappTenantDirect(t);
  await apiSetSettingParameter(own.api, 'EVENT_MATERIAL_CHECKLIST_REMINDER_DAYS', 2);
  const logins = await roleUsers(own);
  const activity = { name: `Piscina de bolinhas na festa ${own.id}`, id: '' };
  activity.id = (await apiCreateActivity(own.api, { name: activity.name, price: 50 })).id;
  const days = [10, 10, 10, 2, 2, 2, 2];
  const parties = await acceptedEventsAt(own, days.map((d) => ({ date: tenantDayPlus(d), startTime: '14:00', endTime: '18:00', activity, fixedDate: true })));
  const productName = `Piscina de bolinhas ${own.id}`;
  const product = await apiCreateProduct(own.api, {
    name: productName,
    isReusable: true,
    unitCost: 300,
    activityProducts: [{ activityId: activity.id, qtyPerChild: 0, isChecklistOnly: true }],
    preparationSteps: BALL_PIT_STEPS,
  });
  const items: MaterialPrepItem[] = [];
  for (const p of parties) {
    await apiPatchEvent(own.api, p.id, { childrenCount: 18 });
    const res = await own.api.get(`/api/events/${p.id}/material-checklist`);
    await assertOk(res, 'GET material-checklist (massa FC-14)');
    const item = (await readJson<{ groups: Array<{ items: MaterialPrepItem[] }> }>(res)).groups.flatMap((g) => g.items).find((i) => i.productId === product.id);
    if (!item) throw new Error(`massa FC-14: ${productName} fora da lista de materiais da festa ${p.id}`);
    items.push(item);
  }
  const team = await ownCollaborators(own, 'mat14', [{ portal: true }, { portal: true }, { portal: true }, { portal: true }, { portal: true }]);
  const staff = async (party: number, member: number, confirm: boolean) => {
    await apiAssignCollaborator(own.api, parties[party]!.id, team[member]!.id, { isLeader: confirm });
    if (confirm) await apiConfirmCollaborator(own.api, parties[party]!.id, team[member]!.id);
  };
  const step = (party: number, title: string, body: { status: 'Done' | 'NotApplicable'; notes?: string }) =>
    own.api.post(`/api/events/${parties[party]!.id}/material-checklist/items/${items[party]!.id}/preparation/${items[party]!.preparation.find((s) => s.title === title)!.id}/complete`, { data: body });
  const checkItem = (party: number) => own.api.post(`/api/events/${parties[party]!.id}/material-checklist/items/${items[party]!.id}/check`, { data: {} });

  await staff(0, 0, true); // CF-01
  await staff(1, 1, true); // CE-01
  await staff(2, 3, true); // CE-02: o terceiro, confirmado
  await staff(2, 2, false); // CE-02: escalado, sem responder
  for (const title of ['Lavar as bolinhas', 'Conferir a rede de proteção']) await assertOk(await step(2, title, { status: 'Done' }), 'passo da preparação (massa FC-14)');
  await assertOk(await checkItem(2), 'conferir o item (massa FC-14)');
  await assertOk(await step(4, 'Lavar as bolinhas', { status: 'Done' }), 'passo da preparação (massa FC-14)'); // CE-06
  await assertOk(await step(4, 'Conferir a rede de proteção', { status: 'NotApplicable', notes: 'Rede trocada ontem' }), 'passo "Não se aplica" (massa FC-14)');
  await assertOk(await checkItem(4), 'conferir o item (massa FC-14)');
  await staff(5, 4, true); // CF-03
  await receiveInbound(phoneNumberId, toE164Br(team[4]!.phone), 'Oi, sou da equipe');
  await apiTriggerDailyJob(own.api);
  return { phoneNumberId, logins, productName, activityName: activity.name, parties, team };
}

/**
 * FC-15: a empresa própria com o WhatsApp e a locação ligados logo depois do
 * signup e, com `assistant`, o assistente do colaborador pelo WhatsApp ligado
 * (sem ele, o padrão, o WhatsApp pede a ciência pelo Portal). Devolve o número
 * da empresa no simulador.
 */
async function acknowledgementCompany(own: Lot, assistant: boolean): Promise<string> {
  enableWhatsAppFeaturesDirect(own.company.tenantId);
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const phoneNumberId = seedWhatsappChannelDirect(own.company.tenantId);
  if (assistant) {
    await assertOk(
      await own.api.put('/api/collaborator-assistant/whatsapp-config', { data: { enabled: true, requirePhoneVerification: false, whatsappCommissionsEnabled: true, whatsappLeaderPhoneEnabled: true } }),
      'ligar o assistente do colaborador (massa FC-15)',
    );
  }
  return phoneNumberId;
}

/** Encaminha ao colaborador o aviso "Marque a data da manutenção" que o dono recebeu na reserva da locação. */
async function forwardDueNotice(own: Lot, rentalId: string, collaboratorId: string, channels: Array<'Portal' | 'WhatsApp'>): Promise<void> {
  const notice = (await apiListNotifications(own.api)).find((n) => n.type === 'RentalPreparationDue' && n.contextEntityId === rentalId);
  if (!notice) throw new Error(`massa FC-15: a locação ${rentalId} não gerou o aviso da manutenção`);
  await assertOk(await own.api.post(`/api/notifications/${notice.id}/forward`, { data: { collaboratorId, channels, note: null } }), 'encaminhar o aviso (massa FC-15)');
}

/** Locação reservada com entrega em 7 dias (o aviso da manutenção nasce na reserva) de um tipo novo. */
async function dueRental(own: Lot, label: string, clientId: string): Promise<{ id: string; line: string }> {
  const r = await setupReservedRental(own.api, own.company.tenantId, { clientId, deliveryDate: tenantDayPlus(7), typeName: `Pula-pula ${label} ${own.id}`, enableAddOn: false });
  return { id: r.rental.id, line: `${r.rental.rentalNumber} · ${r.type.name} · entrega em ${brDate(tenantDayPlus(7))} · ${rentalUrl(own, r.rental.id)}` };
}

/**
 * FC-15 na empresa própria com o assistente: o usuário que era Gestor na
 * reserva e passou a Financeiro, três colaboradores com Portal (o primeiro com
 * a conversa aberta no WhatsApp da empresa), um sem Portal e sem telefone e
 * cinco locações, cada uma com o aviso da manutenção na caixa do dono: a R2 já
 * encaminhada pelo WhatsApp ao primeiro, que respondeu "ciente"; a R3 e a R4
 * encaminhadas pelo Portal ao segundo e ao terceiro, ainda sem ciência.
 */
async function acknowledgements(own: Lot) {
  const t = own.company.tenantId;
  const phoneNumberId = await acknowledgementCompany(own, true);
  const financial = seedUserWithRoleDirect({ tenantId: t, role: 'Manager', emailPrefix: `financeiro15.${own.id}` });
  const cs = await clients(own);
  const [main, ce04, ce05] = await ownCollaborators(own, 'ciencia15', [{ portal: true }, { portal: true }, { portal: true }]);
  const [nobody] = randomPeople(own.rng, own.id, 1, 'semportal15');
  await assertOk(await own.api.post('/api/collaborators', { data: { name: nobody!.name, role: 'Recreador', email: nobody!.email, phone: null, address: null } }), 'colaborador sem Portal nem telefone (massa FC-15)');
  await receiveInbound(phoneNumberId, toE164Br(main!.phone), 'Oi, sou da equipe');
  const rentals: Array<{ id: string; line: string }> = [];
  for (let i = 0; i < 5; i++) rentals.push(await dueRental(own, `R${i + 1}`, cs[i % cs.length]!.id));
  await forwardDueNotice(own, rentals[1]!.id, main!.id, ['WhatsApp']);
  await receiveInbound(phoneNumberId, toE164Br(main!.phone), 'ciente');
  await forwardDueNotice(own, rentals[2]!.id, ce04!.id, ['Portal']);
  await forwardDueNotice(own, rentals[3]!.id, ce05!.id, ['Portal']);
  setUserRoleDirect(userIdByEmailDirect(financial.email), 'Financial');
  return { phoneNumberId, financial, main: main!, ce04: ce04!, ce05: ce05!, nobody: nobody!.name, rentals };
}

/** FC-15 CE-06 na empresa própria SEM o assistente: o aviso já encaminhado pelo Portal e pelo WhatsApp, e o colaborador respondeu "ciente". */
async function acknowledgementsWithoutAssistant(own: Lot) {
  const phoneNumberId = await acknowledgementCompany(own, false);
  const [collaborator] = await ownCollaborators(own, 'semassist15', [{ portal: true }]);
  await receiveInbound(phoneNumberId, toE164Br(collaborator!.phone), 'Oi, sou da equipe');
  const [client] = await clients(own);
  const rental = await dueRental(own, 'R1', client!.id);
  await forwardDueNotice(own, rental.id, collaborator!.id, ['Portal', 'WhatsApp']);
  await receiveInbound(phoneNumberId, toE164Br(collaborator!.phone), 'ciente');
  return { phoneNumberId, collaborator: collaborator!, rental };
}

/**
 * FC-16 na empresa própria (a rota do dia junta as locações do dia da empresa
 * inteira, e o contador de envios do WhatsApp é dela): a locação e o WhatsApp
 * ligados, com a mensagem-modelo do aviso encaminhado aprovada; três veículos;
 * seis colaboradores (quatro com Portal; o motorista do CF-04 com a conversa
 * aberta, o ajudante sem); três festas com locações ligadas e cinco locações
 * avulsas, cada uma no estado que o cenário pede.
 */
async function transportCompany(own: Lot) {
  const t = own.company.tenantId;
  enableFeatureFlagDirect(t, 'feature_equipment_rental');
  enableWhatsAppFeaturesDirect(t);
  // Corpo em ASCII, como no spec: o modelo vai ao catálogo do simulador.
  const template = ensureTriggerWhatsAppTemplateDirect({
    trigger: 'CollaboratorNoticeForwarded',
    namePrefix: 'aviso_encaminhado_massa',
    body: 'Ola, {{1}}! Voce recebeu um aviso: {{2}}. Veja no Portal: {{3}}',
    variables: ['nome', 'titulo', 'link'],
  });
  const { phoneNumberId } = seedConnectedWhatsappTenantDirect(t, [template.id]);
  const logins = await roleUsers(own);
  const cs = await clients(own);
  const vehicles = [];
  for (const name of [`Fiorino ${own.id}`, `Kombi ${own.id}`, `Van ${own.id}`]) vehicles.push(await apiCreateVehicle(own.api, { name }));
  const [v1, v2, v3] = vehicles as [{ id: string; name: string }, { id: string; name: string }, { id: string; name: string }];
  const team = await ownCollaborators(own, 'transp16', [{ portal: true }, { portal: true }, { portal: true }, { portal: true }, {}, {}]);
  const [d1, d2, helper, d3, d4, d5] = team as [(typeof team)[0], (typeof team)[0], (typeof team)[0], (typeof team)[0], (typeof team)[0], (typeof team)[0]];
  await receiveInbound(phoneNumberId, toE164Br(d2.phone), 'Oi, sou o motorista');
  let n = 0;
  const rental = async (name: string, date: string, opts: { event?: SeededEvent; address?: Record<string, unknown> } = {}) => {
    const r = await setupReservedRental(own.api, t, {
      clientId: opts.event?.clientId ?? cs[n++ % cs.length]!.id,
      eventId: opts.event?.id ?? null,
      deliveryDate: date,
      typeName: `${name} ${own.id}`,
      steps: [],
      enableAddOn: false,
      ...(opts.address ? { deliveryAddress: opts.address } : {}),
    });
    return { id: r.rental.id, line: `${r.rental.rentalNumber} · ${r.type.name} · entrega em ${brDate(date)} · ${rentalUrl(own, r.rental.id, 'transport')}` };
  };
  const [f1, f2, f3] = (await acceptedEventsAt(own, [20, 21, 22].map((d) => ({ date: tenantDayPlus(d) })))) as [SeededEvent, SeededEvent, SeededEvent];
  const cf01 = await rental('Pula-pula da festa', f1.eventDate, { event: f1 });
  const ce02 = await rental('Tobogã da festa', f2.eventDate, { event: f2 });
  const ce05 = [await rental('Cama elástica da festa', f3.eventDate, { event: f3 }), await rental('Piscina de bolinhas da festa', f3.eventDate, { event: f3 })];
  const cf02Date = tenantDayPlus(23);
  const cf02 = await rental('Castelo inflável', cf02Date);
  await apiPutRentalLogistics(own.api, cf02.id, completeLegs({ date: cf02Date, vehicleId: v3.id, driverId: d1.id }));
  const routeDate = tenantDayPlus(26);
  const route = [];
  for (const name of ['Gangorra A', 'Balanço B', 'Escorregador C']) route.push(await rental(name, routeDate, { address: await fakeAddressWithCoordinates() }));
  await apiPutRentalLogistics(own.api, route[0]!.id, completeLegs({ date: routeDate, vehicleId: v1.id, driverId: d4.id }));
  await apiPutRentalLogistics(own.api, route[1]!.id, completeLegs({ date: routeDate, vehicleId: v2.id, driverId: d5.id }));
  const noCrew = await rental('Pula-pula sem equipe', tenantDayPlus(27));
  // CE-03: locação própria sem transporte (a do CF-01 ganha transporte no cenário).
  const ce03 = await rental('Gira-gira do isolamento', tenantDayPlus(29));
  const cf04Date = tenantDayPlus(28);
  const street = `Rua do Transporte ${own.id}`;
  const number = String(own.rng.int(100, 999));
  const cf04 = await rental('Tobogã inflável', cf04Date, { address: { ...fakeAddress(), street, number } });
  await apiPutRentalLogistics(own.api, cf04.id, completeLegs({ date: cf04Date, vehicleId: v3.id, driverId: d2.id, helperIds: [helper.id] }));
  return { phoneNumberId, logins, v1, v2, v3, d1, d2, helper, d3, d4, d5, f1, f2, f3, cf01, ce02, ce03, ce05, cf02, route, routeDate, noCrew, cf04, address: `${street}, ${number}` };
}

/** Um passo obrigatório por cadeira (FC-17): a preparação nasce com um item por unidade. */
const CHAIR_STEPS: PreparationStepInput[] = [{ title: 'Higienizar o assento', category: 'Cleaning', isMandatory: true }];

/**
 * FC-17 na empresa própria (os patrimônios são únicos na empresa, e a lista de
 * avarias é dela): um tipo de cadeira por cenário, com as unidades em lote e
 * as locações no estado de partida de cada um. A unidade "com avaria aberta"
 * volta de outra locação, concluída, com a cadeira apontada como avariada.
 */
async function chairsCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const logins = await roleUsers(own);
  const cs = await clients(own);
  const typeWith = async (name: string, prefix: string, units: number, steps = CHAIR_STEPS) => {
    const type = await apiCreateEquipmentType(own.api, { name: `${name} ${own.id}`, steps });
    const list = units ? await apiCreateEquipmentUnitBatch(own.api, { equipmentTypeId: type.id, quantity: units, assetCodePrefix: prefix }) : [];
    return { ...type, units: list, codes: list.map((u) => u.assetCode).join(', ') };
  };
  const rentalOf = async (unitIds: string[], day: number, client = 0) => {
    const draft = await apiCreateRental(own.api, { clientId: cs[client % cs.length]!.id, deliveryDate: tenantDayPlus(day), unitIds });
    await apiTransitionRental(own.api, draft.id, 'Reserved');
    return apiGetRental(own.api, draft.id);
  };
  const doneAll = async (rentalId: string) => {
    for (const check of preparationChecks(await apiGetRentalPreparation(own.api, rentalId))) {
      await assertOk(await completePreparationCheck(own.api, rentalId, check.id, 'Done'), 'marcar a preparação (massa FC-17)');
    }
  };
  const leaveDamaged = async (unitId: string, day: number) => {
    const r = await rentalOf([unitId], day, 2);
    await doneAll(r.id);
    await apiTransitionRental(own.api, r.id, 'Confirmed', 'Preparing');
    await assertOk(await inspectRentalBatch(own.api, r.id, { type: 'Outbound' }), 'inspeção de saída (massa FC-17)');
    await apiTransitionRental(own.api, r.id, 'Dispatched', 'Delivered', 'InUse', 'Returned');
    await assertOk(await inspectRentalBatch(own.api, r.id, { type: 'Inbound', exceptions: [{ rentalItemId: r.items[0]!.id, condition: 'Damaged', notes: 'Assento rachado' }] }), 'inspeção de volta (massa FC-17)');
    await apiTransitionRental(own.api, r.id, 'Completed');
  };
  const line = (r: { id: string; rentalNumber: string }, day: number, what: string) => `${r.rentalNumber} · entrega em ${brDate(tenantDayPlus(day))} · ${what} · ${rentalUrl(own, r.id)}`;

  const cf01 = await typeWith('Cadeira infantil', '', 0);
  const ce01 = await typeWith('Banquinho', 'BAN-', 22);
  const cf02 = await typeWith('Cadeira dobrável', 'DOB-', 4);
  await leaveDamaged(cf02.units[3]!.id, 10);
  const cf02Rental = await rentalOf([cf02.units[0]!.id, cf02.units[1]!.id], 20);
  const ce03 = await typeWith('Cadeira de praia', 'PRA-', 4);
  await leaveDamaged(ce03.units[3]!.id, 12);
  const ce04 = await typeWith('Cadeira alta', 'ALT-', 3);
  const ce04Rental = await rentalOf([ce04.units[0]!.id, ce04.units[1]!.id], 30);
  const failedItem = ce04Rental.items.find((i) => i.equipmentUnitId === ce04.units[0]!.id)!;
  const failedCheck = (await apiGetRentalPreparation(own.api, ce04Rental.id)).units.find((u) => u.rentalItemId === failedItem.id)!.checks[0]!;
  await assertOk(await completePreparationCheck(own.api, ce04Rental.id, failedCheck.id, 'Failed', 'Assento quebrado'), 'item que falhou (massa FC-17)');
  const ce05 = await typeWith('Cadeira de balanço', 'BAL-', 3);
  const ce05Rental = await rentalOf([ce05.units[0]!.id, ce05.units[1]!.id], 40);
  const ce02 = await typeWith('Cadeira empilhável', 'EMP-', 3);
  const ce02Rental = await rentalOf([ce02.units[0]!.id, ce02.units[1]!.id], 60);
  await doneAll(ce02Rental.id);
  await apiTransitionRental(own.api, ce02Rental.id, 'Confirmed', 'Preparing');
  await assertOk(await inspectRentalBatch(own.api, ce02Rental.id, { type: 'Outbound' }), 'inspeção de saída (massa FC-17)');
  const cf03 = await typeWith('Cadeira de festa', 'FES-', 20);
  const cf03Rental = await rentalOf(cf03.units.map((u) => u.id), 70, 1);
  await doneAll(cf03Rental.id);
  await apiTransitionRental(own.api, cf03Rental.id, 'Confirmed', 'Preparing');
  await assertOk(await inspectRentalBatch(own.api, cf03Rental.id, { type: 'Outbound' }), 'inspeção de saída (massa FC-17)');
  await apiTransitionRental(own.api, cf03Rental.id, 'Dispatched', 'Delivered', 'InUse', 'Returned');
  const ce06 = await typeWith('Mesinha', 'MES-', 2, []);
  const ce06Rental = await rentalOf(ce06.units.map((u) => u.id), 80, 1);
  await returnRentalWithDamages(own.api, ce06Rental.id, [{ rentalItemId: ce06Rental.items[0]!.id, condition: 'Damaged', notes: 'Perna torta' }]);
  return {
    logins,
    client: cs[0]!.name,
    cf01: { label: `Tipo ${cf01.name}`, detail: `sem unidades · passo de preparação "Higienizar o assento" (obrigatório) · cliente para a locação: ${cs[0]!.name}` },
    ce01: { label: `Tipo ${ce01.name}`, detail: `22 unidades, de ${ce01.units[0]!.assetCode} a ${ce01.units.at(-1)!.assetCode}` },
    cf02: { label: `Locação de ${cf02.name} (reservada)`, detail: line(cf02Rental, 20, `2 unidades (${cf02.units[0]!.assetCode} e ${cf02.units[1]!.assetCode}), preparação pendente · do tipo, ${cf02.units[2]!.assetCode} livre e ${cf02.units[3]!.assetCode} livre com avaria aberta`) },
    ce03: { label: `Tipo ${ce03.name}`, detail: `4 unidades (${ce03.codes}): ${ce03.units[3]!.assetCode} livre com avaria aberta, as outras três livres` },
    ce04: { label: `Locação de ${ce04.name} com item que falhou (reservada)`, detail: line(ce04Rental, 30, `"Higienizar o assento" de ${ce04.units[0]!.assetCode} marcado "Falhou" com "Assento quebrado" · ${ce04.units[2]!.assetCode} livre`) },
    ce05: { label: `Locação de ${ce05.name} (reservada)`, detail: line(ce05Rental, 40, `2 unidades (${ce05.units[0]!.assetCode} e ${ce05.units[1]!.assetCode}) · ${ce05.units[2]!.assetCode} livre`) },
    ce02: { label: `Locação de ${ce02.name} com a inspeção de saída (em preparação)`, detail: line(ce02Rental, 60, `2 unidades (${ce02.units[0]!.assetCode} e ${ce02.units[1]!.assetCode}), preparação feita e inspeção de saída registrada · unidade de reserva ${ce02.units[2]!.assetCode} livre`) },
    cf03: { label: `Locação das 20 cadeiras (retornada): ${cf03.name}`, detail: line(cf03Rental, 70, `20 unidades (${cf03.units[0]!.assetCode} a ${cf03.units.at(-1)!.assetCode}), preparada, inspecionada na saída, entregue e usada, sem a inspeção de retorno`) },
    ce06: { label: `Locação com o retorno já inspecionado (retornada): ${ce06.name}`, detail: line(ce06Rental, 80, `2 unidades (${ce06.codes}): ${ce06.units[0]!.assetCode} voltou avariada ("Perna torta"), com uma avaria aberta`) },
  };
}

/**
 * FC-18 na empresa própria: a locação e o estoque ligados, o Gerente e o
 * Financeiro criados ANTES das avarias (o aviso vai a quem gerencia no instante
 * em que ela nasce) e o reutilizável "Cadeirinha" de R$ 25,00 numa atividade;
 * uma festa quitada por cenário que a consome: com uma locação ligada que voltou
 * com uma unidade avariada (a do CE-07 sem nenhuma foto, que a carga removeu
 * antes da decisão), ou concluída com uma cadeirinha a menos na conferência.
 */
async function damagesCompany(own: Lot) {
  const t = own.company.tenantId;
  enableFeatureFlagDirect(t, 'feature_stock');
  enableFeatureFlagDirect(t, 'feature_equipment_rental');
  const logins = await roleUsers(own);
  const [cs, acts] = [await clients(own), await activities(own)];
  const material = await setupReusableMaterialActivity(own.api, { unitCost: 25, productName: `Cadeirinha ${own.id}` });
  let n = 0;
  const paidParty = async (day: number, activityId?: string) => {
    const date = own.freeDay(dayPlus(day));
    const client = cs[n % cs.length]!;
    const p = await setupPaidEvent(own.api, { clientId: client.id, activityIds: [activityId ?? acts[n++ % acts.length]!.id], budget: { eventDate: date, eventLocation: own.rng.pick(VENUES) } });
    return { id: p.eventId, clientId: p.clienteId, clientName: client.name, date };
  };
  const withDamage = async (day: number) => {
    const party = await paidParty(day);
    const [report] = await damagedRental(own.api, { clientId: party.clientId, eventId: party.id, deliveryDate: party.date, damaged: ['Damaged'] });
    return { party, report: report! };
  };
  const withLoss = async (day: number) => {
    const party = await paidParty(day, material.activityId);
    await completeEventWithMaterialLoss(own.api, t, party.id, { productId: material.productId, extra: 1 });
    return party;
  };
  const cf01 = await withDamage(20);
  const cf02 = await withDamage(22);
  const ce01 = await withDamage(24);
  const shared = await withDamage(26);
  const cf03 = await withLoss(28);
  const ce04 = await withLoss(30);
  const ce07 = await withDamage(32);
  for (const photo of await apiListRentalPhotos(own.api, ce07.report.rentalId)) {
    await assertOk(await own.api.delete(`/api/rentals/${ce07.report.rentalId}/photos/${photo.id}`), 'remover a foto da avaria (massa FC-18)');
  }
  return { logins, productName: material.productName, cf01, cf02, ce01, shared, cf03, ce04, ce07 };
}

// ──────────────── FC-19 a FC-38 (Etapa 566, G3c): um registro por cenário ────────────────

const damageUrl = (lot: Lot, id: string) => `${lot.frontUrl}/app/rentals/damage-reports/${id}`;

/** Leva uma locação reservada pela saída (inspeção de saída em lote) até "Em uso" ou "Retornada", sem a inspeção de volta. */
async function rentalOut(own: Lot, rentalId: string, until: 'InUse' | 'Returned'): Promise<void> {
  await apiTransitionRental(own.api, rentalId, 'Confirmed', 'Preparing');
  await assertOk(await inspectRentalBatch(own.api, rentalId, { type: 'Outbound' }), 'inspeção de saída (massa)');
  await apiTransitionRental(own.api, rentalId, 'Dispatched', 'Delivered', 'InUse');
  if (until === 'Returned') await apiTransitionRental(own.api, rentalId, 'Returned');
}

/**
 * FC-19 na empresa própria (as despesas e o custo da ação são da empresa): a
 * locação e o estoque ligados, os logins de perfil e o reutilizável "Cadeirinha"
 * de R$ 25,00 na atividade das ações. Três ações comunitárias cuja locação de dois
 * pula-pulas voltou com a lona rasgada e o soprador queimado (a última já com o
 * conserto de R$ 150,00 e a baixa de R$ 300,00), duas concluídas com uma
 * cadeirinha a menos na conferência e uma festa aceita com despesa, para comparar.
 */
async function communityDamagesCompany(own: Lot) {
  const t = own.company.tenantId;
  enableFeatureFlagDirect(t, 'feature_equipment_rental');
  enableFeatureFlagDirect(t, 'feature_stock');
  const logins = await roleUsers(own);
  const material = await setupReusableMaterialActivity(own.api, { unitCost: 25, productName: `Cadeirinha ${own.id}` });
  const type = await apiCreateEquipmentType(own.api, { name: `Pula-pula da ação ${own.id}`, steps: [], requirements: [] });
  const action = async (day: number) => {
    const date = tenantDayPlus(day);
    const created = await setupCommunityEvent(own.api, { eventDate: date, activityIds: [material.activityId] });
    return { id: created.eventId, clientId: created.clientId, date };
  };
  const withDamages = async (day: number) => {
    const a = await action(day);
    const units = [await apiCreateEquipmentUnit(own.api, type.id), await apiCreateEquipmentUnit(own.api, type.id)];
    const draft = await apiCreateRental(own.api, { clientId: a.clientId, eventId: a.id, deliveryDate: a.date, unitIds: units.map((u) => u.id) });
    await apiTransitionRental(own.api, draft.id, 'Reserved');
    const rental = await apiGetRental(own.api, draft.id);
    const item = (i: number) => rental.items.find((it) => it.equipmentUnitId === units[i]!.id)!.id;
    const reports = await returnRentalWithDamages(own.api, rental.id, [
      { rentalItemId: item(0), condition: 'Damaged', notes: 'Lona rasgada' },
      { rentalItemId: item(1), condition: 'Unusable', notes: 'Soprador queimado' },
    ]);
    const of = (i: number) => reports.find((r) => r.equipmentUnitId === units[i]!.id)!;
    return { action: a, rentalNumber: draft.rentalNumber, torn: of(0), burnt: of(1) };
  };
  const withLoss = async (day: number) => {
    const a = await action(day);
    await completeEventWithMaterialLoss(own.api, t, a.id, { productId: material.productId, extra: 1 });
    return a;
  };
  const cf01 = await withDamages(10);
  const cf02 = await withDamages(12);
  const ce04 = await withDamages(14);
  await assertOk(await startDamageRepair(own.api, ce04.torn.id), 'iniciar o conserto (massa FC-19)');
  await assertOk(await markDamageRepaired(own.api, ce04.torn.id, 150), 'concluir o conserto (massa FC-19)');
  await assertOk(await writeOffDamageReport(own.api, ce04.burnt.id, { replacementCost: 300, retireUnit: true }), 'dar baixa (massa FC-19)');
  const cf03 = await withLoss(16);
  const ce03 = await withLoss(18);
  const [paid] = await acceptedEvents(own, 20, 1);
  await addEventExpense(own.api, paid!.id, 100, 'Transporte', paid!.eventDate);
  return { logins, productName: material.productName, cf01, cf02, ce04, cf03, ce03, paid: paid! };
}

interface EventRentalRow {
  id: string;
  eventId: string | null;
  rentalNumber: string;
  status: string;
}

/** A locação que o aceite do orçamento criou para a festa (FC-20). */
async function rentalOfEvent(api: APIRequestContext, eventId: string): Promise<EventRentalRow> {
  const res = await api.get(`/api/rentals?eventId=${eventId}&pageSize=50`);
  await assertOk(res, 'GET /api/rentals?eventId= (massa FC-20)');
  const row = (await unwrapList<EventRentalRow>(res)).find((r) => r.eventId === eventId);
  if (!row) throw new Error(`massa FC-20: o aceite da festa ${eventId} não criou a locação`);
  return row;
}

/**
 * FC-20 na empresa própria (o aviso de falta vai ao sino de quem gerencia, e o
 * CE-04 inativa um tipo): a locação ligada, os logins de perfil, a "Cama
 * elástica" com 3 unidades e caução de R$ 300,00, a "Piscina de bolinhas" com 1
 * unidade, um tipo para inativar com 1 unidade e um tipo sem unidade; um
 * orçamento por cenário que o consome, no estado de partida dele (rascunho,
 * enviado ou aceito pelo link do cliente, com a locação da festa criada no aceite).
 */
async function equipmentBudgetCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const logins = await roleUsers(own);
  const [cs, acts] = [await clients(own), await activities(own)];
  const type = async (name: string, units: number, depositAmount?: number) => {
    const created = await apiCreateEquipmentType(own.api, { name: `${name} ${own.id}`, ...(depositAmount ? { depositAmount } : {}) });
    const codes: string[] = [];
    for (let i = 0; i < units; i++) codes.push((await apiCreateEquipmentUnit(own.api, created.id)).assetCode);
    return { id: created.id, name: created.name, codes };
  };
  const bed = await type('Cama elástica', 3, 300);
  const pool = await type('Piscina de bolinhas', 1);
  const toInactivate = await type('Escorregador para inativar', 1);
  const noUnit = await type('Tobogã sem unidade', 0);
  let n = 0;
  const draft = async (day: number, lines: Array<{ equipmentTypeId: string; quantity: number }>, withAddress = true) => {
    const [client, act] = [cs[n % cs.length]!, acts[n++ % acts.length]!];
    const eventDate = own.freeDay(dayPlus(day));
    const created = await apiCreateBudget(own.api, {
      clientId: client.id,
      activityIds: [act.id],
      eventDate,
      childrenCount: 12,
      eventLocation: own.rng.pick(VENUES),
      ...(withAddress ? { address: randomAddress(own.rng) } : {}),
      equipmentLines: lines,
    });
    return { id: created.id, clientName: client.name, eventDate, line: `cliente ${client.name} · festa em ${brDate(eventDate)} · ${budgetUrl(own, created.id)}` };
  };
  const sent = async (day: number, lines: Array<{ equipmentTypeId: string; quantity: number }>) => {
    const b = await draft(day, lines);
    const { publicUrl } = await apiSendBudget(own.api, b.id);
    return { ...b, publicUrl, line: `${b.line} · link do cliente: ${frontLink(own, publicUrl)}` };
  };
  const accepted = async (day: number, lines: Array<{ equipmentTypeId: string; quantity: number }>) => {
    const b = await sent(day, lines);
    const publicApi = await createPublicApiContext();
    let eventId: string;
    try {
      eventId = (await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(b.publicUrl), { ...publicAcceptBody(), address: null })).eventId;
    } finally {
      await publicApi.dispose();
    }
    const rental = await rentalOfEvent(own.api, eventId);
    return { ...b, eventId, rental, line: `${b.line.split(' · link do cliente')[0]} · aceito pelo link · festa: ${eventUrl(own, eventId)} · locação ${rental.rentalNumber}: ${rentalUrl(own, rental.id)}` };
  };
  const beds = (quantity: number) => ({ equipmentTypeId: bed.id, quantity });
  const cf03 = await sent(30, [beds(2)]);
  const cf04 = await sent(37, [beds(1), { equipmentTypeId: pool.id, quantity: 2 }]);
  const cf05 = await accepted(44, [beds(2)]);
  const ce02 = await draft(51, [beds(1)]);
  const ce03 = await draft(52, [beds(1)]);
  const ce04 = await draft(53, [{ equipmentTypeId: toInactivate.id, quantity: 1 }]);
  const ce05 = await draft(54, [beds(1)], false);
  const ce06 = await accepted(58, [beds(2)]);
  await apiTransitionRental(own.api, ce06.rental.id, 'Confirmed', 'Preparing');
  const ce07 = await accepted(65, [beds(1), { equipmentTypeId: pool.id, quantity: 2 }]);
  const ce08 = await accepted(72, [{ equipmentTypeId: noUnit.id, quantity: 1 }]);
  return { logins, bed, pool, toInactivate, noUnit, cf03, cf04, cf05, ce02, ce03, ce04, ce05, ce06, ce07, ce08 };
}

/**
 * FC-21 na empresa própria (o CF-04 troca o parâmetro de giro da empresa): a
 * locação ligada, os logins de perfil, o "Castelo inflável" com giro de 24 h e
 * "Higienizar na volta" e um tipo sem giro próprio. Por cenário, uma unidade com
 * a locação "Em uso" e a próxima da mesma unidade reservada 3 dias depois; nas
 * que voltaram, a primeira já "Concluída" com a limpeza da volta aberta. A do
 * CE-07 sai de novo em 2 dias, e a rotina diária roda no fim (o aviso).
 */
async function turnaroundCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const logins = await roleUsers(own);
  const cs = await clients(own);
  const typeName = `Castelo inflável ${own.id}`;
  const type = await apiCreateEquipmentType(own.api, { name: typeName, turnaroundHours: 24, requiresReturnCleaning: true });
  const plainName = `Pula-pula sem giro próprio ${own.id}`;
  const plain = await apiCreateEquipmentType(own.api, { name: plainName });
  let n = 0;
  const reserve = async (unitId: string, date: string) => {
    const r = await apiCreateRental(own.api, { clientId: cs[n++ % cs.length]!.id, deliveryDate: date, unitIds: [unitId] });
    await apiTransitionRental(own.api, r.id, 'Reserved');
    return r;
  };
  const pair = async (firstDay: number, back: boolean) => {
    const unit = await apiCreateEquipmentUnit(own.api, type.id);
    const [firstDate, nextDate] = [tenantDayPlus(firstDay), tenantDayPlus(firstDay + (firstDay === 0 ? 2 : 3))];
    const first = await reserve(unit.id, firstDate);
    await rentalOut(own, first.id, back ? 'Returned' : 'InUse');
    if (back) {
      await assertOk(await inspectRentalBatch(own.api, first.id, { type: 'Inbound' }), 'inspeção de volta (massa FC-21)');
      await apiTransitionRental(own.api, first.id, 'Completed');
    }
    const next = await reserve(unit.id, nextDate);
    const state = back ? `entrega em ${brDate(firstDate)}, já concluída, com a limpeza da volta aberta` : `em uso, entrega em ${brDate(firstDate)} e retirada às 20:00 do mesmo dia`;
    return `unidade ${unit.assetCode} · ${first.rentalNumber} ${state}: ${rentalUrl(own, first.id)} · a próxima, ${next.rentalNumber}, reservada com entrega em ${brDate(nextDate)}: ${rentalUrl(own, next.id)}`;
  };
  const cf02 = await pair(2, false);
  const cf03 = await pair(9, true);
  const ce02 = await pair(16, false);
  const ce03 = await pair(23, true);
  const ce04 = await pair(30, true);
  const ce05 = await pair(37, true);
  const ce07 = await pair(0, true);
  const plainUnit = await apiCreateEquipmentUnit(own.api, plain.id);
  const cf04Date = tenantDayPlus(44);
  const cf04Rental = await reserve(plainUnit.id, cf04Date);
  await apiTriggerDailyJob(own.api);
  const cf04 = `${plainName} · unidade ${plainUnit.assetCode} · ${cf04Rental.rentalNumber} reservada com entrega em ${brDate(cf04Date)} e retirada às 20:00 do mesmo dia: ${rentalUrl(own, cf04Rental.id)}`;
  return { logins, typeName, plainName, cf02, cf03, ce02, ce03, ce04, ce05, ce07, cf04 };
}

/**
 * FC-22 na empresa própria (as avarias e as fotos são da empresa): a locação
 * ligada, os logins de perfil, o "Castelo inflável" cujo passo "Fotografar a lona
 * inteira" exige foto e a "Cama elástica" sem preparação; cinco colaboradores com
 * Portal; as locações a preparar (reservadas, com o responsável e a manutenção
 * marcada para amanhã), as da cama no estado de partida de cada cenário e as
 * avarias de festas quitadas, cada uma no estado do cenário dela.
 */
async function photoProofCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const logins = await roleUsers(own);
  const [cs, acts] = [await clients(own), await activities(own)];
  const team = await ownCollaborators(own, 'foto22', [{ portal: true }, { portal: true }, { portal: true }, { portal: true }, { portal: true }]);
  const castle = await apiCreateEquipmentType(own.api, { name: `Castelo inflável ${own.id}`, steps: PHOTO_PROOF_STEPS });
  const bed = await apiCreateEquipmentType(own.api, { name: `Cama elástica ${own.id}` });
  let n = 0;
  const client = () => cs[n++ % cs.length]!;
  const toPrepare = async (day: number, responsible: (typeof team)[number], photos = 0) => {
    const unit = await apiCreateEquipmentUnit(own.api, castle.id);
    const date = tenantDayPlus(day);
    const c = client();
    const rental = await apiCreateRental(own.api, { clientId: c.id, deliveryDate: date, unitIds: [unit.id] });
    await apiTransitionRental(own.api, rental.id, 'Reserved');
    await assertOk(await scheduleRentalPreparation(own.api, rental.id, { date: tenantDayPlus(1), responsibleCollaboratorId: responsible.id }), 'data da preparação (massa FC-22)');
    const check = preparationChecks(await apiGetRentalPreparation(own.api, rental.id)).find((ch) => ch.title === 'Fotografar a lona inteira')!;
    for (let i = 0; i < photos; i++) await apiUploadRentalPhoto(own.api, rental.id, { context: 'Preparation', targetId: check.id });
    return { id: rental.id, line: `${rental.rentalNumber} · patrimônio ${unit.assetCode} · cliente ${c.name} · entrega em ${brDate(date)} · responsável ${portalLine(responsible)} · ${rentalUrl(own, rental.id)}` };
  };
  const bedRental = async (day: number, until: 'InUse' | 'Returned') => {
    const unit = await apiCreateEquipmentUnit(own.api, bed.id);
    const date = tenantDayPlus(day);
    const c = client();
    const rental = await apiCreateRental(own.api, { clientId: c.id, deliveryDate: date, unitIds: [unit.id] });
    await apiTransitionRental(own.api, rental.id, 'Reserved');
    await rentalOut(own, rental.id, until);
    return `${rental.rentalNumber} · ${bed.name} · patrimônio ${unit.assetCode} · cliente ${c.name} · entrega em ${brDate(date)} · ${rentalUrl(own, rental.id)}`;
  };
  const damage = async (day: number, photos: 'keep' | 'none' | 'withDamagePhoto' = 'keep') => {
    const date = own.freeDay(dayPlus(day));
    const c = client();
    const p = await setupPaidEvent(own.api, { clientId: c.id, activityIds: [acts[0]!.id], budget: { eventDate: date, eventLocation: own.rng.pick(VENUES) } });
    const [report] = await damagedRental(own.api, { clientId: p.clienteId, eventId: p.eventId, deliveryDate: date, damaged: ['Damaged'] });
    // CE-06: uma foto de contexto da avaria, que o detalhe deixa remover.
    if (photos === 'withDamagePhoto') await apiUploadRentalPhoto(own.api, report!.rentalId, { context: 'Damage', targetId: report!.id });
    if (photos === 'none') {
      for (const photo of await apiListRentalPhotos(own.api, report!.rentalId)) {
        await assertOk(await own.api.delete(`/api/rentals/${report!.rentalId}/photos/${photo.id}`), 'remover a foto da avaria (massa FC-22)');
      }
    }
    return { id: report!.id, rentalId: report!.rentalId, line: `avaria de ${report!.assetCode}, sem decisão: ${damageUrl(own, report!.id)} · festa de ${c.name}, ${brDate(date)}, quitada: ${eventUrl(own, p.eventId)}` };
  };
  const cf01 = [await toPrepare(10, team[0]!), await toPrepare(12, team[1]!)];
  const ce07 = await toPrepare(14, team[2]!);
  const ce01 = await toPrepare(16, team[2]!);
  const ce02 = await toPrepare(18, team[3]!, 10);
  const ce03 = await toPrepare(20, team[3]!);
  const spare = await apiCreateEquipmentUnit(own.api, castle.id);
  const ce09 = await toPrepare(22, team[4]!, 1);
  const cf02 = await bedRental(2, 'InUse');
  const ce04 = await bedRental(4, 'Returned');
  const cf03 = await damage(20);
  const ce05 = await damage(22, 'none');
  const ce06 = await damage(24, 'withDamagePhoto');
  const consult = await damage(26);
  return { logins, castleName: castle.name, team, spare: spare.assetCode, cf01, ce07, ce01, ce02, ce03, ce09, cf02, ce04, cf03, ce05, ce06, consult };
}

interface RentalSetupView {
  checks: Array<{ id: string; title: string; isMandatory: boolean }>;
}

const ANCHOR_STEP = 'Ancorar com estacas ou sacos de areia';

/**
 * FC-23 na empresa própria (o Portal mostra as entregas do dia da empresa, e o
 * CE-08 edita um tipo): a locação ligada, os logins de perfil, o "Castelo
 * inflável" com um passo antes de sair e quatro no local e um tipo igual para
 * editar; quatro festas aceitas para hoje e, por cenário, uma locação de hoje com
 * a inspeção de saída e o motorista da entrega com Portal, no status de partida
 * dele ("Em preparação", "Em trânsito", "Retornada"; a montagem do CE-03 com um
 * passo feito e a da segunda do CE-11 concluída).
 */
async function onSiteSetupCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const logins = await roleUsers(own);
  const cs = await clients(own);
  const castle = await apiCreateEquipmentType(own.api, { name: `Castelo inflável ${own.id}`, steps: ON_SITE_SETUP_STEPS });
  const toEdit = await apiCreateEquipmentType(own.api, { name: `Castelo para editar ${own.id}`, steps: ON_SITE_SETUP_STEPS });
  const vehicle = await apiCreateVehicle(own.api, { name: `Fiorino ${own.id}` });
  const team = await ownCollaborators(own, 'mont23', Array.from({ length: 15 }, () => ({ portal: true })));
  const today = tenantDayPlus(0);
  const parties = await acceptedEventsAt(
    own,
    [['09:00', '11:00'], ['10:00', '12:00'], ['13:00', '15:00'], ['16:00', '18:00']].map(([startTime, endTime]) => ({ date: today, startTime, endTime, fixedDate: true })),
  );
  let n = 0;
  const setupOf = async (rentalId: string) => {
    const res = await own.api.get(`/api/rentals/${rentalId}/setup`);
    await assertOk(res, 'GET /api/rentals/{id}/setup (massa FC-23)');
    return readJson<RentalSetupView>(res);
  };
  const markDone = async (rentalId: string, checkId: string) =>
    assertOk(await own.api.post(`/api/rentals/${rentalId}/setup/checks/${checkId}/complete`, { data: { status: 'Done', notes: null } }), 'marcar o passo da montagem (massa FC-23)');
  const rental = async (driver: (typeof team)[number], status: 'Preparing' | 'Dispatched' | 'Returned', opts: { party?: SeededEvent; pickup?: (typeof team)[number] } = {}) => {
    const unit = await apiCreateEquipmentUnit(own.api, castle.id);
    const r = await apiCreateRental(own.api, { clientId: opts.party?.clientId ?? cs[n++ % cs.length]!.id, eventId: opts.party?.id ?? null, deliveryDate: today, unitIds: [unit.id] });
    await apiTransitionRental(own.api, r.id, 'Reserved', 'Confirmed', 'Preparing');
    await assertOk(await inspectRentalBatch(own.api, r.id, { type: 'Outbound' }), 'inspeção de saída (massa FC-23)');
    await assertOk(
      await putRentalLogistics(own.api, r.id, [
        { kind: 'Delivery', vehicleId: vehicle.id, departureDate: today, departureTime: '07:00:00', loadingMinutes: 30, crew: [{ collaboratorId: driver.id, isDriver: true }] },
        ...(opts.pickup ? [{ kind: 'Pickup' as const, vehicleId: vehicle.id, departureDate: today, departureTime: '18:30:00', loadingMinutes: 15, crew: [{ collaboratorId: opts.pickup.id, isDriver: true }] }] : []),
      ]),
      'transporte da locação (massa FC-23)',
    );
    if (status !== 'Preparing') await apiTransitionRental(own.api, r.id, 'Dispatched');
    if (status === 'Returned') await apiTransitionRental(own.api, r.id, 'Delivered', 'InUse', 'Returned');
    const party = opts.party ? ` · festa de ${opts.party.clientName}: ${eventUrl(own, opts.party.id)}` : '';
    const pickup = opts.pickup ? ` · retirada: ${opts.pickup.name}` : '';
    return { id: r.id, number: r.rentalNumber, line: `${r.rentalNumber} · patrimônio ${unit.assetCode} · entrega hoje (${brDate(today)}) às 10:00 · motorista da entrega: ${portalLine(driver)}${pickup}${party} · ${rentalUrl(own, r.id)}` };
  };
  const cf01 = await rental(team[0]!, 'Preparing', { party: parties[0]!, pickup: team[1]! });
  const cf02 = await rental(team[2]!, 'Dispatched', { party: parties[1]! });
  const cf03 = await rental(team[3]!, 'Preparing', { party: parties[2]! });
  const ce01 = await rental(team[4]!, 'Dispatched');
  const ce02 = await rental(team[5]!, 'Dispatched');
  const ce03 = await rental(team[6]!, 'Dispatched');
  await markDone(ce03.id, (await setupOf(ce03.id)).checks.find((c) => c.title === 'Área livre de 2 m em volta')!.id);
  const ce04 = await rental(team[7]!, 'Returned');
  const ce05 = await rental(team[8]!, 'Dispatched');
  const ce06Other = await rental(team[9]!, 'Dispatched', { pickup: team[10]! });
  const ce06Own = await rental(team[10]!, 'Dispatched');
  const ce07 = await rental(team[11]!, 'Preparing');
  const ce09 = await rental(team[14]!, 'Dispatched', { party: parties[3]! });
  const ce11Open = await rental(team[12]!, 'Dispatched');
  const ce11Done = await rental(team[13]!, 'Dispatched');
  const doneSetup = await setupOf(ce11Done.id);
  await apiUploadRentalPhoto(own.api, ce11Done.id, { context: 'Setup', targetId: doneSetup.checks.find((c) => c.title === ANCHOR_STEP)!.id });
  for (const check of doneSetup.checks.filter((c) => c.isMandatory)) await markDone(ce11Done.id, check.id);
  await assertOk(await own.api.post(`/api/rentals/${ce11Done.id}/setup/complete`), 'concluir a montagem (massa FC-23)');
  return { logins, castleName: castle.name, toEditName: toEdit.name, vehicle: vehicle.name, pickupLogin: team[10]!, cf01, cf02, cf03, ce01, ce02, ce03, ce04, ce05, ce06Other, ce06Own, ce07, ce09, ce11Open, ce11Done };
}

/**
 * FC-24: a empresa própria com a locação ligada, o modelo do termo gravado, o
 * "Castelo inflável" com "Regras de uso" e caução de R$ 300,00 e o veículo; as
 * funções que criam cada locação no estado de partida do cenário (reservada,
 * confirmada sem termo, com o termo aguardando o aceite ou já aceito pelo link, e
 * em trânsito para hoje com o motorista da entrega no Portal).
 */
async function handoverTermBase(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const cs = await clients(own);
  await apiPutRentalTermTemplate(own.api, HANDOVER_TERM_TEMPLATE);
  const castle = await apiCreateEquipmentType(own.api, { name: `Castelo inflável ${own.id}`, depositAmount: 300, usageRules: HANDOVER_TERM_USAGE_RULES });
  const vehicle = await apiCreateVehicle(own.api, { name: `Kombi ${own.id}` });
  const today = tenantDayPlus(0);
  let n = 0;
  const create = async (date: string) => {
    const client = cs[n++ % cs.length]!;
    const unit = await apiCreateEquipmentUnit(own.api, castle.id);
    const r = await apiCreateRental(own.api, { clientId: client.id, deliveryDate: date, unitIds: [unit.id] });
    return { client, r, line: `${r.rentalNumber} · patrimônio ${unit.assetCode} · cliente ${client.name} · entrega em ${brDate(date)} · ${rentalUrl(own, r.id)}` };
  };
  const reserved = async (day: number) => {
    const { r, line } = await create(tenantDayPlus(day));
    await apiTransitionRental(own.api, r.id, 'Reserved');
    return { id: r.id, line };
  };
  const confirmed = async (day: number, term: 'none' | 'pending' | 'accepted') => {
    const { client, r, line } = await create(tenantDayPlus(day));
    await apiTransitionRental(own.api, r.id, 'Reserved', 'Confirmed');
    if (term === 'none') return { id: r.id, line };
    const issued = await apiIssueRentalHandoverTerm(own.api, r.id);
    if (term === 'accepted') {
      const publicApi = await createPublicApiContext();
      try {
        await apiAcceptRentalTermByLink(publicApi, issued.publicToken!, { name: client.name, document: client.cpf, textSha256: issued.textSha256 });
      } finally {
        await publicApi.dispose();
      }
    }
    const link = rentalTermPublicUrl(own.frontUrl, issued.publicToken!);
    return { id: r.id, line: `${line} · link do cliente: ${link}` };
  };
  const inTransit = async (driver: { id: string; name: string; login: SeededLogin | null }, withTerm: boolean) => {
    const { r, line } = await create(today);
    await apiTransitionRental(own.api, r.id, 'Reserved', 'Confirmed', 'Preparing');
    await assertOk(await inspectRentalBatch(own.api, r.id, { type: 'Outbound' }), 'inspeção de saída (massa FC-24)');
    await assertOk(
      await putRentalLogistics(own.api, r.id, [
        { kind: 'Delivery', vehicleId: vehicle.id, departureDate: today, departureTime: '07:00:00', loadingMinutes: 30, crew: [{ collaboratorId: driver.id, isDriver: true }] },
      ]),
      'transporte da locação (massa FC-24)',
    );
    await apiTransitionRental(own.api, r.id, 'Dispatched');
    if (withTerm) await apiIssueRentalHandoverTerm(own.api, r.id);
    return { id: r.id, line: `${line} · em trânsito, entrega às 10:00 · motorista da entrega: ${portalLine(driver)} · ${withTerm ? 'termo aguardando o aceite' : 'sem termo gerado'}` };
  };
  return { castleName: castle.name, reserved, confirmed, inTransit };
}

/** FC-24 na empresa própria: os logins de perfil, três colaboradores com Portal e uma locação por cenário que a consome. */
async function handoverTermCompany(own: Lot) {
  const base = await handoverTermBase(own);
  const logins = await roleUsers(own);
  const team = await ownCollaborators(own, 'termo24', [{ portal: true }, { portal: true }, { portal: true }]);
  return {
    logins,
    castleName: base.castleName,
    cf01: await base.reserved(10),
    cf02: await base.confirmed(12, 'pending'),
    cf03: await base.inTransit(team[0]!, true),
    ce01: await base.reserved(14),
    ce03: await base.confirmed(16, 'pending'),
    ce04: await base.confirmed(18, 'pending'),
    ce05: await base.confirmed(20, 'accepted'),
    ce06: await base.inTransit(team[1]!, false),
    ce08: await base.confirmed(22, 'pending'),
    ce08Driver: await base.inTransit(team[2]!, true),
    ce09: await base.confirmed(24, 'pending'),
    ce10: await base.confirmed(26, 'pending'),
  };
}

/**
 * FC-26 na empresa própria do CF-02 (os números do mês são da empresa): a
 * locação e o estoque ligados, no mês seguinte ao da carga a festa 1 (despesa de
 * R$ 50,00, uma avaria cobrada de R$ 180,00, uma assumida sem custo e uma
 * cadeirinha de R$ 25,00 cobrada na conferência) e a festa 2 (despesa de R$ 30,00
 * e duas unidades de R$ 40,00 assumidas na conferência), e uma locação avulsa com
 * avaria cobrada de R$ 70,00 hoje; e um colaborador com Portal (o CE-03).
 */
async function monthDamagesCompany(own: Lot) {
  const t = own.company.tenantId;
  enableFeatureFlagDirect(t, 'feature_equipment_rental');
  enableFeatureFlagDirect(t, 'feature_stock');
  const month = tenantMonth(1);
  const [portal] = await ownCollaborators(own, 'rel26', [{ portal: true }]);
  const charged = await setupReusableMaterialActivity(own.api, { unitCost: 25, productName: `Cadeirinha ${own.id}` });
  const absorbed = await setupReusableMaterialActivity(own.api, { unitCost: 40, productName: `Banquinho ${own.id}` });
  const p1Date = dayOf(month, 10);
  const p1 = await setupPaidEvent(own.api, { activityIds: [charged.activityId], budget: { eventDate: p1Date } });
  await addEventExpense(own.api, p1.eventId, 50, 'Lanche', p1Date);
  const [toCharge, toAbsorb] = await damagedRental(own.api, { clientId: p1.clienteId, eventId: p1.eventId, deliveryDate: p1Date, damaged: ['Damaged', 'Damaged'] });
  const chargedLoss = await completeEventWithMaterialLoss(own.api, t, p1.eventId, { productId: charged.productId, extra: 1 });
  const p2Date = dayOf(month, 20);
  const { eventId: p2 } = await setupAcceptedEvent(own.api, { activityIds: [absorbed.activityId], budget: { eventDate: p2Date } });
  await addEventExpense(own.api, p2, 30, 'Transporte', p2Date);
  const absorbedLoss = await completeEventWithMaterialLoss(own.api, t, p2, { productId: absorbed.productId, extra: 2 });
  const [standaloneClient] = await clients(own);
  const [standalone] = await damagedRental(own.api, { clientId: standaloneClient!.id, eventId: null, deliveryDate: tenantDayPlus(2), damaged: ['Damaged'] });
  await assertOk(await resolveDamageReport(own.api, toCharge!.id, { resolution: 'ChargeClient', amount: 180, dueOn: tenantDayPlus(25), reason: 'Mau uso (massa)' }), 'cobrar a avaria (massa FC-26)');
  await assertOk(await resolveDamageReport(own.api, toAbsorb!.id, { resolution: 'Absorb', reason: 'Desgaste (massa)' }), 'assumir a avaria (massa FC-26)');
  await assertOk(await confirmConsumptionReview(own.api, p1.eventId, [{ recordId: chargedLoss.recordId, lossResolution: 'ChargedToClient' }]), 'perda cobrada (massa FC-26)');
  await assertOk(await confirmConsumptionReview(own.api, p2, [{ recordId: absorbedLoss.recordId, lossResolution: 'Absorbed' }]), 'perda assumida (massa FC-26)');
  await assertOk(await resolveDamageReport(own.api, standalone!.id, { resolution: 'ChargeClient', amount: 70, reason: 'Avulsa (massa)' }), 'cobrar a avaria avulsa (massa FC-26)');
  return { month, p1: p1.eventId, p2, portal: portal! };
}

/**
 * FC-26 CE-01 na empresa própria (o conserto muda os números do mês): a locação
 * ligada, a festa quitada no mês seguinte ao da carga com despesa de R$ 90,00 e
 * a avaria assumida, sem custo de conserto. É também a segunda empresa do CE-04.
 */
async function repairMonthCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const month = tenantMonth(1);
  const date = dayOf(month, 12);
  const paid = await setupPaidEvent(own.api, { budget: { eventDate: date } });
  await addEventExpense(own.api, paid.eventId, 90, 'Transporte', date);
  const [damage] = await damagedRental(own.api, { clientId: paid.clienteId, eventId: paid.eventId, deliveryDate: date, damaged: ['Damaged'] });
  await assertOk(await resolveDamageReport(own.api, damage!.id, { resolution: 'Absorb', reason: 'Desgaste (massa)' }), 'assumir a avaria (massa FC-26)');
  return { month, eventId: paid.eventId, damageId: damage!.id, assetCode: damage!.assetCode };
}

/**
 * FC-26 CF-01 e CE-05 na empresa própria: no mês seguinte ao da carga, a festa
 * com repasse de R$ 50,00 e despesa de R$ 200,00 e a despesa da empresa de
 * R$ 100,00; R$ 120,00 da empresa no mês anterior ao da carga e R$ 80,00 três
 * meses antes; os outros meses da janela sem nada.
 */
async function trendCompany(own: Lot) {
  const month = tenantMonth(1);
  const party = await acceptedParty(own.api, dayOf(month, 10), [{ name: `Presente ${own.id}`, amount: 50, passThroughToClient: true }]);
  await addEventExpense(own.api, party, 200, 'Transporte', dayOf(month, 10));
  await addCompanyExpense(own.api, 100, 'Aluguel', dayOf(month, 5));
  await addCompanyExpense(own.api, 120, 'Contador', dayOf(tenantMonth(-1), 15));
  await addCompanyExpense(own.api, 80, 'Software', dayOf(tenantMonth(-3), 20));
  return { month, eventId: party };
}

/** FC-26 CE-02 na empresa própria: a ação comunitária do mês seguinte ao da carga com uma avaria, que nasce assumida, sem custo de conserto. */
async function communityDamageMonthCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_equipment_rental');
  const month = tenantMonth(1);
  const date = dayOf(month, 14);
  const action = await setupCommunityEvent(own.api, { eventDate: date });
  const [damage] = await damagedRental(own.api, { clientId: action.clientId, eventId: action.eventId, deliveryDate: date, damaged: ['Damaged'] });
  return { month, eventId: action.eventId, damageId: damage!.id };
}

/** FC-26 CF-03 na empresa própria, no mês seguinte ao da carga: o evento aberto ao público `=1+1` com despesa de R$ 40,00, a festa com repasse de R$ 100,00 e despesa de R$ 30,00 e a despesa da empresa de R$ 200,00. */
async function exportMonthCompany(own: Lot) {
  enableFeatureFlagDirect(own.company.tenantId, 'feature_ticketing');
  const month = tenantMonth(1);
  const publicEvent = await apiCreatePublicEvent(own.api, { title: '=1+1', eventDate: dayOf(month, 8) });
  await addEventExpense(own.api, publicEvent.id, 40, 'Lanche', dayOf(month, 8));
  const negative = await acceptedParty(own.api, dayOf(month, 12), [{ name: `Presente ${own.id}`, amount: 100, passThroughToClient: true }]);
  await addEventExpense(own.api, negative, 30, 'Transporte', dayOf(month, 12));
  await addCompanyExpense(own.api, 200, 'Aluguel', dayOf(month, 5));
  return { month, negative };
}

/** FC-26 CE-03 na empresa própria sem a locação: a festa quitada do mês seguinte ao da carga com uma cadeirinha a menos, assumida na conferência. */
async function lossWithoutRentalCompany(own: Lot) {
  const t = own.company.tenantId;
  enableFeatureFlagDirect(t, 'feature_stock');
  const month = tenantMonth(1);
  const material = await setupReusableMaterialActivity(own.api, { unitCost: 25, productName: `Cadeirinha ${own.id}` });
  const paid = await setupPaidEvent(own.api, { activityIds: [material.activityId], budget: { eventDate: dayOf(month, 15) } });
  const loss = await completeEventWithMaterialLoss(own.api, t, paid.eventId, { productId: material.productId, extra: 1 });
  await assertOk(await confirmConsumptionReview(own.api, paid.eventId, [{ recordId: loss.recordId, lossResolution: 'Absorbed' }]), 'perda assumida (massa FC-26)');
  return { month, eventId: paid.eventId };
}

/**
 * FC-38 na empresa própria (o CF-01 leva um item ao modelo do checkout da
 * empresa, e o card "Checkouts a revisar" conta os da empresa): os logins de
 * perfil ANTES das conclusões (o aviso vai a quem gerencia), as quatro festas de
 * hoje e a próxima do `fullFlowCheckoutParties`, e o checkout da terceira já
 * concluído pelo líder no Portal, com o "Recolher o lixo da festa" feito.
 */
async function fullFlowCheckoutCompany(own: Lot) {
  const logins = await roleUsers(own);
  const { today, next } = await fullFlowCheckoutParties(own);
  const concluded = today.parties[2]!;
  const leader = own.logins.find((l) => l.role.includes('FC-38, festa 3 de hoje, líder'));
  if (!leader) throw new Error('massa FC-38: o líder da festa 3 de hoje não tem login no Portal');
  const portal = await extraCompanyApi(leader);
  try {
    const checkout = await apiGetPortalCheckout(portal, concluded.id);
    const mandatory = checkout.items.find((i) => i.title === CHECKOUT_MANDATORY_ITEM);
    if (mandatory) await apiPortalCheckoutPost(portal, concluded.id, `items/${mandatory.id}/resolve`, { status: 'Done', note: null, rating: null });
    await apiPortalCheckoutPost(portal, concluded.id, 'conclude');
  } finally {
    await portal.dispose();
  }
  return { logins, today, next };
}

/** FC-38 CE-02 na empresa própria sem o add-on de IA (o plano do cadastro): uma festa de hoje com o checkout ligado e o líder no Portal. */
async function checkoutWithoutAiCompany(own: Lot) {
  const { parties, lines } = await todayCheckoutParties(own, [['16:00', '17:30']], 'FC38sem', () => 'FC-38, festa de hoje sem IA');
  return { party: parties[0]!, line: lines[0]! };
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
    summary: 'Uma empresa própria do fluxo, com o modelo de pagamento padrão de parcela única: 3 clientes, 3 atividades e 3 colaboradores, 1 festa agendada sem equipe, 3 festas concluídas, 1 orçamento em rascunho e um login de cada perfil interno (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      // O modelo padrão vale para todo aceite da empresa: na do lote, as festas dos outros fluxos nasceriam com parcela.
      const { company, result: r } = await inOwnCompany(lot, '00', async (own) => {
        const done = await completedEvents(own, 25);
        const [noTeam] = await acceptedEvents(own, 15, 1);
        const [draft] = await budgetsIn(own, ['Draft']);
        const template = `Parcela única ${lot.id}`;
        await singleInstallmentTemplate(own.api, template);
        return { done, noTeam: noTeam!, draft: draft!, template, cs: await clients(own), acts: await activities(own), team: await collaborators(own), logins: await roleUsers(own) };
      });
      lot.note(`Empresa do fluxo: ${company.name}`, `${ownerLogin(company)} · modelo de pagamento padrão "${r.template}" (uma parcela do total, no aceite)`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-02', 'CE-03'] });
      lot.note('Cadastro da empresa do fluxo', `clientes: ${r.cs.map((c) => c.name).join(', ')} · atividades: ${r.acts.map((a) => a.name).join(', ')} · colaboradores: ${r.team.map((c) => c.name).join(', ')}`);
      lot.note(`Festa agendada sem equipe: ${r.noTeam.clientName}`, `${brDate(r.noTeam.eventDate)} · ${eventUrl(lot, r.noTeam.id)}`, { for: ['CE-01'] });
      r.done.forEach((e, i) => lot.note(`Festa concluída ${i + 1}: ${e.clientName}`, `${brDate(e.eventDate)} · ${eventUrl(lot, e.id)}`, { for: [['CE-04'], [], []][i] }));
      lot.note(`Orçamento em rascunho: ${r.draft.clientName}`, `festa em ${brDate(r.draft.eventDate)} · ${budgetUrl(lot, r.draft.id)}`, { for: ['CE-05'] });
      r.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} (empresa do fluxo)`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-05']][i] }));
    },
  },
  {
    flow: 'FC-01',
    summary: '4 orçamentos (3 enviados com o link do cliente e 1 cancelado depois do envio), 1 festa aceita com o orçamento dela, o usuário Financeiro do lote, a outra empresa da massa com um orçamento aceito e a empresa do lote.',
    run: async (lot) => {
      const states: BudgetState[] = ['Sent', 'Sent', 'Sent', 'Cancelled'];
      noteBudgetStates(lot, states, await budgetsIn(lot, states), { for: [['CF-01', 'CF-02'], ['CE-01'], ['CE-03'], ['CF-03']] });
      await noteAcceptedBudget(lot, { for: ['CE-02'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-03']] });
      await noteOtherCompany(lot, 'budget', { for: ['CE-04'] });
      noteCompany(lot, { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-02',
    summary: '3 orçamentos (2 recusados pelo cliente, com o motivo e o link do primeiro envio, e 1 enviado), 1 festa aceita com o orçamento dela, o usuário Financeiro do lote e a outra empresa da massa com um orçamento aceito.',
    run: async (lot) => {
      const states: BudgetState[] = ['Refused', 'Sent', 'Refused'];
      noteBudgetStates(lot, states, await budgetsIn(lot, states), { for: [['CF-01', 'CF-02', 'CE-01'], ['CE-02'], ['CE-04']] });
      await noteAcceptedBudget(lot, { for: ['CE-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      await noteOtherCompany(lot, 'budget', { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-03',
    summary: '5 festas aceitas: 3 sem pagamento com o plano de duas parcelas, 30% com vencimento em 3 dias e 70% em 30 dias, 1 com o mesmo plano e a primeira parcela paga por Pix e 1 sem plano de pagamento; o usuário Financeiro do lote e a outra empresa da massa com uma festa aceita.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 15, 5);
      const parts = new Map<string, [number, number]>();
      for (const e of events.slice(0, 4)) {
        const first = Math.round(e.total * 30) / 100;
        const second = Math.round((e.total - first) * 100) / 100;
        const plan = await apiCreatePaymentPlan(lot.api, e.id, [
          { order: 1, label: 'Sinal (30%)', expectedAmount: first, dueDate: tenantDayPlus(3) },
          { order: 2, label: 'Saldo (70%)', expectedAmount: second, dueDate: dayPlus(30) },
        ]);
        parts.set(e.id, [first, second]);
        if (e === events[3]) await apiRegisterPayment(lot.api, e.id, { amount: first, method: 'Pix', installmentId: plan.installments[0]!.id });
      }
      const state = (e: SeededEvent, i: number) => {
        const p = parts.get(e.id);
        if (!p) return `sem plano de pagamento · total ${money(e.total)} · ${eventUrl(lot, e.id)}`;
        return `${i === 3 ? 'primeira parcela paga por Pix · ' : ''}parcelas ${money(p[0])} (30%) e ${money(p[1])} (70%) · ${eventUrl(lot, e.id)}`;
      };
      noteEvents(lot, 'aceita', events, state, { for: [['CF-01', 'CF-02', 'CF-03'], ['CE-01', 'CE-02'], ['CE-04'], ['CE-06'], ['CE-03']] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      await noteOtherCompany(lot, 'event', { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-04',
    summary: '5 festas aceitas: 3 sem pagamento, cada uma com uma parcela do valor total vencida há 7 dias, contados do dia da carga, já "Em atraso", 1 quitada e 1 cancelada que ficou com saldo; a outra empresa da massa com uma festa aceita e sem pagamento; e os acessos ao Portal do lote.',
    run: async (lot) => {
      (await installmentDueEvents(lot, -7)).forEach((e, i) =>
        lot.note(
          `Festa ${i + 1} (parcela vencida)`,
          `Cliente ${e.clientName} · ${brDate(e.eventDate)} · total ${money(e.total)} numa parcela que venceu em ${brDate(e.dueDate)} · ${eventUrl(lot, e.id)}`,
          { for: [['CF-01', 'CF-02', 'CF-03'], ['CE-05'], []][i] },
        ),
      );
      const [settled, cancelled] = await acceptedEvents(lot, 25, 2);
      const settledPlan = await apiCreatePaymentPlan(lot.api, settled!.id, [{ order: 1, label: 'Parcela única', expectedAmount: settled!.total, dueDate: dayPlus(10) }]);
      await apiRegisterPayment(lot.api, settled!.id, { amount: settled!.total, method: 'Pix', installmentId: settledPlan.installments[0]!.id });
      lot.note(`Festa quitada: ${settled!.clientName}`, `${brDate(settled!.eventDate)} · pago ${money(settled!.total)} por Pix · ${eventUrl(lot, settled!.id)}`, { for: ['CE-01'] });
      await apiCreatePaymentPlan(lot.api, cancelled!.id, [{ order: 1, label: 'Parcela única', expectedAmount: cancelled!.total, dueDate: dayPlus(10) }]);
      await apiCancelEvent(lot.api, cancelled!.id, 'Cliente desistiu (massa de teste)');
      lot.note(`Festa cancelada com saldo: ${cancelled!.clientName}`, `${brDate(cancelled!.eventDate)} · saldo ${money(cancelled!.total)} · ${eventUrl(lot, cancelled!.id)}`, { for: ['CE-02'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-03'] });
      await notePortalUsers(lot, { for: [['CE-04'], [], []] });
    },
  },
  {
    flow: 'FC-05',
    summary: '3 clientes e 3 atividades, e 4 orçamentos de festa das 20:00 às 02:00 do dia seguinte (1 enviado com o link do cliente, 1 aceito com a festa já criada e 2 em rascunho); e a outra empresa da massa.',
    run: async (lot) => {
      await noteClients(lot, { for: [['CF-01'], ['CE-05'], []] });
      await noteActivities(lot, { for: [['CF-01'], [], []] });
      const list = await overnightBudgets(lot, ['Sent', 'Accepted', 'Draft', 'Draft']);
      const label = ['enviado', 'aceito, com a festa criada', 'rascunho', 'rascunho'];
      list.forEach((b, i) =>
        lot.note(
          `Orçamento ${i + 1} (${label[i]}, das 20:00 às 02:00)`,
          `Cliente ${b.clientName} · começa em ${brDate(b.eventDate)} às 20:00 e termina em ${brDate(b.endDate)} às 02:00 · ${b.eventId ? eventUrl(lot, b.eventId) : budgetUrl(lot, b.id)}${b.publicUrl && !b.eventId ? ` · link do cliente: ${frontLink(lot, b.publicUrl)}` : ''}`,
          { for: [['CF-02'], ['CF-03', 'CE-04'], ['CE-01'], ['CE-02', 'CE-03']][i] },
        ),
      );
      await noteOtherCompany(lot, undefined, { for: ['CE-04'] });
    },
  },
  {
    flow: 'FC-06',
    summary: '3 eventos públicos agendados (o primeiro com um líder próprio do fluxo, confirmado), 2 pares de identidades de contato com conversas de WhatsApp (no primeiro, a sobrevivente com 1 conversa e a absorvida com 2 telefones e 2 conversas), uma empresa própria do fluxo, sem outros recebimentos, com uma festa aceita e uma parcela do total a vencer, e outra empresa própria sem a venda de ingressos.',
    run: async (lot) => {
      const events = await publicEvents(lot);
      const [leader] = await ownCollaborators(lot, 'lider06', [{}]);
      await apiAssignCollaborator(lot.api, events[0]!.id, leader!.id, { isLeader: true });
      await apiConfirmCollaborator(lot.api, events[0]!.id, leader!.id);
      const team = [`líder ${leader!.name}, confirmado`, 'sem ninguém na equipe', 'sem ninguém na equipe'];
      events.forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · agendado · ${team[i]} · ${eventUrl(lot, e.id)}`, { for: [['CF-01'], ['CE-01'], []][i] }));
      const phoneNumberId = await whatsappChannel(lot);
      const pairs = [await contactPair(lot, phoneNumberId, '1', 2), await contactPair(lot, phoneNumberId, '2', 1)];
      pairs.forEach((p, i) => {
        lot.note(`Identidade sobrevivente ${i + 1}: ${p.survivor.name}`, `1 telefone e 1 conversa · ${p.survivor.url}`, { for: [['CF-03'], ['CE-02', 'CE-03']][i] });
        lot.note(`Identidade absorvida ${i + 1}: ${p.absorbed.name}`, `${p.absorbed.phones} telefone(s) e ${p.absorbed.phones} conversa(s) · código para colar: ${p.absorbed.id} · ${p.absorbed.url}`, { for: [['CF-03'], ['CE-02']][i] });
      });
      lot.note('Código que não existe (mesclagem)', '00000000-0000-0000-0000-000000000000', { for: ['CE-03'] });
      const own = await inOwnCompany(lot, '06', async (o) => {
        const [e] = await acceptedEvents(o, 15, 1);
        await apiCreatePaymentPlan(o.api, e!.id, [{ order: 1, label: 'Parcela única', expectedAmount: e!.total, dueDate: dayPlus(10) }]);
        return e!;
      });
      lot.note(`Empresa sem recebimentos: ${own.company.name}`, `${ownerLogin(own.company)} · festa de ${own.result.clientName} em ${brDate(own.result.eventDate)}, total ${money(own.result.total)}, uma parcela a vencer, sem pagamento · ${eventUrl(lot, own.result.id)}`, { for: ['CF-02', 'CE-05'] });
      noteAccounts(lot, 'Empresa sem a venda de ingressos', await companyAccounts(lot, 'semingresso06', 1, { confirmed: true, onboarded: true }), { for: [['CE-04']] });
    },
  },
  {
    flow: 'FC-07',
    summary: 'Três empresas próprias do fluxo, cada uma com um cliente com telefone, CPF e e-mail e uma atividade: a primeira com a agenda do Google conectada pelo simulador e um orçamento de série de 2 datas semanais enviado; a segunda sem agenda conectada, com um orçamento enviado e um login de Gerente; a terceira com a agenda conectada, um orçamento enviado e o Google armado para falhar nas 3 próximas chamadas.',
    run: async (lot) => {
      const a = await calendarCompany(lot, 'agenda07a', { connect: true, recurring: true });
      lot.note(`Empresa com a agenda conectada: ${a.account.name}`, `Login do dono: ${a.account.email} · Senha: ${a.account.password} · ${a.line}`, { for: ['CF-01', 'CE-02'] });
      const b = await calendarCompany(lot, 'agenda07b', { connect: false, manager: true });
      lot.note(`Empresa sem agenda: ${b.account.name}`, `Login do dono: ${b.account.email} · Senha: ${b.account.password} · ${b.line}`, { for: ['CE-01', 'CE-02', 'CE-04', 'CE-05'] });
      const c = await calendarCompany(lot, 'agenda07c', { connect: true, googleDown: 3 });
      lot.note(`Empresa com o Google fora do ar: ${c.account.name}`, `Login do dono: ${c.account.email} · Senha: ${c.account.password} · ${c.line}`, { for: ['CE-03'] });
    },
  },
  {
    flow: 'FC-08',
    summary: 'Duas empresas próprias do fluxo: uma com a inteligência artificial e o "Raio-X das recusas" ligados, com 4 orçamentos enviados, cada um com um colaborador reservado (o quarto com a inteligência artificial armada para falhar no motivo anotado), 1 orçamento em rascunho, 1 festa aceita e um login de cada perfil interno; e outra sem a inteligência artificial, com 1 orçamento enviado.',
    run: async (lot) => {
      const failMarker = `sem IA ${lot.id}`;
      const ai = await inOwnCompany(lot, '08', async (own) => {
        // Logo depois do signup o cache de entitlements está vazio: o SQL vale na hora.
        enableFeatureFlagDirect(own.company.tenantId, 'feature_ai');
        await assertOk(await own.api.put('/api/ai/features/ai_refusal_analysis', { data: { enabled: true, configJson: null } }), 'ligar o Raio-X das recusas (massa)');
        const sent = await budgetsIn(own, ['Sent', 'Sent', 'Sent', 'Sent', 'Draft']);
        const team = await collaborators(own);
        const held: string[] = [];
        for (let i = 0; i < 4; i++) {
          const person = team[i % team.length]!;
          await assertOk(await own.api.post(`/api/budgets/${sent[i]!.id}/holds`, { data: { collaboratorIds: [person.id] } }), 'reservar colaborador (massa)');
          held.push(person.name);
        }
        const [accepted] = await acceptedEvents(own, 15, 1);
        return { sent, held, accepted: accepted!, logins: await roleUsers(own) };
      });
      // O simulador de IA guarda o pedido na memória: a recusa com o marcador responde erro.
      await fakeOpenAi.failNext(failMarker, 10);
      const noAi = await inOwnCompany(lot, '18', async (own) => (await budgetsIn(own, ['Sent']))[0]!);
      lot.note(`Empresa com o Raio-X: ${ai.company.name}`, `${ownerLogin(ai.company)} · inteligência artificial e "Raio-X das recusas" ligados`, { for: ['CF-03', 'CE-05'] });
      ai.result.sent.slice(0, 4).forEach((b, i) =>
        lot.note(
          `Orçamento ${i + 1} (enviado, com reserva): ${b.clientName}`,
          `festa em ${brDate(b.eventDate)} · reservado: ${ai.result.held[i]} · ${budgetUrl(lot, b.id)}${i === 3 ? ` · para a IA fora do ar, recuse com o motivo "Achou caro, ${failMarker}"` : ''}`,
          { for: [['CF-01', 'CF-02', 'CF-03', 'CE-02'], ['CE-01'], ['CE-04'], ['CE-06']][i] },
        ),
      );
      lot.note(`Orçamento em rascunho: ${ai.result.sent[4]!.clientName}`, budgetUrl(lot, ai.result.sent[4]!.id), { for: ['CE-02'] });
      lot.note(`Orçamento aceito: ${ai.result.accepted.clientName}`, budgetUrl(lot, ai.result.accepted.budgetId), { for: ['CE-02'] });
      ai.result.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} (empresa com o Raio-X)`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-04']][i] }));
      lot.note(`Empresa sem a inteligência artificial: ${noAi.company.name}`, `${ownerLogin(noAi.company)} · orçamento enviado de ${noAi.result.clientName}: ${budgetUrl(lot, noAi.result.id)}`, { for: ['CE-03', 'CE-05'] });
    },
  },
  {
    flow: 'FC-09',
    summary: '3 clientes próprios do fluxo: o primeiro com duas festas quitadas (uma é a origem do crédito vencido de R$ 50,00, vencido há 5 dias) e uma festa aceita sem pagamento; o segundo com uma festa quitada, origem de um crédito válido de R$ 80,00; o terceiro com uma festa quitada, origem de um crédito de R$ 100,00, e uma festa aceita com saldo maior; os acessos ao Portal do lote; e a outra empresa da massa com um cliente com crédito de R$ 100,00.',
    run: async (lot) => {
      const [act] = await activities(lot);
      const party = (clientId: string, day: number) =>
        setupPaidEvent(lot.api, { clientId, activityIds: [act!.id], budget: { eventDate: lot.freeDay(dayPlus(day)), childrenCount: 20, eventLocation: lot.rng.pick(VENUES) } });
      const a = await ownClient(lot, 'cred09a');
      const paid = await party(a.id, 40);
      const [open] = await acceptedEventsAt(lot, [{ date: dayPlus(47), client: a }]);
      const oldParty = await party(a.id, 54);
      const old = await apiIssueCredit(lot.api, oldParty.eventId, { installmentId: oldParty.installmentId, amount: 50, reason: 'Crédito antigo (massa)' });
      const oldCredit = (await apiListClientCredits(lot.api, a.id)).find((c) => c.originAdjustmentId === old.id)!;
      setCreditExpiresAtDirect(oldCredit.id, tenantDayPlus(-5));
      lot.note(`Festa quitada de ${a.name}`, `pago ${money(paid.total)} por Pix · ${eventUrl(lot, paid.eventId)}`, { for: ['CF-01', 'CF-02', 'CF-03'] });
      lot.note(`Festa aceita sem pagamento de ${a.name}`, `saldo ${money(open!.total)} · ${eventUrl(lot, open!.id)}`, { for: ['CF-02', 'CF-03', 'CE-01', 'CE-02'] });
      lot.note(`Crédito vencido de ${a.name}`, `R$ 50,00, venceu em ${brDate(tenantDayPlus(-5))}, emitido da festa quitada ${eventUrl(lot, oldParty.eventId)}`, { for: ['CE-01'] });
      const b = await ownClient(lot, 'cred09b');
      const bParty = await party(b.id, 61);
      await apiIssueCredit(lot.api, bParty.eventId, { installmentId: bParty.installmentId, amount: 80 });
      lot.note(`Cliente com crédito de R$ 80,00: ${b.name}`, `crédito válido emitido da festa quitada ${eventUrl(lot, bParty.eventId)}`, { for: ['CE-02'] });
      const c = await creditClientEvent(lot, 'cred09c');
      lot.note(`Festa do cliente com crédito de R$ 100,00: ${c.clientName}`, `saldo da festa ${money(c.open.total)} · ${eventUrl(lot, c.open.id)}`, { for: ['CE-03', 'CE-04', 'CE-05', 'CE-06'] });
      await notePortalUsers(lot, { for: [['CE-05'], [], []] });
      const other = await otherCompanyWithData(lot);
      const otherApi = await extraCompanyApi(other);
      try {
        const otherPaid = await setupPaidEvent(otherApi, { clientId: other.clientId, activityIds: [other.activityId], budget: { eventDate: dayPlus(70), eventLocation: lot.rng.pick(VENUES) } });
        await apiIssueCredit(otherApi, otherPaid.eventId, { installmentId: otherPaid.installmentId, amount: 100 });
      } finally {
        await otherApi.dispose();
      }
      lot.note(`Outra empresa: ${other.name}`, `Login do dono: ${other.email} · Senha: ${other.password} · o cliente da festa aceita dela tem um crédito de R$ 100,00, emitido de uma segunda festa quitada`, { for: ['CE-06'] });
    },
  },
  {
    flow: 'FC-10',
    summary: 'Uma empresa própria do fluxo com o lembrete de material 2 dias antes, o WhatsApp, a Torre de controle e o roteiro da equipe ligados: a atividade de local fechado "Mímica com lona", 7 festas ao ar livre amanhã (dia de chuva no clima de teste) e 3 daqui a 2 dias (2 ao ar livre e 1 em local coberto), cada uma, menos a sem Plano B, com a equipe própria confirmada com acesso ao Portal, nos estados que cada cenário pede, 1 evento público ao ar livre amanhã, um segundo gestor, e a rotina diária já disparada duas vezes; e outra empresa própria sem o estoque, com uma festa ao ar livre amanhã.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, '10', rainPlanParties);
      // Na ordem do `rainPlanParties`: a empresa, a atividade, o segundo gestor e as festas.
      const note = noter(lot, {
        for: [['CE-02', 'CE-04', 'CE-05'], [], ['CF-04'], ['CF-01', 'CE-04'], ['CF-03'], ['CF-04'], ['CE-02', 'CE-04'], ['CE-03'], ['CE-05'], ['CE-05'], ['CF-02'], ['CE-01'], ['CE-01'], ['CE-04']],
      });
      note(`Empresa do Plano B: ${r.company.name}`, `${ownerLogin(r.company)} · lembrete de material 2 dias antes · número do WhatsApp da empresa: ${r.result.phoneNumberId} · a rotina diária já rodou duas vezes: o aviso de chuva e o lembrete de material estão no sino`);
      note('Atividade do Plano B', `${r.result.indoorName} · local fechado · usa o produto ${r.result.lonaName}`);
      note(`Segundo gestor: ${r.result.manager.email}`, `Senha: ${r.result.manager.password}`);
      r.result.parties.forEach((p) => note(p.label, p.detail));
      const noStock = await ownCompany(lot, 'semestoque10');
      try {
        setSubscriptionPlanDirect(noStock.account.tenantId, 'plan_free');
        const party = await setupRainParty(noStock.api);
        await apiCreateRainActivity(noStock.api, `Teatro de fantoches ${lot.id}`, { indoorSuitability: 'Indoor' });
        noteOwnCompany(lot, 'Empresa sem o estoque', noStock.account, [`1 festa ao ar livre amanhã, 14:00 às 18:00, sem Plano B, local "Quintal E2E ${party.suffix}"`, `atividade de local fechado "Teatro de fantoches ${lot.id}"`], { for: ['CE-06'] });
      } finally {
        await noStock.api.dispose();
      }
    },
  },
  {
    flow: 'FC-11',
    summary: 'Na empresa do lote: a categoria "Escola pública" do grupo Comunitário, uma festa cobrada já aceita, para comparar, um orçamento comunitário em rascunho de uma escola, três ações comunitárias confirmadas para 10 crianças (uma com o líder confirmado com Portal, uma com um colaborador só escalado e uma concluída) e os logins de perfil. Uma empresa própria do fluxo, toda no dia da carga: uma festa cobrada aceita, uma ação comunitária concluída com cachê de R$ 150,00, bônus de R$ 50,00 e despesa de R$ 80,00, e uma ação cancelada com despesa de R$ 500,00. E, na outra empresa da massa, uma ação comunitária do dia da carga com despesa de R$ 999,00.',
    run: async (lot) => {
      const c = await communityActions(lot);
      lot.note(`Categoria do grupo Comunitário: ${c.categoryName}`, 'para escolher no campo da categoria de um orçamento novo', { for: ['CF-01'] });
      lot.note(`Festa cobrada, para comparar: ${c.paid.clientName}`, `${brDate(c.paid.eventDate)} · aceita, com o sinal ainda a pagar · ${eventUrl(lot, c.paid.id)}`, { for: ['CF-01', 'CE-03'] });
      lot.note(`Orçamento comunitário em rascunho: ${c.school}`, `categoria ${c.categoryName} · 20 crianças · ${budgetUrl(lot, c.draftId)}`, { for: ['CF-01'] });
      lot.note('Ação comunitária com o líder do Portal (confirmada)', `para 10 crianças · líder ${portalLine(c.team[0]!)}, confirmado · ${eventUrl(lot, c.withLeader)}`, { for: ['CF-02'] });
      lot.note('Ação comunitária com um colaborador escalado (confirmada)', `para 10 crianças · ${c.team[1]!.name} escalado, sem responder · ${eventUrl(lot, c.escalated)}`, { for: ['CE-01', 'CE-02', 'CE-03'] });
      lot.note('Ação comunitária concluída', `contratada para 10 crianças · líder ${c.team[2]!.name} · ${eventUrl(lot, c.done)}`, { for: ['CE-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-01']] });
      const month = await inOwnCompany(lot, 'k11', communityMonth);
      const m = month.result;
      lot.note(
        `Empresa do mês comunitário: ${month.company.name}`,
        `${ownerLogin(month.company)} · tudo em ${brDate(tenantDayPlus(0))}, o dia da carga · festa cobrada de ${m.paid.clientName}, R$ ${m.paid.total.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${eventUrl(lot, m.paid.id)}) · ação comunitária concluída com o líder ${m.leader}, cachê R$ 150,00, bônus R$ 50,00 e despesa de transporte R$ 80,00 (${eventUrl(lot, m.actionId)}) · ação cancelada com despesa R$ 500,00 (${eventUrl(lot, m.cancelledId)})`,
        { for: ['CF-03', 'CE-04', 'CE-06'] },
      );
      const other = await otherCompanyCommunityAction(lot);
      lot.note(`Outra empresa: ${other.name}`, `Login do dono: ${other.email} · Senha: ${other.password} · uma ação comunitária do dia da carga com despesa de R$ 999,00`, { for: ['CE-06'] });
    },
  },
  {
    flow: 'FC-12',
    summary: 'Na empresa do lote, com a locação de equipamentos ligada: o tipo "Pula-pula da preparação" (dois passos obrigatórios, um opcional, a extensão obrigatória e a lona de chão opcional), a "Caixa de som" sem nada a preparar e com uma unidade livre, um tipo com o passo que exige foto e um com um passo da montagem no local; quatro festas aceitas, uma com a locação em rascunho, uma com a locação em preparação e duas com a locação reservada; quatro locações avulsas (duas em preparação, uma delas com os obrigatórios feitos, uma reservada do tipo com foto e uma em rascunho do tipo com montagem); a foto para enviar e os logins de perfil.',
    run: async (lot) => {
      const r = await rentalPreparation(lot);
      lot.note(`Tipo principal: ${r.mainName}`, 'passos "Higienizar a lona" e "Testar o soprador" (obrigatórios) e "Conferir as costuras" (opcional) · acessórios "Extensão" (obrigatório) e "Lona de chão" (transporte, opcional)', { for: ['CF-01'] });
      lot.note('Locação em rascunho ligada à festa', r.cf01, { for: ['CF-01'] });
      lot.note('Locação em preparação ligada à festa, tudo pendente', r.cf02, { for: ['CF-02'] });
      lot.note('Locação reservada ligada à festa, para a segunda locação', r.ce02, { for: ['CE-02'] });
      lot.note(`Tipo sem nada a preparar: ${r.plainName}`, 'uma unidade livre, sem passo nem acessório', { for: ['CE-02'] });
      lot.note('Locação reservada ligada à festa, preparação pendente', r.ce04, { for: ['CE-04', 'CE-05'] });
      lot.note('Locação em preparação, obrigatórios pendentes', r.ce01, { for: ['CE-01'] });
      lot.note('Locação em preparação, obrigatórios feitos, sem inspeção de saída', r.ce03, { for: ['CE-03'] });
      lot.note('Locação reservada do tipo com foto', `${r.ce06} · "Higienizar a lona" marcado no tipo com "Exige foto"`, { for: ['CE-06'] });
      lot.note('Foto para enviar', lotFile(lot, 'fc12-foto-da-lona.png', pngBytes({ width: 64, height: 64 })), { for: ['CE-06'] });
      lot.note('Locação em rascunho do tipo com montagem no local', `${r.ce07} · o tipo tem o passo obrigatório "Ancorar com estacas ou sacos de areia" na seção "Na montagem, no local"`, { for: ['CE-07'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
    },
  },
  {
    flow: 'FC-13',
    summary: 'Uma empresa própria do fluxo com a locação e o WhatsApp ligados: o responsável (Portal e telefone, com a conversa aberta no WhatsApp da empresa) e um segundo colaborador com Portal; cinco locações reservadas com entrega em 7 dias (a terceira com a manutenção marcada para hoje e a quinta para daqui a 3 dias, as duas com o responsável), uma com entrega amanhã e a manutenção pendente e uma com entrega amanhã de um tipo só com acessórios; a rotina diária já disparada; e os logins de perfil. Mais uma empresa própria com a locação e um colaborador com Portal, e outra sem a locação, também com um colaborador com Portal.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k13', preparationReminders);
      const x = r.result;
      lot.note(`Empresa dos lembretes: ${r.company.name}`, `${ownerLogin(r.company)} · a rotina diária já rodou no dia da carga · WhatsApp da empresa no simulador: ${x.phoneNumberId}`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03'] });
      lot.note(`Responsável: ${x.responsible.name}`, `${portalLine(x.responsible)} · telefone ${x.responsible.phone}, com a conversa aberta com a empresa`, { for: ['CF-02', 'CF-03'] });
      lot.note(`Segundo colaborador: ${x.second.name}`, portalLine(x.second), { for: ['CE-04'] });
      lot.note('Locação A1 (aviso de 7 dias aguardando ciência)', x.a[0]!.line, { for: ['CF-01'] });
      lot.note('Locação A2 (sem data marcada)', x.a[1]!.line, { for: ['CF-02'] });
      lot.note('Locação A3 (manutenção marcada para hoje, com o responsável)', x.a[2]!.line, { for: ['CF-03'] });
      lot.note('Locação A4 (aviso aguardando ciência)', x.a[3]!.line, { for: ['CE-02', 'CE-03'] });
      lot.note('Locação A5 (manutenção daqui a 3 dias, com o responsável)', `${x.a[4]!.line} · no Portal: ${lot.frontUrl}/portal/rental-preparations/${x.a[4]!.id}`, { for: ['CE-04', 'CE-05'] });
      lot.note('Locação B (entrega amanhã, manutenção pendente)', x.b.line, { for: ['CF-03'] });
      lot.note('Locação C (entrega amanhã, só acessórios)', `${x.c.line} · acessórios: carregador, extensão e microfone`, { for: ['CE-01'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa dos lembretes`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-03']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, `${ownerLogin(loc.company)} · colaborador ${portalLine(loc.result.collaborator)}`, { for: ['CE-05'] });
      const bare = await noRentalCompany(lot);
      lot.note(`Empresa sem a locação: ${bare.company.name}`, `${ownerLogin(bare.company)} · colaborador ${portalLine(bare.result.collaborator)}`, { for: ['CE-06'] });
    },
  },
  {
    flow: 'FC-14',
    summary: 'Uma empresa própria do fluxo com o WhatsApp e o lembrete de material 2 dias antes: o reutilizável "Piscina de bolinhas" com dois passos obrigatórios e um opcional, numa atividade de sete festas aceitas (três daqui a 10 dias e quatro daqui a 2), cada uma com a equipe e os passos no estado do cenário dela; cinco colaboradores com Portal; a rotina diária já disparada; e os logins de perfil. E a outra empresa da massa.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k14', reusablePreparation);
      const x = r.result;
      const party = (i: number) => `${brDate(x.parties[i]!.eventDate)} · cliente ${x.parties[i]!.clientName} · ${eventUrl(lot, x.parties[i]!.id)} · no Portal: ${lot.frontUrl}/portal/events/${x.parties[i]!.id}/material-checklist`;
      lot.note(`Empresa do material: ${r.company.name}`, `${ownerLogin(r.company)} · produto ${x.productName} na atividade ${x.activityName} · lembrete de material 2 dias antes · a rotina diária já rodou no dia da carga`, { for: ['CF-01', 'CF-02', 'CE-01', 'CE-02', 'CE-03', 'CE-06'] });
      lot.note('Festa 1 (10 dias, colaborador confirmado)', `${party(0)} · ${portalLine(x.team[0]!)}, confirmado · os três passos pendentes`, { for: ['CF-01'] });
      lot.note('Festa 2 (10 dias, passos pendentes)', `${party(1)} · ${portalLine(x.team[1]!)}, confirmado`, { for: ['CE-01'] });
      lot.note('Festa 3 (10 dias, item conferido)', `${party(2)} · ${portalLine(x.team[2]!)}, escalado sem responder · ${portalLine(x.team[3]!)}, confirmado · os dois obrigatórios feitos, "Secar ao sol" pendente e o item conferido`, { for: ['CE-02'] });
      lot.note('Festa 4 (2 dias, passos pendentes)', party(3), { for: ['CF-02'] });
      lot.note('Festa 5 (2 dias, item conferido)', `${party(4)} · "Lavar as bolinhas" feito, "Conferir a rede de proteção" em "Não se aplica" (Rede trocada ontem) e o item conferido`, { for: ['CE-06'] });
      lot.note('Festa 6 (2 dias, lembrete enviado)', `${party(5)} · ${portalLine(x.team[4]!)}, confirmado, telefone ${x.team[4]!.phone}, com a conversa aberta · WhatsApp da empresa no simulador: ${x.phoneNumberId}`, { for: ['CF-03'] });
      lot.note('Festa 7 (2 dias, passos pendentes)', party(6), { for: ['CE-03', 'CE-04', 'CE-05'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa do material`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-04']][i] }));
      await noteOtherCompany(lot, undefined, { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-15',
    summary: 'Uma empresa própria do fluxo com a locação, o WhatsApp e o assistente do colaborador ligados: cinco locações reservadas com entrega em 7 dias, cada uma com o aviso da manutenção aguardando ciência na caixa do dono (uma já encaminhada pelo WhatsApp e respondida com "ciente", duas encaminhadas pelo Portal sem ciência), três colaboradores com Portal (o primeiro com a conversa aberta no WhatsApp da empresa), um sem Portal e sem telefone e um Financeiro que era Gestor na reserva. Outra empresa própria com o assistente desligado: uma locação com o aviso já encaminhado pelo Portal e pelo WhatsApp e respondido com "ciente". E, na outra empresa da massa, um colaborador com Portal.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k15', acknowledgements);
      const x = r.result;
      lot.note(`Empresa dos avisos: ${r.company.name}`, `${ownerLogin(r.company)} · assistente do colaborador pelo WhatsApp ligado · WhatsApp da empresa no simulador: ${x.phoneNumberId}`, { for: ['CF-01', 'CF-02', 'CE-02', 'CE-03', 'CE-05'] });
      lot.note(`Colaborador com Portal e WhatsApp: ${x.main.name}`, `${portalLine(x.main)} · telefone ${x.main.phone}, com a conversa aberta com a empresa`, { for: ['CF-01', 'CF-02'] });
      lot.note('Locação R1 (aviso aguardando ciência)', x.rentals[0]!.line, { for: ['CF-01'] });
      lot.note('Locação R2 (aviso encaminhado pelo WhatsApp, respondido "ciente")', `${x.rentals[1]!.line} · encaminhado só pelo WhatsApp a ${x.main.name}, que respondeu "ciente"`, { for: ['CF-02'] });
      lot.note(`Colaborador com o aviso pendente: ${x.ce04.name}`, `${portalLine(x.ce04)} · recebeu pelo Portal o aviso da locação R3, sem ciência · ${x.rentals[2]!.line}`, { for: ['CE-04'] });
      lot.note(`Colaborador com a cópia do aviso: ${x.ce05.name}`, `${portalLine(x.ce05)} · recebeu pelo Portal o aviso da locação R4, sem ciência; o original segue na caixa do dono · ${x.rentals[3]!.line}`, { for: ['CE-05'] });
      lot.note('Locação R5 (aviso aguardando ciência)', x.rentals[4]!.line, { for: ['CE-01', 'CE-02', 'CE-03'] });
      lot.note(`Colaborador sem Portal nem telefone: ${x.nobody}`, 'para escolher na janela "Encaminhar aviso"', { for: ['CE-03'] });
      lot.note(`Usuário Financeiro, Gestor na reserva: ${x.financial.email}`, `Senha: ${x.financial.password} · tem na caixa os avisos das cinco locações`, { for: ['CE-01'] });
      const off = await inOwnCompany(lot, 'k15b', acknowledgementsWithoutAssistant);
      lot.note(
        `Empresa sem o assistente: ${off.company.name}`,
        `${ownerLogin(off.company)} · assistente do colaborador desligado · ${off.result.rental.line} · aviso encaminhado pelo Portal e pelo WhatsApp a ${portalLine(off.result.collaborator)}, que respondeu "ciente" · WhatsApp da empresa no simulador: ${off.result.phoneNumberId}`,
        { for: ['CE-06'] },
      );
      const other = await otherCompanyWithData(lot);
      const otherApi = await extraCompanyApi(other);
      try {
        const [person] = randomPeople(lot.rng, lot.id, 1, 'outra15');
        const created = await apiCreateCollaborator(otherApi, { name: person!.name, email: person!.email, phone: person!.phone });
        const portal = seedCollaboratorPortalUserDirect({ tenantId: other.tenantId, collaboratorId: created.id, emailPrefix: `outra15.${lot.id}` });
        lot.note(`Outra empresa: ${other.name}`, `Login do dono: ${other.email} · Senha: ${other.password} · colaborador ${person!.name} (Portal: ${portal.email} · Senha: ${portal.password})`, { for: ['CE-02'] });
      } finally {
        await otherApi.dispose();
      }
    },
  },
  {
    flow: 'FC-16',
    summary: 'Uma empresa própria do fluxo com a locação e o WhatsApp ligados, com a mensagem-modelo do aviso encaminhado aprovada: três veículos, seis colaboradores (quatro com Portal, o motorista do aviso pelo WhatsApp com a conversa aberta); três festas aceitas com locações ligadas (uma, uma e duas); uma locação avulsa sem transporte, para o isolamento; uma locação com entrega e retirada completas; três locações do mesmo dia com endereço no mapa, duas planejadas cada uma num veículo; uma sem equipe; uma com motorista e ajudante, para o endereço pelo WhatsApp; e os logins de perfil. E outra empresa própria com a locação, com um veículo e um colaborador.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k16', transportCompany);
      const x = r.result;
      lot.note(`Empresa do transporte: ${r.company.name}`, `${ownerLogin(r.company)} · WhatsApp da empresa no simulador: ${x.phoneNumberId}`, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-02', 'CE-03', 'CE-04', 'CE-05', 'CE-06'] });
      lot.note('Veículos', `${x.v1.name}, ${x.v2.name} e ${x.v3.name}`, { for: ['CF-01', 'CF-03'] });
      lot.note(`Motorista para escolher: ${x.d3.name}`, portalLine(x.d3), { for: ['CF-01', 'CE-05'] });
      lot.note(`Festa com uma locação: ${x.f1.clientName}`, `${brDate(x.f1.eventDate)} · ${eventUrl(lot, x.f1.id)} · locação ${x.cf01.line}`, { for: ['CF-01'] });
      lot.note('Locação para o isolamento', `${x.ce03.line} · sem transporte`, { for: ['CE-03'] });
      lot.note(`Festa com a locação sem transporte: ${x.f2.clientName}`, `${brDate(x.f2.eventDate)} · ${eventUrl(lot, x.f2.id)} · locação ${x.ce02.line}`, { for: ['CE-02'] });
      lot.note(`Festa com duas locações: ${x.f3.clientName}`, `${brDate(x.f3.eventDate)} · ${eventUrl(lot, x.f3.id)} · ${x.ce05.map((l) => l.line).join(' · ')}`, { for: ['CE-05'] });
      lot.note('Locação com entrega e retirada completas', `${x.cf02.line} · ${x.v3.name}, motorista ${portalLine(x.d1)}`, { for: ['CF-02'] });
      lot.note(`Rota de ${brDate(x.routeDate)}`, `A: ${x.route[0]!.line}, no ${x.v1.name} com ${x.d4.name} · B: ${x.route[1]!.line}, no ${x.v2.name} com ${x.d5.name} · C: ${x.route[2]!.line}, sem transporte planejado`, { for: ['CF-03', 'CE-04'] });
      lot.note('Locação sem equipe', x.noCrew.line, { for: ['CE-01', 'CE-06'] });
      lot.note(
        'Locação com motorista e ajudante',
        `${x.cf04.line} · endereço ${x.address} · ${x.v3.name} · motorista ${portalLine(x.d2)}, telefone ${x.d2.phone}, com a conversa aberta · ajudante ${portalLine(x.helper)}, telefone ${x.helper.phone}, sem conversa`,
        { for: ['CF-04'] },
      );
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa do transporte`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-01']][i] }));
      // CE-03: a outra empresa COM a locação (`kloc`), com um veículo e o colaborador dela.
      const loc = await rentalOtherCompany(lot);
      const locApi = await extraCompanyApi(loc.company);
      try {
        const vehicle = await apiCreateVehicle(locApi, { name: `Van da outra empresa ${lot.id}` });
        lot.note(`Outra empresa com a locação: ${loc.company.name}`, `${ownerLogin(loc.company)} · veículo ${vehicle.name} · colaborador ${loc.result.collaborator.name}`, { for: ['CE-03'] });
      } finally {
        await locApi.dispose();
      }
    },
  },
  {
    flow: 'FC-17',
    summary: 'Uma empresa própria do fluxo com a locação ligada: o tipo "Cadeira infantil" sem unidades, o "Banquinho" com 22 unidades, e um tipo de cadeira por cenário com as unidades em lote e a locação no estado de partida (reservada com duas unidades e uma livre com avaria aberta, quatro livres com uma avariada, reservada com um item que falhou, reservada para a troca, em preparação com a inspeção de saída, as 20 cadeiras retornadas sem a inspeção de volta e uma retornada já inspecionada); a foto para a inspeção; e os logins de perfil. Mais uma empresa própria com a locação e uma unidade.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k17', chairsCompany);
      const x = r.result;
      lot.note(`Empresa das cadeiras: ${r.company.name}`, `${ownerLogin(r.company)} · cliente para a locação nova: ${x.client}`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-05', 'CE-06'] });
      lot.note(x.cf01.label, x.cf01.detail, { for: ['CF-01'] });
      lot.note(x.ce01.label, x.ce01.detail, { for: ['CE-01'] });
      lot.note(x.cf02.label, x.cf02.detail, { for: ['CF-02'] });
      lot.note(x.ce03.label, x.ce03.detail, { for: ['CE-03'] });
      lot.note(x.ce04.label, x.ce04.detail, { for: ['CE-04'] });
      lot.note(x.ce05.label, x.ce05.detail, { for: ['CE-05'] });
      lot.note(x.ce02.label, x.ce02.detail, { for: ['CE-02'] });
      lot.note(x.cf03.label, x.cf03.detail, { for: ['CF-03'] });
      lot.note('Foto para a inspeção de volta', lotFile(lot, 'fc17-foto-da-cadeira.png', pngBytes({ width: 64, height: 64 })), { for: ['CF-03'] });
      lot.note(x.ce06.label, x.ce06.detail, { for: ['CE-06'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa das cadeiras`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], ['CF-02'], ['CE-04']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, `${ownerLogin(loc.company)} · tipo ${loc.result.typeName}, unidade ${loc.result.assetCode}`, { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-18',
    summary: 'Uma empresa própria do fluxo com a locação e o estoque ligados: o reutilizável "Cadeirinha" de R$ 25,00 numa atividade; cinco festas quitadas, cada uma com uma locação ligada que voltou com uma unidade avariada (a avaria sem decisão; a da última sem nenhuma foto), e duas festas quitadas e concluídas com uma cadeirinha a menos na conferência do material; e os logins de perfil, criados antes das avarias. Mais uma empresa própria com a locação, e outra só com o estoque, com uma festa futura.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k18', damagesCompany);
      const x = r.result;
      const damage = (d: { party: { id: string; clientName: string; date: string }; report: DamageReport }) =>
        `avaria de ${d.report.assetCode}, sem decisão: ${lot.frontUrl}/app/rentals/damage-reports/${d.report.id} · festa de ${d.party.clientName}, ${brDate(d.party.date)}, quitada: ${eventUrl(lot, d.party.id)}`;
      const loss = (p: { id: string; clientName: string; date: string }) => `festa de ${p.clientName}, ${brDate(p.date)}, quitada e concluída · uma ${x.productName} a menos, aguardando a conferência · ${eventUrl(lot, p.id)}`;
      lot.note(`Empresa das avarias: ${r.company.name}`, `${ownerLogin(r.company)} · produto ${x.productName}, R$ 25,00`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-06', 'CE-07'] });
      lot.note('Avaria para cobrar', damage(x.cf01), { for: ['CF-01'] });
      lot.note('Avaria para assumir', damage(x.cf02), { for: ['CF-02'] });
      lot.note('Avaria para o Gerente', damage(x.ce01), { for: ['CE-01'] });
      lot.note('Avaria para consultar', damage(x.shared), { for: ['CE-02', 'CE-03', 'CE-06'] });
      lot.note('Perda para cobrar', loss(x.cf03), { for: ['CF-03'] });
      lot.note('Perda para o Gerente', loss(x.ce04), { for: ['CE-04'] });
      lot.note('Avaria sem foto', damage(x.ce07), { for: ['CE-07'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa das avarias`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], ['CE-01', 'CE-04'], ['CE-02']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, ownerLogin(loc.company), { for: ['CE-03'] });
      const bare = await noRentalCompany(lot);
      lot.note(`Empresa sem a locação: ${bare.company.name}`, `${ownerLogin(bare.company)} · festa futura de ${bare.result.party.clientName}, ${brDate(bare.result.party.eventDate)}: ${eventUrl(lot, bare.result.party.id)}`, { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-19',
    summary: 'Uma empresa própria do fluxo com a locação e o estoque ligados e o reutilizável "Cadeirinha" de R$ 25,00 na atividade das ações: três ações comunitárias confirmadas cuja locação de dois pula-pulas voltou com a lona rasgada e o soprador queimado (a terceira já com o conserto e a baixa lançados como despesa), duas ações concluídas com uma cadeirinha a menos aguardando a conferência e uma festa aceita com despesa; e os logins de perfil. Mais uma empresa própria com a locação.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k19', communityDamagesCompany);
      const x = r.result;
      const damages = (d: typeof x.cf01) =>
        `ação comunitária de ${brDate(d.action.date)}: ${eventUrl(lot, d.action.id)} · locação ${d.rentalNumber} · lona rasgada (${d.torn.assetCode}): ${damageUrl(lot, d.torn.id)} · soprador queimado (${d.burnt.assetCode}): ${damageUrl(lot, d.burnt.id)}`;
      const loss = (a: { id: string; date: string }) => `ação comunitária de ${brDate(a.date)}, concluída · uma ${x.productName} a menos, aguardando a conferência · ${eventUrl(lot, a.id)}`;
      lot.note(`Empresa das ações: ${r.company.name}`, `${ownerLogin(r.company)} · produto ${x.productName}, R$ 25,00, na atividade das ações`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-04'] });
      lot.note('Ação com as duas avarias, sem mexer', damages(x.cf01), { for: ['CF-01', 'CE-01', 'CE-02', 'CE-05'] });
      lot.note('Ação com as avarias para consertar e dar baixa', damages(x.cf02), { for: ['CF-02'] });
      lot.note('Ação com a perda para confirmar', loss(x.cf03), { for: ['CF-03'] });
      lot.note('Ação com a perda para tentar cobrar', loss(x.ce03), { for: ['CE-03'] });
      lot.note('Ação com as despesas lançadas', `${damages(x.ce04)} · conserto de R$ 150,00 e baixa de R$ 300,00 já lançados`, { for: ['CE-04'] });
      lot.note(`Festa aceita, para comparar: ${x.paid.clientName}`, `${brDate(x.paid.eventDate)} · despesa de R$ 100,00 · ${eventUrl(lot, x.paid.id)}`, { for: ['CE-04'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa das ações`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-05']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, ownerLogin(loc.company), { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-20',
    summary: 'Uma empresa própria do fluxo com a locação ligada: a "Cama elástica" com 3 unidades e caução de R$ 300,00, a "Piscina de bolinhas" com 1 unidade, um tipo para inativar e um tipo sem unidade; dois orçamentos enviados com brinquedo e o link do cliente (um pede 2 piscinas, uma a mais do que existe), quatro em rascunho (um sem o endereço da festa) e quatro aceitos pelo link, com a locação da festa criada no aceite (reservada, em preparação, em rascunho com a piscina em falta e em rascunho sem nenhuma unidade); e os logins de perfil. Mais uma empresa própria com a locação, e outra sem ela.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k20', equipmentBudgetCompany);
      const x = r.result;
      lot.note(`Empresa dos brinquedos: ${r.company.name}`, `${ownerLogin(r.company)} · clientes e atividades para o orçamento novo`, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CF-05', 'CE-02', 'CE-03', 'CE-04', 'CE-05', 'CE-06', 'CE-08'] });
      lot.note(`Tipo ${x.bed.name}`, `3 unidades (${x.bed.codes.join(', ')}), caução de R$ 300,00 por unidade`, { for: ['CF-01'] });
      lot.note(`Tipo ${x.pool.name}`, `1 unidade (${x.pool.codes[0]}), sem caução`, { for: ['CF-02'] });
      lot.note('Orçamento enviado com 2 camas', x.cf03.line, { for: ['CF-03'] });
      lot.note('Orçamento enviado com 1 cama e 2 piscinas', `${x.cf04.line} · só 1 piscina cadastrada: falta 1 no aceite`, { for: ['CF-04'] });
      lot.note('Festa aceita com a locação reservada', x.cf05.line, { for: ['CF-05'] });
      lot.note('Rascunho com uma cama, para a linha repetida', x.ce02.line, { for: ['CE-02'] });
      lot.note('Rascunho com uma cama, para a repetição', x.ce03.line, { for: ['CE-03'] });
      lot.note(`Rascunho com o tipo para inativar: ${x.toInactivate.name}`, `${x.ce04.line} · o tipo tem 1 unidade (${x.toInactivate.codes[0]}) e só este orçamento`, { for: ['CE-04'] });
      lot.note('Rascunho com uma cama, sem o endereço da festa', `${x.ce05.line} · só o texto em "Local do evento"`, { for: ['CE-05'] });
      lot.note('Festa aceita com a locação em preparação', x.ce06.line, { for: ['CE-06'] });
      lot.note('Festa aceita com a piscina em falta', `${x.ce07.line} · locação em rascunho com a cama e a única piscina`, { for: ['CE-07', 'CE-09'] });
      lot.note(`Festa aceita sem nenhuma unidade: ${x.noUnit.name}`, `${x.ce08.line} · locação em rascunho, vazia`, { for: ['CE-08'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa dos brinquedos`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-07']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, ownerLogin(loc.company), { for: ['CE-09'] });
      const bare = await noRentalCompany(lot);
      lot.note(`Empresa sem a locação: ${bare.company.name}`, ownerLogin(bare.company), { for: ['CE-01'] });
    },
  },
  {
    flow: 'FC-21',
    summary: 'Uma empresa própria do fluxo com a locação ligada: o "Castelo inflável" com giro de 24 h e "Higienizar na volta" e um tipo sem giro próprio com uma locação reservada; por cenário, uma unidade do castelo com uma locação e a próxima da mesma unidade reservada depois (duas ainda em uso, cinco já concluídas com a limpeza da volta aberta, uma delas com a próxima saída em 2 dias); a rotina diária já disparada; e os logins de perfil. Mais uma empresa própria com a locação, e outra sem ela.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k21', turnaroundCompany);
      const x = r.result;
      lot.note(`Empresa do giro: ${r.company.name}`, `${ownerLogin(r.company)} · tipo ${x.typeName} com giro de 24 h e "Higienizar na volta" · a rotina diária já rodou no dia da carga`, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-05', 'CE-07'] });
      lot.note('Unidade em uso, para a volta', x.cf02, { for: ['CF-02'] });
      lot.note('Unidade com a limpeza aberta, para concluir', x.cf03, { for: ['CF-03'] });
      lot.note(`Tipo sem giro próprio: ${x.plainName}`, x.cf04, { for: ['CF-04'] });
      lot.note('Unidade em uso, para a locação a 10 h', x.ce02, { for: ['CE-02'] });
      lot.note('Unidade com a limpeza aberta, para a saída travada', x.ce03, { for: ['CE-03'] });
      lot.note('Unidade com a limpeza aberta, para as duas abas', x.ce04, { for: ['CE-04'] });
      lot.note('Unidade com a limpeza aberta, para editar', x.ce05, { for: ['CE-05'] });
      lot.note('Unidade com a limpeza aberta e a próxima saída em 2 dias', `${x.ce07} · o aviso "Limpeza da volta pendente" já está no sino`, { for: ['CE-07'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa do giro`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], ['CE-07'], ['CE-06']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, ownerLogin(loc.company), { for: ['CE-08'] });
      const bare = await noRentalCompany(lot);
      lot.note(`Empresa sem a locação: ${bare.company.name}`, ownerLogin(bare.company), { for: ['CE-08'] });
    },
  },
  {
    flow: 'FC-22',
    summary: 'Uma empresa própria do fluxo com a locação ligada: o "Castelo inflável" cujo passo "Fotografar a lona inteira" exige foto e a "Cama elástica" sem preparação; cinco colaboradores com Portal; sete locações do castelo reservadas, com o responsável e a manutenção marcada para amanhã (uma com 10 fotos no item, uma com 1 foto e uma unidade livre para a troca), duas da cama (em uso e retornada) e quatro avarias de festas quitadas (uma sem nenhuma foto); e os logins de perfil. Mais uma empresa própria com a locação.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k22', photoProofCompany);
      const x = r.result;
      lot.note(`Empresa das fotos: ${r.company.name}`, `${ownerLogin(r.company)} · tipo ${x.castleName}, passo "Fotografar a lona inteira" com "Exige foto"`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-05', 'CE-06', 'CE-07'] });
      lot.note('Locação 1 para preparar (reservada)', x.cf01[0]!.line, { for: ['CF-01'] });
      lot.note('Locação 2 para preparar (reservada)', x.cf01[1]!.line, { for: ['CF-01'] });
      lot.note('Locação para o "Feito" sem foto (reservada)', x.ce07.line, { for: ['CE-07'] });
      lot.note('Locação para o arquivo que não é foto (reservada)', x.ce01.line, { for: ['CE-01'] });
      lot.note('Locação com 10 fotos no item (reservada)', x.ce02.line, { for: ['CE-02'] });
      lot.note('Locação para a troca de unidade (reservada)', `${x.ce03.line} · unidade livre do mesmo tipo para a troca: ${x.spare}`, { for: ['CE-03'] });
      lot.note('Locação com 1 foto no item (reservada)', x.ce09.line, { for: ['CE-09', 'CE-10'] });
      lot.note(`Colaborador que não é o responsável: ${x.team[0]!.name}`, portalLine(x.team[0]!), { for: ['CE-09'] });
      lot.note('Locação para a volta com dano (em uso)', x.cf02, { for: ['CF-02'] });
      lot.note('Locação para a volta sem foto (retornada)', x.ce04, { for: ['CE-04'] });
      lot.note('Avaria para cobrar', x.cf03.line, { for: ['CF-03'] });
      lot.note('Avaria sem foto', x.ce05.line, { for: ['CE-05'] });
      lot.note('Avaria para as duas abas', `${x.ce06.line} · com uma foto da avaria`, { for: ['CE-06'] });
      lot.note('Avaria para consultar', x.consult.line, { for: ['CE-09', 'CE-10'] });
      lot.note('Foto para enviar', lotFile(lot, 'fc22-foto-da-lona.png', pngBytes({ width: 64, height: 64 })), { for: ['CF-01', 'CF-02', 'CF-03', 'CE-03', 'CE-05'] });
      lot.note('Arquivo de texto com nome de foto', lotFile(lot, 'fc22-lona.jpg', 'isto não é uma foto'), { for: ['CE-01'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa das fotos`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-09']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, ownerLogin(loc.company), { for: ['CE-10'] });
    },
  },
  {
    flow: 'FC-23',
    summary: 'Uma empresa própria do fluxo com a locação ligada: o "Castelo inflável" com um passo "Antes de sair do depósito" (opcional) e quatro "Na montagem, no local" (o primeiro exige foto) e um tipo igual para editar; quatro festas aceitas para o dia da carga; quinze colaboradores com Portal; e catorze locações do castelo com entrega no dia da carga, a inspeção de saída e o motorista da entrega com Portal (três em preparação, dez em trânsito, uma delas com um passo feito e outra com a montagem concluída, e uma retornada); e os logins de perfil. Mais uma empresa própria com a locação, e outra sem ela.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k23', onSiteSetupCompany);
      const x = r.result;
      lot.note(`Empresa da montagem: ${r.company.name}`, `${ownerLogin(r.company)} · tipo ${x.castleName} · veículo ${x.vehicle} · tudo com entrega no dia da carga`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-05', 'CE-07', 'CE-09', 'CE-11'] });
      lot.note('Locação da montagem (em preparação)', x.cf01.line, { for: ['CF-01'] });
      lot.note('Locação para conferir pelo Portal (em trânsito)', x.cf02.line, { for: ['CF-02'] });
      lot.note('Locação que volta com a montagem pendente (em preparação)', x.cf03.line, { for: ['CF-03'] });
      lot.note('Locação para concluir com obrigatório pendente (em trânsito)', x.ce01.line, { for: ['CE-01'] });
      lot.note('Locação para o "Feito" sem foto (em trânsito)', x.ce02.line, { for: ['CE-02'] });
      lot.note('Locação com "Área livre de 2 m em volta" feito (em trânsito)', x.ce03.line, { for: ['CE-03'] });
      lot.note('Locação de volta (retornada)', x.ce04.line, { for: ['CE-04'] });
      lot.note('Locação para as duas pessoas ao mesmo tempo (em trânsito)', x.ce05.line, { for: ['CE-05'] });
      lot.note('Locação de outra equipe (em trânsito)', x.ce06Other.line, { for: ['CE-06'] });
      lot.note(`Locação do colaborador da retirada: ${x.pickupLogin.name}`, `${x.ce06Own.line} · ele é só da retirada da locação de outra equipe`, { for: ['CE-06'] });
      lot.note('Locação para contar a preparação (em preparação)', x.ce07.line, { for: ['CE-07'] });
      lot.note(`Tipo para editar: ${x.toEditName}`, 'os mesmos passos do castelo, sem locação', { for: ['CE-08'] });
      lot.note('Locação da festa com a montagem aberta (em trânsito)', x.ce09.line, { for: ['CE-09', 'CE-10'] });
      lot.note('Locação para o "Não se aplica" sem motivo (em trânsito)', x.ce11Open.line, { for: ['CE-11'] });
      lot.note('Locação com a montagem concluída (em trânsito)', x.ce11Done.line, { for: ['CE-11'] });
      lot.note('Foto para enviar', lotFile(lot, 'fc23-foto-da-ancoragem.png', pngBytes({ width: 64, height: 64 })), { for: ['CF-02'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa da montagem`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-10']][i] }));
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, ownerLogin(loc.company), { for: ['CE-10'] });
      const bare = await noRentalCompany(lot);
      lot.note(`Empresa sem a locação: ${bare.company.name}`, `${ownerLogin(bare.company)} · colaborador ${portalLine(bare.result.collaborator)}`, { for: ['CE-10'] });
    },
  },
  {
    flow: 'FC-24',
    summary: 'Uma empresa própria do fluxo com a locação ligada, o modelo do termo de entrega gravado e o "Castelo inflável" com "Regras de uso" e caução de R$ 300,00: duas locações reservadas, seis confirmadas com o termo aguardando o aceite (com o link do cliente), uma confirmada com o termo já aceito pelo link e três em trânsito para hoje com o motorista da entrega no Portal (duas com o termo aguardando o aceite, uma sem termo); e os logins de perfil. Duas empresas próprias para quem muda o modelo: uma com duas locações confirmadas (uma com o termo gerado) e uma com uma locação em trânsito para hoje com o termo aguardando o aceite. Mais uma empresa própria com a locação e sem modelo.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k24', handoverTermCompany);
      const x = r.result;
      lot.note(`Empresa do termo: ${r.company.name}`, `${ownerLogin(r.company)} · modelo "${HANDOVER_TERM_TEMPLATE.title}" gravado · tipo ${x.castleName}, caução de R$ 300,00 · "Regras de uso": ${HANDOVER_TERM_USAGE_RULES}`, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-03', 'CE-04', 'CE-05', 'CE-06', 'CE-07', 'CE-10'] });
      lot.note('Locação para gerar o termo (reservada)', x.cf01.line, { for: ['CF-01'] });
      lot.note('Locação com o termo para o cliente aceitar (confirmada)', x.cf02.line, { for: ['CF-02'] });
      lot.note('Locação para aceitar no local (em trânsito)', x.cf03.line, { for: ['CF-03'] });
      lot.note('Locação fora da janela do termo (reservada)', x.ce01.line, { for: ['CE-01'] });
      lot.note('Locação com o termo para substituir (confirmada)', x.ce03.line, { for: ['CE-03'] });
      lot.note('Locação com o termo para o CPF inválido (confirmada)', x.ce04.line, { for: ['CE-04'] });
      lot.note('Locação com o termo já aceito pelo link (confirmada)', x.ce05.line, { for: ['CE-05'] });
      lot.note('Locação em trânsito sem termo', x.ce06.line, { for: ['CE-06', 'CE-08'] });
      lot.note('Locação com o termo para o Financeiro (confirmada)', x.ce08.line, { for: ['CE-08'] });
      lot.note('Entrega do motorista que não é da outra (em trânsito)', x.ce08Driver.line, { for: ['CE-08'] });
      lot.note('Locação com o termo para a outra empresa (confirmada)', x.ce09.line, { for: ['CE-09'] });
      lot.note('Locação com o termo para as duas abas (confirmada)', x.ce10.line, { for: ['CE-10'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa do termo`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], [], ['CE-08']][i] }));
      const model = await inOwnCompany(lot, 'k24b', async (o) => {
        const base = await handoverTermBase(o);
        return { blank: await base.confirmed(10, 'none'), issued: await base.confirmed(12, 'pending') };
      });
      lot.note(`Empresa do modelo: ${model.company.name}`, `${ownerLogin(model.company)} · modelo "${HANDOVER_TERM_TEMPLATE.title}" gravado · locação confirmada sem termo: ${model.result.blank.line} · locação com o termo gerado antes: ${model.result.issued.line}`, { for: ['CF-04'] });
      const change = await inOwnCompany(lot, 'k24c', async (o) => {
        const base = await handoverTermBase(o);
        const [driver] = await ownCollaborators(o, 'termo24c', [{ portal: true }]);
        return base.inTransit(driver!, true);
      });
      lot.note(`Empresa do texto que muda: ${change.company.name}`, `${ownerLogin(change.company)} · modelo "${HANDOVER_TERM_TEMPLATE.title}" gravado · locação para aceitar no local: ${change.result.line}`, { for: ['CE-02'] });
      const loc = await rentalOtherCompany(lot);
      lot.note(`Outra empresa com a locação: ${loc.company.name}`, `${ownerLogin(loc.company)} · sem modelo do termo gravado`, { for: ['CF-04', 'CE-09'] });
    },
  },
  {
    flow: 'FC-25',
    summary: 'Três empresas próprias do fluxo. A primeira, no mês seguinte ao da carga: a festa A com um custo repassado de R$ 50,00, outro de R$ 40,00 por conta da empresa e despesa de R$ 200,00, a festa B com despesa de R$ 80,00, uma despesa da empresa de R$ 300,00 e a festa C concluída sem despesa; no mês depois dele, uma ação comunitária com uma linha marcada para repassar e uma festa com repasse e despesa para cancelar. A segunda, com a locação de equipamentos: uma festa paga com despesa de R$ 50,00 e duas avarias (uma cobrada de R$ 180,00 e uma assumida e consertada por R$ 120,00). A terceira: uma festa com despesa datada do mês da carga e uma despesa da empresa do mês da carga. E os acessos ao Portal e a outra empresa da massa.',
    run: async (lot) => {
      const main = await inOwnCompany(lot, '25', passThroughCosts);
      const m = main.result;
      lot.note(`Empresa dos custos: ${main.company.name}`, `${ownerLogin(main.company)} · mês da massa: ${brMonth(m.month)}; o mês da carga sem lançamento`, { for: ['CF-02', 'CF-03', 'CE-05'] });
      lot.note('Festa A (repasse e despesa)', `${brMonth(m.month)} · custo repassado R$ 50,00, R$ 40,00 por conta da empresa, despesa R$ 200,00 · ${eventUrl(lot, m.ids.a)}`, { for: ['CF-01', 'CF-02', 'CF-03'] });
      lot.note('Festa B (só despesa)', `${brMonth(m.month)} · sem custo adicional, despesa R$ 80,00 · ${eventUrl(lot, m.ids.b)}`, { for: ['CF-02'] });
      lot.note('Despesa da empresa', `${brMonth(m.month)} · Material R$ 300,00`, { for: ['CF-02', 'CF-03'] });
      lot.note('Festa C (concluída, sem despesa)', `${brMonth(m.month)} · ${eventUrl(lot, m.ids.c)}`, { for: ['CF-03'] });
      lot.note('Ação comunitária com linha para repassar', `${brMonth(m.later)} · linha de R$ 30,00 marcada para repassar, despesa R$ 70,00 · ${eventUrl(lot, m.ids.community)}`, { for: ['CE-01'] });
      lot.note('Festa com repasse, para cancelar', `${brMonth(m.later)} · custo repassado R$ 60,00, despesa R$ 90,00 · ${eventUrl(lot, m.ids.cancel)}`, { for: ['CE-02'] });
      const damage = await inOwnCompany(lot, '45', async (o) => {
        enableFeatureFlagDirect(o.company.tenantId, 'feature_equipment_rental');
        return chargedAndAbsorbedDamages(o);
      });
      lot.note(`Empresa das avarias: ${damage.company.name}`, `${ownerLogin(damage.company)} · festa paga em ${brMonth(damage.result.month)}, despesa R$ 50,00, uma avaria cobrada de R$ 180,00 e uma assumida e consertada por R$ 120,00 · ${eventUrl(lot, damage.result.eventId)}`, { for: ['CF-04'] });
      const other = await inOwnCompany(lot, '55', expensesInAnotherMonth);
      lot.note(`Empresa da despesa em outro mês: ${other.company.name}`, `${ownerLogin(other.company)} · festa em ${brMonth(other.result.month)} com despesa de R$ 100,00 datada de ${brMonth(other.result.previous)} · despesa da empresa de R$ 75,00 em ${brMonth(other.result.previous)} · ${eventUrl(lot, other.result.eventId)}`, { for: ['CE-06'] });
      await notePortalUsers(lot, { for: [['CE-04'], [], []] });
      await noteOtherCompany(lot, 'event', { for: ['CE-05'] });
    },
  },
  {
    flow: 'FC-26',
    summary: 'Seis empresas próprias do fluxo, com os lançamentos no mês seguinte ao da carga. A da tendência: uma festa com repasse de R$ 50,00 e despesa de R$ 200,00 e uma despesa da empresa de R$ 100,00, mais R$ 120,00 da empresa no mês anterior ao da carga e R$ 80,00 três meses antes. A das avarias, com a locação e o estoque: duas festas com despesa, uma avaria cobrada, uma assumida sem custo, uma perda cobrada e uma assumida, e uma locação avulsa com avaria cobrada no dia da carga. A do conserto: uma festa quitada com despesa e uma avaria assumida sem custo. A da ação comunitária com uma avaria. A da exportação: o evento aberto ao público "=1+1" com despesa, uma festa com repasse maior que a despesa e uma despesa da empresa. E uma sem a locação, com uma perda assumida.',
    run: async (lot) => {
      const trend = await inOwnCompany(lot, 'k26a', trendCompany);
      lot.note(
        `Empresa da tendência: ${trend.company.name}`,
        `${ownerLogin(trend.company)} · mês de referência ${brMonth(trend.result.month)}: festa com repasse de R$ 50,00 e despesa de R$ 200,00 (${eventUrl(lot, trend.result.eventId)}) e despesa da empresa de R$ 100,00 · ${brMonth(tenantMonth(-1))}: despesa da empresa de R$ 120,00 · ${brMonth(tenantMonth(-3))}: despesa da empresa de R$ 80,00 · ${brMonth(tenantMonth(-2))}: sem nenhum lançamento`,
        { for: ['CF-01', 'CE-05'] },
      );
      const damages = await inOwnCompany(lot, 'k26b', monthDamagesCompany);
      const d = damages.result;
      lot.note(
        `Empresa das avarias: ${damages.company.name}`,
        `${ownerLogin(damages.company)} · mês da festa ${brMonth(d.month)} · festa 1 (${eventUrl(lot, d.p1)}): despesa de R$ 50,00, avaria cobrada de R$ 180,00, avaria assumida sem custo de conserto e uma cadeirinha de R$ 25,00 cobrada na conferência · festa 2 (${eventUrl(lot, d.p2)}): despesa de R$ 30,00 e duas unidades de R$ 40,00 assumidas na conferência · locação avulsa com avaria cobrada de R$ 70,00 no dia da carga, no mês ${brMonth(tenantMonth(0))}`,
        { for: ['CF-02', 'CE-03', 'CE-04'] },
      );
      lot.note(`Colaborador com Portal da empresa das avarias: ${d.portal.name}`, portalLine(d.portal), { for: ['CE-03'] });
      const repair = await inOwnCompany(lot, 'k26c', repairMonthCompany);
      lot.note(
        `Empresa do conserto: ${repair.company.name}`,
        `${ownerLogin(repair.company)} · mês da festa ${brMonth(repair.result.month)} · festa quitada com despesa de R$ 90,00: ${eventUrl(lot, repair.result.eventId)} · avaria de ${repair.result.assetCode} assumida, sem custo de conserto: ${damageUrl(lot, repair.result.damageId)}`,
        { for: ['CE-01', 'CE-04'] },
      );
      const community = await inOwnCompany(lot, 'k26d', communityDamageMonthCompany);
      lot.note(
        `Empresa da ação comunitária: ${community.company.name}`,
        `${ownerLogin(community.company)} · mês da ação ${brMonth(community.result.month)} · ação comunitária: ${eventUrl(lot, community.result.eventId)} · avaria sem custo de conserto: ${damageUrl(lot, community.result.damageId)}`,
        { for: ['CE-02'] },
      );
      const exported = await inOwnCompany(lot, 'k26e', exportMonthCompany);
      lot.note(
        `Empresa da exportação: ${exported.company.name}`,
        `${ownerLogin(exported.company)} · mês ${brMonth(exported.result.month)}: evento aberto ao público "=1+1" com despesa de R$ 40,00, festa com repasse de R$ 100,00 e despesa de R$ 30,00 (${eventUrl(lot, exported.result.negative)}) e despesa da empresa de R$ 200,00`,
        { for: ['CF-03'] },
      );
      const bare = await inOwnCompany(lot, 'k26f', lossWithoutRentalCompany);
      lot.note(
        `Empresa sem a locação: ${bare.company.name}`,
        `${ownerLogin(bare.company)} · mês da festa ${brMonth(bare.result.month)} · festa quitada com uma cadeirinha a menos, assumida na conferência: ${eventUrl(lot, bare.result.eventId)}`,
        { for: ['CE-03'] },
      );
    },
  },
  {
    flow: 'FC-27',
    summary: '5 empresas novas, com o e-mail confirmado e paradas na configuração inicial; uma empresa própria do fluxo, configurada, com uma atividade e um login de Gerente; na empresa do lote, um cliente empresa com o CNPJ 11.222.333/0001-81 e o usuário Financeiro; e os CNPJs de teste da consulta (ativa, com letras, baixada, que não existe e fora do ar).',
    run: async (lot) => {
      noteAccounts(lot, 'Empresa nova, parada na configuração inicial', await companyAccounts(lot, 'cnpj27', 5, { confirmed: true }), { for: [['CF-01'], ['CF-02'], ['CE-01'], ['CE-02'], ['CE-03']] });
      const own = await inOwnCompany(lot, '27', async (o) => {
        const [act] = await activities(o);
        return { activity: act!.name, manager: seedUserWithRoleDirect({ tenantId: o.company.tenantId, role: 'Manager', emailPrefix: `gerente27.${o.id}` }) };
      });
      lot.note(`Empresa configurada: ${own.company.name}`, `${ownerLogin(own.company)} · atividade ${own.result.activity} · Gerente: ${own.result.manager.email} · Senha: ${own.result.manager.password}`, { for: ['CF-03', 'CE-05'] });
      const [person] = randomPeople(lot.rng, lot.id, 1, 'cnpj27cli');
      const school = await apiCreateClient(lot.api, { type: 'PJ', name: `Escola Paulista ${lot.id}`, document: '11222333000181', phone: person!.phone, email: person!.email });
      lot.note(`Cliente empresa com CNPJ: Escola Paulista ${lot.id}`, `CNPJ 11.222.333/0001-81 · ${lot.frontUrl}/app/clients/${school.id}`, { for: ['CE-04'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      lot.note('CNPJs de teste da consulta', '11.222.333/0001-81 ativa (sede na Av. Paulista, sem posição no mapa) · 12.ABC.345/01DE-35 com letras (sede em Cuiabá) · 44.555.666/0001-81 baixada · 55.666.777/0001-81 não existe · 66.777.888/0001-81 consulta fora do ar', { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-05'] });
    },
  },
  {
    flow: 'FC-38',
    summary: 'Uma empresa própria do fluxo com o checkout da festa ligado (os seis itens sugeridos, o obrigatório "Recolher o lixo da festa" e a regra "Esvaziar o tobogã e enrolar a lona" no brinquedo locado) e o add-on de IA, a "Voz do cliente" e o "Checkout da festa com IA" ligados: 4 festas de hoje, cada uma levando um produto retornável e um tobogã locado, com o líder e um colega confirmados com acesso ao Portal (e um escalado sem responder e um que recusou), a terceira com o checkout já concluído pelo líder e a quarta com 3 sugestões da IA esperando o líder; 1 festa futura com o checkout ainda não aberto; e os logins de perfil, criados antes da conclusão. Mais uma empresa própria sem o add-on de IA, com uma festa de hoje no mesmo molde.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'k38', fullFlowCheckoutCompany);
      const x = r.result;
      const party = (i: number) => `Cliente ${x.today.parties[i]!.clientName} · ${x.today.parties[i]!.venue} · ${x.today.lines[i]} · ${eventUrl(lot, x.today.parties[i]!.id)}`;
      const suggestions = CHECKOUT_AI_SUGGESTIONS.map((s) => `"${s.title}"`).join(', ');
      lot.note(
        `Empresa do checkout: ${r.company.name}`,
        `${ownerLogin(r.company)} · checkout ligado: seis itens sugeridos + "${CHECKOUT_MANDATORY_ITEM}" (obrigatório) · regra "${PORTAL_CHECKOUT_RULE_TITLE}" no tobogã locado · "Voz do cliente" ligada em Configurações → Central de IA; menu "Voz do cliente", aba "Retornos", filtro "No local"`,
        { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01'] },
      );
      lot.note('Festa 1 de hoje (checkout não aberto)', party(0), { for: ['CF-01'] });
      lot.note('Festa 2 de hoje (checkout não aberto)', party(1), { for: ['CF-02'] });
      lot.note('Festa 3 de hoje (checkout concluído pelo líder)', `${party(2)} · o aviso "Checkout para revisar" já está no sino do dono e do Gestor`, { for: ['CE-01'] });
      lot.note('Festa 4 de hoje (3 sugestões da IA)', `${party(3)} · no card "Checkout da festa": ${suggestions}`, { for: ['CF-03'] });
      lot.note('Próxima festa (checkout não aberto)', `Cliente ${x.next.clientName} · ${brDate(x.next.eventDate)} · ${x.next.venue} · ${eventUrl(lot, x.next.id)} · abra a aba "Checkout" só depois da revisão: o item levado ao modelo aparece nela`, { for: ['CF-01'] });
      x.logins.forEach((u, i) => lot.note(`Usuário com perfil ${u.role} da empresa do checkout`, `Login: ${u.email} · Senha: ${u.password}`, { for: [[], ['CF-01', 'CE-01'], []][i] }));
      const bare = await inOwnCompany(lot, 'k38b', checkoutWithoutAiCompany);
      lot.note(
        `Empresa sem o add-on de IA: ${bare.company.name}`,
        `${ownerLogin(bare.company)} · festa de hoje de ${bare.result.party.clientName}: ${bare.result.line} · ${eventUrl(lot, bare.result.party.id)}`,
        { for: ['CE-02'] },
      );
    },
  },
  {
    flow: 'FC-40',
    summary: 'Uma empresa própria do fluxo, sem festas fechadas (a régua da antecedência é o parâmetro de 300 dias): 3 clientes, 3 atividades e 3 parceiros, 3 orçamentos em rascunho com a festa daqui a cerca de 11 meses (já confirmada), 3 orçamentos enviados com o link público do cliente, 3 leads novos com a data desejada daqui a cerca de 6 semanas, 4 festas aceitas com aviso na data ainda não conferidas e os logins de Administrador, Gestor e Financeiro; outra empresa própria com 34 festas aceitas (33 de sexta a domingo e 1 numa quarta) e um rascunho num sábado; e a outra empresa da massa com um lead.',
    run: async (lot) => {
      // PLANO-CONFERENCIA-DA-DATA-DO-EVENTO (e2e FC-40): o ponto de partida de
      // cada trecho do roteiro, numa empresa própria: a régua da antecedência e
      // o card "Datas para conferir" são da empresa inteira, e os outros fluxos
      // do lote fecham festas e deixam avisos na empresa do lote.
      const r = await inOwnCompany(lot, 'k40', async (own) => {
        const [cs, acts, ps] = [await clients(own), await activities(own), await partners(own)];
        const drafts = await draftBudgets(own, 330);
        const sent = await sentBudgets(own);
        const ls = await leads(own, 40);
        const events = await acceptedEvents(own, 330, 4);
        const logins = await roleUsers(own);
        return { cs, acts, ps, drafts, sent, ls, events, logins };
      });
      const x = r.result;
      const budgetLine = (b: SeededBudget) => `Cliente ${b.clientName} · festa em ${brDate(b.eventDate)} · ${b.venue} · atividade ${b.activityName} · ${budgetUrl(lot, b.id)}`;
      lot.note(`Empresa da conferência da data: ${r.company.name}`, `${ownerLogin(r.company)} · empresa nova, sem festas fechadas: a régua da antecedência é o parâmetro de 300 dias`, {
        for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CF-05', 'CE-02', 'CE-04', 'CE-05', 'CE-06'],
      });
      x.cs.forEach((c, i) => lot.note(`Cliente ${i + 1} da empresa da conferência: ${c.name}`, `E-mail: ${c.email} · Celular: ${c.phone}`));
      x.acts.forEach((a, i) => lot.note(`Atividade ${i + 1} da empresa da conferência: ${a.name}`, `R$ ${a.price},00 por criança`));
      const partner = noter(lot, { for: [['CE-05'], [], []] });
      x.ps.forEach((p, i) => partner(`Parceiro ${i + 1} da empresa da conferência: ${p.name}`, `CNPJ ${p.cnpj} · categoria Buffet`));
      const draft = noter(lot, { for: [['CF-01'], [], []] });
      x.drafts.forEach((b, i) => draft(`Orçamento ${i + 1} (rascunho com a data longe, já confirmada)`, budgetLine(b)));
      const sent = noter(lot, { for: [['CF-02', 'CF-03'], ['CE-02'], []] });
      x.sent.forEach((b, i) => sent(`Orçamento ${i + 1} (enviado)`, `${budgetLine(b)} · link do cliente: ${frontLink(lot, b.publicUrl)}`));
      const lead = noter(lot, { for: [['CF-05'], [], []] });
      x.ls.forEach((l, i) => lead(`Lead ${i + 1}: ${l.name}`, `situação Novo · WhatsApp ${l.phone} · data desejada ${brDate(l.desiredDate!)}, 10 crianças`));
      const party = noter(lot, { for: [['CF-04'], ['CF-04'], ['CF-04'], ['CE-04']] });
      x.events.forEach((e, i) =>
        party(`Festa ${i + 1} (aceita com aviso na data, a conferir)`, `Cliente ${e.clientName} · festa em ${brDate(e.eventDate)} · ${e.venue} · aviso: "${FAR_FROM_USUAL_LABEL}" · ${eventUrl(lot, e.id)}`),
      );
      const login = noter(lot, { for: [[], [], ['CE-04']] });
      x.logins.forEach((u) => login(`Usuário com perfil ${u.role} da empresa da conferência`, `Login: ${u.email} · Senha: ${u.password}`));

      // CE-01: 34 festas concentradas de sexta a domingo (molde do 5.11): a quarta
      // fica com 1/34 (2%) e avisa; o sábado não. A da quarta nasce primeiro, com
      // a amostra ainda abaixo de 30.
      const week = await inOwnCompany(lot, 'k40d', async (own) => {
        let toFriday = (5 - new Date().getUTCDay() + 7) % 7;
        if (toFriday < 3) toFriday += 7;
        await acceptedEventsAt(own, [{ date: dayPlus(toFriday + 12), fixedDate: true }]);
        await acceptedEventsAt(
          own,
          Array.from({ length: 33 }, (_, i) => ({ date: dayPlus(toFriday + Math.floor(i / 3) * 7 + (i % 3)), fixedDate: true })),
        );
        const [c] = await clients(own);
        const [a] = await activities(own);
        const saturday = dayPlus(toFriday + 36);
        const budget = await apiCreateBudget(own.api, { clientId: c!.id, activityIds: [a!.id], eventDate: saturday, childrenCount: 20, eventLocation: own.rng.pick(VENUES) });
        return { saturday, budgetId: budget.id, wednesday: dayPlus(toFriday + 12) };
      });
      lot.note(
        `Empresa com o histórico de fim de semana: ${week.company.name}`,
        `${ownerLogin(week.company)} · 34 festas aceitas: 33 de sexta a domingo, em 11 fins de semana seguidos, e 1 numa quarta (${brDate(week.result.wednesday)}) · rascunho num sábado (${brDate(week.result.saturday)}): ${budgetUrl(lot, week.result.budgetId)}`,
        { for: ['CE-01'] },
      );
      await noteOtherCompany(lot, 'lead', { for: ['CE-04', 'CE-06'] });
    },
  },
  {
    flow: 'FC-28',
    summary: '4 casas de recreadores, cada uma com material: a da Ana, nunca contada, com 5 bolas e 3 colas; a da Bia com a contagem completa pedida pelo dono e sem resposta; a da Carla com a correção pedida pelo Portal aguardando revisão; e a do Davi, sem acesso ao Portal.',
    run: async (lot) => {
      const items: Array<[string, number]> = [['Bola de vinil', 5], ['Cola', 3]];
      const ana = await homeStock(lot, 'fc28a', 'Ana', { items });
      const bia = await homeStock(lot, 'fc28b', 'Bia', { items });
      const carla = await homeStock(lot, 'fc28c', 'Carla');
      const davi = await homeStock(lot, 'fc28d', 'Davi', { portal: false });
      lot.note('Casa da Ana (nunca contada)', `${homeLine(ana)} · em Estoque → Locais: ${lot.frontUrl}/app/stock/locations`, { for: ['CF-01'] });
      lot.note('Contagem aberta da casa da Bia', `${countLinks(lot, await openFullCount(lot, bia.locationId))} · ${homeLine(bia)}`, { for: ['CE-01', 'CE-04'] });
      lot.note('Casa da Carla (correção aguardando revisão)', `${countLinks(lot, await portalCorrection(carla, 3, 'Lost'))} · ${homeLine(carla)}`, { for: ['CE-02'] });
      lot.note('Casa do Davi (sem Portal)', homeLine(davi), { for: ['CE-03'] });
    },
  },
  {
    flow: 'FC-29',
    summary: 'Uma empresa própria com a contagem do estoque de casa a cada 30 dias e prazo de 7, o WhatsApp conectado e 3 casas sem contagem há 31 dias, com 5 bolas cada: a da Ana e a da Carla, com acesso ao Portal e a conversa do WhatsApp aberta, e a da Bia, sem Portal. A carga roda o ciclo diário, que abre a contagem das duas primeiras.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'b5', async (own) => {
        const phoneNumberId = await whatsappChannel(own);
        await apiSetSettingParameter(own.api, 'STOCK_HOME_COUNT_INTERVAL_DAYS', 30);
        await apiSetSettingParameter(own.api, 'STOCK_HOME_COUNT_DUE_DAYS', 7);
        const ana = await homeStock(own, 'fc29a', 'Ana');
        const carla = await homeStock(own, 'fc29c', 'Carla');
        const bia = await homeStock(own, 'fc29b', 'Bia', { portal: false });
        for (const h of [ana, carla, bia]) backdateStockLocationCreatedAtDirect(h.locationId, 31);
        for (const h of [ana, carla]) await receiveInbound(phoneNumberId, toE164Br(h.person.phone), 'Oi, sou da equipe');
        await apiTriggerDailyJob(own.api);
        return [ana, carla, bia].map((h) => `${homeLine(h)} · casa criada há 31 dias`);
      });
      lot.note(`Empresa da contagem agendada: ${r.company.name}`, `${ownerLogin(r.company)} · contagem a cada 30 dias, prazo de 7 · WhatsApp conectado · ciclo diário rodado na carga · contagens em ${lot.frontUrl}/app/stock/counts`, {
        for: ['CF-01', 'CF-02', 'CE-01'],
      });
      const home = noter(lot, { for: [['CF-01'], ['CF-02'], ['CE-01']] });
      ['Casa da Ana (contagem aberta pelo ciclo)', 'Casa da Carla (contagem aberta pelo ciclo)', 'Casa da Bia (sem Portal)'].forEach((label, i) => home(label, r.result[i]!));
    },
  },
  {
    flow: 'FC-30',
    summary: 'Uma empresa própria com o lembrete da conferência 7 dias antes, o WhatsApp conectado e 3 festas agendadas nos próximos dias, cada uma com uma recreadora confirmada, com acesso ao Portal e a conversa do WhatsApp aberta: a Ana ainda não conferiu; a Bia conferiu; a Carla conferiu e depois o horário mudou. A carga roda o ciclo diário no fim.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'b6', async (own) => {
        await apiSetSettingParameter(own.api, 'EVENT_INFO_REVIEW_REMINDER_DAYS', 7);
        const phoneNumberId = await whatsappChannel(own);
        const team = await ownCollaborators(own, 'conf30', [
          { portal: true, firstName: 'Ana' },
          { portal: true, firstName: 'Bia' },
          { portal: true, firstName: 'Carla' },
        ]);
        const parties = await acceptedEventsAt(own, [3, 4, 5].map((d) => ({ date: tenantDayPlus(d), fixedDate: true, startTime: '14:00', endTime: '18:00' })));
        for (let i = 0; i < 3; i++) await confirmTeam(own, parties[i]!.id, [team[i]!]);
        await reviewPartyByPortal(team[1]!, parties[1]!.id);
        await reviewPartyByPortal(team[2]!, parties[2]!.id);
        await apiPatchEvent(own.api, parties[2]!.id, { startTime: '15:00', endTime: '19:00' });
        for (const p of team) await receiveInbound(phoneNumberId, toE164Br(p.phone), 'Oi, sou da equipe');
        await apiTriggerDailyJob(own.api);
        return parties.map((e, i) => `${brDate(e.eventDate)} · ${portalLine(team[i]!)} · no Portal: ${own.frontUrl}/portal/events/${e.id} · no escritório: ${eventUrl(own, e.id)}`);
      });
      lot.note(`Empresa da conferência da festa: ${r.company.name}`, `${ownerLogin(r.company)} · lembrete da conferência 7 dias antes · WhatsApp conectado · ciclo diário rodado na carga`, {
        for: ['CF-01', 'CF-02', 'CF-03'],
      });
      const party = noter(lot, { for: [['CF-01'], ['CF-02'], ['CF-03']] });
      const labels = ['Festa 1 (Ana confirmada, ainda não conferiu)', 'Festa 2 (Bia já conferiu)', 'Festa 3 (Carla conferiu, o horário mudou e o ciclo já avisou)'];
      const extra = ['', ' · conferiu a versão atual', ' · conferiu às 14:00 às 18:00; o horário mudou para 15:00 às 19:00'];
      labels.forEach((label, i) => party(label, `${r.result[i]!}${extra[i]!}`));
    },
  },
  {
    flow: 'FC-34',
    summary: '2 casas de recreadoras com acesso ao Portal: a da Ana com 5 bolas e 3 colas, sem correção, e a da Bia com 5 bolas e a correção pedida pelo Portal aguardando revisão (3 bolas, motivo "Perdi"). Mais o usuário Financeiro.',
    run: async (lot) => {
      const ana = await homeStock(lot, 'fc34a', 'Ana', { items: [['Bola de vinil', 5], ['Cola', 3]] });
      const bia = await homeStock(lot, 'fc34b', 'Bia');
      lot.note('Casa da Ana (5 bolas e 3 colas)', `${homeLine(ana)} · no Portal: ${lot.frontUrl}/portal/my-stock`, { for: ['CF-01'] });
      lot.note('Correção da Bia (aguardando revisão)', `${countLinks(lot, await portalCorrection(bia, 3, 'Lost'))} · ${homeLine(bia)}`, { for: ['CE-01'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-01']] });
    },
  },
  {
    flow: 'FC-35',
    summary: 'Uma empresa própria com a margem de crianças a mais em 10% e a lista de compras inteligente ligada, e 3 festas de 20 crianças com a "Bexiga" (100 no estoque) e o "Giz" (1 no estoque), cada um a 1 por criança: uma agendada, uma com o líder escalado e confirmado, pronta para concluir, e uma concluída.',
    run: async (lot) => {
      const r = await inOwnCompany(lot, 'b7', async (own) => {
        await apiSetAiFeature(own.api, 'ai_shopping_list', true);
        await apiSetSettingParameter(own.api, MATERIAL_MARGIN_SETTING_KEY, 10);
        const first = await marginParty(own, 'fc35a', 10, { withGiz: true });
        const second = await marginParty(own, 'fc35b', 12, { withGiz: true });
        const third = await marginParty(own, 'fc35c', 14, { withGiz: true });
        const [leader] = await ownCollaborators(own, 'margem35', [{ firstName: 'Iara' }]);
        await confirmTeam(own, second.eventId, [leader!]);
        await completeWithLeader(own, third.eventId);
        return [marginLine(own, first), `${marginLine(own, second)} · líder ${leader!.name}, confirmada`, `${marginLine(own, third)} · concluída pela carga`];
      });
      lot.note(`Empresa da margem de 10%: ${r.company.name}`, `${ownerLogin(r.company)} · margem de crianças a mais em 10% · lista de compras inteligente ligada`, { for: ['CF-01', 'CF-02', 'CE-01'] });
      const party = noter(lot, { for: [['CF-01'], ['CF-02'], ['CE-01']] });
      ['Festa 1 (20 crianças, margem da empresa)', 'Festa 2 (20 crianças, para concluir)', 'Festa 3 (concluída)'].forEach((label, i) => party(label, r.result[i]!));
    },
  },
  {
    flow: 'FC-36',
    summary: '2 empresas próprias: uma com 9 festas concluídas de 20 crianças com 23 presentes; outra com 10 festas concluídas (9 com 23 presentes e 1 com 20), a margem em 0% e mais 2 festas de 20 crianças com 20 "Bexigas" reservadas cada, uma agendada daqui a 5 dias e uma em andamento.',
    run: async (lot) => {
      const nine = await inOwnCompany(lot, 'b8', async (own) => measuredParties(own, [23, 23, 23, 23, 23, 23, 23, 23, 23]));
      lot.note(`Empresa com 9 festas medidas: ${nine.company.name}`, `${ownerLogin(nine.company)} · 9 festas concluídas de 20 crianças, com 23 presentes · em Configurações → Parâmetros: ${lot.frontUrl}/app/settings/parameters`, { for: ['CE-01'] });
      const ten = await inOwnCompany(lot, 'b9', async (own) => {
        await apiSetSettingParameter(own.api, MATERIAL_MARGIN_SETTING_KEY, 0);
        await measuredParties(own, [23, 23, 23, 23, 23, 23, 23, 23, 23, 20]);
        const scheduled = await marginParty(own, 'fc36a', 0, { date: tenantDayPlus(5) });
        const running = await marginParty(own, 'fc36b', 0, { date: tenantDayPlus(3) });
        await startWithLeader(own.api, running.eventId);
        return [marginLine(own, scheduled), `${marginLine(own, running)} · iniciada pela carga`];
      });
      lot.note(`Empresa com 10 festas medidas: ${ten.company.name}`, `${ownerLogin(ten.company)} · 10 festas concluídas de 20 crianças: 9 com 23 presentes e 1 com 20 · margem em 0% · em Configurações → Parâmetros: ${lot.frontUrl}/app/settings/parameters`, {
        for: ['CF-01', 'CF-02'],
      });
      const party = noter(lot, { for: [['CF-02'], ['CF-02']] });
      ['Festa agendada', 'Festa em andamento'].forEach((label, i) => party(label, `${ten.result[i]!} · 20 reservadas`));
    },
  },
  {
    flow: 'FC-31',
    summary: 'Uma empresa própria com o lembrete de material 2 dias antes e o WhatsApp conectado, e 2 festas daqui a 2 dias com uma atividade que leva material: a "Festa 1" com duas recreadoras confirmadas e a "Festa 2" com um recreador confirmado, todos com acesso ao Portal e a conversa do WhatsApp aberta. A carga roda a rotina diária duas vezes no fim.',
    run: async (lot) => {
      // Etapa 567 — o lembrete de material vale para a empresa inteira: empresa própria.
      const r = await inOwnCompany(lot, 'k31', async (own) => {
        const phoneNumberId = await whatsappChannel(own);
        await apiSetSettingParameter(own.api, 'EVENT_MATERIAL_CHECKLIST_REMINDER_DAYS', 2);
        const productName = `Giz do lembrete ${own.id}`;
        const product = await apiCreateProduct(own.api, { name: productName });
        const activity = { name: `Amarelinha do lembrete ${own.id}`, id: '' };
        activity.id = (await apiCreateActivity(own.api, { name: activity.name, activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: false }] })).id;
        const team = await ownCollaborators(own, 'lemb31', [{ portal: true }, { portal: true }, { portal: true }]);
        const parties = await acceptedEventsAt(own, [
          { date: tenantDayPlus(2), fixedDate: true, startTime: '14:00', endTime: '18:00', activity },
          { date: tenantDayPlus(2), fixedDate: true, startTime: '09:00', endTime: '12:00', activity },
        ]);
        await confirmTeam(own, parties[0]!.id, [team[0]!, team[1]!]);
        await confirmTeam(own, parties[1]!.id, [team[2]!]);
        for (const p of team) await receiveInbound(phoneNumberId, toE164Br(p.phone), 'Oi, sou da equipe');
        await apiTriggerDailyJob(own.api);
        await apiTriggerDailyJob(own.api);
        const line = (i: number, people: typeof team) =>
          `${brDate(parties[i]!.eventDate)} · ${activity.name} (leva o ${productName}) · ${people.map((p) => `${portalLine(p)} · celular ${p.phone}`).join(' · ')} · ${eventUrl(own, parties[i]!.id)}`;
        return { phoneNumberId, lines: [line(0, [team[0]!, team[1]!]), line(1, [team[2]!])] };
      });
      lot.note(
        `Empresa do lembrete de material: ${r.company.name}`,
        `${ownerLogin(r.company)} · lembrete de material 2 dias antes · WhatsApp conectado, número da empresa no simulador: ${r.result.phoneNumberId} · rotina diária rodada duas vezes na carga`,
        { for: ['CF-01', 'CF-02', 'CE-01'] },
      );
      const party = noter(lot, { for: [['CF-01', 'CE-01'], ['CF-02']] });
      ['Festa 1 (daqui a 2 dias, duas recreadoras confirmadas)', 'Festa 2 (daqui a 2 dias, um recreador confirmado)'].forEach((label, i) => party(label, r.result.lines[i]!));
    },
  },
  {
    flow: 'FC-32',
    summary: 'Uma empresa própria com o lembrete de parcela 3 dias antes, o aviso ao cliente ligado e o WhatsApp conectado com o modelo do lembrete aprovado, e 2 festas aceitas, cada uma de um cliente com e-mail e celular e com a parcela única vencendo em 3 dias. A carga roda a rotina diária duas vezes no fim.',
    run: async (lot) => {
      // Etapa 567 — o lembrete e o aviso ao cliente valem para a empresa inteira: empresa própria.
      const r = await inOwnCompany(lot, 'k32', async (own) => {
        seedPaymentReminderWhatsApp(own.company.tenantId);
        // O assistente já leu os entitlements: o plano reaplicado pelo painel invalida o cache (como o `reminderCompany` do 11.x).
        await apiChangeTenantPlanBySuperAdmin(own.company.tenantId, SIGNUP_PLAN_CODE);
        await apiSetSettingParameter(own.api, 'FINANCIAL_INSTALLMENT_REMINDER_DAYS', '3');
        await apiSetSettingParameter(own.api, 'FINANCIAL_INSTALLMENT_REMINDER_NOTIFY_CLIENT', 'true');
        const dueDate = tenantDayPlus(3);
        const out: Array<{ id: string; line: string }> = [];
        for (const p of randomPeople(own.rng, own.id, 2, 'cliente32')) {
          const client = await apiCreateClient(own.api, { name: p.name, email: p.email, phone: p.phone, document: p.cpf });
          const eventDate = own.freeDay(dayPlus(20 + out.length * 7));
          const { eventId } = await setupAcceptedEvent(own.api, { clientId: client.id, budget: { eventDate, childrenCount: 15, eventLocation: own.rng.pick(VENUES) } });
          const { eventTotal } = await apiGetPaymentSummary(own.api, eventId);
          await apiCreatePaymentPlan(own.api, eventId, [{ order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate }]);
          out.push({ id: eventId, line: `Cliente ${p.name} · e-mail ${p.email} · celular ${p.phone} · festa em ${brDate(eventDate)} · parcela única de ${money(eventTotal)} vence em ${brDate(dueDate)} · ${eventUrl(own, eventId)}` });
        }
        await apiTriggerDailyJob(own.api);
        await apiTriggerDailyJob(own.api);
        // A submissão sai pelo Outbox: a carga espera as mensagens existirem.
        for (const e of out) await waitForPendingMessage(own.api, e.id);
        return out.map((e) => e.line);
      });
      lot.note(
        `Empresa do lembrete de parcela: ${r.company.name}`,
        `${ownerLogin(r.company)} · lembrete 3 dias antes · aviso ao cliente ligado · WhatsApp conectado com o modelo do lembrete aprovado · rotina diária rodada duas vezes na carga · em Mensagens ao cliente: ${lot.frontUrl}/app/client-messages`,
        { for: ['CF-01', 'CE-01', 'CE-02'] },
      );
      const party = noter(lot, { for: [['CF-01', 'CE-01'], ['CE-02']] });
      ['Festa 1 (parcela que vence em 3 dias)', 'Festa 2 (parcela que vence em 3 dias)'].forEach((label, i) => party(label, r.result[i]!));
    },
  },
  {
    flow: 'FC-33',
    summary: 'Duas empresas próprias com o WhatsApp conectado e a Inteligência de Conversas no plano: a A com a extração ligada (só resumo e próximo passo), a "Conversa 1" com três mensagens seguidas do cliente e a "Conversa 2", que já teve a primeira sugestão e recebeu depois uma mensagem nova; a B com a extração desligada, que recebeu do mesmo número a mensagem da Conversa 1. As respostas da IA ficam prontas no simulador.',
    run: async (lot) => {
      // Etapa 567 — a extração liga na empresa inteira; o mesmo número fala com A e com B (molde do spec 33).
      const phone1 = toE164Br(randomMobile(lot.rng));
      const phone2 = toE164Br(randomMobile(lot.rng));
      const firstText = (marker: string) => [`Oi! Queria orçar uma festa (${marker}) (1/3)`, `Seria no sábado (${marker}) (2/3)`, `Umas 15 crianças (${marker}) (3/3)`];
      const a = await inOwnCompany(lot, 'k33a', async (own) => {
        const phoneNumberId = conversationTenant(own.company.tenantId);
        const config = await own.api.put('/api/conversation-intelligence/config', {
          data: {
            enabled: true, extractLeads: false, extractBudgets: false, extractPayments: false, summarize: true,
            autoApplyLeads: false, autoApplyBudgets: false, autoApplySummaries: false, autoApplyMinConfidence: 0.8, contextWindowMessages: 20,
          },
        });
        await assertOk(config, 'PUT /api/conversation-intelligence/config (massa FC-33)');
        // Conversa 2 primeiro: a carga espera a primeira sugestão (debounce de 90 s + o ciclo do worker) e manda a mensagem nova.
        const before = `conversa2a${own.id}`;
        const after = `conversa2b${own.id}`;
        await fakeOpenAi.scriptNext(before, summaryResponse(`Cliente quer festa para 20 crianças (${before})`));
        await fakeOpenAi.scriptNext(after, summaryResponse(`Cliente confirmou o domingo (${after})`));
        await receiveInbound(phoneNumberId, phone2, `Bom dia! Vocês fazem festa para 20 crianças? (${before})`);
        const conversation2 = await apiConversationIdByPhone(own.api, phone2);
        await waitForExtraction(own, conversation2);
        await receiveInbound(phoneNumberId, phone2, `Pode ser no domingo à tarde (${after})`);
        const marker1 = `conversa1${own.id}`;
        await fakeOpenAi.scriptNext(marker1, summaryResponse(`Cliente quer festa para 15 crianças no sábado (${marker1})`));
        const t0 = Math.floor(Date.now() / 1000) - 3;
        const texts = firstText(marker1);
        for (let i = 0; i < texts.length; i++) await receiveInbound(phoneNumberId, phone1, texts[i]!, { timestamp: t0 + i });
        return { marker1, before, after };
      });
      const b = await inOwnCompany(lot, 'k33b', async (own) => {
        const phoneNumberId = conversationTenant(own.company.tenantId);
        await receiveInbound(phoneNumberId, phone1, firstText(a.result.marker1)[0]!);
      });
      lot.note(`Empresa A da extração: ${a.company.name}`, `${ownerLogin(a.company)} · Inteligência de Conversas ligada, só resumo e próximo passo · WhatsApp conectado · ${lot.frontUrl}/app/conversation-intelligence`, { for: ['CF-01', 'CF-02', 'CE-01'] });
      lot.note('Conversa 1', `três mensagens seguidas do celular ${phone1} · resumo: "Cliente quer festa para 15 crianças no sábado (${a.result.marker1})" · a sugestão aparece cerca de 2 minutos depois da carga`, { for: ['CF-01', 'CE-01'] });
      lot.note('Conversa 2', `celular ${phone2} · a primeira sugestão já nasceu e o cliente mandou depois "Pode ser no domingo à tarde" · resumos: "Cliente quer festa para 20 crianças (${a.result.before})" e "Cliente confirmou o domingo (${a.result.after})" · a sugestão da janela nova aparece cerca de 2 minutos depois da carga`, { for: ['CF-02'] });
      lot.note(`Empresa B da extração: ${b.company.name}`, `${ownerLogin(b.company)} · recurso no plano, extração desligada · recebeu do celular ${phone1} a primeira mensagem da Conversa 1`, { for: ['CE-02'] });
    },
  },
  {
    flow: 'FC-37',
    summary: '3 orçamentos enviados com o link do cliente; 2 festas aceitas pelo cliente; 1 festa com um recreador escalado como líder aguardando a confirmação pelo Portal; 1 festa com o contrato enviado pela assinatura digital e assinado pelo cliente no simulador; 1 festa com a parcela única vencida ontem (a carga rodou a rotina diária); 1 festa aceita pelo link com a residência corrigida e o formulário do cliente preenchido; 1 série semanal de 3 festas com o horário de início propagado pela série; uma empresa própria com o WhatsApp e o assistente do colaborador, com 3 festas já movimentadas pela equipe (confirmação e conferência pelo Portal, recusa pelo WhatsApp, confirmação pelo dono; confirmação automática pelo prazo; check-in pelo WhatsApp, início, check-out, conclusão e conferência de materiais pelo Portal, com a perda cobrada pelo dono); os logins de Administrador, Gestor e Financeiro e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      // Etapa 567 — o histórico é por festa: tudo na empresa do lote, um registro por cenário que o consome.
      const sent = noter(lot, { for: [['CF-01', 'CF-07'], [], []] });
      (await sentBudgets(lot, 210)).forEach((b, i) => sent(`Orçamento ${i + 1} (enviado)`, `Cliente ${b.clientName} · festa em ${brDate(b.eventDate)} · link do cliente: ${frontLink(lot, b.publicUrl)} · ${budgetUrl(lot, b.id)}`));
      const accepted = noter(lot, { for: [['CF-02'], ['CF-06', 'CE-04', 'CE-05', 'CE-06']] });
      (await acceptedEvents(lot, 220, 2)).forEach((e, i) => accepted(`Festa ${i + 1} (aceita pelo cliente)`, `Cliente ${e.clientName} · festa em ${brDate(e.eventDate)} · ${eventUrl(lot, e.id)}`));
      const [escalated] = await acceptedEvents(lot, 235, 1);
      const [recreator] = await ownCollaborators(lot, 'hist37', [{ portal: true }]);
      await apiAssignCollaborator(lot.api, escalated!.id, recreator!.id, { isLeader: true });
      lot.note('Festa com a escala aguardando o Portal', `Cliente ${escalated!.clientName} · festa em ${brDate(escalated!.eventDate)} · líder ${portalLine(recreator!)}, aguardando a confirmação · ${eventUrl(lot, escalated!.id)}`, { for: ['CF-03', 'CE-03'] });
      // O setupFormalizedContract liga a assinatura digital por SQL, sem invalidar o cache de entitlements.
      await feature(lot, 'feature_digital_signature');
      const contract = await setupFormalizedContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      lot.note('Festa com o contrato assinado', `enviado pela assinatura digital e assinado pelo cliente no simulador · ${eventUrl(lot, contract.eventId)}`, { for: ['CF-04', 'CE-02'] });
      // "Parcela 1 venceu": nasce no futuro, a data volta para ontem (fica Pending) e a rotina diária grava.
      const [due] = await acceptedEvents(lot, 245, 1);
      const plan = await apiCreatePaymentPlan(lot.api, due!.id, [{ order: 1, label: 'Parcela única', expectedAmount: due!.total, dueDate: dayPlus(3) }]);
      setInstallmentDueDateDirect(plan.installments[0]!.id, tenantDayPlus(-1));
      await noteRoleUsers(lot, { for: [[], [], ['CE-02']] });
      await apiTriggerDailyJob(lot.api);
      lot.note('Festa com a parcela vencida ontem', `Cliente ${due!.clientName} · parcela única de ${money(due!.total)} vencida em ${brDate(tenantDayPlus(-1))}, sem pagamento · a rotina diária já rodou · ${eventUrl(lot, due!.id)}`, { for: ['CF-05'] });
      // Etapa 567 — as partes que o rascunho tirava por falta de massa (spec base E10 e E12).
      lot.note('Festa com o formulário do cliente preenchido', await formFilledParty(lot), { for: ['CF-01'] });
      lot.note('Série semanal com o horário propagado', await propagatedSeries(lot), { for: ['CF-02'] });
      // Spec E6, E14, E15 e E21: o WhatsApp, o assistente e a confirmação automática valem para a empresa inteira.
      const team = await inOwnCompany(lot, 'k37', teamHistoryParties);
      lot.note(`Empresa da equipe: ${team.company.name}`, `${ownerLogin(team.company)} · WhatsApp e assistente do colaborador ligados`, { for: ['CF-03'] });
      const teamNote = noter(lot, { for: [['CF-03'], ['CF-03'], ['CF-03']] });
      team.result.forEach((p) => teamNote(p.label, p.detail));
      await noteOtherCompany(lot, 'event', { for: ['CE-01'] });
    },
  },
  {
    flow: 'FC-39',
    summary: 'Uma empresa própria com o estoque avançado e 3 festas aceitas com o bloco de repertório, líder e apoio escalados: a "Festa 1" com a "Pintura coletiva" definida e quatro materiais (um com saldo no Principal, um com saldo no Principal e na casa do apoio, um sem saldo e um em texto livre) e a "Festa 2" sem nada definido; a "Festa 3", com o roteiro da equipe publicado, o "Pique-bandeira" definido pelo líder no Portal com dois materiais sem estoque e a "Mímica" sugerida pelo apoio, ainda por aceitar (o aviso "Repertório para avaliar" já está no sino do dono); uma empresa própria no plano gratuito, sem o estoque, com uma festa de repertório definido no mesmo molde; e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      // Etapa 567 — molde do 6.23: o estoque e o plano são da empresa inteira.
      const r = await inOwnCompany(lot, 'k39', async (own) => {
        const parties = await repertoireParties(own, { layout: [['block', 'Festa 1'], ['block', 'Festa 2']] });
        const materials = await stockMaterialParty(own, parties[0]!);
        return [`${repertoireLine(own, parties[0]!)} · ${materials}`, repertoireLine(own, parties[1]!), await repertoireReviewParty(own)];
      });
      lot.note(`Empresa do repertório: ${r.company.name}`, `${ownerLogin(r.company)} · estoque avançado ligado`, { for: ['CF-01', 'CF-03', 'CE-01'] });
      const party = noter(lot, { for: [['CF-01', 'CE-01'], ['CF-03'], ['CF-03']] });
      ['Festa 1 (com bloco)', 'Festa 2 (com bloco)', 'Festa 3 (roteiro publicado)'].forEach((label, i) => party(label, r.result[i]!));
      const noStock = await inOwnCompany(lot, 'k39b', async (own) => {
        const [p] = await repertoireParties(own, { layout: [['block', 'Festa 1']] });
        return `${repertoireLine(own, p!)} · ${await stockMaterialParty(own, p!)}`;
      });
      disableFeatureFlagDirect(noStock.company.tenantId, 'feature_stock');
      await apiChangeTenantPlanBySuperAdmin(noStock.company.tenantId, 'plan_free');
      lot.note(`Empresa sem o estoque: ${noStock.company.name}`, `${ownerLogin(noStock.company)} · plano gratuito, sem o estoque · "Festa 1 (com bloco)": ${noStock.result}`, { for: ['CE-02'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-03'] });
    },
  },
  {
    flow: 'FC-41',
    summary: 'Uma empresa própria com 4 atividades ativas de 60 min, sem material: "Ateliê de slime" (R$ 30,00 por criança), "Maquiagem infantil" (R$ 20,00), "Show de espuma (para o CE-01)" (R$ 27,00) e "Mini olimpíada" (sem preço); o pacote calculado "Combo festa" (10% sobre o slime e a maquiagem); um orçamento rascunho com o "Combo festa" e 10 crianças, um enviado com o "Combo festa" e 12 crianças (com o link do cliente) e uma festa aceita com o "Ateliê de slime" avulso.',
    run: async (lot) => {
      // Etapa 567 — o reajuste muda o catálogo da empresa inteira: empresa própria (os preços do 2.14).
      const r = await inOwnCompany(lot, 'k41', async (own) => {
        const slime = await partyActivity(own, 'batchSlime', { name: `Ateliê de slime ${own.id}`, price: 30, dedicatedPeople: 0, activityProducts: [] });
        const face = await partyActivity(own, 'batchFace', { name: `Maquiagem infantil ${own.id}`, price: 20, dedicatedPeople: 0, activityProducts: [] });
        const foam = await partyActivity(own, 'batchFoam', { name: `Show de espuma (para o CE-01) ${own.id}`, price: 27, dedicatedPeople: 0, activityProducts: [] });
        const free = await partyActivity(own, 'batchFree', { name: `Mini olimpíada ${own.id}`, price: 0, dedicatedPeople: 0, activityProducts: [] });
        const combo = await pricedPackage(own, 'batchCombo', { name: `Combo festa ${own.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [slime.id, face.id] });
        const cs = await clients(own);
        const venues = own.rng.take(VENUES, 3);
        // Só o pacote (`activityIds: []`): a linha avulsa congelaria o preço na gravação.
        const draftDate = own.freeDay(dayPlus(30));
        const draft = await apiCreateBudget(own.api, { clientId: cs[0]!.id, activityIds: [], packageId: combo.id, eventDate: draftDate, childrenCount: 10, eventLocation: venues[0]! });
        const sentDate = own.freeDay(dayPlus(37));
        const created = await apiCreateBudget(own.api, { clientId: cs[1]!.id, activityIds: [], packageId: combo.id, eventDate: sentDate, childrenCount: 12, eventLocation: venues[1]! });
        const sent = await apiSendBudget(own.api, created.id);
        const partyDate = own.freeDay(dayPlus(44));
        const party = await setupAcceptedEvent(own.api, { clientId: cs[2]!.id, activityIds: [slime.id], budget: { eventDate: partyDate, childrenCount: 15, eventLocation: venues[2]! } });
        return {
          catalog: `${slime.name} (R$ 30,00 por criança) e ${face.name} (R$ 20,00) no pacote calculado ${combo.name} · em Catálogo → Tabela de preços: ${own.frontUrl}/app/catalog-pricing/table`,
          draft: `Cliente ${cs[0]!.name} · festa em ${brDate(draftDate)} · ${combo.name}, 10 crianças · ${budgetUrl(own, draft.id)}`,
          sent: `Cliente ${cs[1]!.name} · festa em ${brDate(sentDate)} · ${combo.name}, 12 crianças · link do cliente: ${frontLink(own, sent.publicUrl)} · ${budgetUrl(own, created.id)}`,
          party: `Cliente ${cs[2]!.name} · festa em ${brDate(partyDate)} · ${slime.name} avulso, 15 crianças · ${eventUrl(own, party.eventId)}`,
          foam: `${foam.name} · R$ 27,00 por criança · sem material`,
          free: `${free.name} · R$ 0,00 por criança · sem material`,
        };
      });
      const x = r.result;
      lot.note(`Empresa do reajuste em lote: ${r.company.name}`, `${ownerLogin(r.company)} · ${x.catalog}`, { for: ['CF-01'] });
      lot.note('Orçamento rascunho com o Combo festa', x.draft, { for: ['CF-03'] });
      lot.note('Orçamento enviado com o Combo festa', x.sent, { for: ['CF-02', 'CF-03'] });
      lot.note('Festa aceita com o Ateliê de slime avulso', x.party, { for: ['CF-04'] });
      lot.note('Show de espuma (para o CE-01)', x.foam, { for: ['CE-01'] });
      lot.note('Mini olimpíada', x.free, { for: ['CE-02'] });
    },
  },
  {
    flow: 'FC-42',
    summary: 'Uma empresa própria com 2 atividades ativas de 60 min, sem material: "Mágico de palco" (por festa, R$ 390,00) e "Oficina de pulseiras" (R$ 20,00 por criança); um modelo de contrato ativo, com uma cláusula; um orçamento rascunho e uma festa aceita sem contrato, os dois de 20 crianças com as duas atividades; e a outra empresa da massa.',
    run: async (lot) => {
      // Etapa 567 — os valores do 2.15: 20 crianças = R$ 390,00 + R$ 400,00.
      const r = await inOwnCompany(lot, 'k42', async (own) => {
        const magician = await partyActivity(own, 'perPartyStage', { name: `Mágico de palco ${own.id}`, price: 390, priceMode: 'PerParty', dedicatedPeople: 0, activityProducts: [] });
        const bracelets = await partyActivity(own, 'perPartyWorkshop', { name: `Oficina de pulseiras ${own.id}`, price: 20, dedicatedPeople: 0, activityProducts: [] });
        const cs = await clients(own);
        const venues = own.rng.take(VENUES, 2);
        const draftDate = own.freeDay(dayPlus(30));
        const draft = await apiCreateBudget(own.api, { clientId: cs[0]!.id, activityIds: [magician.id, bracelets.id], eventDate: draftDate, childrenCount: 20, eventLocation: venues[0]! });
        const partyDate = own.freeDay(dayPlus(37));
        const party = await setupAcceptedEvent(own.api, { clientId: cs[1]!.id, activityIds: [magician.id, bracelets.id], budget: { eventDate: partyDate, childrenCount: 20, eventLocation: venues[1]! } });
        // Etapa 567 — empresa própria nasce sem modelo ativo: sem ele, o "Gerar contrato" do CF-03 para em "Nenhum template ativo encontrado.".
        const templateId = await apiCreateActiveContractTemplate(own.api, { name: contractTemplateName(own.id) });
        const templateRes = await own.api.get(`/api/contract-templates/${templateId}`);
        await assertOk(templateRes, 'GET modelo de contrato (massa FC-42)');
        const { name: templateName } = await readJson<{ name: string }>(templateRes);
        return {
          template: `modelo "${templateName}", ativo, com uma cláusula · escolha-o no "Template" do "Gerar contrato"`,
          catalog: `${magician.name} (Por festa, R$ 390,00) e ${bracelets.name} (R$ 20,00 por criança)`,
          draft: `Cliente ${cs[0]!.name} · festa em ${brDate(draftDate)} · 20 crianças · ${magician.name} e ${bracelets.name} · ${budgetUrl(own, draft.id)}`,
          party: `Cliente ${cs[1]!.name} · festa em ${brDate(partyDate)} · 20 crianças · ${magician.name} e ${bracelets.name} · ${eventUrl(own, party.eventId)}`,
        };
      });
      lot.note(`Empresa da atividade por festa: ${r.company.name}`, `${ownerLogin(r.company)} · ${r.result.catalog}`, { for: ['CF-01', 'CF-02'] });
      lot.note('Orçamento rascunho de 20 crianças', r.result.draft, { for: ['CF-01'] });
      lot.note('Festa aceita de 20 crianças', r.result.party, { for: ['CF-02', 'CF-03'] });
      lot.note('Modelo de contrato ativo da empresa da atividade por festa', r.result.template, { for: ['CF-03'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-01'] });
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

/** FC-33 — o add-on de IA, a Inteligência de Conversas e o canal do WhatsApp, por SQL logo depois do signup (o cache de entitlements está vazio). */
function conversationTenant(tenantId: string): string {
  enableWhatsAppFeaturesDirect(tenantId);
  enableFeatureFlagDirect(tenantId, 'feature_ai');
  enableFeatureFlagDirect(tenantId, 'feature_ai_conversations');
  return seedWhatsappChannelDirect(tenantId);
}

/** FC-33 — a resposta da IA com uma sugestão de resumo (o tipo ligado na configuração). */
function summaryResponse(summary: string): string {
  return JSON.stringify({ extractions: [{ type: 'SummaryAndNextStep', confidence: 0.9, data: { summary, nextStep: 'Enviar o orçamento' } }] });
}

/** FC-33 — espera a primeira sugestão da conversa (debounce de 90 s + o ciclo de 30 s do worker), até 6 min. */
async function waitForExtraction(own: Lot, conversationId: string): Promise<void> {
  const deadline = Date.now() + 360_000;
  while (Date.now() < deadline) {
    const res = await own.api.get(`/api/conversation-intelligence/conversations/${conversationId}/extractions`);
    await assertOk(res, 'GET extractions da conversa (massa FC-33)');
    if ((await readJson<unknown[]>(res)).length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  throw new Error('massa FC-33: a primeira sugestão da Conversa 2 não nasceu em 6 min (o worker de extração está no ar?)');
}

/** FC-39 — a linha de uma festa do repertório na nota. */
function repertoireLine(own: Lot, p: RepertoireParty): string {
  return `festa em ${brDate(p.eventDate)} · líder ${p.leader!.name}, apoio ${p.helper!.name} (aguardando confirmação) · ${eventUrl(own, p.eventId)}`;
}

/** Espera as `count` mensagens RepertoireChanged da festa saírem do Outbox (o handler do repertório rodou), até 60 s. */
async function waitRepertoireHandled(own: Lot, eventId: string, count: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const msgs = repertoireChangedOutboxDirect(own.company.tenantId, eventId);
    if (msgs.length >= count && msgs.every((m) => m.status === 'Published')) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`massa FC-39: a mudança do repertório da festa ${eventId} não saiu do Outbox em 60 s`);
}

/**
 * FC-39 CF-03 (molde do spec 39 E27) — a "Festa 3": o líder inclui pelo Portal
 * o "Pique-bandeira" com dois materiais sem estoque; só depois que a inclusão
 * sai do Outbox o roteiro da equipe é gerado e publicado (senão a própria
 * inclusão o desatualiza); o apoio sugere a "Mímica" e o líder define, o que
 * grava o aviso "Repertório para avaliar" com as 2 faltas. A sugestão fica para
 * quem testa aceitar. Devolve a anotação.
 */
async function repertoireReviewParty(own: Lot): Promise<string> {
  await apiSetAiFeature(own.api, 'ai_collaborator_briefing', true);
  const slot = await repertoireSlot(own);
  const whistle = await apiCreateProduct(own.api, { name: `Apito ${own.id}` });
  const flag = await apiCreateProduct(own.api, { name: `Bandeirinha ${own.id}` });
  const client = (await clients(own))[0]!;
  const date = own.freeDay(tenantDayPlus(12));
  const { eventId } = await setupAcceptedEvent(own.api, { clientId: client.id, activityIds: [slot.id], budget: { eventDate: date, childrenCount: 12, eventLocation: own.rng.pick(VENUES) } });
  const [leader, helper] = await ownCollaborators(own, 'roteiro39', [{ portal: true }, { portal: true }]);
  await apiAssignCollaborator(own.api, eventId, leader!.id, { isLeader: true });
  await apiAssignCollaborator(own.api, eventId, helper!.id);
  const url = portalRepertoireUrl(eventId);
  const game = `Pique-bandeira ${own.id}`;
  const suggestion = `Mímica ${own.id}`;
  const leaderApi = await extraCompanyApi(leader!.login!);
  const helperApi = await extraCompanyApi(helper!.login!);
  try {
    const materials = [
      { productId: whistle.id, title: whistle.name, quantityMode: 'Fixed' as const, quantity: 2 },
      { productId: flag.id, title: flag.name, quantityMode: 'Fixed' as const, quantity: 1 },
    ];
    await apiAddItem(leaderApi, url, itemWithMaterialsBody({ slotActivityId: slot.id, title: game, materials }), game);
    await waitRepertoireHandled(own, eventId, 1);
    await assertOk(await own.api.post(`/api/events/${eventId}/playbook/generate`, { timeout: 120_000 }), 'gerar o roteiro da equipe (massa FC-39)');
    await assertOk(await own.api.post(`/api/events/${eventId}/playbook/publish`), 'publicar o roteiro da equipe (massa FC-39)');
    await apiAddItem(helperApi, url, addItemBody({ slotActivityId: slot.id, title: suggestion, durationMinutes: 10 }), suggestion);
    await assertOk(await leaderApi.post(`${url}/define`), 'o líder define o repertório (massa FC-39)');
  } finally {
    await leaderApi.dispose();
    await helperApi.dispose();
  }
  return `festa em ${brDate(date)} · líder ${leader!.name}, apoio ${helper!.name} (aguardando confirmação) · "${game}" definido pelo líder no Portal, com ${whistle.name} (2) e ${flag.name} (1), os dois sem estoque · roteiro da equipe publicado · "${suggestion}" sugerida pelo apoio, ainda por aceitar · ${eventUrl(own, eventId)}`;
}

/** FC-37 — a resposta do assistente do WhatsApp ao celular, até 30 s (molde do spec 37 E14). */
async function waitForReply(phone: string, since: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const texts = await fakeTextsTo(phone, since);
    if (texts.length > 0) return texts.join('\n');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`massa FC-37: o assistente do WhatsApp não respondeu a ${phone} em 30 s`);
}

/**
 * FC-37 CF-01 (molde do spec 37 E12) — o cliente aceita pelo link corrigindo a
 * residência (o cadastro do `ownClient` é Centro, Curitiba) para Batel,
 * Londrina; o dono gera o link do formulário e o cliente o preenche. Devolve a anotação.
 */
async function formFilledParty(lot: Lot): Promise<string> {
  const client = await ownClient(lot, 'formulario37');
  const activity = (await activities(lot))[0]!;
  const date = lot.freeDay(dayPlus(255));
  const budget = await apiCreateBudget(lot.api, { clientId: client.id, activityIds: [activity.id], eventDate: date, eventLocation: lot.rng.pick(VENUES) });
  const sent = await apiSendBudget(lot.api, budget.id);
  const publicApi = await createPublicApiContext();
  let eventId: string;
  try {
    const clientAddress = { zipCode: '86010-000', street: 'Rua Sergipe', number: '987', complement: null, neighborhood: 'Batel', city: 'Londrina', state: 'PR' };
    ({ eventId } = await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(sent.publicUrl), { ...publicAcceptBody(), clientAddress }));
  } finally {
    await publicApi.dispose();
  }
  const link = await apiIssueEventFormLink(lot.api, eventId);
  const formApi = await createPublicApiContext();
  try {
    await assertOk(
      await formApi.put(`/api/public/events/${link.token}/form`, { data: { birthdayChildName: `Theo ${lot.id}`, restrictions: 'Alergia a amendoim', eventTheme: 'Circo', isConfirmed: true } }),
      'preencher o formulário do cliente (massa FC-37)',
    );
  } finally {
    await formApi.dispose();
  }
  return `Cliente ${client.name} · festa em ${brDate(date)} · aceita pelo link com a residência corrigida de Centro, Curitiba para Batel, Londrina · link do formulário gerado e o formulário preenchido pelo cliente (aniversariante "Theo ${lot.id}", restrição "Alergia a amendoim") · ${eventUrl(lot, eventId)}`;
}

/** FC-37 CF-02 (molde do spec 37 E10) — série semanal de 3 festas, das 15:00 às 19:00, com o início da primeira passado a 16:00 e propagado às seguintes. */
async function propagatedSeries(lot: Lot): Promise<string> {
  const client = await ownClient(lot, 'serie37');
  const activity = (await activities(lot))[0]!;
  const anchor = lot.freeDay(dayPlus(265));
  for (const week of [1, 2]) lot.freeDay(new Date(Date.parse(`${anchor}T00:00:00Z`) + week * 7 * 86_400_000).toISOString().slice(0, 10));
  await setupAcceptedEvent(lot.api, {
    clientId: client.id,
    activityIds: [activity.id],
    budget: { eventDate: anchor, startTime: '15:00', endTime: '19:00', childrenCount: 15, recurrence: { daysOfWeek: [dayOfWeekName(anchor)], occurrenceCount: 3 } },
  });
  const occurrences = (await apiEventIdsOfClient(lot.api, client.id)).sort((a, b) => a.eventDate.localeCompare(b.eventDate));
  if (occurrences.length !== 3) throw new Error(`massa FC-37: a série nasceu com ${occurrences.length} festas, e não 3`);
  await assertOk(
    await lot.api.post(`/api/events/${occurrences[0]!.id}/propagate`, { data: { scope: 'ThisAndFuture', startTime: '16:00:00' } }),
    'propagar o horário pela série (massa FC-37)',
  );
  return `Cliente ${client.name} · 3 festas, uma por semana, a partir de ${brDate(anchor)} · o início passou de 15:00 para 16:00 na primeira e foi propagado às seguintes · a 2ª festa: ${eventUrl(lot, occurrences[1]!.id)}`;
}

/**
 * FC-37 CF-03 (moldes do spec 37 E14, E15, E21 e E6), na empresa própria: o
 * WhatsApp, o assistente do colaborador e a confirmação automática valem para
 * a empresa inteira. Três festas, cada uma com a equipe própria (`ownCollaborators`,
 * com o telefone que o simulador usa): a de daqui a 3 dias com a confirmação e a
 * conferência pelo Portal, a recusa pelo WhatsApp e a confirmação pelo dono; a de
 * daqui a 10 dias com o prazo de confirmação vencido e a escala confirmada
 * automaticamente (`auto-confirm`, que não tem worker); e a de hoje, no horário
 * em volta de agora, com o check-in pelo WhatsApp, o início, o check-out, a
 * conclusão e a conferência de materiais pelo Portal (1 retornável a mais), e
 * a conferência confirmada pelo dono cobrando a perda do cliente. Devolve as notas na ordem.
 */
async function teamHistoryParties(own: Lot): Promise<Array<{ label: string; detail: string }>> {
  const t = own.company.tenantId;
  // Logo depois do signup o cache de entitlements está vazio: o SQL vale na hora.
  enableWhatsAppFeaturesDirect(t);
  enableFeatureFlagDirect(t, 'feature_stock');
  const phoneNumberId = seedWhatsappChannelDirect(t);
  await apiEnableCollaboratorAssistant(own.api);
  const [byPortal, byWhatsApp, byOwner, byDeadline, leader] = await ownCollaborators(own, 'equipe37', [{ portal: true }, {}, {}, {}, { portal: true }]);

  const [team] = await acceptedEventsAt(own, [{ date: tenantDayPlus(3) }]);
  await apiAssignCollaborator(own.api, team!.id, byPortal!.id, { isLeader: true });
  await apiAssignCollaborator(own.api, team!.id, byWhatsApp!.id);
  await apiAssignCollaborator(own.api, team!.id, byOwner!.id);
  const portal = await extraCompanyApi(byPortal!.login!);
  try {
    await assertOk(await portal.post(`/api/portal/my-events/${team!.id}/confirm`), 'confirmar pelo Portal (massa FC-37)');
    await apiReviewEventInfo(portal, team!.id);
  } finally {
    await portal.dispose();
  }
  const phone = toE164Br(byWhatsApp!.phone);
  const since = new Date().toISOString();
  await receiveInbound(phoneNumberId, phone, 'recusar vou estar viajando');
  // O modo que pede confirmação antes da escrita só a executa com o "sim".
  if (!(await waitForReply(phone, since)).includes('Recusa registrada')) await receiveInbound(phoneNumberId, phone, 'sim');
  await waitForHistoryType(own.api, team!.id, 'team.collaborator.declined');
  await apiConfirmCollaborator(own.api, team!.id, byOwner!.id);

  const [expired] = await acceptedEventsAt(own, [{ date: tenantDayPlus(10) }]);
  await apiAssignCollaborator(own.api, expired!.id, byDeadline!.id);
  expireCollaboratorConfirmationDeadlineDirect(expired!.id, byDeadline!.id);
  await assertOk(await own.api.post('/api/events/collaborators/auto-confirm'), 'confirmar a escala de prazo vencido (massa FC-37)');

  const material = await reusableMaterialActivity(own.api, own.id);
  const times = timesAroundNow();
  const [today] = await acceptedEventsAt(own, [{ date: tenantDayPlus(0), ...times, activity: material.activity, fixedDate: true }]);
  // A perda cobrada do cliente vira ajuste no plano de pagamento: sem plano, `Stock.LossChargeRequiresPaymentPlan`.
  const { eventTotal } = await apiGetPaymentSummary(own.api, today!.id);
  await apiCreatePaymentPlan(own.api, today!.id, [{ order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate: tenantDayPlus(5) }]);
  await apiAssignCollaborator(own.api, today!.id, leader!.id, { isLeader: true });
  await apiConfirmCollaborator(own.api, today!.id, leader!.id);
  await receiveInbound(phoneNumberId, toE164Br(leader!.phone), 'cheguei');
  await waitForHistoryType(own.api, today!.id, 'execution.collaborator.checked_in');
  const leaderApi = await extraCompanyApi(leader!.login!);
  try {
    for (const step of ['start', 'check-out', 'finish']) {
      await assertOk(await leaderApi.post(`/api/portal/my-events/${today!.id}/${step}`), `${step} pelo Portal (massa FC-37)`);
    }
    const review = await leaderApi.get(`/api/portal/my-events/${today!.id}/material-consumption`);
    await assertOk(review, 'GET material-consumption pelo Portal (massa FC-37)');
    const { records } = await readJson<{ records: Array<{ id: string; productId: string; predictedQuantity: number }> }>(review);
    const record = records.find((r) => r.productId === material.productId);
    if (!record) throw new Error('massa FC-37: a conferência de materiais não trouxe o retornável');
    await assertOk(
      await leaderApi.post(`/api/portal/my-events/${today!.id}/material-consumption`, { data: { lines: [{ recordId: record.id, actualQuantity: record.predictedQuantity + 1, reason: 'Cadeirinha quebrada' }] } }),
      'enviar a conferência pelo Portal (massa FC-37)',
    );
  } finally {
    await leaderApi.dispose();
  }
  const pending = (await apiGetConsumptionReview(own.api, today!.id)).find((r) => r.productId === material.productId);
  if (!pending) throw new Error('massa FC-37: a perda não ficou pendente na conferência do dono');
  await assertOk(await confirmConsumptionReview(own.api, today!.id, [{ recordId: pending.id, lossResolution: 'ChargedToClient' }]), 'confirmar a conferência cobrando a perda (massa FC-37)');

  return [
    {
      label: 'Festa da equipe pelo Portal e pelo WhatsApp',
      detail: `Cliente ${team!.clientName} · festa em ${brDate(team!.eventDate)} · ${byPortal!.name} (líder) confirmou e conferiu a festa pelo Portal; ${byWhatsApp!.name} recusou pelo WhatsApp com o motivo "vou estar viajando"; ${byOwner!.name} foi confirmado pelo dono · ${eventUrl(own, team!.id)}`,
    },
    {
      label: 'Festa com a escala confirmada automaticamente',
      detail: `Cliente ${expired!.clientName} · festa em ${brDate(expired!.eventDate)} · o prazo de confirmação de ${byDeadline!.name} venceu e a escala foi confirmada automaticamente · ${eventUrl(own, expired!.id)}`,
    },
    {
      label: 'Festa de hoje executada pela equipe',
      detail: `Cliente ${today!.clientName} · hoje, ${times.startTime} às ${times.endTime} · ${material.activity.name}, com ${material.productName} · líder ${leader!.name}: check-in pelo WhatsApp ("cheguei"), início, check-out, conclusão e conferência de materiais pelo Portal (1 ${material.productName} a mais, "Cadeirinha quebrada"); o dono confirmou a conferência cobrando a perda do cliente · ${eventUrl(own, today!.id)}`,
    },
  ];
}

/**
 * FC-36 — festas medidas: N festas de 20 crianças concluídas com os presentes
 * lançados, na ordem de `actuals` (molde do `measuredParty` do e2e).
 */
async function measuredParties(own: Lot, actuals: number[]): Promise<void> {
  const client = (await clients(own))[0]!;
  const activity = await apiCreateActivity(own.api, { name: `Oficina medida ${own.id}`, status: 'Active' });
  for (let i = 0; i < actuals.length; i++) {
    const { eventId } = await setupAcceptedEvent(own.api, {
      clientId: client.id,
      activityIds: [activity.id],
      budget: { eventDate: own.freeDay(dayPlus(20 + i)), startTime: '10:00', endTime: '12:00', childrenCount: 20, eventLocation: own.rng.pick(VENUES) },
    });
    await completeWithLeader(own, eventId);
    await apiRegisterActualChildren(own.api, eventId, actuals[i]!);
  }
}
