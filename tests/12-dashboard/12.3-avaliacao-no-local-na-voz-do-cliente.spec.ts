import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { NotificationItem, apiCompleteOnboarding, apiListNotifications, apiSetAiFeature } from '../../helpers/api-entities';
import { checkoutRatingHandledCountDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import {
  EventCheckout,
  EventCheckoutItem,
  MyEventCheckout,
  apiCheckoutPost,
  apiGetCheckout,
  apiGetPortalCheckout,
  apiPortalCheckoutPost,
  apiTurnOnCheckout,
  openPortalCheckoutCard,
} from '../../helpers/event-checkout';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { setupConfirmedPortalCollaborator, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { RoleSession, loginAsRole, openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';

/**
 * Fluxo: 12.3 — Avaliação do cliente no local na Voz do cliente
 * Diagrama: docs/fluxos/negocio-12.3-avaliacao-no-local-na-voz-do-cliente.mmd
 * Plano: docs/implementar/PLANO-CHECKOUT-DA-FESTA.md §8 (CK-F) itens 2 e 3,
 * decisão 12; registro e2e E19 e E20.
 *
 * E19: com o add-on de IA e o card "Voz do cliente" ligados, a avaliação dada
 * no checkout chega, pelo handler do Outbox, à Voz do cliente como "No local"
 * ("4/5" na lista, KPI "Avaliações no local" com a contagem e a média, NPS e
 * "x de y pesquisas" iguais); refazer atualiza o mesmo retorno; voltar a
 * pendente não apaga; 1 estrela sem comentário avisa os gestores uma vez; IA
 * fora grava sem temas e com o sentimento pela nota; card desligado não grava.
 * E20: o colaborador do Portal leva 403; o plano sem `feature_ai` cai no
 * bloqueio de plano e o handler não grava; a avaliação de A fica só em A.
 *
 * IA: o fake da OpenAI é um só para os workers e casa a resposta pelo TEXTO do
 * prompt. A análise do retorno manda só o comentário do cliente
 * ("Comentário: ..."), então o `match` é o sufixo único do teste, escrito no
 * comentário.
 *
 * Ausência ("não grava"): o handler roda fora do request e decide pelo card e
 * pelo plano de QUANDO roda, não de quando a nota foi dada. Antes de religar o
 * card ou o plano, o spec espera o handler ter tratado a mensagem
 * (`checkoutRatingHandledCountDirect`, pelo `ProcessedMessages`); voltar a
 * pendente não publica nada, e a prova ali é uma segunda avaliação, depois, que
 * chega à Voz do cliente.
 */

const VOICE_OF_CLIENT_FEATURE = 'ai_voice_of_client';
const VOICE_ROUTE = '/app/ai/voice-of-client';
const FEEDBACKS_URL = '/api/ai/voice-of-client/feedbacks';
const DASHBOARD_URL = '/api/ai/voice-of-client/dashboard';
const PORTAL_CARD = 'portal-event-detail-checkout';
const LOW_RATING_TITLE = 'Avaliação baixa no fim da festa';
/** Outbox (poll de 5 s) + handler + chamada ao fake, com folga para a máquina carregada. */
const HANDLER_TIMEOUT = 90_000;
/** Primeira carga de uma tela num worker com o `ng serve` recém-compilado. */
const COLD_LOAD = 60_000;

/** `ClientFeedbackListItemDto`, só o que o spec lê. */
interface FeedbackItem {
  id: string;
  source: 'Survey' | 'Spontaneous' | 'OnSite';
  sentiment: 'Positive' | 'Neutral' | 'Negative';
  themes: string[];
  summary: string;
  excerpt: string | null;
  npsScore: number | null;
  onSiteRating: number | null;
  eventId: string | null;
}

/** `VoiceOfClientDashboardDto`, só o que o spec lê. */
interface Dashboard {
  nps: number | null;
  surveysSent: number;
  surveysAnswered: number;
  promoterCount: number;
  passiveCount: number;
  detractorCount: number;
  onSiteCount: number;
  onSiteAverageRating: number | null;
}

async function listOnSite(api: APIRequestContext): Promise<FeedbackItem[]> {
  const res = await api.get(`${FEEDBACKS_URL}?source=OnSite`);
  await assertOk(res, 'GET voice-of-client/feedbacks?source=OnSite');
  return unwrapList<FeedbackItem>(res);
}

async function listAll(api: APIRequestContext): Promise<FeedbackItem[]> {
  const res = await api.get(FEEDBACKS_URL);
  await assertOk(res, 'GET voice-of-client/feedbacks');
  return unwrapList<FeedbackItem>(res);
}

async function getDashboard(api: APIRequestContext): Promise<Dashboard> {
  const res = await api.get(DASHBOARD_URL);
  await assertOk(res, 'GET voice-of-client/dashboard');
  return readJson<Dashboard>(res);
}

/** Os retornos "No local" de uma festa. */
async function onSiteOf(api: APIRequestContext, eventId: string): Promise<FeedbackItem[]> {
  return (await listOnSite(api)).filter((f) => f.eventId === eventId);
}

/** Espera o handler do Outbox deixar o retorno da festa como `predicate` pede. */
async function waitForOnSite(
  api: APIRequestContext,
  eventId: string,
  predicate: (f: FeedbackItem) => boolean = () => true,
  message = 'o handler do Outbox grava o retorno "No local"',
): Promise<FeedbackItem> {
  await expect
    .poll(async () => (await onSiteOf(api, eventId)).some(predicate), { message, timeout: HANDLER_TIMEOUT })
    .toBe(true);
  const rows = await onSiteOf(api, eventId);
  expect(rows, 'um retorno por avaliação').toHaveLength(1);
  return rows[0]!;
}

function ratingItem(checkout: EventCheckout | MyEventCheckout): { id: string; status: string; rating: number | null } {
  const item = (checkout.items as Array<Pick<EventCheckoutItem, 'id' | 'kind' | 'status' | 'rating'>>).find(
    (i) => i.kind === 'ClientRating',
  );
  if (!item) throw new Error('o checkout não tem "Avaliação do cliente" (item sugerido do modelo)');
  return item;
}

/** Festa no escritório (daqui a 30 dias) com o checkout gerado; devolve a "Avaliação do cliente". */
async function setupOfficeParty(api: APIRequestContext): Promise<{ eventId: string; ratingId: string }> {
  const { eventId } = await setupAcceptedEvent(api, {
    budget: { eventDate: tenantDayPlus(30), startTime: '14:00', endTime: '18:00' },
  });
  const checkout = await apiGetCheckout(api, eventId);
  return { eventId, ratingId: ratingItem(checkout).id };
}

/** "Feito" na "Avaliação do cliente" pela aba Checkout (API do gestor). */
async function rateInOffice(
  api: APIRequestContext,
  party: { eventId: string; ratingId: string },
  rating: number,
  note: string | null,
): Promise<void> {
  await apiCheckoutPost(api, party.eventId, `items/${party.ratingId}/resolve`, { status: 'Done', note, rating });
}

/** Espera o handler da Voz do cliente tratar a avaliação (gravando ou não). */
async function waitForRatingHandled(checkoutItemId: string, message: string): Promise<void> {
  await expect
    .poll(() => checkoutRatingHandledCountDirect(checkoutItemId), { message, timeout: HANDLER_TIMEOUT })
    .toBeGreaterThan(0);
}

/** Resposta roteirizada da análise do retorno (`ClientFeedbackPrompt`). */
async function scriptAnalysis(marker: string, analysis: { sentiment: string; themes: string[]; summary: string }) {
  await fakeOpenAi.scriptNext(marker, JSON.stringify(analysis));
}

function lowRatingNotices(notices: NotificationItem[], feedbackId: string): NotificationItem[] {
  return notices.filter((n) => n.type === 'ClientFeedbackAlert' && n.contextEntityId === feedbackId);
}

async function openVoiceOfClient(page: Page): Promise<void> {
  await page.goto(VOICE_ROUTE);
  await expect(page.getByTestId('voice-of-client-page')).toBeVisible({ timeout: COLD_LOAD });
  await expect(page.getByTestId('voc-nps')).toBeVisible({ timeout: 20_000 });
}

/** Aba "Retornos" com "Origem" em "No local", esperando a lista filtrada responder. */
async function openOnSiteFeedbacks(page: Page): Promise<void> {
  await page.getByTestId('voc-tab-feedbacks').click();
  const filtered = page.waitForResponse(
    (r) => r.url().includes(FEEDBACKS_URL) && r.url().includes('source=OnSite') && r.request().method() === 'GET',
    { timeout: 20_000 },
  );
  await page.getByTestId('voc-filter-source').selectOption('OnSite');
  await filtered;
}

test.describe('Fluxo 12.3 — Avaliação do cliente no local na Voz do cliente', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E19: the leader gives 4 stars with a comment in the Portal and "Retornos" with "No local" shows the party with "4/5", the KPI "Avaliações no local" counts and averages while NPS and "x de y pesquisas" stay; redoing with 5 updates the same feedback; back to pending keeps it', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(360_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);
    const s = uniqueSuffix();
    const { eventId } = await setupAcceptedEvent(authApi, {
      budget: { eventDate: tenantDayPlus(0), startTime: '14:00', endTime: '18:00' },
    });
    const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: `Líder E2E ${s}`,
      isLeader: true,
    });
    try {
      const before = await getDashboard(authApi);
      expect(before.onSiteCount, 'nenhuma avaliação no local antes').toBe(0);
      const rating = ratingItem(await apiGetPortalCheckout(leader.portal.api, eventId));
      expect(rating.status).toBe('Pending');

      const comment = `as crianças amaram ${s}`;
      const summary = `A equipe encantou as crianças ${s}`;
      await scriptAnalysis(s, { sentiment: 'positive', themes: ['Recreadores'], summary });

      // O líder colhe a nota no Portal: "Feito", 4 estrelas, comentário, "Marcar feito".
      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        await openPortalCheckoutCard(view.page, eventId);
        await view.page.getByTestId(`${PORTAL_CARD}-done-${rating.id}`).click();
        await view.page.getByTestId(`${PORTAL_CARD}-star-4`).click();
        await view.page.getByTestId(`${PORTAL_CARD}-text-${rating.id}`).fill(comment);
        await view.page.getByTestId(`${PORTAL_CARD}-editor-save-${rating.id}`).click();
        await expect(view.page.getByTestId(`${PORTAL_CARD}-item-${rating.id}`)).toHaveAttribute('data-status', 'Done', {
          timeout: 15_000,
        });
      } finally {
        await view.context.close();
      }

      // O handler do Outbox cria o retorno "No local", com a análise da IA.
      const feedback = await waitForOnSite(authApi, eventId);
      expect(feedback.source).toBe('OnSite');
      expect(feedback.onSiteRating).toBe(4);
      expect(feedback.npsScore, 'fora do NPS').toBeNull();
      expect(feedback.sentiment).toBe('Positive');
      expect(feedback.themes).toEqual(['Recreadores']);
      expect(feedback.summary).toBe(summary);
      expect(feedback.excerpt).toBe(comment);
      expect((await listAll(authApi)).filter((f) => f.eventId === eventId), 'um só retorno da festa').toHaveLength(1);

      // KPI próprio; NPS e pesquisas iguais (decisão 12).
      const after = await getDashboard(authApi);
      expect(after.onSiteCount).toBe(1);
      expect(after.onSiteAverageRating).toBe(4);
      expect(after.nps, 'o NPS não muda').toBe(before.nps);
      expect(after.surveysSent).toBe(before.surveysSent);
      expect(after.surveysAnswered).toBe(before.surveysAnswered);
      expect([after.promoterCount, after.passiveCount, after.detractorCount]).toEqual([
        before.promoterCount,
        before.passiveCount,
        before.detractorCount,
      ]);

      // A tela: "Visão geral" e "Retornos" com "No local".
      await openVoiceOfClient(authPage);
      await expect(authPage.getByTestId('voc-on-site-average')).toHaveText('4,0 de 5');
      await expect(authPage.getByTestId('voc-on-site-count')).toHaveText('1 avaliação(ões) no fim da festa');
      await expect(authPage.getByTestId('voc-nps').locator('.kpi-value')).toHaveText(
        before.nps === null ? '—' : String(before.nps),
      );
      await expect(authPage.getByTestId('voc-response-rate')).toContainText(
        `${before.surveysAnswered} de ${before.surveysSent} pesquisas enviadas`,
      );
      await openOnSiteFeedbacks(authPage);
      const row = authPage.getByTestId(`voc-feedback-${feedback.id}`);
      await expect(row).toBeVisible();
      await expect(row).toContainText('No local');
      await expect(row).toContainText('Elogio');
      await expect(authPage.getByTestId(`voc-on-site-rating-${feedback.id}`)).toHaveText('4/5');
      await expect(row).toContainText(summary);
      await expect(row).toContainText(comment);
      await expect(row.getByRole('link', { name: 'Abrir festa' })).toHaveAttribute('href', `/app/events/${eventId}`);

      // Refazer com 5: o mesmo retorno passa a 5/5, sem duplicar.
      await apiPortalCheckoutPost(leader.portal.api, eventId, `items/${rating.id}/resolve`, {
        status: 'Pending',
        note: null,
        rating: null,
      });
      await apiPortalCheckoutPost(leader.portal.api, eventId, `items/${rating.id}/resolve`, {
        status: 'Done',
        note: comment,
        rating: 5,
      });
      const redone = await waitForOnSite(authApi, eventId, (f) => f.onSiteRating === 5, 'o retorno passa a 5/5');
      expect(redone.id, 'o mesmo retorno').toBe(feedback.id);
      const afterRedo = await getDashboard(authApi);
      expect(afterRedo.onSiteCount, 'a contagem não sobe').toBe(1);
      expect(afterRedo.onSiteAverageRating, 'a média acompanha a nota nova').toBe(5);

      // Voltar a pendente não publica nem apaga. Prova: uma segunda avaliação,
      // depois, chega à Voz do cliente; a festa do Portal segue com 5/5.
      await apiPortalCheckoutPost(leader.portal.api, eventId, `items/${rating.id}/resolve`, {
        status: 'Pending',
        note: null,
        rating: null,
      });
      expect(ratingItem(await apiGetPortalCheckout(leader.portal.api, eventId)).status).toBe('Pending');
      const barrier = await setupOfficeParty(authApi);
      await rateInOffice(authApi, barrier, 3, null);
      await waitForOnSite(authApi, barrier.eventId, () => true, 'a avaliação seguinte passa pelo handler');
      const kept = await onSiteOf(authApi, eventId);
      expect(kept, 'o retorno continua').toHaveLength(1);
      expect(kept[0]!.id).toBe(feedback.id);
      expect(kept[0]!.onSiteRating).toBe(5);
      expect(kept[0]!.excerpt).toBe(comment);
    } finally {
      await leader.portal.api.dispose();
    }
  });

  test('@flow E19: 1 star without a comment puts "Avaliação baixa no fim da festa" in the bell of the owner and of the managers once, as "Reclamação" with "1/5"', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);
    // O gestor existe antes da avaliação: a audiência do aviso é lida no handler.
    const manager: RoleSession = await loginAsRole(tenant.tenantId, 'Manager');
    try {
      const party = await setupOfficeParty(authApi);
      await rateInOffice(authApi, party, 1, null);

      const feedback = await waitForOnSite(authApi, party.eventId);
      expect(feedback.onSiteRating).toBe(1);
      expect(feedback.sentiment, 'sem comentário, o sentimento vem da nota').toBe('Negative');
      expect(feedback.themes, 'nota sem comentário não gera tema').toEqual([]);

      for (const [who, api] of [
        ['dono', authApi],
        ['gestor', manager.api],
      ] as const) {
        await expect
          .poll(async () => lowRatingNotices(await apiListNotifications(api), feedback.id).length, {
            message: `o sino do ${who} recebe o aviso`,
            timeout: 30_000,
          })
          .toBe(1);
        const [notice] = lowRatingNotices(await apiListNotifications(api), feedback.id);
        expect(notice!.title).toBe(LOW_RATING_TITLE);
        expect(notice!.message).toContain('nota 1 de 5 no fim da festa');
      }

      // Uma vez só: refazer com outra nota atualiza o retorno e não avisa de novo.
      await apiCheckoutPost(authApi, party.eventId, `items/${party.ratingId}/resolve`, {
        status: 'Pending',
        note: null,
        rating: null,
      });
      await rateInOffice(authApi, party, 2, null);
      await waitForOnSite(authApi, party.eventId, (f) => f.onSiteRating === 2, 'o retorno passa a 2/5');
      expect(lowRatingNotices(await apiListNotifications(authApi), feedback.id), 'dono: um aviso').toHaveLength(1);
      expect(lowRatingNotices(await apiListNotifications(manager.api), feedback.id), 'gestor: um aviso').toHaveLength(1);

      await openVoiceOfClient(authPage);
      await openOnSiteFeedbacks(authPage);
      const row = authPage.getByTestId(`voc-feedback-${feedback.id}`);
      await expect(row).toContainText('Reclamação');
      await expect(authPage.getByTestId(`voc-on-site-rating-${feedback.id}`)).toHaveText('2/5');
    } finally {
      await manager.api.dispose();
    }
  });

  test('@flow E19: with the AI provider down the feedback is born without themes, with the sentiment from the rating and the comment once; changing only the rating makes the sentiment follow it', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);
    const s = uniqueSuffix();
    const comment = `a festa foi boa ${s}`;
    const since = new Date().toISOString();
    await fakeOpenAi.failNext(s, 10);
    try {
      const party = await setupOfficeParty(authApi);
      await rateInOffice(authApi, party, 4, comment);

      const feedback = await waitForOnSite(authApi, party.eventId);
      expect(feedback.onSiteRating).toBe(4);
      expect(feedback.themes, 'sem análise, sem temas').toEqual([]);
      expect(feedback.sentiment, '4 estrelas = elogio').toBe('Positive');
      expect(feedback.summary, 'o resumo é o comentário').toBe(comment);

      // A IA foi chamada com o comentário e respondeu erro.
      const calls = (await fakeOpenAi.inbox({ path: '/chat/completions', since })).filter((e) =>
        JSON.stringify(e.body).includes(s),
      );
      expect(calls.length, 'a análise pediu à IA').toBeGreaterThan(0);
      expect(calls.every((c) => c.response.status >= 500), 'o provedor estava fora').toBe(true);

      // Na lista, o comentário aparece uma vez só (sem o trecho repetido entre aspas).
      await openVoiceOfClient(authPage);
      await openOnSiteFeedbacks(authPage);
      const row = authPage.getByTestId(`voc-feedback-${feedback.id}`);
      await expect(row).toContainText('Elogio');
      await expect(row.locator('.summary')).toHaveText(comment);
      await expect(row.locator('.excerpt'), 'sem o trecho repetido').toHaveCount(0);

      // Só a nota muda (3): o sentimento acompanha (neutro).
      await apiCheckoutPost(authApi, party.eventId, `items/${party.ratingId}/resolve`, {
        status: 'Pending',
        note: null,
        rating: null,
      });
      await rateInOffice(authApi, party, 3, comment);
      const redone = await waitForOnSite(authApi, party.eventId, (f) => f.onSiteRating === 3, 'o retorno passa a 3/5');
      expect(redone.id).toBe(feedback.id);
      expect(redone.sentiment, '3 estrelas = neutro').toBe('Neutral');
      expect(redone.themes).toEqual([]);
    } finally {
      await fakeOpenAi.failNext(s, 0);
    }
  });

  test('@flow E19: with the "Voz do cliente" card off the rating is not written and stays only in the checkout', async ({
    authApi,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, false);
    const off = await setupOfficeParty(authApi);
    const on = await setupOfficeParty(authApi);

    await rateInOffice(authApi, off, 4, `nota com o card desligado ${uniqueSuffix()}`);
    // O handler trata a nota com o card ainda desligado (ele lê o card na hora em que roda).
    await waitForRatingHandled(off.ratingId, 'o handler tratou a nota dada com o card desligado');

    // Religado: a avaliação seguinte chega; a de antes continua fora.
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);
    await rateInOffice(authApi, on, 5, null);
    await waitForOnSite(authApi, on.eventId, () => true, 'a avaliação com o card ligado chega');

    expect(await onSiteOf(authApi, off.eventId), 'nada da festa avaliada com o card desligado').toHaveLength(0);
    expect((await listAll(authApi)).some((f) => f.eventId === off.eventId)).toBe(false);
    const kept = ratingItem(await apiGetCheckout(authApi, off.eventId));
    expect(kept.status, 'a nota fica no checkout').toBe('Done');
    expect(kept.rating).toBe(4);
  });

  test('@flow E20: a Portal collaborator gets 403 on the dashboard and on feedbacks?source=OnSite and the screen does not open', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);
    const { eventId } = await setupAcceptedEvent(authApi, {
      budget: { eventDate: tenantDayPlus(0), startTime: '14:00', endTime: '18:00' },
    });
    const leader = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: `Líder E2E ${uniqueSuffix()}`,
      isLeader: true,
    });
    try {
      const dashboard = await leader.portal.api.get(DASHBOARD_URL);
      expect(dashboard.status(), 'dashboard').toBe(403);
      const feedbacks = await leader.portal.api.get(`${FEEDBACKS_URL}?source=OnSite`);
      expect(feedbacks.status(), 'feedbacks?source=OnSite').toBe(403);
      expect(JSON.stringify(await feedbacks.json())).not.toContain(eventId);

      // A tela: o login do Portal volta ao Portal.
      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        await view.page.goto(VOICE_ROUTE);
        await view.page.waitForURL(/\/portal(\/|$|\?)/, { timeout: COLD_LOAD });
        await expect(view.page.getByTestId('voice-of-client-page')).toHaveCount(0);
      } finally {
        await view.context.close();
      }
    } finally {
      await leader.portal.api.dispose();
    }
  });

  test('@flow E20: a plan without feature_ai lands on /app/billing/blocked with "IA (proposta + cronograma) não está disponível" and "Ver meu plano", and the handler does not write', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);
    const withoutAi = await setupOfficeParty(authApi);
    const withAi = await setupOfficeParty(authApi);

    // As duas trocas de plano pelo painel, e não por SQL: a empresa já foi lida e
    // o cache de entitlements (PLANO-PERFORMANCE §3) só é invalidado pela
    // gravação do back.
    await apiChangeTenantPlanBySuperAdmin(tenant.tenantId, 'plan_free');
    try {
      await rateInOffice(authApi, withoutAi, 4, `nota no plano sem IA ${uniqueSuffix()}`);

      const blocked = await authApi.get(DASHBOARD_URL);
      expect(blocked.status()).toBe(403);
      expect(await apiErrorCodes(blocked)).toContain('Entitlement.NotIncludedInPlan');

      await authPage.goto(VOICE_ROUTE);
      await authPage.waitForURL(/\/app\/billing\/blocked/, { timeout: COLD_LOAD });
      const page = authPage.getByTestId('module-blocked');
      await expect(page).toBeVisible({ timeout: 20_000 });
      await expect(page).toContainText('IA (proposta + cronograma) não está disponível');
      await expect(page).toContainText('Ver meu plano');
      // O handler trata a nota ainda no plano sem IA (ele lê o plano na hora em que roda).
      await waitForRatingHandled(withoutAi.ratingId, 'o handler tratou a nota dada no plano sem IA');
    } finally {
      await apiChangeTenantPlanBySuperAdmin(tenant.tenantId, 'plan_professional');
    }

    // De volta ao plano com IA: a avaliação seguinte chega, a de antes não gravou.
    await rateInOffice(authApi, withAi, 5, null);
    await waitForOnSite(authApi, withAi.eventId, () => true, 'a avaliação com o plano de IA chega');
    expect(await onSiteOf(authApi, withoutAi.eventId), 'nada da festa avaliada sem o add-on').toHaveLength(0);
    const kept = ratingItem(await apiGetCheckout(authApi, withoutAi.eventId));
    expect(kept.status, 'a nota fica no checkout').toBe('Done');
    expect(kept.rating).toBe(4);
  });

  test('@flow E20: the on-site rating of company A only shows in the Voz do cliente of A', async ({ authApi }) => {
    test.setTimeout(300_000);
    await apiTurnOnCheckout(authApi);
    await apiSetAiFeature(authApi, VOICE_OF_CLIENT_FEATURE, true);
    const otherTenant = await signupNewTenant();
    const otherAdmin = await createBearerApiContext(otherTenant.accessToken);
    try {
      await apiSetAiFeature(otherAdmin, VOICE_OF_CLIENT_FEATURE, true);
      const party = await setupOfficeParty(authApi);
      await rateInOffice(authApi, party, 4, `avaliação da empresa A ${uniqueSuffix()}`);

      const feedback = await waitForOnSite(authApi, party.eventId);
      expect(feedback.onSiteRating).toBe(4);
      expect((await getDashboard(authApi)).onSiteCount).toBe(1);

      const otherOnSite = await listOnSite(otherAdmin);
      expect(otherOnSite.some((f) => f.id === feedback.id || f.eventId === party.eventId), 'B não vê o retorno de A').toBe(
        false,
      );
      expect(otherOnSite, 'B não tem retorno no local').toHaveLength(0);
      expect((await listAll(otherAdmin)).some((f) => f.eventId === party.eventId)).toBe(false);
      const otherDashboard = await getDashboard(otherAdmin);
      expect(otherDashboard.onSiteCount, 'o KPI de B não conta a avaliação de A').toBe(0);
      expect(otherDashboard.onSiteAverageRating).toBeNull();
    } finally {
      await otherAdmin.dispose();
    }
  });
});
