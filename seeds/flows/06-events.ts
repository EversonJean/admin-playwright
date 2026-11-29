import { apiCreateProduct } from '../../helpers/api-entities';
import { completeEventInThePastDirect } from '../../helpers/db-helper';
import { apiTriggerDailyJob } from '../../helpers/rain-plan';
import {
  acceptedEvents,
  checklistEvents,
  eventCategories,
  formLinks,
  noteBudgets,
  noteEvents,
  operationalEvents,
  publicEvents,
  rainParties,
  SeededEvent,
  sentBudgets,
  splitInThree,
  staffEvents,
} from '../lib/builders';
import {
  aiCheckoutParties,
  CHECKOUT_AI_SUGGESTIONS,
  CHECKOUT_MANDATORY_ITEM,
  CHECKOUT_REUSABLE_PRODUCTS,
  CHECKOUT_RULE_TITLE,
  checkoutParties,
  checkoutPost,
  checkoutReusableProducts,
  openCheckout,
} from '../lib/checkout';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCollaborators, noteNamed, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus } from '../lib/random';

/** Etapa 293 (6.12): o produto de consumo da recusa (CE-03); os retornáveis estão em `lib/checkout.ts`. */
const CHECKOUT_CONSUMABLE_PRODUCT = 'Balão de festa';

/** Etapa 296 (6.13): o item que a equipe acrescentou na festa e que o gestor pode levar ao modelo (CF-02). */
const CHECKOUT_TEAM_ITEM = 'Conferir o portão da casa ao sair';

/**
 * Etapa 296 (6.13): horas desde o encerramento da festa de ontem, uma acima do
 * prazo padrão da conclusão automática (12). Sem endpoint que encerre festa no
 * passado, a pré-condição vai pelo `completeEventInThePastDirect`.
 */
const CHECKOUT_COMPLETED_HOURS_AGO = 13;

/**
 * Etapa 296 (6.13): quatro festas com o checkout ligado. A 1 concluída pelo dono
 * com um item acrescentado, um descarte e a avaliação do cliente; a 2 com o
 * checkout aberto e a 3 sem checkout, as duas encerradas ontem e passadas pelo
 * ciclo diário (`trigger-overdue`), que conclui a 2 sozinho e registra a 3 como
 * "checkout não feito"; a 4 com o checkout aberto. Os logins de perfil nascem
 * antes das conclusões, para o Administrador e o Gestor receberem o aviso.
 */
async function checkoutReviewParties(lot: Lot): Promise<SeededEvent[]> {
  await noteRoleUsers(lot);
  const parties = (await checkoutParties(lot, 4, 46, 'R')).map((p) => p.party);
  const [concluded, autoConcluded, notPerformed, open] = parties as [SeededEvent, SeededEvent, SeededEvent, SeededEvent];

  await checkoutPost(lot, concluded.id, 'items', { title: CHECKOUT_TEAM_ITEM, description: null, kind: 'Task' });
  const items = await openCheckout(lot, concluded.id);
  const team = items.find((i) => i.title === CHECKOUT_TEAM_ITEM);
  if (team) await checkoutPost(lot, concluded.id, `items/${team.id}/resolve`, { status: 'Done', note: null, rating: null });
  const rating = items.find((i) => i.kind === 'ClientRating');
  if (rating) {
    await checkoutPost(lot, concluded.id, `items/${rating.id}/resolve`, { status: 'Done', note: 'Adorou a equipe', rating: 4 });
  }
  const dismissible = items.find((i) => i.title === 'Combinar a retirada dos brinquedos que ficaram');
  if (dismissible) {
    await checkoutPost(lot, concluded.id, `items/${dismissible.id}/dismiss`, { reason: 'Nenhum brinquedo ficou no local' });
  }
  await checkoutPost(lot, concluded.id, 'conclude');

  await openCheckout(lot, autoConcluded.id);
  completeEventInThePastDirect(autoConcluded.id, CHECKOUT_COMPLETED_HOURS_AGO);
  completeEventInThePastDirect(notPerformed.id, CHECKOUT_COMPLETED_HOURS_AGO);
  await apiTriggerDailyJob(lot.api);

  await openCheckout(lot, open.id);
  return parties;
}

export const eventSeeds: FlowSeed[] = [
  {
    flow: '6.1',
    summary: '3 orçamentos enviados com link público (aceitar cada um cria a festa sozinho) e 3 festas que já nasceram de um aceite, para comparar.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot));
      noteEvents(lot, 'criada pelo aceite', await acceptedEvents(lot, 50));
    },
  },
  {
    flow: '6.2',
    summary: '3 festas aceitas, em datas e locais diferentes, para abrir o detalhe e percorrer as abas.',
    run: async (lot) => noteEvents(lot, 'aceita', await acceptedEvents(lot)),
  },
  {
    flow: '6.3',
    summary: '3 festas aceitas com equipe escalada (aguardando confirmação) e o valor dividido em 3 parcelas, para mover os três eixos de situação: operação, equipe e financeiro.',
    run: async (lot) => {
      const events = await acceptedEvents(lot);
      const staff = await staffEvents(lot, events);
      for (const e of events) await splitInThree(lot, e);
      noteEvents(lot, 'aceita', events, (_, i) => `${staff[i]} · 3 parcelas em aberto`);
    },
  },
  {
    flow: '6.4',
    summary: '3 registros operacionais na agenda (compromisso externo, sem orçamento nem cliente), em dias diferentes.',
    run: async (lot) =>
      (await operationalEvents(lot)).forEach((e, i) => lot.note(`Registro operacional ${i + 1}`, `${e.location} · ${brDate(e.eventDate)} · 09:00 às 12:00`)),
  },
  {
    flow: '6.5',
    summary: '3 festas aceitas, cada uma com o link público do formulário pós-aceite ainda não preenchido.',
    run: async (lot) => {
      const events = await acceptedEvents(lot);
      const links = await formLinks(lot, events);
      noteEvents(lot, 'aceita', events, (_, i) => `link do formulário: ${links[i]}`);
    },
  },
  {
    flow: '6.6',
    summary: '3 eventos abertos ao público (com o add-on de ingressos ligado), cada um com um lote de ingresso e o link de venda.',
    run: async (lot) =>
      (await publicEvents(lot)).forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · link de venda: ${e.saleUrl}`)),
  },
  {
    flow: '6.7',
    summary: '3 festas aceitas cuja atividade usa um material do cadastro: a lista de materiais de cada festa já nasce com o item.',
    run: async (lot) => {
      const events = await checklistEvents(lot);
      noteEvents(lot, 'aceita', events, (_, i) => `material na lista: ${events[i]!.productName}`);
    },
  },
  {
    flow: '6.8',
    summary: '3 festas ao ar livre marcadas para amanhã, o dia em que o clima de teste prevê chuva, com atividade que só funciona a céu aberto, e 3 colaboradores para avisar.',
    run: async (lot) => {
      (await rainParties(lot)).forEach((p, i) => lot.note(`Festa ao ar livre ${i + 1}`, `Cliente ${p.clientName} · amanhã, 14:00 às 18:00 · local ao ar livre com 30 m² cobertos`));
      await noteCollaborators(lot);
    },
  },
  {
    flow: '6.12',
    summary: '3 produtos retornáveis (entre eles o "Pula-pula Castelo"), 1 produto de consumo, 3 categorias de evento e os logins de Administrador, Gestor e Financeiro, para montar do zero o checkout da festa, que a empresa nova recebe desligado e sem itens.',
    run: async (lot) => {
      const reusable = await checkoutReusableProducts(lot);
      noteNamed(lot, 'Produto retornável', reusable, () => 'volta ao estoque: aceita regra por material');
      const consumable = await lot.once('checkoutConsumableProduct', async () => {
        const created = await apiCreateProduct(lot.api, { name: CHECKOUT_CONSUMABLE_PRODUCT, unitCost: lot.rng.int(1, 5) });
        return { id: created.id, name: CHECKOUT_CONSUMABLE_PRODUCT };
      });
      noteNamed(lot, 'Produto de consumo', [consumable], () => 'não volta ao estoque: some da busca da regra por material');
      noteNamed(lot, 'Categoria de evento', await eventCategories(lot), () => 'grupo Festa, para o item só de uma categoria');
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.14',
    summary: '3 festas aceitas, cada uma levando um produto retornável na lista "o que levar" (uma delas com regra por material), numa empresa com o checkout ligado, os seis itens sugeridos e o item obrigatório "Recolher o lixo da festa", e os logins de Administrador, Gestor e Financeiro.',
    run: async (lot) => {
      const parties = await checkoutParties(lot);
      noteEvents(lot, 'aceita', parties.map((p) => p.party), (_, i) => {
        const product = parties[i]!.product;
        const rule = product.name === CHECKOUT_REUSABLE_PRODUCTS[1] ? ` · com a regra "${CHECKOUT_RULE_TITLE}"` : '';
        return `leva ${product.name} (retornável)${rule} · aba "Checkout"`;
      });
      lot.note('Checkout da festa', `ligado · seis itens sugeridos + "${CHECKOUT_MANDATORY_ITEM}" (obrigatório)`);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.13',
    summary: '4 festas com o checkout ligado (uma concluída pelo dono com um item acrescentado na festa, um descarte e a avaliação do cliente; uma concluída automaticamente pelo ciclo diário; uma com "Checkout não feito"; uma com o checkout ainda aberto) e os logins de Administrador, Gestor e Financeiro, o Administrador e o Gestor já com os avisos "Checkout para revisar" no sino.',
    run: async (lot) => {
      const parties = await checkoutReviewParties(lot);
      const states = [
        `checkout concluído pelo dono · acrescentado "${CHECKOUT_TEAM_ITEM}" · um descarte com motivo · avaliação do cliente 4`,
        'encerrada ontem · checkout "Concluído automaticamente" pelo ciclo diário',
        'encerrada ontem sem checkout · "Checkout não feito"',
        'checkout aberto (para concluir e para a revisão recusada)',
      ];
      parties.forEach((e, i) => {
        const when = i === 1 || i === 2 ? `ontem (${brDate(dayPlus(-1))})` : brDate(e.eventDate);
        lot.note(`Festa ${i + 1}`, `Cliente ${e.clientName} · ${when} · ${e.venue} · ${states[i]} · aba "Checkout"`);
      });
      lot.note('Checkouts a revisar', 'as festas 1 a 3, a mais antiga primeiro · card "Checkouts a revisar" no Início do dono, do Administrador e do Gestor');
    },
  },
  {
    flow: '6.15',
    summary: '7 festas numa empresa com o checkout ligado, o add-on de IA e o recurso "Checkout da festa com IA" ligado na Central de IA: 3 com o checkout ainda não aberto (a primeira abertura pede as sugestões à IA), 3 com o checkout aberto e 3 sugestões da IA esperando avaliação (a última sugestão há 2 horas, há 10 minutos, e uma com a lista cheia de 60 itens) e 1 festa de hoje com as mesmas 3 sugestões, o líder e um colega confirmados com acesso ao Portal; e os logins de Administrador, Gestor e Financeiro. Sugestão nova (o bloco nas 3 festas não abertas e o "Sugerir de novo" que traz itens) só aparece com o provedor de IA de verdade configurado no back, com a chave dele: o simulador de IA da stack de teste não devolve itens de checkout, e a festa fica sem o bloco, como no CE-05.',
    run: async (lot) => {
      await noteRoleUsers(lot);
      const { fresh, prepared, today } = await aiCheckoutParties(lot);
      const suggestions = CHECKOUT_AI_SUGGESTIONS.map((s) => `"${s.title}"`).join(', ');
      fresh.forEach((e, i) =>
        lot.note(`Festa ${i + 1} (checkout não aberto)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · aba "Checkout" ainda não aberta: a primeira abertura gera a lista e pede as sugestões à IA`),
      );
      prepared.forEach(({ party: e, note }, i) =>
        lot.note(`Festa ${fresh.length + i + 1} (checkout aberto)`, `Cliente ${e.clientName} · ${brDate(e.eventDate)} · ${e.venue} · ${note} · aba "Checkout"`),
      );
      today.parties.forEach((e, i) =>
        lot.note('Festa de hoje (Portal)', `Cliente ${e.clientName} · ${e.venue} · ${today.lines[i]} · 3 sugestões da IA no card "Checkout da festa" do Portal e na aba "Checkout"`),
      );
      lot.note('Sugestões da IA gravadas', `${suggestions} · uma em cada grupo: "Recolher", "Cliente" e "Tarefas"`);
      lot.note('Checkout da festa com IA', 'ligado em Configurações → Central de IA (desligue lá para o recurso desligado)');
      lot.note('Plano sem IA', 'esta empresa tem o add-on de IA; para a empresa sem ele, carregue um lote só do 6.14 (npm run seed -- 6.14)');
    },
  },
];
