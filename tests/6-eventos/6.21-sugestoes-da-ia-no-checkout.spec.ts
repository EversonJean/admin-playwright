import { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateProduct, apiSetAiFeature } from '../../helpers/api-entities';
import { backdateCheckoutAiSuggestedAtDirect, seedCheckoutAiSuggestionsDirect } from '../../helpers/db-helper';
import {
  CHECKOUT_AI_FEATURE,
  EventCheckout,
  EventCheckoutItem,
  apiCheckoutPost,
  apiGetCheckout,
  apiTurnOnCheckout,
  checkoutPost,
  openCheckoutTab,
} from '../../helpers/event-checkout';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { RoleSession, loginAsRole, openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.21 — Sugestões da IA no checkout da festa
 * Diagrama: docs/fluxos/negocio-6.21-sugestoes-da-ia-no-checkout.mmd
 * Plano: docs/implementar/PLANO-CHECKOUT-DA-FESTA.md §7 (CK-E) itens 2, 4 e 5,
 * R-E1, R-E2, R-E5, R-E7, decisões 2 e 23; registro e2e E16 e E17 (a parte do
 * admin; a do Portal está no `13.10`).
 *
 * IA: o fake da OpenAI casa a resposta roteirizada pelo TEXTO do prompt. Todo
 * pedido do checkout abre com "Sugira itens para o checkout da festa", que é de
 * todas as festas; o `match` é o sufixo único do teste, que vai no prompt pelo
 * nome da atividade contratada e do material ("Atividades contratadas",
 * "Material que vai à festa").
 *
 * Relógio: a stack do e2e não tem relógio controlável. O "Sugerir de novo"
 * depois de 1 hora recua o `LastAiSuggestedAt` pelo `now()` do banco
 * (`backdateCheckoutAiSuggestedAtDirect`), e a hora do cooldown é conferida no
 * fuso do tenant (America/Sao_Paulo) a partir do `nextAiSuggestAt` do back.
 */

const OPENING_PHRASE = 'Sugira itens para o checkout da festa';
const TENANT_TZ = 'America/Sao_Paulo';
/** Outbox (poll de 5 s) + handler + chamada ao fake, com folga para a máquina carregada. */
const HANDLER_TIMEOUT = 90_000;

interface Party {
  eventId: string;
  productName: string;
  /** Sufixo único do teste: está no prompt e é o `match` do fake. */
  marker: string;
}

/** Festa com um retornável numa atividade, com o checkout ligado na empresa (molde do `6.20`). */
async function setupCheckoutParty(api: APIRequestContext): Promise<Party> {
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
  return { eventId, productName: product.name, marker: s };
}

interface ScriptedItem {
  title: string;
  kind?: string;
  reason?: string;
}

/** A próxima sugestão da IA para a festa do `marker` responde estes itens (`{ items: [...] }`). */
async function scriptSuggestions(marker: string, items: ScriptedItem[]): Promise<void> {
  await fakeOpenAi.scriptNext(marker, JSON.stringify({ items }));
}

/** Chamadas de sugestão do checkout que chegaram ao fake para a festa do `marker`. */
async function checkoutAiCalls(marker: string, since: string) {
  return (await fakeOpenAi.inbox({ path: '/chat/completions', since })).filter((e) => {
    const body = JSON.stringify(e.body);
    return body.includes(OPENING_PHRASE) && body.includes(marker);
  });
}

function suggested(checkout: EventCheckout): EventCheckoutItem[] {
  return checkout.items.filter((i) => i.status === 'Suggested');
}

/** "HH:mm" no fuso do tenant, como o back escreve na mensagem do cooldown (R-E5). */
function tenantHourMinute(iso: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: TENANT_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}

/** Espera o handler do Outbox gravar as sugestões (decisão 23: fora do request). */
async function waitForSuggestions(api: APIRequestContext, eventId: string, count: number): Promise<EventCheckout> {
  await expect
    .poll(async () => suggested(await apiGetCheckout(api, eventId)).length, {
      message: 'o handler grava as sugestões da IA',
      timeout: HANDLER_TIMEOUT,
    })
    .toBe(count);
  return apiGetCheckout(api, eventId);
}

const snapshot = (c: EventCheckout) => c.items.map((i) => `${i.id}|${i.status}`).sort();

test.describe('Fluxo 6.21 — Sugestões da IA no checkout da festa', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E16: the first GET creates the checkout without waiting for the AI; the Outbox handler writes up to 8 suggestions with the reason, without the repeated one or the client rating; the manager accepts and dismisses; "Sugerir de novo" right after gives the cooldown with the tenant hour, and one hour later appends without repeating; the usage shows as SuggestCheckout', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, CHECKOUT_AI_FEATURE, true);
    const party = await setupCheckoutParty(authApi);
    const s = party.marker;

    // A IA devolve: um repetido da lista (outra caixa), uma avaliação do cliente
    // e 9 itens novos. Os dois primeiros caem; dos novos, entram 8 (§7 item 2).
    const repeated = `RECOLHER ${party.productName.toUpperCase()}`;
    const rating = `Pedir a nota do cliente ${s}`;
    const fresh: ScriptedItem[] = Array.from({ length: 9 }, (_, i) => ({
      title: `Conferir o espaço ${i + 1} ${s}`,
      kind: ['Task', 'ReturnMaterial', 'ClientTalk'][i % 3],
      reason: `Motivo da sugestão ${i + 1} ${s}`,
    }));
    await scriptSuggestions(s, [
      { title: repeated, kind: 'ReturnMaterial', reason: 'Repetido da lista' },
      { title: rating, kind: 'ClientRating', reason: 'Avaliação do cliente' },
      ...fresh,
    ]);

    // Primeira abertura da aba: o GET cria a lista e responde sem esperar a IA.
    const firstGet = authPage.waitForResponse(
      (r) =>
        r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/events/${party.eventId}/checkout`,
      { timeout: 60_000 },
    );
    await openCheckoutTab(authPage, party.eventId);
    const born = (await (await firstGet).json()) as { data: EventCheckout };
    expect(born.data.status, 'o checkout nasce na primeira leitura').toBe('Open');
    expect(suggested(born.data), 'nasce sem as sugestões (a IA roda fora do request)').toHaveLength(0);
    expect(born.data.aiSuggestionsEnabled).toBe(true);
    await expect(authPage.getByTestId('checkout-ai-suggestions')).toHaveCount(0);
    const counterBefore = (await authPage.getByTestId('checkout-counter').innerText()).trim();

    // Depois do handler do Outbox: 8 sugestões, com o motivo, fora da contagem.
    const withAi = await waitForSuggestions(authApi, party.eventId, 8);
    const suggestions = suggested(withAi);
    expect(suggestions.map((i) => i.title), 'os 8 primeiros novos, na ordem da IA').toEqual(
      fresh.slice(0, 8).map((i) => i.title),
    );
    for (const item of suggestions) {
      expect(item.source).toBe('Ai');
      expect(item.isMandatory).toBe(false);
      expect(item.aiReason).toBe(fresh.find((f) => f.title === item.title)!.reason);
    }
    expect(
      withAi.items.filter((i) => i.title.toLowerCase() === repeated.toLowerCase()),
      'o repetido não entrou de novo',
    ).toHaveLength(1);
    expect(withAi.items.some((i) => i.title === rating), 'a avaliação do cliente não entra').toBe(false);
    expect(withAi.counts!.suggested).toBe(8);
    expect(withAi.nextAiSuggestAt, 'carimbou o LastAiSuggestedAt').not.toBeNull();
    const nextAt = tenantHourMinute(withAi.nextAiSuggestAt!);

    await openCheckoutTab(authPage, party.eventId);
    const block = authPage.getByTestId('checkout-ai-suggestions');
    await expect(block).toBeVisible();
    await expect(block).toContainText('Sugestões da IA');
    await expect(block).toContainText('(não contam até serem aceitas)');
    await expect(block.locator('[data-testid^="checkout-ai-suggestion-accept-"]')).toHaveCount(8);
    for (const item of suggestions) {
      await expect(authPage.getByTestId(`checkout-ai-suggestion-${item.id}`)).toContainText(item.title);
      await expect(authPage.getByTestId(`checkout-ai-suggestion-reason-${item.id}`)).toHaveText(item.aiReason!);
    }
    await expect(block).not.toContainText(rating);
    await expect(authPage.getByTestId('checkout-counter'), 'as sugestões não contam').toHaveText(counterBefore);
    await expect(authPage.getByTestId('checkout-ai-next-at')).toContainText(
      `Novas sugestões da IA a partir de`,
    );
    await expect(authPage.getByTestId('checkout-ai-next-at')).toContainText(nextAt);

    // O consumo da chamada do handler: ação SuggestCheckout, na festa.
    const usageRes = await authApi.get('/api/ai/usage');
    await assertOk(usageRes, 'GET /api/ai/usage');
    const usage = await readJson<{ recentLogs: Array<{ action: string; eventId: string | null; totalTokens: number }> }>(
      usageRes,
    );
    expect(
      usage.recentLogs.some((l) => l.action === 'SuggestCheckout' && l.eventId === party.eventId),
      'o consumo aparece como SuggestCheckout',
    ).toBe(true);

    // "Aceitar": entra no grupo do tipo como pendente e passa a contar.
    const accepted = suggestions[2];
    await authPage.getByTestId(`checkout-ai-suggestion-accept-${accepted.id}`).click();
    await expect(authPage.getByTestId(`checkout-ai-suggestion-${accepted.id}`)).toHaveCount(0);
    await expect(authPage.getByTestId(`checkout-item-${accepted.id}`)).toContainText(accepted.title);
    const afterAccept = await apiGetCheckout(authApi, party.eventId);
    const acceptedNow = afterAccept.items.find((i) => i.id === accepted.id)!;
    expect(acceptedNow).toMatchObject({ status: 'Pending', kind: accepted.kind });
    expect(afterAccept.counts!.pending).toBe(withAi.counts!.pending + 1);
    expect(afterAccept.counts!.suggested).toBe(7);
    await expect(authPage.getByTestId('checkout-counter')).not.toHaveText(counterBefore);

    // "Descartar": sai do bloco, sem pedir motivo, e conta na revisão.
    const dismissed = suggestions[0];
    await authPage.getByTestId(`checkout-ai-suggestion-dismiss-${dismissed.id}`).click();
    await expect(authPage.getByTestId(`checkout-ai-suggestion-${dismissed.id}`)).toHaveCount(0);
    await expect(authPage.locator('mat-dialog-container')).toHaveCount(0);
    const afterDismiss = await apiGetCheckout(authApi, party.eventId);
    expect(afterDismiss.items.find((i) => i.id === dismissed.id)!.status).toBe('Dismissed');
    expect(afterDismiss.counts!.suggested).toBe(6);

    // "Sugerir de novo" logo depois: cooldown com a hora no fuso do tenant (R-E5).
    const cooldownText = `As sugestões da IA foram geradas há menos de 1 hora. Tente de novo a partir de ${nextAt}.`;
    await authPage.getByTestId('checkout-ai-suggest-button').click();
    await expect(authPage.getByTestId('checkout-ai-suggest-error')).toHaveText(cooldownText, { timeout: 30_000 });
    await expect(authPage.getByTestId('checkout-ai-suggest-button'), 'o botão continua').toBeVisible();
    const cooldown = await checkoutPost(authApi, party.eventId, 'suggest');
    expect(cooldown.status()).toBe(409);
    expect(await apiErrorCodes(cooldown)).toContain('EventCheckout.SuggestCooldown');
    expect(snapshot(await apiGetCheckout(authApi, party.eventId)), 'a lista não mudou').toEqual(snapshot(afterDismiss));

    // Uma hora depois: acrescenta sem repetir item da lista nem o descartado.
    backdateCheckoutAiSuggestedAtDirect(party.eventId, 61);
    const stillSuggested = suggestions[1];
    const newOnes: ScriptedItem[] = [
      { title: `Fotografar o salão vazio ${s}`, kind: 'Task', reason: `Prova do estado do salão ${s}` },
      { title: `Recolher as fitas de decoração ${s}`, kind: 'ReturnMaterial', reason: `Fitas da festa ${s}` },
    ];
    await scriptSuggestions(s, [
      { title: dismissed.title.toUpperCase(), kind: 'Task', reason: 'Repetido do descartado' },
      { title: accepted.title, kind: 'Task', reason: 'Repetido do aceito' },
      { title: stillSuggested.title, kind: 'Task', reason: 'Repetido da sugestão' },
      ...newOnes,
    ]);
    await authPage.getByTestId('checkout-ai-suggest-button').click();
    await expect(snack(authPage, '2 sugestões novas da IA.')).toBeVisible({ timeout: 30_000 });
    for (const item of newOnes) await expect(block).toContainText(item.title);
    await expect(block.locator('[data-testid^="checkout-ai-suggestion-accept-"]')).toHaveCount(8);
    const again = await apiGetCheckout(authApi, party.eventId);
    expect(suggested(again)).toHaveLength(8);
    for (const title of [dismissed.title, accepted.title, stillSuggested.title]) {
      expect(
        again.items.filter((i) => i.title.toLowerCase() === title.toLowerCase()),
        `"${title}" não se repete`,
      ).toHaveLength(1);
    }
    expect(again.items.find((i) => i.id === dismissed.id)!.status, 'o descartado continua descartado').toBe(
      'Dismissed',
    );

    // Concluído: o bloco some, e a revisão conta a sugestão descartada.
    await apiCheckoutPost(authApi, party.eventId, 'conclude');
    await openCheckoutTab(authPage, party.eventId);
    await expect(authPage.getByTestId('checkout-review-panel')).toBeVisible();
    await expect(authPage.getByTestId('checkout-ai-suggestions')).toHaveCount(0);
    await expect(authPage.getByTestId('checkout-ai-suggest-button')).toHaveCount(0);
    await expect(authPage.getByTestId('checkout-review-suggestions-dismissed')).toHaveText(
      '1 sugestão(ões) da IA descartada(s).',
    );
  });

  test('@flow E16: with the AI provider down the checkout is born and works without suggestions and without an error; "Sugerir de novo" says the AI did not answer and keeps the button', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, CHECKOUT_AI_FEATURE, true);
    const party = await setupCheckoutParty(authApi);
    const since = new Date().toISOString();

    await fakeOpenAi.failNext(party.marker, 20);
    try {
      await openCheckoutTab(authPage, party.eventId);
      await expect
        .poll(async () => (await checkoutAiCalls(party.marker, since)).length, {
          message: 'o handler do Outbox chamou a IA',
          timeout: HANDLER_TIMEOUT,
        })
        .toBeGreaterThan(0);

      const checkout = await apiGetCheckout(authApi, party.eventId);
      expect(checkout.status).toBe('Open');
      expect(suggested(checkout), 'nada gravado').toHaveLength(0);
      expect(checkout.nextAiSuggestAt, 'sem carimbo de cooldown').toBeNull();

      await openCheckoutTab(authPage, party.eventId);
      await expect(authPage.getByTestId('checkout-ai-suggestions')).toHaveCount(0);
      await expect(authPage.getByTestId('checkout-error')).toHaveCount(0);
      await expect(authPage.getByTestId('checkout-ai-suggest-error')).toHaveCount(0);
      await expect(authPage.getByTestId('checkout-counter')).toBeVisible();

      // R-E7 no "Sugerir de novo", fora do cooldown (o handler não carimbou nada).
      await authPage.getByTestId('checkout-ai-suggest-button').click();
      await expect(authPage.getByTestId('checkout-ai-suggest-error')).toHaveText(
        'A IA não respondeu agora. Tente de novo em instantes; a lista do checkout continua valendo.',
        { timeout: 60_000 },
      );
      await expect(authPage.getByTestId('checkout-ai-suggest-button'), 'o botão continua').toBeVisible();
      expect(snapshot(await apiGetCheckout(authApi, party.eventId)), 'a lista não mudou').toEqual(snapshot(checkout));
    } finally {
      await fakeOpenAi.failNext(party.marker, 0);
    }
  });

  test('@flow E16: with the "Checkout da festa com IA" card off (born off) the checkout is born without asking the AI and without "Sugerir de novo"; turning it off with the tab open answers AiFeature.Disabled and hides the button', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    await apiTurnOnCheckout(authApi);
    const since = new Date().toISOString();

    // Card desligado (nasce assim): a festa nasce sem pedir à IA.
    const off = await setupCheckoutParty(authApi);
    const offCheckout = await apiGetCheckout(authApi, off.eventId);
    expect(offCheckout.status).toBe('Open');
    expect(offCheckout.aiSuggestionsEnabled).toBe(false);
    await openCheckoutTab(authPage, off.eventId);
    await expect(authPage.getByTestId('checkout-ai-suggest-button')).toHaveCount(0);

    // Card ligado: outra festa pede à IA (resposta sem itens). O Outbox entrega em
    // ordem, então a chamada desta prova que a festa de antes não enfileirou nada.
    await apiSetAiFeature(authApi, CHECKOUT_AI_FEATURE, true);
    const on = await setupCheckoutParty(authApi);
    await scriptSuggestions(on.marker, []);
    await openCheckoutTab(authPage, on.eventId);
    await expect(authPage.getByTestId('checkout-ai-suggest-button')).toBeVisible();
    await expect
      .poll(async () => (await checkoutAiCalls(on.marker, since)).length, {
        message: 'o handler do Outbox chamou a IA para a festa com o card ligado',
        timeout: HANDLER_TIMEOUT,
      })
      .toBeGreaterThan(0);
    expect(await checkoutAiCalls(off.marker, since), 'a festa com o card desligado não chamou a IA').toHaveLength(0);

    // Desligado com a aba aberta: o clique responde a frase do card e o botão some (R-E2).
    await apiSetAiFeature(authApi, CHECKOUT_AI_FEATURE, false);
    await authPage.getByTestId('checkout-ai-suggest-button').click();
    await expect(authPage.getByTestId('checkout-ai-suggest-error')).toHaveText(
      'Funcionalidade desligada para este tenant. Ative na Central de IA.',
      { timeout: 30_000 },
    );
    await expect(authPage.getByTestId('checkout-ai-suggest-button')).toHaveCount(0);
    const disabled = await checkoutPost(authApi, on.eventId, 'suggest');
    expect(disabled.status()).toBe(403);
    expect(await apiErrorCodes(disabled)).toContain('AiFeature.Disabled');

    await openCheckoutTab(authPage, on.eventId);
    await expect(authPage.getByTestId('checkout-ai-suggest-button')).toHaveCount(0);
    expect((await apiGetCheckout(authApi, on.eventId)).aiSuggestionsEnabled).toBe(false);
  });

  test('@flow E17: Financial sees the suggestions block without buttons and gets 403 on suggest and accept; company B gets 404 accepting a suggestion of A; without feature_ai the suggest gives 403 Entitlement.NotIncludedInPlan and the accept still works', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, CHECKOUT_AI_FEATURE, true);
    const party = await setupCheckoutParty(authApi);
    // A resposta da IA do handler vem vazia; as sugestões do teste vão por SQL
    // (sem acento: o psql pela linha de comando no Windows quebra o texto).
    await scriptSuggestions(party.marker, []);
    await apiGetCheckout(authApi, party.eventId);
    seedCheckoutAiSuggestionsDirect(
      party.eventId,
      [
        { title: `Conferir o portao do salao ${party.marker}`, kind: 'Task', reason: 'Festa com criancas pequenas' },
        { title: `Recolher os baloes ${party.marker}`, kind: 'ReturnMaterial', reason: 'Decoracao da empresa' },
        { title: `Combinar a saida com o responsavel ${party.marker}`, kind: 'ClientTalk', reason: 'Cliente novo' },
      ],
      120,
    );
    const seeded = suggested(await apiGetCheckout(authApi, party.eventId));
    expect(seeded, 'pré-condição: 3 sugestões').toHaveLength(3);
    const target = seeded[0];

    const sessions: RoleSession[] = [];
    const other = await signupNewTenant();
    const apiB = await createBearerApiContext(other.accessToken);
    try {
      // Financeiro de verdade: vê o bloco e o motivo, sem botões; a API recusa.
      const financial = await loginAsRole(tenant.tenantId, 'Financial');
      sessions.push(financial);
      const before = await apiGetCheckout(financial.api, party.eventId);
      expect(suggested(before).map((i) => i.aiReason)).toEqual(seeded.map((i) => i.aiReason));
      const suggestRes = await checkoutPost(financial.api, party.eventId, 'suggest');
      expect(suggestRes.status(), 'Financeiro: suggest').toBe(403);
      for (const item of seeded) {
        const accept = await checkoutPost(financial.api, party.eventId, `items/${item.id}/accept`);
        expect(accept.status(), 'Financeiro: accept').toBe(403);
      }
      expect(snapshot(await apiGetCheckout(authApi, party.eventId)), 'nada mudou').toEqual(snapshot(before));

      const view = await openSessionPage(browser, financial.tokens);
      try {
        const page = view.page;
        await openCheckoutTab(page, party.eventId);
        const block = page.getByTestId('checkout-ai-suggestions');
        await expect(block).toBeVisible();
        for (const item of seeded) {
          await expect(page.getByTestId(`checkout-ai-suggestion-${item.id}`)).toContainText(item.title);
          await expect(page.getByTestId(`checkout-ai-suggestion-reason-${item.id}`)).toHaveText(item.aiReason!);
        }
        await expect(page.locator('[data-testid^="checkout-ai-suggestion-accept-"]')).toHaveCount(0);
        await expect(page.locator('[data-testid^="checkout-ai-suggestion-dismiss-"]')).toHaveCount(0);
        await expect(page.getByTestId('checkout-ai-suggest-button')).toHaveCount(0);
      } finally {
        await view.context.close();
      }

      // Empresa B: 404 no accept da sugestão da A, pela festa da A e pela própria.
      const viaA = await checkoutPost(apiB, party.eventId, `items/${target.id}/accept`);
      expect(viaA.status(), 'B: accept pela festa da A').toBe(404);
      expect(await apiErrorCodes(viaA)).toContain('Event.NotFound');
      await apiTurnOnCheckout(apiB);
      const partyB = await setupCheckoutParty(apiB);
      await apiGetCheckout(apiB, partyB.eventId);
      const viaB = await checkoutPost(apiB, partyB.eventId, `items/${target.id}/accept`);
      expect(viaB.status(), 'B: accept do item da A na festa da B').toBe(404);
      expect(await apiErrorCodes(viaB)).toContain('EventCheckoutItem.NotFound');
      expect(snapshot(await apiGetCheckout(authApi, party.eventId)), 'nada mudou na A').toEqual(snapshot(before));

      // Sem o add-on de IA (R-E1): o suggest é recusado pelo plano; o accept segue (sugestão já paga).
      // Pelo painel, e não por SQL: a empresa já foi lida e o cache de
      // entitlements (PLANO-PERFORMANCE §3) só é invalidado pela gravação do back.
      await apiChangeTenantPlanBySuperAdmin(tenant.tenantId, 'plan_free');
      const noAi = await checkoutPost(authApi, party.eventId, 'suggest');
      expect(noAi.status(), 'sem feature_ai: suggest').toBe(403);
      expect(await apiErrorCodes(noAi)).toContain('Entitlement.NotIncludedInPlan');
      const withoutAddOn = await apiGetCheckout(authApi, party.eventId);
      expect(withoutAddOn.aiSuggestionsEnabled, 'sem o add-on não oferece "Sugerir de novo"').toBe(false);
      expect(suggested(withoutAddOn), 'as sugestões gravadas continuam').toHaveLength(3);
      const accepted = await apiCheckoutPost(authApi, party.eventId, `items/${target.id}/accept`);
      expect(accepted.items.find((i) => i.id === target.id)!.status, 'o accept funciona sem o add-on').toBe('Pending');
      expect(suggested(accepted)).toHaveLength(2);
    } finally {
      for (const session of sessions) await session.api.dispose();
      await apiB.dispose();
    }
  });
});
