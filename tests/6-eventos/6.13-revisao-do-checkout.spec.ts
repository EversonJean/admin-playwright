import { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiSetSettingParameter } from '../../helpers/api-entities';
import { completeEventInThePastDirect } from '../../helpers/db-helper';
import {
  EventCheckout,
  apiCheckoutPost,
  apiGetCheckout,
  apiGetCheckoutSetup,
  apiGetHomeCheckoutReview,
  apiListCheckoutToReviewNotices,
  apiListPendingReview,
  apiTurnOnCheckout,
  getPendingReview,
  openCheckoutTab,
  reviewCheckout,
} from '../../helpers/event-checkout';
import { apiTriggerDailyJob, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { RoleSession, loginAsRole, openSessionPage, setupAcceptedEvent, setupPortalUser } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.13 — Revisão do checkout pelo gestor
 * Diagrama: docs/fluxos/negocio-6.13-revisao-do-checkout.mmd
 * Plano: docs/implementar/PLANO-CHECKOUT-DA-FESTA.md §6 (CK-D) itens 2 a 7 e
 * "Testes" › ciclo diário, permissão e cross-tenant; decisões 11 e 22;
 * registro e2e E13 e E14.
 *
 * E13: o ciclo diário (`POST /api/notifications/trigger-overdue`) conclui
 * sozinho o checkout aberto da festa encerrada há mais de
 * `EVENT_CHECKOUT_AUTO_CONCLUDE_HOURS` (12 por padrão), com os pendentes
 * "Não feito" e "não marcado até a conclusão", sem autor, e avisa os gestores;
 * gera "Checkout não feito" para a festa com equipe em campo encerrada na
 * janela sem checkout (decisão 11); não reconclui o checkout que o gestor
 * reabriu, nem o da festa encerrada há menos de N horas; com o checkout
 * desligado, nada acontece.
 * E14: o Gerente revisa sem "Adicionar ao modelo" e a API recusa a promoção
 * com 403 `EventCheckout.PromoteNotAllowed` (decisão 22); o Financeiro lê
 * "Checkouts a revisar" sem "Marcar como revisado" nem o card do Início e
 * leva 403 ao revisar; o colaborador do Portal leva 403 em
 * `/api/event-checkouts`; a empresa B não vê a lista nem o card da A e
 * revisar a festa da A dá 404.
 *
 * Sem relógio controlável na stack do e2e, "encerrada há N horas" vai pelo
 * `completeEventInThePastDirect` (data de ontem, `Completed` e `CompletedAt`
 * recuado a partir do `now()` do banco, o mesmo relógio do back).
 */

/** Uma hora acima do prazo padrão da conclusão automática (12 h), dentro da janela de 48 h do "não feito". */
const LATE_HOURS = 13;
/** Encerrada há menos que o prazo: o ciclo não toca. */
const RECENT_HOURS = 2;

const CONCLUSION_NOTE = 'não marcado até a conclusão';
const NOT_PERFORMED_NOTE = 'checkout não feito';

/** Festa comercial aceita (equipe em campo), no futuro; o checkout nasce na primeira leitura. */
async function setupParty(api: APIRequestContext): Promise<string> {
  const { eventId } = await setupAcceptedEvent(api);
  return eventId;
}

/** Festa com o checkout concluído pelo dono, com um item acrescentado na festa. */
async function setupConcludedParty(api: APIRequestContext): Promise<{ eventId: string; manualId: string; manualTitle: string }> {
  const eventId = await setupParty(api);
  const manualTitle = `Conferir o portao da casa ao sair ${uniqueSuffix()}`;
  const added = await apiCheckoutPost(api, eventId, 'items', { title: manualTitle, description: null, kind: 'Task' });
  const manual = added.items.find((i) => i.title === manualTitle);
  expect(manual, 'pré-condição: o item acrescentado na festa').toBeTruthy();
  expect(manual!.source).toBe('Manual');
  const concluded = await apiCheckoutPost(api, eventId, 'conclude');
  expect(concluded.status).toBe('Concluded');
  return { eventId, manualId: manual!.id, manualTitle };
}

test.describe('Fluxo 6.13 — Revisão do checkout pelo gestor', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E13: the daily cycle concludes the open checkout of a party ended more than 12 h ago ("Concluído automaticamente", pending items "Não feito") and records "Checkout não feito" for the party ended without checkout, warning the managers; the checkout reopened by a manager and the party ended 2 h ago stay open', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(480_000);
    await apiTurnOnCheckout(authApi);

    // A: checkout aberto (um item feito), encerrada há 13 h.
    const lateOpen = await setupParty(authApi);
    const generated = await apiGetCheckout(authApi, lateOpen);
    expect(generated.status).toBe('Open');
    const doneItem = generated.items.find((i) => i.status === 'Pending' && i.kind === 'Task')!;
    expect(doneItem, 'pré-condição: uma tarefa pendente').toBeTruthy();
    await apiCheckoutPost(authApi, lateOpen, `items/${doneItem.id}/resolve`, { status: 'Done', note: null, rating: null });
    const pendingBefore = generated.items.filter((i) => i.status === 'Pending' && i.id !== doneItem.id).map((i) => i.id);
    expect(pendingBefore.length, 'pré-condição: pendentes para o ciclo converter').toBeGreaterThan(0);

    // B: ninguém abriu o checkout (nenhum GET da aba), encerrada há 13 h.
    const lateWithout = await setupParty(authApi);

    // C: concluído e reaberto pelo gestor, encerrada há 13 h.
    const reopened = await setupParty(authApi);
    await apiGetCheckout(authApi, reopened);
    await apiCheckoutPost(authApi, reopened, 'conclude');
    expect((await apiCheckoutPost(authApi, reopened, 'reopen')).status).toBe('Open');

    // D: checkout aberto, encerrada há 2 h (dentro do prazo).
    const recentOpen = await setupParty(authApi);
    await apiGetCheckout(authApi, recentOpen);

    completeEventInThePastDirect(lateOpen, LATE_HOURS);
    completeEventInThePastDirect(lateWithout, LATE_HOURS);
    completeEventInThePastDirect(reopened, LATE_HOURS);
    completeEventInThePastDirect(recentOpen, RECENT_HOURS);

    await apiTriggerDailyJob(authApi);

    // A: "Concluído automaticamente", pendentes "Não feito" sem autor, o feito continua feito.
    const auto = await apiGetCheckout(authApi, lateOpen);
    expect(auto.status).toBe('Concluded');
    expect(auto.autoConcluded, 'A: concluído pelo ciclo').toBe(true);
    expect(auto.notPerformed, 'A: a equipe abriu o checkout').toBe(false);
    expect(auto.concludedByName, 'A: sem autor').toBeNull();
    expect(auto.items.find((i) => i.id === doneItem.id)?.status, 'A: o item feito continua feito').toBe('Done');
    for (const id of pendingBefore) {
      const item = auto.items.find((i) => i.id === id)!;
      expect(item.status, `A: ${item.title}`).toBe('NotDone');
      expect(item.note, `A: ${item.title}`).toBe(CONCLUSION_NOTE);
      expect(item.resolvedByName, `A: ${item.title} sem autor`).toBeNull();
    }

    // B: "Checkout não feito", a lista inteira "Não feito".
    const notPerformed = await apiGetCheckout(authApi, lateWithout);
    expect(notPerformed.status).toBe('Concluded');
    expect(notPerformed.notPerformed, 'B: checkout não feito').toBe(true);
    expect(notPerformed.autoConcluded, 'B: concluído pelo ciclo').toBe(true);
    expect(notPerformed.concludedByName).toBeNull();
    expect(notPerformed.items.length, 'B: a lista foi gerada').toBeGreaterThan(0);
    for (const item of notPerformed.items) {
      expect(item.status, `B: ${item.title}`).toBe('NotDone');
      expect(item.note, `B: ${item.title}`).toBe(NOT_PERFORMED_NOTE);
    }

    // C e D: continuam abertos.
    const stillReopened = await apiGetCheckout(authApi, reopened);
    expect(stillReopened.status, 'C: o reaberto pelo gestor não é reconcluído').toBe('Open');
    expect(stillReopened.autoConcluded).toBe(false);
    const stillRecent = await apiGetCheckout(authApi, recentOpen);
    expect(stillRecent.status, 'D: encerrada há 2 h fica aberta').toBe('Open');
    expect(stillRecent.autoConcluded).toBe(false);

    // O aviso "Checkout para revisar": um por festa concluída pelo ciclo, nenhum para C e D.
    const noticeA = await apiListCheckoutToReviewNotices(authApi, lateOpen);
    expect(noticeA, 'A: um aviso').toHaveLength(1);
    expect(noticeA[0]!.title).toBe('Checkout para revisar');
    // Só a data da festa e os números, sem nome de cliente (§6 item 1).
    const notDoneA = pendingBefore.length === 1 ? '1 não feito' : `${pendingBefore.length} não feitos`;
    expect(noticeA[0]!.message).toMatch(
      new RegExp(`^Checkout concluído automaticamente na festa de \\S+ \\d{2}/\\d{2}: ${notDoneA}\\.$`),
    );
    const noticeB = await apiListCheckoutToReviewNotices(authApi, lateWithout);
    expect(noticeB, 'B: um aviso').toHaveLength(1);
    expect(noticeB[0]!.title).toBe('Checkout para revisar');
    expect(noticeB[0]!.message).toMatch(/^A equipe não fez o checkout da festa de \S+ \d{2}\/\d{2}\.$/);
    expect(await apiListCheckoutToReviewNotices(authApi, reopened), 'C: nenhum aviso').toHaveLength(0);
    expect(await apiListCheckoutToReviewNotices(authApi, recentOpen), 'D: nenhum aviso').toHaveLength(0);

    // "Checkouts a revisar": A e B com os selos; C e D fora.
    const pending = await apiListPendingReview(authApi);
    const rowA = pending.find((r) => r.eventId === lateOpen);
    const rowB = pending.find((r) => r.eventId === lateWithout);
    expect(rowA?.autoConcluded, 'linha A').toBe(true);
    expect(rowA?.notPerformed).toBe(false);
    expect(rowB?.autoConcluded, 'linha B').toBe(true);
    expect(rowB?.notPerformed).toBe(true);
    expect(pending.some((r) => r.eventId === reopened || r.eventId === recentOpen), 'C e D fora da lista').toBe(false);

    await authPage.goto('/app/event-checkout/pending-review');
    await expect(authPage.getByTestId('checkouts-pending-review-list')).toBeVisible({ timeout: 60_000 });
    await expect(authPage.getByTestId(`checkouts-pending-review-auto-${lateOpen}`)).toHaveText('Concluído automaticamente');
    await expect(authPage.getByTestId(`checkouts-pending-review-not-performed-${lateOpen}`)).toHaveCount(0);
    await expect(authPage.getByTestId(`checkouts-pending-review-auto-${lateWithout}`)).toBeVisible();
    await expect(authPage.getByTestId(`checkouts-pending-review-not-performed-${lateWithout}`)).toHaveText('Checkout não feito');
    await expect(authPage.getByTestId(`checkouts-pending-review-row-${reopened}`)).toHaveCount(0);
    await expect(authPage.getByTestId(`checkouts-pending-review-row-${recentOpen}`)).toHaveCount(0);

    // A linha abre a festa na aba "Checkout", com o quadro "Revisão do gestor" e o selo.
    await authPage.getByTestId(`checkouts-pending-review-row-${lateOpen}`).click();
    await authPage.waitForURL(new RegExp(`/app/events/${lateOpen}\\?tab=checkout`));
    await expect(authPage.getByTestId('checkout-review-panel')).toBeVisible({ timeout: 60_000 });
    await expect(authPage.getByTestId('checkout-review-auto-badge')).toHaveText('Concluído automaticamente');
    await expect(authPage.getByTestId('checkout-review-not-performed-badge')).toHaveCount(0);
    await expect(authPage.getByTestId(`checkout-review-attention-note-${pendingBefore[0]}`)).toHaveText(CONCLUSION_NOTE);

    await openCheckoutTab(authPage, lateWithout);
    await expect(authPage.getByTestId('checkout-review-panel')).toBeVisible();
    await expect(authPage.getByTestId('checkout-review-auto-badge')).toHaveText('Concluído automaticamente');
    await expect(authPage.getByTestId('checkout-review-not-performed-badge')).toHaveText('Checkout não feito');
    await expect(authPage.getByTestId(`checkout-review-attention-note-${notPerformed.items[0]!.id}`)).toHaveText(NOT_PERFORMED_NOTE);
  });

  test('@flow E13: with the checkout switched off in the company, the daily cycle neither concludes the open checkout nor records "Checkout não feito", nobody is warned and the Home has no card', async ({
    authApi,
  }) => {
    test.setTimeout(360_000);
    await apiTurnOnCheckout(authApi);
    const openParty = await setupParty(authApi);
    expect((await apiGetCheckout(authApi, openParty)).status).toBe('Open');
    const withoutCheckout = await setupParty(authApi);
    completeEventInThePastDirect(openParty, LATE_HOURS);
    completeEventInThePastDirect(withoutCheckout, LATE_HOURS);

    await apiSetSettingParameter(authApi, 'EVENT_CHECKOUT_ENABLED', 'false');
    const homeOff = await apiGetHomeCheckoutReview(authApi);
    expect(homeOff.section, 'desligado: sem o card').toBeNull();
    expect(homeOff.allClear, 'desligado: sem o chip "em dia"').toBe(false);

    await apiTriggerDailyJob(authApi);
    expect(await apiListCheckoutToReviewNotices(authApi, openParty), 'ninguém avisado (aberto)').toHaveLength(0);
    expect(await apiListCheckoutToReviewNotices(authApi, withoutCheckout), 'ninguém avisado (sem checkout)').toHaveLength(0);

    // Religado, tudo está como estava: o aberto continua aberto e a festa sem checkout não ganhou o "não feito".
    await apiSetSettingParameter(authApi, 'EVENT_CHECKOUT_ENABLED', 'true');
    const open = await apiGetCheckout(authApi, openParty);
    expect(open.status, 'o aberto não foi concluído').toBe('Open');
    expect(open.autoConcluded).toBe(false);
    expect(await apiListPendingReview(authApi), 'nada a revisar').toHaveLength(0);
    // O GET de agora gera a lista (decisão 21): aberta, sem o selo do ciclo.
    const generatedNow = await apiGetCheckout(authApi, withoutCheckout);
    expect(generatedNow.status, 'sem "checkout não feito"').toBe('Open');
    expect(generatedNow.notPerformed).toBe(false);
    expect(generatedNow.autoConcluded).toBe(false);
  });

  test('@flow E14: the Manager reviews without the "Adicionar ao modelo" box and the API refuses the promotion with 403 EventCheckout.PromoteNotAllowed; the template does not change', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    const party = await setupConcludedParty(authApi);
    const templateBefore = (await apiGetCheckoutSetup(authApi)).items.map((i) => i.id).sort();

    // Controle: o dono (gerencia categorias) vê a caixa no item acrescentado.
    await openCheckoutTab(authPage, party.eventId);
    await expect(authPage.getByTestId('checkout-review-panel')).toBeVisible();
    await expect(authPage.getByTestId(`checkout-review-promote-${party.manualId}`)).toBeVisible();

    const manager: RoleSession = await loginAsRole(tenant.tenantId, 'Manager');
    try {
      // RV4: promover sem `eventcategories.manage`.
      const refused = await reviewCheckout(manager.api, party.eventId, { promoteItemIds: [party.manualId] });
      expect(refused.status(), 'Gerente promovendo').toBe(403);
      expect(await apiErrorCodes(refused)).toContain('EventCheckout.PromoteNotAllowed');
      const afterRefusal = await apiGetCheckout(authApi, party.eventId);
      expect(afterRefusal.status, 'nada foi revisado').toBe('Concluded');
      expect(afterRefusal.reviewedAt).toBeNull();

      // Na tela: o item acrescentado aparece sem a caixa, e "Marcar como revisado" funciona.
      const view = await openSessionPage(browser, manager.tokens);
      try {
        const page = view.page;
        await openCheckoutTab(page, party.eventId);
        await expect(page.getByTestId('checkout-review-panel')).toBeVisible();
        await expect(page.getByTestId(`checkout-review-added-${party.manualId}`)).toContainText(party.manualTitle);
        await expect(page.locator('[data-testid^="checkout-review-promote-"]'), 'Gerente sem "Adicionar ao modelo"').toHaveCount(0);
        await page.getByTestId('checkout-review-note-input').fill('Revisado pelo gerente no e2e');
        await page.getByTestId('checkout-review-submit').click();
        await expect(snack(page, 'Checkout revisado.')).toBeVisible({ timeout: 20_000 });
        await expect(page.getByTestId('checkout-reviewed-label')).toContainText('Revisado por Test Manager');
        await expect(page.getByTestId('checkout-review-note-readonly')).toHaveText('Revisado pelo gerente no e2e');
        await expect(page.getByTestId('checkout-review-submit')).toHaveCount(0);
      } finally {
        await view.context.close();
      }
    } finally {
      await manager.api.dispose();
    }

    const reviewed: EventCheckout = await apiGetCheckout(authApi, party.eventId);
    expect(reviewed.status).toBe('Reviewed');
    expect(reviewed.reviewedByName).toBe('Test Manager');
    const templateAfter = await apiGetCheckoutSetup(authApi);
    expect(templateAfter.items.map((i) => i.id).sort(), 'o modelo não mudou').toEqual(templateBefore);
    expect(templateAfter.items.some((i) => i.title === party.manualTitle)).toBe(false);
  });

  test('@flow E14: Financial opens "Checkouts a revisar" and the party without "Marcar como revisado", has no Home card, and reviewing returns 403', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    const party = await setupConcludedParty(authApi);

    // Controle: o dono tem o card com 1.
    const ownerHome = await apiGetHomeCheckoutReview(authApi);
    expect(ownerHome.section?.count, 'dono: 1 checkout a revisar').toBe(1);
    await authPage.goto('/app');
    await expect(authPage.getByTestId('home-headline')).toBeVisible({ timeout: 60_000 });
    await expect(authPage.getByTestId('home-card-count-event-checkout-review')).toHaveText('1');

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    try {
      const rows = await apiListPendingReview(financial.api);
      expect(rows.map((r) => r.eventId), 'o Financeiro lê a lista').toContain(party.eventId);
      const financialHome = await apiGetHomeCheckoutReview(financial.api);
      expect(financialHome.section, 'Financeiro: sem o card').toBeNull();
      expect(financialHome.allClear, 'Financeiro: sem o chip').toBe(false);

      const refused = await reviewCheckout(financial.api, party.eventId, { note: 'tentativa do financeiro' });
      expect(refused.status(), 'Financeiro revisando').toBe(403);
      const after = await apiGetCheckout(authApi, party.eventId);
      expect(after.status, 'nada mudou').toBe('Concluded');
      expect(after.reviewedAt).toBeNull();

      const view = await openSessionPage(browser, financial.tokens);
      try {
        const page = view.page;
        await page.goto('/app');
        await expect(page.getByTestId('home-headline')).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId('home-card-event-checkout-review'), 'Financeiro: sem o card no Início').toHaveCount(0);
        await expect(page.getByTestId('home-chip-ok-event-checkout-review')).toHaveCount(0);

        await page.goto('/app/event-checkout/pending-review');
        await expect(page.getByTestId('checkouts-pending-review-list')).toBeVisible({ timeout: 60_000 });
        await page.getByTestId(`checkouts-pending-review-row-${party.eventId}`).click();
        await page.waitForURL(new RegExp(`/app/events/${party.eventId}\\?tab=checkout`));
        await expect(page.getByTestId('checkout-review-panel')).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId(`checkout-review-added-${party.manualId}`)).toContainText(party.manualTitle);
        await expect(page.getByTestId('checkout-review-submit'), 'Financeiro sem "Marcar como revisado"').toHaveCount(0);
        await expect(page.getByTestId('checkout-review-form')).toHaveCount(0);
        await expect(page.locator('[data-testid^="checkout-review-promote-"]')).toHaveCount(0);
      } finally {
        await view.context.close();
      }
    } finally {
      await financial.api.dispose();
    }
  });

  test('@flow E14: the Portal collaborator gets 403 on /api/event-checkouts; company B sees neither the list nor the card of A, and reviewing the party of A returns 404', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    const party = await setupConcludedParty(authApi);
    expect((await apiListPendingReview(authApi)).map((r) => r.eventId), 'controle: a A vê a própria linha').toContain(party.eventId);

    const portal = await setupPortalUser(authApi, tenant.tenantId);
    const other = await signupNewTenant();
    const apiB = await createBearerApiContext(other.accessToken);
    try {
      const portalRes = await getPendingReview(portal.portalApi);
      expect(portalRes.status(), 'Portal: GET /api/event-checkouts/pending-review').toBe(403);

      // Empresa B, com o checkout ligado e nada a revisar.
      await apiCompleteOnboarding(apiB);
      await apiTurnOnCheckout(apiB);
      expect(await apiListPendingReview(apiB), 'B: lista vazia, sem a linha da A').toHaveLength(0);
      const homeB = await apiGetHomeCheckoutReview(apiB);
      expect(homeB.section, 'B: sem o card da A').toBeNull();
      expect(homeB.allClear, 'B: o card se aplica e está em dia').toBe(true);

      const refused = await reviewCheckout(apiB, party.eventId, { note: 'tentativa da empresa B' });
      expect(refused.status(), 'B: revisar a festa da A').toBe(404);
      expect(await apiErrorCodes(refused)).toContain('Event.NotFound');
      const after = await apiGetCheckout(authApi, party.eventId);
      expect(after.status, 'nada mudou na A').toBe('Concluded');
      expect(after.reviewedAt).toBeNull();

      const view = await openSessionPage(browser, { accessToken: other.accessToken, refreshToken: other.refreshToken });
      try {
        const page = view.page;
        await page.goto('/app/event-checkout/pending-review');
        await expect(page.getByTestId('checkouts-pending-review-empty')).toContainText('Nenhum checkout para revisar.', {
          timeout: 60_000,
        });
        await expect(page.getByTestId(`checkouts-pending-review-row-${party.eventId}`)).toHaveCount(0);
        await page.goto('/app');
        await expect(page.getByTestId('home-headline')).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId('home-card-event-checkout-review'), 'B: sem o card').toHaveCount(0);
        await expect(page.getByTestId('home-chip-ok-event-checkout-review')).toBeVisible();
      } finally {
        await view.context.close();
      }
    } finally {
      await portal.portalApi.dispose();
      await apiB.dispose();
    }
  });
});
