import { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateProduct } from '../../helpers/api-entities';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import {
  EventCheckout,
  EventCheckoutItem,
  apiCheckoutPost,
  apiCreateCheckoutMaterialRule,
  apiGetCheckout,
  apiGetCheckoutAvailability,
  apiTurnOnCheckout,
  checkoutPost,
  checkoutTab,
  checkoutWrites,
  getCheckout,
  getCheckoutAvailability,
  openCheckoutTab,
  openEventDetailAfterAvailability,
} from '../../helpers/event-checkout';
import {
  apiCreateRainActivity,
  apiGetMaterialChecklist,
  apiPutRainPlan,
  setupRainParty,
  tenantDayPlus,
  uniqueSuffix,
} from '../../helpers/rain-plan';
import {
  apiCreateEquipmentType,
  apiCreateEquipmentUnit,
  apiCreateRental,
  apiTransitionRental,
} from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { RoleSession, loginAsRole, openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.20 — Checkout de cada festa (aba Checkout do evento)
 * Diagrama: docs/fluxos/negocio-6.20-checkout-de-cada-festa.mmd
 * Plano: docs/implementar/PLANO-CHECKOUT-DA-FESTA.md §2 "Geração e recálculo", §4 (CK-B) R1 a R4,
 * decisões 15, 16, 18 e 21; registro e2e E7, E8 (o checkout) e E10.
 *
 * E7: o "recolher" nasce da lista "o que levar" (decisão 15), somado por
 * produto entre a lista principal e a do Plano B; a unidade locada sem regra
 * vira "Recolher {tipo} ({patrimônio})" com 1 un, e a do tipo com regra vira a
 * regra no lugar do padrão; tirar o material da festa ("Não levar") não muda
 * a lista até o "Recalcular sugestões" (decisão 21), que apaga o item nunca
 * tocado e marca o tocado com "material saiu da festa"; concluir converte os
 * pendentes em "Não feito" com "não marcado até a conclusão", sem autor.
 * E8: o Financeiro lê a aba sem nenhum botão e toda escrita dá 403; a empresa B
 * recebe 404 em toda rota do checkout da A, e o item da A não existe na festa da B.
 * E10: festa cancelada, registro operacional e empresa com o checkout desligado
 * não têm a aba, e a gravação dá o 409 do motivo (R2 a R4, decisões 16 e 18).
 */

const CONCLUSION_NOTE = 'não marcado até a conclusão';

/** Um retornável numa atividade da festa, com o checkout ligado na empresa. */
async function setupCheckoutParty(api: APIRequestContext): Promise<{ eventId: string; productName: string }> {
  const s = uniqueSuffix();
  const product = await apiCreateProduct(api, { name: `Cadeira infantil ${s}`, isReusable: true });
  const activity = await apiCreateActivity(api, {
    name: `Recreação com cadeiras ${s}`,
    activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: false }],
  });
  const { eventId } = await setupAcceptedEvent(api, {
    activityIds: [activity.id],
    budget: { eventDate: tenantDayPlus(30), startTime: '14:00', endTime: '18:00' },
  });
  return { eventId, productName: product.name };
}

function itemByTitle(checkout: EventCheckout, title: string): EventCheckoutItem | undefined {
  return checkout.items.find((i) => i.title === title);
}

test.describe('Fluxo 6.20 — Checkout de cada festa', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E7: the material to collect comes from "o que levar" (Plano B included) and the rented units; leaving the party does not change the list until "Recalcular sugestões", which deletes the untouched item and marks the touched one; "Concluir" turns the pending items into "Não feito"', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(360_000);
    // O add-on antes de qualquer outra chamada da empresa: ligado por SQL, só vale
    // se o cache de entitlements (PLANO-PERFORMANCE §3) ainda não a leu.
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    const s = uniqueSuffix();
    await apiTurnOnCheckout(authApi);

    // Material: a cadeira na lista principal E no Plano B; o tapete só no Plano B.
    const chair = await apiCreateProduct(authApi, { name: `Cadeira infantil ${s}`, isReusable: true });
    const mat = await apiCreateProduct(authApi, { name: `Tapete de EVA ${s}`, isReusable: true });
    const rainActivity = await apiCreateRainActivity(authApi, `Mímica ${s}`, {
      indoorSuitability: 'Indoor',
      minSquareMetersPerChild: 1,
      activityProducts: [
        { productId: chair.id, qtyPerChild: 1, isChecklistOnly: false },
        { productId: mat.id, qtyPerChild: 1, isChecklistOnly: false },
      ],
    });
    const party = await setupRainParty(authApi, {
      eventDate: tenantDayPlus(21),
      contractedProducts: [{ productId: chair.id, qtyPerChild: 1, isChecklistOnly: false }],
    });
    await apiPutRainPlan(authApi, party.eventId, [{ activityId: rainActivity.id }]);

    // Locação: um tipo com regra do checkout e outro sem.
    const typeWithRule = await apiCreateEquipmentType(authApi, { name: `Tobogã inflável ${s}` });
    const ruleTitle = `Esvaziar o tobogã e enrolar a lona ${s}`;
    await apiCreateCheckoutMaterialRule(authApi, { targetType: 'EquipmentType', targetId: typeWithRule.id, title: ruleTitle });
    const typeWithoutRule = await apiCreateEquipmentType(authApi, { name: `Piscina de bolinhas ${s}` });
    const unitWithRule = await apiCreateEquipmentUnit(authApi, typeWithRule.id);
    const unitWithoutRule = await apiCreateEquipmentUnit(authApi, typeWithoutRule.id);
    const eventDate = tenantDayPlus(21);
    const rental = await apiCreateRental(authApi, {
      clientId: party.clientId,
      eventId: party.eventId,
      deliveryDate: eventDate,
      unitIds: [unitWithRule.id, unitWithoutRule.id],
    });
    await apiTransitionRental(authApi, rental.id, 'Reserved');

    // O que a lista "o que levar" soma por produto (principal + Plano B).
    const material = await apiGetMaterialChecklist(authApi, party.eventId);
    const materialItems = material.groups.flatMap((g) => g.items);
    const chairLines = materialItems.filter((i) => i.productId === chair.id);
    const matLines = materialItems.filter((i) => i.productId === mat.id);
    expect(chairLines.map((i) => i.scope).sort(), 'a cadeira está nas duas listas').toEqual(['Main', 'RainPlan']);
    expect(matLines.map((i) => i.scope), 'o tapete só no Plano B').toEqual(['RainPlan']);
    const chairQuantity = chairLines.reduce((sum, i) => sum + (i.quantity ?? 0), 0);
    const matQuantity = matLines.reduce((sum, i) => sum + (i.quantity ?? 0), 0);
    expect(chairQuantity, 'pré-condição: a lista tem quantidade').toBeGreaterThan(0);

    // A primeira abertura da aba gera a lista.
    await openCheckoutTab(authPage, party.eventId);
    const generated = await apiGetCheckout(authApi, party.eventId);
    expect(generated.status).toBe('Open');

    const chairTitle = `Recolher ${chair.name}`;
    const matTitle = `Recolher ${mat.name}`;
    const rentalTitle = `Recolher ${typeWithoutRule.name} (${unitWithoutRule.assetCode})`;
    const chairItem = itemByTitle(generated, chairTitle);
    const matItem = itemByTitle(generated, matTitle);
    const rentalItem = itemByTitle(generated, rentalTitle);
    const ruleItems = generated.items.filter((i) => i.title.includes(ruleTitle));
    expect(chairItem, `"${chairTitle}" na lista`).toBeTruthy();
    expect(matItem, `"${matTitle}" (só do Plano B) na lista`).toBeTruthy();
    expect(rentalItem, `"${rentalTitle}" na lista`).toBeTruthy();
    expect(ruleItems.length, 'a regra do tipo locado, uma linha por unidade').toBe(1);
    expect(
      generated.items.filter((i) => i.title.startsWith(`Recolher ${typeWithRule.name}`)),
      'a regra substitui o "Recolher" do tipo com regra',
    ).toEqual([]);

    expect(chairItem!).toMatchObject({ kind: 'ReturnMaterial', source: 'ReusableProduct', expectedQuantity: chairQuantity, unit: 'un', status: 'Pending' });
    expect(matItem!).toMatchObject({ kind: 'ReturnMaterial', source: 'ReusableProduct', expectedQuantity: matQuantity, status: 'Pending' });
    expect(rentalItem!).toMatchObject({ kind: 'ReturnMaterial', source: 'Rental', expectedQuantity: 1, status: 'Pending' });
    expect(ruleItems[0]!).toMatchObject({ source: 'MaterialRule', kind: 'Task', status: 'Pending' });

    // A tela: o "Recolher" com a quantidade composta pelos campos, uma vez só.
    const materialGroup = authPage.getByTestId('checkout-group-material');
    await expect(materialGroup).toBeVisible();
    const chairRow = authPage.getByTestId(`checkout-item-${chairItem!.id}`);
    await expect(chairRow).toContainText(chairTitle);
    await expect(authPage.getByTestId(`checkout-item-quantity-${chairItem!.id}`)).toHaveText(`— ${chairQuantity} un`);
    expect(((await chairRow.innerText()).match(/\d+ un\b/g) ?? []).length, 'a quantidade aparece uma vez').toBe(1);
    await expect(materialGroup.getByTestId(`checkout-item-${matItem!.id}`)).toContainText(matTitle);
    await expect(materialGroup.getByTestId(`checkout-item-${rentalItem!.id}`)).toContainText(rentalTitle);
    await expect(authPage.getByTestId(`checkout-item-quantity-${rentalItem!.id}`)).toHaveText('— 1 un');
    await expect(authPage.getByTestId(`checkout-item-${ruleItems[0]!.id}`)).toContainText(ruleTitle);
    await expect(authPage.getByTestId('checkout-group-client')).toBeVisible();
    await expect(authPage.getByTestId('checkout-group-tasks')).toBeVisible();

    // A cadeira foi recolhida (item tocado); o tapete, não.
    await authPage.getByTestId(`checkout-item-done-${chairItem!.id}`).click();
    await expect(chairRow).toHaveAttribute('data-status', 'Done', { timeout: 15_000 });

    // Os dois saem da festa ("Não levar" nas três linhas da lista "o que levar").
    for (const line of [...chairLines, ...matLines]) {
      await assertOk(
        await authApi.post(`/api/events/${party.eventId}/material-checklist/items/${line.id}/skip`, {
          data: { reason: 'saiu da festa (E2E)' },
        }),
        'POST material-checklist/items/{id}/skip',
      );
    }

    // O GET não recalcula (decisão 21): avisa que mudou e devolve a mesma lista.
    const changed = await apiGetCheckout(authApi, party.eventId);
    expect(changed.materialChanged, 'o GET compara o material').toBe(true);
    expect(changed.items.map((i) => i.id).sort(), 'o GET não mexe na lista').toEqual(generated.items.map((i) => i.id).sort());

    await openCheckoutTab(authPage, party.eventId);
    await expect(authPage.getByTestId('checkout-material-changed')).toHaveText(
      /O material da festa mudou desde que a lista foi gerada\. Recalcule as sugestões\./,
    );
    await expect(authPage.getByTestId(`checkout-item-${matItem!.id}`), 'a lista ainda não mudou').toBeVisible();
    await authPage.getByTestId('checkout-recalculate-button').click();
    await expect(snack(authPage, 'Sugestões recalculadas.')).toBeVisible({ timeout: 20_000 });
    await expect(authPage.getByTestId(`checkout-item-${matItem!.id}`), 'o não tocado some').toHaveCount(0);
    await expect(authPage.getByTestId(`checkout-item-stale-${chairItem!.id}`)).toHaveText('material saiu da festa');
    await expect(authPage.getByTestId('checkout-material-changed')).toHaveCount(0);

    const refreshed = await apiGetCheckout(authApi, party.eventId);
    expect(refreshed.items.find((i) => i.id === matItem!.id), 'o tapete, pendente e nunca tocado, foi apagado').toBeUndefined();
    expect(refreshed.items.find((i) => i.id === chairItem!.id)).toMatchObject({ isStale: true, status: 'Done' });
    expect(refreshed.items.find((i) => i.id === rentalItem!.id), 'a locação continua na festa').toMatchObject({ isStale: false, status: 'Pending' });
    expect(refreshed.materialChanged).toBe(false);

    // Concluir com pendentes: o diálogo os lista e eles viram "Não feito", sem autor.
    const pendingBefore = refreshed.items.filter((i) => i.status === 'Pending');
    expect(pendingBefore.length, 'pré-condição: há pendentes').toBeGreaterThan(1);
    await authPage.getByTestId('checkout-conclude-button').click();
    const pendingList = authPage.getByTestId('checkout-conclude-dialog-pending');
    await expect(pendingList).toContainText(rentalTitle);
    await expect(pendingList.locator('li')).toHaveCount(pendingBefore.length);
    await expect(authPage.getByTestId('checkout-conclude-dialog-summary')).toContainText(CONCLUSION_NOTE);
    await authPage.getByTestId('checkout-conclude-dialog-confirm').click();
    await expect(authPage.getByTestId('checkout-concluded-label')).toContainText('Concluído por', { timeout: 20_000 });
    await expect(authPage.getByTestId('checkout-conclude-button')).toHaveCount(0);
    await expect(authPage.locator('[data-testid^="checkout-item-done-"]')).toHaveCount(0);

    const concluded = await apiGetCheckout(authApi, party.eventId);
    expect(concluded.status).toBe('Concluded');
    expect(concluded.counts?.pending, 'nenhum pendente depois de concluir').toBe(0);
    for (const before of pendingBefore) {
      const after = concluded.items.find((i) => i.id === before.id);
      expect(after, `"${before.title}" depois de concluir`).toMatchObject({
        status: 'NotDone',
        note: CONCLUSION_NOTE,
        resolvedByName: null,
        resolvedByTeam: false,
      });
    }
    expect(concluded.items.find((i) => i.id === chairItem!.id), 'o já marcado não muda').toMatchObject({ status: 'Done' });
    await expect(authPage.getByTestId(`checkout-item-note-${rentalItem!.id}`)).toHaveText(CONCLUSION_NOTE);
  });

  test('@flow E8: Financial sees the "Checkout" tab without any button and every write returns 403; company B gets 404 on every route of the checkout of A, and the item of A does not exist in the party of B', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    const party = await setupCheckoutParty(authApi);
    const generated = await apiGetCheckout(authApi, party.eventId);
    const item = generated.items.find((i) => i.status === 'Pending' && !i.isMandatory)!;
    expect(item, 'pré-condição: um item pendente').toBeTruthy();
    const snapshot = (c: EventCheckout) => c.items.map((i) => `${i.id}|${i.status}|${i.note ?? ''}`).sort();

    const sessions: RoleSession[] = [];
    const other = await signupNewTenant();
    const apiB = await createBearerApiContext(other.accessToken);
    try {
      // Financeiro de verdade: lê, e nenhuma escrita passa.
      const financial = await loginAsRole(tenant.tenantId, 'Financial');
      sessions.push(financial);
      expect((await apiGetCheckoutAvailability(financial.api, party.eventId)).available).toBe(true);
      const read = await apiGetCheckout(financial.api, party.eventId);
      expect(snapshot(read), 'o Financeiro lê a mesma lista').toEqual(snapshot(generated));
      for (const w of checkoutWrites(item.id)) {
        const res = await checkoutPost(financial.api, party.eventId, w.path, w.data);
        expect(res.status(), `Financeiro: POST checkout/${w.path}`).toBe(403);
      }
      expect(snapshot(await apiGetCheckout(authApi, party.eventId)), 'nada mudou').toEqual(snapshot(generated));

      const view = await openSessionPage(browser, financial.tokens);
      try {
        const page = view.page;
        await openCheckoutTab(page, party.eventId);
        await expect(page.getByTestId('checkout-counter')).toContainText(`0 de`);
        await expect(page.getByTestId(`checkout-item-${item.id}`)).toContainText(item.title);
        for (const testId of ['checkout-add-item-button', 'checkout-conclude-button', 'checkout-recalculate-button', 'checkout-reopen-button']) {
          await expect(page.getByTestId(testId), `Financeiro não tem ${testId}`).toHaveCount(0);
        }
        for (const prefix of ['done', 'partial', 'not-done', 'undo', 'dismiss', 'restore']) {
          await expect(page.locator(`[data-testid^="checkout-item-${prefix}-"]`), `Financeiro não tem "${prefix}"`).toHaveCount(0);
        }

        // Concluído pelo dono: o Financeiro vê o selo, sem "Reabrir".
        await apiCheckoutPost(authApi, party.eventId, 'conclude');
        await openCheckoutTab(page, party.eventId);
        await expect(page.getByTestId('checkout-concluded-label')).toContainText('Concluído por');
        await expect(page.getByTestId('checkout-reopen-button')).toHaveCount(0);
        const reopen = await checkoutPost(financial.api, party.eventId, 'reopen');
        expect(reopen.status(), 'Financeiro reabre').toBe(403);
        await apiCheckoutPost(authApi, party.eventId, 'reopen');
      } finally {
        await view.context.close();
      }
      const ownBefore = await apiGetCheckout(authApi, party.eventId);

      // Empresa B: 404 "Evento não encontrado" em toda rota do checkout da festa da A.
      const availabilityB = await getCheckoutAvailability(apiB, party.eventId);
      expect(availabilityB.status(), 'B: availability').toBe(404);
      expect(await apiErrorCodes(availabilityB)).toContain('Event.NotFound');
      const getB = await getCheckout(apiB, party.eventId);
      expect(getB.status(), 'B: GET').toBe(404);
      expect(await apiErrorCodes(getB)).toContain('Event.NotFound');
      for (const w of checkoutWrites(item.id)) {
        const res = await checkoutPost(apiB, party.eventId, w.path, w.data);
        expect(res.status(), `B: POST checkout/${w.path}`).toBe(404);
        expect(await apiErrorCodes(res), `B: POST checkout/${w.path}`).toContain('Event.NotFound');
      }
      expect(snapshot(await apiGetCheckout(authApi, party.eventId)), 'nada mudou na A').toEqual(snapshot(ownBefore));

      // O item da A na festa da própria B: "Item do checkout não encontrado".
      await apiTurnOnCheckout(apiB);
      const partyB = await setupCheckoutParty(apiB);
      const checkoutB = await apiGetCheckout(apiB, partyB.eventId);
      expect(checkoutB.items.some((i) => i.id === item.id), 'o item da A não está na festa da B').toBe(false);
      for (const path of [`items/${item.id}/resolve`, `items/${item.id}/restore`]) {
        const res = await checkoutPost(apiB, partyB.eventId, path, path.endsWith('resolve') ? { status: 'Done', note: null, rating: null } : undefined);
        expect(res.status(), `B: ${path} com o item da A`).toBe(404);
        expect(await apiErrorCodes(res)).toContain('EventCheckoutItem.NotFound');
      }
      expect(snapshot(await apiGetCheckout(authApi, party.eventId)), 'nada mudou na A').toEqual(snapshot(ownBefore));
    } finally {
      for (const session of sessions) await session.api.dispose();
      await apiB.dispose();
    }
  });

  test('@flow E10: canceling the party with the "Checkout" tab open refuses the next write with "Festa cancelada não tem checkout." and the tab disappears', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    await apiTurnOnCheckout(authApi);
    const party = await setupCheckoutParty(authApi);
    await openCheckoutTab(authPage, party.eventId);
    const open = await apiGetCheckout(authApi, party.eventId);
    const item = open.items.find((i) => i.status === 'Pending')!;

    // Cancelada em outra aba do navegador.
    await assertOk(
      await authApi.post(`/api/events/${party.eventId}/cancel`, { data: { reason: 'Cancelada no E2E do checkout' } }),
      'POST /api/events/{id}/cancel',
    );
    expect(await apiGetCheckoutAvailability(authApi, party.eventId)).toEqual({ available: false, reason: 'EventCanceled' });

    // A gravação seguinte, com a aba ainda aberta, é recusada com o motivo.
    await authPage.getByTestId('checkout-recalculate-button').click();
    await expect(snack(authPage, 'Festa cancelada não tem checkout.')).toBeVisible({ timeout: 20_000 });
    for (const w of [
      { path: 'refresh' },
      { path: `items/${item.id}/resolve`, data: { status: 'Done', note: null, rating: null } },
      { path: 'items', data: { title: 'Item depois de cancelar', description: null, kind: 'Task' } },
      { path: 'conclude' },
    ]) {
      const res = await checkoutPost(authApi, party.eventId, w.path, w.data);
      expect(res.status(), `POST checkout/${w.path} na festa cancelada`).toBe(409);
      expect(await apiErrorCodes(res)).toContain('EventCheckout.EventCanceled');
    }

    // Reaberta a festa, a aba não aparece mais.
    await openEventDetailAfterAvailability(authPage, party.eventId);
    await expect(checkoutTab(authPage)).toHaveCount(0);
  });

  test('@flow E10: an operational record (external commitment, schedule block) has no "Checkout" tab and every write returns 409 "só festa com equipe em campo"', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiTurnOnCheckout(authApi);
    for (const [i, kind] of (['ExternalCommitment', 'ScheduleBlock'] as const).entries()) {
      const created = await authApi.post('/api/events/operational', {
        data: {
          kind,
          eventDate: tenantDayPlus(40 + i),
          startTime: '09:00',
          endTime: '12:00',
          location: `Registro operacional E2E ${uniqueSuffix()}`,
          childrenCount: 10,
        },
      });
      await assertOk(created, `POST /api/events/operational (${kind})`);
      const { id } = await readJson<{ id: string }>(created);

      expect(await apiGetCheckoutAvailability(authApi, id), `${kind}: availability`).toEqual({
        available: false,
        reason: 'KindNotSupported',
      });
      for (const w of [{ path: 'refresh' }, { path: 'items', data: { title: 'Item no registro', description: null, kind: 'Task' } }, { path: 'conclude' }]) {
        const res = await checkoutPost(authApi, id, w.path, w.data);
        expect(res.status(), `${kind}: POST checkout/${w.path}`).toBe(409);
        expect(await apiErrorCodes(res)).toContain('EventCheckout.KindNotSupported');
      }

      await openEventDetailAfterAvailability(authPage, id);
      await expect(checkoutTab(authPage), `${kind}: sem a aba`).toHaveCount(0);
    }
  });

  test('@flow E10: with the checkout off in the company the party has no "Checkout" tab, the GET answers "desligado" without creating the list and every write returns 409; turning it on brings the tab back', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    // Empresa nova: o checkout nasce desligado (decisão 7).
    const party = await setupCheckoutParty(authApi);

    expect(await apiGetCheckoutAvailability(authApi, party.eventId)).toEqual({ available: false, reason: 'Disabled' });
    const off = await apiGetCheckout(authApi, party.eventId);
    expect(off.enabled, 'GET com o checkout desligado').toBe(false);
    expect(off.items, 'sem lista').toEqual([]);
    for (const w of [{ path: 'refresh' }, { path: 'items', data: { title: 'Item desligado', description: null, kind: 'Task' } }, { path: 'conclude' }]) {
      const res = await checkoutPost(authApi, party.eventId, w.path, w.data);
      expect(res.status(), `POST checkout/${w.path} desligado`).toBe(409);
      expect(await apiErrorCodes(res)).toContain('EventCheckout.Disabled');
    }
    await openEventDetailAfterAvailability(authPage, party.eventId);
    await expect(checkoutTab(authPage)).toHaveCount(0);

    // Ligado, a mesma festa ganha a aba e a lista nasce na primeira abertura.
    await apiTurnOnCheckout(authApi);
    expect(await apiGetCheckoutAvailability(authApi, party.eventId)).toEqual({ available: true, reason: null });
    await openCheckoutTab(authPage, party.eventId);
    await expect(authPage.getByTestId('checkout-group-material')).toContainText(`Recolher ${party.productName}`);
  });
});
