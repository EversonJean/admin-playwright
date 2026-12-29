import { Browser, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiGetPaymentPlan } from '../../helpers/api-event-flow';
import { apiSetCompanySubdomain, systemUrl, uniqueCompanyAddress } from '../../helpers/company-address';
import { dayOfWeekOf, numericEventDate } from '../../helpers/event-date-check';
import {
  apiApproveClaim,
  apiInviteToPost,
  apiListClaims,
  apiListCoupons,
  apiRegisterPost,
  apiSubmitPost,
  apiCreatePromotion,
  claimCard,
  createPublicUploadContext,
  expirePostInviteDirect,
  openClaims,
  openClientPage,
  openCouponActions,
  openCoupons,
  openInviteToPost,
  pickRemoteOption,
  POST_PROOF,
  postClaimToken,
  PostInvite,
  setupCompletedParty,
  setupPromotionCatalog,
  socialPostInput,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { loginAsRole, withSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo completo: o cliente posta a festa no Instagram e ganha
 * Diagrama: docs/fluxos/negocio-18.5-postou-ganhou.mmd
 * Cenário: docs/cenarios-de-teste/18-promocoes/18.5-postou-ganhou.md
 * (CF-01 a CF-05, CE-01, CE-08 a CE-12)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E11, E12, E13 e E45 a E49), §4.1:
 * - item 3: o cliente envia link, @ e print pela página pública, sem login; a empresa
 *   sai do token, e não do Bearer que vier no pedido;
 * - item 3a: com desconto na parcela, a festa precisa caber nas restrições; com cupom,
 *   elas valem quando ele for usado;
 * - item 4: aprovar emite cupom pessoal ou abate a primeira parcela com saldo; sem parcela
 *   em aberto a tela oferece o cupom;
 * - regras `WindowClosed`, `EventNotEligible`, `NoOpenInstallment` e `NotFound`.
 */

const NOT_ELIGIBLE = 'Esta festa não participa desta promoção.';
const OPEN_INSTALLMENT = socialPostInput({
  name: 'Poste e abata a parcela',
  publicTitle: 'Poste a sua festa e pague menos',
  delivery: 'OpenInstallment',
});

/** A página do cliente, no link do convite. */
async function onClientPage(browser: Browser, url: string, run: (page: Page) => Promise<void>): Promise<void> {
  const page = await openClientPage(browser, url);
  try {
    await run(page);
  } finally {
    await page.context().close();
  }
}

/** O cliente envia o post pelo link do convite. */
async function submitAsClient(invite: PostInvite): Promise<void> {
  const publicApi = await createPublicUploadContext();
  try {
    await apiSubmitPost(publicApi, invite, 'https://www.instagram.com/p/minha-festa', '@minha.festa');
  } finally {
    await publicApi.dispose();
  }
}

test.describe('Fluxo completo 49 — postou, ganhou', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
    await apiSetCompanySubdomain(authApi, uniqueCompanyAddress('post'));
  });

  test('E11 @flow the client sends the link and the print by the public page, the manager approves, and the coupon shows to the client and on the client record', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const clientName = `Marina Post ${uniqueSuffix()}`;
    const { eventId, client } = await setupCompletedParty(authApi, activityId, { client: { name: clientName } });
    const promotionId = await apiCreatePromotion(authApi, socialPostInput());

    // O convite sai da festa realizada.
    await openInviteToPost(authPage, eventId);
    await authPage.getByTestId(`invite-to-post-send-${promotionId}`).click();
    const link = authPage.getByTestId('claim-link-url');
    await expect(link).toContainText('/promotions/claims/');
    const url = (await link.innerText()).trim();
    await expect(authPage.getByTestId('claim-link-message')).toContainText(url);
    const [claim] = await apiListClaims(authApi, { eventId });
    expect(claim).toMatchObject({ status: 'Invited', clientId: client.id });

    await onClientPage(browser, url, async (visitor) => {
      await expect(visitor.getByTestId('public-claim-title')).toHaveText('Poste a sua festa e ganhe', { timeout: 45_000 });
      await expect(visitor.getByTestId('public-claim-how')).toContainText('@suaempresa');
      await expect(visitor.getByTestId('public-claim-how')).toContainText('#festafeliz');
      await expect(visitor.getByTestId('public-claim-caption')).toContainText('#parceria');
      await visitor.getByTestId('social-post-url').fill('https://www.instagram.com/p/minha-festa');
      await visitor.getByTestId('social-post-handle').fill('@minha.festa');
      await visitor.getByTestId('social-post-proof-input').setInputFiles(POST_PROOF);
      await expect(visitor.getByTestId('social-post-proof-name')).toHaveText('print.png');
      await visitor.getByTestId('public-claim-submit').click();
      await expect(visitor.getByTestId('public-claim-Submitted')).toContainText('Recebemos o seu post');

      // A fila do gestor traz o link, o @ e o print, que abre de verdade.
      await openClaims(authPage);
      const card = claimCard(authPage, claim!.id);
      await expect(card).toContainText(clientName);
      await expect(card.getByTestId('claim-post')).toHaveAttribute('href', 'https://www.instagram.com/p/minha-festa');
      await expect(card.getByTestId('claim-handle')).toHaveText('@minha.festa');
      await card.getByTestId('claim-proof').click();
      const proof = authPage.getByTestId('claim-proof-image');
      await expect.poll(() => proof.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
      await authPage.keyboard.press('Escape');
      await expect(proof).toHaveCount(0);

      await card.getByTestId('claim-approve').click();
      await expect(authPage.getByTestId('claim-approve-expires-on')).toHaveValue(tenantDayPlus(365));
      await authPage.getByTestId('claim-approve-submit').click();
      await expect(snack(authPage, 'Participação aprovada.')).toBeVisible();
      await expect(card, 'sai de "Para conferir"').toHaveCount(0);
      const [coupon] = await apiListCoupons(authApi, { promotionId });
      expect(coupon).toMatchObject({ status: 'Active', expiresOn: tenantDayPlus(365) });
      await expect(authPage.getByTestId('coupon-notice-text'), 'abre "Informar ao cliente"').toContainText(coupon!.code);

      await visitor.reload();
      await expect(visitor.getByTestId('public-claim-coupon')).toHaveText(coupon!.code, { timeout: 45_000 });
      await expect(visitor.getByTestId('public-claim-coupon-expiry')).toHaveText(
        `Válido até ${numericEventDate(tenantDayPlus(365))}.`,
      );

      await authPage.goto(`/app/clients/${client.id}`);
      await authPage.getByRole('tab', { name: 'Cupons e indicações', exact: true }).click({ timeout: 45_000 });
      await expect(authPage.getByTestId('client-coupons-panel')).toContainText(coupon!.code);
    });
  });

  test('E12 @flow approving with the discount on the open installment lowers the first one and records it on the financial trail', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId } = await setupCompletedParty(authApi, activityId);
    const promotionId = await apiCreatePromotion(authApi, OPEN_INSTALLMENT);
    const invite = await apiInviteToPost(authApi, promotionId, eventId);
    await submitAsClient(invite);

    await openClaims(authPage);
    await claimCard(authPage, invite.claim.id).getByTestId('claim-approve').click();
    await expect(
      authPage.getByTestId('claim-approve-delivery').getByRole('radio', { name: 'Desconto na parcela em aberto' }),
    ).toBeChecked();
    await expect(authPage.getByTestId('claim-approve-expires-on')).toHaveCount(0);
    await authPage.getByTestId('claim-approve-submit').click();
    await expect(snack(authPage, 'Participação aprovada.')).toBeVisible();

    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByRole('tab', { name: 'Financeiro', exact: true }).click({ timeout: 45_000 });
    const installments = authPage.getByTestId('installments-view-table').locator('tr');
    await expect(installments.filter({ hasText: 'Primeira parcela' })).toContainText('R$ 400,00');
    await expect(installments.filter({ hasText: 'Segunda parcela' })).toContainText('R$ 500,00');
    const trail = authPage.locator('[data-testid^="adjustments-timeline-item-"]');
    await expect(trail).toHaveCount(1);
    await expect(trail).toContainText('Desconto');
    await expect(trail).toContainText('R$ 100,00');
    await expect(trail).toContainText('Promoção: Poste a sua festa e pague menos');
    expect(await apiListCoupons(authApi, { promotionId }), 'na parcela não sai cupom').toHaveLength(0);

    await onClientPage(browser, invite.url, async (visitor) => {
      await expect(visitor.getByTestId('public-claim-result')).toContainText('R$ 100,00', { timeout: 45_000 });
      await expect(visitor.getByTestId('public-claim-coupon')).toHaveCount(0);
    });
  });

  test('E13 @flow who only reads promotions sees the queue without deciding, and nothing of the claim opens with the access of another company', async ({
    authApi,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId } = await setupCompletedParty(authApi, activityId);
    const invite = await apiInviteToPost(authApi, await apiCreatePromotion(authApi, socialPostInput()), eventId);
    await submitAsClient(invite);
    const claimId = invite.claim.id;

    const reader = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, reader, async (page) => {
      await openClaims(page);
      const card = claimCard(page, claimId);
      await expect(card).toContainText('Para conferir');
      await expect(card.getByTestId('claim-proof')).toBeVisible();
      for (const action of ['claim-approve', 'claim-reject', 'claims-register']) {
        await expect(page.getByTestId(action), `${action} não aparece`).toHaveCount(0);
      }
      const approve = await reader.api.post(`/api/promotion-claims/${claimId}/approve`, { data: {} });
      const reject = await reader.api.post(`/api/promotion-claims/${claimId}/reject`, { data: { reason: 'Não' } });
      expect([approve.status(), reject.status()]).toEqual([403, 403]);
    });

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    const publicApi = await createPublicUploadContext();
    try {
      // Uma participação com print na outra empresa, para ter um acesso de verdade dela.
      const catalog = await setupPromotionCatalog(otherApi);
      const otherParty = await setupCompletedParty(otherApi, catalog.activityId);
      const otherInvite = await apiInviteToPost(
        otherApi,
        await apiCreatePromotion(otherApi, socialPostInput()),
        otherParty.eventId,
      );
      await submitAsClient(otherInvite);

      // O gestor da outra empresa não acha a participação.
      expect((await apiListClaims(otherApi)).map((claim) => claim.id)).toEqual([otherInvite.claim.id]);
      const attempts = [
        await otherApi.get(`/api/promotion-claims/${claimId}/proof`),
        await otherApi.post(`/api/promotion-claims/${claimId}/approve`, { data: {} }),
        await otherApi.post(`/api/promotion-claims/${claimId}/reject`, { data: { reason: 'Não' } }),
        await otherApi.post(`/api/promotion-claims/${claimId}/link`),
      ];
      for (const attempt of attempts) {
        expect(attempt.status(), attempt.url()).toBe(404);
        expect(await apiErrorCodes(attempt)).toEqual(['PromotionClaim.NotFound']);
      }

      // O acesso ao print de uma empresa não abre o print da outra.
      const proofPath = async (api: typeof authApi, id: string): Promise<string> => {
        const res = await api.get(`/api/promotion-claims/${id}/proof`);
        await assertOk(res, 'pedir o link do print');
        return (await readJson<{ url: string }>(res)).url;
      };
      const ownProof = await proofPath(authApi, claimId);
      const otherProof = await proofPath(otherApi, otherInvite.claim.id);
      expect((await publicApi.get(new URL(ownProof, 'https://x').pathname)).status(), 'o próprio link abre').toBe(200);
      const crossed = ownProof.replace(postClaimToken(ownProof), postClaimToken(otherProof));
      expect((await publicApi.get(new URL(crossed, 'https://x').pathname)).status(), 'com o acesso da outra').toBe(404);

      // Quem decide a empresa é o link do convite, não o login de quem o abre.
      const read = await otherApi.get(`/api/public/promotion-claims/${postClaimToken(invite.url)}`);
      await assertOk(read, 'abrir o convite com o login de outra empresa');
      expect(await readJson<{ companyName: string }>(read)).toMatchObject({ companyName: tenant.companyName });
    } finally {
      await publicApi.dispose();
      await otherApi.dispose();
    }

    await onClientPage(browser, systemUrl('/promotions/claims/link-inventado'), async (visitor) => {
      await expect(visitor.getByTestId('public-claim-invalid')).toContainText('Link inválido', { timeout: 45_000 });
    });
    expect((await apiListClaims(authApi))[0]).toMatchObject({ id: claimId, status: 'Submitted' });
  });

  test('E45 @flow with the discount on the installment, a party out of the day of the promotion is not invited; with a coupon, it is', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId } = await setupCompletedParty(authApi, activityId, { daysAgo: 2 });
    // A festa foi há 2 dias; as promoções só valem para o dia da semana de ontem.
    const restrictions = { daysOfWeek: [dayOfWeekOf(tenantDayPlus(-1))] };
    const onInstallment = await apiCreatePromotion(authApi, { ...OPEN_INSTALLMENT, restrictions });
    const byCoupon = await apiCreatePromotion(authApi, socialPostInput({ restrictions }));

    await openInviteToPost(authPage, eventId);
    await authPage.getByTestId(`invite-to-post-send-${onInstallment}`).click();
    await expect(authPage.getByTestId('invite-to-post-error')).toHaveText(NOT_ELIGIBLE);
    expect(await apiListClaims(authApi, { eventId })).toHaveLength(0);

    await authPage.getByTestId(`invite-to-post-send-${byCoupon}`).click();
    await expect(authPage.getByTestId('claim-link-url')).toContainText('/promotions/claims/');
    expect(await apiListClaims(authApi, { eventId })).toMatchObject([{ promotionId: byCoupon, status: 'Invited' }]);
  });

  test('E46 @flow a renewed link kills the previous one; after the deadline the page says so and takes no post', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId } = await setupCompletedParty(authApi, activityId);
    const invite = await apiInviteToPost(authApi, await apiCreatePromotion(authApi, socialPostInput()), eventId);

    await openClaims(authPage, 'Convidado');
    await claimCard(authPage, invite.claim.id).getByTestId('claim-renew-link').click();
    await expect(authPage.getByTestId('claim-link-renewed')).toHaveText(
      'Este é um link novo. O link enviado antes deixou de funcionar.',
    );
    const renewed = (await authPage.getByTestId('claim-link-url').innerText()).trim();
    expect(renewed).not.toBe(invite.url);

    await onClientPage(browser, invite.url, async (visitor) => {
      await expect(visitor.getByTestId('public-claim-invalid')).toContainText(
        'Este link não vale mais; peça um novo à empresa.',
        { timeout: 45_000 },
      );
    });

    // O prazo acaba com a página aberta: o envio é recusado, e ela passa a dizer por quê.
    await onClientPage(browser, renewed, async (visitor) => {
      await expect(visitor.getByTestId('public-claim-Open')).toContainText('Como participar', { timeout: 45_000 });
      await visitor.getByTestId('social-post-url').fill('https://www.instagram.com/p/atrasado');
      expirePostInviteDirect(invite.claim.id);
      const refused = visitor.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().includes('/api/public/promotion-claims/'),
      );
      await visitor.getByTestId('public-claim-submit').click();
      const answer = await refused;
      expect(answer.status()).toBe(409);
      expect(await apiErrorCodes(answer)).toEqual(['PromotionClaim.WindowClosed']);
      const closed = visitor.getByTestId('public-claim-Closed');
      await expect(closed).toContainText('Prazo encerrado');
      await expect(visitor.getByTestId('public-claim-closed-text')).toHaveText(
        `O prazo para enviar o post terminou em ${numericEventDate(tenantDayPlus(-1)).slice(0, 5)}.`,
      );
      await visitor.reload();
      await expect(closed).toBeVisible({ timeout: 45_000 });
      await expect(visitor.getByTestId('public-claim-form')).toHaveCount(0);
    });
    const [claim] = await apiListClaims(authApi, { eventId });
    expect(claim, 'o post atrasado não entrou').toMatchObject({ postUrl: null, submittedAt: null });
  });

  test('E47 @flow approving on the installment of a paid party offers the coupon, and "Emitir cupom" approves with it', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId } = await setupCompletedParty(authApi, activityId, { paid: true });
    const promotionId = await apiCreatePromotion(authApi, OPEN_INSTALLMENT);
    const claim = await apiRegisterPost(authApi, promotionId, eventId, 'https://www.instagram.com/p/festa-quitada');

    await openClaims(authPage);
    await claimCard(authPage, claim.id).getByTestId('claim-approve').click();
    const submit = authPage.getByTestId('claim-approve-submit');
    await submit.click();
    const offer = authPage.getByTestId('claim-approve-offer-coupon');
    await expect(offer).toHaveText('A festa não tem parcela em aberto. Emitir cupom para a próxima festa?');
    await authPage.getByTestId('claim-approve-no-coupon').click();
    await expect(authPage.getByTestId('claim-approve-delivery')).toBeVisible();
    expect((await apiListClaims(authApi, { eventId }))[0]!.status, 'o "Não" não aprova').toBe('Submitted');

    await submit.click();
    await expect(offer).toBeVisible();
    await expect(submit).toHaveText('Emitir cupom');
    await submit.click();
    await expect(snack(authPage, 'Participação aprovada.')).toBeVisible();

    const [approved] = await apiListClaims(authApi, { eventId });
    expect(approved).toMatchObject({ status: 'Approved', resultDiscountAmount: null });
    expect((await apiListCoupons(authApi, { promotionId })).map((coupon) => coupon.code)).toEqual([approved!.resultCouponCode]);
    await openClaims(authPage, 'Aprovada');
    await expect(claimCard(authPage, claim.id).getByTestId('claim-review')).toContainText(`Cupom ${approved!.resultCouponCode}`);
    const plan = await apiGetPaymentPlan(authApi, eventId);
    expect(plan!.installments.map((i) => i.expectedAmount), 'as parcelas não mudam').toEqual([500, 500]);
  });

  test('E48 @flow the manager registers by hand a post received elsewhere and refuses it with a reason the client never sees', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const reason = 'O post não marca a empresa';
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId } = await setupCompletedParty(authApi, activityId);
    const promotionId = await apiCreatePromotion(authApi, socialPostInput());
    const invite = await apiInviteToPost(authApi, promotionId, eventId);
    const clientName = `Clara Avulsa ${uniqueSuffix()}`;
    const notInvited = await setupCompletedParty(authApi, activityId, { client: { name: clientName } });

    // Sem convite: o gestor escolhe a promoção e a festa.
    await openClaims(authPage);
    await authPage.getByTestId('claims-register').click();
    await pickRemoteOption(authPage, 'manual-claim-promotion', 'Poste e ganhe cupom', promotionId);
    await pickRemoteOption(authPage, 'manual-claim-event', clientName, notInvited.eventId);
    await authPage.getByTestId('social-post-proof-input').setInputFiles(POST_PROOF);
    await authPage.getByTestId('manual-claim-submit').click();
    await expect(snack(authPage, 'Participação registrada.')).toBeVisible();
    const [byHand] = await apiListClaims(authApi, { eventId: notInvited.eventId });
    expect(byHand).toMatchObject({ status: 'Submitted', hasProof: true });
    await expect(claimCard(authPage, byHand!.id).getByTestId('claim-when')).toContainText('Registrado pela equipe em');

    // Com convite: o registro completa o convite, e o link do cliente segue valendo.
    await openClaims(authPage, 'Convidado');
    await claimCard(authPage, invite.claim.id).getByTestId('claim-register').click();
    await expect(authPage.getByTestId('manual-claim-target')).toContainText('Poste a sua festa e ganhe');
    await authPage.getByTestId('social-post-url').fill('https://www.instagram.com/p/recebido-por-fora');
    await authPage.getByTestId('manual-claim-submit').click();
    await expect(snack(authPage, 'Participação registrada.')).toBeVisible();

    await openClaims(authPage);
    const card = claimCard(authPage, invite.claim.id);
    await expect(card.getByTestId('claim-post')).toHaveAttribute('href', 'https://www.instagram.com/p/recebido-por-fora');
    await card.getByTestId('claim-reject').click();
    await authPage.getByTestId('claim-reject-submit').click();
    await expect(authPage.getByText('Informe o motivo.', { exact: true })).toBeVisible();
    await authPage.getByTestId('claim-reject-reason').fill(reason);
    await authPage.getByTestId('claim-reject-submit').click();
    await expect(snack(authPage, 'Participação não aprovada.')).toBeVisible();
    await openClaims(authPage, 'Não aprovada');
    await expect(claimCard(authPage, invite.claim.id).getByTestId('claim-review')).toContainText(`Motivo: ${reason}`);

    await onClientPage(browser, invite.url, async (visitor) => {
      await expect(visitor.getByTestId('public-claim-Rejected')).toContainText('A sua participação não foi aprovada.', {
        timeout: 45_000,
      });
      await expect(visitor.locator('body')).not.toContainText(reason);
    });
    // Nem na resposta que a página recebe.
    const publicApi = await createPublicUploadContext();
    try {
      const read = await publicApi.get(`/api/public/promotion-claims/${postClaimToken(invite.url)}`);
      await assertOk(read, 'abrir o convite recusado');
      expect(await read.text()).not.toContain('marca a empresa');
    } finally {
      await publicApi.dispose();
    }
  });

  test('E49 @flow when the coupon of the claim is canceled later, the page of the client stops showing the code', async ({
    authApi,
    authPage,
    browser,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId } = await setupCompletedParty(authApi, activityId);
    const invite = await apiInviteToPost(authApi, await apiCreatePromotion(authApi, socialPostInput()), eventId);
    await submitAsClient(invite);
    const { resultCouponCode, resultCouponId } = await apiApproveClaim(authApi, invite.claim.id);

    await onClientPage(browser, invite.url, async (visitor) => {
      await expect(visitor.getByTestId('public-claim-coupon')).toHaveText(resultCouponCode!, { timeout: 45_000 });

      await openCoupons(authPage, resultCouponCode!);
      await openCouponActions(authPage, resultCouponId!);
      await authPage.getByTestId('coupon-cancel').click();
      await authPage.getByTestId('coupon-cancel-reason').fill('Emitido por engano');
      await authPage.getByTestId('coupon-cancel-confirm').click();
      await expect(authPage.getByTestId(`coupon-status-${resultCouponId}`)).toHaveText('Cancelado');

      await visitor.reload();
      await expect(visitor.getByTestId('public-claim-Approved')).toContainText('Participação aprovada', { timeout: 45_000 });
      await expect(visitor.getByTestId('public-claim-result')).toHaveText(
        'Este cupom não está mais disponível. Em caso de dúvida, fale com a empresa.',
      );
      await expect(visitor.locator('body')).not.toContainText(resultCouponCode!);
    });
  });
});
