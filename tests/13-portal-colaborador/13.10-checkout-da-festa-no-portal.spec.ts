import { randomUUID } from 'node:crypto';

import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateCollaborator, apiSetCollaboratorStatus } from '../../helpers/api-entities';
import { apiGetEvent, apiStartEvent } from '../../helpers/api-event-flow';
import { execSql, seedCheckoutAiSuggestionsDirect } from '../../helpers/db-helper';
import {
  MyEventCheckout,
  MyEventCheckoutItem,
  apiCheckoutPost,
  apiCreateCheckoutTemplateItem,
  apiGetPortalCheckout,
  apiPortalCheckoutPost,
  apiTurnOnCheckout,
  getPortalCheckout,
  openPortalCheckoutCard,
  openPortalEventAfterCheckout,
  partyHoursAroundNow,
  portalCheckoutPost,
  portalCheckoutWrites,
} from '../../helpers/event-checkout';
import { setupConfirmedPortalCollaborator, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import {
  RoleSession,
  loginAsRole,
  loginPortalCollaborator,
  openSessionPage,
  setupAcceptedEvent,
} from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 13.10 — Checkout da festa no Portal
 * Diagrama: docs/fluxos/negocio-13.10-checkout-da-festa-no-portal.mmd
 * Plano: docs/implementar/PLANO-CHECKOUT-DA-FESTA.md §5 (CK-C) R1 a R9, item 6,
 * decisão 6; §7 (CK-E) item 5, R-E9; registro e2e E2 (os casos só do Portal),
 * E11 e E17 (a parte do Portal).
 *
 * E2: o colega que tenta mudar a marca de outro colega recebe "Só quem marcou
 * ou o líder pode mudar este item." e a marca fica; o líder não muda a marca
 * do escritório (R8); antes do dia o card não aparece, nada é gerado e a
 * escrita dá `EventCheckout.NotAvailableYet` (R5); concluído fica só leitura e
 * a escrita dá `EventCheckout.Concluded` (R9); o "Encerrar festa" com o
 * checkout aberto avisa "O checkout ainda está aberto (n itens).", o "Ir para
 * o checkout" rola ao card sem encerrar e o "Encerrar mesmo assim" encerra com
 * o checkout aberto (item 6, decisão 6).
 * E11: o gestor recebe 403 nas rotas do Portal; o dono sem vínculo e o
 * colaborador desligado recebem `Portal.NotLinked` (R1); o colaborador de
 * outra empresa recebe 404 e nada muda no checkout (R2).
 * E17 (Portal): o colega vê "Sugestões da IA" sem botões e leva 403
 * `EventCheckout.LeaderOnly` no aceite (R-E9); o líder aceita no Portal.
 */

const T = 'portal-event-detail-checkout';
const NOT_YOUR_MARK = 'Só quem marcou ou o líder pode mudar este item.';

interface CheckoutParty {
  eventId: string;
  /** Duas tarefas do modelo, não obrigatórias, com título único. */
  taskA: string;
  taskB: string;
  leader: { name: string; collaboratorId: string; portal: RoleSession };
  colleague: { name: string; collaboratorId: string; portal: RoleSession };
}

/**
 * Checkout ligado, duas tarefas no modelo e uma festa no dia pedido (hoje por
 * padrão) com o líder e um colega confirmados, cada um com usuário do Portal.
 */
async function setupPortalCheckoutParty(
  api: APIRequestContext,
  tenantId: string,
  eventDate: string = tenantDayPlus(0),
  hours: { startTime: string; endTime: string } = { startTime: '14:00', endTime: '18:00' },
): Promise<CheckoutParty> {
  const s = uniqueSuffix();
  await apiTurnOnCheckout(api);
  const taskA = `Conferir o salão ${s}`;
  const taskB = `Fechar as janelas ${s}`;
  await apiCreateCheckoutTemplateItem(api, { title: taskA });
  await apiCreateCheckoutTemplateItem(api, { title: taskB });
  const { eventId } = await setupAcceptedEvent(api, {
    budget: { eventDate, ...hours },
  });
  const leaderName = `Líder E2E ${s}`;
  const colleagueName = `Colega E2E ${s}`;
  const leader = await setupConfirmedPortalCollaborator(api, tenantId, eventId, { name: leaderName, isLeader: true });
  const colleague = await setupConfirmedPortalCollaborator(api, tenantId, eventId, {
    name: colleagueName,
    isLeader: false,
  });
  return {
    eventId,
    taskA,
    taskB,
    leader: { name: leaderName, ...leader },
    colleague: { name: colleagueName, ...colleague },
  };
}

function itemByTitle(checkout: MyEventCheckout, title: string): MyEventCheckoutItem {
  const item = checkout.items.find((i) => i.title === title);
  if (!item) throw new Error(`item "${title}" fora do checkout: ${checkout.items.map((i) => i.title).join(', ')}`);
  return item;
}

/** Id → status de cada item, para afirmar que nada mudou. */
function statusSnapshot(checkout: MyEventCheckout): Record<string, string> {
  return Object.fromEntries(checkout.items.map((i) => [i.id, i.status]));
}

/** Nenhum botão de escrita no card (escala pendente, concluído ou sem permissão). */
async function expectNoWriteButtons(page: Page): Promise<void> {
  for (const prefix of ['done-', 'partial-', 'not-done-', 'undo-', 'dismiss-', 'restore-', 'ai-suggestion-accept-']) {
    await expect(page.locator(`[data-testid^="${T}-${prefix}"]`), `sem botões ${prefix}`).toHaveCount(0);
  }
  for (const id of ['add', 'refresh', 'conclude']) {
    await expect(page.getByTestId(`${T}-${id}`), `sem "${id}"`).toHaveCount(0);
  }
}

test.describe('Fluxo 13.10 — Checkout da festa no Portal', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E2: a colleague changing another colleague mark gets "Só quem marcou ou o líder pode mudar este item." and the mark stays; not even the leader changes the office mark', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const party = await setupPortalCheckoutParty(authApi, tenant.tenantId);
    const sessions: RoleSession[] = [party.leader.portal, party.colleague.portal];
    try {
      const second = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, party.eventId, {
        name: `Segundo colega E2E ${uniqueSuffix()}`,
        isLeader: false,
      });
      sessions.push(second.portal);

      // A primeira leitura do dia gera a lista.
      const generated = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      expect(generated.available, 'dia da festa').toBe(true);
      const itemA = itemByTitle(generated, party.taskA);
      const itemB = itemByTitle(generated, party.taskB);

      // R8: o segundo colega abre o card com o item ainda pendente...
      const view = await openSessionPage(browser, second.portal.tokens);
      try {
        await openPortalCheckoutCard(view.page, party.eventId);
        await expect(view.page.getByTestId(`${T}-not-done-${itemA.id}`)).toBeVisible();

        // ...o colega marca pelo celular dele...
        const marked = await apiPortalCheckoutPost(party.colleague.portal.api, party.eventId, `items/${itemA.id}/resolve`, {
          status: 'Done',
          note: null,
          rating: null,
        });
        expect(itemByTitle(marked, party.taskA).resolvedByName).toBe(party.colleague.name);

        // ...e o segundo, sem recarregar, tenta "Não feito" no mesmo item.
        await view.page.getByTestId(`${T}-not-done-${itemA.id}`).click();
        await view.page.getByTestId(`${T}-text-${itemA.id}`).fill('não deu tempo');
        await view.page.getByTestId(`${T}-editor-save-${itemA.id}`).click();
        await expect(snack(view.page, NOT_YOUR_MARK)).toBeVisible({ timeout: 15_000 });
        await expect(view.page.getByTestId(`${T}-resolved-by-${itemA.id}`)).toContainText(
          `Feito por ${party.colleague.name}`,
          { timeout: 15_000 },
        );
        await expect(view.page.getByTestId(`${T}-undo-${itemA.id}`), 'a marca é do outro').toHaveCount(0);
      } finally {
        await view.context.close();
      }

      const undoByOther = await portalCheckoutPost(second.portal.api, party.eventId, `items/${itemA.id}/resolve`, {
        status: 'Pending',
        note: null,
        rating: null,
      });
      expect(undoByOther.status(), 'desfazer a marca alheia').toBe(403);
      expect(await apiErrorCodes(undoByOther)).toContain('EventCheckout.NotYourMark');
      expect(JSON.stringify(await undoByOther.json())).toContain(NOT_YOUR_MARK);
      const kept = itemByTitle(await apiGetPortalCheckout(party.leader.portal.api, party.eventId), party.taskA);
      expect(kept.status, 'a marca do colega fica').toBe('Done');
      expect(kept.resolvedByName).toBe(party.colleague.name);

      // R8: o líder, sim, desfaz a marca do colega.
      const undone = await apiPortalCheckoutPost(party.leader.portal.api, party.eventId, `items/${itemA.id}/resolve`, {
        status: 'Pending',
        note: null,
        rating: null,
      });
      expect(itemByTitle(undone, party.taskA).status).toBe('Pending');

      // R8: a marca do escritório só o escritório muda, nem o líder.
      await apiCheckoutPost(authApi, party.eventId, `items/${itemB.id}/resolve`, { status: 'Done', note: null, rating: null });
      const officeView = itemByTitle(await apiGetPortalCheckout(party.leader.portal.api, party.eventId), party.taskB);
      expect(officeView.status).toBe('Done');
      expect(officeView.resolvedByName, 'o autor do escritório').toBe('escritório');
      expect(officeView.canChange, 'o líder não muda a marca do escritório').toBe(false);

      const leaderView = await openSessionPage(browser, party.leader.portal.tokens);
      try {
        await openPortalCheckoutCard(leaderView.page, party.eventId);
        await expect(leaderView.page.getByTestId(`${T}-resolved-by-${itemB.id}`)).toContainText('Feito pelo escritório');
        await expect(leaderView.page.getByTestId(`${T}-undo-${itemB.id}`)).toHaveCount(0);
        await expect(leaderView.page.getByTestId(`${T}-dismiss-${itemB.id}`)).toHaveCount(0);
        // Controle: no item da equipe o líder tem o "Descartar".
        await expect(leaderView.page.getByTestId(`${T}-dismiss-${itemA.id}`)).toBeVisible();
      } finally {
        await leaderView.context.close();
      }

      for (const body of [
        { status: 'Pending', note: null, rating: null },
        { status: 'NotDone', note: 'faltou tempo', rating: null },
      ]) {
        const res = await portalCheckoutPost(party.leader.portal.api, party.eventId, `items/${itemB.id}/resolve`, body);
        expect(res.status(), `líder ${body.status} na marca do escritório`).toBe(403);
        expect(await apiErrorCodes(res)).toContain('EventCheckout.NotYourMark');
      }
      const officeKept = itemByTitle(await apiGetPortalCheckout(party.leader.portal.api, party.eventId), party.taskB);
      expect(officeKept.status).toBe('Done');
      expect(officeKept.resolvedByName).toBe('escritório');
    } finally {
      for (const s of sessions) await s.api.dispose();
    }
  });

  test('@flow E2: before the party day the card does not show, nothing is generated and the write gets "o checkout abre no dia da festa"', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const party = await setupPortalCheckoutParty(authApi, tenant.tenantId, tenantDayPlus(1));
    try {
      const view = await openSessionPage(browser, party.colleague.portal.tokens);
      try {
        await openPortalEventAfterCheckout(view.page, party.eventId);
        await expect(view.page.getByTestId(T), 'sem card antes do dia').toHaveCount(0);
      } finally {
        await view.context.close();
      }

      const read = await apiGetPortalCheckout(party.colleague.portal.api, party.eventId);
      expect(read.enabled).toBe(true);
      expect(read.available, 'antes do dia').toBe(false);
      expect(read.items, 'sem itens').toEqual([]);

      const resolve = await portalCheckoutPost(
        party.colleague.portal.api,
        party.eventId,
        `items/${randomUUID()}/resolve`,
        { status: 'Done', note: null, rating: null },
      );
      const refresh = await portalCheckoutPost(party.leader.portal.api, party.eventId, 'refresh');
      for (const [what, res] of [
        ['resolve do colega', resolve],
        ['refresh do líder', refresh],
      ] as const) {
        expect(res.status(), what).toBe(409);
        expect(await apiErrorCodes(res)).toContain('EventCheckout.NotAvailableYet');
        expect(JSON.stringify(await res.json())).toContain('o checkout abre no dia da festa');
      }

      const rows = execSql(
        `SELECT COUNT(*) FROM "EventCheckouts" WHERE "EventId" = '${party.eventId}' AND "IsDeleted" = false;`,
      );
      expect(Number(rows), 'nenhuma lista gerada antes do dia').toBe(0);
    } finally {
      await party.leader.portal.api.dispose();
      await party.colleague.portal.api.dispose();
    }
  });

  test('@flow E2: a concluded checkout is read only with "Checkout concluído por {líder}" and every write gets EventCheckout.Concluded', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const party = await setupPortalCheckoutParty(authApi, tenant.tenantId);
    try {
      const generated = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      const itemA = itemByTitle(generated, party.taskA);
      const concluded = await apiPortalCheckoutPost(party.leader.portal.api, party.eventId, 'conclude');
      expect(concluded.status).toBe('Concluded');
      expect(concluded.concludedByName).toBe(party.leader.name);
      expect(itemByTitle(concluded, party.taskA).status, 'o pendente vira "Não feito"').toBe('NotDone');

      const view = await openSessionPage(browser, party.colleague.portal.tokens);
      try {
        await openPortalCheckoutCard(view.page, party.eventId);
        await expect(view.page.getByTestId(`${T}-concluded`)).toContainText(
          `Checkout concluído por ${party.leader.name}`,
        );
        await expect(view.page.getByTestId(`${T}-item-${itemA.id}`)).toHaveAttribute('data-status', 'NotDone');
        await expectNoWriteButtons(view.page);
      } finally {
        await view.context.close();
      }

      const colleagueView = await apiGetPortalCheckout(party.colleague.portal.api, party.eventId);
      expect(colleagueView.canEditList).toBe(false);
      expect(colleagueView.canConclude).toBe(false);
      expect(colleagueView.items.every((i) => !i.canChange), 'nenhum item muda').toBe(true);

      const writes = [
        { who: 'colega', api: party.colleague.portal.api, ...portalCheckoutWrites(itemA.id)[0]! },
        { who: 'líder', api: party.leader.portal.api, path: 'refresh' },
        { who: 'líder', api: party.leader.portal.api, path: 'conclude' },
        {
          who: 'líder',
          api: party.leader.portal.api,
          path: 'items',
          data: { title: 'Item depois da conclusão', description: null, kind: 'Task' },
        },
      ];
      for (const w of writes) {
        const res = await portalCheckoutPost(w.api, party.eventId, w.path, 'data' in w ? w.data : undefined);
        expect(res.status(), `${w.who} ${w.path}`).toBe(409);
        expect(await apiErrorCodes(res)).toContain('EventCheckout.Concluded');
      }
      expect(statusSnapshot(await apiGetPortalCheckout(party.leader.portal.api, party.eventId))).toEqual(
        statusSnapshot(concluded),
      );
    } finally {
      await party.leader.portal.api.dispose();
      await party.colleague.portal.api.dispose();
    }
  });

  test('@flow E2: "Encerrar festa" with the checkout open says "O checkout ainda está aberto (n itens).", "Ir para o checkout" scrolls to the card without finishing and "Encerrar mesmo assim" finishes with the checkout still open', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const party = await setupPortalCheckoutParty(authApi, tenant.tenantId, tenantDayPlus(0), partyHoursAroundNow());
    try {
      await apiStartEvent(authApi, party.eventId);
      const before = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      const pending = before.counts.pending;
      expect(pending, 'pré-condição: pendentes no checkout').toBeGreaterThan(1);

      const view = await openSessionPage(browser, party.leader.portal.tokens);
      try {
        // Celular: o card fica abaixo da dobra.
        await view.page.setViewportSize({ width: 390, height: 740 });
        await openPortalCheckoutCard(view.page, party.eventId);
        const finish = view.page.getByTestId('portal-event-detail-finish');
        await expect(finish).toBeVisible();

        await finish.click();
        await expect(view.page.getByTestId('confirm-title')).toHaveText('Encerrar a festa com o checkout aberto?');
        await expect(view.page.getByTestId('confirm-message')).toContainText(
          `O checkout ainda está aberto (${pending} itens).`,
        );
        await expect(view.page.getByTestId('confirm-ok')).toContainText('Encerrar mesmo assim');
        const goToCheckout = view.page.getByTestId('confirm-cancel');
        await expect(goToCheckout).toContainText('Ir para o checkout');
        await goToCheckout.click();
        await expect(view.page.getByTestId('confirm-title')).toHaveCount(0);
        await expect(view.page.getByTestId(T)).toBeInViewport({ timeout: 10_000 });
        const stillRunning = (await apiGetEvent(authApi, party.eventId)) as unknown as { status: string };
        expect(stillRunning.status, '"Ir para o checkout" não encerra').toBe('InProgress');

        await finish.click();
        await view.page.getByTestId('confirm-ok').click();
        // O snackbar some sozinho e, sob carga, já tinha sumido quando a asserção olhava
        // (2026-11-29); o botão sumir é o efeito que fica na tela.
        await expect(finish).toHaveCount(0, { timeout: 15_000 });
      } finally {
        await view.context.close();
      }

      await expect
        .poll(async () => ((await apiGetEvent(authApi, party.eventId)) as unknown as { status: string }).status, {
          timeout: 15_000,
        })
        .toBe('Completed');
      const after = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      expect(after.status, 'o encerramento não fecha o checkout').toBe('Open');
      expect(after.counts.pending).toBe(pending);
    } finally {
      await party.leader.portal.api.dispose();
      await party.colleague.portal.api.dispose();
    }
  });

  test('@flow E11: the Manager gets 403 on the Portal checkout routes, the owner without a collaborator and the deactivated collaborator get Portal.NotLinked, a collaborator of another company gets 404, and nothing changes', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const party = await setupPortalCheckoutParty(authApi, tenant.tenantId);
    const sessions: RoleSession[] = [party.leader.portal, party.colleague.portal];
    const otherTenant = await signupNewTenant();
    const otherAdmin = await createBearerApiContext(otherTenant.accessToken);
    try {
      const before = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      const itemA = itemByTitle(before, party.taskA);
      const writes = portalCheckoutWrites(itemA.id);

      // O gestor não é do Portal: 403 em toda rota.
      const manager = await loginAsRole(tenant.tenantId, 'Manager');
      sessions.push(manager);
      expect((await getPortalCheckout(manager.api, party.eventId)).status(), 'gestor GET').toBe(403);
      for (const w of writes) {
        const res = await portalCheckoutPost(manager.api, party.eventId, w.path, w.data);
        expect(res.status(), `gestor ${w.path}`).toBe(403);
      }

      // R1: o dono sem vínculo de colaborador.
      const ownerRead = await getPortalCheckout(authApi, party.eventId);
      expect(ownerRead.status(), 'dono GET').toBe(403);
      expect(await apiErrorCodes(ownerRead)).toContain('Portal.NotLinked');
      for (const w of writes) {
        const res = await portalCheckoutPost(authApi, party.eventId, w.path, w.data);
        expect(res.status(), `dono ${w.path}`).toBe(403);
        expect(await apiErrorCodes(res)).toContain('Portal.NotLinked');
      }

      // R2: o colaborador de outra empresa não vê a festa.
      const outsiderCollaborator = await apiCreateCollaborator(otherAdmin);
      const outsider = await loginPortalCollaborator(otherTenant.tenantId, outsiderCollaborator.id);
      sessions.push(outsider);
      const outsiderRead = await getPortalCheckout(outsider.api, party.eventId);
      expect(outsiderRead.status(), 'outra empresa GET').toBe(404);
      expect(await apiErrorCodes(outsiderRead)).toContain('Portal.EventNotFound');
      for (const w of writes) {
        const res = await portalCheckoutPost(outsider.api, party.eventId, w.path, w.data);
        expect(res.status(), `outra empresa ${w.path}`).toBe(404);
        expect(await apiErrorCodes(res)).toContain('Portal.EventNotFound');
      }

      // R1: o colaborador desligado. O GET logo depois de inativar dá
      // `Portal.NotLinked`; o evento de desligamento, assíncrono, troca o
      // SecurityStamp e passa o token a 401 (13.6): nas escritas seguintes
      // vale um dos dois, nunca gravar.
      await apiSetCollaboratorStatus(authApi, party.colleague.collaboratorId, 'Inactive');
      const inactiveRead = await getPortalCheckout(party.colleague.portal.api, party.eventId);
      expect(inactiveRead.status(), 'desligado GET').toBe(403);
      expect(await apiErrorCodes(inactiveRead)).toContain('Portal.NotLinked');
      for (const w of writes) {
        const res = await portalCheckoutPost(party.colleague.portal.api, party.eventId, w.path, w.data);
        expect([401, 403], `desligado ${w.path}`).toContain(res.status());
        if (res.status() === 403) expect(await apiErrorCodes(res)).toContain('Portal.NotLinked');
      }

      const after = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      expect(after.status, 'o checkout segue aberto').toBe('Open');
      expect(after.items.length, 'nenhum item acrescentado').toBe(before.items.length);
      expect(statusSnapshot(after), 'nada mudou').toEqual(statusSnapshot(before));
    } finally {
      for (const s of sessions) await s.api.dispose();
      await otherAdmin.dispose();
    }
  });

  test('@flow E17: a colleague who is not the leader sees "Sugestões da IA" without buttons and gets 403 EventCheckout.LeaderOnly accepting; the leader accepts in the Portal', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const party = await setupPortalCheckoutParty(authApi, tenant.tenantId);
    try {
      await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      const s = uniqueSuffix();
      // Sem acento: o `psql` do seed recebe o SQL pela linha de comando, que no Windows não chega em UTF-8.
      const first = { title: `Guardar o bolo que sobrou ${s}`, kind: 'Task' as const, reason: 'Festa com bolo e doces.' };
      const second = { title: `Recolher os enfeites da mesa ${s}`, kind: 'Task' as const, reason: 'Mesa decorada pelo cliente.' };
      seedCheckoutAiSuggestionsDirect(party.eventId, [first, second], 120);

      const seeded = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      const suggestionA = itemByTitle(seeded, first.title);
      const suggestionB = itemByTitle(seeded, second.title);
      expect(suggestionA.status).toBe('Suggested');
      expect(seeded.counts.suggested).toBe(2);
      const pendingBefore = seeded.counts.pending;

      // O colega vê o bloco, com o motivo, e nenhum botão de avaliação.
      const view = await openSessionPage(browser, party.colleague.portal.tokens);
      try {
        await openPortalCheckoutCard(view.page, party.eventId);
        const block = view.page.getByTestId(`${T}-ai-suggestions`);
        await expect(block).toBeVisible();
        await expect(block).toContainText('Sugestões da IA');
        await expect(view.page.getByTestId(`${T}-ai-suggestion-${suggestionA.id}`)).toContainText(first.title);
        await expect(view.page.getByTestId(`${T}-ai-suggestion-reason-${suggestionA.id}`)).toContainText(first.reason);
        await expect(view.page.getByTestId(`${T}-ai-suggestion-${suggestionB.id}`)).toContainText(second.title);
        await expect(block.locator(`[data-testid^="${T}-ai-suggestion-accept-"]`)).toHaveCount(0);
        await expect(block.locator(`[data-testid^="${T}-ai-suggestion-dismiss-"]`)).toHaveCount(0);
      } finally {
        await view.context.close();
      }

      // R-E9: o aceite por fora da tela.
      const denied = await portalCheckoutPost(party.colleague.portal.api, party.eventId, `items/${suggestionA.id}/accept`);
      expect(denied.status(), 'colega aceita').toBe(403);
      expect(await apiErrorCodes(denied)).toContain('EventCheckout.LeaderOnly');
      expect(JSON.stringify(await denied.json())).toContain('Só o líder da festa pode mudar a lista.');
      expect(itemByTitle(await apiGetPortalCheckout(party.leader.portal.api, party.eventId), first.title).status).toBe(
        'Suggested',
      );

      // O líder aceita no Portal: o item entra na lista da equipe e passa a contar.
      const leaderView = await openSessionPage(browser, party.leader.portal.tokens);
      try {
        await openPortalCheckoutCard(leaderView.page, party.eventId);
        await leaderView.page.getByTestId(`${T}-ai-suggestion-accept-${suggestionA.id}`).click();
        await expect(leaderView.page.getByTestId(`${T}-item-${suggestionA.id}`)).toHaveAttribute('data-status', 'Pending', {
          timeout: 15_000,
        });
        await expect(leaderView.page.getByTestId(`${T}-ai-suggestion-${suggestionA.id}`)).toHaveCount(0);
        await expect(leaderView.page.getByTestId(`${T}-ai-suggestion-${suggestionB.id}`)).toBeVisible();
      } finally {
        await leaderView.context.close();
      }

      const after = await apiGetPortalCheckout(party.leader.portal.api, party.eventId);
      expect(itemByTitle(after, first.title).status, 'aceita vira pendente').toBe('Pending');
      expect(itemByTitle(after, second.title).status).toBe('Suggested');
      expect(after.counts.pending, 'passa a contar').toBe(pendingBefore + 1);
      expect(after.counts.suggested).toBe(1);
    } finally {
      await party.leader.portal.api.dispose();
      await party.colleague.portal.api.dispose();
    }
  });
});
