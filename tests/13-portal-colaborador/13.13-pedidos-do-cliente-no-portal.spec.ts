import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateCollaborator } from '../../helpers/api-entities';
import { apiAddEventRequest, apiUpdateEventRequest } from '../../helpers/client-requests';
import {
  apiGetInfoReview,
  apiReviewEventInfo,
  openTeamTab,
  teamInfoReviewCell,
} from '../../helpers/event-info-review';
import { setupConfirmedPortalCollaborator, uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk } from '../../helpers/response';
import { openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';

/**
 * Fluxo: 13.13 — Pedidos do cliente no Portal
 * Diagrama: docs/fluxos/negocio-13.13-pedidos-do-cliente-no-portal.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §6 (PC-D), registro e2e E5.
 */

test.describe('Fluxo 13.13 — Pedidos do cliente no Portal', () => {
  test('@flow E5: the Portal shows the visible request and never the team one; changing the request outdates the review only in "Pedidos do cliente"', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const { eventId } = await setupAcceptedEvent(authApi);
    const vetoedName = `Pedro ${uniqueSuffix()}`;
    const vetoed = await apiCreateCollaborator(authApi, { name: vetoedName });
    const colorId = await apiAddEventRequest(authApi, eventId, 'Cor da roupa da equipe', {
      selectedOptions: ['Azul'],
      visibleToTeam: true,
    });
    const vetoId = await apiAddEventRequest(authApi, eventId, 'Recreador que o cliente não quer', {
      targetCollaboratorId: vetoed.id,
    });
    const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: `Ana ${uniqueSuffix()}`,
    });

    const { page, context } = await openSessionPage(browser, leader.portal.tokens);
    try {
      await page.goto(`/portal/events/${eventId}`);
      const color = page.getByTestId(`portal-event-detail-client-request-${colorId}`);
      await expect(color).toContainText('Cor da roupa da equipe', { timeout: 20_000 });
      await expect(color).toContainText('Azul');
      await expect(page.getByTestId(`portal-event-detail-client-request-${vetoId}`)).toHaveCount(0);

      const briefing = await leader.portal.api.get(`/api/portal/my-events/${eventId}/briefing`);
      await assertOk(briefing, 'GET briefing');
      const text = await briefing.text();
      expect(text, 'o pedido visível vem na resposta').toContain('Cor da roupa da equipe');
      expect(text, 'o nome do vetado nunca sai do back').not.toContain(vetoedName);
      expect(text, 'nem o tipo do pedido de Equipe').not.toContain('Recreador que o cliente');

      // Conferida, a festa fica desatualizada só na seção do que mudou.
      await apiReviewEventInfo(leader.portal.api, eventId);
      expect((await apiGetInfoReview(leader.portal.api, eventId)).status).toBe('Current');
      await apiUpdateEventRequest(authApi, eventId, colorId, { selectedOptions: ['Preta'], visibleToTeam: true });
      const outdated = await apiGetInfoReview(leader.portal.api, eventId);
      expect(outdated.status).toBe('Outdated');
      expect(outdated.changedSections).toEqual(['ClientRequests']);

      await page.reload();
      await expect(color).toContainText('Preta', { timeout: 20_000 });
      await expect(page.getByTestId('portal-event-detail-info-review-outdated')).toContainText(
        'Mudou: pedidos do cliente',
      );

      await openTeamTab(authPage, eventId);
      await expect(teamInfoReviewCell(authPage, leader.collaboratorId)).toContainText(
        'desatualizada: pedidos do cliente',
        { timeout: 20_000 },
      );
    } finally {
      await context.close();
      await leader.portal.api.dispose();
    }
  });
});
