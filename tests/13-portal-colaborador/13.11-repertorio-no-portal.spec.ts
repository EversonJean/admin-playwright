import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiCompleteOnboarding,
  apiCreateEventCategory,
  apiListNotifications,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import { apiAssignCollaborator } from '../../helpers/api-event-flow';
import { setupUnassignedPortalCollaborator, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  addItemBody,
  addPortalTeamMember,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateRepertoireSlot,
  apiDeactivateGame,
  apiGetRepertoire,
  expectRefused,
  freshSessionTokens,
  itemByTitle,
  openPortalRepertoire,
  portalRepertoireUrl,
  putRepertoireTemplate,
  setupRepertoireParty,
  type EventRepertoire,
  updateItemBody,
} from '../../helpers/repertoire';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { loginAsRole, openSessionPage, portalDeclineEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 13.11 — Repertório da festa no Portal
 * Diagrama: docs/fluxos/negocio-13.11-repertorio-no-portal.mmd
 * Plano: docs/implementar/PLANO-REPERTORIO-DA-FESTA.md §5 (RP-C, Etapa 301),
 * decisão 18. Registro e2e: E17, E19, E20 e E21; cobre também o E1 (com o
 * 6.23: líder define, outro recreador sugere, o líder aceita, o gestor recebe o
 * aviso) e o E2 (o não responsável só sugere; lista travada; escala recusada).
 */

/** "dd/MM" de uma data ISO (YYYY-MM-DD), como o `DatePipe` mostra a data local. */
function ddMM(iso: string): string {
  const [, month, day] = iso.split('-');
  return `${day}/${month}`;
}

test.describe('Fluxo 13.11 — Repertório da festa no Portal', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E17 — §5 regras 1, 2 e 4 e a tabela de avisos (RepertoireReviewRequested).
  test('@flow E17: with real Portal users the leader searches the bank (active only, no cost), adds and marks "Definido"; the helper suggests, a colleague votes, the leader accepts one and discards the other with a reason; the manager gets "Repertório para avaliar"; a declined assignment does not see the repertoire', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi);
    const chosen = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const accepted = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const discarded = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    const inactive = await apiCreateGame(authApi, { name: `Pique-esconde ${s}` });
    await apiDeactivateGame(authApi, inactive.id);

    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(12) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const colleague = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const declined = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const outsider = await setupUnassignedPortalCollaborator(authApi, tenant.tenantId);
    const purl = portalRepertoireUrl(eventId);

    try {
      // O banco pelo Portal: só as ativas, sem custo de produto.
      const gamesRes = await leader.portal.api.get(`${purl}/games`);
      await assertOk(gamesRes, 'GET portal games');
      const bank = await unwrapList<{ id: string; name: string }>(gamesRes);
      const bankIds = bank.map((g) => g.id);
      expect(bankIds).toEqual(expect.arrayContaining([chosen.id, accepted.id, discarded.id]));
      expect(bankIds, 'brincadeira inativa fora do banco do Portal').not.toContain(inactive.id);
      expect(JSON.stringify(bank), 'sem custo no banco do Portal').not.toMatch(/"[a-zA-Z]*(cost|price)[a-zA-Z]*"\s*:/i);

      // O líder (responsável: nenhum escolhido, valem os líderes) inclui pela tela.
      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = leaderView.page;
        await openPortalRepertoire(page, eventId);
        await expect(page.getByTestId('portal-repertoire-role-responsible')).toContainText(
          'Você é o responsável: defina as brincadeiras e decida as sugestões da equipe.',
        );
        await page.getByTestId(`repertoire-slot-add-main-${slot.id}`).click();
        const search = page.getByTestId('repertoire-item-game');
        await search.click();
        await search.fill(chosen.name);
        await page.getByTestId(`repertoire-item-game-option-${chosen.id}`).click();
        await page.getByTestId('repertoire-item-save').click();
        await expect(snack(page, 'Brincadeira adicionada')).toBeVisible();

        let rep = await apiGetRepertoire(leader.portal.api, purl);
        const chosenItem = itemByTitle(rep, chosen.name);
        expect(chosenItem.status, 'o responsável inclui já definida').toBe('Defined');
        await expect(page.getByTestId(`repertoire-item-${chosenItem.id}`)).toBeVisible();

        // O apoio sugere duas; o colega vota numa.
        const suggestion = await apiAddItem(
          helper.portal.api,
          purl,
          addItemBody({ slotActivityId: slot.id, gameId: accepted.id }),
          accepted.name,
        );
        expect(suggestion.item.status, 'o apoio só sugere').toBe('Suggested');
        const toDiscard = await apiAddItem(
          helper.portal.api,
          purl,
          addItemBody({ slotActivityId: slot.id, gameId: discarded.id }),
          discarded.name,
        );
        expect(toDiscard.item.status).toBe('Suggested');
        await assertOk(await colleague.portal.api.post(`${purl}/items/${suggestion.item.id}/vote`), 'o colega vota');
        rep = await apiGetRepertoire(leader.portal.api, purl);
        expect(itemByTitle(rep, accepted.name).voteCount).toBe(1);

        // O líder aceita uma e descarta a outra com motivo.
        await page.reload();
        await expect(page.getByTestId('portal-repertoire-summary')).toBeVisible({ timeout: 20_000 });
        await page.getByTestId(`repertoire-item-accept-${suggestion.item.id}`).click();
        await expect(snack(page, 'Sugestão aceita: entrou como definida')).toBeVisible();
        await page.getByTestId(`repertoire-item-discard-${toDiscard.item.id}`).click();
        await page.getByTestId('repertoire-note-text').fill('Muito agitada para a idade');
        await page.getByTestId('repertoire-note-confirm').click();
        await expect(snack(page, 'Sugestão descartada')).toBeVisible();
        await expect(page.getByTestId('repertoire-board-discarded')).toContainText('Sugestões descartadas (1)');
        await expect(page.getByTestId(`repertoire-discarded-reason-${toDiscard.item.id}`)).toHaveText(
          'Motivo: Muito agitada para a idade',
        );

        // "Marcar definido", com a confirmação.
        await page.getByTestId('portal-repertoire-define').click();
        await expect(page.getByTestId('confirm-message')).toContainText(
          'O gestor recebe o aviso para avaliar. Dá para mudar depois, e nada fica travado.',
        );
        await page.getByTestId('confirm-ok').click();
        await expect(snack(page, 'Repertório marcado como definido')).toBeVisible();
        await expect(page.getByTestId('portal-repertoire-defined')).toContainText(
          'Definido. O gestor pode avaliar, e nada fica travado.',
        );
      } finally {
        await leaderView.context.close();
      }

      const final = await apiGetRepertoire(authApi, adminRepertoireUrl(eventId));
      expect(final.status).toBe('Defined');
      expect(itemByTitle(final, chosen.name).status).toBe('Defined');
      expect(itemByTitle(final, accepted.name).status, 'a aceita entra definida').toBe('Defined');
      const gone = itemByTitle(final, discarded.name);
      expect(gone.status).toBe('Discarded');
      expect(gone.discardReason).toBe('Muito agitada para a idade');

      // O sino do gestor.
      const notices = await apiListNotifications(authApi);
      const review = notices.filter((n) => n.type === 'RepertoireReviewRequested' && n.contextEntityId === eventId);
      expect(review, 'o gestor recebe o aviso para avaliar').toHaveLength(1);
      expect(review[0]!.title).toBe('Repertório para avaliar');

      // Escala recusada e não escalado: o mesmo 404, sem nada do repertório.
      await portalDeclineEvent(declined.portal.api, eventId);
      for (const [who, api] of [
        ['escala recusada', declined.portal.api],
        ['não escalado', outsider.portal.api],
      ] as const) {
        await expectRefused(await api.get(purl), 404, 'Repertoire.NotFound', `${who}: GET`);
        await expectRefused(
          await api.post(`${purl}/items`, { data: addItemBody({ slotActivityId: slot.id, gameId: chosen.id }) }),
          404,
          'Repertoire.NotFound',
          `${who}: POST item`,
        );
      }
      const declinedView = await openSessionPage(browser, declined.portal.tokens);
      try {
        await declinedView.page.goto(`/portal/events/${eventId}/repertoire`);
        await expect(declinedView.page.getByTestId('portal-repertoire-not-found')).toContainText(
          'Este repertório não está disponível para você',
          { timeout: 20_000 },
        );
        await expect(declinedView.page.getByTestId('repertoire-board')).toHaveCount(0);
      } finally {
        await declinedView.context.close();
      }
    } finally {
      for (const member of [leader, helper, colleague, declined, outsider]) await member.portal.api.dispose();
    }
  });

  // E19 — §5 regra 1 (matriz por modo) e decisão 18 (ManagerBase fixa o do gestor e o do modelo).
  test('@flow E19: mode matrix with real users — the contributor gets 403 to define or accept; in ManagerBase the manager item and the template item are 409 ItemPinned for the team; Locked without suggestions is read-only (403 NotAllowedInMode); Locked with suggestions makes everyone only suggest and the manager decides', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi);
    const fromTemplate = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const byHelper = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const byManager = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    const byLeader = await apiCreateGame(authApi, { name: `Mímica ${s}` });
    const lockedLeader = await apiCreateGame(authApi, { name: `Pique-pega ${s}` });
    const lockedHelper = await apiCreateGame(authApi, { name: `Morto-vivo ${s}` });
    const category = await apiCreateEventCategory(authApi, { group: 'Festa' });
    await assertOk(
      await putRepertoireTemplate(authApi, category.id, {
        editMode: 'Open',
        acceptsSuggestions: true,
        items: [{ gameId: fromTemplate.id, slotActivityId: slot.id, role: 'Main', isPinned: false }],
      }),
      'gravar o modelo',
    );
    const eventId = await setupRepertoireParty(authApi, {
      slotIds: [slot.id],
      eventCategoryId: category.id,
      eventDate: tenantDayPlus(14),
    });
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const setMode = async (editMode: 'Open' | 'ManagerBase' | 'Locked', acceptsSuggestions: boolean) =>
      assertOk(
        await authApi.put(`${url}/settings`, { data: { editMode, acceptsSuggestions, responsibleCollaboratorId: null } }),
        `modo ${editMode}${acceptsSuggestions ? ' com sugestões' : ''}`,
      );

    try {
      // Open: o contribuidor só sugere; definir e aceitar são do responsável.
      const suggestion = await apiAddItem(
        helper.portal.api,
        purl,
        addItemBody({ slotActivityId: slot.id, gameId: byHelper.id }),
        byHelper.name,
      );
      expect(suggestion.item.status).toBe('Suggested');
      await expectRefused(await helper.portal.api.post(`${purl}/define`), 403, 'Repertoire.NotAllowedInMode', 'apoio define');
      await expectRefused(
        await helper.portal.api.post(`${purl}/items/${suggestion.item.id}/accept`),
        403,
        'Repertoire.NotAllowedInMode',
        'apoio aceita',
      );
      const helperView = await openSessionPage(browser, helper.portal.tokens);
      try {
        await openPortalRepertoire(helperView.page, eventId);
        await expect(helperView.page.getByTestId('portal-repertoire-role-contributor')).toContainText(
          'Sugira brincadeiras e vote nas dos colegas.',
        );
        await expect(helperView.page.getByTestId('portal-repertoire-define')).toHaveCount(0);
        await expect(helperView.page.getByTestId(`repertoire-item-accept-${suggestion.item.id}`)).toHaveCount(0);
      } finally {
        await helperView.context.close();
      }

      // ManagerBase: o do gestor e o do modelo ficam fixos para a equipe.
      await setMode('ManagerBase', true);
      const managerItem = await apiAddItem(authApi, url, addItemBody({ slotActivityId: slot.id, gameId: byManager.id }), byManager.name);
      expect(managerItem.item.status).toBe('Defined');
      const asLeader = await apiGetRepertoire(leader.portal.api, purl);
      const templateItem = itemByTitle(asLeader, fromTemplate.name);
      expect(itemByTitle(asLeader, byManager.name).isFixedForTeam, 'item do gestor fixo para a equipe').toBe(true);
      expect(templateItem.isFixedForTeam, 'item do modelo fixo para a equipe').toBe(true);
      await expectRefused(
        await leader.portal.api.delete(`${purl}/items/${managerItem.item.id}`),
        409,
        'Repertoire.ItemPinned',
        'líder remove o item do gestor',
      );
      await expectRefused(
        await leader.portal.api.put(`${purl}/items/${templateItem.id}`, {
          data: { ...updateItemBody(templateItem), role: 'Reserve' },
        }),
        409,
        'Repertoire.ItemPinned',
        'líder passa o item do modelo para reserva',
      );
      const own = await apiAddItem(leader.portal.api, purl, addItemBody({ slotActivityId: slot.id, gameId: byLeader.id }), byLeader.name);
      expect(own.item.status, 'o que o líder inclui entra definido').toBe('Defined');
      expect(own.item.canModify, 'e continua editável por ele').toBe(true);
      await assertOk(await leader.portal.api.delete(`${purl}/items/${own.item.id}`), 'o líder tira o próprio item');

      // Locked sem sugestões: a equipe só lê.
      await setMode('Locked', false);
      for (const [who, api, game] of [
        ['líder', leader.portal.api, lockedLeader],
        ['apoio', helper.portal.api, lockedHelper],
      ] as const) {
        await expectRefused(
          await api.post(`${purl}/items`, { data: addItemBody({ slotActivityId: slot.id, gameId: game.id }) }),
          403,
          'Repertoire.NotAllowedInMode',
          `${who} inclui com a lista fechada`,
        );
        const read = await apiGetRepertoire(api, purl);
        expect(read.access.readOnlyReason, `${who}: só leitura`).toBe('ModeLocked');
      }
      const lockedView = await openSessionPage(browser, await freshSessionTokens(helper.portal.email));
      try {
        await openPortalRepertoire(lockedView.page, eventId);
        await expect(lockedView.page.getByTestId('portal-repertoire-readonly-mode')).toContainText(
          'O gestor fechou esta lista: só ele altera.',
        );
        await expect(lockedView.page.getByTestId(`repertoire-slot-add-main-${slot.id}`)).toHaveCount(0);
      } finally {
        await lockedView.context.close();
      }

      // Locked com sugestões: todos só sugerem, inclusive o líder, e o gestor decide.
      await setMode('Locked', true);
      const leaderSuggestion = await apiAddItem(
        leader.portal.api,
        purl,
        addItemBody({ slotActivityId: slot.id, gameId: lockedLeader.id }),
        lockedLeader.name,
      );
      expect(leaderSuggestion.item.status, 'o líder também só sugere').toBe('Suggested');
      const helperSuggestion = await apiAddItem(
        helper.portal.api,
        purl,
        addItemBody({ slotActivityId: slot.id, gameId: lockedHelper.id }),
        lockedHelper.name,
      );
      expect(helperSuggestion.item.status).toBe('Suggested');
      await expectRefused(
        await leader.portal.api.post(`${purl}/items/${helperSuggestion.item.id}/accept`),
        403,
        'Repertoire.NotAllowedInMode',
        'líder aceita com a lista fechada',
      );
      const decided = await authApi.post(`${url}/items/${helperSuggestion.item.id}/accept`);
      await assertOk(decided, 'o gestor aceita');
      expect(itemByTitle(await readJson<EventRepertoire>(decided), lockedHelper.name).status).toBe('Defined');
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });

  // E20 — §5 regra 3 (congelamento às 0 h da véspera, no fuso do tenant; o gestor ainda grava).
  test('@flow E20: with REPERTOIRE_FREEZE_DAY_BEFORE on, tomorrow party refuses the team with 409 Frozen and shows "Lista fechada desde 0 h de …", the party after tomorrow accepts, and the manager still writes', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiSetSettingParameter(authApi, 'REPERTOIRE_FREEZE_DAY_BEFORE', 'true');
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi);
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const managerGame = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const today = tenantDayPlus(0);
    const tomorrow = tenantDayPlus(1);
    const frozenParty = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tomorrow });
    const openParty = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(2) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, frozenParty, { isLeader: true });
    await apiAssignCollaborator(authApi, openParty, leader.collaboratorId, { isLeader: true });

    try {
      const frozenUrl = portalRepertoireUrl(frozenParty);
      await expectRefused(
        await leader.portal.api.post(`${frozenUrl}/items`, { data: addItemBody({ slotActivityId: slot.id, gameId: game.id }) }),
        409,
        'Repertoire.Frozen',
        'equipe na véspera',
      );
      const frozen = await apiGetRepertoire(leader.portal.api, frozenUrl);
      expect(frozen.review.isFrozen).toBe(true);
      expect(frozen.review.freezesOn, 'fecha às 0 h de hoje, a véspera').toBe(today);
      expect(frozen.access.readOnlyReason).toBe('Frozen');
      expect(frozen.items).toHaveLength(0);

      const openUrl = portalRepertoireUrl(openParty);
      const added = await apiAddItem(leader.portal.api, openUrl, addItemBody({ slotActivityId: slot.id, gameId: game.id }), game.name);
      expect(added.item.status, 'a festa de depois de amanhã aceita').toBe('Defined');
      expect(added.repertoire.review.isFrozen).toBe(false);
      expect(added.repertoire.review.freezesOn).toBe(tomorrow);

      const byManager = await apiAddItem(
        authApi,
        adminRepertoireUrl(frozenParty),
        addItemBody({ slotActivityId: slot.id, gameId: managerGame.id }),
        managerGame.name,
      );
      expect(byManager.item.status, 'o gestor grava na véspera').toBe('Defined');

      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        await openPortalRepertoire(view.page, frozenParty);
        await expect(view.page.getByTestId('portal-repertoire-readonly-frozen')).toContainText(
          `Lista fechada desde 0 h de ${ddMM(today)}.`,
        );
        await expect(view.page.getByTestId(`repertoire-slot-add-main-${slot.id}`)).toHaveCount(0);
        await openPortalRepertoire(view.page, openParty);
        await expect(view.page.getByTestId('portal-repertoire-freeze-hint')).toContainText(
          `A lista fecha às 0 h de ${ddMM(tomorrow)}, véspera da festa.`,
        );
        await expect(view.page.getByTestId(`repertoire-slot-add-main-${slot.id}`)).toBeVisible();
      } finally {
        await view.context.close();
      }
    } finally {
      await leader.portal.api.dispose();
    }
  });

  // E21 — §5 "Testes" (permission): o gestor nas rotas do Portal; o Financeiro nas decisões.
  test('@flow E21: the manager gets 403 on the Portal routes, and the Financial gets 403 on approve, request-change, define, accept and discard, changing nothing', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi);
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const suggested = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(12) });
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const financial = await loginAsRole(tenant.tenantId, 'Financial');

    try {
      const defined = await apiAddItem(leader.portal.api, purl, addItemBody({ slotActivityId: slot.id, gameId: game.id }), game.name);
      const pending = await apiAddItem(
        helper.portal.api,
        purl,
        addItemBody({ slotActivityId: slot.id, gameId: suggested.id }),
        suggested.name,
      );
      await assertOk(await leader.portal.api.post(`${purl}/define`), 'o líder define');

      // O gestor (dono da empresa) não usa as rotas do Portal.
      expect((await authApi.get(purl)).status(), 'gestor no GET do Portal').toBe(403);
      expect(
        (await authApi.post(`${purl}/items`, { data: addItemBody({ slotActivityId: slot.id, gameId: game.id }) })).status(),
        'gestor no POST do Portal',
      ).toBe(403);
      expect((await authApi.post(`${purl}/define`)).status(), 'gestor no define do Portal').toBe(403);

      // O Financeiro lê, sem avaliar nem decidir.
      expect((await apiGetRepertoire(financial.api, url)).access.canApprove).toBe(false);
      const decisions = [
        ['approve', () => financial.api.post(`${url}/approve`)],
        ['request-change', () => financial.api.post(`${url}/items/${defined.item.id}/request-change`, { data: { note: 'Troque' } })],
        ['define', () => financial.api.post(`${url}/define`)],
        ['accept', () => financial.api.post(`${url}/items/${pending.item.id}/accept`)],
        ['discard', () => financial.api.post(`${url}/items/${pending.item.id}/discard`, { data: { discardReason: 'Não' } })],
      ] as const;
      for (const [what, call] of decisions) {
        expect((await call()).status(), `Financeiro: ${what}`).toBe(403);
      }
      const after = await apiGetRepertoire(authApi, url);
      expect(after.status, 'continua definido').toBe('Defined');
      expect(itemByTitle(after, suggested.name).status, 'a sugestão segue sem decisão').toBe('Suggested');
      expect(itemByTitle(after, game.name).changeRequestNote).toBeNull();
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
      await financial.api.dispose();
    }
  });

  // E21 (parte) — "usuário do Portal sem portal.repertoirewrite lê e recebe 403 em toda escrita".
  // Não há como montar esse usuário de verdade: a permission vem da role global
  // `CollaboratorPortal` (tabela `RolePermissions`, sem tenant), em cache de 5 min
  // no `PermissionService`; tirá-la mudaria todos os usuários do Portal dos outros
  // specs que rodam em paralelo. Coberto no back por
  // `PortalRepertoireEndpointTests.Writes_WithoutRepertoireWrite_Return403AndChangeNothing_ButTheReadStillWorks`.
  test.fixme('@flow E21: a Portal user without portal.repertoirewrite reads and gets 403 on every write', async () => {});
});
