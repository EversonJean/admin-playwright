import type { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiCompleteEvent, apiPatchEvent, apiStartEvent } from '../../helpers/api-event-flow';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import { setupConfirmedPortalCollaborator, setupUnassignedPortalCollaborator, tenantDayPlus } from '../../helpers/rain-plan';
import { ConsumptionRecord, apiGetConsumptionReview } from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import {
  COSTUME_STEP,
  EventReturnCheck,
  MAT_STEP,
  PartyMaterial,
  TUNNEL_STEP,
  apiAddEventOutcome,
  apiAddPartyMaterial,
  apiCompleteReturnCheck,
  apiGetReturnCheck,
  apiPortalConsumption,
  apiResolveEventReturnItems,
  apiStartReturnCheck,
  eventGroupOf,
  itemOf,
  openEventReturnTab,
  pickOption,
  returnCheckLot,
  returnCheckUrl,
  setupPartyMaterial,
  setupReturnParty,
} from '../../helpers/return-check';
import { openSessionPage, portalDeclineEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import { createReturnCheckProduct } from '../../seeds/lib/return-check';

/**
 * Fluxo: fluxos-completos/44 — Conferência da volta do material da recreação
 * Diagrama: docs/fluxos/completo-44-conferencia-ao-guardar-recreacao.mmd
 * Plano: docs/implementados/PLANO-CONFERENCIA-AO-GUARDAR.md §5 (CG-C)
 *
 * Registro e2e: E3 (12 fantasias, da conferência ao estoque), E13 (o líder já lançou),
 * E14 (card "Conferir material" do Portal), E15 (cancelada, metros e sem quantidade) e
 * E30 (festa remarcada recomeça a conferência).
 *
 * O spec afirma o plano; divergência é falha de código, não de asserção.
 */

type ReviewRecord = ConsumptionRecord & { returnCheckQuantity: number | null; returnCheckNote: string | null };

async function reviewOf(api: APIRequestContext, eventId: string, productId: string): Promise<ReviewRecord> {
  return (await apiGetConsumptionReview(api, eventId)).find((r) => r.productId === productId) as ReviewRecord;
}

async function setupCompany(api: APIRequestContext, tenantId: string): Promise<PartyMaterial> {
  enableFeatureFlagDirect(tenantId, 'feature_stock');
  await apiCompleteOnboarding(api);
  return setupPartyMaterial(api);
}

function eventCheck(api: APIRequestContext, eventId: string): Promise<EventReturnCheck> {
  return apiGetReturnCheck<EventReturnCheck>(api, returnCheckUrl.event(eventId));
}

/** "Marcar problema" no cartão do produto, pela tela. */
async function markProblem(
  page: Page,
  groupId: string,
  input: { outcome: string; quantity: string; notes: string },
): Promise<void> {
  await page.getByTestId(`event-return-check-problem-${groupId}`).click();
  await pickOption(page, 'event-return-outcome-outcome', input.outcome);
  await page.getByTestId('event-return-outcome-quantity').fill(input.quantity);
  await page.getByTestId('event-return-outcome-notes').fill(input.notes);
  await page.getByTestId('event-return-outcome-submit').click();
  await expect(page.getByTestId('event-return-outcome-title')).toBeHidden();
}

test.describe('Fluxo completo 44 — Conferência da volta do material da recreação', () => {
  test('@flow E3: 12 costumes come back with one in total loss and one missing: the stock review shows 2, the manager confirms and the stock records the loss; completing before the party ends is refused', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const material = await setupCompany(authApi, tenant.tenantId);
    const eventId = await setupReturnParty(authApi, material);
    const { portal } = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId);
    await portal.api.dispose();
    await apiStartEvent(authApi, eventId);

    const tab = await openEventReturnTab(page, eventId);
    await tab.getByTestId('event-return-check-start').click();
    await expect(tab.getByTestId('event-return-check-status')).toBeVisible();
    const check = await eventCheck(authApi, eventId);
    const costume = eventGroupOf(check, material.costume.id);
    const step = itemOf(costume, COSTUME_STEP);
    const title = tab.getByTestId(`event-return-check-group-title-${costume.id}`);
    await expect(title).toContainText('12 un');

    await markProblem(page, costume.id, { outcome: 'Perda total', quantity: '1', notes: 'Rasgou no escorregador' });
    await markProblem(page, costume.id, { outcome: 'Extraviado / não voltou', quantity: '1', notes: 'Ficou no salão' });
    await expect(title).toContainText('12 un, 2 não voltaram');
    await expect(tab.getByTestId(`event-return-check-item-confirm-${step.id}`)).toContainText('Conferi as 10');
    await tab.getByTestId(`event-return-check-item-confirm-${step.id}`).click();
    await expect(tab.getByTestId(`event-return-check-item-status-${step.id}`)).toContainText('10 de 10');
    await apiResolveEventReturnItems(authApi, returnCheckUrl.event(eventId));

    // Regra 7: a festa ainda está em andamento.
    const early = await authApi.post(`${returnCheckUrl.event(eventId)}/complete`);
    expect(early.status()).toBe(409);
    expect(await apiErrorCodes(early)).toContain('EventReturnCheck.EventNotCompleted');
    await openEventReturnTab(page, eventId);
    await expect(tab.getByTestId('event-return-check-event-not-completed')).toHaveText(
      'Encerre a festa antes de concluir a conferência da volta.',
    );
    await expect(tab.getByTestId('event-return-check-complete')).toBeDisabled();

    await apiCompleteEvent(authApi, eventId);
    await openEventReturnTab(page, eventId);
    await tab.getByTestId('event-return-check-complete').click();
    await expect(page.getByTestId('complete-event-return-check-ok')).toHaveText('2 produtos voltaram sem problema.');
    await expect(page.getByTestId('complete-event-return-check-not-returned')).toContainText('2 não voltaram');
    await page.getByTestId('complete-event-return-check-confirm').click();
    await expect(tab.getByTestId(`event-return-check-stock-${material.costume.id}`)).toContainText(
      '2 não voltaram, na conferência de estoque para o gestor confirmar',
    );
    await expect(tab.getByTestId(`event-return-check-stock-${material.mat.id}`)).toContainText('sem lançamento de estoque');

    // A conferência de estoque: 2 informadas, e o gestor confirma.
    const record = await reviewOf(authApi, eventId, material.costume.id);
    expect(record).toMatchObject({ status: 'PendingConfirmation', returnCheckQuantity: 2 });
    expect(record.actualQuantity! - record.predictedQuantity, 'as 2 que não voltaram').toBe(2);
    await page.goto(`/app/events/${eventId}`);
    await page.getByRole('tab', { name: 'Materiais', exact: true }).click();
    await expect(page.getByTestId(`consumption-review-return-check-${record.id}`)).toContainText(
      'Conferência da volta: 2 não voltaram',
    );
    await page.getByTestId('consumption-review-confirm').click();
    await expect(snack(page, 'Conferência confirmada')).toBeVisible();
    const losses = await authApi.get(`/api/stock/movements?productId=${material.costume.id}&type=Loss`);
    await assertOk(losses, 'GET /api/stock/movements');
    const quantities = (await unwrapList<{ quantity: number }>(losses)).map((m) => Math.abs(m.quantity));
    expect(quantities, 'o estoque registra a perda').toEqual([2]);
  });

  test('@flow E13: the leader already recorded 1 lost costume in the Portal and the check says 2: the record stays, the stock review shows both and the manager decides', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const material = await setupCompany(authApi, tenant.tenantId);
    const eventId = await setupReturnParty(authApi, material);
    const { portal } = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId);
    await apiStartEvent(authApi, eventId);
    await apiCompleteEvent(authApi, eventId);
    const records = await apiPortalConsumption(portal.api, eventId);
    await assertOk(
      await portal.api.post(`/api/portal/my-events/${eventId}/material-consumption`, {
        data: {
          lines: records.map((r) => ({
            recordId: r.id,
            actualQuantity: r.predictedQuantity + (r.productId === material.costume.id ? 1 : 0),
            reason: r.productId === material.costume.id ? 'Rasgou' : null,
          })),
        },
      }),
      'lançamento do líder',
    );
    await portal.api.dispose();
    const before = await reviewOf(authApi, eventId, material.costume.id);

    const url = returnCheckUrl.event(eventId);
    const check = await apiStartReturnCheck<EventReturnCheck>(authApi, url);
    await apiAddEventOutcome(authApi, url, {
      groupId: eventGroupOf(check, material.costume.id).id,
      outcome: 'Lost',
      quantity: 2,
      notes: 'Não estavam na caixa',
    });
    await apiResolveEventReturnItems(authApi, url);
    const done = await apiCompleteReturnCheck<EventReturnCheck>(authApi, url);
    expect(done.stockLines.find((l) => l.productId === material.costume.id)).toMatchObject({
      notReturnedQuantity: 2,
      result: 'AlreadyRecorded',
    });

    const after = await reviewOf(authApi, eventId, material.costume.id);
    expect(after.actualQuantity, 'decisão 11: o lançamento do líder fica').toBe(before.actualQuantity);
    expect(after.actualQuantity! - after.predictedQuantity).toBe(1);
    expect(after).toMatchObject({ status: 'PendingConfirmation', returnCheckQuantity: 2 });
    await page.goto(`/app/events/${eventId}`);
    await page.getByRole('tab', { name: 'Materiais', exact: true }).click();
    const row = page.getByTestId('consumption-review-table').getByRole('row').filter({ hasText: material.costume.name });
    await expect(row).toContainText('Conferência da volta: 2 não voltaram');
    await expect(row, 'o lançamento do líder, ao lado').toContainText('+1 un');
    await expect(
      page.getByTestId(`consumption-review-correction-${after.id}`).getByLabel('Motivo (opcional)'),
    ).toHaveValue('Rasgou');
    await expect(page.getByTestId('consumption-review-confirm'), 'o gestor decide').toBeEnabled();
  });

  test('@flow E14: the Portal card "Conferir material" shows the finished party, leaves after the leader records it or after the check is completed, and never shows for who declined the assignment', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(300_000);
    const material = await setupCompany(authApi, tenant.tenantId);
    for (const closedBy of ['record', 'check'] as const) {
      const eventId = await setupReturnParty(authApi, material);
      const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId);
      const declined = await setupUnassignedPortalCollaborator(authApi, tenant.tenantId);
      await apiAssignCollaborator(authApi, eventId, declined.collaboratorId, { isLeader: false });
      await portalDeclineEvent(declined.portal.api, eventId);
      await apiStartEvent(authApi, eventId);
      await apiCompleteEvent(authApi, eventId);
      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      const declinedView = await openSessionPage(browser, declined.portal.tokens);
      try {
        const card = leaderView.page.getByTestId('home-card-pending-consumption');
        const entry = card.getByTestId(`portal-home-pending-event-${eventId}`);
        await leaderView.page.goto('/portal');
        await expect(entry, `festa encerrada sem lançamento (${closedBy})`).toBeVisible({ timeout: 30_000 });

        await declinedView.page.goto('/portal');
        await expect(declinedView.page.getByTestId('portal-home-greeting')).toBeVisible({ timeout: 30_000 });
        const declinedHome = await declined.portal.api.get('/api/portal/home');
        await assertOk(declinedHome, 'GET /api/portal/home');
        expect(
          (await readJson<{ pendingConsumption: unknown }>(declinedHome)).pendingConsumption,
          'quem recusou não vê a festa para conferir',
        ).toBeNull();
        await expect(declinedView.page.getByTestId('home-card-pending-consumption')).toHaveCount(0);

        if (closedBy === 'record') {
          const records = await apiPortalConsumption(leader.portal.api, eventId);
          await assertOk(
            await leader.portal.api.post(`/api/portal/my-events/${eventId}/material-consumption`, {
              data: { lines: records.map((r) => ({ recordId: r.id, actualQuantity: r.predictedQuantity, reason: null })) },
            }),
            'lançamento do líder',
          );
        } else {
          const url = returnCheckUrl.event(eventId);
          await apiStartReturnCheck(authApi, url);
          await apiResolveEventReturnItems(authApi, url);
          await apiCompleteReturnCheck(authApi, url);
        }
        await expect(async () => {
          await leaderView.page.goto('/portal');
          await expect(leaderView.page.getByTestId('portal-home-greeting')).toBeVisible();
          await expect(entry).toHaveCount(0, { timeout: 5_000 });
        }, `a festa sai do card (${closedBy})`).toPass({ timeout: 60_000 });
      } finally {
        await leaderView.context.close();
        await declinedView.context.close();
        await leader.portal.api.dispose();
        await declined.portal.api.dispose();
      }
    }
  });

  test('@flow E15: material in meters takes 1.5, a product without quantity is checked with "Conferi tudo", and a canceled party leaves the check read only', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const material = await setupCompany(authApi, tenant.tenantId);
    const eventId = await setupReturnParty(authApi, material);
    const check = await apiStartReturnCheck<EventReturnCheck>(authApi, returnCheckUrl.event(eventId));
    const mat = eventGroupOf(check, material.mat.id);
    const tunnel = eventGroupOf(check, material.tunnel.id);
    const matStep = itemOf(mat, MAT_STEP);
    const tunnelStep = itemOf(tunnel, TUNNEL_STEP);

    const tab = await openEventReturnTab(page, eventId);
    await markProblem(page, mat.id, { outcome: 'Extraviado / não voltou', quantity: '1.5', notes: 'Um rolo ficou no salão' });
    await expect(tab.getByTestId(`event-return-check-group-title-${mat.id}`)).toContainText('6 m, 1,5 não voltaram');
    await expect(tab.getByTestId(`event-return-check-item-confirm-${matStep.id}`)).toContainText('Conferi as 4,5');
    await tab.getByTestId(`event-return-check-item-confirm-${matStep.id}`).click();
    await expect(tab.getByTestId(`event-return-check-item-status-${matStep.id}`)).toHaveText('4,5 de 4,5');

    await expect(tab.getByTestId(`event-return-check-group-title-${tunnel.id}`)).toHaveText(material.tunnel.name);
    await expect(tab.getByTestId(`event-return-check-item-confirm-${tunnelStep.id}`)).toContainText('Conferi tudo');
    await tab.getByTestId(`event-return-check-item-confirm-${tunnelStep.id}`).click();
    await expect(tab.getByTestId(`event-return-check-item-status-${tunnelStep.id}`)).toHaveText('Conferido');

    await apiCancelEvent(authApi, eventId, 'Chuva (E2E)');
    await openEventReturnTab(page, eventId);
    await expect(tab.getByTestId('event-return-check-read-only')).toContainText('A festa foi cancelada.');
    await expect(tab.getByTestId(`event-return-check-item-status-${tunnelStep.id}`)).toHaveText('Conferido');
    await expect(tab.getByTestId('event-return-check-complete')).toHaveCount(0);
    await expect(tab.locator('[data-testid^="event-return-check-item-confirm-"]')).toHaveCount(0);
    await expect(tab.locator('[data-testid^="event-return-check-item-reopen-"]')).toHaveCount(0);
    const refused = await authApi.post(`${returnCheckUrl.event(eventId)}/items/${tunnelStep.id}/reopen`);
    expect(refused.status()).toBe(409);
    expect(await apiErrorCodes(refused)).toContain('EventReturnCheck.EventCanceled');
  });

  test('@flow E30: a party with the check open moves to tomorrow and the check leaves the party and the home; back to today with one more product, "Iniciar" opens another one, unmarked and with the current list', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const material = await setupCompany(authApi, tenant.tenantId);
    const eventId = await setupReturnParty(authApi, material);
    const url = returnCheckUrl.event(eventId);
    const first = await apiStartReturnCheck<EventReturnCheck>(authApi, url);
    const tunnelStep = itemOf(eventGroupOf(first, material.tunnel.id), TUNNEL_STEP);
    const homeItem = page.getByTestId(`home-return-check-item-${eventId}`);
    const openHome = async () => {
      await page.goto('/app');
      await expect(page.getByTestId('home-greeting')).toBeVisible({ timeout: 30_000 });
    };

    const tab = await openEventReturnTab(page, eventId);
    await tab.getByTestId(`event-return-check-item-confirm-${tunnelStep.id}`).click();
    await expect(tab.getByTestId(`event-return-check-item-status-${tunnelStep.id}`)).toHaveText('Conferido');
    await openHome();
    await expect(homeItem).toBeVisible({ timeout: 30_000 });

    await apiPatchEvent(authApi, eventId, { eventDate: tenantDayPlus(1) });
    await openEventReturnTab(page, eventId);
    await expect(tab.getByTestId('event-return-check-empty-reason')).toHaveText('A conferência da volta abre no dia da festa.');
    await expect(tab.getByTestId('event-return-check-start')).toHaveCount(0);
    expect((await eventCheck(authApi, eventId)).exists).toBe(false);
    await expect(async () => {
      await openHome();
      await expect(homeItem).toHaveCount(0, { timeout: 5_000 });
    }, 'a festa sai do Início').toPass({ timeout: 60_000 });

    await apiPatchEvent(authApi, eventId, { eventDate: tenantDayPlus(0) });
    const lot = returnCheckLot(authApi);
    const flag = { name: `Bandeira ${lot.id}`, id: '' };
    flag.id = await createReturnCheckProduct(lot, {
      name: flag.name,
      unit: 'un',
      unitCost: 10,
      steps: [{ title: 'Haste inteira', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
    });
    await apiAddPartyMaterial(authApi, eventId, material, flag, 4, 'un');
    await openEventReturnTab(page, eventId);
    await tab.getByTestId('event-return-check-start').click();
    await expect(tab.getByTestId('event-return-check-status')).toBeVisible();
    const second = await eventCheck(authApi, eventId);
    expect(second.id, 'outra conferência').not.toBe(first.id);
    expect(second.groups.map((g) => g.productId).sort()).toEqual(
      [material.costume.id, material.tunnel.id, material.mat.id, flag.id].sort(),
    );
    expect(second.groups.flatMap((g) => g.items.map((i) => i.status)), 'sem as marcas da primeira').toEqual(
      Array(4).fill('Pending'),
    );
  });
});
