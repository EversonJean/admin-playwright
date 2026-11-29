import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateEventCategory } from '../../helpers/api-entities';
import { uniqueSuffix } from '../../helpers/rain-plan';
import {
  addItemBody,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateRepertoireSlot,
  apiDeactivateGame,
  apiGetRepertoire,
  boardTab,
  itemByTitle,
  openRepertoireTab,
  putRepertoireTemplate,
  setupRepertoireParty,
  updateItemBody,
} from '../../helpers/repertoire';
import { assertOk } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.12 — Repertório da festa
 * Diagrama: docs/fluxos/negocio-6.12-repertorio-da-festa.mmd
 * Plano: docs/implementar/PLANO-REPERTORIO-DA-FESTA.md §4 (RP-B, Etapa 300),
 * decisões 6 e 19. Registro e2e: E15 e E16.
 */
test.describe('Fluxo 6.12 — Repertório da festa', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E15 — §4 regra 1; decisões 6 (nasce na 1ª escrita) e 19 (modo do modelo vira o da festa).
  test('@flow E15: the category template shows as an unsaved draft in the right slots (no slot -> first slot, inactive and not contracted left out); the first change saves it, and changing the template later does not change the party', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    const s = uniqueSuffix();
    // "A" vem antes de "Z" por nome: o item sem bloco cai no A (o primeiro).
    const slotA = await apiCreateRepertoireSlot(authApi, `Brincadeiras A ${s}`);
    const slotZ = await apiCreateRepertoireSlot(authApi, `Brincadeiras Z ${s}`);
    const slotOut = await apiCreateRepertoireSlot(authApi, `Brincadeiras fora ${s}`);

    const pinned = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const noSlot = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const inactive = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    const outOfParty = await apiCreateGame(authApi, { name: `Caça ao tesouro ${s}` });
    const reserve = await apiCreateGame(authApi, { name: `Telefone sem fio ${s}` });

    const category = await apiCreateEventCategory(authApi, { group: 'Festa' });
    await assertOk(
      await putRepertoireTemplate(authApi, category.id, {
        editMode: 'ManagerBase',
        acceptsSuggestions: false,
        items: [
          { gameId: pinned.id, slotActivityId: slotZ.id, role: 'Main', isPinned: true },
          { gameId: noSlot.id, slotActivityId: null, role: 'Main', isPinned: false },
          { gameId: inactive.id, slotActivityId: slotA.id, role: 'Main', isPinned: false },
          { gameId: outOfParty.id, slotActivityId: slotOut.id, role: 'Main', isPinned: false },
          { gameId: reserve.id, slotActivityId: null, role: 'Reserve', isPinned: false },
        ],
      }),
      'gravar o modelo de repertório da categoria',
    );
    await apiDeactivateGame(authApi, inactive.id);

    const eventId = await setupRepertoireParty(authApi, { slotIds: [slotA.id, slotZ.id], eventCategoryId: category.id });
    const url = adminRepertoireUrl(eventId);

    // Rascunho: nada gravado, cada brincadeira do modelo no bloco certo.
    const draft = await apiGetRepertoire(authApi, url);
    expect(draft.isMaterialized, 'rascunho não gravado').toBe(false);
    expect(draft.id).toBeNull();
    expect(draft.items.map((i) => i.title).sort()).toEqual([pinned.name, noSlot.name, reserve.name].sort());
    for (const item of draft.items) {
      expect(item.id, `${item.title}: sem id no rascunho`).toBeNull();
      expect(item.templateItemId, `${item.title}: com o item do modelo`).not.toBeNull();
      expect(item.source, item.title).toBe('Template');
    }
    const draftPinned = itemByTitle(draft, pinned.name);
    const draftNoSlot = itemByTitle(draft, noSlot.name);
    const draftReserve = itemByTitle(draft, reserve.name);
    expect(draftPinned.slotActivityId, 'o item com bloco cai no bloco dele').toBe(slotZ.id);
    expect(draftPinned.isPinned).toBe(true);
    expect(draftNoSlot.slotActivityId, 'sem bloco: o primeiro bloco da festa por nome').toBe(slotA.id);
    expect(draftReserve.role).toBe('Reserve');
    expect(draftReserve.slotActivityId).toBe(slotA.id);

    await openRepertoireTab(authPage, eventId);
    await expect(authPage.getByTestId('repertoire-tab-draft')).toContainText('Modelo da categoria, ainda não gravado.');
    const pinnedKey = `template:${draftPinned.templateItemId}`;
    await expect(authPage.getByTestId(`repertoire-slot-${slotZ.id}`)).toContainText(pinned.name);
    await expect(authPage.getByTestId(`repertoire-slot-${slotA.id}`)).toContainText(noSlot.name);
    await expect(authPage.getByTestId(`repertoire-item-pinned-${pinnedKey}`)).toBeVisible();
    await expect(authPage.getByTestId(`repertoire-item-source-${pinnedKey}`)).toHaveText('Do modelo da categoria');
    const board = authPage.getByTestId('repertoire-board');
    await expect(board).not.toContainText(inactive.name);
    await expect(board).not.toContainText(outOfParty.name);
    await boardTab(authPage, 'Reserva').click();
    await expect(authPage.getByTestId(`repertoire-reserve-slot-${slotA.id}`)).toContainText(reserve.name);
    await boardTab(authPage, 'Principal').click();

    // A primeira mudança (desafixar) grava o repertório junto com o modelo.
    await authPage.getByTestId(`repertoire-item-pin-${pinnedKey}`).click();
    await expect(snack(authPage, 'Brincadeira desafixada')).toBeVisible();
    await expect(authPage.getByTestId('repertoire-tab-draft')).toHaveCount(0);

    const saved = await apiGetRepertoire(authApi, url);
    expect(saved.isMaterialized, 'gravado na primeira mudança').toBe(true);
    expect(saved.items.map((i) => i.title).sort()).toEqual([pinned.name, noSlot.name, reserve.name].sort());
    for (const item of saved.items) {
      expect(item.id, `${item.title}: gravado`).not.toBeNull();
      expect(item.source, item.title).toBe('Template');
    }
    expect(itemByTitle(saved, pinned.name).isPinned, 'a mudança pedida foi aplicada').toBe(false);
    expect(itemByTitle(saved, pinned.name).templateItemId).toBe(draftPinned.templateItemId);
    expect(saved.editMode, 'decisão 19: o modo do modelo vira o da festa').toBe('ManagerBase');
    expect(saved.acceptsSuggestions).toBe(false);

    await authPage.reload();
    await expect(authPage.getByTestId('repertoire-tab-summary')).toBeVisible({ timeout: 20_000 });
    await expect(authPage.getByTestId('repertoire-tab-draft')).toHaveCount(0);

    // Mudar o modelo depois não muda a festa já gravada (mas muda a festa nova).
    await assertOk(
      await putRepertoireTemplate(authApi, category.id, {
        editMode: 'Open',
        acceptsSuggestions: true,
        items: [{ gameId: reserve.id, slotActivityId: slotA.id, role: 'Main', isPinned: true }],
      }),
      'mudar o modelo da categoria',
    );
    const after = await apiGetRepertoire(authApi, url);
    expect(after.items.map((i) => `${i.title}|${i.role}|${i.slotActivityId}`).sort()).toEqual(
      saved.items.map((i) => `${i.title}|${i.role}|${i.slotActivityId}`).sort(),
    );
    expect(after.editMode).toBe('ManagerBase');
    expect(after.acceptsSuggestions).toBe(false);

    const fresh = await setupRepertoireParty(authApi, { slotIds: [slotA.id], eventCategoryId: category.id });
    const freshDraft = await apiGetRepertoire(authApi, adminRepertoireUrl(fresh));
    expect(freshDraft.isMaterialized).toBe(false);
    expect(freshDraft.items.map((i) => `${i.title}|${i.role}`)).toEqual([`${reserve.name}|Main`]);
  });

  // E16 — §4 "Telas" (só leitura sem events.update / eventcategories.manage) e "Testes" (cross-tenant).
  test('@flow E16: with real users the Financial sees the tab read-only and gets 403 on every write, the Manager sees the category template read-only, and company B neither opens the party nor writes to the repertoire of company A', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi);
    const game = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const category = await apiCreateEventCategory(authApi, { group: 'Festa' });
    await assertOk(
      await putRepertoireTemplate(authApi, category.id, {
        editMode: 'Open',
        acceptsSuggestions: true,
        items: [{ gameId: game.id, slotActivityId: slot.id, role: 'Main', isPinned: false }],
      }),
      'gravar o modelo',
    );
    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventCategoryId: category.id });
    const url = adminRepertoireUrl(eventId);
    const freeTitle = `Mímica ${s}`;
    const { item } = await apiAddItem(
      authApi,
      url,
      addItemBody({ slotActivityId: slot.id, title: freeTitle, durationMinutes: 10 }),
      freeTitle,
    );
    const before = await apiGetRepertoire(authApi, url);
    const snapshot = (rep: typeof before) =>
      rep.items.map((i) => `${i.id}|${i.title}|${i.durationMinutes}|${i.isPinned}|${i.status}`).sort();

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const manager = await loginAsRole(tenant.tenantId, 'Manager');
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      // Financeiro: lê, sem poder alterar.
      const read = await apiGetRepertoire(financial.api, url);
      expect(read.canEdit, 'Financeiro não edita').toBe(false);
      const writes = [
        ['materialize', () => financial.api.post(`${url}/materialize`)],
        [
          'settings',
          () =>
            financial.api.put(`${url}/settings`, {
              data: { editMode: 'Locked', acceptsSuggestions: false, responsibleCollaboratorId: null },
            }),
        ],
        ['POST item', () => financial.api.post(`${url}/items`, { data: addItemBody({ slotActivityId: slot.id, gameId: game.id }) })],
        ['PUT item', () => financial.api.put(`${url}/items/${item.id}`, { data: updateItemBody(item, { durationMinutes: 25 }) })],
        ['DELETE item', () => financial.api.delete(`${url}/items/${item.id}`)],
        ['pin', () => financial.api.post(`${url}/items/${item.id}/pin`)],
        ['unpin', () => financial.api.post(`${url}/items/${item.id}/unpin`)],
      ] as const;
      for (const [what, call] of writes) {
        expect((await call()).status(), `Financeiro: ${what}`).toBe(403);
      }
      expect(snapshot(await apiGetRepertoire(authApi, url)), 'nada mudou com o Financeiro').toEqual(snapshot(before));

      const financialView = await openSessionPage(browser, financial.tokens);
      try {
        await openRepertoireTab(financialView.page, eventId);
        await expect(financialView.page.getByTestId('repertoire-tab-readonly')).toContainText(
          'Só leitura: seu perfil não pode alterar o repertório.',
        );
        await expect(financialView.page.getByTestId(`repertoire-item-${item.id}`)).toBeVisible();
        await expect(financialView.page.getByTestId('repertoire-tab-settings')).toHaveCount(0);
        await expect(financialView.page.getByTestId(`repertoire-slot-add-main-${slot.id}`)).toHaveCount(0);
        await expect(financialView.page.getByTestId(`repertoire-item-edit-${item.id}`)).toHaveCount(0);
        await expect(financialView.page.getByTestId(`repertoire-item-pin-${item.id}`)).toHaveCount(0);
      } finally {
        await financialView.context.close();
      }

      // Gestor (Manager): lê o modelo do tipo de evento, sem gravar.
      const templateUrl = `/api/event-categories/${category.id}/repertoire-template`;
      await assertOk(await manager.api.get(templateUrl), 'Manager lê o modelo');
      const managerPut = await putRepertoireTemplate(manager.api, category.id, {
        editMode: 'Locked',
        acceptsSuggestions: false,
        items: [],
      });
      expect(managerPut.status(), 'Manager não grava o modelo').toBe(403);

      const managerView = await openSessionPage(browser, manager.tokens);
      try {
        await managerView.page.goto(`/app/settings/event-categories/${category.id}`);
        await expect(managerView.page.getByTestId('category-repertoire-section')).toBeVisible({ timeout: 20_000 });
        await expect(managerView.page.getByTestId('category-repertoire-readonly')).toBeVisible({ timeout: 20_000 });
        await expect(managerView.page.getByTestId('category-repertoire-list')).toContainText(game.name);
        await expect(managerView.page.getByTestId('category-repertoire-save')).toHaveCount(0);
      } finally {
        await managerView.context.close();
      }

      // Empresa B: a festa, o modelo e o repertório da empresa A não existem para ela.
      const crossTenant = [
        ['GET repertório', () => otherApi.get(url)],
        ['materialize', () => otherApi.post(`${url}/materialize`)],
        ['POST item', () => otherApi.post(`${url}/items`, { data: addItemBody({ slotActivityId: slot.id, title: `Intrusa ${s}`, durationMinutes: 10 }) })],
        ['PUT item', () => otherApi.put(`${url}/items/${item.id}`, { data: updateItemBody(item, { durationMinutes: 30 }) })],
        ['DELETE item', () => otherApi.delete(`${url}/items/${item.id}`)],
        [
          'settings',
          () =>
            otherApi.put(`${url}/settings`, {
              data: { editMode: 'Locked', acceptsSuggestions: false, responsibleCollaboratorId: null },
            }),
        ],
        ['GET evento', () => otherApi.get(`/api/events/${eventId}`)],
        ['GET modelo', () => otherApi.get(templateUrl)],
      ] as const;
      for (const [what, call] of crossTenant) {
        expect((await call()).status(), `empresa B: ${what}`).toBe(404);
      }
      expect(snapshot(await apiGetRepertoire(authApi, url)), 'nada mudou com a empresa B').toEqual(snapshot(before));
      const stillOpen = await apiGetRepertoire(authApi, url);
      expect(stillOpen.editMode).toBe('Open');
    } finally {
      await financial.api.dispose();
      await manager.api.dispose();
      await otherApi.dispose();
    }
  });
});
