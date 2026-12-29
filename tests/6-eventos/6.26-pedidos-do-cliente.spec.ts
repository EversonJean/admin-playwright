import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateCollaborator } from '../../helpers/api-entities';
import { apiCurrentUserName } from '../../helpers/client-messages';
import {
  addRequestByDialog,
  apiListEventRequests,
  apiRequestTypeId,
  clientRequestBody,
  eventRequestsUrl,
  openClientRequestsTab,
} from '../../helpers/client-requests';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { setupAcceptedEvent } from '../../helpers/setup-flows';

/**
 * Fluxo: 6.26 — Pedidos do cliente
 * Diagrama: docs/fluxos/negocio-6.26-pedidos-do-cliente.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §4 (PC-B), registro e2e E2.
 */

test.describe('Fluxo 6.26 — Pedidos do cliente', () => {
  test('@flow E2: the manager registers a clothing request and a vetoed collaborator on the party; another company gets 404 on every route and changes nothing', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const vetoedName = `Pedro ${uniqueSuffix()}`;
    const vetoed = await apiCreateCollaborator(authApi, { name: vetoedName });
    const { eventId } = await setupAcceptedEvent(authApi);
    const managerName = await apiCurrentUserName(authApi);

    await openClientRequestsTab(authPage, eventId);
    await expect(authPage.getByTestId('client-requests-empty')).toHaveText('Nenhum pedido do cliente nesta festa.');
    await addRequestByDialog(authPage, 'Cor da roupa da equipe', { option: 'Azul' });
    await expect(authPage.getByTestId('client-requests-group-Clothing')).toContainText('Azul');
    await addRequestByDialog(authPage, 'Recreador que o cliente não quer', {
      collaborator: { id: vetoed.id, name: vetoedName },
    });
    await expect(authPage.getByTestId('client-requests-group-Team')).toContainText(vetoedName);

    const saved = await apiListEventRequests(authApi, eventId);
    expect(saved.map((r) => r.typeName).sort()).toEqual(['Cor da roupa da equipe', 'Recreador que o cliente não quer']);
    const color = saved.find((r) => r.typeName === 'Cor da roupa da equipe')!;
    const veto = saved.find((r) => r.typeName === 'Recreador que o cliente não quer')!;

    // Os padrões do tipo: a roupa é preferência que a equipe vê; o pedido de Equipe, só do gestor.
    await expect(authPage.getByTestId(`client-request-strength-${color.id}`)).toHaveText('Preferência');
    await expect(authPage.getByTestId(`client-request-visible-${color.id}`)).toHaveText('A equipe vê');
    await expect(authPage.getByTestId(`client-request-status-${color.id}`)).toContainText('Em aberto');
    await expect(authPage.getByTestId(`client-request-strength-${veto.id}`)).toHaveText('Obrigatório');
    await expect(authPage.getByTestId(`client-request-manager-only-${veto.id}`)).toBeVisible();
    await expect(authPage.getByTestId(`client-request-created-${veto.id}`)).toContainText(
      `Registrado por ${managerName}`,
    );

    // Outra empresa: 404 em toda rota, com um tipo do catálogo DELA, para o 404 ser o da festa.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const url = eventRequestsUrl(eventId);
      const typeId = await apiRequestTypeId(otherApi, 'Cor da roupa da equipe');
      const body = clientRequestBody({ selectedOptions: ['Preta'], visibleToTeam: true });
      const calls = {
        GET: () => otherApi.get(url),
        POST: () => otherApi.post(url, { data: { typeId, ...body } }),
        PUT: () => otherApi.put(`${url}/${color.id}`, { data: body }),
        outcome: () => otherApi.post(`${url}/${color.id}/outcome`, { data: { outcome: 'NotMet', reason: 'de fora' } }),
        DELETE: () => otherApi.delete(`${url}/${color.id}`),
      };
      for (const [label, call] of Object.entries(calls)) {
        const res = await call();
        expect(res.status(), `${label} de outra empresa`).toBe(404);
        expect(await res.text(), `${label} não vaza o pedido`).not.toContain('Azul');
      }
    } finally {
      await otherApi.dispose();
    }
    expect(await apiListEventRequests(authApi, eventId), 'os pedidos seguem como estavam').toEqual(saved);
  });
});
