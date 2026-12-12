import type { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiCreateCollaborator,
} from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiAssignCollaborator,
  apiCreateBudget,
  apiGetEvent,
  apiIssueEventFormLink,
  apiPatchEvent,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  publicAcceptBody,
} from '../../helpers/api-event-flow';
import { apiCurrentUserName } from '../../helpers/client-messages';
import { displayCode } from '../../helpers/display-code';
import {
  apiAddChecklistTask,
  apiCancelEvent,
  apiEventIdsOfClient,
  apiGetEventHistory,
  apiGetPublicBudgetActivity,
  brDate,
  brl,
  dateInZone,
  expectHistoryLine,
  getEventHistory,
  historyOfType,
  openEventHistoryTab,
  timeInZone,
  timesAroundNow,
  waitForHistoryType,
} from '../../helpers/event-history';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk } from '../../helpers/response';
import {
  loginAsRole,
  loginPortalCollaborator,
  openSessionPage,
  setupAcceptedEvent,
  setupFormalizedContract,
  setupPaidEvent,
} from '../../helpers/setup-flows';

/**
 * Fluxo: fluxos-completos/37 — Histórico do evento: base, contrato e dados do cliente
 * Diagrama: docs/fluxos/negocio-6.12-historico-do-evento.mmd e
 * docs/fluxos/negocio-6.13-historico-do-contrato-e-dados-do-cliente.mmd (o plano é
 * a fonte: PLANO-HISTORICO-DO-EVENTO §3 HE-A, §4 HE-B, §5 HE-C e §8 HE-F)
 *
 * E1: o aceite pelo link cria a festa com a linha do aceite (ator "Cliente", selo
 * "cliente") e a linha fixa "Orçamento criado em" (§3 item 3, decisões 2 e 20).
 * E2: o gestor muda a data e cancela com motivo; a aba mostra a data de/para e o
 * cancelamento com o motivo, com o nome dele.
 * E4: o colaborador confirma pelo Portal e marca uma tarefa; o admin vê as duas
 * ações com o selo "equipe".
 * E5: o cliente vê no link do orçamento aceito o resumo sem nome da equipe; o
 * token de outra empresa não vê nada desta.
 * E6: o líder inicia e conclui a festa pelo Portal e o admin vê as duas linhas
 * com o selo "equipe".
 * E8: contrato enviado pela assinatura digital (fake) e assinado pelo webhook
 * aparece formalizado com o selo "cliente" no evento certo, e em nenhuma outra
 * empresa.
 * E10: a aba de uma festa de outra empresa, aberta pelo endereço, não mostra
 * nenhuma linha (404 `Event.NotFound`, §3 item 4 regra 3), e a propagação de um
 * horário pela série grava "(pela série)" em cada ocorrência (decisão 18).
 * E11: com `events.read` e sem `contracts.read` (perfil Financeiro de verdade),
 * as linhas de contrato vêm com o cadeado, sem o meio, e as de dados do cliente
 * inteiras (§4 item 4, decisão 4).
 * E12: o link do formulário com o nome do gestor, o formulário preenchido e o
 * endereço corrigido no aceite (só bairro e cidade) com o selo "cliente", sem
 * nenhum dado do formulário (§4 item 3).
 */

const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function dayOfWeekName(iso: string): string {
  return DAY_NAMES[new Date(`${iso}T12:00:00Z`).getUTCDay()]!;
}

async function eventTimezone(api: APIRequestContext, eventId: string): Promise<string> {
  const ev = (await apiGetEvent(api, eventId)) as unknown as { timezone?: string };
  return ev.timezone ?? 'America/Sao_Paulo';
}

test.describe('Fluxo completo 37 — Histórico do evento: base, contrato e dados do cliente', () => {
  // Pré-condição por API + tela: o padrão de 60 s não cabia no modo leve.
  test.describe.configure({ timeout: 180_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E1: the client accepts the budget by the link and the party is born with the acceptance line by "Cliente" with the "cliente" badge and the "Orçamento criado em" line', async ({
    authApi,
    authPage,
  }) => {
    const { eventId, orcamentoId } = await setupAcceptedEvent(authApi);

    const history = await apiGetEventHistory(authApi, eventId);
    const created = history.items.find((i) => i.type === 'event.created_from_budget');
    expect(created, 'linha da criação pelo aceite').toBeTruthy();
    expect(created!.actorKind).toBe('Client');
    expect(created!.actorName).toBe('Cliente');
    expect(history.budgetCreatedAt, 'a data do orçamento vem do Budgets (decisão 2)').toBeTruthy();

    const tz = await eventTimezone(authApi, eventId);
    await openEventHistoryTab(authPage, eventId);
    await expect(authPage.getByTestId('history-tab-budget-created')).toContainText(
      `Orçamento criado em ${dateInZone(history.budgetCreatedAt!, tz)}`,
    );
    const entry = await expectHistoryLine(authPage, {
      phrase: `Evento criado pelo aceite do orçamento #${displayCode(orcamentoId).toUpperCase()}`,
      actor: 'Cliente',
      badge: 'cliente',
    });
    await expect(entry.getByTestId('history-tab-entry-time')).toHaveText(timeInZone(created!.occurredAt, tz));
    await expect(entry.locator('xpath=ancestor::li[1]').getByTestId('history-tab-day-label').first()).toHaveText(
      /Hoje/,
    );
  });

  test('@flow E2: the manager changes the date and cancels; the tab shows the date from/to and the cancellation with the reason, with his name', async ({
    authApi,
    authPage,
  }) => {
    const from = tenantDayPlus(30);
    const to = tenantDayPlus(31);
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: from } });
    await apiPatchEvent(authApi, eventId, { eventDate: to });
    await apiCancelEvent(authApi, eventId, 'Cliente desistiu');
    const owner = await apiCurrentUserName(authApi);

    await openEventHistoryTab(authPage, eventId);
    await expectHistoryLine(authPage, {
      phrase: `Data da festa alterada de ${brDate(from)} para ${brDate(to)}`,
      actor: owner,
      badge: null,
    });
    await expectHistoryLine(authPage, { phrase: 'Evento cancelado. Motivo: Cliente desistiu', actor: owner, badge: null });
  });

  test('@flow E4: the collaborator confirms by the Portal and checks a task; the admin sees both actions with the "equipe" badge', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(5) } });
    const name = `Carla Portal ${uniqueSuffix()}`;
    const collaborator = await apiCreateCollaborator(authApi, { name });
    await apiAssignCollaborator(authApi, eventId, collaborator.id, { isLeader: true });
    const task = await apiAddChecklistTask(authApi, eventId, `Separar o material ${uniqueSuffix()}`);

    const portal = await loginPortalCollaborator(tenant.tenantId, collaborator.id);
    try {
      await assertOk(await portal.api.post(`/api/portal/my-events/${eventId}/confirm`), 'POST portal confirm');
      await assertOk(
        await portal.api.post(`/api/portal/my-events/${eventId}/tasks/${task.id}/check`),
        'POST portal task check',
      );
    } finally {
      await portal.api.dispose();
    }

    await openEventHistoryTab(authPage, eventId);
    await expectHistoryLine(authPage, {
      phrase: `Escala de ${name} confirmada pelo Portal`,
      actor: name,
      badge: 'equipe',
    });
    await expectHistoryLine(authPage, {
      phrase: `Tarefa “${task.title}” marcada como feita`,
      actor: name,
      badge: 'equipe',
    });
  });

  test('@flow E6: the leader starts and completes the party by the Portal; the admin sees both lines with the "equipe" badge', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { eventId } = await setupAcceptedEvent(authApi, {
      budget: { eventDate: tenantDayPlus(0), ...timesAroundNow() },
    });
    const name = `Lider Portal ${uniqueSuffix()}`;
    const collaborator = await apiCreateCollaborator(authApi, { name });
    await apiAssignCollaborator(authApi, eventId, collaborator.id, { isLeader: true });

    const portal = await loginPortalCollaborator(tenant.tenantId, collaborator.id);
    try {
      await assertOk(await portal.api.post(`/api/portal/my-events/${eventId}/confirm`), 'POST portal confirm');
      await assertOk(await portal.api.post(`/api/portal/my-events/${eventId}/start`), 'POST portal start');
      await assertOk(await portal.api.post(`/api/portal/my-events/${eventId}/finish`), 'POST portal finish');
    } finally {
      await portal.api.dispose();
    }

    await openEventHistoryTab(authPage, eventId);
    await expectHistoryLine(authPage, { phrase: 'Festa iniciada pelo Portal', actor: name, badge: 'equipe' });
    await expectHistoryLine(authPage, { phrase: 'Festa concluída pelo Portal', actor: name, badge: 'equipe' });
  });

  test('@flow E5: the client sees on the accepted budget link the summary without the team names; the token of another company sees nothing of this one', async ({
    authApi,
    tenant,
    browser,
  }) => {
    const paid = await setupPaidEvent(authApi);
    const name = `Bruna Segredo ${uniqueSuffix()}`;
    const collaborator = await apiCreateCollaborator(authApi, { name });
    await apiAssignCollaborator(authApi, paid.eventId, collaborator.id);
    const portal = await loginPortalCollaborator(tenant.tenantId, collaborator.id);
    try {
      await assertOk(await portal.api.post(`/api/portal/my-events/${paid.eventId}/confirm`), 'POST portal confirm');
    } finally {
      await portal.api.dispose();
    }
    const owner = await apiCurrentUserName(authApi);

    const publicApi = await createPublicApiContext();
    try {
      const items = await apiGetPublicBudgetActivity(publicApi, paid.publicToken);
      const types = items.map((i) => i.type);
      expect(types).toContain('event.created_from_budget');
      expect(types).toContain('payments.entry.registered');
      expect(types).toContain('team.collaborator.confirmed');
      const raw = JSON.stringify(items);
      expect(raw, 'nome do recreador nunca vai ao cliente').not.toContain(name);
      expect(raw, 'nome do gestor nunca vai ao cliente').not.toContain(owner);
      expect(raw, 'a forma de pagamento nunca vai ao cliente').not.toContain('Pix');
      expect(raw, 'sem ator nem correlação').not.toMatch(/actorName|actorId|correlationId/);
    } finally {
      await publicApi.dispose();
    }

    const anonymous = await browser.newContext({ baseURL: FRONT_URL, ignoreHTTPSErrors: true });
    try {
      const page = await anonymous.newPage();
      await page.goto(`/budgets/${paid.publicToken}`);
      const block = page.getByTestId('public-budget-party-updates');
      await expect(block).toBeVisible({ timeout: 30_000 });
      await expect(block).toContainText('Acompanhe seu evento');
      const phrases = block.getByTestId('party-updates-item-phrase');
      await expect(phrases.filter({ hasText: 'Mais uma pessoa da equipe confirmada' })).toHaveCount(1);
      await expect(phrases.filter({ hasText: `Pagamento de ${brl(paid.total)} recebido` })).toHaveCount(1);
      await expect(phrases.filter({ hasText: 'Proposta aceita' })).toHaveCount(1);
      await expect(block).not.toContainText(name);
      await expect(block).not.toContainText('Pix');
    } finally {
      await anonymous.close();
    }

    // O token da outra empresa só lê a festa dela: nem o pagamento nem a equipe desta.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    const publicB = await createPublicApiContext();
    try {
      const b = await setupAcceptedEvent(otherApi);
      const itemsB = await apiGetPublicBudgetActivity(publicB, b.publicToken);
      expect(itemsB.map((i) => i.type)).toEqual(['event.created_from_budget']);
      expect(JSON.stringify(itemsB)).not.toContain(name);
    } finally {
      await publicB.dispose();
      await otherApi.dispose();
    }
  });

  test('@flow E8: the contract sent by the digital signature (fake) and signed by the webhook is formalized with the "cliente" badge on the right event, and on no event of another company', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { eventId } = await setupFormalizedContract(authApi, tenant.tenantId);
    const formalized = await waitForHistoryType(authApi, eventId, 'contract.formalized');
    expect(formalized.actorKind).toBe('Client');
    expect(formalized.params?.['method']).toBe('DigitalSignatureProvider');
    const [sent] = await historyOfType(authApi, eventId, 'contract.sent');
    expect(sent, 'envio pela assinatura digital').toBeTruthy();
    expect(sent!.actorKind).toBe('User');
    expect(sent!.params?.['method']).toBe('digital_signature');
    const owner = await apiCurrentUserName(authApi);

    await openEventHistoryTab(authPage, eventId);
    await expectHistoryLine(authPage, { phrase: 'Contrato enviado para assinatura digital', actor: owner, badge: null });
    await expectHistoryLine(authPage, {
      phrase: 'Contrato formalizado por assinatura digital',
      actor: 'Cliente',
      badge: 'cliente',
    });

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const b = await setupAcceptedEvent(otherApi);
      const historyB = await apiGetEventHistory(otherApi, b.eventId);
      expect(
        historyB.items.filter((i) => i.type.startsWith('contract.')),
        'nenhuma linha de contrato na festa da outra empresa',
      ).toHaveLength(0);
      const crossed = await getEventHistory(otherApi, eventId);
      expect(crossed.status()).toBe(404);
      expect(await apiErrorCodes(crossed)).toContain('Event.NotFound');
    } finally {
      await otherApi.dispose();
    }
  });

  test('@flow E10: the history of a party of another company opened by the address shows no line (404 Event.NotFound), and propagating a start time through the series records "(pela série)" on each occurrence', async ({
    authApi,
    authPage,
    browser,
  }) => {
    // Outra empresa pelo endereço.
    const { eventId } = await setupAcceptedEvent(authApi);
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const crossed = await getEventHistory(otherApi, eventId);
      expect(crossed.status()).toBe(404);
      expect(await apiErrorCodes(crossed)).toContain('Event.NotFound');
      const body = (await crossed.json()) as { data?: unknown };
      expect(body.data ?? null, 'nenhuma linha no corpo do 404').toBeNull();

      await apiCompleteOnboarding(otherApi);
      const session = await openSessionPage(browser, other);
      try {
        await session.page.goto(`/app/events/${eventId}?tab=history`);
        await expect(session.page.getByTestId('event-detail-error')).toContainText('Evento não encontrado', {
          timeout: 30_000,
        });
        await expect(session.page.getByRole('tab', { name: 'Histórico', exact: true })).toHaveCount(0);
        await expect(session.page.getByTestId('history-tab')).toHaveCount(0);
      } finally {
        await session.context.close();
      }
    } finally {
      await otherApi.dispose();
    }

    // Série semanal de 3 festas; o horário novo propagado da primeira para as próximas.
    const client = await apiCreateClient(authApi);
    const anchor = tenantDayPlus(35);
    await setupAcceptedEvent(authApi, {
      clientId: client.id,
      budget: {
        eventDate: anchor,
        startTime: '15:00',
        endTime: '19:00',
        recurrence: { daysOfWeek: [dayOfWeekName(anchor)], occurrenceCount: 3 },
      },
    });
    const occurrences = await apiEventIdsOfClient(authApi, client.id);
    expect(occurrences, 'as 3 ocorrências da série').toHaveLength(3);
    await assertOk(
      await authApi.post(`/api/events/${occurrences[0]!.id}/propagate`, {
        data: { scope: 'ThisAndFuture', startTime: '16:00:00' },
      }),
      'POST /api/events/{id}/propagate',
    );

    for (const occurrence of occurrences) {
      const lines = (await historyOfType(authApi, occurrence.id, 'event.schedule.changed')).filter(
        (i) => i.params?.['field'] === 'startTime',
      );
      expect(lines, `uma linha do horário na ocorrência ${occurrence.eventDate}`).toHaveLength(1);
      expect(lines[0]!.params?.['viaSeries'], 'marcada como feita pela série').toBe(true);
    }

    const owner = await apiCurrentUserName(authApi);
    await openEventHistoryTab(authPage, occurrences[1]!.id);
    await expectHistoryLine(authPage, {
      phrase: 'Horário de início alterado de 15:00 para 16:00 (pela série)',
      actor: owner,
      badge: null,
    });
  });

  test('@flow E11: the Financial profile (events.read without contracts.read) sees the contract lines with the lock, without the method, and the client data lines whole', async ({
    authApi,
    tenant,
    browser,
  }) => {
    const { eventId } = await setupFormalizedContract(authApi, tenant.tenantId);
    await waitForHistoryType(authApi, eventId, 'contract.formalized');
    await apiIssueEventFormLink(authApi, eventId);
    const owner = await apiCurrentUserName(authApi);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    try {
      const history = await apiGetEventHistory(financial.api, eventId);
      const contractLines = history.items.filter((i) => i.type.startsWith('contract.'));
      expect(contractLines.length, 'linhas de contrato visíveis como fato').toBeGreaterThanOrEqual(3);
      for (const line of contractLines) {
        expect(line.paramsHidden, `${line.type} com o valor oculto`).toBe(true);
        expect(line.params).toBeNull();
      }
      const link = history.items.find((i) => i.type === 'client_data.form_link_issued');
      expect(link, 'link do formulário').toBeTruthy();
      expect(link!.paramsHidden, 'dados do cliente espelham events.read').toBe(false);
      expect(history.hiddenCategories ?? []).toContain('Contract');
      expect(history.hiddenCategories ?? []).not.toContain('ClientData');

      const session = await openSessionPage(browser, financial.tokens);
      try {
        const page = session.page;
        await openEventHistoryTab(page, eventId);
        await expectHistoryLine(page, { phrase: 'Contrato formalizado', actor: 'Cliente', badge: 'cliente', hidden: true });
        await expectHistoryLine(page, { phrase: 'Contrato enviado', actor: owner, badge: null, hidden: true });
        await expectHistoryLine(page, { phrase: 'Contrato criado', actor: owner, badge: null, hidden: true });
        await expectHistoryLine(page, {
          phrase: 'Link do formulário do cliente gerado',
          actor: owner,
          badge: null,
          hidden: false,
        });
        await expect(page.getByTestId('history-tab-filter-hidden-Contract')).toBeVisible();
        await expect(page.getByTestId('history-tab-filter-hidden-ClientData')).toHaveCount(0);
      } finally {
        await session.context.close();
      }
    } finally {
      await financial.api.dispose();
    }
  });

  test('@flow E12: the form link with the manager name, the form filled by the client and the residence corrected at the acceptance (only neighborhood and city) with the "cliente" badge, without any form data', async ({
    authApi,
    authPage,
  }) => {
    // O cadastro tem a residência em Centro, Curitiba (`fakeAddress`).
    const client = await apiCreateClient(authApi);
    const activity = await apiCreateActivity(authApi);
    const budget = await apiCreateBudget(authApi, {
      clientId: client.id,
      activityIds: [activity.id],
      eventDate: tenantDayPlus(25),
    });
    const sent = await apiSendBudget(authApi, budget.id);
    const street = `Rua Sergipe Segredo ${uniqueSuffix()}`;
    const publicApi = await createPublicApiContext();
    let eventId: string;
    try {
      const accepted = await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(sent.publicUrl), {
        ...publicAcceptBody(),
        clientAddress: {
          zipCode: '86010-000',
          street,
          number: '987',
          complement: null,
          neighborhood: 'Batel',
          city: 'Londrina',
          state: 'PR',
        },
      });
      eventId = accepted.eventId;
    } finally {
      await publicApi.dispose();
    }

    const link = await apiIssueEventFormLink(authApi, eventId);
    const secretChild = `Theo Segredo ${uniqueSuffix()}`;
    const secretRestriction = `Alergia secreta ${uniqueSuffix()}`;
    const formApi = await createPublicApiContext();
    try {
      await assertOk(
        await formApi.put(`/api/public/events/${link.token}/form`, {
          data: {
            birthdayChildName: secretChild,
            restrictions: secretRestriction,
            eventTheme: 'Circo',
            isConfirmed: true,
          },
        }),
        'PUT /api/public/events/{token}/form',
      );
    } finally {
      await formApi.dispose();
    }

    const filled = await waitForHistoryType(authApi, eventId, 'client_data.form_filled');
    expect(filled.actorKind).toBe('Client');
    const raw = JSON.stringify((await apiGetEventHistory(authApi, eventId)).items);
    expect(raw, 'nenhum dado do formulário na trilha').not.toContain(secretChild);
    expect(raw).not.toContain(secretRestriction);
    expect(raw, 'a correção leva só bairro e cidade').not.toContain(street);
    expect(raw).not.toContain('86010');
    const owner = await apiCurrentUserName(authApi);

    await openEventHistoryTab(authPage, eventId);
    await expectHistoryLine(authPage, { phrase: 'Link do formulário do cliente gerado', actor: owner, badge: null });
    await expectHistoryLine(authPage, { phrase: 'Formulário do cliente preenchido', actor: 'Cliente', badge: 'cliente' });
    await expectHistoryLine(authPage, {
      phrase: 'Endereço corrigido no aceite de Centro, Curitiba para Batel, Londrina',
      actor: 'Cliente',
      badge: 'cliente',
    });
    const tab = authPage.getByTestId('history-tab');
    await expect(tab).not.toContainText(secretChild);
    await expect(tab).not.toContainText(secretRestriction);
    await expect(tab).not.toContainText(street);
  });
});
