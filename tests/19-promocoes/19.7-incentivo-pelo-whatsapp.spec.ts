import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, openPageWithTokens, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiListNotifications, apiSetAiFeature } from '../../helpers/api-entities';
import { apiSetCompanySubdomain, uniqueCompanyAddress } from '../../helpers/company-address';
import {
  enableFeatureFlagDirect,
  execSql,
  seedApprovedWhatsAppTemplateDirect,
  seedConnectedWhatsappTenantDirect,
} from '../../helpers/db-helper';
import { numericEventDate } from '../../helpers/event-date-check';
import {
  connectWithTemplateDirect,
  openPromotionSends,
  postPromotionSend,
  PROMOTION_TEMPLATES,
  receivedTemplateTexts,
  seedNegativeFeedbackDirect,
  sendToSelected,
} from '../../helpers/promotion-messages';
import {
  apiCreatePerson,
  apiCreatePromotion,
  apiGetCoupon,
  apiIssueCoupon,
  apiListCoupons,
  IssuedCoupon,
  openCoupons,
  openNotice,
  pickRemoteOption,
  promotionInput,
  setupCompletedParty,
  setupPromotionCatalog,
  showInformedCoupons,
  socialPostInput,
  storedPhoneDirect,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { loginWithoutPermissions, suggestedBirthdayCampaign, withSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import {
  apiConversationIdByPhone,
  enableWhatsAppFeaturesDirect,
  fakeMessagesTo,
  fakeTextsTo,
  receiveInbound,
  toE164Br,
  uid,
} from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 19.7 — Incentivo pelo WhatsApp
 * Diagrama: docs/fluxos/negocio-19.7-incentivo-pelo-whatsapp.mmd
 * Cenário: docs/cenarios-de-teste/19-promocoes/19.7-incentivo-pelo-whatsapp.md
 * (CF-02 a CF-06, CE-08, CE-09, CE-10)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E61 a E64 e E91), §4.3 e "Revisão pós-entrega":
 * - entrega do cupom pelo modelo: o aceite do WhatsApp vira o informe, com a validade da mensagem;
 * - nota 9 ou 10 cria o aviso, e a conversa abre com o convite na caixa, sem enviar;
 * - a "Festa de novo" emite um cupom por campanha, fora do limite por cliente da promoção; o
 *   retorno negativo dá um cupom só;
 * - enviar pede `whatsapp.send`, e a aba pede o add-on do WhatsApp.
 */

const BIRTHDAY_ROUTE = '/app/ai/birthday-campaigns';
const CLIENT_COUPONS_TAB = 'Cupons e indicações';

/** O canal, a promoção de R$ 100,00 e a "Festa de novo" configurada com ela; devolve o id da promoção. */
async function setupBirthdayCoupons(api: APIRequestContext, tenantId: string): Promise<string> {
  const { templateId } = connectWithTemplateDirect(tenantId, PROMOTION_TEMPLATES.birthday);
  const promotionId = await apiCreatePromotion(api, promotionInput({ name: 'Aniversário com cupom', kind: 'Manual' }));
  await apiSetAiFeature(
    api,
    'ai_birthday_campaigns',
    true,
    JSON.stringify({ templateId, messageVariableKey: 'mensagem', leadDays: 75, promotionId }),
  );
  return promotionId;
}

interface Child {
  name: string;
  age: number;
}

function birthdayText(child: Child, coupon: IssuedCoupon): string {
  return `Oi! ${child.name} vai fazer ${child.age} anos. Que tal repetir a festa? Use o cupom ${coupon.code} até ${numericEventDate(coupon.expiresOn)}.`;
}

async function seedBirthday(api: APIRequestContext, tenantId: string, clientId: string, child: Child): Promise<string> {
  const { campaignId } = await suggestedBirthdayCampaign(api, {
    tenantId,
    clientId,
    child: child.name,
    ageTurning: child.age,
    messageText: 'Que tal repetir a festa?',
  });
  return campaignId;
}

async function openClientCoupons(page: Page, clientId: string): Promise<void> {
  await page.goto(`/app/clients/${clientId}`);
  await page.getByRole('tab', { name: CLIENT_COUPONS_TAB, exact: true }).click({ timeout: 45_000 });
}

test.describe('Fluxo 19.7 — Incentivo pelo WhatsApp', () => {
  test.describe.configure({ timeout: 300_000 });

  // Os add-ons antes de qualquer leitura da empresa (cache de entitlements, `tests/CLAUDE.md`).
  test.beforeEach(async ({ authApi, tenant }) => {
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_ai');
    await apiCompleteOnboarding(authApi);
  });

  test('E61 @flow the coupons nobody told about go out by the template with code and expiry, and the notice is recorded as "Modelo do WhatsApp"', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { templateId } = connectWithTemplateDirect(tenant.tenantId, PROMOTION_TEMPLATES.delivery);
    const promotionId = await apiCreatePromotion(
      authApi,
      promotionInput({ name: 'Cupom de agradecimento', kind: 'Manual', messageTemplates: [{ purpose: 'CouponDelivery', templateId }] }),
    );
    const suffix = uniqueSuffix();
    const issued: Array<{ clientId: string; firstName: string; coupon: IssuedCoupon }> = [];
    for (const [firstName, days] of [['Clara', 60], ['Davi', 45]] as const) {
      const { id: clientId } = await apiCreatePerson(authApi, { name: `${firstName} Cupom ${suffix}` });
      const coupon = await apiIssueCoupon(authApi, promotionId, 'personal', { clientId, expiresOn: tenantDayPlus(days) });
      issued.push({ clientId, firstName, coupon });
    }

    const since = new Date().toISOString();
    await openPromotionSends(authPage, promotionId, 'Entregar o cupom');
    for (const { clientId, coupon } of issued) {
      await expect(authPage.getByTestId(`promotion-send-client-${clientId}`)).toContainText(
        `cupom ${coupon.code} até ${numericEventDate(coupon.expiresOn)}`,
      );
    }
    await authPage.getByTestId('promotion-send-select-all').click();
    await sendToSelected(authPage, 2);

    for (const { clientId, firstName, coupon } of issued) {
      await expect
        .poll(() => receivedTemplateTexts(clientId, since, PROMOTION_TEMPLATES.delivery), { timeout: 60_000 })
        .toEqual([
          expect.stringMatching(
            new RegExp(`^Oi, ${firstName}! .*Desconto de R\\$\\s100\\. .*${coupon.code} até ${numericEventDate(coupon.expiresOn)}\\.$`),
          ),
        ]);
      await expect
        .poll(async () => (await apiGetCoupon(authApi, coupon.code)).informedExpiresOn, { timeout: 60_000 })
        .toBe(coupon.expiresOn);
      await openCoupons(authPage, coupon.code);
      await showInformedCoupons(authPage);
      await expect(authPage.getByTestId(`coupon-informed-${coupon.id}`)).toHaveText(numericEventDate(coupon.expiresOn));
      await expect(authPage.getByTestId(`coupon-notice-${coupon.id}`)).toContainText('Modelo do WhatsApp');
    }
    expect(await apiListCoupons(authApi, { promotionId, informed: 'no' }), 'ninguém ficou sem aviso').toHaveLength(0);
  });

  test('E62 @flow a 10 on the survey by WhatsApp warns the manager, and the conversation opens with the invite in the box, not sent', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    // De utilidade: a pesquisa não gasta o teto de divulgação.
    const surveyTemplateId = seedApprovedWhatsAppTemplateDirect({
      name: `pesquisa_${uid()}`,
      body: 'Oi, {{1}}! De 0 a 10, quanto você recomenda a {{2}}?',
      variables: ['1', '2'],
    });
    const { phoneNumberId } = seedConnectedWhatsappTenantDirect(tenant.tenantId, [surveyTemplateId]);
    await apiSetAiFeature(authApi, 'ai_voice_of_client', true, JSON.stringify({ surveyTemplateId }));
    const { activityId } = await setupPromotionCatalog(authApi);
    const { eventId, client } = await setupCompletedParty(authApi, activityId, {
      client: { name: `Marina Nota ${uniqueSuffix()}` },
    });
    await apiCreatePromotion(authApi, socialPostInput());
    const phone = toE164Br(storedPhoneDirect(client.id));

    const since = new Date().toISOString();
    await assertOk(await authApi.post('/api/ai/voice-of-client/surveys', { data: { eventId } }), 'enviar a pesquisa');
    await expect.poll(async () => (await fakeMessagesTo(phone, since)).length, { timeout: 60_000 }).toBe(1);
    await receiveInbound(phoneNumberId, phone, '10');

    await expect
      .poll(async () => (await apiListNotifications(authApi)).filter((n) => n.type === 'PromoterInviteSuggested').length, {
        timeout: 60_000,
      })
      .toBe(1);
    await authPage.goto('/app/promotions');
    await openNotice(authPage, 'Convide Marina para postar — conversa aberta até');
    await authPage.waitForURL(new RegExp(`/app/conversations/${await apiConversationIdByPhone(authApi, phone)}`));
    const box = authPage.getByTestId('composer-text');
    await expect(box).toHaveValue(/Marina.*@suaempresa.*R\$\s100\./, { timeout: 45_000 });
    const invite = await box.inputValue();
    expect(await fakeTextsTo(phone, since), 'o convite só está na caixa').not.toContain(invite);

    await authPage.getByTestId('composer-send').click();
    await expect.poll(() => fakeTextsTo(phone, since), { timeout: 60_000 }).toContain(invite);
  });

  test('E63 @flow the approved birthday campaign issues the coupon and sends code and expiry; the negative feedback gives one coupon only, also with two clicks', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { tenantId } = tenant;
    const birthdayPromotionId = await setupBirthdayCoupons(authApi, tenantId);
    const parent = await apiCreatePerson(authApi, { name: `Paula Aniversário ${uniqueSuffix()}` });
    const lia: Child = { name: 'Lia', age: 6 };
    const campaignId = await seedBirthday(authApi, tenantId, parent.id, lia);

    const since = new Date().toISOString();
    await authPage.goto(BIRTHDAY_ROUTE);
    await authPage.getByTestId(`birthday-approve-${campaignId}`).click({ timeout: 45_000 });
    await expect(authPage.getByTestId('birthday-resolved')).toContainText('Lia', { timeout: 30_000 });
    const birthdayCoupons = await apiListCoupons(authApi, { promotionId: birthdayPromotionId });
    expect(birthdayCoupons).toHaveLength(1);
    await expect
      .poll(() => receivedTemplateTexts(parent.id, since, PROMOTION_TEMPLATES.birthday), { timeout: 60_000 })
      .toEqual([birthdayText(lia, birthdayCoupons[0]!)]);
    await openClientCoupons(authPage, parent.id);
    await expect(authPage.getByTestId('client-coupons-panel')).toContainText(birthdayCoupons[0]!.code);

    // O retorno negativo: dois cliques, e depois a emissão repetida no mesmo retorno.
    await apiSetAiFeature(authApi, 'ai_voice_of_client', true);
    const sorryId = await apiCreatePromotion(
      authApi,
      promotionInput({ name: 'Pedido de desculpas', kind: 'Manual', benefit: { type: 'FixedAmount', amount: 150 } }),
    );
    const [first, second] = [await apiCreatePerson(authApi), await apiCreatePerson(authApi)];
    const feedbackId = seedNegativeFeedbackDirect(tenantId, first.id);
    const secondFeedbackId = seedNegativeFeedbackDirect(tenantId, second.id);
    const expiresOn = tenantDayPlus(60);

    await authPage.goto('/app/ai/voice-of-client');
    await authPage.getByTestId('voc-tab-feedbacks').click({ timeout: 45_000 });
    const codes: string[] = [];
    for (const issue of ['com dois cliques', 'de novo'] as const) {
      await authPage.getByTestId(`voc-issue-coupon-${feedbackId}`).click();
      await pickRemoteOption(authPage, 'coupon-issue-promotion', 'Pedido de desculpas', sorryId);
      await authPage.getByTestId('coupon-issue-expires-on').fill(expiresOn);
      const submit = authPage.getByTestId('coupon-issue-submit');
      await (issue === 'com dois cliques' ? submit.dblclick() : submit.click());
      const notice = authPage.getByTestId('coupon-notice-text');
      await expect(notice).toBeVisible({ timeout: 30_000 });
      const coupons = await apiListCoupons(authApi, { promotionId: sorryId });
      expect(coupons, `um cupom só, ${issue}`).toHaveLength(1);
      expect(coupons[0]).toMatchObject({ expiresOn, status: 'Active' });
      await expect(notice).toContainText(coupons[0]!.code);
      codes.push(coupons[0]!.code);
      await authPage.getByTestId('coupon-notice-close').click();
      await expect(notice).toHaveCount(0);
    }
    expect(codes[1], 'o mesmo cupom').toBe(codes[0]);

    // Dois pedidos ao mesmo tempo no outro retorno: um cupom só.
    const issueForSecond = () =>
      authApi.post(`/api/ai/voice-of-client/feedbacks/${secondFeedbackId}/coupon`, { data: { promotionId: sorryId, expiresOn } });
    const answers = await Promise.all([issueForSecond(), issueForSecond()]);
    expect(answers.some((answer) => answer.ok()), 'pelo menos um sai').toBe(true);
    for (const answer of answers) {
      if (!answer.ok()) expect(await apiErrorCodes(answer)).toEqual(['ClientFeedback.PromotionBusy']);
    }
    expect(await apiListCoupons(authApi, { promotionId: sorryId }), 'um por retorno').toHaveLength(2);
  });

  test('E64 @flow without whatsapp.send there is only the history, without the add-on there is the invitation to hire it, and the promotion of another company does not exist', async ({
    authApi,
    browser,
    tenant,
  }) => {
    await apiSetCompanySubdomain(authApi, uniqueCompanyAddress('envio'));
    const { templateId } = connectWithTemplateDirect(tenant.tenantId, PROMOTION_TEMPLATES.offer);
    const { activityId } = await setupPromotionCatalog(authApi);
    const { client } = await setupCompletedParty(authApi, activityId, { daysAgo: 5 });
    const promotionId = await apiCreatePromotion(
      authApi,
      promotionInput({ validUntil: tenantDayPlus(90), messageTemplates: [{ purpose: 'Offer', templateId }] }),
    );
    const send = { purpose: 'Offer', segment: 'PastEvent', clientIds: [client.id], hookText: 'Sentimos a sua falta!' };
    const sent = await postPromotionSend(authApi, promotionId, send);
    await assertOk(sent, 'enviar a oferta');
    const { batchId, accepted } = await readJson<{ batchId: string; accepted: number }>(sent);
    expect(accepted).toBe(1);
    const audienceUrl = `/api/promotions/${promotionId}/audience?purpose=Offer&segment=PastEvent&days=30`;

    const reader = await loginWithoutPermissions(tenant.tenantId, ['whatsapp.send']);
    await withSessionPage(browser, reader, async (page) => {
      await page.goto(`/app/promotions/${promotionId}?tab=sends`);
      await expect(page.getByTestId(`promotion-history-row-${batchId}`)).toBeVisible({ timeout: 45_000 });
      await expect(page.getByTestId('promotion-send-compose')).toHaveCount(0);
      expect((await reader.api.get(audienceUrl)).status()).toBe(403);
      expect((await postPromotionSend(reader.api, promotionId, send)).status()).toBe(403);
    });

    // Sem o add-on: a promoção é dela, e a aba convida a contratar.
    const withoutAddon = await signupNewTenant();
    const withoutAddonApi = await createBearerApiContext(withoutAddon.accessToken);
    const withoutAddonPage = await openPageWithTokens(browser, withoutAddon);
    try {
      await apiCompleteOnboarding(withoutAddonApi);
      const ownId = await apiCreatePromotion(withoutAddonApi, promotionInput());
      await withoutAddonPage.goto(`/app/promotions/${ownId}?tab=sends`);
      const block = withoutAddonPage.getByTestId('upgrade-block-panel-feature_whatsapp');
      await expect(block).toContainText('WhatsApp não está disponível', { timeout: 45_000 });
      await expect(block).toContainText('Contrate o add-on WhatsApp para enviar as promoções aos clientes.');
      await expect(withoutAddonPage.getByTestId('promotion-send-compose')).toHaveCount(0);
      await expect(withoutAddonPage.getByTestId('promotion-send-history')).toHaveCount(0);
      const blocked = await withoutAddonApi.get(`/api/promotions/${ownId}/sends`);
      expect(blocked.status()).toBe(403);
      expect(await apiErrorCodes(blocked)).toEqual(['Entitlement.NotIncludedInPlan']);
    } finally {
      await withoutAddonPage.context().close();
      await withoutAddonApi.dispose();
    }

    // Com o add-on, a promoção alheia é inexistente.
    const other = await signupNewTenant();
    enableWhatsAppFeaturesDirect(other.tenantId);
    const otherApi = await createBearerApiContext(other.accessToken);
    const otherPage = await openPageWithTokens(browser, other);
    try {
      await apiCompleteOnboarding(otherApi);
      for (const answer of [
        await otherApi.get(audienceUrl),
        await otherApi.get(`/api/promotions/${promotionId}/sends`),
        await otherApi.get(`/api/promotions/${promotionId}/sends/${batchId}`),
        await postPromotionSend(otherApi, promotionId, send),
      ]) {
        expect(answer.status(), answer.url()).toBe(404);
        expect(await apiErrorCodes(answer)).toEqual(['Promotion.NotFound']);
      }
      await otherPage.goto(`/app/promotions/${promotionId}?tab=sends`);
      await expect(otherPage.getByTestId('promotion-detail-error')).toContainText('Promoção não encontrada.', { timeout: 45_000 });
    } finally {
      await otherPage.context().close();
      await otherApi.dispose();
    }
  });

  test('E91 @flow the campaign of the second child issues its own coupon with the one of the first already approved in the year', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    const { tenantId } = tenant;
    // Um uso por cliente (o padrão do `promotionInput`): é o limite que o segundo filho não gasta.
    const promotionId = await setupBirthdayCoupons(authApi, tenantId);
    const parent = await apiCreatePerson(authApi, { name: `Rita Dois Filhos ${uniqueSuffix()}` });
    const [theo, nina]: [Child, Child] = [{ name: 'Theo', age: 6 }, { name: 'Nina', age: 9 }];
    const first = await seedBirthday(authApi, tenantId, parent.id, theo);
    const second = await seedBirthday(authApi, tenantId, parent.id, nina);

    const since = new Date().toISOString();
    await authPage.goto(BIRTHDAY_ROUTE);
    await authPage.getByTestId(`birthday-approve-${first}`).click({ timeout: 45_000 });
    await expect(authPage.getByTestId('birthday-resolved')).toContainText('Theo', { timeout: 30_000 });
    const [firstCoupon] = await apiListCoupons(authApi, { promotionId });
    await expect
      .poll(() => receivedTemplateTexts(parent.id, since, PROMOTION_TEMPLATES.birthday), { timeout: 60_000 })
      .toEqual([birthdayText(theo, firstCoupon!)]);

    // Menos de 30 dias depois: recusada pelo teto de divulgação, com a data em que libera.
    await authPage.getByTestId(`birthday-approve-${second}`).click();
    await expect(snack(authPage, `a partir de ${numericEventDate(tenantDayPlus(30))}`)).toBeVisible();
    await expect(authPage.getByTestId(`birthday-approve-${second}`)).toBeVisible();

    // A primeira mensagem saiu há mais de 30 dias.
    execSql(`UPDATE "OutboundDispatches" SET "CreatedAt" = "CreatedAt" - interval '31 days' WHERE "TenantId" = '${tenantId}';`);
    await authPage.goto(BIRTHDAY_ROUTE);
    await authPage.getByTestId(`birthday-approve-${second}`).click({ timeout: 45_000 });
    await expect(authPage.getByTestId('birthday-resolved')).toHaveCount(2, { timeout: 30_000 });

    const coupons = await apiListCoupons(authApi, { promotionId });
    expect(coupons, 'um cupom para cada filho').toHaveLength(2);
    const secondCoupon = coupons.find(({ id }) => id !== firstCoupon!.id)!;
    await expect
      .poll(() => receivedTemplateTexts(parent.id, since, PROMOTION_TEMPLATES.birthday), { timeout: 60_000 })
      .toContain(birthdayText(nina, secondCoupon));
    await openClientCoupons(authPage, parent.id);
    for (const { code } of coupons) await expect(authPage.getByTestId('client-coupons-panel')).toContainText(code);
  });
});
