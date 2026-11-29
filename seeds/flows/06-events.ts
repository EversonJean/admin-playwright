import { apiCreateProduct } from '../../helpers/api-entities';
import { completeEventInThePastDirect } from '../../helpers/db-helper';
import { apiTriggerDailyJob } from '../../helpers/rain-plan';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  activities,
  CATEGORY_TASKS,
  checklistEvents,
  clients,
  communityEvents,
  draftContracts,
  eventCategories,
  formLinks,
  noteBudgets,
  noteEvents,
  operationalEvents,
  publicEvents,
  rainParties,
  reservedRentals,
  SeededEvent,
  sentBudgets,
  splitInThree,
  staffEvents,
  taskCategory,
  taskEvents,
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
import { noteCollaborators, noteNamed, notePortalUsers, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus } from '../lib/random';

/** Etapa 293 (6.18): o produto de consumo da recusa (CE-03); os retornáveis estão em `lib/checkout.ts`. */
const CHECKOUT_CONSUMABLE_PRODUCT = 'Balão de festa';

/** Etapa 296 (6.19): o item que a equipe acrescentou na festa e que o gestor pode levar ao modelo (CF-02). */
const CHECKOUT_TEAM_ITEM = 'Conferir o portão da casa ao sair';

/**
 * Etapa 296 (6.19): horas desde o encerramento da festa de ontem, uma acima do
 * prazo padrão da conclusão automática (12). Sem endpoint que encerre festa no
 * passado, a pré-condição vai pelo `completeEventInThePastDirect`.
 */
const CHECKOUT_COMPLETED_HOURS_AGO = 13;

/**
 * Etapa 296 (6.19): quatro festas com o checkout ligado. A 1 concluída pelo dono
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

/** `DayOfWeek` do back pelo `getUTCDay()` (0 = domingo), para a recorrência da série. */
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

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
    summary: '3 orçamentos enviados com link público (aceitar cria a festa e a primeira linha do histórico), 3 festas já aceitas pelo cliente, com o histórico começado, e uma série semanal de 4 festas aceita pelo cliente, para mudar data e horário, cancelar, reativar, propagar pela série e filtrar.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot));
      noteEvents(lot, 'aceita pelo cliente', await acceptedEvents(lot, 30));

      // Série semanal: o "Editar e replicar" só aparece em festa de série.
      const [client, activity] = [(await clients(lot))[0]!, (await activities(lot))[0]!];
      // Longe das datas dos outros fluxos; as 3 semanas seguintes ficam marcadas
      // como usadas para nenhuma outra festa do lote cair no mesmo dia.
      const anchor = lot.freeDay(dayPlus(120 + lot.rng.int(0, 6)));
      for (const week of [1, 2, 3]) lot.freeDay(new Date(Date.parse(`${anchor}T00:00:00Z`) + week * 7 * 86_400_000).toISOString().slice(0, 10));
      const weekday = WEEKDAY_NAMES[new Date(`${anchor}T12:00:00Z`).getUTCDay()]!;
      await setupAcceptedEvent(lot.api, {
        clientId: client.id,
        activityIds: [activity.id],
        budget: {
          eventDate: anchor,
          startTime: '15:00',
          endTime: '19:00',
          childrenCount: 15,
          recurrence: { daysOfWeek: [weekday], occurrenceCount: 4 },
        },
      });
      lot.note('Série semanal (aceita pelo cliente)', `Cliente ${client.name} · 4 festas, uma por semana, a partir de ${brDate(anchor)} · 15:00 às 19:00 · atividade ${activity.name}`);
    },
  },
  {
    flow: '6.13',
    summary: '3 contratos em rascunho, cada um numa festa aceita própria (o histórico dela já mostra "Contrato … criado"), com modelo e cláusula ativos e o add-on de assinatura digital ligado, 3 festas aceitas sem contrato e sem link do formulário, e 3 orçamentos enviados com link público, para enviar, formalizar, recolher, cancelar e arquivar contrato e aditivo, gerar o link do formulário e aceitar com outro endereço.',
    run: async (lot) => {
      // Etapa 315 — contrato e aditivo vivem na festa: o rascunho já grava a
      // primeira linha; a formalização (para o aditivo) fica com quem testa,
      // como no 9.4, porque a assinatura pelo provedor depende do simulador.
      (await draftContracts(lot)).forEach((c, i) =>
        lot.note(`Contrato ${i + 1} (rascunho)`, `abra pela aba Contrato da festa · identificador da festa: ${c.eventId}`),
      );
      noteEvents(lot, 'aceita, sem contrato e sem link do formulário', await acceptedEvents(lot, 60));
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 90));
    },
  },
  {
    flow: '6.14',
    summary: '3 festas aceitas numa categoria com 4 tarefas no modelo (2 liberadas para a equipe), cada uma com líder e apoio escalados aguardando confirmação (o histórico já mostra as escalas e as tarefas criadas a partir do modelo), e o acesso ao Portal de cada colaborador, para trocar o líder, tirar da equipe, confirmar, recusar, cancelar a festa, conferir a festa e marcar e desmarcar tarefas.',
    run: async (lot) => {
      // Etapa 316 — a categoria traz o modelo: o aceite clona as tarefas e grava
      // "4 tarefas criadas a partir do modelo"; o assign grava "entrou na equipe".
      const events = await taskEvents(lot);
      const staff = await staffEvents(lot, events);
      const category = await taskCategory(lot);
      lot.note(
        `Categoria ${category.name}`,
        `tarefas do modelo: ${CATEGORY_TASKS.map((t) => `${t.title}${t.team ? ' (equipe vê e marca)' : ''}`).join(', ')}`,
      );
      noteEvents(lot, 'aceita, com equipe e tarefas', events, (_, i) => staff[i]!);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '6.15',
    summary: '3 festas aceitas com o valor dividido em 3 parcelas (o histórico já mostra "Plano de pagamento criado") e equipe escalada, 3 festas aceitas sem plano de pagamento, 3 orçamentos enviados com link público e 3 ações comunitárias, para registrar e estornar pagamento, criar o plano, mudar o valor e o nº de crianças, reprecificar, lançar e pagar comissão e lançar e excluir despesa.',
    run: async (lot) => {
      // Etapa 317 — o plano criado pelo gestor já grava a primeira linha do
      // financeiro; a equipe dá a quem lançar a comissão.
      const planned = await acceptedEvents(lot, 100);
      const staff = await staffEvents(lot, planned);
      for (const e of planned) await splitInThree(lot, e);
      noteEvents(lot, 'aceita, com 3 parcelas', planned, (_, i) => `${staff[i]} · 3 parcelas em aberto`);
      noteEvents(lot, 'aceita, sem plano de pagamento', await acceptedEvents(lot, 140));
      // Aceitar depois de cadastrar a condição de pagamento padrão: o plano nasce "automático".
      noteBudgets(lot, 'enviado', await sentBudgets(lot, 170));
      (await communityEvents(lot)).forEach((c, i) =>
        lot.note(`Ação comunitária ${i + 1}`, `${brDate(c.eventDate)} · sem cobrança · identificador da festa: ${c.eventId}`),
      );
    },
  },
  {
    flow: '6.16',
    summary: '3 festas aceitas cuja atividade usa um material do cadastro (a lista "o que levar" já nasce com o item), cada uma com líder e apoio escalados e um brinquedo reservado para ela, 3 eventos abertos ao público com um lote de ingresso e o link de venda (o histórico já mostra "Venda de ingressos aberta"), o acesso ao Portal de cada colaborador e um login de cada perfil interno, para separar o material, fazer check-in e check-out, registrar ocorrência, presentes, conferência e avaria e concluir a festa.',
    run: async (lot) => {
      // Etapa 317 — material, equipe e brinquedo na mesma festa: a lista "o que
      // levar", a execução pelo Portal e a avaria da locação caem no mesmo histórico.
      const events = await checklistEvents(lot);
      const staff = await staffEvents(lot, events);
      const rentals = await reservedRentals(lot, events);
      noteEvents(lot, 'aceita, com material, equipe e brinquedo', events, (_, i) =>
        `material na lista: ${events[i]!.productName} · ${staff[i]} · brinquedo ${rentals[i]!.typeName} (${rentals[i]!.assetCode})`,
      );
      (await publicEvents(lot)).forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · link de venda: ${e.saleUrl}`));
      await notePortalUsers(lot);
      // O perfil Financeiro não vê as avaliações: a categoria sai com cadeado (CE-26).
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.17',
    summary: '3 festas aceitas com o valor dividido em 3 parcelas (o histórico já mostra a criação pelo aceite e "Plano de pagamento criado") e um login de cada perfil interno, para escrever a nota, baixar o PDF do histórico e abrir o detalhe técnico na Auditoria.',
    run: async (lot) => {
      // Etapa 318 — a trilha já tem linhas com correlação (aceite e plano, pela
      // API) para o "Ver detalhe técnico" e para o PDF; o Financeiro não edita a
      // festa (sem "Adicionar nota") e o Gestor não vê a auditoria (sem o link).
      const events = await acceptedEvents(lot, 200);
      for (const e of events) await splitInThree(lot, e);
      noteEvents(lot, 'aceita, com 3 parcelas', events, () => '3 parcelas em aberto');
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '6.18',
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
    flow: '6.19',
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
    flow: '6.20',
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
    flow: '6.21',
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
      lot.note('Plano sem IA', 'esta empresa tem o add-on de IA; para a empresa sem ele, carregue um lote só do 6.20 (npm run seed -- 6.20)');
    },
  },
];
