import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiListNotifications, apiSetAiFeature } from '../../helpers/api-entities';
import { apiStartEvent } from '../../helpers/api-event-flow';
import { apiAddEventRequest, apiEventRequest, apiMarkNotMet } from '../../helpers/client-requests';
import { completeEventInThePastDirect, enableFeatureFlagDirect } from '../../helpers/db-helper';
import {
  apiGetReadiness,
  setupConfirmedPortalCollaborator,
  tenantDayPlus,
  uniqueSuffix,
} from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';

/**
 * Fluxo: 6.29 — Pedido não atendido
 * Diagrama: docs/fluxos/negocio-6.29-pedido-nao-atendido.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §15 (PC-M), registro e2e E20.
 */

const COLOR = 'Cor da roupa da equipe';
const REASON = 'camiseta azul manchou';

test.describe('Fluxo 6.29 — Pedido não atendido', () => {
  test('@flow E20: the leader marks in the Portal that a request was not met, the manager is notified and the readiness accepts the justified request; who is not the leader sees no button', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await apiCompleteOnboarding(authApi);
    const today = tenantDayPlus(0);
    const { eventId } = await setupAcceptedEvent(authApi, { budget: { eventDate: today } });
    const requestId = await apiAddEventRequest(authApi, eventId, COLOR, {
      selectedOptions: ['Azul'],
      visibleToTeam: true,
    });
    const leaderName = `Ana ${uniqueSuffix()}`;
    const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, { name: leaderName });
    const helper = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: `Bia ${uniqueSuffix()}`,
      isLeader: false,
    });
    await apiStartEvent(authApi, eventId);
    const requirement = async () =>
      (await apiGetReadiness(authApi, eventId)).find((r) => r.key === 'client_requests_resolved');
    expect(await requirement(), 'obrigatório em aberto segura a prontidão').toMatchObject({ isMet: false });

    const leaderView = await openSessionPage(browser, leader.portal.tokens);
    const helperView = await openSessionPage(browser, helper.portal.tokens);
    try {
      const mark = `portal-event-detail-client-request-mark-not-met-${requestId}`;

      // Quem não é líder vê o pedido, sem botão, e a API recusa.
      await helperView.page.goto(`/portal/events/${eventId}`);
      await expect(helperView.page.getByTestId(`portal-event-detail-client-request-${requestId}`)).toContainText(
        'Azul',
        { timeout: 20_000 },
      );
      await expect(helperView.page.getByTestId(mark)).toHaveCount(0);
      const refused = await helper.portal.api.post(
        `/api/portal/my-events/${eventId}/client-requests/${requestId}/not-met`,
        { data: { reason: REASON } },
      );
      expect(refused.status(), 'quem não é líder marcando pela API').toBe(403);
      expect(await apiErrorCodes(refused)).toContain('ClientRequest.LeaderOnly');

      // O líder marca pela tela.
      await leaderView.page.goto(`/portal/events/${eventId}`);
      await leaderView.page.getByTestId(mark).click({ timeout: 20_000 });
      await leaderView.page.getByTestId('client-request-not-met-reason').fill(REASON);
      await leaderView.page.getByTestId('client-request-not-met-confirm').click();
      await expect(
        leaderView.page.getByTestId(`portal-event-detail-client-request-not-met-${requestId}`),
      ).toContainText(`Não atendido: ${REASON}`);

      // Depois de marcado, o colega segue sem botão, nem para desfazer.
      await helperView.page.reload();
      await expect(
        helperView.page.getByTestId(`portal-event-detail-client-request-not-met-${requestId}`),
      ).toContainText(REASON, { timeout: 20_000 });
      await expect(
        helperView.page.getByTestId(`portal-event-detail-client-request-undo-${requestId}`),
      ).toHaveCount(0);
    } finally {
      await leaderView.context.close();
      await helperView.context.close();
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }

    // O gestor recebe o aviso, sem o motivo, e ele abre a aba dos pedidos.
    const notices = async () =>
      (await apiListNotifications(authApi)).filter(
        (n) => n.type === 'ClientRequestNotMet' && n.contextEntityId === eventId,
      );
    await expect.poll(async () => (await notices()).length, { timeout: 90_000 }).toBe(1);
    const notice = (await notices())[0]!;
    const [, month, day] = today.split('-');
    expect(notice.title).toBe('Pedido do cliente não atendido');
    expect(notice.message).toMatch(new RegExp(`^Festa de .+ ${day}/${month}: ${COLOR}\\.$`));

    await authPage.goto('/app/events/list');
    await authPage.getByTestId('notification-bell').click();
    await authPage.getByTestId(`notification-open-${notice.id}`).click();
    await expect(authPage).toHaveURL(new RegExp(`/app/events/${eventId}\\?tab=client-requests`));
    const status = authPage.getByTestId(`client-request-status-${requestId}`);
    await expect(status).toContainText(`Não atendido · ${REASON} · marcado por ${leaderName}`, { timeout: 20_000 });

    expect(await requirement(), 'o justificado cumpre o requisito').toMatchObject({ isMet: true });
    await authPage.getByRole('tab', { name: 'Prontidão', exact: true }).click();
    await expect(authPage.getByTestId('readiness-req-client_requests_resolved')).toContainText(
      'Pedidos obrigatórios atendidos ou justificados',
    );
    await expect(authPage.getByTestId('readiness-open-client-requests')).toHaveCount(0);
  });

  test('@flow E20: "Pesquisas a enviar" warns about the request not met without holding the survey', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(180_000);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_ai');
    await apiCompleteOnboarding(authApi);
    await apiSetAiFeature(authApi, 'ai_voice_of_client', true);
    const { eventId } = await setupAcceptedEvent(authApi);
    await apiAddEventRequest(authApi, eventId, COLOR, { selectedOptions: ['Azul'], visibleToTeam: true });
    const { id } = await apiEventRequest(authApi, eventId, COLOR);
    await apiMarkNotMet(authApi, eventId, id, 'as camisetas não chegaram');
    completeEventInThePastDirect(eventId, 20);

    await authPage.goto('/app/ai/voice-of-client');
    await authPage.getByTestId('voc-tab-pending').click();
    await expect(authPage.getByTestId(`voc-unmet-requests-${eventId}`)).toContainText(
      '1 pedido não atendido — confira antes de enviar a pesquisa',
    );
    await expect(authPage.getByTestId(`voc-send-${eventId}`)).toBeEnabled();
  });
});
