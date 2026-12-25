import { APIRequestContext } from '@playwright/test';
import { apiCreateActivity, apiCreateClient, apiSetSettingParameter } from '../../helpers/api-entities';
import { apiCreateBudget, apiCreatePaymentPlan, apiIssueCredit, apiRegisterPayment, apiSendBudget } from '../../helpers/api-event-flow';
import { seedUserWithRoleDirect } from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import { addCompanyExpense, addEventExpense } from '../../helpers/monthly-expenses';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent, setupPaidEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  acceptedEventsAt,
  activities,
  collaborators,
  communityEvents,
  companyAccounts,
  extraCompanyApi,
  noteEvents,
  ownClient,
  SeededEvent,
  staffEvents,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { frontLink, Lot, noter } from '../lib/lot';
import { noteAccounts, noteOtherCompany, notePortalUsers, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomPeople, VENUES } from '../lib/random';

const money = (value: number) => `R$ ${value.toFixed(2).replace('.', ',')}`;

/** Plano Sinal R$ 300,00 · Segunda R$ 200,00 · Terceira R$ 100,00 (vencem em 10, 20 e 30 dias), como no spec 10.3. */
async function planOfThree(lot: Lot, eventId: string): Promise<string[]> {
  const plan = await apiCreatePaymentPlan(lot.api, eventId, [
    { order: 1, label: 'Sinal', expectedAmount: 300, dueDate: dayPlus(10) },
    { order: 2, label: 'Segunda', expectedAmount: 200, dueDate: dayPlus(20) },
    { order: 3, label: 'Terceira', expectedAmount: 100, dueDate: dayPlus(30) },
  ]);
  return plan.installments.map((i) => i.id);
}

/** Plano de uma parcela única do total da festa, vencendo em 10 dias. */
async function singleInstallment(lot: Lot, e: SeededEvent): Promise<string> {
  const plan = await apiCreatePaymentPlan(lot.api, e.id, [{ order: 1, label: 'Parcela única', expectedAmount: e.total, dueDate: dayPlus(10) }]);
  return plan.installments[0]!.id;
}

/**
 * 10.1 CE-05: um cliente próprio do fluxo com um crédito de R$ 100,00 (devolvido
 * de uma festa quitada) e uma segunda festa dele, aceita e sem pagamento, com o
 * saldo maior que o crédito.
 */
export async function creditClientEvent(lot: Lot, tag: string): Promise<{ clientName: string; open: SeededEvent }> {
  const client = await ownClient(lot, tag);
  const [act] = await activities(lot);
  const paid = await setupPaidEvent(lot.api, {
    clientId: client.id,
    activityIds: [act!.id],
    budget: { eventDate: lot.freeDay(dayPlus(40)), childrenCount: 20, eventLocation: lot.rng.pick(VENUES) },
  });
  await apiIssueCredit(lot.api, paid.eventId, { installmentId: paid.installmentId, amount: 100 });
  const [open] = await acceptedEventsAt(lot, [{ date: dayPlus(47), client }]);
  return { clientName: client.name, open: open! };
}

/**
 * 10.2: uma empresa própria do fluxo (o modelo padrão muda o aceite da empresa
 * inteira: na do lote, toda festa aceita depois ganharia parcelas). Nela, na
 * ordem: uma festa aceita sem modelo padrão; um modelo marcado como padrão e uma
 * festa aceita com ele (o modelo fica "em uso"); outro modelo padrão, que toma o
 * lugar do primeiro; dois modelos ativos que não são o padrão; um orçamento
 * enviado; e um usuário Gerente.
 */
async function paymentTermsCompany(lot: Lot): Promise<{
  account: { name: string; email: string; password: string; tenantId: string };
  names: { used: string; standard: string; toggle: string; readOnly: string };
  noDefaultEventId: string;
  budgetUrl: string;
  manager: { email: string; password: string };
}> {
  const [account] = await companyAccounts(lot, 'parc102', 1, { confirmed: true, onboarded: true });
  const api = await extraCompanyApi(account!);
  try {
    const venue = () => lot.rng.pick(VENUES);
    const first = await setupAcceptedEvent(api, { budget: { eventDate: dayPlus(40), eventLocation: venue() } });
    const names = {
      used: `Modelo já usado ${lot.id}`,
      standard: `Modelo padrão ${lot.id}`,
      toggle: `Modelo para inativar ${lot.id}`,
      readOnly: `Modelo à vista ${lot.id}`,
    };
    await createTemplate(api, names.used, true);
    await setupAcceptedEvent(api, { clientId: first.clienteId, activityIds: [first.atividadeId], budget: { eventDate: dayPlus(47), eventLocation: venue() } });
    await createTemplate(api, names.standard, true);
    await createTemplate(api, names.toggle, false);
    await createTemplate(api, names.readOnly, false);
    const budget = await apiCreateBudget(api, { clientId: first.clienteId, activityIds: [first.atividadeId], eventDate: dayPlus(54), eventLocation: venue() });
    const sent = await apiSendBudget(api, budget.id);
    const manager = seedUserWithRoleDirect({ tenantId: account!.tenantId, role: 'Manager', emailPrefix: `gerente102.${lot.id}` });
    return { account: account!, names, noDefaultEventId: first.eventId, budgetUrl: sent.publicUrl, manager };
  } finally {
    await api.dispose();
  }
}

/** Modelo de pagamento com duas parcelas de 50%: no aceite e 7 dias antes da festa. */
export async function createTemplate(api: APIRequestContext, name: string, isDefault: boolean): Promise<string> {
  const res = await api.post('/api/payment-terms-templates', {
    data: {
      name,
      description: null,
      isDefault,
      installments: [
        { order: 1, label: 'Sinal', percentage: 50, dueRule: 'OnAcceptance' },
        { order: 2, label: 'Saldo', percentage: 50, dueRule: 'DaysBeforeEvent', dueDays: 7 },
      ],
    },
  });
  await assertOk(res, 'POST /api/payment-terms-templates (massa)');
  return (await readJson<{ id: string }>(res)).id;
}

/**
 * 10.3 CE-03: uma empresa própria do fluxo com o teto de crédito por cliente em
 * R$ 1.000,00 (parâmetro da empresa) e duas festas quitadas do mesmo cliente,
 * com um crédito de R$ 900,00 já emitido na primeira.
 */
async function creditCapCompany(lot: Lot): Promise<{ account: { name: string; email: string; password: string }; clientName: string; secondEventId: string }> {
  const [account] = await companyAccounts(lot, 'teto103', 1, { confirmed: true, onboarded: true });
  const api = await extraCompanyApi(account!);
  try {
    await apiSetSettingParameter(api, 'CREDIT_MAX_BALANCE_PER_CLIENT', '1000');
    const [person] = randomPeople(lot.rng, lot.id, 1, 'teto103.cliente');
    const client = await apiCreateClient(api, { name: person!.name, email: person!.email, phone: person!.phone, document: person!.cpf });
    const activity = await apiCreateActivity(api, { name: `Oficina de circo ${lot.id}`, price: 50 });
    const party = (days: number) =>
      setupPaidEvent(api, { clientId: client.id, activityIds: [activity.id], budget: { eventDate: dayPlus(days), childrenCount: 30, eventLocation: lot.rng.pick(VENUES) } });
    const first = await party(40);
    const second = await party(47);
    await apiIssueCredit(api, first.eventId, { installmentId: first.installmentId, amount: 900 });
    return { account: account!, clientName: person!.name, secondEventId: second.eventId };
  } finally {
    await api.dispose();
  }
}

/** Comissão de valor fixo de um colaborador escalado na festa; `paid` a marca como paga. */
async function commission(lot: Lot, eventId: string, collaboratorId: string, value: number, paid: boolean): Promise<void> {
  const res = await lot.api.post(`/api/events/${eventId}/commissions`, {
    data: { collaboratorId, kind: 'FixedAmount', value, notes: 'Comissão da massa de teste' },
  });
  await assertOk(res, 'POST /api/events/{id}/commissions (massa)');
  if (!paid) return;
  const { id } = await readJson<{ id: string }>(res);
  await assertOk(await lot.api.post(`/api/events/${eventId}/commissions/${id}/mark-paid`), 'mark-paid (massa)');
}

const eventUrl = (lot: Lot, id: string) => `${lot.frontUrl}/app/events/${id}`;

export const financeSeeds: FlowSeed[] = [
  {
    flow: '10.1',
    summary: '4 festas aceitas sem nenhum pagamento (uma para cada cenário que registra pagamento e uma para as recusas do formulário), 1 ação comunitária e um cliente próprio do fluxo com um crédito de R$ 100,00 e uma festa aceita em aberto.',
    run: async (lot) => {
      noteEvents(lot, 'sem pagamento', await acceptedEvents(lot, 15, 4), (e) => `total ${money(e.total)}`, {
        for: [['CF-01'], ['CF-02'], ['CF-03'], ['CE-01', 'CE-02', 'CE-03']],
      });
      const [community] = await communityEvents(lot, 1);
      lot.note('Ação comunitária (sem cobrança)', `festa em ${brDate(community!.eventDate)} · ${eventUrl(lot, community!.eventId)}`, { for: ['CE-04'] });
      const credit = await creditClientEvent(lot, 'cred101');
      lot.note(`Festa do cliente com crédito: ${credit.clientName}`, `crédito de R$ 100,00 · saldo da festa ${money(credit.open.total)} · ${eventUrl(lot, credit.open.id)}`, { for: ['CE-05'] });
    },
  },
  {
    flow: '10.2',
    summary: 'Uma empresa própria do fluxo com 4 modelos de pagamento (um já usado nas parcelas de uma festa, o padrão e dois ativos que não são o padrão), uma festa aceita antes de haver modelo padrão, um orçamento enviado e um usuário Gerente.',
    run: async (lot) => {
      const c = await paymentTermsCompany(lot);
      noteAccounts(lot, 'Empresa dos modelos de pagamento', [c.account], { for: [['CF-01', 'CE-03', 'CE-04']] });
      lot.note(`Modelo ativo, não padrão: ${c.names.toggle}`, 'em "Modelos → Pagamento" dessa empresa', { for: ['CF-02'] });
      lot.note(`Modelo ativo, não padrão: ${c.names.readOnly}`, 'em "Modelos → Pagamento" dessa empresa', { for: ['CE-02'] });
      lot.note(`Modelo padrão: ${c.names.standard}`, 'marcado como padrão da empresa', { for: ['CE-01'] });
      lot.note(`Modelo já usado nas parcelas de uma festa: ${c.names.used}`, 'foi o padrão no aceite de uma festa', { for: ['CE-05'] });
      lot.note('Orçamento enviado (empresa dos modelos)', `link do cliente: ${frontLink(lot, c.budgetUrl)}`, { for: ['CF-03'] });
      lot.note('Festa aceita sem modelo padrão (empresa dos modelos)', eventUrl(lot, c.noDefaultEventId), { for: ['CE-06'] });
      lot.note('Usuário Gerente (empresa dos modelos)', `Login: ${c.manager.email} · Senha: ${c.manager.password}`, { for: ['CE-02'] });
    },
  },
  {
    flow: '10.3',
    summary: '6 festas aceitas: 3 com as parcelas Sinal R$ 300,00, Segunda R$ 200,00 e Terceira R$ 100,00 em aberto, 2 com o mesmo plano e R$ 120,00 pagos no Sinal e 1 com um pagamento sem plano; 1 festa quitada de um cliente próprio, sem crédito; e uma empresa própria com o teto de crédito por cliente em R$ 1.000,00 e um cliente com R$ 900,00 de crédito e uma segunda festa quitada.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 15, 6);
      for (let i = 0; i < 5; i++) {
        const [signal] = await planOfThree(lot, events[i]!.id);
        if (i >= 3) await apiRegisterPayment(lot.api, events[i]!.id, { amount: 120, method: 'Pix', installmentId: signal });
      }
      await apiRegisterPayment(lot.api, events[5]!.id, { amount: 100, method: 'Pix' });
      const notes = noter(lot, { for: [['CF-01'], ['CF-03'], ['CE-01', 'CE-06'], ['CF-02', 'CE-02'], ['CE-04'], ['CE-05']] });
      for (let i = 0; i < events.length; i++) {
        const e = events[i]!;
        let state = 'parcelas Sinal R$ 300,00, Segunda R$ 200,00 e Terceira R$ 100,00 em aberto';
        if (i === 3 || i === 4) state = `mesmo plano, com R$ 120,00 pagos no Sinal por Pix`;
        if (i === 5) state = 'R$ 100,00 pagos por Pix, sem plano de pagamento';
        notes(`Festa ${i + 1}: ${e.clientName}`, `${brDate(e.eventDate)} · ${state} · ${eventUrl(lot, e.id)}`);
      }
      const client = await ownClient(lot, 'cred103');
      const [act] = await activities(lot);
      const paid = await setupPaidEvent(lot.api, { clientId: client.id, activityIds: [act!.id], budget: { eventDate: lot.freeDay(dayPlus(60)), childrenCount: 20, eventLocation: lot.rng.pick(VENUES) } });
      lot.note(`Festa quitada de cliente sem crédito: ${client.name}`, `pago ${money(paid.total)} por Pix · ${eventUrl(lot, paid.eventId)}`, { for: ['CF-04'] });
      const cap = await creditCapCompany(lot);
      lot.note(`Empresa com teto de crédito: ${cap.account.name}`, `Login: ${cap.account.email} · Senha: ${cap.account.password} · teto R$ 1.000,00 por cliente · ${cap.clientName} tem R$ 900,00 de crédito · segunda festa quitada: ${eventUrl(lot, cap.secondEventId)}`, {
        for: ['CE-03'],
      });
    },
  },
  {
    flow: '10.4',
    summary: '5 festas aceitas (3 sem nenhuma despesa e 2 com duas despesas lançadas, Transporte R$ 60,00 e Lanche R$ 45,00), 2 despesas da empresa no mês, 1 ação comunitária e o usuário Financeiro do lote.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 15, 5);
      const today = dayPlus(0);
      for (const e of events.slice(3)) {
        await addEventExpense(lot.api, e.id, 60, 'Transporte', today);
        await addEventExpense(lot.api, e.id, 45, 'Lanche', today);
      }
      noteEvents(lot, 'aceita', events, (_, i) => (i < 3 ? 'sem despesa' : 'despesas: Transporte R$ 60,00 e Lanche R$ 45,00'), {
        for: [['CF-01'], ['CE-01'], ['CE-02'], ['CF-02'], ['CE-03']],
      });
      await addCompanyExpense(lot.api, 120, 'Material', today);
      await addCompanyExpense(lot.api, 90, 'Transporte', today);
      lot.note('Despesas da empresa', '2 lançadas hoje: Material R$ 120,00 e Transporte R$ 90,00', { for: ['CF-03', 'CE-04'] });
      const [community] = await communityEvents(lot, 1);
      lot.note('Ação comunitária (sem cobrança)', `festa em ${brDate(community!.eventDate)} · ${eventUrl(lot, community!.eventId)}`, { for: ['CE-05'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
    },
  },
  {
    flow: '10.5',
    summary: '9 festas aceitas: 4 com líder e apoio escalados e sem comissão, 1 com uma comissão paga e uma pendente, 1 com uma comissão pendente, 1 com uma comissão para editar, 1 sem ninguém escalado e 1 com equipe e uma gorjeta de R$ 50,00 ainda não repassada.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 15, 9);
      const staffed = [...events.slice(0, 7), events[8]!];
      const staff = await staffEvents(lot, staffed);
      const lines = new Map(staffed.map((e, i) => [e.id, staff[i]!]));
      // o `staffEvents` escala o colaborador i como líder e o seguinte como apoio, na ordem das festas
      const people = await collaborators(lot);
      const leaderOf = (i: number) => people[staffed.indexOf(events[i]!) % people.length]!;
      const helperOf = (i: number) => people[(staffed.indexOf(events[i]!) + 1) % people.length]!;
      await commission(lot, events[4]!.id, leaderOf(4).id, 150, true);
      await commission(lot, events[4]!.id, helperOf(4).id, 80, false);
      await commission(lot, events[5]!.id, leaderOf(5).id, 120, false);
      await commission(lot, events[6]!.id, helperOf(6).id, 70, false);
      await apiRegisterPayment(lot.api, events[8]!.id, { amount: 50, method: 'Pix', extraKind: 'Tip', entireAmountIsExtra: true, note: 'Gorjeta da massa' });
      const extra = [
        'sem comissão',
        'sem comissão',
        'sem comissão',
        'sem comissão',
        `comissões: ${leaderOf(4).name} R$ 150,00 (paga) e ${helperOf(4).name} R$ 80,00 (pendente)`,
        `comissão pendente: ${leaderOf(5).name} R$ 120,00`,
        `comissão para editar: ${helperOf(6).name} R$ 70,00 (pendente)`,
        'sem ninguém escalado',
        'gorjeta de R$ 50,00 recebida e não repassada',
      ];
      noteEvents(lot, 'aceita', events, (e, i) => `${lines.get(e.id) ?? 'sem equipe'} · ${extra[i]}`, {
        for: [['CF-01'], ['CF-02'], ['CE-06'], ['CE-01', 'CE-02', 'CE-05'], ['CF-03'], ['CF-03'], ['CE-03'], ['CE-04'], ['CF-04']],
      });
    },
  },
  {
    flow: '10.6',
    summary: '8 festas aceitas para a lista "A receber": 3 com parcela única em aberto em meses diferentes, 1 com pagamento parcial, 1 que falta só R$ 250,00, 1 cancelada com saldo, 1 quitada e, na outra empresa da massa, uma festa com saldo; e os acessos ao Portal do lote.',
    run: async (lot) => {
      const open = await acceptedEventsAt(lot, [{ date: dayPlus(20) }, { date: dayPlus(50) }, { date: dayPlus(80) }]);
      for (const e of open) await singleInstallment(lot, e);
      noteEvents(lot, 'parcela única em aberto', open, (e) => `saldo ${money(e.total)}`, { for: [['CF-01', 'CF-02', 'CE-01', 'CE-02'], ['CF-01', 'CF-02'], ['CF-01', 'CF-02']] });
      const [partial, almost, cancelled, settled] = await acceptedEvents(lot, 25, 4);
      const half = Math.round(partial!.total * 50) / 100;
      await apiRegisterPayment(lot.api, partial!.id, { amount: half, method: 'Pix', installmentId: await singleInstallment(lot, partial!) });
      lot.note(`Festa com pagamento parcial: ${partial!.clientName}`, `${brDate(partial!.eventDate)} · pago ${money(half)} de ${money(partial!.total)} · ${eventUrl(lot, partial!.id)}`, { for: ['CF-01'] });
      await apiRegisterPayment(lot.api, almost!.id, { amount: Math.round((almost!.total - 250) * 100) / 100, method: 'Pix', installmentId: await singleInstallment(lot, almost!) });
      lot.note(`Festa que falta R$ 250,00: ${almost!.clientName}`, `${brDate(almost!.eventDate)} · total ${money(almost!.total)} · ${eventUrl(lot, almost!.id)}`, { for: ['CF-03'] });
      await singleInstallment(lot, cancelled!);
      await apiCancelEvent(lot.api, cancelled!.id, 'Cliente desistiu (massa de teste)');
      lot.note(`Festa cancelada com saldo: ${cancelled!.clientName}`, `${brDate(cancelled!.eventDate)} · saldo ${money(cancelled!.total)} · ${eventUrl(lot, cancelled!.id)}`, { for: ['CE-03'] });
      await apiRegisterPayment(lot.api, settled!.id, { amount: settled!.total, method: 'Pix', installmentId: await singleInstallment(lot, settled!) });
      lot.note(`Festa quitada: ${settled!.clientName}`, `${brDate(settled!.eventDate)} · não aparece em "A receber"`, { for: ['CF-01'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-04'] });
      await notePortalUsers(lot, { for: [['CE-05'], [], []] });
    },
  },
];
