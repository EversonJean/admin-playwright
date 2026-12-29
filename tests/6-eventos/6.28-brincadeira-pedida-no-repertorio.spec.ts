import { APIRequestContext } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiAddEventRequest, eventRequestsUrl, openClientRequestsTab } from '../../helpers/client-requests';
import { setupConfirmedPortalCollaborator, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  RepertoireItem,
  adminRepertoireUrl,
  apiCreateGame,
  apiCreateRepertoireSlot,
  apiGetRepertoire,
  openPortalRepertoire,
  openRepertoireTab,
  portalRepertoireUrl,
  setupRepertoireParty,
} from '../../helpers/repertoire';
import { assertOk } from '../../helpers/response';
import { openSessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo: 6.28 — Brincadeira pedida no repertório
 * Diagrama: docs/fluxos/negocio-6.28-brincadeira-pedida-no-repertorio.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §10 (PC-H), registro e2e E12 e E50.
 *
 * [NOTA] O pedido entra no repertório por evento (outbox), e apagá-lo também:
 * por isso as leituras esperam com `expect.poll`.
 */

const REQUEST = 'Brincadeira pedida';
const HANDLER_TIMEOUT = 90_000;

async function setupParty(api: APIRequestContext, tenantId: string) {
  await apiCompleteOnboarding(api);
  const slot = await apiCreateRepertoireSlot(api);
  const game = await apiCreateGame(api, { name: `Caça ao tesouro ${uniqueSuffix()}` });
  const eventId = await setupRepertoireParty(api, { slotIds: [slot.id], eventDate: tenantDayPlus(8) });
  const leader = await setupConfirmedPortalCollaborator(api, tenantId, eventId, { name: `Ana ${uniqueSuffix()}` });
  return { eventId, game, leader };
}

/** Espera a brincadeira no repertório com a marca do pedido no valor dado; devolve o item, que é um só. */
async function waitForItem(
  api: APIRequestContext,
  eventId: string,
  title: string,
  requestedByClient: boolean,
): Promise<RepertoireItem> {
  const read = async () =>
    (await apiGetRepertoire(api, adminRepertoireUrl(eventId))).items.filter((i) => i.title === title);
  await expect
    .poll(async () => (await read()).map((i) => i.requestedByClient), { timeout: HANDLER_TIMEOUT })
    .toEqual([requestedByClient]);
  return (await read())[0]!;
}

test.describe('Fluxo 6.28 — Brincadeira pedida no repertório', () => {
  test('@flow E12: the requested game enters the repertoire pinned and marked, the request becomes met, and the Portal shows it the same way', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(HANDLER_TIMEOUT + 180_000);
    const { eventId, game, leader } = await setupParty(authApi, tenant.tenantId);
    const requestId = await apiAddEventRequest(authApi, eventId, REQUEST, {
      targetGameId: game.id,
      visibleToTeam: true,
    });
    const item = await waitForItem(authApi, eventId, game.name, true);
    expect(item).toMatchObject({ isPinned: true, status: 'Defined', role: 'Main' });

    await openRepertoireTab(authPage, eventId);
    await expect(authPage.getByTestId(`repertoire-item-${item.id}`)).toContainText(game.name);
    await expect(authPage.getByTestId(`repertoire-item-pinned-${item.id}`)).toBeVisible();
    await expect(authPage.getByTestId(`repertoire-item-client-request-${item.id}`)).toContainText('Pedido do cliente');
    await openClientRequestsTab(authPage, eventId);
    await expect(authPage.getByTestId(`client-request-status-${requestId}`)).toContainText('Está no repertório');
    await expect(authPage.getByTestId(`client-request-status-${requestId}`)).toContainText('Atendido');

    const { page, context } = await openSessionPage(browser, leader.portal.tokens);
    try {
      await openPortalRepertoire(page, eventId);
      await expect(page.getByTestId(`repertoire-item-${item.id}`)).toContainText(game.name);
      await expect(page.getByTestId(`repertoire-item-pinned-${item.id}`)).toBeVisible();
      await expect(page.getByTestId(`repertoire-item-client-request-${item.id}`)).toContainText('Pedido do cliente');
    } finally {
      await context.close();
      await leader.portal.api.dispose();
    }
  });

  test('@flow E50: a requested game the team does not see shows in the Portal without "Pedido do cliente"; deleting the request keeps the game pinned, without the mark, for both', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(2 * HANDLER_TIMEOUT + 180_000);
    const { eventId, game, leader } = await setupParty(authApi, tenant.tenantId);
    const requestId = await apiAddEventRequest(authApi, eventId, REQUEST, {
      targetGameId: game.id,
      visibleToTeam: false,
    });
    const item = await waitForItem(authApi, eventId, game.name, true);

    const card = `repertoire-item-${item.id}`;
    const pinned = `repertoire-item-pinned-${item.id}`;
    const mark = `repertoire-item-client-request-${item.id}`;
    await openRepertoireTab(authPage, eventId);
    await expect(authPage.getByTestId(mark), 'o gestor vê a marca').toBeVisible();

    const { page, context } = await openSessionPage(browser, leader.portal.tokens);
    try {
      await openPortalRepertoire(page, eventId);
      await expect(page.getByTestId(card)).toContainText(game.name);
      await expect(page.getByTestId(pinned)).toBeVisible();
      await expect(page.getByTestId(mark), 'a equipe não vê a marca').toHaveCount(0);
      const portalItem = (await apiGetRepertoire(leader.portal.api, portalRepertoireUrl(eventId))).items.find(
        (i) => i.title === game.name,
      );
      expect(portalItem?.requestedByClient, 'nem a resposta do Portal diz que é pedido').toBeFalsy();

      await assertOk(
        await authApi.delete(`${eventRequestsUrl(eventId)}/${requestId}`),
        'apagar o pedido da brincadeira',
      );
      const kept = await waitForItem(authApi, eventId, game.name, false);
      expect(kept.id, 'é o mesmo item').toBe(item.id);
      expect(kept.isPinned).toBe(true);

      await openRepertoireTab(authPage, eventId);
      await openPortalRepertoire(page, eventId);
      for (const view of [authPage, page]) {
        await expect(view.getByTestId(card)).toContainText(game.name);
        await expect(view.getByTestId(pinned)).toBeVisible();
        await expect(view.getByTestId(mark)).toHaveCount(0);
      }
    } finally {
      await context.close();
      await leader.portal.api.dispose();
    }
  });
});
