import { apiAssignCollaborator, apiConfirmCollaborator } from '../../helpers/api-event-flow';
import { completeEventInThePastDirect } from '../../helpers/db-helper';
import { acceptedEvents, acceptedEventsAt, expenses, noteBudgets, noteEvents, paidEvents, roleUsers, sentBudgets } from '../lib/builders';
import { ON_SITE_SEEDED_COMMENT, ON_SITE_SEEDED_RATING, onSiteRatingParties } from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus } from '../lib/random';
import { markNotMetByManager } from './06-events';
import { clientRequestAdder, notePortalLogin, teamWithGender } from './07-staffing';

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
    summary: '4 festas concluídas ontem com pedidos do cliente (4 de "Cor da roupa da equipe", 1 deles não atendido; 2 de "Gênero da equipe", 1 deles não atendido; e 1 de "Fotos das crianças") e 1 festa agendada com pedido, que fica fora do relatório; a Ana confirmada em 2 das concluídas, com 3 pedidos que a equipe vê, e a Bia e o Carlos com 2 cada; o acesso da Ana ao Portal e um usuário de cada perfil.',
    run: clientRequestReportParties,
  },
];
