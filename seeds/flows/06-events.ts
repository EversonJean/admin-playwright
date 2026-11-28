import { setupAcceptedEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  activities,
  CATEGORY_TASKS,
  checklistEvents,
  clients,
  communityEvents,
  draftContracts,
  formLinks,
  noteBudgets,
  noteEvents,
  operationalEvents,
  publicEvents,
  rainParties,
  reservedRentals,
  sentBudgets,
  splitInThree,
  staffEvents,
  taskCategory,
  taskEvents,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { noteCollaborators, notePortalUsers, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus } from '../lib/random';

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
];
