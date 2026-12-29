import {
  apiCreateActivity,
  apiCreateCollaborator,
  apiCreateCollaboratorLevel,
  apiCreatePackage,
  apiCreateProduct,
} from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiRegisterPayment,
  apiStartEvent,
} from '../../helpers/api-event-flow';
import { completeEventInThePastDirect, execSql } from '../../helpers/db-helper';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { addEventExpense } from '../../helpers/monthly-expenses';
import { assertOk, readJson } from '../../helpers/response';
import { loginPortalCollaborator, setupAcceptedEvent } from '../../helpers/setup-flows';
import { addressAt } from '../../helpers/week-staffing';
import {
  acceptedEvents,
  acceptedEventsAt,
  clients,
  expenses,
  noteBudgets,
  noteEvents,
  paidEvents,
  sentBudgets,
  companyAccounts,
  extraCompanyApi,
  otherCompanyWithData,
  ownClient,
  RECORDS_PER_FLOW,
} from '../lib/builders';
import { ON_SITE_SEEDED_COMMENT, ON_SITE_SEEDED_RATING, onSiteRatingParties, checkoutCompany } from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot, noter, NotesFor } from '../lib/lot';
import { noteRoleUsers, noteAccounts, noteCompany, noteOtherCompany, notePortalUsers } from '../lib/notes';
import { brDate, dayPlus, randomPeople, VENUES } from '../lib/random';
import { setHeadquarters, VENUE_ON_MAP } from './05-budgets';
import { markNotMetByManager } from './06-events';
import { clientRequestAdder, notePortalLogin, teamWithGender } from './07-staffing';

/** Frase do aviso `FarFromUsual` na tela (o rótulo de `event-date-warning.model.ts` do front). */
const FAR_FROM_USUAL_LABEL = 'Data bem mais distante que o normal da empresa';

/**
 * Etapa 313 (12.5 e o CF da contagem no 12.1) — `count` festas aceitas com
 * aviso na data, ainda não conferidas. A data fica a 330 dias ou mais: acima
 * dos 300 do parâmetro da empresa nova (e do p95 de qualquer lote, que só tem
 * festas de poucas semanas à frente), então o orçamento nasce com o aviso
 * `FarFromUsual`; o helper do orçamento manda a ciência padrão
 * (`DEFAULT_EVENT_DATE_ACKNOWLEDGEMENT`), o orçamento grava o aviso reconhecido
 * e o aceite o copia para a festa.
 */
export async function noteDateReviewEvents(lot: Lot, opts?: NotesFor, count = RECORDS_PER_FLOW): Promise<void> {
  noteEvents(lot, 'aceita com aviso na data, a conferir', await acceptedEvents(lot, 330, count), () => `aviso: "${FAR_FROM_USUAL_LABEL}"`, opts);
}

/** Movimento de um mês típico: festas a receber, festas quitadas, orçamentos em aberto e despesas. */
async function noteMonth(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  const events = await acceptedEvents(lot);
  const lines = await expenses(lot, events);
  noteEvents(lot, 'aceita, a receber', events, (_, i) => lines[i]!, note.take(events.length));
  (await paidEvents(lot)).forEach((e, i) => note(`Festa ${i + 1} (quitada)`, `Cliente ${e.clientName} · pago R$ ${e.total.toFixed(2).replace('.', ',')}`));
  const budgets = await sentBudgets(lot, 45);
  noteBudgets(lot, 'enviado, em aberto', budgets, note.take(budgets.length));
}

/**
 * 12.1 CE-05: uma festa encerrada ontem em cada empresa (a da empresa do lote
 * com um cliente próprio do fluxo), para o "Top clientes (últimos 12 meses)"
 * ter nome nas duas. A festa não nasce no passado: nasce aceita e o helper que
 * já existe a encerra ontem (`completeEventInThePastDirect`).
 */
async function pastPartyInBothCompanies(lot: Lot): Promise<{ ownClientName: string }> {
  const client = await ownClient(lot, 'top121');
  const [mine] = await acceptedEventsAt(lot, [{ date: dayPlus(30), client }]);
  completeEventInThePastDirect(mine!.id, 30);
  const other = await otherCompanyWithData(lot);
  const api = await extraCompanyApi(other);
  try {
    const { eventId } = await setupAcceptedEvent(api, { clientId: other.clientId, activityIds: [other.activityId], budget: { eventDate: dayPlus(30), eventLocation: lot.rng.pick(VENUES) } });
    completeEventInThePastDirect(eventId, 30);
  } finally {
    await api.dispose();
  }
  return { ownClientName: client.name };
}

/**
 * Etapa 298 (12.3): a avaliação do cliente no checkout chegando à Voz do
 * cliente. Festas e logins em `lib/checkout.ts` (`onSiteRatingParties`,
 * `checkoutCompany`).
 */
async function noteOnSiteRatings(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  await noteRoleUsers(lot, note.take(RECORDS_PER_FLOW));
  const { pending, rated, today } = await onSiteRatingParties(lot);
  pending.forEach((e, i) =>
    note(`Festa ${i + 1} (avaliação pendente)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · aba "Checkout" com "Avaliação do cliente" pendente`),
  );
  rated.forEach((e, i) =>
    note(
      `Festa ${pending.length + i + 1} (já avaliada)`,
      `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · "Avaliação do cliente" feita com ${ON_SITE_SEEDED_RATING} estrelas e o comentário "${ON_SITE_SEEDED_COMMENT}": na Voz do cliente, "Retornos" com o filtro "No local" mostra ${ON_SITE_SEEDED_RATING}/5`,
    ),
  );
  today.parties.forEach((e, i) =>
    note('Festa de hoje (Portal)', `Cliente ${e.clientName} · ${e.venue} · ${today.lines[i]} · "Avaliação do cliente" pendente no card "Checkout da festa" do Portal`),
  );
  note('Voz do cliente', 'ligada em Configurações → Central de IA; menu "Voz do cliente"');
}

/** Uma empresa do `checkoutCompany` com o login e a festa pendente dela. */
async function noteCheckoutCompany(lot: Lot, label: string, tag: string, withAi: boolean, opts?: NotesFor): Promise<void> {
  const c = await checkoutCompany(lot, tag, withAi);
  noter(lot, opts)(`${label}: ${c.account.name}`, `Login: ${c.account.email} · Senha: ${c.account.password} · festa com "Avaliação do cliente" pendente: ${lot.frontUrl}/app/events/${c.partyId}`);
}

/**
 * Etapa 545 (fluxo 12.6): quatro festas concluídas ontem e uma agendada. O roteiro
 * cita os números: 4 "Cor da roupa da equipe" (3 atendidos e 1 não), 2 "Gênero da
 * equipe" (1 e 1) e 1 "Fotos das crianças"; a Ana com 3 pedidos que a equipe vê
 * (2 atendidos), a Bia e o Carlos com 2.
 */
async function clientRequestReportParties(lot: Lot): Promise<void> {
  const team = await teamWithGender(lot);
  const idOf = (first: string) => team.find((p) => p.name.startsWith(first))!.id;
  const events = await acceptedEventsAt(lot, [20, 27, 34, 41, 48].map((days) => ({ date: dayPlus(days) })));
  const [women, colorNotMet, mixed, carlosOnly, scheduled] = events.map((e) => e.id) as [string, string, string, string, string];

  // A equipe antes dos pedidos: escalar o Carlos com "Só mulheres" já registrado pediria motivo.
  const assign = async (eventId: string, first: string, isLeader: boolean, confirmed = true) => {
    await apiAssignCollaborator(lot.api, eventId, idOf(first), { isLeader });
    if (confirmed) await apiConfirmCollaborator(lot.api, eventId, idOf(first));
  };
  await assign(women, 'Ana', true);
  await assign(women, 'Bia', false);
  await assign(colorNotMet, 'Ana', true);
  await assign(colorNotMet, 'Bia', false, false);
  await assign(mixed, 'Carlos', true);
  await assign(carlosOnly, 'Carlos', true);
  await assign(scheduled, 'Ana', true);

  const add = await clientRequestAdder(lot);
  for (const eventId of [women, colorNotMet, mixed, carlosOnly, scheduled]) {
    await add(eventId, 'Cor da roupa da equipe', { selectedOptions: ['Azul'], visibleToTeam: true });
  }
  await add(women, 'Fotos das crianças', { selectedOptions: ['Não fotografar'], visibleToTeam: true });
  for (const eventId of [women, mixed]) await add(eventId, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  await markNotMetByManager(lot, colorNotMet, 'Cor da roupa da equipe', 'as camisetas azuis não chegaram');
  for (const eventId of [women, colorNotMet, mixed, carlosOnly]) completeEventInThePastDirect(eventId, 20);

  const states = [
    'concluída ontem, Ana e Bia confirmadas · "Cor da roupa da equipe" e "Fotos das crianças" atendidos, "Gênero da equipe: Só mulheres" atendido',
    'concluída ontem, Ana confirmada e Bia sem confirmar · "Cor da roupa da equipe" não atendido',
    'concluída ontem, Carlos confirmado · "Cor da roupa da equipe" atendido, "Gênero da equipe: Só mulheres" não atendido',
    'concluída ontem, Carlos confirmado · "Cor da roupa da equipe" atendido',
    'agendada, Ana confirmada · "Cor da roupa da equipe", fora do relatório',
  ];
  // As quatro primeiras foram movidas para ontem: a data de `events` ainda é a do aceite.
  events.forEach((e, i) => lot.note(`Festa ${i + 1} (relatório de pedidos)`, `Cliente ${e.clientName} · ${e.venue} · ${states[i]!}`));
  notePortalLogin(lot, team.find((p) => p.name.startsWith('Ana'))!);
  await noteRoleUsers(lot);
}

/** Etapa 382 (fluxo 12.7): a 2,7 km da sede; a `VENUE_ON_MAP`, em Colombo, fica a 16,0 km. */
const VENUE_NEARBY = { ...addressAt({ lat: -25.44, lng: -49.25 }, 'Jardim Botânico'), street: 'Rua do Salão' };

/** Uma festa concluída do fluxo 12.7: pacote e kit de bexigas avulso, 2 pessoas sem cobrança, 1 bexiga de R$ 2,00 por criança. */
interface MarginPartySpec {
  clientIndex: number;
  /** Omitido = a recreação avulsa no lugar do pacote. */
  pack?: 'essential' | 'complete';
  children: number;
  /** Omitido = endereço sem ponto no mapa. */
  address?: Record<string, unknown>;
  daysAgo: number;
  expense?: number;
  commission?: number;
  tip?: number;
  /** Bexigas usadas além do previsto na conferência confirmada; omitido = sem conferência. */
  extraUsed?: number;
  withoutSnapshot?: boolean;
  detail: string;
}

const MARGIN_PARTIES: MarginPartySpec[] = [
  { clientIndex: 0, pack: 'essential', children: 12, address: VENUE_NEARBY, daysAgo: 5, extraUsed: 0, detail: 'R$ 600,00 · nada além do previsto' },
  { clientIndex: 1, pack: 'essential', children: 20, address: VENUE_ON_MAP, daysAgo: 12, expense: 80, commission: 300, extraUsed: 0, detail: 'R$ 1.000,00 · despesa de R$ 80,00 e comissão de R$ 300,00' },
  { clientIndex: 2, pack: 'complete', children: 30, address: VENUE_ON_MAP, daysAgo: 19, tip: 100, extraUsed: 10, detail: 'R$ 2.400,00 · gorjeta de R$ 100,00 e 10 bexigas a mais' },
  { clientIndex: 0, pack: 'complete', children: 20, daysAgo: 26, expense: 120, detail: 'R$ 1.600,00 · despesa de R$ 120,00 · sem conferência de material · sem ponto no mapa' },
  { clientIndex: 1, children: 20, daysAgo: 40, withoutSnapshot: true, detail: 'R$ 1.000,00 · sem estimativa congelada' },
];

/**
 * Etapa 382 (fluxo 12.7) — cinco festas concluídas. Cada uma nasce no futuro e é
 * concluída pela API (a baixa do material sai daí); o líder lança o material pelo
 * Portal, o Dono confirma e a data vai para o passado direto no banco. Todo
 * aceite congela a estimativa: a festa "sem estimativa" perde a dela por SQL.
 * As bexigas vêm de um kit avulso ao lado do pacote: o estoque não enxerga o
 * material da atividade vendida dentro do pacote, e a conferência viria vazia.
 */
async function noteMarginParties(lot: Lot): Promise<void> {
  const cs = await clients(lot);
  const { recreation, balloonKit, packs, leaderId } = await lot.once('marginReportSetup', async () => {
    await setHeadquarters(lot);
    await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
    await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
    const balloon = await apiCreateProduct(lot.api, { name: `Bexiga ${lot.id}`, unitCost: 2 });
    await assertOk(
      await lot.api.post('/api/stock/movements', {
        data: { productId: balloon.id, type: 'Purchase', quantity: 500, unitCost: 2, supplierName: 'Fornecedor da massa' },
      }),
      'compra das bexigas',
    );
    const games = await apiCreateActivity(lot.api, { name: `Recreação ${lot.id}`, price: 40 });
    const kit = await apiCreateActivity(lot.api, {
      name: `Kit de bexigas ${lot.id}`,
      price: 10,
      activityProducts: [{ productId: balloon.id, qtyPerChild: 1, isChecklistOnly: false }],
    });
    const pack = (name: string, fixedPricePerChild: number) =>
      apiCreatePackage(lot.api, { name: `${name} ${lot.id}`, activityIds: [games.id], pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild } });
    const [person] = randomPeople(lot.rng, lot.id, 1, 'margem');
    const leader = await apiCreateCollaborator(lot.api, { name: person!.name, email: person!.email, phone: person!.phone });
    return {
      recreation: games,
      balloonKit: kit,
      packs: { essential: await pack('Pacote Essencial', 40), complete: await pack('Pacote Completo', 70) },
      leaderId: leader.id,
    };
  });
  lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');
  lot.note('Pacotes', `Pacote Essencial ${lot.id}, R$ 40,00 por criança · Pacote Completo ${lot.id}, R$ 70,00 por criança`);
  lot.note('Atividade avulsa de toda festa', `Kit de bexigas ${lot.id}, R$ 10,00 por criança, gasta 1 bexiga de R$ 2,00 por criança`);

  const portal = await loginPortalCollaborator(lot.company.tenantId, leaderId);
  try {
    for (const [i, spec] of MARGIN_PARTIES.entries()) {
      const { eventId } = await setupAcceptedEvent(lot.api, {
        clientId: cs[spec.clientIndex]!.id,
        activityIds: spec.pack ? [balloonKit.id] : [recreation.id, balloonKit.id],
        budget: {
          eventDate: lot.freeDay(dayPlus(10 + i * 3)),
          childrenCount: spec.children,
          teamSize: 2,
          teamPricePerCollaborator: 0,
          eventLocation: spec.address ? 'Salão do cliente' : 'Salão do bairro, sem endereço no mapa',
          ...(spec.address ? { address: spec.address } : {}),
          ...(spec.pack ? { packageId: packs[spec.pack].id } : {}),
        },
      });
      await apiAssignCollaborator(lot.api, eventId, leaderId, { isLeader: true });
      await apiConfirmCollaborator(lot.api, eventId, leaderId);
      if (spec.commission) {
        await assertOk(
          await lot.api.post(`/api/events/${eventId}/commissions`, {
            data: { collaboratorId: leaderId, kind: 'FixedAmount', value: spec.commission, notes: null },
          }),
          'comissão da festa',
        );
      }
      if (spec.expense) await addEventExpense(lot.api, eventId, spec.expense, 'Transporte', dayPlus(0));
      if (spec.tip) await apiRegisterPayment(lot.api, eventId, { amount: spec.tip, method: 'Pix', extraKind: 'Tip', entireAmountIsExtra: true, note: 'Gorjeta da equipe' });
      await apiStartEvent(lot.api, eventId);
      await apiCompleteEvent(lot.api, eventId);
      if (spec.extraUsed !== undefined) await confirmConsumption(lot, portal.api, eventId, spec.extraUsed);

      const date = dayPlus(-spec.daysAgo);
      const safeId = eventId.replace(/'/g, "''");
      execSql(`UPDATE "Events" SET "EventDate" = '${date}', "EndDate" = '${date}', "CompletedAt" = now() - interval '${spec.daysAgo} days' WHERE "Id" = '${safeId}';`);
      if (spec.withoutSnapshot) execSql(`DELETE FROM "EventCostSnapshots" WHERE "EventId" = '${safeId}';`);
      const packName = spec.pack === 'essential' ? 'Pacote Essencial' : spec.pack === 'complete' ? 'Pacote Completo' : 'sem pacote';
      lot.note(`Festa ${i + 1} (concluída)`, `Cliente ${cs[spec.clientIndex]!.name} · ${brDate(date)} · ${packName} · ${spec.children} crianças · ${spec.detail}`);
    }
  } finally {
    await portal.api.dispose();
  }
}

/** O líder lança o material usado pelo Portal e o Dono confirma a conferência. */
async function confirmConsumption(lot: Lot, portalApi: Lot['api'], eventId: string, extraUsed: number): Promise<void> {
  const url = `/api/portal/my-events/${eventId}/material-consumption`;
  const review = await portalApi.get(url);
  await assertOk(review, 'material da festa no Portal');
  const { records } = await readJson<{ records: Array<{ id: string; predictedQuantity: number }> }>(review);
  await assertOk(
    await portalApi.post(url, {
      data: { lines: records.map((r) => ({ recordId: r.id, actualQuantity: Number(r.predictedQuantity) + extraUsed, reason: extraUsed ? 'Estouraram na montagem' : null })) },
    }),
    'lançar o material usado',
  );
  await assertOk(await lot.api.post(`/api/stock/consumption-reviews/${eventId}/confirm`, { data: { corrections: [] } }), 'confirmar a conferência');
}

export const dashboardSeeds: FlowSeed[] = [
  {
    flow: '12.1',
    summary: '3 festas aceitas a receber (cada uma com despesa), 3 festas quitadas e 3 orçamentos enviados em aberto, para o painel abrir com números; 3 festas aceitas daqui a cerca de 11 meses com aviso na data, ainda não conferidas; uma empresa nova sem movimento; uma festa encerrada ontem de um cliente próprio do fluxo e outra na outra empresa da massa; e os acessos ao Portal do lote.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CF-04', 'CE-03'] });
      await noteMonth(lot, { for: [['CF-01', 'CF-02'], ['CF-01', 'CF-02'], ['CF-01', 'CF-02'], ['CF-02'], ['CF-02'], ['CF-02'], ['CF-01', 'CF-03'], ['CF-01', 'CF-03'], ['CF-01', 'CF-03']] });
      // Etapa 313 — a linha "N datas para conferir" (CF-05); a festa fica a
      // 11 meses e não muda os números do mês corrente.
      await noteDateReviewEvents(lot, { for: [['CF-05'], ['CF-05'], ['CF-05']] });
      noteAccounts(lot, 'Empresa nova, sem movimento', await companyAccounts(lot, 'nova121', 1, { confirmed: true, onboarded: true }), { for: [['CE-01', 'CE-04']] });
      const past = await pastPartyInBothCompanies(lot);
      lot.note(`Festa encerrada ontem: ${past.ownClientName}`, 'cliente próprio do fluxo, entra no "Top clientes (últimos 12 meses)" da empresa do lote', { for: ['CE-05'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-05'] });
      await notePortalUsers(lot, { for: [['CE-02'], [], []] });
    },
  },
  {
    flow: '12.2',
    summary: '3 festas aceitas a receber (cada uma com despesa), 3 festas quitadas, 3 orçamentos enviados em aberto e 3 despesas da empresa no mês, para os relatórios terem o que somar; a outra empresa da massa com uma festa dela; e os acessos ao Portal do lote.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CE-01', 'CE-02', 'CE-05', 'CE-07'] });
      await noteMonth(lot, { for: [['CF-01', 'CF-04'], ['CF-01', 'CF-04'], ['CF-01', 'CF-04'], ['CF-01', 'CF-02', 'CF-03'], ['CF-01', 'CF-02', 'CF-03'], ['CF-01', 'CF-02', 'CF-03'], ['CF-01'], ['CF-01'], ['CF-01']] });
      lot.note('Despesas da empresa', '3 lançadas hoje: Transporte R$ 100,00, Lanche R$ 150,00 e Material R$ 200,00', { for: ['CF-04'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-06'] });
      await notePortalUsers(lot, { for: [['CE-03'], [], []] });
    },
  },
  {
    flow: '12.3',
    summary: '7 festas numa empresa com o checkout ligado, o add-on de IA e a "Voz do cliente" ligada na Central de IA: 3 com a "Avaliação do cliente" pendente na aba "Checkout", 3 já avaliadas com 4 estrelas e comentário (o retorno "No local" aparece na Voz do cliente logo depois da carga) e 1 festa de hoje com o líder e um colega confirmados com acesso ao Portal; o simulador da IA armado para responder erro à observação com o marcador do lote; os logins de Administrador, Gestor e Financeiro e os acessos ao Portal do lote; e 3 empresas próprias do fluxo, cada uma com o checkout ligado e uma festa pendente: duas com a IA e a "Voz do cliente" ligadas e uma sem a IA no plano.',
    run: async (lot) => {
      await noteOnSiteRatings(lot, { for: [[], [], [], ['CF-03'], ['CE-04'], ['CE-07'], ['CE-01'], ['CE-02'], ['CF-02'], ['CF-01'], []] });
      // CE-04: como o spec 12.3 E19, o simulador da IA responde erro às chamadas que trazem o
      // marcador do lote; quem testa digita a observação com ele na "Festa 2 (avaliação pendente)".
      const aiDownComment = `a festa foi boa, IA fora ${lot.id}`;
      await fakeOpenAi.failNext(`IA fora ${lot.id}`, 10);
      lot.note('Observação que encontra a IA fora do ar', `na "Festa 2 (avaliação pendente)", digite em "Observação (opcional)" exatamente: ${aiDownComment} · o simulador da IA responde erro às próximas 10 análises com esse texto`, { for: ['CE-04'] });
      await notePortalUsers(lot, { for: [['CE-05'], [], []] });
      await noteCheckoutCompany(lot, 'Empresa para desligar a Voz do cliente', 'vdc123a', true, { for: [['CE-03']] });
      await noteCheckoutCompany(lot, 'Empresa sem IA no plano', 'semia123', false, { for: [['CE-06']] });
      await noteCheckoutCompany(lot, 'Outra empresa com a Voz do cliente', 'vdc123b', true, { for: [['CE-07']] });
    },
  },
  {
    flow: '12.4',
    summary: '3 festas aceitas pelo link do cliente e 3 festas quitadas pelo Dono, todas movimentadas na hora da carga, os logins de Administrador, Gestor e Financeiro, uma empresa nova sem festa e a outra empresa da massa com uma festa aceita na carga, para o card "Últimas atividades" do Início aparecer para quem não fez o movimento (vale por 24 horas).',
    run: async (lot) => {
      // Etapa 319 — o card mostra o que OUTRA pessoa fez nas últimas 24 h: o
      // movimento é do Dono e do cliente, e quem testa entra com outro perfil.
      await noteRoleUsers(lot, { for: [['CF-01'], ['CF-01', 'CF-02'], ['CF-01']] });
      noteEvents(lot, 'aceita pelo cliente, movimentada agora', await acceptedEvents(lot, 20), undefined, { for: [['CF-01'], ['CF-01'], ['CF-01']] });
      const paid = await paidEvents(lot);
      paid.forEach((e, i) =>
        lot.note(`Festa quitada ${i + 1} (pagamento registrado agora pelo Dono)`, `Cliente ${e.clientName} · pago R$ ${e.total.toFixed(2).replace('.', ',')}`, { for: [['CF-01', 'CF-02'], ['CF-01'], ['CF-01']][i] }),
      );
      noteAccounts(lot, 'Empresa nova, sem festa', await companyAccounts(lot, 'nova124', 1, { confirmed: true, onboarded: true }), { for: [['CE-01']] });
      await noteOtherCompany(lot, 'event', { for: ['CE-04'] });
    },
  },
  {
    flow: '12.5',
    summary: '5 festas aceitas daqui a cerca de 11 meses, com o aviso "Data bem mais distante que o normal da empresa" reconhecido no orçamento e ainda não conferidas, 1 festa aceita daqui a cerca de 3 semanas sem aviso, os logins de Administrador, Gestor e Financeiro e, na outra empresa da massa, uma festa aceita com o mesmo aviso.',
    run: async (lot) => {
      // Etapa 313 — o card "Datas para conferir" do Início (CF-01 a CF-03),
      // a linha do Painel (CF-04) e o Financeiro, que só consulta (CE-02).
      await noteRoleUsers(lot, { for: [[], [], ['CE-02']] });
      await noteDateReviewEvents(lot, { for: [['CF-02'], ['CF-03'], ['CE-01'], ['CE-03'], ['CF-01', 'CF-04', 'CE-02']] }, 5);
      // CE-03: aceita sem aviso, fica fora da lista.
      noteEvents(lot, 'aceita sem aviso na data', await acceptedEventsAt(lot, [{ date: dayPlus(20) }]), undefined, { for: [['CE-03']] });
      const other = await otherCompanyWithData(lot);
      const api = await extraCompanyApi(other);
      try {
        const { eventId } = await setupAcceptedEvent(api, { clientId: other.clientId, activityIds: [other.activityId], budget: { eventDate: dayPlus(330), eventLocation: lot.rng.pick(VENUES) } });
        lot.note(`Festa com aviso na outra empresa: ${other.name}`, `Login do dono: ${other.email} · Senha: ${other.password} · festa: ${lot.frontUrl}/app/events/${eventId}`, { for: ['CE-04'] });
      } finally {
        await api.dispose();
      }
    },
  },
  {
    flow: '12.6',
    summary: '4 festas concluídas ontem com pedidos do cliente (4 de "Cor da roupa da equipe", 1 deles não atendido; 2 de "Gênero da equipe", 1 deles não atendido; e 1 de "Fotos das crianças") e 1 festa agendada com pedido, que fica fora do relatório; a Ana confirmada em 2 das concluídas, com 3 pedidos que a equipe vê, e a Bia e o Carlos com 2 cada; o acesso da Ana ao Portal e um usuário de cada perfil.',
    run: clientRequestReportParties,
  },
  {
    flow: '12.7',
    summary: 'a sede no Centro de Curitiba, os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), o "Pacote Essencial" (R$ 40,00 por criança), o "Pacote Completo" (R$ 70,00 por criança), o "Kit de bexigas" avulso (R$ 10,00 por criança, 1 bexiga de R$ 2,00 cada) e 5 festas concluídas, todas com 2 pessoas na equipe sem cobrança e o kit de bexigas ao lado do pacote: a 1, de 5 dias atrás, Essencial, 12 crianças, a 2,7 km, sem nada além do previsto; a 2, de 12 dias atrás, Essencial, 20 crianças, a 16,0 km, com despesa de R$ 80,00 e comissão de R$ 300,00; a 3, de 19 dias atrás, Completo, 30 crianças, a 16,0 km, com gorjeta de R$ 100,00 e 10 bexigas a mais; a 4, de 26 dias atrás, Completo, 20 crianças, sem ponto no mapa, com despesa de R$ 120,00 e sem conferência de material; a 5, de 40 dias atrás, 20 crianças, sem pacote (recreação e kit avulsos) e sem estimativa congelada.',
    run: noteMarginParties,
  },
];
