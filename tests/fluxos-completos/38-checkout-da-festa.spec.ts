import { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateProduct, apiSetAiFeature } from '../../helpers/api-entities';
import {
  checkoutAiSuggestionHandledCountDirect,
  checkoutRatingHandledCountDirect,
  enableFeatureFlagDirect,
} from '../../helpers/db-helper';
import {
  CHECKOUT_AI_FEATURE,
  EventCheckout,
  MyEventCheckout,
  apiCheckoutPost,
  apiCreateCheckoutMaterialRule,
  apiCreateCheckoutTemplateItem,
  apiGetCheckout,
  apiGetCheckoutSetup,
  apiGetHomeCheckoutReview,
  apiGetPortalCheckout,
  apiListCheckoutToReviewNotices,
  apiPortalCheckoutPost,
  apiTurnOnCheckout,
  checkoutTab,
  openCheckoutTab,
  openPortalCheckoutCard,
  partyHoursAroundNow,
} from '../../helpers/event-checkout';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { setupConfirmedPortalCollaborator, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  apiCreateEquipmentType,
  apiCreateEquipmentUnit,
  apiCreateRental,
  apiTransitionRental,
} from '../../helpers/rental-preparation';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { RoleSession, loginAsRole, openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo completo: 38 — Checkout da festa, do modelo à revisão do gestor
 * Diagrama: — (o plano é a fonte: docs/implementar/PLANO-CHECKOUT-DA-FESTA.md
 * §2 "Geração e recálculo", §5 R6/R7, §6 itens 1, 3, 5 e 6, §7 item 4, §8;
 * registro e2e E1, E3, E4 e E5). As regras uma a uma estão nos specs por
 * fluxo (6.18 a 6.21, 13.10 e 12.3); aqui se prova o encadeamento.
 *
 * E1: a festa com produto retornável e brinquedo locado cujo tipo tem regra
 * nasce com "Recolher {produto}" e a regra; o líder descarta um item com motivo
 * e acrescenta outro; a equipe marca pelo Portal; o líder conclui.
 * E3: os gestores recebem "Checkout para revisar", que abre a festa na aba
 * "Checkout"; o gestor vê o não feito em "Precisa de atenção" e o descartado e
 * o acrescentado em "A equipe mudou a lista", marca "Adicionar ao modelo" e
 * "Marcar como revisado" com nota; o painel fica só leitura, o card do Início
 * cai de N para N − 1 e a próxima festa já traz o item; reabrir e concluir de
 * novo não reavisa.
 * E5: a nota que o líder colhe no checkout chega à Voz do cliente como "No
 * local" e o NPS não muda.
 * E4: com o add-on e o card "Checkout da festa com IA", o checkout nasce com as
 * sugestões do fake, que o líder aceita no Portal; sem o add-on, nasce só com
 * o modelo.
 *
 * Lições dos lotes anteriores: festa de hoje com horário em volta de agora no
 * fuso do tenant (`partyHoursAroundNow`); o fake da OpenAI é um só para todos
 * os workers, então a resposta roteirizada casa pelo sufixo único do teste;
 * handler do Outbox se espera pelo efeito ou pelo `ProcessedMessages`
 * (`checkout*HandledCountDirect`), nunca por sleep.
 */

const T = 'portal-event-detail-checkout';
const VOICE_OF_CLIENT_FEATURE = 'ai_voice_of_client';
const CHECKOUT_TO_REVIEW = 'Checkout para revisar';
/** Outbox (poll de 5 s) + handler + chamada ao fake, com folga para a máquina carregada. */
const HANDLER_TIMEOUT = 90_000;
/** Primeira carga de uma tela num worker com o `ng serve` recém-compilado. */
const COLD_LOAD = 60_000;

/** `VoiceOfClientDashboardDto`, só o que o spec lê. */
interface VoiceDashboard {
  nps: number | null;
  surveysSent: number;
  surveysAnswered: number;
  onSiteCount: number;
  onSiteAverageRating: number | null;
}

/** `ClientFeedbackListItemDto`, só o que o spec lê. */
interface VoiceFeedback {
  id: string;
  source: string;
  onSiteRating: number | null;
  npsScore: number | null;
  eventId: string | null;
}

async function getVoiceDashboard(api: APIRequestContext): Promise<VoiceDashboard> {
  const res = await api.get('/api/ai/voice-of-client/dashboard');
  await assertOk(res, 'GET voice-of-client/dashboard');
  return readJson<VoiceDashboard>(res);
}

async function onSiteFeedbacksOf(api: APIRequestContext, eventId: string): Promise<VoiceFeedback[]> {
  const res = await api.get('/api/ai/voice-of-client/feedbacks?source=OnSite');
  await assertOk(res, 'GET voice-of-client/feedbacks?source=OnSite');
  return (await unwrapList<VoiceFeedback>(res)).filter((f) => f.eventId === eventId);
}

function byTitle<I extends { title: string }>(items: I[], title: string): I {
  const item = items.find((i) => i.title === title);
  if (!item) throw new Error(`item "${title}" fora do checkout: ${items.map((i) => i.title).join(', ')}`);
  return item;
}

function ratingOf(checkout: MyEventCheckout) {
  const item = checkout.items.find((i) => i.kind === 'ClientRating');
  if (!item) throw new Error('o checkout não tem "Avaliação do cliente" (item sugerido do modelo)');
  return item;
}

test.describe('Fluxo completo 38 — Checkout da festa', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E1 E3 E5: the party with a reusable product and a rented toy with a rule is born with "Recolher" and the rule; the leader dismisses with a reason, adds an item and collects the client rating; the team marks in the Portal; the leader concludes; managers get "Checkout para revisar" once, open the Checkout tab, promote the added item and review; the Home card drops by one, the next party brings the item and the rating shows in Voz do cliente as "No local" without changing the NPS', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(600_000);
    // O add-on antes de qualquer outra chamada da empresa: ligado por SQL, só vale
    // se o cache de entitlements (PLANO-PERFORMANCE §3) ainda não a leu.
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    const s = uniqueSuffix();
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);

    // Modelo: uma tarefa que o líder vai descartar.
    const dismissTitle = `Conferir o salão ${s}`;
    await apiCreateCheckoutTemplateItem(authApi, { title: dismissTitle });

    // Material: o retornável numa atividade e um brinquedo locado cujo tipo tem regra.
    const product = await apiCreateProduct(authApi, { name: `Cadeira infantil ${s}`, isReusable: true });
    const activity = await apiCreateActivity(authApi, {
      name: `Recreação com cadeiras ${s}`,
      activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: false }],
    });
    const toyType = await apiCreateEquipmentType(authApi, { name: `Tobogã inflável ${s}` });
    const ruleTitle = `Esvaziar o tobogã e enrolar a lona ${s}`;
    await apiCreateCheckoutMaterialRule(authApi, { targetType: 'EquipmentType', targetId: toyType.id, title: ruleTitle });
    const toyUnit = await apiCreateEquipmentUnit(authApi, toyType.id);

    // A festa de hoje, com horário em volta de agora, e a locação do brinquedo.
    const today = tenantDayPlus(0);
    const party = await setupAcceptedEvent(authApi, {
      activityIds: [activity.id],
      budget: { eventDate: today, ...partyHoursAroundNow() },
    });
    const eventId = party.eventId;
    const rental = await apiCreateRental(authApi, {
      clientId: party.clienteId,
      eventId,
      deliveryDate: today,
      unitIds: [toyUnit.id],
    });
    await apiTransitionRental(authApi, rental.id, 'Reserved');

    const leaderName = `Líder E2E ${s}`;
    const colleagueName = `Colega E2E ${s}`;
    const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, { name: leaderName, isLeader: true });
    const colleague = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: colleagueName,
      isLeader: false,
    });
    // Outro gestor da empresa: o aviso vai a Owner/Admin/Manager (§6 item 1).
    const manager: RoleSession = await loginAsRole(tenant.tenantId, 'Manager');
    const sessions: RoleSession[] = [leader.portal, colleague.portal, manager];

    // Outra festa com o checkout concluído, para o card do Início começar em N = 2.
    const otherParty = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(30), startTime: '14:00', endTime: '18:00' } });
    await apiGetCheckout(authApi, otherParty.eventId);
    expect((await apiCheckoutPost(authApi, otherParty.eventId, 'conclude')).status).toBe('Concluded');

    const voiceBefore = await getVoiceDashboard(authApi);
    expect(voiceBefore.onSiteCount, 'nenhuma avaliação no local antes').toBe(0);

    try {
      // ── E1 (§2 geração): a primeira leitura do dia no Portal gera a lista.
      const generated = await apiGetPortalCheckout(leader.portal.api, eventId);
      expect(generated.available, 'dia da festa').toBe(true);
      expect(generated.status).toBe('Open');
      const recolher = byTitle(generated.items, `Recolher ${product.name}`);
      // A regra leva a unidade na frente: "{tipo} ({patrimônio}): {regra}".
      const rule = byTitle(generated.items, `${toyType.name} (${toyUnit.assetCode}): ${ruleTitle}`);
      const toDismiss = byTitle(generated.items, dismissTitle);
      const rating = ratingOf(generated);
      expect(recolher.kind).toBe('ReturnMaterial');
      expect(
        generated.items.filter((i) => i.title.startsWith(`Recolher ${toyType.name}`)),
        'a regra substitui o "Recolher" do tipo locado',
      ).toEqual([]);
      const adminView = await apiGetCheckout(authApi, eventId);
      expect(byTitle(adminView.items, recolher.title)).toMatchObject({ source: 'ReusableProduct', status: 'Pending' });
      expect(byTitle(adminView.items, rule.title)).toMatchObject({ source: 'MaterialRule', status: 'Pending' });

      // E5: a análise da IA do retorno casa pelo sufixo, que vai no comentário.
      const comment = `as crianças amaram ${s}`;
      await fakeOpenAi.scriptNext(
        s,
        JSON.stringify({ sentiment: 'positive', themes: ['Recreadores'], summary: `A equipe encantou ${s}` }),
      );

      // O líder, no Portal: vê o "Recolher" e a regra, descarta com motivo,
      // acrescenta um item e colhe a nota do cliente (§5 R7).
      const dismissReason = `o salão era do condomínio ${s}`;
      const addedTitle = `Recolher o varal de bandeirinhas ${s}`;
      // Um contexto só para o líder: o refresh token gira no primeiro uso, e um
      // segundo contexto com os mesmos tokens cairia no login.
      const leaderView = await openSessionPage(browser, leader.portal.tokens);
      const ruleNote = `a lona rasgou na desmontagem ${s}`;
      let added!: MyEventCheckout['items'][number];
      try {
        const page = leaderView.page;
        await openPortalCheckoutCard(page, eventId);
        await expect(page.getByTestId(`${T}-item-${recolher.id}`)).toContainText(recolher.title);
        await expect(page.getByTestId(`${T}-item-${rule.id}`)).toContainText(ruleTitle);

        await page.getByTestId(`${T}-dismiss-${toDismiss.id}`).click();
        await page.getByTestId(`${T}-text-${toDismiss.id}`).fill(dismissReason);
        await page.getByTestId(`${T}-editor-save-${toDismiss.id}`).click();
        await expect(page.getByTestId(`${T}-item-${toDismiss.id}`)).toHaveAttribute('data-status', 'Dismissed', {
          timeout: 15_000,
        });

        await page.getByTestId(`${T}-add`).click();
        await page.getByTestId(`${T}-add-title`).fill(addedTitle);
        await page.getByTestId(`${T}-add-save`).click();
        await expect(page.getByTestId(T)).toContainText(addedTitle, { timeout: 15_000 });

        await page.getByTestId(`${T}-done-${rating.id}`).click();
        await page.getByTestId(`${T}-star-4`).click();
        await page.getByTestId(`${T}-text-${rating.id}`).fill(comment);
        await page.getByTestId(`${T}-editor-save-${rating.id}`).click();
        await expect(page.getByTestId(`${T}-item-${rating.id}`)).toHaveAttribute('data-status', 'Done', { timeout: 15_000 });

        const afterLeader = await apiGetPortalCheckout(leader.portal.api, eventId);
        added = byTitle(afterLeader.items, addedTitle);
        expect(added.status).toBe('Pending');
        expect(byTitle(afterLeader.items, dismissTitle)).toMatchObject({ status: 'Dismissed', dismissReason });

        // A equipe marca pelo Portal: o "Recolher" feito, a regra não feita com o motivo.
        const colleagueView = await openSessionPage(browser, colleague.portal.tokens);
        try {
          const cpage = colleagueView.page;
          await openPortalCheckoutCard(cpage, eventId);
          await cpage.getByTestId(`${T}-done-${recolher.id}`).click();
          await expect(cpage.getByTestId(`${T}-item-${recolher.id}`)).toHaveAttribute('data-status', 'Done', {
            timeout: 15_000,
          });
          await cpage.getByTestId(`${T}-not-done-${rule.id}`).click();
          await cpage.getByTestId(`${T}-text-${rule.id}`).fill(ruleNote);
          await cpage.getByTestId(`${T}-editor-save-${rule.id}`).click();
          await expect(cpage.getByTestId(`${T}-item-${rule.id}`)).toHaveAttribute('data-status', 'NotDone', {
            timeout: 15_000,
          });
          await expect(cpage.getByTestId(`${T}-resolved-by-${recolher.id}`)).toContainText(colleagueName);
          // Só o líder muda a lista e conclui.
          await expect(cpage.getByTestId(`${T}-conclude`)).toHaveCount(0);
          await expect(cpage.getByTestId(`${T}-add`)).toHaveCount(0);
        } finally {
          await colleagueView.context.close();
        }

        // O líder recarrega o card e conclui pelo Portal.
        await openPortalCheckoutCard(page, eventId);
        await expect(page.getByTestId(`${T}-item-${rule.id}`)).toHaveAttribute('data-status', 'NotDone');
        await page.getByTestId(`${T}-conclude`).click();
        await page.getByTestId('confirm-ok').click();
        await expect(snack(page, 'Checkout concluído!')).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId(`${T}-concluded`)).toContainText(`Checkout concluído por ${leaderName}`);
        await expect(page.getByTestId(`${T}-conclude`)).toHaveCount(0);
      } finally {
        await leaderView.context.close();
      }
      const concluded = await apiGetCheckout(authApi, eventId);
      expect(concluded.status).toBe('Concluded');
      expect(concluded.concludedByName).toBe(leaderName);
      expect(byTitle(concluded.items, recolher.title).status).toBe('Done');
      expect(byTitle(concluded.items, rule.title)).toMatchObject({ status: 'NotDone', note: ruleNote });

      // ── E3 (§6 item 1): os gestores recebem "Checkout para revisar", uma vez.
      for (const [who, api] of [
        ['dono', authApi],
        ['gerente', manager.api],
      ] as const) {
        await expect
          .poll(async () => (await apiListCheckoutToReviewNotices(api, eventId)).length, { message: `${who}: o aviso` })
          .toBe(1);
      }
      const [notice] = await apiListCheckoutToReviewNotices(authApi, eventId);
      expect(notice!.title).toBe(CHECKOUT_TO_REVIEW);
      expect(notice!.message).toMatch(/^Festa de \S+ \d{2}\/\d{2}: /);

      // Reabrir e concluir de novo não reavisa (dedupe por checkout).
      expect((await apiCheckoutPost(authApi, eventId, 'reopen')).status).toBe('Open');
      expect((await apiPortalCheckoutPost(leader.portal.api, eventId, 'conclude')).status).toBe('Concluded');
      expect(await apiListCheckoutToReviewNotices(authApi, eventId), 'dono: sem segundo aviso').toHaveLength(1);
      expect(await apiListCheckoutToReviewNotices(manager.api, eventId), 'gerente: sem segundo aviso').toHaveLength(1);

      // §6 item 5: o card do Início com N = 2 (esta festa e a outra).
      const homeBefore = await apiGetHomeCheckoutReview(authApi);
      expect(homeBefore.section?.count, 'N antes da revisão').toBe(2);
      await authPage.goto('/app');
      await expect(authPage.getByTestId('home-headline')).toBeVisible({ timeout: COLD_LOAD });
      await expect(authPage.getByTestId('home-card-count-event-checkout-review')).toHaveText('2', { timeout: 20_000 });

      // O aviso do sino abre a festa na aba "Checkout".
      await authPage.getByTestId('notification-bell').click();
      await authPage.getByTestId(`notification-open-${notice!.id}`).click();
      await authPage.waitForURL(new RegExp(`/app/events/${eventId}\\?tab=checkout`), { timeout: 20_000 });
      await expect(checkoutTab(authPage)).toHaveAttribute('aria-selected', 'true', { timeout: COLD_LOAD });
      const panel = authPage.getByTestId('checkout-review-panel');
      await expect(panel).toBeVisible({ timeout: 20_000 });

      // §6 item 6: "Precisa de atenção" com o não feito e a nota; "A equipe mudou
      // a lista" com o descartado (motivo) e o acrescentado.
      await expect(authPage.getByTestId(`checkout-review-attention-item-${rule.id}`)).toContainText(ruleTitle);
      await expect(authPage.getByTestId(`checkout-review-attention-note-${rule.id}`)).toHaveText(ruleNote);
      await expect(authPage.getByTestId(`checkout-review-attention-item-${recolher.id}`), 'o feito não pede atenção').toHaveCount(0);
      const dismissedRow = authPage.getByTestId(`checkout-review-dismissed-${toDismiss.id}`);
      await expect(dismissedRow).toContainText(dismissTitle);
      await expect(dismissedRow).toContainText(dismissReason);
      await expect(authPage.getByTestId(`checkout-review-added-${added.id}`)).toContainText(addedTitle);
      await expect(authPage.getByTestId(`checkout-review-client-rating-${rating.id}`)).toContainText('4 de 5');

      // "Adicionar ao modelo" e "Marcar como revisado" com nota (§6 item 3).
      const reviewNote = `Lona para o conserto ${s}`;
      await authPage.getByTestId(`checkout-review-promote-${added.id}`).click();
      await authPage.getByTestId('checkout-review-note-input').fill(reviewNote);
      await authPage.getByTestId('checkout-review-submit').click();
      await expect(snack(authPage, 'Checkout revisado.')).toBeVisible({ timeout: 20_000 });
      await expect(authPage.getByTestId('checkout-reviewed-label')).toContainText('Revisado por');
      await expect(authPage.getByTestId('checkout-review-note-readonly')).toHaveText(reviewNote);
      // Só leitura.
      await expect(authPage.getByTestId('checkout-review-submit')).toHaveCount(0);
      await expect(authPage.getByTestId('checkout-review-form')).toHaveCount(0);
      await expect(authPage.locator('[data-testid^="checkout-review-promote-"]')).toHaveCount(0);

      const reviewed: EventCheckout = await apiGetCheckout(authApi, eventId);
      expect(reviewed.status).toBe('Reviewed');
      expect(reviewed.reviewNote).toBe(reviewNote);
      const template = await apiGetCheckoutSetup(authApi);
      expect(template.items.filter((i) => i.title === addedTitle), 'o item acrescentado entrou no modelo').toHaveLength(1);

      // O card do Início cai de N para N − 1.
      expect((await apiGetHomeCheckoutReview(authApi)).section?.count, 'N − 1 depois da revisão').toBe(1);
      await authPage.goto('/app');
      await expect(authPage.getByTestId('home-headline')).toBeVisible({ timeout: COLD_LOAD });
      await expect(authPage.getByTestId('home-card-count-event-checkout-review')).toHaveText('1', { timeout: 20_000 });

      // A próxima festa já traz o item.
      const nextParty = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(30), startTime: '14:00', endTime: '18:00' } });
      await openCheckoutTab(authPage, nextParty.eventId);
      const next = await apiGetCheckout(authApi, nextParty.eventId);
      const promoted = byTitle(next.items, addedTitle);
      expect(promoted).toMatchObject({ source: 'Template', status: 'Pending' });
      await expect(authPage.getByTestId(`checkout-item-${promoted.id}`)).toContainText(addedTitle);

      // ── E5 (§8): a nota do checkout chega à Voz do cliente como "No local".
      await expect
        .poll(() => checkoutRatingHandledCountDirect(rating.id), {
          message: 'o handler da Voz do cliente trata a avaliação',
          timeout: HANDLER_TIMEOUT,
        })
        .toBeGreaterThan(0);
      await expect
        .poll(async () => (await onSiteFeedbacksOf(authApi, eventId)).length, { timeout: HANDLER_TIMEOUT })
        .toBe(1);
      const [feedback] = await onSiteFeedbacksOf(authApi, eventId);
      expect(feedback!.source).toBe('OnSite');
      expect(feedback!.onSiteRating).toBe(4);
      expect(feedback!.npsScore, 'fora do NPS').toBeNull();
      const voiceAfter = await getVoiceDashboard(authApi);
      expect(voiceAfter.onSiteCount).toBe(1);
      expect(voiceAfter.onSiteAverageRating).toBe(4);
      expect(voiceAfter.nps, 'o NPS não muda').toBe(voiceBefore.nps);
      expect(voiceAfter.surveysSent).toBe(voiceBefore.surveysSent);
      expect(voiceAfter.surveysAnswered).toBe(voiceBefore.surveysAnswered);

      await authPage.goto('/app/ai/voice-of-client');
      await expect(authPage.getByTestId('voice-of-client-page')).toBeVisible({ timeout: COLD_LOAD });
      await expect(authPage.getByTestId('voc-on-site-average')).toHaveText('4,0 de 5', { timeout: 20_000 });
      await expect(authPage.getByTestId('voc-nps').locator('.kpi-value')).toHaveText(
        voiceBefore.nps === null ? '—' : String(voiceBefore.nps),
      );
      await authPage.getByTestId('voc-tab-feedbacks').click();
      const filtered = authPage.waitForResponse(
        (r) => r.url().includes('/api/ai/voice-of-client/feedbacks') && r.url().includes('source=OnSite'),
        { timeout: 20_000 },
      );
      await authPage.getByTestId('voc-filter-source').selectOption('OnSite');
      await filtered;
      const row = authPage.getByTestId(`voc-feedback-${feedback!.id}`);
      await expect(row).toContainText('No local');
      await expect(row).toContainText(comment);
      await expect(authPage.getByTestId(`voc-on-site-rating-${feedback!.id}`)).toHaveText('4/5');
    } finally {
      for (const session of sessions) await session.api.dispose();
    }
  });

  test('@flow E4: with the AI add-on and the "Checkout da festa com IA" card the checkout is born with the fake suggestions, which the leader accepts in the Portal; without the add-on it is born with the template only', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(420_000);
    const s = uniqueSuffix();
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, CHECKOUT_AI_FEATURE, true);

    // Festa de hoje cuja atividade leva o sufixo: ele vai no prompt e é o `match` do fake.
    const product = await apiCreateProduct(authApi, { name: `Bambolê ${s}`, isReusable: true });
    const activity = await apiCreateActivity(authApi, {
      name: `Gincana de bambolê ${s}`,
      activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: false }],
    });
    const { eventId } = await setupAcceptedEvent(authApi, {
      activityIds: [activity.id],
      budget: { eventDate: tenantDayPlus(0), ...partyHoursAroundNow() },
    });
    const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: `Líder IA E2E ${s}`,
      isLeader: true,
    });

    const suggestions = [
      { title: `Guardar o bolo que sobrou ${s}`, kind: 'Task', reason: `Festa com bolo ${s}` },
      { title: `Recolher os enfeites da mesa ${s}`, kind: 'ReturnMaterial', reason: `Mesa decorada ${s}` },
    ];
    await fakeOpenAi.scriptNext(s, JSON.stringify({ items: suggestions }));

    try {
      // §7 item 4: a primeira leitura (Portal) cria o checkout sem esperar a IA.
      const born = await apiGetPortalCheckout(leader.portal.api, eventId);
      expect(born.status).toBe('Open');
      await expect
        .poll(async () => (await apiGetPortalCheckout(leader.portal.api, eventId)).counts.suggested, {
          message: 'o handler do Outbox grava as sugestões da IA',
          timeout: HANDLER_TIMEOUT,
        })
        .toBe(2);
      const withAi = await apiGetPortalCheckout(leader.portal.api, eventId);
      const first = byTitle(withAi.items, suggestions[0]!.title);
      const second = byTitle(withAi.items, suggestions[1]!.title);
      expect(first).toMatchObject({ status: 'Suggested', aiReason: suggestions[0]!.reason });
      const pendingBefore = withAi.counts.pending;

      // O líder aceita no Portal: entra na lista e passa a contar.
      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = view.page;
        await openPortalCheckoutCard(page, eventId);
        await expect(page.getByTestId(`${T}-ai-suggestions`)).toContainText('Sugestões da IA');
        await expect(page.getByTestId(`${T}-ai-suggestion-reason-${first.id}`)).toContainText(suggestions[0]!.reason);
        await page.getByTestId(`${T}-ai-suggestion-accept-${first.id}`).click();
        await expect(page.getByTestId(`${T}-item-${first.id}`)).toHaveAttribute('data-status', 'Pending', { timeout: 15_000 });
        await expect(page.getByTestId(`${T}-ai-suggestion-${first.id}`)).toHaveCount(0);
        await expect(page.getByTestId(`${T}-ai-suggestion-${second.id}`)).toBeVisible();
      } finally {
        await view.context.close();
      }
      const accepted = await apiGetPortalCheckout(leader.portal.api, eventId);
      expect(byTitle(accepted.items, first.title).status).toBe('Pending');
      expect(accepted.counts.pending).toBe(pendingBefore + 1);
      expect(accepted.counts.suggested).toBe(1);
      const adminView = await apiGetCheckout(authApi, eventId);
      expect(byTitle(adminView.items, first.title).source).toBe('Ai');
    } finally {
      await leader.portal.api.dispose();
    }

    // Sem o add-on (plano sem `feature_ai`): o card continua ligado e o fake
    // tem resposta para a festa, mas o handler não pede à IA.
    const t = uniqueSuffix();
    const noAiActivity = await apiCreateActivity(authApi, { name: `Gincana sem IA ${t}`, activityProducts: [] });
    const noAiParty = await setupAcceptedEvent(authApi, {
      activityIds: [noAiActivity.id],
      budget: { eventDate: tenantDayPlus(30), startTime: '14:00', endTime: '18:00' },
    });
    await fakeOpenAi.scriptNext(t, JSON.stringify({ items: [{ title: `Nao deveria entrar ${t}`, kind: 'Task', reason: 'x' }] }));
    const since = new Date().toISOString();
    // Pelo painel, e não por SQL: a empresa já foi lida e o cache de
    // entitlements (PLANO-PERFORMANCE §3) só é invalidado pela gravação do back.
    await apiChangeTenantPlanBySuperAdmin(tenant.tenantId, 'plan_free');

    const plain = await apiGetCheckout(authApi, noAiParty.eventId);
    expect(plain.status).toBe('Open');
    expect(plain.aiSuggestionsEnabled, 'sem o add-on não oferece IA').toBe(false);
    await expect
      .poll(() => checkoutAiSuggestionHandledCountDirect(noAiParty.eventId), {
        message: 'o Outbox entregou o pedido ao handler',
        timeout: HANDLER_TIMEOUT,
      })
      .toBeGreaterThan(0);
    const after = await apiGetCheckout(authApi, noAiParty.eventId);
    expect(after.items.filter((i) => i.status === 'Suggested' || i.source === 'Ai'), 'nasce só com o modelo').toEqual([]);
    expect(after.items.map((i) => i.source).every((source) => source === 'Template'), 'só itens do modelo').toBe(true);
    const calls = (await fakeOpenAi.inbox({ path: '/chat/completions', since })).filter((e) =>
      JSON.stringify(e.body).includes(t),
    );
    expect(calls, 'sem o add-on a IA não é chamada').toHaveLength(0);
  });
});
