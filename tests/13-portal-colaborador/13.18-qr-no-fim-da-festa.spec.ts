import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateCollaborator } from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiConfirmCollaborator,
  apiStartEvent,
  setupCommunityEvent,
} from '../../helpers/api-event-flow';
import { apiCreatePricedBudget, openBudgetForm, summaryTotal } from '../../helpers/budget-pricing';
import { apiSetCompanySubdomain, uniqueCompanyAddress } from '../../helpers/company-address';
import { partyHoursAroundNow } from '../../helpers/event-checkout';
import { dayOfWeekOf, numericEventDate } from '../../helpers/event-date-check';
import {
  connectWithTemplateDirect,
  openPromotionSends,
  PROMOTION_TEMPLATES,
  receivedTemplateTexts,
  sendToSelected,
} from '../../helpers/promotion-messages';
import {
  apiCreatePerson,
  apiCreatePromotion,
  apiGetCoupon,
  apiInviteToPost,
  apiListClaims,
  apiListCoupons,
  apiRegisterPost,
  applyCouponOnScreen,
  claimCard,
  completeDaysAgoDirect,
  openClaims,
  openClientPage,
  openCouponActions,
  openCoupons,
  promotionInput,
  setupPartyWithInstallments,
  setupPromotionCatalog,
  socialPostInput,
} from '../../helpers/promotions';
import { setupConfirmedPortalCollaborator, tenantDayPlus } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import {
  loginPortalCollaborator,
  portalDeclineEvent,
  RoleSession,
  setupPortalUser,
  withSessionPage,
} from '../../helpers/setup-flows';
import { uniqueMobilePhone } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';
import { enableWhatsAppFeaturesDirect } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 13.18 — QR da promoção no fim da festa
 * Diagrama: docs/fluxos/negocio-13.18-qr-no-fim-da-festa.mmd
 * Cenário: docs/cenarios-de-teste/13-portal-colaborador/13.18-qr-no-fim-da-festa.md
 * (CF-01, CF-02, CF-04, CE-01, CE-03 a CE-06, CE-08)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E80 a E83 e E88), §4.6 itens 1 e 4, §2.5 e
 * "Revisão pós-entrega (2026-12-28)":
 * - com as duas promoções no ar sai só o cupom; "Mostrei" registra no cupom visto e nunca emite;
 * - só com "Postou, ganhou" sai o link da participação, o mesmo em toda porta;
 * - quem não está na equipe ouve `Portal.EventNotFound`; sem confirmar a escala, vê e não registra.
 */

const COUPON_VALIDITY_DAYS = 365;
const NOT_ON_THE_TEAM = 'Evento não encontrado ou você não está mais escalado.';

/** "Volte sempre" automática de R$ 100,00. Com 10 dias de espera, a rodada diária não emite antes do Portal. */
const RETURN_COUPON = promotionInput({
  name: 'Cupom de volta',
  publicTitle: 'Desconto na sua próxima festa',
  kind: 'PostEventReturn',
  rule: { issueAfterDays: 10, autoIssue: true },
  validFrom: tenantDayPlus(-60),
});

/** O que os testes leem do `EndOfPartyPromotionDto`. */
interface EndOfPartyPromotion {
  kind: 'Coupon' | 'PostInvite';
  promotionTitle: string;
  qrPngBase64: string;
  link: string;
  couponCode: string | null;
}

function promotionPath(eventId: string): string {
  return `/api/portal/events/${eventId}/end-of-party-promotion`;
}

/** A leitura da promoção que a tela vai fazer. */
function promotionAnswer(page: Page, eventId: string) {
  return page.waitForResponse((r) => r.request().method() === 'GET' && r.url().endsWith(promotionPath(eventId)), {
    timeout: 60_000,
  });
}

/** Abre a festa no Portal e devolve a promoção que a tela recebeu, com o quadro já visível. */
async function openPartyPromotion(page: Page, eventId: string): Promise<EndOfPartyPromotion> {
  const answered = promotionAnswer(page, eventId);
  await page.goto(`/portal/events/${eventId}`);
  const answer = await answered;
  expect(answer.status(), 'há promoção para mostrar').toBe(200);
  const promotion = ((await answer.json()) as { data: EndOfPartyPromotion }).data;
  await expect(page.getByTestId('portal-event-promotion-title')).toHaveText(promotion.promotionTitle);
  return promotion;
}

/** A festa abre no Portal, sem o quadro da promoção. */
async function expectNoPromotion(page: Page, eventId: string): Promise<void> {
  const answered = promotionAnswer(page, eventId);
  await page.goto(`/portal/events/${eventId}`);
  expect((await answered).status(), 'nada a mostrar ao responsável').toBe(204);
  await expect(page.getByTestId('portal-event-detail-status')).toBeVisible();
  await expect(page.getByTestId('portal-event-promotion')).toHaveCount(0);
}

/** "Mostrar QR em tela cheia": a imagem é a que o servidor gerou para o link, e abre de verdade. Fecha no fim. */
async function checkFullScreenQr(page: Page, promotion: EndOfPartyPromotion): Promise<void> {
  await page.getByTestId('portal-event-promotion-open-qr').click();
  const qr = page.getByTestId('portal-promotion-qr-image');
  await expect(qr).toHaveAttribute('src', `data:image/png;base64,${promotion.qrPngBase64}`);
  await expect(qr).toHaveAttribute('alt', 'QR da promoção');
  await expect.poll(() => qr.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  const code = page.getByTestId('portal-promotion-qr-code');
  if (promotion.couponCode) await expect(code).toHaveText(promotion.couponCode);
  else await expect(code).toHaveCount(0);
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await expect(qr).toHaveCount(0);
}

function shownToday(): RegExp {
  return new RegExp(`^\\s*Mostrado ao responsável em ${numericEventDate(tenantDayPlus(0)).slice(0, 5)} às \\d{2}:\\d{2}\\s*$`);
}

/** O histórico do cupom, em "Cupons" › "Ações", tem uma entrega só, a do Portal. */
async function expectSinglePortalNotice(page: Page, coupon: { id: string; code: string; expiresOn: string }): Promise<void> {
  const listed = page.waitForResponse((r) => r.url().includes('/api/coupons?'), { timeout: 45_000 });
  await openCoupons(page, coupon.code);
  await listed;
  await openCouponActions(page, coupon.id);
  await page.getByTestId('coupon-history').click();
  const notices = page.getByTestId('coupon-history-notices').getByRole('listitem');
  await expect(notices).toHaveCount(1);
  await expect(notices).toContainText(`Entrega do cupom por Portal do recreador em ${numericEventDate(tenantDayPlus(0))}`);
  await expect(notices).toContainText(`Validade informada: ${numericEventDate(coupon.expiresOn)}.`);
}

async function couponNoticeCount(api: APIRequestContext, couponId: string): Promise<number> {
  const res = await api.get(`/api/coupons/${couponId}/notices`);
  await assertOk(res, 'GET /api/coupons/{id}/notices');
  return (await readJson<unknown[]>(res)).length;
}

interface Leader {
  collaboratorId: string;
  portal: RoleSession;
}

async function setupLeader(api: APIRequestContext, tenantId: string): Promise<Leader> {
  const { id } = await apiCreateCollaborator(api);
  return { collaboratorId: id, portal: await loginPortalCollaborator(tenantId, id) };
}

async function confirmLeader(api: APIRequestContext, eventId: string, leader: Leader): Promise<void> {
  await apiAssignCollaborator(api, eventId, leader.collaboratorId, { isLeader: true });
  await apiConfirmCollaborator(api, eventId, leader.collaboratorId);
}

/**
 * Festa de um cliente novo com o líder confirmado, realizada há `daysAgo` dias. `day` é o dia em
 * que ela nasce: um por festa, porque a mesma pessoa não é escalada em duas no mesmo dia.
 */
async function setupLedParty(
  api: APIRequestContext,
  options: { activityId: string; leader: Leader; day: number; daysAgo?: number },
): Promise<{ eventId: string; clientId: string }> {
  const { id: clientId } = await apiCreatePerson(api);
  const eventId = await setupPartyWithInstallments(api, {
    clientId,
    activityId: options.activityId,
    budget: { eventDate: tenantDayPlus(options.day) },
  });
  await confirmLeader(api, eventId, options.leader);
  completeDaysAgoDirect(eventId, options.daysAgo ?? 1);
  return { eventId, clientId };
}

test.describe('Fluxo 13.18 — QR da promoção no fim da festa', () => {
  test.describe.configure({ timeout: 300_000 });

  // Os add-ons antes de qualquer leitura da empresa (cache de entitlements, `tests/CLAUDE.md`).
  test.beforeEach(async ({ authApi, tenant }) => {
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    await apiCompleteOnboarding(authApi);
    await apiSetCompanySubdomain(authApi, uniqueCompanyAddress('fim'));
  });

  test('E80 @flow the leader finishes the party, shows the coupon with QR and expiry, registers it once, the manager sees the delivery, and the coupon works on the next budget', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const client = await apiCreatePerson(authApi);
    const eventId = await setupPartyWithInstallments(authApi, {
      clientId: client.id,
      activityId,
      budget: { eventDate: tenantDayPlus(0), ...partyHoursAroundNow() },
    });
    const { portal } = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId);
    await apiStartEvent(authApi, eventId);
    const promotionId = await apiCreatePromotion(authApi, RETURN_COUPON);
    await apiCreatePromotion(authApi, socialPostInput());
    const expiresOn = tenantDayPlus(COUPON_VALIDITY_DAYS);

    await withSessionPage(browser, portal, async (page) => {
      await page.goto(`/portal/events/${eventId}`);
      const finish = page.getByTestId('portal-event-detail-finish');
      await expect(finish).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('portal-event-promotion'), 'só depois de encerrar').toHaveCount(0);
      const answered = promotionAnswer(page, eventId);
      await finish.click();
      await expect(snack(page, 'Festa encerrada!')).toBeVisible();
      const promotion = ((await (await answered).json()) as { data: EndOfPartyPromotion }).data;

      // Com as duas promoções no ar, sai só o cupom.
      const [coupon, ...others] = await apiListCoupons(authApi, { promotionId });
      expect(others).toHaveLength(0);
      expect(coupon).toMatchObject({ status: 'Active', expiresOn, informedExpiresOn: null });
      expect(await apiListClaims(authApi, { eventId }), 'nenhum convite para postar').toHaveLength(0);

      await expect(page.getByTestId('portal-event-promotion-title')).toHaveText('Desconto na sua próxima festa');
      await expect(page.getByTestId('portal-event-promotion-benefit')).toContainText(/R\$\s100/);
      await expect(page.getByTestId('portal-event-promotion-code')).toHaveText(coupon!.code);
      await expect(page.getByTestId('portal-event-promotion-expiry')).toHaveText(`Válido até ${numericEventDate(expiresOn)}`);

      // O QR do Portal é o do cupom: o mesmo link e a mesma imagem que o gestor baixa.
      expect(promotion).toMatchObject({ kind: 'Coupon', couponCode: coupon!.code, link: coupon!.link });
      expect(coupon!.link).toContain(coupon!.code);
      const managerQr = await authApi.get(`/api/coupons/${coupon!.id}/qr`);
      await assertOk(managerQr, 'GET /api/coupons/{id}/qr');
      expect((await managerQr.body()).toString('base64') === promotion.qrPngBase64, 'o QR do gestor é igual').toBe(true);
      await checkFullScreenQr(page, promotion);

      const shown = page.getByTestId('portal-event-promotion-shown');
      const markShown = page.getByTestId('portal-event-promotion-mark-shown');
      await markShown.click();
      await expect(shown).toHaveText(shownToday());
      await expect(markShown).toHaveCount(0);

      // Ao abrir de novo é o mesmo cupom, já mostrado; repetir o registro não cria outro.
      expect((await openPartyPromotion(page, eventId)).couponCode).toBe(coupon!.code);
      await expect(shown).toHaveText(shownToday());
      await expect(markShown).toHaveCount(0);
      await assertOk(await portal.api.post(`${promotionPath(eventId)}/shown`), 'registrar de novo');
    });

    const [coupon, ...others] = await apiListCoupons(authApi, { promotionId });
    expect(others, 'um cupom só').toHaveLength(0);
    expect(coupon!.informedExpiresOn).toBe(expiresOn);
    await expectSinglePortalNotice(authPage, coupon!);

    const next = await apiCreatePricedBudget(authApi, { activityIds: [activityId], clientId: client.id });
    await openBudgetForm(authPage, next.id, 'R$ 1.000,00');
    expect(await applyCouponOnScreen(authPage, coupon!.code)).toBe(200);
    await expect(summaryTotal(authPage)).toHaveText('R$ 900,00');
  });

  test('E81 @flow with only the post promotion the QR, the WhatsApp message and the public page share one link, and "Copiar link de novo" changes it', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    const { templateId } = connectWithTemplateDirect(tenant.tenantId, PROMOTION_TEMPLATES.postInvite);
    const { activityId } = await setupPromotionCatalog(authApi);
    const leader = await setupLeader(authApi, tenant.tenantId);
    const { eventId, clientId } = await setupLedParty(authApi, { activityId, leader, day: 20 });
    const promotionId = await apiCreatePromotion(
      authApi,
      socialPostInput({ messageTemplates: [{ purpose: 'SocialPostInvite', templateId }] }),
    );

    await withSessionPage(browser, leader.portal, async (page) => {
      const first = await openPartyPromotion(page, eventId);
      expect(first).toMatchObject({ kind: 'PostInvite', couponCode: null });
      await expect(page.getByTestId('portal-event-promotion-invite')).toHaveText(
        'O responsável abre o convite pelo QR, posta a festa e ganha o benefício.',
      );
      await expect(page.getByTestId('portal-event-promotion-code')).toHaveCount(0);
      await expect(page.getByTestId('portal-event-promotion-mark-shown')).toHaveCount(0);
      await checkFullScreenQr(page, first);

      const since = new Date().toISOString();
      await openPromotionSends(authPage, promotionId, 'Convidar para postar');
      await authPage.getByTestId(`promotion-send-client-${clientId}`).getByRole('checkbox').check();
      await sendToSelected(authPage, 1);
      await expect
        .poll(() => receivedTemplateTexts(clientId, since, PROMOTION_TEMPLATES.postInvite), { timeout: 60_000 })
        .toEqual([expect.stringContaining(`Envie o post aqui: ${first.link}`)]);
      expect(await openPartyPromotion(page, eventId), 'o envio não trocou o QR').toEqual(first);

      const visitor = await openClientPage(browser, first.link);
      try {
        await expect(visitor.getByTestId('public-claim-title')).toHaveText('Poste a sua festa e ganhe', { timeout: 45_000 });

        const [claim, ...others] = await apiListClaims(authApi, { eventId });
        expect(others, 'uma participação só').toHaveLength(0);
        await openClaims(authPage, 'Convidado');
        await claimCard(authPage, claim!.id).getByTestId('claim-renew-link').click();
        await expect(authPage.getByTestId('claim-link-renewed')).toBeVisible();
        const renewedLink = (await authPage.getByTestId('claim-link-url').innerText()).trim();
        expect(renewedLink).not.toBe(first.link);

        const second = await openPartyPromotion(page, eventId);
        expect(second.link, 'o Portal passa ao link novo').toBe(renewedLink);
        expect(second.qrPngBase64 === first.qrPngBase64, 'e ao QR dele').toBe(false);
        await checkFullScreenQr(page, second);

        await visitor.reload();
        await expect(visitor.getByTestId('public-claim-invalid')).toContainText('Este link não vale mais', { timeout: 45_000 });
        await visitor.goto(renewedLink);
        await expect(visitor.getByTestId('public-claim-title')).toHaveText('Poste a sua festa e ganhe', { timeout: 45_000 });
      } finally {
        await visitor.context().close();
      }
    });
  });

  test('E82 @flow with the promotion paused between opening and "Mostrei", the record stays on the coupon that was seen and no other is issued', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const leader = await setupLeader(authApi, tenant.tenantId);
    const { eventId } = await setupLedParty(authApi, { activityId, leader, day: 20 });
    // Duas automáticas: com a do cupom pausada, a outra seguiria no ar para emitir.
    const promotionIds = [
      await apiCreatePromotion(authApi, RETURN_COUPON),
      await apiCreatePromotion(authApi, { ...RETURN_COUPON, name: 'Outro cupom de volta', publicTitle: 'Outro desconto' }),
    ];
    const couponsByPromotion = () =>
      Promise.all(promotionIds.map(async (id) => (await apiListCoupons(authApi, { promotionId: id })).map(({ code }) => code)));

    await withSessionPage(browser, leader.portal, async (page) => {
      const { couponCode } = await openPartyPromotion(page, eventId);
      const issued = await couponsByPromotion();
      expect(issued.flat(), 'um cupom só').toEqual([couponCode]);
      const paused = promotionIds[issued.findIndex((codes) => codes.length > 0)];
      await assertOk(await authApi.post(`/api/promotions/${paused}/pause`), 'pausar a promoção');

      await page.getByTestId('portal-event-promotion-mark-shown').click();
      await expect(page.getByTestId('portal-event-promotion-shown')).toHaveText(shownToday());
      await expect(page.getByTestId('portal-event-promotion-code')).toHaveText(couponCode!);

      expect(await couponsByPromotion(), 'nenhum outro cupom').toEqual(issued);
      await expectSinglePortalNotice(authPage, await apiGetCoupon(authApi, couponCode!));
    });
  });

  test('E83 @flow who is not on the team does not see the promotion; with the assignment unanswered the entertainer sees it without registering', async ({
    authApi,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const { id: clientId } = await apiCreatePerson(authApi);
    const eventId = await setupPartyWithInstallments(authApi, { clientId, activityId });
    const declined = await setupLeader(authApi, tenant.tenantId);
    const pending = await setupLeader(authApi, tenant.tenantId);
    const outsider = await setupLeader(authApi, tenant.tenantId);
    for (const { collaboratorId } of [declined, pending]) await apiAssignCollaborator(authApi, eventId, collaboratorId);
    await portalDeclineEvent(declined.portal.api, eventId);
    completeDaysAgoDirect(eventId, 1);
    const promotionId = await apiCreatePromotion(authApi, RETURN_COUPON);

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      await apiCompleteOnboarding(otherApi);
      const foreign = await setupPortalUser(otherApi, other.tenantId);
      const outOfTheTeam: Array<[string, RoleSession]> = [
        ['não escalado', outsider.portal],
        ['quem recusou', declined.portal],
        ['de outra empresa', { api: foreign.portalApi, tokens: foreign.tokens, email: foreign.email }],
      ];
      for (const [who, session] of outOfTheTeam) {
        await withSessionPage(browser, session, async (page) => {
          await page.goto(`/portal/events/${eventId}`);
          await expect(page.getByTestId('portal-event-detail-error'), who).toHaveText(NOT_ON_THE_TEAM, { timeout: 60_000 });
          await expect(page.getByTestId('portal-event-promotion')).toHaveCount(0);
          const attempts = [
            await session.api.get(promotionPath(eventId)),
            await session.api.post(`${promotionPath(eventId)}/shown`),
          ];
          for (const attempt of attempts) {
            expect(attempt.status(), who).toBe(404);
            expect(await apiErrorCodes(attempt)).toEqual(['Portal.EventNotFound']);
          }
        });
      }
    } finally {
      await otherApi.dispose();
    }
    expect(await apiListCoupons(authApi, { promotionId }), 'nenhum deles fez sair o cupom').toHaveLength(0);

    await withSessionPage(browser, pending.portal, async (page) => {
      const promotion = await openPartyPromotion(page, eventId);
      await expect(page.getByTestId('portal-event-promotion-code')).toHaveText(promotion.couponCode!);
      await checkFullScreenQr(page, promotion);
      await expect(page.getByTestId('portal-event-promotion-mark-shown')).toHaveCount(0);
      const refused = await pending.portal.api.post(`${promotionPath(eventId)}/shown`);
      expect(refused.status()).toBe(403);
      expect(await apiErrorCodes(refused)).toEqual(['Portal.AssignmentNotConfirmed']);
      expect(await couponNoticeCount(authApi, (await apiGetCoupon(authApi, promotion.couponCode!)).id)).toBe(0);
    });
  });

  test('E83 @flow a community party and a sale through a partner have no promotion block', async ({
    authApi,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const leader = await setupLeader(authApi, tenant.tenantId);
    const direct = await setupLedParty(authApi, { activityId, leader, day: 20 });
    const community = await setupCommunityEvent(authApi, { eventDate: tenantDayPlus(21), activityIds: [activityId] });
    const partner = await authApi.post('/api/clients', {
      data: { type: 'PJ', name: 'Salão Parceiro', phone: uniqueMobilePhone(), isPartner: true, partnerCategory: 'Buffet' },
    });
    await assertOk(partner, 'criar o salão parceiro');
    const salon = await readJson<{ id: string }>(partner);
    const partnerSale = await setupPartyWithInstallments(authApi, {
      clientId: salon.id,
      activityId,
      budget: { eventDate: tenantDayPlus(22), partnerSale: { endCustomerName: 'Família da festa' } },
    });
    for (const eventId of [community.eventId, partnerSale]) {
      await confirmLeader(authApi, eventId, leader);
      completeDaysAgoDirect(eventId, 1);
    }
    const promotionId = await apiCreatePromotion(authApi, RETURN_COUPON);
    await apiCreatePromotion(authApi, socialPostInput());

    await withSessionPage(browser, leader.portal, async (page) => {
      await expectNoPromotion(page, community.eventId);
      await expectNoPromotion(page, partnerSale);
      expect(await apiListCoupons(authApi, { promotionId })).toHaveLength(0);
      expect(await apiListClaims(authApi)).toHaveLength(0);
      // Controle: a festa comum, ao lado, tem o cupom.
      expect((await openPartyPromotion(page, direct.eventId)).kind).toBe('Coupon');
    });
  });

  test('E88 @flow with two post promotions the Portal shows the one that takes the party, keeps the link of who was invited, and shows nothing to who already posted', async ({
    authApi,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const leader = await setupLeader(authApi, tenant.tenantId);
    const party = async (day: number, daysAgo: number) =>
      (await setupLedParty(authApi, { activityId, leader, day, daysAgo })).eventId;
    // A mais nova só aceita o dia da semana de 3 dias atrás: recusa só a festa de ontem.
    const refusedByNewer = await party(20, 1);
    const takenByNewer = await party(21, 3);
    const invited = await party(22, 3);
    const posted = await party(23, 3);
    const older = await apiCreatePromotion(authApi, socialPostInput());
    const invite = await apiInviteToPost(authApi, older, invited);
    await apiRegisterPost(authApi, older, posted, 'https://www.instagram.com/p/ja-postou');
    const newer = await apiCreatePromotion(
      authApi,
      socialPostInput({
        name: 'Poste e abata a parcela',
        publicTitle: 'Poste a sua festa e pague menos',
        delivery: 'OpenInstallment',
        restrictions: { daysOfWeek: [dayOfWeekOf(tenantDayPlus(-3))] },
      }),
    );

    await withSessionPage(browser, leader.portal, async (page) => {
      expect((await openPartyPromotion(page, refusedByNewer)).promotionTitle).toBe('Poste a sua festa e ganhe');
      expect((await openPartyPromotion(page, takenByNewer)).promotionTitle).toBe('Poste a sua festa e pague menos');
      const kept = await openPartyPromotion(page, invited);
      expect(kept.promotionTitle, 'a já convidada fica na promoção do convite').toBe('Poste a sua festa e ganhe');
      expect(kept.link).toBe(invite.url);
      await checkFullScreenQr(page, kept);
      await expectNoPromotion(page, posted);
    });

    for (const [eventId, promotionId, status] of [
      [refusedByNewer, older, 'Invited'],
      [takenByNewer, newer, 'Invited'],
      [invited, older, 'Invited'],
      [posted, older, 'Submitted'],
    ] as const) {
      const claims = await apiListClaims(authApi, { eventId });
      expect(claims, 'uma participação só por festa').toHaveLength(1);
      expect(claims[0]).toMatchObject({ promotionId, status });
    }
  });
});
