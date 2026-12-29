import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCreateCollaborator } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiIssueEventFormLink } from '../../helpers/api-event-flow';
import { setupConfirmedPortalCollaborator, uniqueSuffix } from '../../helpers/rain-plan';
import {
  loginPortalCollaborator,
  openSessionPage,
  portalDeclineEvent,
  setupAcceptedEvent,
} from '../../helpers/setup-flows';

/**
 * Fluxo: 6.27 — Saúde e segurança da festa
 * Diagrama: docs/fluxos/negocio-6.27-saude-e-seguranca.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §5 (PC-C), registro e2e E3.
 */

test.describe('Fluxo 6.27 — Saúde e segurança', () => {
  test('@flow E3: the allergy the client types in the public form reaches the assigned collaborator in the Portal, and never whoever declined the party', async ({
    authApi,
    browser,
    page,
    tenant,
  }) => {
    test.setTimeout(180_000);
    const { eventId } = await setupAcceptedEvent(authApi);
    const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: `Ana ${uniqueSuffix()}`,
    });
    const helper = await apiCreateCollaborator(authApi, { name: `Bia ${uniqueSuffix()}` });
    await apiAssignCollaborator(authApi, eventId, helper.id, { isLeader: false });
    const declined = await loginPortalCollaborator(tenant.tenantId, helper.id);
    await portalDeclineEvent(declined.api, eventId);

    // O cliente preenche o formulário pós-aceite pelo link.
    const { token } = await apiIssueEventFormLink(authApi, eventId);
    await page.goto(`/event-form/${token}`);
    await page.getByTestId('public-form-step1-next').click();
    await page.getByTestId('safety-items-add').click();
    await page.getByTestId('safety-items-kind-0').click();
    await page.getByRole('option', { name: 'Alergia', exact: true }).click();
    await page.getByTestId('safety-items-description-0').fill('amendoim');
    await page.getByTestId('safety-items-child-name-0').fill('Ana');
    await page.getByTestId('public-form-step2-next').click();
    await page.getByTestId('public-form-confirm-btn').click();
    await expect(page.getByTestId('public-form-confirmed')).toBeVisible();

    const leaderView = await openSessionPage(browser, leader.portal.tokens);
    const declinedView = await openSessionPage(browser, declined.tokens);
    try {
      await leaderView.page.goto(`/portal/events/${eventId}`);
      await expect(leaderView.page.getByTestId('portal-event-detail-safety')).toBeVisible({ timeout: 20_000 });
      await expect(leaderView.page.getByTestId('portal-event-detail-safety-item')).toHaveText(
        'Alergia — amendoim (Ana)',
      );

      await declinedView.page.goto(`/portal/events/${eventId}`);
      await expect(declinedView.page.getByTestId('portal-event-detail-error')).toContainText(
        'Evento não encontrado ou você não está mais escalado.',
        { timeout: 20_000 },
      );
      await expect(declinedView.page.getByTestId('portal-event-detail-safety')).toHaveCount(0);
      const refused = await declined.api.get(`/api/portal/my-events/${eventId}/briefing`);
      expect(refused.status(), 'briefing para quem recusou').toBe(404);
      expect(await refused.text()).not.toContain('amendoim');
    } finally {
      await leaderView.context.close();
      await declinedView.context.close();
      await leader.portal.api.dispose();
      await declined.api.dispose();
    }
  });
});
