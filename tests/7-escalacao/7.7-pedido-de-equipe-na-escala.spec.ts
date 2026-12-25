import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateClient, apiCreateCollaborator } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator } from '../../helpers/api-event-flow';
import { apiAddEventRequest, apiEventRequest, openClientRequestsTab } from '../../helpers/client-requests';
import { openTeamTab } from '../../helpers/event-info-review';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { loginAsRole, openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';
import { calendarCard } from '../../helpers/ui';

/**
 * Fluxo: 7.7 — Pedido de equipe na escala
 * Diagrama: docs/fluxos/negocio-7.7-pedido-de-equipe-na-escala.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §8 (PC-F), registro e2e E8 e E47.
 */

test.describe('Fluxo 7.7 — Pedido de equipe na escala', () => {
  test('@flow E8: assigning the vetoed collaborator asks for a reason (Schedule.S9) and goes through with it; the list and the calendar show "Pedido de equipe"', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const suffix = uniqueSuffix();
    const vetoedName = `Pedro ${suffix}`;
    const clientName = `Cliente ${suffix}`;
    const vetoed = await apiCreateCollaborator(authApi, { name: vetoedName });
    const client = await apiCreateClient(authApi, { name: clientName });
    const eventDate = tenantDayPlus(3);
    const { eventId } = await setupAcceptedEvent(authApi, { clientId: client.id, budget: { eventDate } });
    await apiAddEventRequest(authApi, eventId, 'Recreador que o cliente não quer', { targetCollaboratorId: vetoed.id });

    // Pela API, sem motivo: 400 com o conflito S9.
    const refused = await authApi.post(`/api/events/${eventId}/collaborators`, {
      data: { collaboratorId: vetoed.id, isLeader: false },
    });
    expect(refused.status(), 'escalar o vetado sem motivo').toBe(400);
    expect(await apiErrorCodes(refused)).toContain('Schedule.S9');

    // Na tela: o selo, o aviso com a frase, e a escala só com o motivo.
    await openTeamTab(authPage, eventId);
    await authPage.getByTestId('event-detail-team-assign').click();
    await authPage.getByTestId('assign-collaborator-select').click();
    await expect(authPage.getByTestId(`assign-collaborator-badges-${vetoed.id}`)).toContainText('O cliente não quer');
    await authPage.getByTestId(`assign-collaborator-option-${vetoed.id}`).click();
    await authPage.getByTestId('assign-collaborator-confirm').click();
    await expect(authPage.locator('[data-testid="conflict-viewer-item"][data-code="S9"]')).toContainText(
      `O cliente pediu para não escalar ${vetoedName} nesta festa. Informe o motivo para escalar assim mesmo.`,
    );
    await expect(authPage.getByTestId('assign-collaborator-confirm'), 'sem motivo não escala').toBeDisabled();
    await authPage.getByTestId('assign-collaborator-override-reason').fill('cliente liberou por telefone');
    await authPage.getByTestId('assign-collaborator-confirm').click();
    await expect(authPage.getByTestId(`event-detail-team-confirm-${vetoed.id}`)).toBeVisible();

    await authPage.goto('/app/events/list');
    await expect(authPage.getByTestId(`events-list-team-request-${eventId}`)).toContainText('Pedido de equipe', {
      timeout: 20_000,
    });
    await authPage.goto('/app/schedule/calendar');
    await expect(calendarCard(authPage, eventDate, clientName)).toContainText('· Pedido de equipe', { timeout: 20_000 });
    await expect(authPage.getByTestId(`calendar-upcoming-team-request-${eventId}`)).toContainText('Pedido de equipe');
  });

  test('@flow E47: with the whole confirmed team of the requested gender the request is met for the manager; the Financial role sees "—" and cannot assign', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const { eventId } = await setupAcceptedEvent(authApi);
    const requestId = await apiAddEventRequest(authApi, eventId, 'Gênero da equipe', {
      selectedOptions: ['Só mulheres'],
    });
    for (const first of ['Ana', 'Bia']) {
      const woman = await apiCreateCollaborator(authApi, { name: `${first} ${uniqueSuffix()}`, gender: 'Female' });
      await apiAssignCollaborator(authApi, eventId, woman.id, { isLeader: first === 'Ana' });
      await apiConfirmCollaborator(authApi, eventId, woman.id);
    }

    await openClientRequestsTab(authPage, eventId);
    const status = `client-request-status-${requestId}`;
    await expect(authPage.getByTestId(status)).toContainText('Atendido');
    await expect(authPage.getByTestId(status)).toContainText('Toda a equipe confirmada atende ao pedido.');

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const { page, context } = await openSessionPage(browser, financial.tokens);
    try {
      await openClientRequestsTab(page, eventId);
      await expect(page.getByTestId(`client-request-options-${requestId}`)).toHaveText('Só mulheres');
      // Na tela, só o travessão; a frase ao lado é o texto do leitor de tela (`sr-only`).
      await expect(page.getByTestId(status)).toHaveText('—Situação não disponível para o seu acesso');
      const seen = await apiEventRequest(financial.api, eventId, 'Gênero da equipe');
      expect(seen.status, 'a API não diz a situação ao Financeiro').toBeNull();
      expect(seen.statusReason).toBeNull();

      await page.getByRole('tab', { name: 'Equipe', exact: true }).click();
      await expect(page.locator('[data-testid^="event-detail-team-info-review-"]').first()).toBeVisible();
      await expect(page.getByTestId('event-detail-team-assign')).toHaveCount(0);
      const another = await apiCreateCollaborator(authApi, { name: `Clara ${uniqueSuffix()}`, gender: 'Female' });
      const denied = await financial.api.post(`/api/events/${eventId}/collaborators`, {
        data: { collaboratorId: another.id, isLeader: false },
      });
      expect(denied.status(), 'Financeiro escalando pela API').toBe(403);
    } finally {
      await context.close();
      await financial.api.dispose();
    }
  });
});
