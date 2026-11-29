import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateCollaborator,
  apiCreateProduct,
  apiListNotifications,
  apiSetAiFeature,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator } from '../../helpers/api-event-flow';
import { execSql } from '../../helpers/db-helper';
import { portalChecklistUrl } from '../../helpers/material-margin';
import { apiCreateRainActivity, apiPutRainPlan, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  addItemBody,
  addPortalTeamMember,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateRepertoireSlot,
  apiEventStatus,
  apiGetChecklist,
  apiGetRepertoire,
  apiGetSuggestions,
  apiPutRepertoireSettings,
  apiStartWithLeader,
  backdateCompletedAtDirect,
  expectRefused,
  firstErrorDescription,
  itemByTitle,
  itemWithMaterialsBody,
  openPortalRepertoire,
  openRepertoireTab,
  pollRepertoireChecklist,
  portalPartyAction,
  portalRepertoireUrl,
  postCopyFromPrevious,
  postOutcome,
  postSwap,
  promoteBody,
  rainSubstituteBody,
  repertoireChangedOutboxDirect,
  setupRepertoireParty,
  setupRepertoirePartyToday,
  setupRepertoireSeries,
  type EventRepertoire,
  type RepertoireChecklist,
} from '../../helpers/repertoire';
import { assertOk, readJson } from '../../helpers/response';
import { loginAsRole, loginPortalCollaborator, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 13.11 — Repertório no dia da festa e depois
 * Diagrama: docs/fluxos/negocio-13.11-repertorio-no-dia-da-festa.mmd
 * Plano: docs/implementar/PLANO-REPERTORIO-DA-FESTA.md §9 (RP-G, Etapa 305),
 * decisões 24 e 25. Registro e2e: E41, E42, E43, E44 e E45; cobre também o E8
 * (com o E41 e o E42: o líder inicia no Portal e troca pela reserva; depois de
 * encerrar, avalia a reserva como positiva e ela vem antes nas sugestões da
 * festa seguinte; o apoio não vê a troca nem a avaliação).
 *
 * Iniciar e encerrar pelo Portal só valem perto do horário da festa
 * (`CollaboratorAssistant.OutsideEventWindow`): as festas que o líder inicia
 * são de HOJE, no horário em volta de agora (`setupRepertoirePartyToday`). As
 * outras festas em andamento são iniciadas pelo gestor (`apiStartWithLeader`).
 */

/** O Outbox do repertório: a lista "o que levar" só muda depois que o handler roda. */
const OUTBOX_TIMEOUT = 60_000;

/** Espera todas as mensagens `RepertoireChanged` da festa saírem do Outbox; devolve quantas são. */
async function outboxSettled(tenantId: string, eventId: string): Promise<number> {
  await expect
    .poll(
      () => {
        const msgs = repertoireChangedOutboxDirect(tenantId, eventId);
        return msgs.length > 0 && msgs.every((m) => m.status === 'Published');
      },
      { message: 'mensagens RepertoireChanged publicadas', timeout: OUTBOX_TIMEOUT },
    )
    .toBe(true);
  return repertoireChangedOutboxDirect(tenantId, eventId).length;
}

/** As linhas da lista "o que levar", para comparar antes e depois. */
function checklistSnapshot(c: RepertoireChecklist): string[] {
  return c.groups
    .flatMap((g) => g.items.map((i) => `${i.id}|${g.scope}|${i.title}|${i.quantity}|${i.status}|${i.source}`))
    .sort();
}

/** O que a escrita recusada não pode ter mudado. */
function repertoireSnapshot(rep: EventRepertoire): string {
  return (
    `${rep.status}|${rep.editMode}|` +
    rep.items
      .map((i) => `${i.id}|${i.title}|${i.role}|${i.status}|${i.outcome ?? '-'}|${i.rating ?? '-'}|${i.gameId ?? '-'}`)
      .sort()
      .join(';')
  );
}

const attentionCodes = (rep: EventRepertoire) => rep.review.attentionPoints.map((p) => p.code);

const slotMain = (rep: EventRepertoire, slotId: string) => rep.slots.find((s) => s.activityId === slotId)!.main!;

/** Confirma o diálogo que pode abrir ao encerrar (tarefas abertas); sem ele, segue. */
async function confirmIfAsked(page: Page): Promise<void> {
  const ok = page.getByTestId('confirm-ok');
  const asked = await ok
    .waitFor({ state: 'visible', timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  if (asked) await ok.click();
}

async function pollStatus(api: APIRequestContext, eventId: string, status: string): Promise<void> {
  await expect
    .poll(() => apiEventStatus(api, eventId), { message: `festa ${status}`, timeout: 30_000 })
    .toBe(status);
}

test.describe('Fluxo 13.11 — Repertório no dia da festa e depois', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E41 (e E8) — §9 regras 1, 2 e 4; decisão 24.
  test('@flow E41: with real Portal users the leader starts the party in the Portal and, as the responsible, swaps a main game for the reserve of the block: the reserve shows "Entrou no lugar de …" in the main list and the swapped one "Não jogada"; the "o que levar" list keeps the same lines with the reserve material in "Reserva", no RepertoireChangedIntegrationEvent, the playbook is not stale, the status stays Approved and the manager gets no notice; the same swap works Locked and frozen; the helper does not see "Trocar por reserva" and gets 403 NotAllowedInMode; the pinned main is 409 ItemPinned for the team; the reserve that already went in is 400 SwapInvalid; before starting, 400 SwapNotInProgress', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(420_000);
    await apiSetAiFeature(authApi, 'ai_collaborator_briefing', true);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const bag = await apiCreateProduct(authApi, { name: `Saco de estopa ${s}` });
    const chalk = await apiCreateProduct(authApi, { name: `Giz ${s}` });
    const pinnedGame = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const swappedGame = await apiCreateGame(authApi, {
      name: `Amarelinha ${s}`,
      materials: [{ productId: chalk.id, title: chalk.name, quantityMode: 'Fixed', quantity: 2 }],
    });
    const lockedGame = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const reserveGame = await apiCreateGame(authApi, {
      name: `Corrida do saco ${s}`,
      durationMinutes: 5,
      materials: [{ productId: bag.id, title: bag.name, quantityMode: 'Fixed', quantity: 4 }],
    });
    const lockedReserveGame = await apiCreateGame(authApi, { name: `Mímica ${s}` });

    const eventId = await setupRepertoirePartyToday(authApi, { slotIds: [slot.id] });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);

    try {
      const add = async (gameId: string, title: string, role: 'Main' | 'Reserve' = 'Main') =>
        (await apiAddItem(authApi, url, addItemBody({ slotActivityId: slot.id, gameId, role }), title)).item;
      const pinned = await add(pinnedGame.id, pinnedGame.name);
      const swapped = await add(swappedGame.id, swappedGame.name);
      const locked = await add(lockedGame.id, lockedGame.name);
      const reserve = await add(reserveGame.id, reserveGame.name, 'Reserve');
      const lockedReserve = await add(lockedReserveGame.id, lockedReserveGame.name, 'Reserve');
      await assertOk(await authApi.post(`${url}/items/${pinned.id}/pin`), 'o gestor fixa a primeira principal');

      // O líder define e o gestor aprova antes da festa.
      await assertOk(await leader.portal.api.post(`${purl}/define`), 'o líder define');
      await assertOk(await authApi.post(`${url}/approve`), 'o gestor aprova');

      // Antes de iniciar: sem troca (CE-01).
      const notStarted = await apiGetRepertoire(leader.portal.api, purl);
      expect(notStarted.access.canSwap, 'sem "Trocar por reserva" antes de iniciar').toBe(false);
      await expectRefused(
        await postSwap(leader.portal.api, purl, swapped.id!, reserve.id!),
        400,
        'Repertoire.SwapNotInProgress',
        'troca antes de iniciar',
      );
      expect(await firstErrorDescription(await postSwap(leader.portal.api, purl, swapped.id!, reserve.id!))).toContain(
        'A troca por reserva só vale com a festa em andamento.',
      );

      // A lista "o que levar" já com o material das duas listas, e o roteiro publicado depois do Outbox.
      const checklistUrl = portalChecklistUrl(eventId);
      await pollRepertoireChecklist(
        leader.portal.api,
        checklistUrl,
        (c) =>
          c.groups.some((g) => g.scope === 'Main' && g.items.some((i) => i.productId === chalk.id)) &&
          c.groups.some((g) => g.scope === 'Reserve' && g.items.some((i) => i.productId === bag.id)),
        'o material das brincadeiras chega à lista pelo Outbox',
      );
      await outboxSettled(tenant.tenantId, eventId);
      await assertOk(await authApi.post(`/api/events/${eventId}/playbook/generate`, { timeout: 120_000 }), 'gerar o roteiro');
      await assertOk(await authApi.post(`/api/events/${eventId}/playbook/publish`), 'publicar o roteiro');
      const playbook = async () =>
        readJson<{ status: string; isStale: boolean; staleReason: string | null }>(
          await authApi.get(`/api/events/${eventId}/playbook`),
        );
      expect((await playbook()).isStale).toBe(false);

      // O líder inicia a festa pelo Portal.
      await apiConfirmCollaborator(authApi, eventId, leader.collaboratorId);
      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = leaderView.page;
        await page.goto(`/portal/events/${eventId}`);
        await page.getByTestId('portal-event-detail-start').click({ timeout: 20_000 });
        await page.getByTestId('confirm-ok').click();
        await pollStatus(authApi, eventId, 'InProgress');

        // O estado antes da troca: lista, Outbox, avisos e o contador.
        const checklistBefore = checklistSnapshot(await apiGetChecklist(leader.portal.api, checklistUrl));
        const outboxBefore = repertoireChangedOutboxDirect(tenant.tenantId, eventId).length;
        const noticesOf = async () =>
          (await apiListNotifications(authApi)).filter((n) => n.contextEntityId === eventId).length;
        const noticesBefore = await noticesOf();
        const before = await apiGetRepertoire(leader.portal.api, purl);
        expect(before.status).toBe('Approved');
        expect(before.access.canSwap).toBe(true);
        const definedBefore = slotMain(before, slot.id).definedMinutes;

        // A troca pela tela: a reserva do bloco no menu.
        await openPortalRepertoire(page, eventId);
        await expect(page.getByTestId(`repertoire-item-swap-${pinned.id}`), 'a fixada não tem a troca para a equipe').toHaveCount(0);
        await page.getByTestId(`repertoire-item-swap-${swapped.id}`).click();
        await page.getByTestId(`repertoire-item-swap-option-${swapped.id}-${reserve.id}`).click();
        await expect(snack(page, `"${reserveGame.name}" entrou no lugar de "${swappedGame.name}"`)).toBeVisible();
        await expect(page.getByTestId(`repertoire-item-outcome-${reserve.id}`)).toHaveText(
          `Entrou no lugar de "${swappedGame.name}"`,
        );
        await expect(page.getByTestId(`repertoire-item-outcome-${swapped.id}`)).toHaveText('Não jogada');
        await expect(page.getByTestId(`repertoire-item-swap-${swapped.id}`), 'a trocada não troca de novo').toHaveCount(0);
        await expect(page.getByTestId(`repertoire-item-swap-${reserve.id}`), 'decisão 24: a que entrou não troca').toHaveCount(0);

        // Regras 1 e 2 pelo back: papéis, contador, situação e o que NÃO acontece.
        const after = await apiGetRepertoire(leader.portal.api, purl);
        const enteredItem = itemByTitle(after, reserveGame.name);
        const outItem = itemByTitle(after, swappedGame.name);
        expect(enteredItem.role).toBe('Main');
        expect(enteredItem.outcome).toBe('SwappedIn');
        expect(enteredItem.swappedForItemId).toBe(swapped.id);
        expect(outItem.role).toBe('Main');
        expect(outItem.outcome).toBe('NotPlayed');
        expect(slotMain(after, slot.id).definedMinutes, 'o contador tira a trocada e soma a reserva').toBe(
          definedBefore - swappedGame.durationMinutes + reserveGame.durationMinutes,
        );
        expect(after.status, 'a troca não muda a situação').toBe('Approved');
        expect(after.changedAfterApprovalAt).toBeNull();
        expect(
          repertoireChangedOutboxDirect(tenant.tenantId, eventId).length,
          'a troca não enfileira o RepertoireChangedIntegrationEvent',
        ).toBe(outboxBefore);
        expect(await noticesOf(), 'o gestor não recebe aviso').toBe(noticesBefore);
        expect((await playbook()).isStale, 'sem "Repertório alterado" no roteiro').toBe(false);
        const checklistAfter = await apiGetChecklist(leader.portal.api, checklistUrl);
        expect(checklistSnapshot(checklistAfter), 'a lista "o que levar" continua igual').toEqual(checklistBefore);
        expect(
          checklistAfter.groups.some((g) => g.scope === 'Reserve' && g.items.some((i) => i.productId === bag.id)),
          'o material da reserva segue no grupo "Reserva"',
        ).toBe(true);
      } finally {
        await leaderView.context.close();
      }

      // O apoio não vê "Trocar por reserva" e a chamada direta é recusada (regra 4).
      const helperView = await openSessionPage(browser, helper.portal.tokens);
      try {
        await openPortalRepertoire(helperView.page, eventId);
        await expect(helperView.page.getByTestId(`repertoire-item-${locked.id}`)).toBeVisible();
        await expect(helperView.page.getByTestId(`repertoire-item-swap-${locked.id}`)).toHaveCount(0);
      } finally {
        await helperView.context.close();
      }
      expect((await apiGetRepertoire(helper.portal.api, purl)).access.canSwap).toBe(false);
      await expectRefused(
        await postSwap(helper.portal.api, purl, locked.id!, lockedReserve.id!),
        403,
        'Repertoire.NotAllowedInMode',
        'o apoio troca',
      );

      // A fixada pelo gestor (regra 2) e a reserva que já entrou (decisão 24).
      await expectRefused(
        await postSwap(leader.portal.api, purl, pinned.id!, lockedReserve.id!),
        409,
        'Repertoire.ItemPinned',
        'a equipe troca a fixada',
      );
      await expectRefused(
        await postSwap(leader.portal.api, purl, reserve.id!, lockedReserve.id!),
        400,
        'Repertoire.SwapInvalid',
        'trocar de novo a reserva que entrou',
      );
      expect(await firstErrorDescription(await postSwap(leader.portal.api, purl, reserve.id!, lockedReserve.id!))).toContain(
        'Escolha uma reserva do mesmo bloco para trocar.',
      );

      // A troca é execução: vale com a lista "Fechado" e congelada na véspera (regra 2).
      await apiPutRepertoireSettings(authApi, eventId, {
        editMode: 'Locked',
        acceptsSuggestions: false,
        responsibleCollaboratorId: null,
      });
      await apiSetSettingParameter(authApi, 'REPERTOIRE_FREEZE_DAY_BEFORE', 'true');
      const lockedView = await apiGetRepertoire(leader.portal.api, purl);
      expect(lockedView.editMode).toBe('Locked');
      expect(lockedView.review.isFrozen, 'a festa de hoje está congelada').toBe(true);
      expect(lockedView.access.canAddDefined, 'a lista fechada não aceita inclusão').toBe(false);
      expect(lockedView.access.canSwap, 'a troca continua liberada').toBe(true);
      const outboxLocked = repertoireChangedOutboxDirect(tenant.tenantId, eventId).length;
      const lockedSwap = await postSwap(leader.portal.api, purl, locked.id!, lockedReserve.id!);
      await assertOk(lockedSwap, 'troca com a lista fechada e congelada');
      const afterLocked = await readJson<EventRepertoire>(lockedSwap);
      expect(itemByTitle(afterLocked, lockedReserveGame.name).outcome).toBe('SwappedIn');
      expect(itemByTitle(afterLocked, lockedGame.name).outcome).toBe('NotPlayed');
      expect(afterLocked.status, 'a troca não muda a situação').toBe(lockedView.status);
      expect(repertoireChangedOutboxDirect(tenant.tenantId, eventId).length).toBe(outboxLocked);
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });

  // E41 — decisão 25: a principal trocada sai da versão de chuva.
  test('@flow E41: with a ready Plano B, the open-air main swapped out by the leader in the Portal leaves the rain version, which stops showing "Versão de chuva incompleta"', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const eventId = await setupRepertoirePartyToday(authApi, { slotIds: [slot.id], venue: 'OpenAir' });
    const planActivity = await apiCreateRainActivity(authApi, `Oficina de massinha ${s}`, { indoorSuitability: 'Indoor' });
    const plan = await apiPutRainPlan(authApi, eventId, [{ activityId: planActivity.id, replacesActivityId: null }]);
    expect(plan.plan?.status, 'Plano B pronto').toBe('Ready');
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);

    try {
      const outdoorTitle = `Pique-pega ${s}`;
      const reserveTitle = `Mímica ${s}`;
      const { item: outdoor } = await apiAddItem(
        authApi,
        url,
        addItemBody({ slotActivityId: slot.id, title: outdoorTitle, durationMinutes: 15, indoorSuitability: 'OutdoorOnly' }),
        outdoorTitle,
      );
      const { item: reserve } = await apiAddItem(
        authApi,
        url,
        addItemBody({ slotActivityId: slot.id, title: reserveTitle, durationMinutes: 15, role: 'Reserve' }),
        reserveTitle,
      );
      const before = await apiGetRepertoire(authApi, url);
      expect(before.rainVersion?.availability).toBe('Open');
      expect(before.rainVersion?.missingSubstitutes).toBe(1);
      expect(attentionCodes(before)).toContain('RainVersionIncomplete');

      await apiConfirmCollaborator(authApi, eventId, leader.collaboratorId);
      await portalPartyAction(leader.portal.api, eventId, 'start');
      const swapRes = await postSwap(leader.portal.api, purl, outdoor.id!, reserve.id!);
      await assertOk(swapRes, 'o líder troca pela reserva');

      const after = await apiGetRepertoire(authApi, url);
      expect(itemByTitle(after, outdoorTitle).outcome).toBe('NotPlayed');
      expect(after.rainVersion?.missingSubstitutes, 'decisão 25: a trocada sai da chuva').toBe(0);
      expect(after.isRainVersionComplete).toBe(true);
      expect(attentionCodes(after)).not.toContain('RainVersionIncomplete');
      const rainIds = (after.rainVersion?.slots ?? []).flatMap((sl) => sl.itemIds);
      expect(rainIds, 'a principal trocada não está na versão de chuva').not.toContain(outdoor.id);
      expect(rainIds, 'a reserva que entrou está').toContain(reserve.id);

      await openRepertoireTab(authPage, eventId);
      await expect(authPage.getByTestId(`repertoire-item-outcome-${outdoor.id}`)).toHaveText('Não jogada');
      await expect(
        authPage.getByTestId('repertoire-tab-attention').locator('[data-code="RainVersionIncomplete"]'),
      ).toHaveCount(0);
    } finally {
      await leader.portal.api.dispose();
    }
  });

  // E42 (e E8) — §9 regras 3, 4 e 5.
  test('@flow E42: the leader finishes the party in the Portal and, right below the post-party feedback, marks "Jogada" and rates the reserve that went in (no "Não jogada" on it); on the 7th day it still records, on the 8th it is 400 OutcomeWindowClosed and the section is read-only; the helper does not see the section and gets 403; in the next party the well rated game comes first in the bank suggestions and the bank shows "+1" and "entrou como reserva 1 vez"', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(420_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const playedGame = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const swappedGame = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    // O nome da reserva vem depois do controle na ordem alfabética: só a nota a põe na frente.
    const reserveGame = await apiCreateGame(authApi, { name: `Telefone sem fio ${s}` });
    const controlGame = await apiCreateGame(authApi, { name: `Amarelinha ${s}` });

    const eventId = await setupRepertoirePartyToday(authApi, { slotIds: [slot.id] });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);

    try {
      const add = async (gameId: string, title: string, role: 'Main' | 'Reserve' = 'Main') =>
        (await apiAddItem(authApi, url, addItemBody({ slotActivityId: slot.id, gameId, role }), title)).item;
      const played = await add(playedGame.id, playedGame.name);
      const swapped = await add(swappedGame.id, swappedGame.name);
      const reserve = await add(reserveGame.id, reserveGame.name, 'Reserve');

      // O dia: o líder inicia e troca pelo Portal.
      await apiConfirmCollaborator(authApi, eventId, leader.collaboratorId);
      await portalPartyAction(leader.portal.api, eventId, 'start');
      await assertOk(await postSwap(leader.portal.api, purl, swapped.id!, reserve.id!), 'o líder troca pela reserva');

      // Antes de encerrar (CE-04).
      await expectRefused(
        await postOutcome(leader.portal.api, purl, played.id!, { outcome: 'Played', rating: null }),
        400,
        'Repertoire.EventNotCompleted',
        'avaliar antes de encerrar',
      );

      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = leaderView.page;
        await page.goto(`/portal/events/${eventId}`);
        await page.getByTestId('portal-event-detail-finish').click({ timeout: 20_000 });
        await confirmIfAsked(page);
        await pollStatus(authApi, eventId, 'Completed');

        // "Como foram as brincadeiras?" logo abaixo do feedback pós-festa.
        await page.reload();
        await expect(page.getByTestId('portal-event-feedback')).toBeVisible({ timeout: 20_000 });
        const section = page.getByTestId('repertoire-outcome');
        await expect(section).toBeVisible({ timeout: 20_000 });
        await expect(section).toContainText('Como foram as brincadeiras?');
        await expect(section).toContainText('Marque cada brincadeira: grava a cada toque e ajuda a escolher nas próximas festas.');
        await expect(page.locator('app-portal-event-feedback + app-repertoire-outcome'), 'logo abaixo do feedback').toHaveCount(1);

        await expect(page.getByTestId(`repertoire-outcome-swapped-${reserve.id}`)).toHaveText(
          `Entrou no lugar de "${swappedGame.name}"`,
        );
        await expect(page.getByTestId(`repertoire-outcome-played-${reserve.id}`), 'a que entrou só recebe a nota').toHaveCount(0);
        await expect(page.getByTestId(`repertoire-outcome-not-played-${reserve.id}`)).toHaveCount(0);
        await expect(page.getByTestId(`repertoire-outcome-not-played-${swapped.id}`)).toHaveAttribute('aria-pressed', 'true');
        const statusBeforeRating = (await apiGetRepertoire(authApi, url)).status;

        await page.getByTestId(`repertoire-outcome-played-${played.id}`).click();
        await expect(page.getByTestId(`repertoire-outcome-played-${played.id}`)).toHaveAttribute('aria-pressed', 'true');
        await page.getByTestId(`repertoire-outcome-up-${reserve.id}`).click();
        await expect(page.getByTestId(`repertoire-outcome-up-${reserve.id}`)).toHaveAttribute('aria-pressed', 'true');

        const rated = await apiGetRepertoire(authApi, url);
        expect(itemByTitle(rated, playedGame.name).outcome).toBe('Played');
        expect(itemByTitle(rated, reserveGame.name).outcome, 'a que entrou guarda o SwappedIn').toBe('SwappedIn');
        expect(itemByTitle(rated, reserveGame.name).rating).toBe('Up');
        expect(rated.status, 'a avaliação não muda a situação').toBe(statusBeforeRating);

        // "Não jogada" na reserva que entrou (CE-06).
        await expectRefused(
          await postOutcome(leader.portal.api, purl, reserve.id!, { outcome: 'NotPlayed', rating: 'Up' }),
          400,
          'Repertoire.OutcomeInvalid',
          '"Não jogada" na reserva que entrou',
        );

        // O apoio não vê a seção e a chamada direta é recusada (regra 4).
        const helperView = await openSessionPage(browser, helper.portal.tokens);
        try {
          await helperView.page.goto(`/portal/events/${eventId}`);
          await expect(helperView.page.getByTestId('portal-event-feedback')).toBeVisible({ timeout: 20_000 });
          await expect(helperView.page.getByTestId('portal-event-detail-repertoire-link')).toBeVisible({ timeout: 20_000 });
          await expect(helperView.page.getByTestId('repertoire-outcome')).toHaveCount(0);
        } finally {
          await helperView.context.close();
        }
        await expectRefused(
          await postOutcome(helper.portal.api, purl, played.id!, { outcome: 'Played', rating: 'Up' }),
          403,
          'Repertoire.NotAllowedInMode',
          'o apoio avalia',
        );

        // O 7º dia ainda vale; o 8º não (regra 3).
        backdateCompletedAtDirect(eventId, '6 days 23 hours');
        await assertOk(
          await postOutcome(leader.portal.api, purl, played.id!, { outcome: 'Played', rating: null }),
          'avaliação no 7º dia',
        );
        backdateCompletedAtDirect(eventId, '1 day 2 hours');
        const closed = await postOutcome(leader.portal.api, purl, played.id!, { outcome: 'Played', rating: null });
        expect(await firstErrorDescription(closed)).toContain(
          'O prazo de 7 dias para avaliar as brincadeiras desta festa terminou.',
        );
        await expectRefused(
          await postOutcome(leader.portal.api, purl, played.id!, { outcome: 'Played', rating: null }),
          400,
          'Repertoire.OutcomeWindowClosed',
          'avaliação no 8º dia',
        );
        expect((await apiGetRepertoire(leader.portal.api, purl)).access.canRecordOutcome).toBe(false);

        await page.reload();
        await expect(page.getByTestId('repertoire-outcome-readonly')).toHaveText(
          'O prazo de 7 dias para avaliar terminou. Fica registrado assim:',
          { timeout: 20_000 },
        );
        await expect(page.getByTestId(`repertoire-outcome-up-${reserve.id}`)).toHaveCount(0);
        await expect(page.getByTestId(`repertoire-outcome-played-${played.id}`)).toHaveCount(0);
        await expect(page.getByTestId(`repertoire-outcome-value-${reserve.id}`)).toContainText('Avaliação positiva');
        await expect(page.getByTestId(`repertoire-outcome-value-${played.id}`)).toContainText('Jogada');
      } finally {
        await leaderView.context.close();
      }

      // Regra 5: na festa seguinte, a bem avaliada vem antes nas sugestões do banco.
      const nextParty = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(10) });
      const suggestions = await apiGetSuggestions(authApi, adminRepertoireUrl(nextParty), {
        slotActivityId: slot.id,
        role: 'Main',
      });
      const ids = suggestions.suggestions.map((g) => g.gameId);
      expect(ids).toEqual(expect.arrayContaining([reserveGame.id, controlGame.id]));
      expect(ids.indexOf(reserveGame.id), 'a bem avaliada vem antes').toBeLessThan(ids.indexOf(controlGame.id));
      const rankedReserve = suggestions.suggestions.find((g) => g.gameId === reserveGame.id)!;
      expect(rankedReserve.score).toBe(1);
      expect(rankedReserve.timesSwappedIn).toBe(1);
      expect(suggestions.suggestions.find((g) => g.gameId === controlGame.id)!.score).toBe(0);

      await authPage.goto('/app/repertoire/games');
      await expect(authPage.getByTestId('games-table')).toBeVisible({ timeout: 20_000 });
      await expect(authPage.getByTestId(`games-rating-${reserveGame.id}`)).toContainText('+1');
      await expect(authPage.getByTestId(`games-rating-${reserveGame.id}`)).toContainText('entrou como reserva 1 vez');
      await expect(authPage.getByTestId(`games-rating-${controlGame.id}`)).toHaveText('0');
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });

  // E43 — §9 regra 7 e decisão 25 (a substituta da reserva que entrou é pulada).
  test('@flow E43: the recurring acceptance creates the occurrences; with the 1st defined (main, reserve and rain substitute) the responsible copies into the 2nd and sees "N copiadas, M puladas", the substitute points to the copy, the substitute of the reserve that went in is skipped, and the reserve material reaches the "o que levar" list of the 2nd through the Outbox', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(420_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const bag = await apiCreateProduct(authApi, { name: `Saco de estopa ${s}` });
    const mainGame = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const presentGame = await apiCreateGame(authApi, { name: `Dança da cadeira ${s}` });
    const reserveGame = await apiCreateGame(authApi, {
      name: `Corrida do saco ${s}`,
      materials: [{ productId: bag.id, title: bag.name, quantityMode: 'Fixed', quantity: 3 }],
    });
    const substituteGame = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const series = await setupRepertoireSeries(authApi, { slotIds: [slot.id], anchor: tenantDayPlus(21) });

    const leader = await addPortalTeamMember(authApi, tenant.tenantId, series.next, { isLeader: true });
    await apiAssignCollaborator(authApi, series.previous, leader.collaboratorId, { isLeader: true });
    const prevUrl = adminRepertoireUrl(series.previous);
    const nextUrl = adminRepertoireUrl(series.next);
    const nextPurl = portalRepertoireUrl(series.next);

    try {
      // A 1ª ocorrência: principal, reserva e substituta de chuva; no dia, uma troca.
      const add = async (u: string, gameId: string, title: string, role: 'Main' | 'Reserve' = 'Main') =>
        (await apiAddItem(authApi, u, addItemBody({ slotActivityId: slot.id, gameId, role }), title)).item;
      const main = await add(prevUrl, mainGame.id, mainGame.name);
      const present = await add(prevUrl, presentGame.id, presentGame.name);
      const reserve = await add(prevUrl, reserveGame.id, reserveGame.name, 'Reserve');
      await apiAddItem(
        authApi,
        prevUrl,
        rainSubstituteBody({ slotActivityId: slot.id, replacesItemId: main.id!, gameId: substituteGame.id }),
        substituteGame.name,
      );
      await apiStartWithLeader(authApi, series.previous, leader.collaboratorId);
      await assertOk(await postSwap(authApi, prevUrl, present.id!, reserve.id!), 'a troca no dia da 1ª');
      const orphanTitle = `Telefone sem fio ${s}`;
      await apiAddItem(
        authApi,
        prevUrl,
        rainSubstituteBody({ slotActivityId: slot.id, replacesItemId: reserve.id!, title: orphanTitle, durationMinutes: 10 }),
        orphanTitle,
      );

      // A 2ª ocorrência já tem uma das brincadeiras: é pulada.
      await add(nextUrl, presentGame.id, presentGame.name);
      const nextBefore = await apiGetRepertoire(leader.portal.api, nextPurl);
      expect(nextBefore.access.canCopyFromPrevious).toBe(true);
      const outboxBefore = repertoireChangedOutboxDirect(tenant.tenantId, series.next).length;

      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = leaderView.page;
        await openPortalRepertoire(page, series.next);
        await page.getByTestId('portal-repertoire-copy-previous').click();
        await expect(page.getByTestId('confirm-message')).toContainText('Entram como definidas.');
        await page.getByTestId('confirm-ok').click();
        await expect(snack(page, '3 copiadas, 2 puladas')).toBeVisible();
        await expect(page.getByTestId('repertoire-board')).toContainText(mainGame.name);
      } finally {
        await leaderView.context.close();
      }

      const copied = await apiGetRepertoire(authApi, nextUrl);
      const copiedMain = itemByTitle(copied, mainGame.name);
      expect(copiedMain.role).toBe('Main');
      expect(copiedMain.status, 'o responsável copia como definida').toBe('Defined');
      expect(copiedMain.outcome ?? null).toBeNull();
      expect(copiedMain.isPinned).toBe(false);
      const copiedReserve = itemByTitle(copied, reserveGame.name);
      expect(copiedReserve.role, 'a reserva que entrou volta como reserva').toBe('Reserve');
      expect(copiedReserve.outcome ?? null).toBeNull();
      const copiedSubstitute = itemByTitle(copied, substituteGame.name);
      expect(copiedSubstitute.role).toBe('RainSubstitute');
      expect(copiedSubstitute.replacesItemId, 'a substituta aponta para a cópia').toBe(copiedMain.id);
      expect(copied.items.filter((i) => i.title === presentGame.name), 'a que já estava não duplica').toHaveLength(1);
      expect(copied.items.map((i) => i.title), 'decisão 25: a substituta da reserva que entrou é pulada').not.toContain(
        orphanTitle,
      );

      // A cópia é planejamento: o Outbox leva o material à lista da 2ª.
      expect(repertoireChangedOutboxDirect(tenant.tenantId, series.next).length).toBeGreaterThan(outboxBefore);
      const checklist = await pollRepertoireChecklist(
        leader.portal.api,
        portalChecklistUrl(series.next),
        (c) => c.groups.some((g) => g.scope === 'Reserve' && g.items.some((i) => i.productId === bag.id)),
        'o material da reserva copiada chega à lista "o que levar" da 2ª',
      );
      const bagLine = checklist.groups
        .filter((g) => g.scope === 'Reserve')
        .flatMap((g) => g.items)
        .find((i) => i.productId === bag.id)!;
      expect(bagLine.quantity).toBe(3);
    } finally {
      await leader.portal.api.dispose();
    }
  });

  // E43 — §9 regra 7: o contribuidor, as recusas e o teto.
  test('@flow E43: the helper copies as suggestions; the 1st occurrence has no "Copiar da festa anterior" (400 NoPreviousOccurrence), a previous without a defined repertoire is 400 PreviousNotDefined, and a copy over a ceiling records nothing', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(420_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const mainGame = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const reserveGame = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    const defined = await setupRepertoireSeries(authApi, { slotIds: [slot.id], anchor: tenantDayPlus(42) });
    const empty = await setupRepertoireSeries(authApi, { slotIds: [slot.id], anchor: tenantDayPlus(63) });

    const leader = await addPortalTeamMember(authApi, tenant.tenantId, defined.previous, { isLeader: true });
    await apiAssignCollaborator(authApi, defined.next, leader.collaboratorId, { isLeader: true });
    await apiAssignCollaborator(authApi, empty.next, leader.collaboratorId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, defined.next);

    try {
      const prevUrl = adminRepertoireUrl(defined.previous);
      await apiAddItem(authApi, prevUrl, addItemBody({ slotActivityId: slot.id, gameId: mainGame.id }), mainGame.name);
      await apiAddItem(
        authApi,
        prevUrl,
        addItemBody({ slotActivityId: slot.id, gameId: reserveGame.id, role: 'Reserve' }),
        reserveGame.name,
      );

      // A 1ª ocorrência não tem festa anterior: sem o botão, e a chamada direta é recusada (CE-08).
      const prevPurl = portalRepertoireUrl(defined.previous);
      expect((await apiGetRepertoire(leader.portal.api, prevPurl)).access.canCopyFromPrevious).toBe(false);
      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      try {
        await openPortalRepertoire(leaderView.page, defined.previous);
        await expect(leaderView.page.getByTestId('repertoire-board')).toContainText(mainGame.name);
        await expect(leaderView.page.getByTestId('portal-repertoire-copy-previous')).toHaveCount(0);
      } finally {
        await leaderView.context.close();
      }
      const noPrevious = await postCopyFromPrevious(leader.portal.api, prevPurl);
      expect(await firstErrorDescription(noPrevious)).toContain('Não há festa anterior nesta série para copiar.');
      await expectRefused(
        await postCopyFromPrevious(leader.portal.api, prevPurl),
        400,
        'Repertoire.NoPreviousOccurrence',
        'Portal: copiar na 1ª ocorrência',
      );
      await expectRefused(
        await postCopyFromPrevious(authApi, prevUrl),
        400,
        'Repertoire.NoPreviousOccurrence',
        'painel: copiar na 1ª ocorrência',
      );

      // A anterior sem repertório definido (CE-09).
      const emptyPurl = portalRepertoireUrl(empty.next);
      const notDefined = await postCopyFromPrevious(leader.portal.api, emptyPurl);
      expect(await firstErrorDescription(notDefined)).toContain('A festa anterior da série não tem repertório definido.');
      await expectRefused(
        await postCopyFromPrevious(leader.portal.api, emptyPurl),
        400,
        'Repertoire.PreviousNotDefined',
        'copiar de uma anterior sem repertório',
      );
      expect((await apiGetRepertoire(authApi, adminRepertoireUrl(empty.next))).items).toHaveLength(0);

      // Acima do teto de reservas, nada é copiado (CE-10).
      const nextUrl = adminRepertoireUrl(defined.next);
      const nextPurl = portalRepertoireUrl(defined.next);
      const reserves: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const title = `Reserva ${i} ${s}`;
        const { item } = await apiAddItem(
          authApi,
          nextUrl,
          addItemBody({ slotActivityId: slot.id, title, durationMinutes: 5, role: 'Reserve' }),
          title,
        );
        reserves.push(item.id!);
      }
      const beforeCeiling = repertoireSnapshot(await apiGetRepertoire(authApi, nextUrl));
      await expectRefused(
        await postCopyFromPrevious(helper.portal.api, nextPurl),
        400,
        'Repertoire.TooManyReserves',
        'cópia acima do teto de reservas',
      );
      expect(repertoireSnapshot(await apiGetRepertoire(authApi, nextUrl)), 'nada é copiado').toEqual(beforeCeiling);

      // Com espaço, o apoio copia como sugestões dele.
      await assertOk(await authApi.delete(`${nextUrl}/items/${reserves[0]}`), 'o gestor tira uma reserva');
      const copyRes = await postCopyFromPrevious(helper.portal.api, nextPurl);
      await assertOk(copyRes, 'o apoio copia');
      const result = await readJson<{ copied: number; skipped: number; repertoire: EventRepertoire }>(copyRes);
      expect(result.copied).toBe(2);
      expect(result.skipped).toBe(0);
      for (const title of [mainGame.name, reserveGame.name]) {
        const item = itemByTitle(result.repertoire, title);
        expect(item.status, `${title}: o contribuidor copia como sugestão`).toBe('Suggested');
        expect(item.suggestedByCollaboratorId).toBe(helper.collaboratorId);
      }
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });

  // E44 — §9 regra 6 e "Testes" de permissão.
  test('@flow E44: the manager promotes the free game of the party to the bank and it shows in "Catálogo → Brincadeiras" with "Vinda de uma festa", the duration and the material of the item; the card loses the button; promoting again is 409 ItemAlreadyInBank and a repeated name 409 GameNameTaken; the Financial user does not see "Promover ao banco", "Trocar por reserva" nor "Copiar da festa anterior" and gets 403 on the four writes', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(420_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const bankGame = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const reserveGame = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    const series = await setupRepertoireSeries(authApi, { slotIds: [slot.id], anchor: tenantDayPlus(14) });
    const eventId = series.next;
    const url = adminRepertoireUrl(eventId);
    const collaborator = await apiCreateCollaborator(authApi);
    await apiAssignCollaborator(authApi, eventId, collaborator.id, { isLeader: true });

    const freeTitle = `Caça ao tesouro ${s}`;
    const { item: free } = await apiAddItem(
      authApi,
      url,
      itemWithMaterialsBody({
        slotActivityId: slot.id,
        title: freeTitle,
        durationMinutes: 15,
        materials: [{ title: 'Envelopes de pista', quantityMode: 'Fixed', quantity: 6 }],
      }),
      freeTitle,
    );
    const otherFreeTitle = `Cabo de guerra ${s}`;
    const { item: otherFree } = await apiAddItem(
      authApi,
      url,
      addItemBody({ slotActivityId: slot.id, title: otherFreeTitle, durationMinutes: 10 }),
      otherFreeTitle,
    );
    const { item: bankItem } = await apiAddItem(
      authApi,
      url,
      addItemBody({ slotActivityId: slot.id, gameId: bankGame.id }),
      bankGame.name,
    );
    const { item: reserve } = await apiAddItem(
      authApi,
      url,
      addItemBody({ slotActivityId: slot.id, gameId: reserveGame.id, role: 'Reserve' }),
      reserveGame.name,
    );
    await apiStartWithLeader(authApi, eventId, collaborator.id);

    // O gestor vê as três ações (festa de série, em andamento, com item livre).
    await openRepertoireTab(authPage, eventId);
    await expect(authPage.getByTestId('repertoire-tab-copy-previous')).toBeVisible();
    await expect(authPage.getByTestId(`repertoire-item-swap-${bankItem.id}`)).toBeVisible();
    await expect(authPage.getByTestId(`repertoire-item-promote-bank-${bankItem.id}`), 'só o item livre').toHaveCount(0);

    // O Financeiro, com usuário de verdade: nada à vista e 403 nas quatro escritas.
    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    try {
      const before = repertoireSnapshot(await apiGetRepertoire(authApi, url));
      const calls = [
        ['swap', () => postSwap(financial.api, url, bankItem.id!, reserve.id!)],
        ['outcome', () => postOutcome(financial.api, url, bankItem.id!, { outcome: 'Played', rating: 'Up' })],
        ['copy-from-previous', () => postCopyFromPrevious(financial.api, url)],
        ['promote', () => financial.api.post(`${url}/items/${otherFree.id}/promote`, { data: promoteBody(`Intrusa ${s}`) })],
      ] as const;
      for (const [what, call] of calls) {
        expect((await call()).status(), `Financeiro: ${what}`).toBe(403);
      }
      expect(repertoireSnapshot(await apiGetRepertoire(authApi, url)), 'nada mudou com o Financeiro').toEqual(before);

      const financialView = await openSessionPage(browser, financial.tokens);
      try {
        const page = financialView.page;
        await openRepertoireTab(page, eventId);
        await expect(page.getByTestId(`repertoire-item-${free.id}`)).toBeVisible();
        await expect(page.getByTestId(`repertoire-item-promote-bank-${free.id}`)).toHaveCount(0);
        await expect(page.getByTestId(`repertoire-item-swap-${bankItem.id}`)).toHaveCount(0);
        await expect(page.getByTestId('repertoire-tab-copy-previous')).toHaveCount(0);
      } finally {
        await financialView.context.close();
      }
    } finally {
      await financial.api.dispose();
    }

    // O nome repetido no banco fica no formulário (CE-14).
    await authPage.getByTestId(`repertoire-item-promote-bank-${otherFree.id}`).click();
    await expect(authPage.getByTestId('promote-repertoire-item-name')).toHaveValue(otherFreeTitle);
    await authPage.getByTestId('promote-repertoire-item-name').fill(bankGame.name);
    await authPage.getByTestId('promote-repertoire-item-minAge').fill('4');
    await authPage.getByTestId('promote-repertoire-item-maxAge').fill('10');
    await authPage.getByTestId('promote-repertoire-item-save').click();
    await expect(authPage.getByTestId('promote-repertoire-item-error')).toHaveText('Brincadeira já existe com este nome.');
    await authPage.getByTestId('promote-repertoire-item-cancel').click();
    await expectRefused(
      await authApi.post(`${url}/items/${otherFree.id}/promote`, { data: promoteBody(bankGame.name) }),
      409,
      'Repertoire.GameNameTaken',
      'promover com nome do banco',
    );
    expect(itemByTitle(await apiGetRepertoire(authApi, url), otherFreeTitle).gameId, 'nada entrou no banco').toBeNull();

    // Promover a livre (CF-05).
    await authPage.getByTestId(`repertoire-item-promote-bank-${free.id}`).click();
    await expect(authPage.getByTestId('promote-repertoire-item-name')).toHaveValue(freeTitle);
    await expect(authPage.getByTestId('promote-repertoire-item-from-item')).toContainText('15 min');
    await expect(authPage.getByTestId('promote-repertoire-item-from-item')).toContainText('1 material.');
    await authPage.getByTestId('promote-repertoire-item-minAge').fill('4');
    await authPage.getByTestId('promote-repertoire-item-maxAge').fill('10');
    await authPage.getByTestId('promote-repertoire-item-energy').click();
    await authPage.getByRole('option', { name: 'Moderada', exact: true }).click();
    await authPage.getByTestId('promote-repertoire-item-save').click();
    await expect(snack(authPage, `"${freeTitle}" entrou no banco de brincadeiras`)).toBeVisible();
    await expect(authPage.getByTestId(`repertoire-item-promote-bank-${free.id}`), 'o cartão perde o botão').toHaveCount(0);

    const promotedId = itemByTitle(await apiGetRepertoire(authApi, url), freeTitle).gameId;
    expect(promotedId, 'o item passa a apontar para a brincadeira nova').toBeTruthy();
    const gameRes = await authApi.get(`/api/repertoire/games/${promotedId}`);
    await assertOk(gameRes, 'GET da brincadeira promovida');
    const game = await readJson<{
      name: string;
      source: string;
      durationMinutes: number;
      materials: Array<{ title: string; quantity: number | null }>;
    }>(gameRes);
    expect(game.name).toBe(freeTitle);
    expect(game.source).toBe('PromotedFromEvent');
    expect(game.durationMinutes).toBe(15);
    expect(game.materials.map((m) => m.title)).toEqual(['Envelopes de pista']);

    await authPage.goto(`/app/repertoire/games/${promotedId}`);
    await expect(authPage.getByTestId('game-form-status')).toContainText('Vinda de uma festa', { timeout: 20_000 });
    await expect(authPage.getByTestId('game-form-duration')).toHaveValue('15');
    await expect(authPage.getByTestId('game-form-material-title-0')).toHaveValue('Envelopes de pista');

    // Promover de novo (CE-13).
    const again = await authApi.post(`${url}/items/${free.id}/promote`, { data: promoteBody(`${freeTitle} 2`) });
    expect(await firstErrorDescription(again)).toContain('Esta brincadeira já está no banco.');
    await expectRefused(
      await authApi.post(`${url}/items/${free.id}/promote`, { data: promoteBody(`${freeTitle} 3`) }),
      409,
      'Repertoire.ItemAlreadyInBank',
      'promover de novo',
    );
  });

  // E45 — §9 "Testes" (cross-tenant), painel e Portal.
  test('@flow E45: swapping, rating, copying and promoting on the party of company B are 404 in the panel and in the Portal and change nothing; an occurrence of a series of company B is never the "previous" of a party of company A', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(420_000);
    const s = uniqueSuffix();

    // Empresa B: a série, a 1ª encerrada e a 2ª em andamento, com itens.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    const otherSlot = await apiCreateRepertoireSlot(otherApi, `Brincadeiras dirigidas ${s}`);
    const otherMainGame = await apiCreateGame(otherApi, { name: `Batata quente ${s}` });
    const otherReserveGame = await apiCreateGame(otherApi, { name: `Corrida do saco ${s}` });
    const otherSeries = await setupRepertoireSeries(otherApi, { slotIds: [otherSlot.id], anchor: tenantDayPlus(14) });
    const otherLeader = await apiCreateCollaborator(otherApi);
    const otherPrevUrl = adminRepertoireUrl(otherSeries.previous);
    const otherNextUrl = adminRepertoireUrl(otherSeries.next);
    const addTo = async (u: string, gameId: string, title: string, role: 'Main' | 'Reserve' = 'Main') =>
      (await apiAddItem(otherApi, u, addItemBody({ slotActivityId: otherSlot.id, gameId, role }), title)).item;
    const otherRated = await addTo(otherPrevUrl, otherMainGame.id, otherMainGame.name);
    await addTo(otherPrevUrl, otherReserveGame.id, otherReserveGame.name, 'Reserve');
    for (const id of [otherSeries.previous, otherSeries.next]) {
      await apiAssignCollaborator(otherApi, id, otherLeader.id, { isLeader: true });
    }
    await apiStartWithLeader(otherApi, otherSeries.previous, otherLeader.id);
    await assertOk(await otherApi.post(`/api/events/${otherSeries.previous}/complete`), 'B encerra a 1ª');
    const otherMain = await addTo(otherNextUrl, otherMainGame.id, otherMainGame.name);
    const otherReserve = await addTo(otherNextUrl, otherReserveGame.id, otherReserveGame.name, 'Reserve');
    const freeTitle = `Caça ao tesouro ${s}`;
    const { item: otherFree } = await apiAddItem(
      otherApi,
      otherNextUrl,
      addItemBody({ slotActivityId: otherSlot.id, title: freeTitle, durationMinutes: 15 }),
      freeTitle,
    );
    await apiStartWithLeader(otherApi, otherSeries.next, otherLeader.id);

    // Empresa A: uma festa avulsa com líder no Portal.
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const game = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(30) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const otherPortal = await loginPortalCollaborator(other.tenantId, otherLeader.id);

    try {
      await apiAddItem(authApi, adminRepertoireUrl(eventId), addItemBody({ slotActivityId: slot.id, gameId: game.id }), game.name);
      const prevBefore = repertoireSnapshot(await apiGetRepertoire(otherApi, otherPrevUrl));
      const nextBefore = repertoireSnapshot(await apiGetRepertoire(otherApi, otherNextUrl));

      // O painel da empresa A nas festas da empresa B.
      const adminCalls = [
        ['swap', () => postSwap(authApi, otherNextUrl, otherMain.id!, otherReserve.id!)],
        ['outcome', () => postOutcome(authApi, otherPrevUrl, otherRated.id!, { outcome: 'Played', rating: 'Up' })],
        ['copy-from-previous', () => postCopyFromPrevious(authApi, otherNextUrl)],
        ['promote', () => authApi.post(`${otherNextUrl}/items/${otherFree.id}/promote`, { data: promoteBody(`Intrusa ${s}`) })],
      ] as const;
      for (const [what, call] of adminCalls) {
        expect((await call()).status(), `painel da empresa A: ${what}`).toBe(404);
      }

      // O Portal: o líder da empresa A nas festas da empresa B.
      const otherNextPurl = portalRepertoireUrl(otherSeries.next);
      const otherPrevPurl = portalRepertoireUrl(otherSeries.previous);
      const portalCalls = [
        ['swap', () => postSwap(leader.portal.api, otherNextPurl, otherMain.id!, otherReserve.id!)],
        ['outcome', () => postOutcome(leader.portal.api, otherPrevPurl, otherRated.id!, { outcome: 'Played', rating: 'Up' })],
        ['copy-from-previous', () => postCopyFromPrevious(leader.portal.api, otherNextPurl)],
      ] as const;
      for (const [what, call] of portalCalls) {
        expect((await call()).status(), `Portal da empresa A: ${what}`).toBe(404);
      }

      expect(repertoireSnapshot(await apiGetRepertoire(otherApi, otherPrevUrl)), 'nada mudou na 1ª da empresa B').toEqual(prevBefore);
      expect(repertoireSnapshot(await apiGetRepertoire(otherApi, otherNextUrl)), 'nada mudou na 2ª da empresa B').toEqual(nextBefore);
      expect(itemByTitle(await apiGetRepertoire(otherApi, otherNextUrl), freeTitle).gameId, 'nada entrou no banco de B').toBeNull();
      // O dono da festa ainda age nela (a recusa acima foi pelo tenant, não pela festa).
      expect((await apiGetRepertoire(otherApi, otherNextUrl)).access.canSwap).toBe(true);
      expect((await apiGetRepertoire(otherPortal.api, otherNextPurl)).access.canSwap).toBe(true);

      // A série da empresa B nunca é a "anterior" da festa da empresa A, nem com o mesmo id de série.
      execSql(
        `UPDATE "Events" SET "SeriesId" = '${otherSeries.seriesId.replace(/'/g, "''")}' WHERE "Id" = '${eventId.replace(/'/g, "''")}';`,
      );
      const collided = await apiGetRepertoire(authApi, adminRepertoireUrl(eventId));
      expect(collided.access.canCopyFromPrevious, 'sem "Copiar da festa anterior"').toBe(false);
      await expectRefused(
        await postCopyFromPrevious(authApi, adminRepertoireUrl(eventId)),
        400,
        'Repertoire.NoPreviousOccurrence',
        'painel A: a anterior da série de B',
      );
      await expectRefused(
        await postCopyFromPrevious(leader.portal.api, portalRepertoireUrl(eventId)),
        400,
        'Repertoire.NoPreviousOccurrence',
        'Portal A: a anterior da série de B',
      );
      expect(
        (await apiGetRepertoire(authApi, adminRepertoireUrl(eventId))).items.map((i) => i.title),
        'nada da empresa B entrou na festa da empresa A',
      ).toEqual([game.name]);
    } finally {
      await leader.portal.api.dispose();
      await otherPortal.api.dispose();
      await otherApi.dispose();
    }
  });
});

