import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiCompleteOnboarding,
  apiCreateCollaborator,
  apiListNotifications,
  apiSetCollaboratorStatus,
} from '../../helpers/api-entities';
import { apiAssignCollaborator } from '../../helpers/api-event-flow';
import {
  backdateEventNotificationsDirect,
  countUserEventNotificationsDirect,
  userIdByEmailDirect,
} from '../../helpers/db-helper';
import { apiTriggerDailyJob, TRIGGER_TIMEOUT, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  addItemBody,
  addPortalTeamMember,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateRepertoireSlot,
  apiGetRepertoire,
  itemByTitle,
  openPortalRepertoire,
  openRepertoireTab,
  portalRepertoireUrl,
  repertoireTab,
  setupRepertoireParty,
  updateItemBody,
} from '../../helpers/repertoire';
import { assertOk, readJson } from '../../helpers/response';
import { loginPortalCollaborator, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.23 — Avaliação do repertório pelo gestor
 * Diagrama: docs/fluxos/negocio-6.23-avaliacao-do-repertorio.mmd
 * Plano: docs/implementar/PLANO-REPERTORIO-DA-FESTA.md §5 (RP-C, Etapa 301),
 * regras 4 e 5, decisão 5 e a tabela de avisos. Registro e2e: E18 e E22; o E18
 * fecha o E1 com o 13.11 (o gestor aprova o que o líder definiu).
 *
 * Avisos: o "Repertório para avaliar" / "Repertório mudou depois de aprovado" é
 * um por gestor e festa a cada 20 h (§5, tabela de avisos). Para provar o
 * "avisa de novo" sem esperar o relógio, o spec recua o `CreatedAt` do aviso
 * anterior além da janela (`backdateEventNotificationsDirect`).
 *
 * O ciclo diário do E22 é o `NotificationTriggerService`, disparado pelo
 * gatilho manual do tenant (`POST /api/notifications/trigger-overdue`, molde do
 * fluxo 31): é o mesmo serviço que o `NotificationTriggerWorker` roda, só que
 * para este tenant e sem depender da marca do período do worker (que, com o
 * "Rodar agora" do Super Admin, já pode ter sido gravada para o dia).
 */

const REVIEW_TITLES = ['Repertório para avaliar', 'Repertório mudou depois de aprovado'];

test.describe('Fluxo 6.23 — Avaliação do repertório pelo gestor', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E18 — §5 regras 4 e 5; decisão 5 (a avaliação nunca bloqueia).
  test('@flow E18: the manager asks a change on an item, the leader sees "Ajuste pedido pelo gestor" and the notice and defines again; the manager approves; a team change on a defined item goes back to "Definido" and tells the manager again, a suggestion does not; nothing blocks', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi);
    const first = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const second = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const later = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(12) });
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const reviewNotices = async () =>
      (await apiListNotifications(authApi)).filter(
        (n) => n.type === 'RepertoireReviewRequested' && n.contextEntityId === eventId,
      );
    const note = `Troque por uma mais calma ${s}`;

    try {
      // O líder define pelo Portal: duas brincadeiras de 10 min num bloco de 40 (fica abaixo do tempo).
      await apiAddItem(leader.portal.api, purl, addItemBody({ slotActivityId: slot.id, gameId: first.id }), first.name);
      await apiAddItem(leader.portal.api, purl, addItemBody({ slotActivityId: slot.id, gameId: second.id }), second.name);
      await assertOk(await leader.portal.api.post(`${purl}/define`), 'o líder define');
      expect((await reviewNotices()).map((n) => n.title)).toEqual(['Repertório para avaliar']);
      const defined = await apiGetRepertoire(authApi, url);
      const firstItem = itemByTitle(defined, first.name);

      // O gestor pede ajuste num item.
      await openRepertoireTab(authPage, eventId);
      await expect(authPage.getByTestId('repertoire-tab-review')).toContainText('Aguardando sua avaliação');
      await authPage.getByTestId(`repertoire-item-request-change-${firstItem.id}`).click();
      await authPage.getByTestId('repertoire-note-text').fill(note);
      await authPage.getByTestId('repertoire-note-confirm').click();
      await expect(snack(authPage, 'Ajuste pedido ao responsável')).toBeVisible();
      await expect(authPage.getByTestId('repertoire-tab-changes-requested')).toContainText(
        'Ajuste pedido: o responsável vê a nota nos itens e define de novo.',
      );
      const asked = await apiGetRepertoire(authApi, url);
      expect(asked.status).toBe('ChangesRequested');
      expect(itemByTitle(asked, first.name).changeRequestNote).toBe(note);

      // O líder recebe o aviso, vê a nota no item e define de novo pela tela.
      const leaderNotices = (await apiListNotifications(leader.portal.api)).filter(
        (n) => n.type === 'RepertoireChangesRequested' && n.contextEntityId === eventId,
      );
      expect(leaderNotices, 'o responsável recebe o pedido de ajuste').toHaveLength(1);
      expect(leaderNotices[0]!.title).toBe('Ajuste pedido no repertório');
      expect(leaderNotices[0]!.message).toContain(note);

      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = leaderView.page;
        await openPortalRepertoire(page, eventId);
        await expect(page.getByTestId('portal-repertoire-changes-requested')).toContainText(
          'O gestor pediu ajustes: veja a nota nas brincadeiras marcadas e marque definido de novo.',
        );
        await expect(page.getByTestId(`repertoire-item-change-request-${firstItem.id}`)).toContainText(
          `Ajuste pedido pelo gestor: ${note}`,
        );
        await page.getByTestId('portal-repertoire-define').click();
        await page.getByTestId('confirm-ok').click();
        await expect(snack(page, 'Repertório marcado como definido')).toBeVisible();
        await expect(page.getByTestId('portal-repertoire-defined')).toBeVisible();
      } finally {
        await leaderView.context.close();
      }
      const redefined = await apiGetRepertoire(authApi, url);
      expect(redefined.status).toBe('Defined');
      expect(itemByTitle(redefined, first.name).changeRequestNote, 'a nota sai ao definir de novo').toBeNull();

      // O gestor aprova, com o bloco ainda abaixo do tempo: o ponto de atenção não impede.
      await authPage.reload();
      await expect(repertoireTab(authPage)).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
      const attention = authPage.getByTestId('repertoire-tab-attention');
      await expect(attention.locator('li[data-code="SlotUnder"]')).toHaveCount(1);
      await authPage.getByTestId('repertoire-tab-approve').click();
      await expect(snack(authPage, 'Repertório aprovado')).toBeVisible();
      await expect(authPage.getByTestId('repertoire-tab-review')).toHaveCount(0);
      await expect(authPage.getByTestId('repertoire-tab-defined-by')).toContainText('aprovado em');
      expect((await apiGetRepertoire(authApi, url)).status).toBe('Approved');

      // A equipe muda um item definido: volta a "Definido" e o gestor é avisado de novo.
      backdateEventNotificationsDirect(eventId, REVIEW_TITLES, 21);
      const approved = await apiGetRepertoire(leader.portal.api, purl);
      const secondItem = itemByTitle(approved, second.name);
      const changed = await leader.portal.api.put(`${purl}/items/${secondItem.id}`, {
        data: updateItemBody(secondItem, { durationMinutes: 15 }),
      });
      await assertOk(changed, 'o líder muda um item definido depois de aprovado');
      const afterChange = await apiGetRepertoire(authApi, url);
      expect(afterChange.status, 'mudou depois de aprovado: volta a Definido').toBe('Defined');
      expect(afterChange.changedAfterApprovalAt).not.toBeNull();
      expect((await reviewNotices()).map((n) => n.title)).toContain('Repertório mudou depois de aprovado');

      await authPage.reload();
      await expect(authPage.getByTestId('repertoire-tab-review')).toContainText('Mudou depois de aprovado, em', {
        timeout: 20_000,
      });
      await authPage.getByTestId('repertoire-tab-approve').click();
      await expect(snack(authPage, 'Repertório aprovado')).toBeVisible();

      // Uma sugestão não muda o que estava aprovado e não avisa ninguém.
      backdateEventNotificationsDirect(eventId, REVIEW_TITLES, 21);
      const beforeSuggestion = (await reviewNotices()).length;
      const suggestion = await apiAddItem(
        helper.portal.api,
        purl,
        addItemBody({ slotActivityId: slot.id, gameId: later.id }),
        later.name,
      );
      expect(suggestion.item.status).toBe('Suggested');
      expect((await apiGetRepertoire(authApi, url)).status, 'a sugestão não tira o aprovado').toBe('Approved');
      expect((await reviewNotices()).length, 'a sugestão não avisa o gestor').toBe(beforeSuggestion);
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });

  // E22 — §5 tabela de avisos (RepertoireRequested, RepertoireOverdue) e "Telas" (os dois Inícios).
  test('@flow E22: the daily cycle asks the responsible to define ("Defina…") and the helper to contribute ("Contribua…") once per day, skips the inactive collaborator, tells the manager "Repertório atrasado" once past the deadline, and both home cards list the party and open the right page and tab', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(3 * TRIGGER_TIMEOUT + 240_000);
    const slot = await apiCreateRepertoireSlot(authApi);
    // Prazo padrão: 3 dias antes da festa. A de daqui a 6 dias está no prazo; a de 2, atrasada.
    const onTime = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(6) });
    const late = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(2) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, onTime, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, onTime);
    const inactive = await apiCreateCollaborator(authApi);
    await apiAssignCollaborator(authApi, onTime, inactive.id);
    const inactivePortal = await loginPortalCollaborator(tenant.tenantId, inactive.id);
    const inactiveUserId = userIdByEmailDirect(inactivePortal.email);
    await inactivePortal.api.dispose();
    await apiSetCollaboratorStatus(authApi, inactive.id, 'Inactive');

    const requested = async (api: typeof authApi) =>
      (await apiListNotifications(api)).filter((n) => n.type === 'RepertoireRequested' && n.contextEntityId === onTime);
    const overdue = async () =>
      (await apiListNotifications(authApi)).filter((n) => n.type === 'RepertoireOverdue' && n.contextEntityId === late);

    try {
      await apiTriggerDailyJob(authApi);

      const toLeader = await requested(leader.portal.api);
      expect(toLeader.map((n) => n.title), 'o responsável é chamado a definir').toEqual(['Defina o repertório']);
      const deadline = (await apiGetRepertoire(authApi, adminRepertoireUrl(onTime))).review.defineBy;
      const [, month, day] = deadline.split('-');
      expect(toLeader[0]!.message).toContain(`até ${day}/${month}.`);
      const toHelper = await requested(helper.portal.api);
      expect(toHelper.map((n) => n.title), 'o apoio é chamado a contribuir').toEqual(['Contribua com o repertório']);
      expect(countUserEventNotificationsDirect(inactiveUserId, onTime), 'colaborador inativo não recebe').toBe(0);
      const late1 = await overdue();
      expect(late1.map((n) => n.title), 'o gestor recebe o atraso').toEqual(['Repertório atrasado']);

      // Rodar de novo no mesmo dia não repete nada.
      await apiTriggerDailyJob(authApi);
      expect(await requested(leader.portal.api)).toHaveLength(1);
      expect(await requested(helper.portal.api)).toHaveLength(1);
      expect(countUserEventNotificationsDirect(inactiveUserId, onTime)).toBe(0);
      expect(await overdue(), '"Repertório atrasado" uma vez').toHaveLength(1);

      // Início do Portal: o card "Repertório da festa" leva à página do repertório.
      for (const [who, member, text] of [
        ['líder', leader, '· defina as brincadeiras até'],
        ['apoio', helper, '· sugira brincadeiras'],
      ] as const) {
        const view = await openSessionPage(browser, member.portal.tokens);
        try {
          await view.page.goto('/portal');
          const row = view.page.getByTestId(`portal-home-pending-repertoire-${onTime}`);
          await expect(row, `${who}: card no Início`).toContainText(text, { timeout: 20_000 });
          await row.getByRole('link').click();
          await view.page.waitForURL(new RegExp(`/portal/events/${onTime}/repertoire$`), { timeout: 20_000 });
          await expect(view.page.getByTestId('portal-repertoire-summary')).toBeVisible({ timeout: 20_000 });
        } finally {
          await view.context.close();
        }
      }

      // Início do gestor: "Repertórios das festas" com a festa atrasada, que abre a aba certa.
      const home = await authApi.get('/api/home');
      await assertOk(home, 'GET /api/home');
      const section = (
        await readJson<{ repertoires?: { overdueCount: number; items: Array<{ eventId: string; reason: string }> } }>(home)
      ).repertoires;
      expect(section?.items.find((i) => i.eventId === late)?.reason, 'a festa atrasada no Início').toBe('Overdue');
      expect(section?.items.some((i) => i.eventId === onTime), 'a festa no prazo não pende').toBe(false);

      await authPage.goto('/app');
      const item = authPage.getByTestId(`home-repertoire-item-${late}`);
      await expect(item).toHaveAttribute('data-reason', 'Overdue', { timeout: 20_000 });
      await expect(item).toContainText('definir até');
      await item.getByRole('link').click();
      await authPage.waitForURL(new RegExp(`/app/events/${late}\\?tab=repertoire$`), { timeout: 20_000 });
      await expect(repertoireTab(authPage)).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
      await expect(authPage.getByTestId('repertoire-tab-deadline')).toContainText('prazo passou');
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });
});
