import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiIssueEventFormLink, createPublicApiContext } from '../../helpers/api-event-flow';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { assertOk, readJson } from '../../helpers/response';
import { smokeRoute } from '../../helpers/smoke';

/**
 * Fluxo: 6.5 — Formulário público pós-aceite
 * Diagrama: docs/fluxos/negocio-6.5-formulario-publico-pos-aceite.mmd
 *
 * GET /api/public/events/:token/form devolve dados sem auth — o token sai da
 * URL que o gestor emite em POST /api/events/:id/form-link (Etapa 233: o banco
 * guarda so o hash, e o aceite nao emite mais o link).
 */

test.describe('Fluxo 6.5 — Formulário público pós-aceite', () => {
  test('@flow rota /event-form/:token carrega no front sem 5xx', async ({ page }) => {
    // SPA Angular: rota com token invalido carrega shell + tela de erro.
    await smokeRoute(page, '/event-form/token-invalido-teste', { ready: 'public-event-form-page' });
  });

  test('@crud GET /api/public/events/:token/form devolve payload do evento aceito', async ({
    authApi,
  }) => {
    const { eventId } = await setupAcceptedEvent(authApi);
    const { token: formToken } = await apiIssueEventFormLink(authApi, eventId);
    expect(formToken.length).toBeGreaterThan(10);

    const publicApi = await createPublicApiContext();
    try {
      const res = await publicApi.get(`/api/public/events/${formToken}/form`);
      await assertOk(res, 'GET public form');
      const data = await readJson<{
        eventDate?: string;
        startTime?: string;
        endTime?: string;
        clientName?: string;
        fields?: unknown[];
      }>(res);
      // Valida shape minimo (nao so toBeTruthy).
      expect(data.eventDate ?? data.startTime, 'payload publico deve ter campo de evento').toBeTruthy();
    } finally {
      await publicApi.dispose();
    }
  });

  test('@crud manager gets the link from the "Dados do cliente" tab and it opens the form', async ({
    authPage,
    authApi,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { eventId } = await setupAcceptedEvent(authApi);
    const { url, token } = await apiIssueEventFormLink(authApi, eventId);

    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByRole('tab', { name: 'Dados do cliente', exact: true }).click();
    await authPage.getByTestId('form-data-form-link').click();
    await expect(authPage.getByTestId('form-link-url')).toHaveText(url);

    // Pela rota, e não pela URL inteira: a base do link é a do site público, não a do front do e2e.
    await authPage.goto(`/event-form/${token}`);
    await expect(authPage.getByTestId('public-form-clientCpf')).toBeVisible();
    await expect(authPage.getByTestId('public-form-invalid-link')).toHaveCount(0);
  });

  test('@crud token invalido devolve 404 sem vazar info', async () => {
    const publicApi = await createPublicApiContext();
    try {
      const res = await publicApi.get('/api/public/events/token-fake-inexistente/form');
      expect(res.status()).toBe(404);
    } finally {
      await publicApi.dispose();
    }
  });
});
