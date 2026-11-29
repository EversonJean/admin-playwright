import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateProduct, apiListNotifications } from '../../helpers/api-entities';
import { adminChecklistUrl } from '../../helpers/material-margin';
import {
  apiActivateRainPlan,
  apiCreateRainActivity,
  apiGetRainPlan,
  apiPutRainPlan,
  apiTriggerDailyJob,
  openRainPlanTab,
  TRIGGER_TIMEOUT,
  tenantDayPlus,
  uniqueSuffix,
} from '../../helpers/rain-plan';
import {
  addItemBody,
  addPortalTeamMember,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateRepertoireSlot,
  apiGetRepertoire,
  apiPutRepertoireSettings,
  boardTab,
  type CreatedGame,
  type EventRepertoire,
  expectRefused,
  itemByTitle,
  openPortalRepertoire,
  openRepertoireTab,
  pollRepertoireChecklist,
  portalRepertoireUrl,
  type RepertoireChecklist,
  type RepertoireItem,
  rainSubstituteBody,
  setupRainRepertoireParty,
  setupRepertoireParty,
} from '../../helpers/repertoire';
import { openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.14 — Versão de chuva do repertório
 * Diagrama: docs/fluxos/negocio-6.14-repertorio-versao-de-chuva.mmd
 * Plano: docs/implementar/PLANO-REPERTORIO-DA-FESTA.md §7 (RP-E, Etapa 303),
 * decisão 9. Registro e2e: E31, E32, E33 e E34; cobre também o E5 (com o E31 e
 * o E32: a substituta de chuva da festa ao ar livre entra no grupo "Plano B
 * (chuva)" da lista "o que levar"; ativar o Plano B abre o repertório na versão
 * de chuva, no painel e no Portal).
 *
 * Clima: o fake do back chove só AMANHÃ (`Weather:FakeRainyDayOffsets = [1]`,
 * 85% das 12h às 18h); as festas do E33 são amanhã, das 14h às 18h.
 *
 * O ciclo diário do E33 é o `NotificationTriggerService`, disparado pelo
 * gatilho manual do tenant (`POST /api/notifications/trigger-overdue`, o mesmo
 * do 6.8 e do 6.13): no mesmo ciclo, o aviso de chuva do Plano B
 * (`RainPlanForecastReminderService`, que grava o `RainRiskNotifiedOn`) roda
 * ANTES do lembrete do repertório (`RepertoireReminderService`), que manda o
 * "Complete a versão de chuva". É o serviço que o `NotificationTriggerWorker`
 * roda, só que para este tenant e sem depender da marca do período do worker,
 * que o "Rodar agora" do Super Admin pode já ter gravado para o dia.
 */

const RAIN_TITLE = 'Complete a versão de chuva';

/** "dd/MM" de uma data ISO (YYYY-MM-DD), como o back escreve o dia do aviso de chuva. */
function ddMM(iso: string): string {
  const [, month, day] = iso.split('-');
  return `${day}/${month}`;
}

interface RainScene {
  s: string;
  slot: { id: string; name: string };
  eventId: string;
  url: string;
  /** A atividade de local fechado do Plano B (pronto). */
  planActivity: { id: string; name: string };
  /** "Pique-pega": `Main` definido, só ao ar livre, sem substituta. */
  outdoor: RepertoireItem;
}

/**
 * Festa com um bloco de 40 min, Plano B "Pronto" (que troca o bloco inteiro
 * com `replacesSlot`) e "Pique-pega" (só ao ar livre, 15 min) definida pelo
 * gestor no bloco.
 */
async function rainScene(
  api: APIRequestContext,
  opts: { venue: 'OpenAir' | 'Sheltered'; eventDate: string; replacesSlot?: boolean },
): Promise<RainScene> {
  const s = uniqueSuffix();
  const slot = await apiCreateRepertoireSlot(api, `Brincadeiras dirigidas ${s}`);
  const eventId = await setupRainRepertoireParty(api, {
    slotIds: [slot.id],
    eventDate: opts.eventDate,
    venue: opts.venue,
  });
  const planActivity = await apiCreateRainActivity(api, `Oficina de massinha ${s}`, { indoorSuitability: 'Indoor' });
  const view = await apiPutRainPlan(api, eventId, [
    { activityId: planActivity.id, replacesActivityId: opts.replacesSlot ? slot.id : null },
  ]);
  expect(view.plan?.status, 'Plano B pronto').toBe('Ready');

  const url = adminRepertoireUrl(eventId);
  const title = `Pique-pega ${s}`;
  const { item: outdoor } = await apiAddItem(
    api,
    url,
    addItemBody({ slotActivityId: slot.id, title, durationMinutes: 15, indoorSuitability: 'OutdoorOnly' }),
    title,
  );
  expect(outdoor.status, 'o gestor inclui já definida').toBe('Defined');
  return { s, slot, eventId, url, planActivity, outdoor };
}

const slotOf = (rep: EventRepertoire, slotId: string) => rep.slots.find((sl) => sl.activityId === slotId)!;

const attentionCodes = (rep: EventRepertoire) => rep.review.attentionPoints.map((p) => p.code);

/** Linhas de uma lista (`scope`), de qualquer grupo. */
const linesOf = (c: RepertoireChecklist, scope: 'Main' | 'RainPlan' | 'Reserve') =>
  c.groups.filter((g) => g.scope === scope).flatMap((g) => g.items);

/** Escolhe no diálogo aberto a brincadeira do banco e salva. */
async function pickGameAndSave(page: Page, game: CreatedGame): Promise<void> {
  const search = page.getByTestId('repertoire-item-game');
  await search.click();
  await search.fill(game.name);
  await page.getByTestId(`repertoire-item-game-option-${game.id}`).click();
  await page.getByTestId('repertoire-item-save').click();
}

test.describe('Fluxo 6.14 — Versão de chuva do repertório', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E31 (e E5) — §7 regras 1, 2, 2a, 4, 5 e 6; decisão 9.
  test('@flow E31: open-air party with a ready Plano B and "Pique-pega" (open air only) defined: "Se chover" open with "Versão de chuva incompleta: 1 brincadeira sem substituta"; "Escolher substituta" puts it in the slot of the main game, the version is complete and the rain counter sums the substitute; its material goes to the "Plano B (chuva)" group; activating the Plano B opens the "Repertório" tab on "Se chover" with "Plano B ativo desde …", deactivating goes back to "Principal" with ActivatedAt still stored', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(360_000);
    const scene = await rainScene(authApi, { venue: 'OpenAir', eventDate: tenantDayPlus(5) });
    const { slot, outdoor, url, eventId } = scene;
    const product = await apiCreateProduct(authApi, { name: `Lenço ${scene.s}` });
    const substitute = await apiCreateGame(authApi, {
      name: `Mímica ${scene.s}`,
      durationMinutes: 15,
      indoorSuitability: 'Indoor',
      materials: [{ productId: product.id, title: product.name, quantityMode: 'Fixed', quantity: 3 }],
    });

    // Regras 1, 2 e 4: aberta, incompleta, "Pique-pega" conta 0 min na chuva.
    let rep = await apiGetRepertoire(authApi, url);
    expect(rep.activeVersion).toBe('Main');
    expect(rep.rainVersion?.availability).toBe('Open');
    expect(rep.rainVersion?.missingSubstitutes).toBe(1);
    expect(rep.isRainVersionComplete).toBe(false);
    expect(attentionCodes(rep), 'ponto de atenção da chuva').toContain('RainVersionIncomplete');
    const mainMinutes = slotOf(rep, slot.id).main!.definedMinutes;
    expect(slotOf(rep, slot.id).rain!.definedMinutes, 'só ao ar livre sem substituta conta 0').toBe(0);

    await openRepertoireTab(authPage, eventId);
    await boardTab(authPage, 'Se chover').click();
    await expect(authPage.getByTestId('repertoire-board-rain')).toHaveAttribute('data-availability', 'Open');
    await expect(authPage.getByTestId('repertoire-board-rain')).toContainText(
      'Se chover, cada brincadeira só ao ar livre troca pela substituta; as que funcionam em local fechado continuam.',
    );
    await expect(authPage.getByTestId('repertoire-board-rain-incomplete')).toHaveText(
      'Versão de chuva incompleta: 1 brincadeira sem substituta',
    );
    await expect(authPage.getByTestId(`repertoire-rain-item-missing-${outdoor.id}`)).toHaveText(
      'Sem substituta · conta 0 min',
    );

    // "Escolher substituta": o diálogo com o papel e o bloco fixos.
    const choose = authPage.getByTestId(`repertoire-rain-choose-${outdoor.id}`);
    await expect(choose).toContainText('Escolher substituta');
    await choose.click();
    await expect(authPage.getByTestId('repertoire-item-replaces-hint')).toContainText(
      `Se chover, entra no lugar de "${outdoor.title}"`,
    );
    await pickGameAndSave(authPage, substitute);
    await expect(snack(authPage, 'Substituta para chuva escolhida')).toBeVisible();

    rep = await apiGetRepertoire(authApi, url);
    const sub = itemByTitle(rep, substitute.name);
    expect(sub.role).toBe('RainSubstitute');
    expect(sub.replacesItemId, 'aponta para o principal').toBe(outdoor.id);
    expect(sub.slotActivityId, 'herda o bloco do principal').toBe(slot.id);
    expect(sub.status, 'o gestor escolhe já definida').toBe('Defined');
    expect(rep.isRainVersionComplete, 'a versão de chuva fica completa').toBe(true);
    expect(rep.rainVersion?.missingSubstitutes).toBe(0);
    expect(attentionCodes(rep)).not.toContain('RainVersionIncomplete');
    const rainMinutes = substitute.durationMinutes + (rep.transitionMinutes ?? 0);
    expect(slotOf(rep, slot.id).rain!.definedMinutes, 'o contador da chuva soma a substituta').toBe(rainMinutes);
    expect(slotOf(rep, slot.id).main!.definedMinutes, 'a principal não muda').toBe(mainMinutes);

    await expect(authPage.getByTestId('repertoire-board-rain-incomplete')).toHaveCount(0);
    await expect(
      authPage.getByTestId('repertoire-board-rain').getByTestId(`repertoire-item-${sub.id}`),
    ).toBeVisible();
    await expect(authPage.getByTestId(`repertoire-rain-slot-minutes-${slot.id}`)).toContainText(
      `${rainMinutes} de ${slotOf(rep, slot.id).contractedMinutes} min`,
    );
    await expect(authPage.getByTestId(`repertoire-rain-choose-${outdoor.id}`)).toHaveCount(0);

    // Regra 6: o material da substituta definida vai para a lista do Plano B, nunca para a principal.
    const checklist = await pollRepertoireChecklist(
      authApi,
      adminChecklistUrl(eventId),
      (c) => linesOf(c, 'RainPlan').some((l) => l.productId === product.id),
      'o material da substituta no grupo "Plano B (chuva)"',
    );
    const rainLine = linesOf(checklist, 'RainPlan').find((l) => l.productId === product.id)!;
    expect(rainLine.source).toBe('Repertoire');
    expect(linesOf(checklist, 'Main').some((l) => l.productId === product.id), 'fora da lista principal').toBe(false);

    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByRole('tab', { name: 'Checklist', exact: true }).click();
    await expect(authPage.getByTestId('material-checklist-rain-plan')).toBeVisible({ timeout: 20_000 });
    const toggle = authPage.getByTestId('material-checklist-rain-plan-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(authPage.getByTestId('material-checklist-rain-plan-groups')).toContainText(product.name);

    // Regra 5: ativar o Plano B pela aba dele abre o repertório em "Se chover".
    await openRainPlanTab(authPage, eventId);
    await authPage.getByTestId('rain-plan-activate').click();
    await authPage.getByTestId('activate-rain-plan-reason').fill('Previsão de chuva');
    await authPage.getByTestId('activate-rain-plan-confirm').click();
    await expect(authPage.getByTestId('rain-plan-active-since')).toContainText('Plano B ativo desde');

    rep = await apiGetRepertoire(authApi, url);
    expect(rep.activeVersion).toBe('Rain');
    expect(rep.rainPlanActivatedAt).not.toBeNull();

    await openRepertoireTab(authPage, eventId);
    await expect(boardTab(authPage, 'Se chover')).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    await expect(authPage.getByTestId('repertoire-board-rain-active')).toHaveText(/Plano B ativo desde \d{2}:\d{2}/);

    // Desativado volta à principal, embora o plano guarde a hora da ativação.
    await openRainPlanTab(authPage, eventId);
    await authPage.getByTestId('rain-plan-deactivate').click();
    await authPage.getByTestId('confirm-ok').click();
    await expect(authPage.getByTestId('rain-plan-active-banner')).toHaveCount(0);
    const plan = (await apiGetRainPlan(authApi, eventId)).plan!;
    expect(plan.status).toBe('Ready');
    expect(plan.activatedAt, 'o ActivatedAt continua gravado').not.toBeNull();

    rep = await apiGetRepertoire(authApi, url);
    expect(rep.activeVersion, 'volta pela situação do plano, não pelo ActivatedAt').toBe('Main');
    expect(rep.rainPlanActivatedAt).toBeNull();

    await openRepertoireTab(authPage, eventId);
    await expect(boardTab(authPage, 'Principal')).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    await boardTab(authPage, 'Se chover').click();
    await expect(authPage.getByTestId('repertoire-board-rain')).toBeVisible();
    await expect(authPage.getByTestId('repertoire-board-rain-active')).toHaveCount(0);
  });

  // E31 (parte) — §7 regras 1 e 3: a festa coberta e o bloco que o Plano B troca.
  test('@flow E31: a covered party shows the optional rain version without charge; the slot the Plano B replaces shows "Substituído pelo Plano B: <título>" and asks nothing', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    const covered = await rainScene(authApi, { venue: 'Sheltered', eventDate: tenantDayPlus(5) });
    const replaced = await rainScene(authApi, { venue: 'OpenAir', eventDate: tenantDayPlus(5), replacesSlot: true });

    // Coberta: recolhida, monta-se igual, sem cobrança.
    let rep = await apiGetRepertoire(authApi, covered.url);
    expect(rep.rainVersion?.availability).toBe('Collapsed');
    expect(rep.isRainVersionComplete, 'fora da versão aberta, nada é cobrado').toBe(true);
    expect(attentionCodes(rep)).not.toContain('RainVersionIncomplete');

    await openRepertoireTab(authPage, covered.eventId);
    await boardTab(authPage, 'Se chover').click();
    await expect(authPage.getByTestId('repertoire-board-rain')).toHaveAttribute('data-availability', 'Collapsed');
    await expect(authPage.getByTestId('repertoire-board-rain-optional')).toHaveText('Opcional: o local não é ao ar livre.');
    await expect(authPage.getByTestId('repertoire-board-rain-incomplete')).toHaveCount(0);
    await expect(authPage.getByTestId(`repertoire-rain-item-missing-${covered.outdoor.id}`)).toHaveText(
      'Sem substituta · conta 0 min',
    );
    await expect(authPage.getByTestId(`repertoire-rain-choose-${covered.outdoor.id}`)).toBeVisible();

    // Bloco trocado pelo Plano B: não pede nada.
    rep = await apiGetRepertoire(authApi, replaced.url);
    expect(rep.rainVersion?.availability).toBe('Open');
    const rainSlot = rep.rainVersion!.slots.find((sl) => sl.activityId === replaced.slot.id)!;
    expect(rainSlot.replacedByRainPlanTitle).toContain(replaced.planActivity.name);
    expect(rainSlot.missingSubstitutes).toBe(0);
    expect(rep.isRainVersionComplete).toBe(true);
    expect(attentionCodes(rep)).not.toContain('RainVersionIncomplete');

    await openRepertoireTab(authPage, replaced.eventId);
    await boardTab(authPage, 'Se chover').click();
    await expect(authPage.getByTestId(`repertoire-rain-slot-replaced-${replaced.slot.id}`)).toHaveText(
      `Substituído pelo Plano B: ${rainSlot.replacedByRainPlanTitle}`,
    );
    await expect(authPage.getByTestId(`repertoire-rain-slot-counter-${replaced.slot.id}`)).toHaveCount(0);
    await expect(authPage.getByTestId(`repertoire-rain-choose-${replaced.outdoor.id}`)).toHaveCount(0);
    await expect(authPage.getByTestId('repertoire-board-rain-incomplete')).toHaveCount(0);
  });

  // E32 — §7 "Telas" e regra 2a; matriz da RP-C (o responsável define, o colega sugere).
  test('@flow E32: in the Portal, with real users, the leader chooses the substitute (enters defined) and the helper suggests one for another game (enters suggested, under the main game, and the leader accepts it)', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const scene = await rainScene(authApi, { venue: 'OpenAir', eventDate: tenantDayPlus(6) });
    const secondTitle = `Pega-bandeira ${scene.s}`;
    const { item: second } = await apiAddItem(
      authApi,
      scene.url,
      addItemBody({ slotActivityId: scene.slot.id, title: secondTitle, durationMinutes: 10, indoorSuitability: 'OutdoorOnly' }),
      secondTitle,
    );
    const chosen = await apiCreateGame(authApi, { name: `Mímica ${scene.s}`, durationMinutes: 15 });
    const suggested = await apiCreateGame(authApi, { name: `Estátua ${scene.s}`, durationMinutes: 10 });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, scene.eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, scene.eventId);
    const purl = portalRepertoireUrl(scene.eventId);

    try {
      // O apoio sugere a substituta de "Pega-bandeira".
      const helperView = await openSessionPage(browser, helper.portal.tokens);
      let pendingId = '';
      try {
        const page = helperView.page;
        await openPortalRepertoire(page, scene.eventId);
        await boardTab(page, 'Se chover').click();
        await expect(page.getByTestId('repertoire-board-rain-incomplete')).toHaveText(
          'Versão de chuva incompleta: 2 brincadeiras sem substituta',
        );
        const suggest = page.getByTestId(`repertoire-rain-choose-${second.id}`);
        await expect(suggest).toContainText('Sugerir substituta');
        await suggest.click();
        await expect(page.getByTestId('repertoire-item-replaces-hint')).toContainText(
          `Se chover, entra no lugar de "${secondTitle}"`,
        );
        await pickGameAndSave(page, suggested);
        await expect(snack(page, 'Sugestão enviada ao responsável')).toBeVisible();

        const rep = await apiGetRepertoire(helper.portal.api, purl);
        const pending = itemByTitle(rep, suggested.name);
        expect(pending.role).toBe('RainSubstitute');
        expect(pending.status, 'o apoio só sugere').toBe('Suggested');
        expect(pending.replacesItemId).toBe(second.id);
        expect(rep.rainVersion?.missingSubstitutes, 'sugestão não completa a versão').toBe(2);
        pendingId = pending.id!;

        await expect(page.getByTestId('repertoire-board-rain').getByTestId(`repertoire-item-${pendingId}`)).toBeVisible();
        await expect(page.getByTestId(`repertoire-rain-choose-${second.id}`), 'a escolha não se oferece de novo').toHaveCount(0);
      } finally {
        await helperView.context.close();
      }

      // O líder (responsável) aceita a sugestão e escolhe a de "Pique-pega".
      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = leaderView.page;
        await openPortalRepertoire(page, scene.eventId);
        await boardTab(page, 'Se chover').click();
        await page.getByTestId(`repertoire-item-accept-${pendingId}`).click();
        await expect(snack(page, 'Sugestão aceita: entrou como definida')).toBeVisible();
        await expect(page.getByTestId('repertoire-board-rain-incomplete')).toHaveText(
          'Versão de chuva incompleta: 1 brincadeira sem substituta',
        );

        const choose = page.getByTestId(`repertoire-rain-choose-${scene.outdoor.id}`);
        await expect(choose).toContainText('Escolher substituta');
        await choose.click();
        await pickGameAndSave(page, chosen);
        await expect(snack(page, 'Substituta para chuva escolhida')).toBeVisible();
        await expect(page.getByTestId('repertoire-board-rain-incomplete')).toHaveCount(0);
      } finally {
        await leaderView.context.close();
      }

      const final = await apiGetRepertoire(authApi, scene.url);
      const accepted = itemByTitle(final, suggested.name);
      expect(accepted.status, 'a aceita entra definida').toBe('Defined');
      expect(accepted.replacesItemId).toBe(second.id);
      const leaderChoice = itemByTitle(final, chosen.name);
      expect(leaderChoice.role).toBe('RainSubstitute');
      expect(leaderChoice.status, 'o responsável escolhe já definida').toBe('Defined');
      expect(leaderChoice.replacesItemId).toBe(scene.outdoor.id);
      expect(final.isRainVersionComplete).toBe(true);
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });

  // E32 (parte) — §7 regra 5 e "Telas" (Plano B ativo; sem escrita pela matriz da RP-C).
  test('@flow E32: with the Plano B activated the Portal page opens on "Se chover" with "Plano B ativo desde …"; with the list "Fechado" without suggestions the team sees the tab without the button and the POST is 403 NotAllowedInMode', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const scene = await rainScene(authApi, { venue: 'OpenAir', eventDate: tenantDayPlus(6) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, scene.eventId, { isLeader: true });
    const purl = portalRepertoireUrl(scene.eventId);
    await apiActivateRainPlan(authApi, scene.eventId, 'Previsão de chuva');

    try {
      const rep = await apiGetRepertoire(leader.portal.api, purl);
      expect(rep.activeVersion).toBe('Rain');
      expect(rep.rainPlanActivatedAt).not.toBeNull();

      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = view.page;
        await openPortalRepertoire(page, scene.eventId);
        await expect(boardTab(page, 'Se chover')).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
        await expect(page.getByTestId('repertoire-board-rain-active')).toHaveText(/Plano B ativo desde \d{2}:\d{2}/);
        await expect(page.getByTestId(`repertoire-rain-choose-${scene.outdoor.id}`)).toBeVisible();

        // Fora da matriz da RP-C: a lista "Fechado" sem sugestões.
        await apiPutRepertoireSettings(authApi, scene.eventId, {
          editMode: 'Locked',
          acceptsSuggestions: false,
          responsibleCollaboratorId: null,
        });
        await page.reload();
        await expect(page.getByTestId('portal-repertoire-summary')).toBeVisible({ timeout: 20_000 });
        await expect(boardTab(page, 'Se chover')).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
        await expect(page.getByTestId('repertoire-board-rain-incomplete')).toHaveText(
          'Versão de chuva incompleta: 1 brincadeira sem substituta',
        );
        await expect(page.getByTestId(`repertoire-rain-item-missing-${scene.outdoor.id}`)).toBeVisible();
        await expect(page.getByTestId(`repertoire-rain-choose-${scene.outdoor.id}`)).toHaveCount(0);
      } finally {
        await view.context.close();
      }

      await expectRefused(
        await leader.portal.api.post(`${purl}/items`, {
          data: rainSubstituteBody({
            slotActivityId: scene.slot.id,
            replacesItemId: scene.outdoor.id!,
            title: `Mímica ${scene.s}`,
            durationMinutes: 15,
          }),
        }),
        403,
        'Repertoire.NotAllowedInMode',
        'substituta com a lista fechada',
      );
      const after = await apiGetRepertoire(authApi, scene.url);
      expect(after.items.some((i) => i.role === 'RainSubstitute'), 'nada entra').toBe(false);
    } finally {
      await leader.portal.api.dispose();
    }
  });

  // E32 (parte) — "o usuário sem portal.repertoirewrite vê a aba sem o botão e recebe 403 no POST".
  // Não há como montar esse usuário de verdade: a permission vem da role global
  // `CollaboratorPortal` (tabela `RolePermissions`, sem tenant), em cache de 5 min
  // no `PermissionService`; tirá-la mudaria todos os usuários do Portal dos outros
  // specs que rodam em paralelo (o mesmo motivo do E21 no 13.10). Coberto no back
  // por `PortalRepertoireEndpointTests.RainSubstitute_TheLeaderChoosesOneTheRecreatorSuggestsTheOtherAndWithoutWriteIs403`
  // e na tela por `portal-event-repertoire.spec.ts` ("without portal.repertoirewrite the tab shows without the button, and nothing opens").
  test.fixme('@flow E32: a Portal user without portal.repertoirewrite sees the rain tab without the button and gets 403 on the POST', async () => {});

  // E33 — §7 regra 4 (o aviso ao responsável com o aviso de chuva do Plano B).
  test('@flow E33: the daily cycle on the rainy open-air party of tomorrow records RainRiskNotifiedOn and the responsible gets "Complete a versão de chuva" in the Portal bell, which opens the repertoire; running again the same day does not repeat; the covered party and the complete version get nothing; the helper gets nothing', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(2 * TRIGGER_TIMEOUT + 300_000);
    const tomorrow = tenantDayPlus(1);
    const today = tenantDayPlus(0);
    const open = await rainScene(authApi, { venue: 'OpenAir', eventDate: tomorrow });
    const covered = await rainScene(authApi, { venue: 'Sheltered', eventDate: tomorrow });
    const complete = await rainScene(authApi, { venue: 'OpenAir', eventDate: tomorrow });
    await apiAddItem(
      authApi,
      complete.url,
      rainSubstituteBody({
        slotActivityId: complete.slot.id,
        replacesItemId: complete.outdoor.id!,
        title: `Mímica ${complete.s}`,
        durationMinutes: 15,
      }),
      `Mímica ${complete.s}`,
    );
    expect((await apiGetRepertoire(authApi, complete.url)).isRainVersionComplete).toBe(true);

    const leader = await addPortalTeamMember(authApi, tenant.tenantId, open.eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, open.eventId);
    const coveredLeader = await addPortalTeamMember(authApi, tenant.tenantId, covered.eventId, { isLeader: true });
    const completeLeader = await addPortalTeamMember(authApi, tenant.tenantId, complete.eventId, { isLeader: true });

    const rainNotices = async (api: APIRequestContext, eventId: string) =>
      (await apiListNotifications(api)).filter(
        (n) => n.type === 'RepertoireRequested' && n.contextEntityId === eventId && n.title === RAIN_TITLE,
      );

    try {
      await apiTriggerDailyJob(authApi);

      // O aviso de chuva do Plano B grava o dia nas festas ao ar livre; a coberta não é avisada.
      expect((await apiGetRainPlan(authApi, open.eventId)).plan!.rainRiskNotifiedOn).toBe(today);
      expect((await apiGetRainPlan(authApi, complete.eventId)).plan!.rainRiskNotifiedOn).toBe(today);
      expect((await apiGetRainPlan(authApi, covered.eventId)).plan!.rainRiskNotifiedOn).toBeNull();

      await expect
        .poll(async () => (await rainNotices(leader.portal.api, open.eventId)).length, {
          message: 'o responsável recebe "Complete a versão de chuva"',
        })
        .toBe(1);
      const notice = (await rainNotices(leader.portal.api, open.eventId))[0]!;
      expect(notice.message).toContain(
        `1 brincadeira só ao ar livre está sem substituta (aviso de chuva de ${ddMM(today)}).`,
      );
      expect(await rainNotices(helper.portal.api, open.eventId), 'o apoio não recebe').toHaveLength(0);
      expect(await rainNotices(coveredLeader.portal.api, covered.eventId), 'a festa coberta não recebe').toHaveLength(0);
      expect(await rainNotices(completeLeader.portal.api, complete.eventId), 'a versão completa não recebe').toHaveLength(0);

      // O ponto de atenção da chuva no painel.
      const rep = await apiGetRepertoire(authApi, open.url);
      expect(attentionCodes(rep)).toContain('RainVersionIncomplete');
      await openRepertoireTab(authPage, open.eventId);
      await expect(
        authPage.getByTestId('repertoire-tab-attention').locator('[data-code="RainVersionIncomplete"]'),
      ).toHaveText(`"${open.outdoor.title}" é só ao ar livre e ainda não tem substituta para chuva.`);

      // Rodar de novo no mesmo dia não repete.
      await apiTriggerDailyJob(authApi);
      expect(await rainNotices(leader.portal.api, open.eventId), 'um por festa e dia de aviso').toHaveLength(1);
      expect(await rainNotices(helper.portal.api, open.eventId)).toHaveLength(0);

      // O sino do Portal abre o repertório da festa.
      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = view.page;
        await page.goto('/portal/notifications');
        const row = page.getByTestId(`portal-notification-${notice.id}`);
        await expect(row).toContainText(RAIN_TITLE, { timeout: 20_000 });
        await row.click();
        await page.waitForURL(new RegExp(`/portal/events/${open.eventId}/repertoire$`), { timeout: 20_000 });
        await expect(page.getByTestId('portal-repertoire-summary')).toBeVisible({ timeout: 20_000 });
      } finally {
        await view.context.close();
      }
    } finally {
      for (const member of [leader, helper, coveredLeader, completeLeader]) await member.portal.api.dispose();
    }
  });

  // E34 — §7 "Testes" (cross-tenant).
  test('@flow E34: a substitute whose replacesItemId is a game of company B is 400 Repertoire.ReplacesInvalid and neither party changes; the POST on the party of company B is 404', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const scene = await rainScene(authApi, { venue: 'OpenAir', eventDate: tenantDayPlus(6) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, scene.eventId, { isLeader: true });

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const s = uniqueSuffix();
      const otherSlot = await apiCreateRepertoireSlot(otherApi, `Brincadeiras dirigidas ${s}`);
      const otherEventId = await setupRepertoireParty(otherApi, { slotIds: [otherSlot.id], eventDate: tenantDayPlus(6) });
      const otherUrl = adminRepertoireUrl(otherEventId);
      const otherTitle = `Pique-pega B ${s}`;
      const { item: otherMain } = await apiAddItem(
        otherApi,
        otherUrl,
        addItemBody({ slotActivityId: otherSlot.id, title: otherTitle, durationMinutes: 15, indoorSuitability: 'OutdoorOnly' }),
        otherTitle,
      );
      const before = await apiGetRepertoire(authApi, scene.url);
      const otherBefore = await apiGetRepertoire(otherApi, otherUrl);

      // Substituta na festa da empresa A apontando para a brincadeira da empresa B.
      const crossBody = rainSubstituteBody({
        slotActivityId: scene.slot.id,
        replacesItemId: otherMain.id!,
        title: `Mímica ${s}`,
        durationMinutes: 15,
      });
      await expectRefused(
        await authApi.post(`${scene.url}/items`, { data: crossBody }),
        400,
        'Repertoire.ReplacesInvalid',
        'painel: replacesItemId de outra empresa',
      );
      await expectRefused(
        await leader.portal.api.post(`${portalRepertoireUrl(scene.eventId)}/items`, { data: crossBody }),
        400,
        'Repertoire.ReplacesInvalid',
        'Portal: replacesItemId de outra empresa',
      );

      // A festa da empresa B não existe para a empresa A.
      const onOther = rainSubstituteBody({
        slotActivityId: otherSlot.id,
        replacesItemId: otherMain.id!,
        title: `Mímica ${s}`,
        durationMinutes: 15,
      });
      expect((await authApi.get(otherUrl)).status(), 'GET na festa da empresa B').toBe(404);
      expect((await authApi.post(`${otherUrl}/items`, { data: onOther })).status(), 'POST na festa da empresa B').toBe(404);
      expect(
        (await leader.portal.api.post(`${portalRepertoireUrl(otherEventId)}/items`, { data: onOther })).status(),
        'POST do Portal na festa da empresa B',
      ).toBe(404);

      // Nenhuma das duas festas muda.
      const after = await apiGetRepertoire(authApi, scene.url);
      expect(after.items.map((i) => i.id).sort()).toEqual(before.items.map((i) => i.id).sort());
      expect(after.items.some((i) => i.role === 'RainSubstitute')).toBe(false);
      const otherAfter = await apiGetRepertoire(otherApi, otherUrl);
      expect(otherAfter.items.map((i) => i.id).sort()).toEqual(otherBefore.items.map((i) => i.id).sort());
      expect(otherAfter.items.some((i) => i.role === 'RainSubstitute')).toBe(false);
    } finally {
      await otherApi.dispose();
      await leader.portal.api.dispose();
    }
  });
});
