import { APIRequestContext, Locator, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiSetAiFeature, apiSetSettingParameter } from '../../helpers/api-entities';
import { adminChecklistUrl } from '../../helpers/material-margin';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { apiCreateRainActivity, apiPutRainPlan, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  REPERTOIRE_AI_CARD,
  REPERTOIRE_AI_LIMIT_KEY,
  addItemBody,
  addPortalTeamMember,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateRepertoireSlot,
  apiGetRepertoire,
  apiGetSuggestions,
  apiPutRepertoireSettings,
  boardTab,
  expectRefused,
  firstErrorDescription,
  freshSessionTokens,
  getSuggestions,
  itemByTitle,
  openPortalRepertoire,
  openRepertoireTab,
  openSlotSuggestions,
  pollRepertoireChecklist,
  portalRepertoireUrl,
  postRepertoireAi,
  repertoireAiPrompts,
  repertoireAiUsageDirect,
  type RepertoireAiSuggestions,
  type RepertoireChecklist,
  type RepertoireItem,
  scriptRepertoireAi,
  setupRainRepertoireParty,
  setupRepertoireParty,
} from '../../helpers/repertoire';
import { assertOk, readJson } from '../../helpers/response';
import { loginAsRole, openSessionPage, portalDeclineEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.25 — Sugestões do repertório pelo banco e pela IA
 * Diagrama: docs/fluxos/negocio-6.25-repertorio-sugestoes.mmd
 * Plano: docs/implementar/PLANO-REPERTORIO-DA-FESTA.md §8 (RP-F, Etapa 304).
 * Registro e2e: E36, E37, E38 e E39; o E36 amplia (e cobre) o E6: "Sugerir com
 * IA" pelo fake devolve só o que cabe no tempo restante, com a resposta armada
 * pelo id de uma brincadeira do banco do tenant que vai no prompt, e "Aceitar"
 * grava sem nova request no inbox do fake.
 *
 * IA: o fake da OpenAI casa a resposta roteirizada pelo TEXTO do prompt. O id do
 * bloco (atividade contratada criada pelo teste) vai em "# Blocos do repertório"
 * nos três modos, e só esta festa o tem: é o `match` de `scriptRepertoireAi`.
 *
 * Tempo: o bloco tem 40 min e a troca entre brincadeiras é de 2 min
 * (`REPERTOIRE_TRANSITION_MINUTES`); "Pique-pega" (15 min) definida deixa 23.
 */

const TRANSITION = 2;

interface SuggestionsScene {
  s: string;
  slot: { id: string; name: string };
  eventId: string;
  url: string;
  /** "Pique-pega": `Main` definido, só ao ar livre, sem substituta e sem material. */
  outdoor: RepertoireItem;
}

/**
 * A "Sugestões: Festa 2" da massa: ao ar livre, Plano B pronto que NÃO troca o
 * bloco (a versão de chuva fica aberta) e "Pique-pega" definida pelo gestor no
 * bloco de 40 min, com 23 min livres.
 */
async function suggestionsScene(api: APIRequestContext, eventDate: string): Promise<SuggestionsScene> {
  const s = uniqueSuffix();
  const slot = await apiCreateRepertoireSlot(api, `Brincadeiras dirigidas ${s}`);
  const eventId = await setupRainRepertoireParty(api, { slotIds: [slot.id], eventDate, venue: 'OpenAir' });
  const planActivity = await apiCreateRainActivity(api, `Oficina de massinha ${s}`, { indoorSuitability: 'Indoor' });
  const plan = await apiPutRainPlan(api, eventId, [{ activityId: planActivity.id, replacesActivityId: null }]);
  expect(plan.plan?.status, 'Plano B pronto').toBe('Ready');

  const url = adminRepertoireUrl(eventId);
  const title = `Pique-pega ${s}`;
  const { item: outdoor } = await apiAddItem(
    api,
    url,
    addItemBody({ slotActivityId: slot.id, title, durationMinutes: 15, indoorSuitability: 'OutdoorOnly' }),
    title,
  );
  expect(outdoor.status, 'o gestor inclui já definida').toBe('Defined');
  return { s, slot, eventId, url, outdoor };
}

/** Festa comercial com um bloco vazio de 40 min (para as recusas e o Portal). */
async function plainScene(api: APIRequestContext, eventDate = tenantDayPlus(12)) {
  const s = uniqueSuffix();
  const slot = await apiCreateRepertoireSlot(api, `Brincadeiras dirigidas ${s}`);
  const eventId = await setupRepertoireParty(api, { slotIds: [slot.id], eventDate });
  return { s, slot, eventId, url: adminRepertoireUrl(eventId), purl: portalRepertoireUrl(eventId) };
}

/** Resposta da IA em `Games` com uma brincadeira livre que cabe em qualquer bloco vazio. */
function freeGamePayload(title: string) {
  return {
    games: [
      {
        gameId: null,
        title,
        durationMinutes: 10,
        rules: 'Em roda, um de cada vez.',
        themeAdaptation: null,
        indoorSuitability: 'Indoor',
        replacesItemId: null,
        materials: [],
      },
    ],
    materials: [],
    tips: [],
  };
}

const slotOf = (rep: { slots: Array<{ activityId: string; main?: { definedMinutes: number } }> }, id: string) =>
  rep.slots.find((sl) => sl.activityId === id)!;

/** Os cartões do banco da gaveta, na ordem da tela (o id da brincadeira de cada um). */
async function bankCardIds(drawer: Locator): Promise<string[]> {
  const testIds = await drawer
    .getByTestId('repertoire-suggestions-list')
    .locator('[data-testid^="repertoire-suggestion-bank-"]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-testid') ?? ''));
  return testIds.map((t) => t.replace('repertoire-suggestion-bank-', ''));
}

/** Os cartões do resultado da IA (brincadeiras), sem o botão e a etiqueta de mesmo prefixo. */
function aiGameCards(page: Page): Locator {
  return page.getByTestId('repertoire-suggestions-ai-result').locator('article[data-testid^="repertoire-suggestions-ai-game-"]');
}

const linesOf = (c: RepertoireChecklist, scope: 'Main' | 'RainPlan' | 'Reserve') =>
  c.groups.filter((g) => g.scope === scope).flatMap((g) => g.items);

test.describe('Fluxo 6.25 — Sugestões do repertório pelo banco e pela IA', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E36 (e E6) — §8 "Sem IA" (critério 1 e filtros), "Com IA" (três modos, sanitização do tempo) e "Telas".
  test('@flow E36: with the add-on and the "Repertório com IA" card on, the drawer of a slot with 23 free min lists first the bank games that fit; "Adicionar" saves with source Bank and the counter rises; "Sugerir com IA" (scripted with a bank game id of the tenant that goes in the prompt) brings only what fits, "Completar materiais" proposes the list of the item and "Tornar à prova de chuva" the indoor substitute; "Aceitar" saves by the item POST/PUT without a new request to the fake, and the accepted material goes to the "o que levar" list', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(360_000);
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const scene = await suggestionsScene(authApi, tenantDayPlus(5));
    const { s, slot, eventId, url, outdoor } = scene;
    // Nomes em ordem alfabética entre as que cabem (critério 6, com 2 a 5 empatados).
    const added = await apiCreateGame(authApi, { name: `Batata quente ${s}`, durationMinutes: 10 });
    const tooLong = await apiCreateGame(authApi, { name: `Caça ao tesouro ${s}`, durationMinutes: 25 });
    const aiPick = await apiCreateGame(authApi, { name: `Estátua ${s}`, durationMinutes: 5 });
    const rainPick = await apiCreateGame(authApi, { name: `Massinha ${s}`, durationMinutes: 12, indoorSuitability: 'Indoor' });

    let rep = await apiGetRepertoire(authApi, url);
    expect(rep.transitionMinutes, 'troca de 2 min entre brincadeiras').toBe(TRANSITION);
    expect(slotOf(rep, slot.id).main!.definedMinutes, 'Pique-pega + troca').toBe(15 + TRANSITION);
    expect(rep.aiSuggestionsEnabled, 'add-on e card ligados').toBe(true);
    expect(rep.rainVersion?.availability, 'versão de chuva aberta').toBe('Open');

    // Sem IA: as que cabem nos 23 min primeiro; a que já está no repertório fica fora.
    const bank = await apiGetSuggestions(authApi, url, { slotActivityId: slot.id, role: 'Main' });
    expect(bank.remainingMinutes).toBe(23);
    expect(bank.suggestions.map((g) => g.gameId)).toEqual([added.id, aiPick.id, rainPick.id, tooLong.id]);
    expect(bank.suggestions.find((g) => g.gameId === tooLong.id)!.fitsRemaining).toBe(false);
    expect(bank.suggestions.filter((g) => g.fitsRemaining).map((g) => g.gameId)).toEqual([added.id, aiPick.id, rainPick.id]);

    await openRepertoireTab(authPage, eventId);
    await openSlotSuggestions(authPage, slot.id);
    const drawer = authPage.getByTestId('repertoire-suggestions-drawer');
    await expect(authPage.getByTestId('repertoire-suggestions-title')).toContainText(`Sugestões · ${slot.name} · Principal`);
    await expect(authPage.getByTestId('repertoire-suggestions-remaining')).toHaveText('Faltam 23 min no bloco');
    expect(await bankCardIds(drawer)).toEqual([added.id, aiPick.id, rainPick.id, tooLong.id]);
    await expect(authPage.getByTestId(`repertoire-suggestion-overflow-${tooLong.id}`)).toHaveText('passa do tempo do bloco');
    await expect(drawer.locator('[data-testid^="repertoire-suggestion-overflow-"]')).toHaveCount(1);
    await expect(authPage.getByTestId(`repertoire-suggestion-bank-${added.id}`)).toContainText('10 min');
    await expect(authPage.getByTestId(`repertoire-suggestion-bank-${added.id}`)).toContainText('3 a 12 anos');

    // "Adicionar": POST de item com source Bank; o contador sobe e o cartão sai.
    await authPage.getByTestId(`repertoire-suggestion-add-bank-${added.id}`).click();
    await expect(snack(authPage, 'Brincadeira adicionada')).toBeVisible();
    await expect(authPage.getByTestId(`repertoire-suggestion-bank-${added.id}`)).toHaveCount(0);
    await expect(authPage.getByTestId('repertoire-suggestions-remaining')).toHaveText('Faltam 11 min no bloco');
    rep = await apiGetRepertoire(authApi, url);
    const addedItem = itemByTitle(rep, added.name);
    expect(addedItem.source).toBe('Bank');
    expect(addedItem.gameId).toBe(added.id);
    expect(addedItem.status).toBe('Defined');
    expect(slotOf(rep, slot.id).main!.definedMinutes, 'o contador sobe').toBe(15 + 10 + 2 * TRANSITION);

    // "Sugerir com IA" (Games): com 11 min livres, a do banco de 5 min e a livre
    // de 2 min cabem; a livre de 8 e a do banco de 25 passam e caem.
    const since = new Date().toISOString();
    await scriptRepertoireAi(slot.id, {
      games: [
        { gameId: aiPick.id, title: aiPick.name, durationMinutes: 5, rules: null, themeAdaptation: `Com a música do tema ${s}`, indoorSuitability: 'Indoor', replacesItemId: null, materials: [] },
        { gameId: null, title: `Dança das cadeiras ${s}`, durationMinutes: 8, rules: 'Quando a música para, senta.', themeAdaptation: null, indoorSuitability: 'Indoor', replacesItemId: null, materials: [] },
        { gameId: tooLong.id, title: tooLong.name, durationMinutes: 25, rules: null, themeAdaptation: null, indoorSuitability: 'Indoor', replacesItemId: null, materials: [] },
        { gameId: null, title: `Telefone sem fio ${s}`, durationMinutes: 2, rules: 'Em roda, cochichando.', themeAdaptation: null, indoorSuitability: 'Indoor', replacesItemId: null, materials: [] },
      ],
      materials: [],
      tips: [`Comece pela mais calma ${s}`],
    });
    await drawer.getByTestId('repertoire-suggestions-ai-games').click();
    const aiResult = authPage.getByTestId('repertoire-suggestions-ai-result');
    await expect(aiResult).toBeVisible({ timeout: 30_000 });
    await expect(aiGameCards(authPage)).toHaveCount(2);
    await expect(aiGameCards(authPage).nth(0)).toContainText(aiPick.name);
    await expect(aiGameCards(authPage).nth(0)).toContainText('do banco');
    await expect(aiGameCards(authPage).nth(1)).toContainText(`Telefone sem fio ${s}`);
    await expect(aiGameCards(authPage).nth(1)).toContainText('nova');
    await expect(aiResult).not.toContainText(`Dança das cadeiras ${s}`);
    await expect(aiResult).not.toContainText(tooLong.name);
    await expect(authPage.getByTestId('repertoire-suggestions-ai-tips')).toContainText(`Comece pela mais calma ${s}`);
    await expect(authPage.getByTestId('repertoire-suggestions-ai-remaining')).toHaveText('Restam 4 sugestões com IA nesta festa.');
    let prompts = await repertoireAiPrompts(slot.id, since);
    expect(prompts, 'uma chamada ao provedor').toHaveLength(1);
    expect(JSON.stringify(prompts[0]!.body), 'a brincadeira do banco do tenant vai no prompt como candidata').toContain(aiPick.id);
    expect(JSON.stringify(prompts[0]!.body), 'a que já está no repertório não é candidata').not.toContain(added.id);

    // "Aceitar": POST de item com source Ai, sem nova chamada à IA.
    await authPage.getByTestId('repertoire-suggestions-ai-game-accept-0').click();
    await expect(snack(authPage, 'Brincadeira adicionada')).toBeVisible();
    await expect(aiGameCards(authPage)).toHaveCount(1);
    await expect(aiGameCards(authPage).nth(0)).toContainText(`Telefone sem fio ${s}`);
    rep = await apiGetRepertoire(authApi, url);
    const aiItem = itemByTitle(rep, aiPick.name);
    expect(aiItem.source).toBe('Ai');
    expect(aiItem.gameId).toBe(aiPick.id);
    expect(aiItem.status).toBe('Defined');
    expect(await repertoireAiPrompts(slot.id, since), 'aceitar não chama a IA').toHaveLength(1);

    // "Completar materiais": a lista inteira proposta para "Pique-pega"; aceitar é o PUT do item.
    await scriptRepertoireAi(slot.id, {
      games: [],
      materials: [
        {
          itemId: outdoor.id,
          materials: [{ productId: null, title: `Lenço ${s}`, quantityMode: 'Fixed', quantity: 3, unit: 'un' }],
        },
      ],
      tips: [],
    });
    await drawer.getByTestId('repertoire-suggestions-ai-materials').click();
    const materialsCard = authPage.getByTestId(`repertoire-suggestions-ai-materials-${outdoor.id}`);
    await expect(materialsCard).toBeVisible({ timeout: 30_000 });
    await expect(materialsCard).toContainText('Materiais propostos (a lista inteira do item):');
    await expect(materialsCard).toContainText(`Lenço ${s}`);
    expect(await repertoireAiPrompts(slot.id, since)).toHaveLength(2);
    await authPage.getByTestId(`repertoire-suggestions-ai-materials-accept-${outdoor.id}`).click();
    await expect(snack(authPage, 'Materiais atualizados')).toBeVisible();
    rep = await apiGetRepertoire(authApi, url);
    const withMaterial = itemByTitle(rep, outdoor.title);
    expect((withMaterial.materials ?? []).map((m) => m.title)).toEqual([`Lenço ${s}`]);
    expect(withMaterial.materials![0]!.quantityMode).toBe('Fixed');
    expect(Number(withMaterial.materials![0]!.quantity)).toBe(3);
    expect(await repertoireAiPrompts(slot.id, since), 'aceitar não chama a IA').toHaveLength(2);

    // O material aceito entra na lista "o que levar" (pelo Outbox `RepertoireChanged`).
    const checklist = await pollRepertoireChecklist(
      authApi,
      adminChecklistUrl(eventId),
      (c) => linesOf(c, 'Main').some((l) => l.title === `Lenço ${s}`),
      'o material aceito na lista "o que levar"',
    );
    expect(linesOf(checklist, 'Main').find((l) => l.title === `Lenço ${s}`)!.source).toBe('Repertoire');

    // "Tornar à prova de chuva": a substituta de local fechado para "Pique-pega".
    await scriptRepertoireAi(slot.id, {
      games: [
        { gameId: rainPick.id, title: rainPick.name, durationMinutes: 12, rules: null, themeAdaptation: null, indoorSuitability: 'Indoor', replacesItemId: outdoor.id, materials: [] },
      ],
      materials: [],
      tips: [],
    });
    await drawer.getByTestId('repertoire-suggestions-ai-rain-proof').click();
    await expect(authPage.getByTestId('repertoire-suggestions-ai-game-replaces-0')).toHaveText(
      `se chover, no lugar de "${outdoor.title}"`,
      { timeout: 30_000 },
    );
    await expect(aiGameCards(authPage)).toHaveCount(1);
    await expect(aiGameCards(authPage).nth(0)).toContainText(rainPick.name);
    expect(await repertoireAiPrompts(slot.id, since)).toHaveLength(3);
    await authPage.getByTestId('repertoire-suggestions-ai-game-accept-0').click();
    await expect(snack(authPage, 'Substituta para chuva escolhida')).toBeVisible();
    rep = await apiGetRepertoire(authApi, url);
    const substitute = itemByTitle(rep, rainPick.name);
    expect(substitute.role).toBe('RainSubstitute');
    expect(substitute.replacesItemId).toBe(outdoor.id);
    expect(substitute.slotActivityId).toBe(slot.id);
    expect(substitute.source).toBe('Ai');
    expect(rep.isRainVersionComplete, 'a versão de chuva fica completa').toBe(true);
    expect(await repertoireAiPrompts(slot.id, since), 'aceitar não chama a IA').toHaveLength(3);

    await boardTab(authPage, 'Se chover').click();
    await expect(authPage.getByTestId('repertoire-board-rain').getByTestId(`repertoire-item-${substitute.id}`)).toBeVisible();
  });

  // E37 — §8 regra 5 (card desligado), "Permissão".
  test('@flow E37: with the card turned off in the Central de IA, "Sugerir com IA" gets 403 AiFeature.Disabled, the buttons disappear with "A IA do repertório foi desligada na Central de IA" and do not come back after reloading, and the bank keeps working', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const { s, slot, eventId, url } = await plainScene(authApi);
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });

    await openRepertoireTab(authPage, eventId);
    await openSlotSuggestions(authPage, slot.id);
    await expect(authPage.getByTestId('repertoire-suggestions-ai-actions')).toBeVisible();

    const since = new Date().toISOString();
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, false);
    await authPage.getByTestId('repertoire-suggestions-ai-games').click();
    await expect(authPage.getByTestId('repertoire-suggestions-ai-disabled')).toHaveText(
      'A IA do repertório foi desligada na Central de IA',
    );
    await expect(authPage.getByTestId('repertoire-suggestions-ai-actions')).toHaveCount(0);
    await expect(authPage.getByTestId(`repertoire-suggestion-add-bank-${game.id}`)).toBeVisible();

    await expectRefused(
      await postRepertoireAi(authApi, url, { mode: 'Games', slotActivityId: slot.id }),
      403,
      'AiFeature.Disabled',
      'card desligado',
    );
    expect((await apiGetRepertoire(authApi, url)).aiSuggestionsEnabled).toBe(false);
    const bank = await apiGetSuggestions(authApi, url, { slotActivityId: slot.id });
    expect(bank.suggestions.map((g) => g.gameId)).toContain(game.id);
    expect(await repertoireAiPrompts(slot.id, since), 'nada chega ao provedor').toHaveLength(0);
    expect(repertoireAiUsageDirect(eventId)).toHaveLength(0);

    // Recarregando, os botões não voltam enquanto o card estiver desligado.
    await openRepertoireTab(authPage, eventId);
    await openSlotSuggestions(authPage, slot.id);
    await expect(authPage.getByTestId(`repertoire-suggestion-bank-${game.id}`)).toBeVisible();
    await expect(authPage.getByTestId('repertoire-suggestions-ai-actions')).toHaveCount(0);
  });

  // E37 — §8 regra 5 (sem `feature_ai`): o atributo de entitlement, com o banco funcionando.
  test('@flow E37: without the AI add-on (plan_free) the AI buttons do not show and the POST gets 403 Entitlement.NotIncludedInPlan; the bank suggestions and "Adicionar" keep working', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const { s, slot, eventId, url } = await plainScene(authApi);
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    // O plano do signup traz `feature_ai`; o Gratuito não. Pelo painel, e não por
    // SQL: a empresa já foi lida e o cache de entitlements (PLANO-PERFORMANCE §3)
    // só é invalidado pela gravação do back.
    await apiChangeTenantPlanBySuperAdmin(tenant.tenantId, 'plan_free');

    const since = new Date().toISOString();
    expect((await apiGetRepertoire(authApi, url)).aiSuggestionsEnabled, 'sem o add-on').toBe(false);
    await expectRefused(
      await postRepertoireAi(authApi, url, { mode: 'Games', slotActivityId: slot.id }),
      403,
      'Entitlement.NotIncludedInPlan',
      'sem feature_ai',
    );

    await openRepertoireTab(authPage, eventId);
    await openSlotSuggestions(authPage, slot.id);
    await expect(authPage.getByTestId(`repertoire-suggestion-bank-${game.id}`)).toBeVisible();
    await expect(authPage.getByTestId('repertoire-suggestions-ai-actions')).toHaveCount(0);
    await authPage.getByTestId(`repertoire-suggestion-add-bank-${game.id}`).click();
    await expect(snack(authPage, 'Brincadeira adicionada')).toBeVisible();
    const item = itemByTitle(await apiGetRepertoire(authApi, url), game.name);
    expect(item.source).toBe('Bank');
    expect(item.status).toBe('Defined');
    expect(await repertoireAiPrompts(slot.id, since)).toHaveLength(0);
    expect(repertoireAiUsageDirect(eventId)).toHaveLength(0);
  });

  // E37 — §8 regra 6 (teto por festa) e o parâmetro do grupo "Repertório da festa".
  test('@flow E37: with "Repertório: sugestões com IA por festa" = 1 on the parameters screen (born 5 by the backfill), the second call gets 409 "Esta festa já usou as 1 sugestões com IA…", the AiUsageLog counts the first, and the drawer shows the phrase with the AI buttons disabled', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const { s, slot, eventId, url } = await plainScene(authApi);
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });

    // A tela de parâmetros: o grupo "Repertório da festa" já traz o 5 do backfill.
    await authPage.goto('/app/settings/parameters');
    await expect(authPage.getByTestId('parameters-page')).toBeVisible({ timeout: 20_000 });
    await authPage.getByRole('tab', { name: 'Repertório da festa', exact: true }).click();
    const input = authPage.getByTestId(`setting-input-${REPERTOIRE_AI_LIMIT_KEY}`);
    await expect(input).toHaveValue('5', { timeout: 20_000 });
    await input.fill('1');
    await authPage.getByTestId(`setting-save-${REPERTOIRE_AI_LIMIT_KEY}`).click();
    await expect(snack(authPage, /salvo com sucesso/)).toBeVisible({ timeout: 20_000 });

    const since = new Date().toISOString();
    await scriptRepertoireAi(slot.id, freeGamePayload(`Telefone sem fio ${s}`));
    const first = await postRepertoireAi(authApi, url, { mode: 'Games', slotActivityId: slot.id });
    await assertOk(first, 'primeira sugestão com IA');
    const firstBody = await readJson<RepertoireAiSuggestions>(first);
    expect(firstBody.games.map((g) => g.title)).toEqual([`Telefone sem fio ${s}`]);
    expect(firstBody.remainingGenerations).toBe(0);
    expect(repertoireAiUsageDirect(eventId), 'o AiUsageLog conta a primeira, no tenant da festa').toEqual([tenant.tenantId]);

    const second = await postRepertoireAi(authApi, url, { mode: 'Games', slotActivityId: slot.id });
    expect(second.status()).toBe(409);
    const description = await firstErrorDescription(second);
    await expectRefused(second, 409, 'Repertoire.AiLimitReached', 'segunda chamada com teto 1');
    expect(description).toContain('Esta festa já usou as 1 sugestões com IA. Monte pelo banco ou ajuste à mão.');
    expect(repertoireAiUsageDirect(eventId), 'a recusa não grava uso').toHaveLength(1);
    expect(await repertoireAiPrompts(slot.id, since), 'a recusa não chega ao provedor').toHaveLength(1);

    await openRepertoireTab(authPage, eventId);
    await openSlotSuggestions(authPage, slot.id);
    await authPage.getByTestId('repertoire-suggestions-ai-games').click();
    await expect(authPage.getByTestId('repertoire-suggestions-ai-limit')).toHaveText(
      'Esta festa já usou as 1 sugestões com IA. Monte pelo banco ou ajuste à mão.',
    );
    await expect(authPage.getByTestId('repertoire-suggestions-ai-games')).toBeDisabled();
    await expect(authPage.getByTestId('repertoire-suggestions-ai-materials')).toBeDisabled();
    await expect(authPage.getByTestId(`repertoire-suggestion-add-bank-${game.id}`)).toBeVisible();
    expect(repertoireAiUsageDirect(eventId)).toHaveLength(1);
  });

  // E37 — §8 "Permissão": sem `events.update` o Financeiro lê as sugestões e não pede à IA.
  test('@flow E37: the Financial user reads the bank suggestions without "Adicionar" nor AI buttons, and gets 403 on the AI POST', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const { s, slot, eventId, url } = await plainScene(authApi);
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const since = new Date().toISOString();
    try {
      const bank = await apiGetSuggestions(financial.api, url, { slotActivityId: slot.id });
      expect(bank.suggestions.map((g) => g.gameId)).toContain(game.id);
      expect((await postRepertoireAi(financial.api, url, { mode: 'Games', slotActivityId: slot.id })).status()).toBe(403);
      expect(await repertoireAiPrompts(slot.id, since)).toHaveLength(0);
      expect(repertoireAiUsageDirect(eventId)).toHaveLength(0);

      const view = await openSessionPage(browser, financial.tokens);
      try {
        await openRepertoireTab(view.page, eventId);
        await openSlotSuggestions(view.page, slot.id);
        await expect(view.page.getByTestId(`repertoire-suggestion-bank-${game.id}`)).toBeVisible();
        await expect(view.page.locator('[data-testid^="repertoire-suggestion-add-"]')).toHaveCount(0);
        await expect(view.page.getByTestId('repertoire-suggestions-ai-actions')).toHaveCount(0);
      } finally {
        await view.context.close();
      }
    } finally {
      await financial.api.dispose();
    }
  });

  // E38 — §8 regra 4 e "Telas" (Portal): sugerir pela gaveta, IA no tenant do dono, lista fechada, escala recusada.
  test('@flow E38: in the Portal with real users the helper opens "Sugestões" and "Sugerir" makes the game a pending suggestion that the leader accepts; the AI through the Portal records the usage in the owner tenant; with the list "Fechado" without suggestions the drawer only lists and the AI POST is 403 NotAllowedInMode; who declined the assignment gets 404 on the GET and the POST', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(360_000);
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const { s, slot, eventId, purl } = await plainScene(authApi);
    const bankGame = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const aiGame = await apiCreateGame(authApi, { name: `Estátua ${s}` });
    const leftover = await apiCreateGame(authApi, { name: `Corrida do saco ${s}` });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const declined = await addPortalTeamMember(authApi, tenant.tenantId, eventId);

    try {
      const helperView = await openSessionPage(browser, helper.portal.tokens);
      const since = new Date().toISOString();
      try {
        const page = helperView.page;
        await openPortalRepertoire(page, eventId);
        await openSlotSuggestions(page, slot.id);
        await expect(page.getByTestId('repertoire-suggestions-open-bank')).toHaveCount(0);
        const suggest = page.getByTestId(`repertoire-suggestion-add-bank-${bankGame.id}`);
        await expect(suggest).toContainText('Sugerir');
        await suggest.click();
        await expect(snack(page, 'Sugestão enviada ao responsável')).toBeVisible();

        let rep = await apiGetRepertoire(leader.portal.api, purl);
        const pending = itemByTitle(rep, bankGame.name);
        expect(pending.status, 'quem não é o responsável só sugere').toBe('Suggested');
        expect(pending.suggestedByCollaboratorId).toBe(helper.collaboratorId);
        expect(pending.source).toBe('Bank');

        // A IA pelo Portal: "Aceitar" vira "Sugerir" e o uso fica no tenant do dono da festa.
        await expect(page.getByTestId('repertoire-suggestions-ai-actions')).toBeVisible();
        await scriptRepertoireAi(slot.id, {
          games: [
            { gameId: aiGame.id, title: aiGame.name, durationMinutes: 10, rules: null, themeAdaptation: null, indoorSuitability: 'Indoor', replacesItemId: null, materials: [] },
          ],
          materials: [],
          tips: [],
        });
        await page.getByTestId('repertoire-suggestions-ai-games').click();
        await expect(aiGameCards(page)).toHaveCount(1, { timeout: 30_000 });
        const accept = page.getByTestId('repertoire-suggestions-ai-game-accept-0');
        await expect(accept).toHaveText('Sugerir');
        await accept.click();
        await expect(snack(page, 'Sugestão enviada ao responsável')).toBeVisible();
        expect(repertoireAiUsageDirect(eventId), 'uma linha, no tenant da festa').toEqual([tenant.tenantId]);
        expect(await repertoireAiPrompts(slot.id, since)).toHaveLength(1);

        rep = await apiGetRepertoire(leader.portal.api, purl);
        const aiPending = itemByTitle(rep, aiGame.name);
        expect(aiPending.status).toBe('Suggested');
        expect(aiPending.source).toBe('Ai');

        // O líder aceita as duas.
        for (const item of [pending, aiPending]) {
          await assertOk(await leader.portal.api.post(`${purl}/items/${item.id}/accept`), `o líder aceita ${item.title}`);
        }
        rep = await apiGetRepertoire(leader.portal.api, purl);
        expect(itemByTitle(rep, bankGame.name).status).toBe('Defined');
        expect(itemByTitle(rep, aiGame.name).status).toBe('Defined');
      } finally {
        await helperView.context.close();
      }

      // "Fechado" sem sugestões: a gaveta só lista e a IA é recusada à equipe.
      await apiPutRepertoireSettings(authApi, eventId, { editMode: 'Locked', acceptsSuggestions: false, responsibleCollaboratorId: null });
      for (const [who, member] of [
        ['líder', leader],
        ['apoio', helper],
      ] as const) {
        await expectRefused(
          await postRepertoireAi(member.portal.api, purl, { mode: 'Games', slotActivityId: slot.id }),
          403,
          'Repertoire.NotAllowedInMode',
          `${who}: IA com a lista fechada`,
        );
        const bank = await apiGetSuggestions(member.portal.api, purl, { slotActivityId: slot.id });
        expect(bank.suggestions.map((g) => g.gameId), `${who}: a gaveta ainda lista`).toContain(leftover.id);
      }
      const lockedView = await openSessionPage(browser, await freshSessionTokens(helper.portal.email));
      try {
        await openPortalRepertoire(lockedView.page, eventId);
        await openSlotSuggestions(lockedView.page, slot.id);
        await expect(lockedView.page.getByTestId(`repertoire-suggestion-bank-${leftover.id}`)).toBeVisible();
        await expect(lockedView.page.locator('[data-testid^="repertoire-suggestion-add-"]')).toHaveCount(0);
        await expect(lockedView.page.getByTestId('repertoire-suggestions-ai-actions')).toHaveCount(0);
      } finally {
        await lockedView.context.close();
      }

      // Escala recusada: o mesmo 404 no GET das sugestões e no POST da IA.
      await portalDeclineEvent(declined.portal.api, eventId);
      await expectRefused(
        await getSuggestions(declined.portal.api, purl, { slotActivityId: slot.id }),
        404,
        'Repertoire.NotFound',
        'escala recusada: GET das sugestões',
      );
      await expectRefused(
        await postRepertoireAi(declined.portal.api, purl, { mode: 'Games', slotActivityId: slot.id }),
        404,
        'Repertoire.NotFound',
        'escala recusada: POST da IA',
      );
      expect(repertoireAiUsageDirect(eventId), 'as recusas não gravam uso').toHaveLength(1);
    } finally {
      for (const member of [leader, helper, declined]) await member.portal.api.dispose();
    }
  });

  // E38 — §8 regra 4 (congelada na véspera): a equipe só lista; o gestor não passa pelo congelamento.
  test('@flow E38: with the list frozen on the eve the leader drawer only lists and the AI POST is 409 Repertoire.Frozen; the manager still asks the AI', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiSetSettingParameter(authApi, 'REPERTOIRE_FREEZE_DAY_BEFORE', 'true');
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const { s, slot, eventId, url, purl } = await plainScene(authApi, tenantDayPlus(1));
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });

    try {
      expect((await apiGetRepertoire(leader.portal.api, purl)).review.isFrozen).toBe(true);
      await expectRefused(
        await postRepertoireAi(leader.portal.api, purl, { mode: 'Games', slotActivityId: slot.id }),
        409,
        'Repertoire.Frozen',
        'equipe na véspera',
      );
      const bank = await apiGetSuggestions(leader.portal.api, purl, { slotActivityId: slot.id });
      expect(bank.suggestions.map((g) => g.gameId)).toContain(game.id);
      expect(repertoireAiUsageDirect(eventId)).toHaveLength(0);

      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        await openPortalRepertoire(view.page, eventId);
        await openSlotSuggestions(view.page, slot.id);
        await expect(view.page.getByTestId(`repertoire-suggestion-bank-${game.id}`)).toBeVisible();
        await expect(view.page.locator('[data-testid^="repertoire-suggestion-add-"]')).toHaveCount(0);
        await expect(view.page.getByTestId('repertoire-suggestions-ai-actions')).toHaveCount(0);
      } finally {
        await view.context.close();
      }

      // O gestor não passa pelo congelamento.
      await scriptRepertoireAi(slot.id, freeGamePayload(`Telefone sem fio ${s}`));
      const byManager = await postRepertoireAi(authApi, url, { mode: 'Games', slotActivityId: slot.id });
      await assertOk(byManager, 'o gestor pede à IA na véspera');
      expect((await readJson<RepertoireAiSuggestions>(byManager)).games.map((g) => g.title)).toEqual([`Telefone sem fio ${s}`]);
      expect(repertoireAiUsageDirect(eventId)).toEqual([tenant.tenantId]);
    } finally {
      await leader.portal.api.dispose();
    }
  });

  // E39 — §8 "Cross-tenant": banco, festa e uso da IA nunca atravessam de empresa.
  test('@flow E39: two tenants — the suggestions of company A never bring a game of company B bank (neither in the drawer nor in the AI prompt); the GET and the AI POST on the company B party are 404 in the panel and in the Portal, with no AiUsageLog row and no call to the provider', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiSetAiFeature(authApi, REPERTOIRE_AI_CARD, true);
    const a = await plainScene(authApi);
    const gameA = await apiCreateGame(authApi, { name: `Batata quente A ${a.s}` });
    const leaderA = await addPortalTeamMember(authApi, tenant.tenantId, a.eventId, { isLeader: true });

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      await apiSetAiFeature(otherApi, REPERTOIRE_AI_CARD, true);
      const b = await plainScene(otherApi);
      const gameB = await apiCreateGame(otherApi, { name: `Batata quente B ${b.s}` });
      const since = new Date().toISOString();

      // Cada banco só nas sugestões da própria empresa.
      const bankA = (await apiGetSuggestions(authApi, a.url, { slotActivityId: a.slot.id })).suggestions.map((g) => g.gameId);
      expect(bankA).toContain(gameA.id);
      expect(bankA, 'brincadeira da empresa B fora das sugestões da A').not.toContain(gameB.id);
      const portalBankA = (await apiGetSuggestions(leaderA.portal.api, a.purl, { slotActivityId: a.slot.id })).suggestions.map(
        (g) => g.gameId,
      );
      expect(portalBankA).toContain(gameA.id);
      expect(portalBankA).not.toContain(gameB.id);
      const bankB = (await apiGetSuggestions(otherApi, b.url, { slotActivityId: b.slot.id })).suggestions.map((g) => g.gameId);
      expect(bankB).toContain(gameB.id);
      expect(bankB).not.toContain(gameA.id);

      // A IA da empresa A também só recebe as candidatas da A.
      await scriptRepertoireAi(a.slot.id, freeGamePayload(`Telefone sem fio ${a.s}`));
      await assertOk(await postRepertoireAi(authApi, a.url, { mode: 'Games', slotActivityId: a.slot.id }), 'IA da empresa A');
      const promptsA = await repertoireAiPrompts(a.slot.id, since);
      expect(promptsA).toHaveLength(1);
      expect(JSON.stringify(promptsA[0]!.body)).toContain(gameA.id);
      expect(JSON.stringify(promptsA[0]!.body), 'banco da B fora do prompt da A').not.toContain(gameB.id);

      // A festa da empresa B não existe para a empresa A, no painel e no Portal.
      expect((await getSuggestions(authApi, b.url, { slotActivityId: b.slot.id })).status(), 'painel: GET na festa B').toBe(404);
      expect(
        (await postRepertoireAi(authApi, b.url, { mode: 'Games', slotActivityId: b.slot.id })).status(),
        'painel: IA na festa B',
      ).toBe(404);
      expect(
        (await getSuggestions(leaderA.portal.api, b.purl, { slotActivityId: b.slot.id })).status(),
        'Portal: GET na festa B',
      ).toBe(404);
      expect(
        (await postRepertoireAi(leaderA.portal.api, b.purl, { mode: 'Games', slotActivityId: b.slot.id })).status(),
        'Portal: IA na festa B',
      ).toBe(404);

      expect(repertoireAiUsageDirect(b.eventId), 'nenhum uso de IA na festa B').toHaveLength(0);
      expect(await repertoireAiPrompts(b.slot.id, since), 'nada da festa B chega ao provedor').toHaveLength(0);
      expect(repertoireAiUsageDirect(a.eventId), 'o uso da A no tenant da A').toEqual([tenant.tenantId]);
    } finally {
      await otherApi.dispose();
      await leaderA.portal.api.dispose();
    }
  });
});
