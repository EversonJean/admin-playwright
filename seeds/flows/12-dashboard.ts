import { acceptedEvents, acceptedEventsAt, clients, expenses, noteBudgets, noteEvents, paidEvents, roleUsers, sentBudgets } from '../lib/builders';
import { ON_SITE_SEEDED_COMMENT, ON_SITE_SEEDED_RATING, onSiteRatingParties } from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomPeople } from '../lib/random';
import { apiCreateActivity, apiCreateCollaborator, apiCreateCollaboratorLevel, apiCreatePackage, apiCreateProduct } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiCompleteEvent, apiConfirmCollaborator, apiRegisterPayment, apiStartEvent } from '../../helpers/api-event-flow';
import { execSql } from '../../helpers/db-helper';
import { addEventExpense } from '../../helpers/monthly-expenses';
import { assertOk, readJson } from '../../helpers/response';
import { loginPortalCollaborator, setupAcceptedEvent } from '../../helpers/setup-flows';
import { addressAt } from '../../helpers/week-staffing';
import { setHeadquarters, VENUE_ON_MAP } from './05-budgets';

/** Frase do aviso `FarFromUsual` na tela (o rótulo de `event-date-warning.model.ts` do front). */
const FAR_FROM_USUAL_LABEL = 'Data bem mais distante que o normal da empresa';

/**
 * Etapa 313 (12.5 e o CF da contagem no 12.1) — três festas aceitas com aviso
 * na data, ainda não conferidas. A data fica a 330 dias ou mais: acima dos 300
 * do parâmetro da empresa nova (e do p95 de qualquer lote, que só tem festas
 * de poucas semanas à frente), então o orçamento nasce com o aviso
 * `FarFromUsual`; o helper do orçamento manda a ciência padrão
 * (`DEFAULT_EVENT_DATE_ACKNOWLEDGEMENT`), o orçamento grava o aviso reconhecido
 * e o aceite o copia para a festa.
 */
export async function noteDateReviewEvents(lot: Lot): Promise<void> {
  noteEvents(lot, 'aceita com aviso na data, a conferir', await acceptedEvents(lot, 330), () => `aviso: "${FAR_FROM_USUAL_LABEL}"`);
}

/** Movimento de um mês típico: festas a receber, festas quitadas, orçamentos em aberto e despesas. */
async function noteMonth(lot: Lot): Promise<void> {
  const events = await acceptedEvents(lot);
  const lines = await expenses(lot, events);
  noteEvents(lot, 'aceita, a receber', events, (_, i) => lines[i]!);
  (await paidEvents(lot)).forEach((e, i) => lot.note(`Festa ${i + 1} (quitada)`, `Cliente ${e.clientName} · pago R$ ${e.total.toFixed(2).replace('.', ',')}`));
  noteBudgets(lot, 'enviado, em aberto', await sentBudgets(lot, 45));
}

/**
 * Etapa 298 (12.3): a avaliação do cliente no checkout chegando à Voz do
 * cliente. Festas e logins em `lib/checkout.ts` (`onSiteRatingParties`).
 */
async function noteOnSiteRatings(lot: Lot): Promise<void> {
  await noteRoleUsers(lot);
  const { pending, rated, today } = await onSiteRatingParties(lot);
  pending.forEach((e, i) =>
    lot.note(`Festa ${i + 1} (avaliação pendente)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · aba "Checkout" com "Avaliação do cliente" pendente`),
  );
  lot.note(
    `Festa ${pending.length + 1} (já avaliada)`,
    `Cliente ${rated.clientName} · ${brDate(rated.eventDate)} · ${rated.venue} · "Avaliação do cliente" feita com ${ON_SITE_SEEDED_RATING} estrelas e o comentário "${ON_SITE_SEEDED_COMMENT}": na Voz do cliente, "Retornos" com o filtro "No local" mostra ${ON_SITE_SEEDED_RATING}/5`,
  );
  today.parties.forEach((e, i) =>
    lot.note('Festa de hoje (Portal)', `Cliente ${e.clientName} · ${e.venue} · ${today.lines[i]} · "Avaliação do cliente" pendente no card "Checkout da festa" do Portal`),
  );
  lot.note('Voz do cliente', 'ligada em Configurações → Central de IA (desligue lá para o caso da Voz do cliente desligada); menu "Voz do cliente"');
  lot.note('Plano sem IA', 'esta empresa tem o add-on de IA; para a empresa sem ele, carregue um lote só do 6.20 (npm run seed -- 6.20)');
}

/** Etapa 382 (fluxo 12.6): a 2,7 km da sede; a `VENUE_ON_MAP`, em Colombo, fica a 16,0 km. */
const VENUE_NEARBY = { ...addressAt({ lat: -25.44, lng: -49.25 }, 'Jardim Botânico'), street: 'Rua do Salão' };

/** Uma festa concluída do fluxo 12.6: pacote e kit de bexigas avulso, 2 pessoas sem cobrança, 1 bexiga de R$ 2,00 por criança. */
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
 * Etapa 382 (fluxo 12.6) — cinco festas concluídas. Cada uma nasce no futuro e é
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
    summary: '3 festas aceitas a receber (cada uma com despesa), 3 festas quitadas e 3 orçamentos enviados em aberto, para o painel abrir com números, e 3 festas aceitas daqui a cerca de 11 meses com aviso na data, ainda não conferidas, para a linha "3 datas para conferir" do card "Pendências".',
    run: async (lot) => {
      await noteMonth(lot);
      // Etapa 313 — a linha "N datas para conferir" (CF-05); a festa fica a
      // 11 meses e não muda os números do mês corrente.
      await noteDateReviewEvents(lot);
    },
  },
  {
    flow: '12.2',
    summary: '3 festas aceitas a receber (cada uma com despesa), 3 festas quitadas, 3 orçamentos enviados em aberto e 3 despesas da empresa no mês, para os relatórios terem o que somar.',
    run: noteMonth,
  },
  {
    flow: '12.3',
    summary: '5 festas numa empresa com o checkout ligado, o add-on de IA e a "Voz do cliente" ligada na Central de IA: 3 com a "Avaliação do cliente" pendente na aba "Checkout", 1 já avaliada com 4 estrelas e comentário (o retorno "No local" aparece na Voz do cliente logo depois da carga, para refazer a avaliação ou voltá-la a pendente) e 1 festa de hoje com o líder e um colega confirmados com acesso ao Portal; e os logins de Administrador, Gestor e Financeiro.',
    run: noteOnSiteRatings,
  },
  {
    flow: '12.4',
    summary: '3 festas aceitas pelo link do cliente e 3 festas quitadas pelo Dono, todas movimentadas na hora da carga, e os logins de Administrador, Gestor e Financeiro, para o card "Últimas atividades" do Início aparecer para quem não fez o movimento (vale por 24 horas).',
    run: async (lot) => {
      // Etapa 319 — o card mostra o que OUTRA pessoa fez nas últimas 24 h: o
      // movimento é do Dono e do cliente, e quem testa entra com outro perfil.
      await roleUsers(lot);
      noteEvents(lot, 'aceita pelo cliente, movimentada agora', await acceptedEvents(lot, 20));
      (await paidEvents(lot)).forEach((e, i) =>
        lot.note(`Festa quitada ${i + 1} (pagamento registrado agora pelo Dono)`, `Cliente ${e.clientName} · pago R$ ${e.total.toFixed(2).replace('.', ',')}`),
      );
    },
  },
  {
    flow: '12.5',
    summary: '3 festas aceitas daqui a cerca de 11 meses, com o aviso "Data bem mais distante que o normal da empresa" reconhecido no orçamento e ainda não conferidas, 1 festa aceita daqui a cerca de 3 semanas sem aviso, e os logins de Administrador, Gestor e Financeiro.',
    run: async (lot) => {
      // Etapa 313 — o card "Datas para conferir" do Início (CF-01 a CF-03),
      // a linha do Painel (CF-04) e o Financeiro, que só consulta (CE-02).
      await noteRoleUsers(lot);
      await noteDateReviewEvents(lot);
      // CE-03: aceita sem aviso, fica fora da lista.
      noteEvents(lot, 'aceita sem aviso na data', await acceptedEventsAt(lot, [{ date: dayPlus(20) }]));
    },
  },
  {
    flow: '12.6',
    summary: 'a sede no Centro de Curitiba, os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), o "Pacote Essencial" (R$ 40,00 por criança), o "Pacote Completo" (R$ 70,00 por criança), o "Kit de bexigas" avulso (R$ 10,00 por criança, 1 bexiga de R$ 2,00 cada) e 5 festas concluídas, todas com 2 pessoas na equipe sem cobrança e o kit de bexigas ao lado do pacote: a 1, de 5 dias atrás, Essencial, 12 crianças, a 2,7 km, sem nada além do previsto; a 2, de 12 dias atrás, Essencial, 20 crianças, a 16,0 km, com despesa de R$ 80,00 e comissão de R$ 300,00; a 3, de 19 dias atrás, Completo, 30 crianças, a 16,0 km, com gorjeta de R$ 100,00 e 10 bexigas a mais; a 4, de 26 dias atrás, Completo, 20 crianças, sem ponto no mapa, com despesa de R$ 120,00 e sem conferência de material; a 5, de 40 dias atrás, 20 crianças, sem pacote (recreação e kit avulsos) e sem estimativa congelada.',
    run: noteMarginParties,
  },
];
