import type { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateCollaborator } from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiConfirmCollaborator,
  apiCreatePaymentPlan,
  apiGetPaymentSummary,
  apiRegisterPayment,
  apiReversePaymentEntry,
} from '../../helpers/api-event-flow';
import { apiCurrentUserName } from '../../helpers/client-messages';
import {
  enableFeatureFlagDirect,
  expireCollaboratorConfirmationDeadlineDirect,
  forceFeatureFlagOffDirect,
  seedWhatsappChannelDirect,
  setInstallmentDueDateDirect,
} from '../../helpers/db-helper';
import { apiReviewEventInfo } from '../../helpers/event-info-review';
import {
  apiAddChecklistTask,
  apiEnableCollaboratorAssistant,
  apiGetEventHistory,
  brl,
  expectHistoryLine,
  getEventHistory,
  historyEntry,
  historyOfType,
  openEventHistoryTab,
  timesAroundNow,
  waitForHistoryType,
} from '../../helpers/event-history';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import {
  TRIGGER_TIMEOUT,
  apiTriggerDailyJob,
  setupConfirmedPortalCollaborator,
  tenantDayPlus,
  uniqueSuffix,
} from '../../helpers/rain-plan';
import {
  apiGetConsumptionReview,
  apiGetEventChecklist,
  completeEventWithMaterialLoss,
  confirmConsumptionReview,
  setupReusableMaterialActivity,
} from '../../helpers/rental-preparation';
import { assertOk, readJson } from '../../helpers/response';
import {
  loginAsRole,
  loginPortalCollaborator,
  openSessionPage,
  setupAcceptedEvent,
  setupPaidEvent,
} from '../../helpers/setup-flows';
import { uniqueMobilePhone } from '../../helpers/test-data';
import { enableWhatsAppFeaturesDirect, fakeTextsTo, receiveInbound } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: fluxos-completos/37 — Histórico do evento: equipe, checklist, financeiro e execução
 * Diagrama: docs/fluxos/negocio-6.14-historico-da-equipe-e-checklist.mmd,
 * docs/fluxos/negocio-6.15-historico-do-financeiro.mmd e
 * docs/fluxos/negocio-6.16-historico-dos-materiais-e-da-execucao.mmd (o plano é a
 * fonte: PLANO-HISTORICO-DO-EVENTO §5 HE-C e §6 HE-D)
 *
 * E14: o recreador confirma e confere a festa pelo Portal, outro recusa pelo
 * WhatsApp (fake) com motivo; cada linha com o nome do recreador, o selo "equipe"
 * e o canal; o gestor que confirma por alguém aparece com o próprio nome, sem selo
 * (§5 R3; 6.14 CF-21, CF-22 e CF-31).
 * E15: a confirmação automática pelo prazo vencido em duas empresas grava cada
 * linha só no histórico da própria empresa, com "Sistema" e "automaticamente"
 * (§5 R3; 6.14 CE-21).
 * E16: o usuário do Portal pede o histórico pela rota do admin e recebe 403; o
 * gestor de outra empresa marca a tarefa da festa e recebe 404, sem linha nas
 * duas (6.14 CE-19 e CE-20).
 * E18: Pix registrado e estornado com motivo, e a parcela vencida ontem pelo ciclo
 * diário: valor e forma, estorno com o motivo e "Parcela N venceu" com "Sistema"
 * e o selo "automático", uma vez só (§6 item 1, R2; 6.15 CF-32, CF-35 e CF-36).
 * E19: permissão espelho com o usuário de verdade: o Financeiro (sem
 * `events.feedbackread`) vê a avaliação sem a nota e o chip "Como foi a festa" com
 * o cadeado, que continua filtrando; sem `feature_stock`, o Dono vê a conferência
 * e o chip "Materiais" com o cadeado (§6 item 10, R4; 6.15 CE-26, 6.16 CF-48 e
 * CE-27). Cobre também o E3 (nenhum perfil interno fica sem `eventpayments.read`).
 * E20: o ciclo diário com parcelas vencidas ontem em duas empresas grava cada
 * "Parcela … venceu" só na festa da própria empresa (§6 item 1, R3; 6.15 CE-28).
 * E21: check-in pelo WhatsApp (fake), check-out e conferência pelo Portal, e a
 * confirmação com a perda cobrada pelo gestor (§6 itens 5 e 7; 6.16 CF-42 e CF-44).
 */

/** Parcela única vencida ONTEM no calendário do tenant: o primeiro dia de atraso. */
async function setupPartyOverdueYesterday(api: APIRequestContext): Promise<{ eventId: string; amount: number }> {
  const { eventId } = await setupAcceptedEvent(api, { budget: { eventDate: tenantDayPlus(20) } });
  const { eventTotal } = await apiGetPaymentSummary(api, eventId);
  // Nasce no futuro (`Pending`) e o vencimento volta para ontem: ver `setInstallmentDueDateDirect`.
  const plan = await apiCreatePaymentPlan(api, eventId, [
    { order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate: tenantDayPlus(5) },
  ]);
  setInstallmentDueDateDirect(plan.installments[0]!.id, tenantDayPlus(-1));
  return { eventId, amount: eventTotal };
}

/** Festa com um recreador escalado e o prazo de confirmação dele já vencido. */
async function setupExpiredEscalation(api: APIRequestContext, name: string): Promise<{ eventId: string }> {
  const { eventId } = await setupAcceptedEvent(api, { budget: { eventDate: tenantDayPlus(10) } });
  const collaborator = await apiCreateCollaborator(api, { name });
  await apiAssignCollaborator(api, eventId, collaborator.id);
  expireCollaboratorConfirmationDeadlineDirect(eventId, collaborator.id);
  return { eventId };
}

test.describe('Fluxo completo 37 — Histórico do evento: equipe, checklist, financeiro e execução', () => {
  // Pré-condição por API + tela: o padrão de 60 s não cabia no modo leve.
  test.describe.configure({ timeout: 180_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E14: Portal confirmation and review, WhatsApp decline with reason, each with the collaborator name, the "equipe" badge and the channel; the manager confirming for someone shows his own name without badge', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(240_000);
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    const phoneNumberId = seedWhatsappChannelDirect(tenant.tenantId);
    await apiEnableCollaboratorAssistant(authApi);

    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(3) } });
    const portalName = `Carla Portal ${uniqueSuffix()}`;
    const whatsName = `Bruno Zap ${uniqueSuffix()}`;
    const managedName = `Dani Gestor ${uniqueSuffix()}`;
    const phone = `+55${uniqueMobilePhone()}`;
    const portalCollaborator = await apiCreateCollaborator(authApi, { name: portalName });
    const whatsCollaborator = await apiCreateCollaborator(authApi, { name: whatsName, phone });
    const managedCollaborator = await apiCreateCollaborator(authApi, { name: managedName });
    await apiAssignCollaborator(authApi, eventId, portalCollaborator.id, { isLeader: true });
    await apiAssignCollaborator(authApi, eventId, whatsCollaborator.id);
    await apiAssignCollaborator(authApi, eventId, managedCollaborator.id);

    // Portal: confirma e confere a festa.
    const portal = await loginPortalCollaborator(tenant.tenantId, portalCollaborator.id);
    try {
      await assertOk(await portal.api.post(`/api/portal/my-events/${eventId}/confirm`), 'POST portal confirm');
      await apiReviewEventInfo(portal.api, eventId);
    } finally {
      await portal.api.dispose();
    }

    // WhatsApp (fake): o recreador recusa com o motivo, pelo assistente.
    const reason = 'vou estar viajando';
    const since = new Date().toISOString();
    await receiveInbound(phoneNumberId, phone, `recusar ${reason}`);
    await expect
      .poll(async () => (await fakeTextsTo(phone, since)).join('\n'), {
        timeout: 30_000,
        message: 'resposta do assistente à recusa',
      })
      .not.toBe('');
    const reply = (await fakeTextsTo(phone, since)).join('\n');
    if (!reply.includes('Recusa registrada')) {
      // Modo que pede confirmação antes da escrita: o "sim" a executa.
      await receiveInbound(phoneNumberId, phone, 'sim');
    }
    const declined = await waitForHistoryType(authApi, eventId, 'team.collaborator.declined');
    expect(declined.actorKind).toBe('Collaborator');
    expect(declined.params?.['via']).toBe('whatsapp');

    // O gestor confirma em nome de outro recreador.
    await apiConfirmCollaborator(authApi, eventId, managedCollaborator.id);
    const owner = await apiCurrentUserName(authApi);

    await openEventHistoryTab(authPage, eventId);
    await expectHistoryLine(authPage, {
      phrase: `Escala de ${portalName} confirmada pelo Portal`,
      actor: portalName,
      badge: 'equipe',
    });
    await expectHistoryLine(authPage, { phrase: `${portalName} conferiu a festa`, actor: portalName, badge: 'equipe' });
    await expectHistoryLine(authPage, {
      phrase: `Escala de ${whatsName} recusada pelo WhatsApp. Motivo: ${reason}`,
      actor: whatsName,
      badge: 'equipe',
    });
    await expectHistoryLine(authPage, { phrase: `Escala de ${managedName} confirmada`, actor: owner, badge: null });
  });

  test('@flow E15: the automatic confirmation by the expired deadline in two companies records each line only in the own company history, by "Sistema" and "automaticamente"', async ({
    authApi,
    authPage,
  }) => {
    const nameA = `Recreador A ${uniqueSuffix()}`;
    const nameB = `Recreador B ${uniqueSuffix()}`;
    const partyA = await setupExpiredEscalation(authApi, nameA);
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const partyB = await setupExpiredEscalation(otherApi, nameB);

      await assertOk(await authApi.post('/api/events/collaborators/auto-confirm'), 'POST auto-confirm (A)');
      const autoA = await historyOfType(authApi, partyA.eventId, 'team.collaborator.confirmed');
      expect(autoA, 'a confirmação automática na festa da A').toHaveLength(1);
      expect(autoA[0]!.actorKind).toBe('System');
      expect(autoA[0]!.params?.['auto']).toBe(true);
      expect(autoA[0]!.params?.['collaboratorName']).toBe(nameA);
      expect(
        await historyOfType(otherApi, partyB.eventId, 'team.collaborator.confirmed'),
        'a rodada da A não grava na festa da B',
      ).toHaveLength(0);

      await assertOk(await otherApi.post('/api/events/collaborators/auto-confirm'), 'POST auto-confirm (B)');
      const autoB = await historyOfType(otherApi, partyB.eventId, 'team.collaborator.confirmed');
      expect(autoB).toHaveLength(1);
      expect(autoB[0]!.params?.['collaboratorName']).toBe(nameB);
      expect(await historyOfType(authApi, partyA.eventId, 'team.collaborator.confirmed'), 'a A segue com uma linha só').toHaveLength(1);
      expect(JSON.stringify((await apiGetEventHistory(authApi, partyA.eventId)).items)).not.toContain(nameB);
    } finally {
      await otherApi.dispose();
    }

    await openEventHistoryTab(authPage, partyA.eventId);
    await expectHistoryLine(authPage, {
      phrase: `Escala de ${nameA} confirmada automaticamente`,
      actor: 'Sistema',
      badge: 'automático',
    });
  });

  test('@flow E16: the Portal user asking the history of a party of its own company by the admin route gets 403, and the manager of another company checking the task of the party gets 404, with no line on either', async ({
    authApi,
    tenant,
  }) => {
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(6) } });
    const task = await apiAddChecklistTask(authApi, eventId, `Conferir o bolo ${uniqueSuffix()}`);
    const collaborator = await apiCreateCollaborator(authApi);
    await apiAssignCollaborator(authApi, eventId, collaborator.id);

    const portal = await loginPortalCollaborator(tenant.tenantId, collaborator.id);
    try {
      const res = await getEventHistory(portal.api, eventId);
      expect(res.status(), 'Portal na rota do admin').toBe(403);
    } finally {
      await portal.api.dispose();
    }

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const b = await setupAcceptedEvent(otherApi);
      const direct = await otherApi.post(`/api/events/${eventId}/checklist/${task.id}/check`);
      expect(direct.status(), 'tarefa da A pela festa da A').toBe(404);
      const viaOwnEvent = await otherApi.post(`/api/events/${b.eventId}/checklist/${task.id}/check`);
      expect(viaOwnEvent.status(), 'tarefa da A pela festa da B').toBe(404);

      expect(await historyOfType(authApi, eventId, 'checklist.item.checked'), 'nada na festa da A').toHaveLength(0);
      expect(await historyOfType(otherApi, b.eventId, 'checklist.item.checked'), 'nada na festa da B').toHaveLength(0);
      const item = (await apiGetEventChecklist(authApi, eventId)).find((i) => i.id === task.id);
      expect(item?.isDone, 'a tarefa da A continua em aberto').toBe(false);
    } finally {
      await otherApi.dispose();
    }
  });

  test('@flow E18: money end to end: Pix registered and reversed with reason, and the installment due yesterday through the daily cycle, once', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(2 * TRIGGER_TIMEOUT + 180_000);
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(20) } });
    const { eventTotal } = await apiGetPaymentSummary(authApi, eventId);
    const first = Math.round((eventTotal / 2) * 100) / 100;
    const second = Math.round((eventTotal - first) * 100) / 100;
    // As parcelas nascem no futuro (`Pending`); pagamento e estorno recalculam o
    // plano, então os vencimentos voltam para o passado só depois deles
    // (`setInstallmentDueDateDirect`).
    const plan = await apiCreatePaymentPlan(authApi, eventId, [
      { order: 1, label: 'Entrada', expectedAmount: first, dueDate: tenantDayPlus(5) },
      { order: 2, label: 'Saldo', expectedAmount: second, dueDate: tenantDayPlus(10) },
    ]);
    const entrada = plan.installments.find((i) => i.order === 1)!;
    const saldo = plan.installments.find((i) => i.order === 2)!;
    const payment = await apiRegisterPayment(authApi, eventId, {
      amount: 100,
      method: 'Pix',
      installmentId: entrada.id,
    });
    await apiReversePaymentEntry(authApi, eventId, payment.entries[0]!.id, 'Pix devolvido ao cliente');
    setInstallmentDueDateDirect(entrada.id, tenantDayPlus(-5));
    setInstallmentDueDateDirect(saldo.id, tenantDayPlus(-1));

    // Dois disparos do ciclo diário no mesmo dia: uma linha só.
    await apiTriggerDailyJob(authApi);
    await apiTriggerDailyJob(authApi);
    const overdue = await historyOfType(authApi, eventId, 'payments.installment.overdue');
    expect(overdue, 'a parcela que venceu ontem, uma vez; a de 5 dias atrás não ganha linha').toHaveLength(1);
    expect(overdue[0]!.actorKind).toBe('System');
    expect(Number(overdue[0]!.params?.['order'])).toBe(2);
    const owner = await apiCurrentUserName(authApi);

    await openEventHistoryTab(authPage, eventId);
    // Rótulo da forma pelo `PAYMENT_METHOD_LABELS` do front ("PIX"; 6.15 CF-32).
    await expectHistoryLine(authPage, { phrase: `Pagamento de ${brl(100)} registrado (PIX)`, actor: owner, badge: null });
    await expectHistoryLine(authPage, {
      phrase: `Pagamento de ${brl(100)} estornado. Motivo: Pix devolvido ao cliente`,
      actor: owner,
      badge: null,
    });
    await expectHistoryLine(authPage, {
      phrase: `Parcela 2 venceu (${brl(second)})`,
      actor: 'Sistema',
      badge: 'automático',
    });
    await expect(historyEntry(authPage, /^Parcela \d+ venceu/)).toHaveCount(1);
  });

  test('@flow E19: mirror permission with the real user: the Financial sees the collaborator feedback without the rating and the "Como foi a festa" chip with the lock, which still filters; without feature_stock the Owner sees the conference and the "Materiais" chip with the lock', async ({
    authApi,
    authPage,
    tenant,
    browser,
  }) => {
    test.setTimeout(240_000);
    // O estoque antes de qualquer outra chamada da empresa: ligado por SQL, só
    // vale se o cache de entitlements (PLANO-PERFORMANCE §3) ainda não a leu.
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    // Avaliação do recreador pelo Portal, com nota.
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(4) } });
    const { portal } = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId);
    try {
      await assertOk(
        await portal.api.post(`/api/portal/my-events/${eventId}/feedback`, {
          data: { rating: 4, text: 'Festa animada, criançada participou (E2E)' },
        }),
        'POST portal feedback',
      );
    } finally {
      await portal.api.dispose();
    }
    const [ownerView] = await historyOfType(authApi, eventId, 'feedback.collaborator.submitted');
    expect(Number(ownerView?.params?.['rating']), 'o Dono vê a nota').toBe(4);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    try {
      const history = await apiGetEventHistory(financial.api, eventId);
      const feedback = history.items.find((i) => i.type === 'feedback.collaborator.submitted');
      expect(feedback?.paramsHidden, 'sem events.feedbackread: o fato sem a nota').toBe(true);
      expect(feedback?.params).toBeNull();
      expect(history.hiddenCategories ?? []).toContain('Feedback');
      expect(history.hiddenCategories ?? [], 'todo perfil interno vê pagamentos (E3)').not.toContain('Payments');

      const session = await openSessionPage(browser, financial.tokens);
      try {
        const page = session.page;
        await openEventHistoryTab(page, eventId);
        await expectHistoryLine(page, {
          phrase: 'Avaliação da festa enviada',
          actor: (feedback?.actorName ?? '') as string,
          badge: 'equipe',
          hidden: true,
        });
        await expect(page.getByTestId('history-tab-filter-hidden-Feedback')).toBeVisible();
        await page.getByTestId('history-tab-filter-category-Feedback').click();
        await expect(page.getByTestId('history-tab-entry-phrase')).toHaveCount(1, { timeout: 20_000 });
        await expect(page.getByTestId('history-tab-entry-phrase')).toHaveText('Avaliação da festa enviada');
      } finally {
        await session.context.close();
      }
    } finally {
      await financial.api.dispose();
    }

    // Empresa sem o estoque: a conferência de materiais com o cadeado, mesmo para o Dono.
    const material = await setupReusableMaterialActivity(authApi, { unitCost: 25 });
    const stockParty = await setupPaidEvent(authApi, {
      activityIds: [material.activityId],
      budget: { eventDate: tenantDayPlus(20) },
    });
    await completeEventWithMaterialLoss(authApi, tenant.tenantId, stockParty.eventId, {
      productId: material.productId,
      extra: 1,
    });
    await waitForHistoryType(authApi, stockParty.eventId, 'materials.conference.submitted');
    // A ativação desligada vai por SQL e o plano do signup é regravado pelo
    // painel, nesta ordem: a empresa já foi lida, e só a gravação do back
    // invalida o cache de entitlements (PLANO-PERFORMANCE §3), levando junto a
    // ativação desligada.
    forceFeatureFlagOffDirect(tenant.tenantId, 'feature_stock');
    await apiChangeTenantPlanBySuperAdmin(tenant.tenantId, 'plan_professional');

    const withoutStock = await apiGetEventHistory(authApi, stockParty.eventId);
    expect(withoutStock.hiddenCategories ?? [], 'R4: sem o add-on, mesmo com stock.read').toContain('Materials');
    const conference = withoutStock.items.find((i) => i.type === 'materials.conference.submitted');
    expect(conference?.paramsHidden).toBe(true);

    await openEventHistoryTab(authPage, stockParty.eventId);
    await expectHistoryLine(authPage, {
      phrase: 'Conferência de materiais enviada',
      actor: conference!.actorName,
      badge: 'equipe',
      hidden: true,
    });
    await expect(authPage.getByTestId('history-tab-filter-hidden-Materials')).toBeVisible();
    await authPage.getByTestId('history-tab-filter-category-Materials').click();
    await expect(historyEntry(authPage, 'Conferência de materiais enviada')).toBeVisible({ timeout: 20_000 });
  });

  test('@flow E20: the daily cycle with installments due yesterday in two companies records each "Parcela … venceu" only on the party of the own company', async ({
    authApi,
  }) => {
    test.setTimeout(2 * TRIGGER_TIMEOUT + 180_000);
    const partyA = await setupPartyOverdueYesterday(authApi);
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const partyB = await setupPartyOverdueYesterday(otherApi);

      await apiTriggerDailyJob(authApi);
      const overdueA = await historyOfType(authApi, partyA.eventId, 'payments.installment.overdue');
      expect(overdueA, 'a parcela da A na festa da A').toHaveLength(1);
      expect(overdueA[0]!.actorKind).toBe('System');
      expect(
        await historyOfType(otherApi, partyB.eventId, 'payments.installment.overdue'),
        'o ciclo da A não grava na festa da B',
      ).toHaveLength(0);

      await apiTriggerDailyJob(otherApi);
      expect(await historyOfType(otherApi, partyB.eventId, 'payments.installment.overdue')).toHaveLength(1);
      expect(
        await historyOfType(authApi, partyA.eventId, 'payments.installment.overdue'),
        'o ciclo da B não grava na festa da A',
      ).toHaveLength(1);
    } finally {
      await otherApi.dispose();
    }
  });

  test('@flow E21: check-in by WhatsApp (fake), check-out and material conference by the Portal with the leader name and the "equipe" badge, and the confirmation charging the loss with the manager name', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(300_000);
    // Os add-ons antes de qualquer chamada da empresa: ligados por SQL, só valem
    // se o cache de entitlements (PLANO-PERFORMANCE §3) ainda não a leu.
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    const phoneNumberId = seedWhatsappChannelDirect(tenant.tenantId);
    await apiEnableCollaboratorAssistant(authApi);
    const material = await setupReusableMaterialActivity(authApi, { unitCost: 25 });
    const party = await setupPaidEvent(authApi, {
      activityIds: [material.activityId],
      budget: { eventDate: tenantDayPlus(0), ...timesAroundNow() },
    });

    const leaderName = `Lider Zap ${uniqueSuffix()}`;
    const phone = `+55${uniqueMobilePhone()}`;
    const { portal } = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, party.eventId, {
      name: leaderName,
      phone,
      isLeader: true,
    });
    try {
      // Check-in pelo WhatsApp do líder.
      const since = new Date().toISOString();
      await receiveInbound(phoneNumberId, phone, 'cheguei');
      await expect
        .poll(async () => (await fakeTextsTo(phone, since)).join('\n'), {
          timeout: 30_000,
          message: 'resposta do assistente ao "cheguei"',
        })
        .toContain('Chegada registrada');
      await waitForHistoryType(authApi, party.eventId, 'execution.collaborator.checked_in');

      // Início, check-out e encerramento pelo Portal.
      await assertOk(await portal.api.post(`/api/portal/my-events/${party.eventId}/start`), 'POST portal start');
      await assertOk(await portal.api.post(`/api/portal/my-events/${party.eventId}/check-out`), 'POST portal check-out');
      await assertOk(await portal.api.post(`/api/portal/my-events/${party.eventId}/finish`), 'POST portal finish');

      // Conferência de materiais pelo Portal: uma cadeirinha não voltou.
      const review = await portal.api.get(`/api/portal/my-events/${party.eventId}/material-consumption`);
      await assertOk(review, 'GET material-consumption (portal)');
      const records = (await readJson<{ records: Array<{ id: string; productId: string; predictedQuantity: number }> }>(
        review,
      )).records;
      const record = records.find((r) => r.productId === material.productId);
      expect(record, 'registro de consumo do reutilizável').toBeTruthy();
      await assertOk(
        await portal.api.post(`/api/portal/my-events/${party.eventId}/material-consumption`, {
          data: {
            lines: [{ recordId: record!.id, actualQuantity: record!.predictedQuantity + 1, reason: 'Cadeirinha quebrada (E2E)' }],
          },
        }),
        'POST material-consumption (portal)',
      );
    } finally {
      await portal.api.dispose();
    }

    // O gestor confirma cobrando a perda do cliente.
    const pending = (await apiGetConsumptionReview(authApi, party.eventId)).find((r) => r.productId === material.productId);
    expect(pending, 'a perda pendente na conferência do gestor').toBeTruthy();
    await assertOk(
      await confirmConsumptionReview(authApi, party.eventId, [{ recordId: pending!.id, lossResolution: 'ChargedToClient' }]),
      'POST consumption-reviews confirm',
    );
    const owner = await apiCurrentUserName(authApi);

    await openEventHistoryTab(authPage, party.eventId);
    await expectHistoryLine(authPage, { phrase: 'Check-in feito pelo WhatsApp', actor: leaderName, badge: 'equipe' });
    await expectHistoryLine(authPage, { phrase: 'Check-out feito pelo Portal', actor: leaderName, badge: 'equipe' });
    await expectHistoryLine(authPage, {
      phrase: /^\s*Conferência de materiais enviada( pelo Portal)?\s*$/,
      actor: leaderName,
      badge: 'equipe',
    });
    await expectHistoryLine(authPage, {
      phrase: new RegExp(`^\\s*Perda cobrada do cliente: ${material.productName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(1\\)`),
      actor: owner,
      badge: null,
    });
    await expectHistoryLine(authPage, { phrase: 'Conferência de materiais confirmada', actor: owner, badge: null });
  });
});
