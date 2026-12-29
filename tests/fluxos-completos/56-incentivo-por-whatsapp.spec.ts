import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateContactIdentity } from '../../helpers/api-entities';
import { apiSetCompanySubdomain, uniqueCompanyAddress } from '../../helpers/company-address';
import { numericEventDate } from '../../helpers/event-date-check';
import {
  connectWithTemplateDirect,
  openPromotionSends,
  postPromotionSend,
  PROMOTION_TEMPLATES,
  receivedTemplateTexts,
  sendToSelected,
} from '../../helpers/promotion-messages';
import {
  apiCreatePromotion,
  promotionInput,
  setupCompletedParty,
  setupPromotionCatalog,
  storedPhoneDirect,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { enableWhatsAppFeaturesDirect, fakeCallsMentioning, toE164Br } from '../../helpers/whatsapp-flow';

/**
 * Fluxo completo: a oferta em lote pelo WhatsApp
 * Diagrama: docs/fluxos/negocio-19.7-incentivo-pelo-whatsapp.mmd
 * Cenário: docs/cenarios-de-teste/19-promocoes/19.7-incentivo-pelo-whatsapp.md (CF-01, CE-06)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E15), §4.3:
 * - quem pediu SAIR e quem recebeu divulgação nos últimos 30 dias ficam de fora, com o
 *   motivo na tela, e o servidor os recusa também quando o pedido os traz;
 * - a mensagem sai com os dados do cliente, o benefício, a validade e o link da empresa.
 */

const STOPPED = 'O cliente pediu para não receber mensagens (SAIR).';
const CAPPED = 'Este contato já recebeu uma mensagem de divulgação nos últimos 30 dias.';
const HOOK = 'Sentimos a sua falta!';

test.describe('Fluxo completo 56 — incentivo por WhatsApp', () => {
  // O add-on antes de qualquer leitura da empresa (cache de entitlements, `tests/CLAUDE.md`).
  test.beforeEach(async ({ authApi, tenant }) => {
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    await apiCompleteOnboarding(authApi);
  });

  test('E15 @flow the batch reaches who can receive it, and who asked to stop or got one in the last 30 days stays out with the reason', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(420_000);
    const address = uniqueCompanyAddress('oferta');
    await apiSetCompanySubdomain(authApi, address);
    const { templateId } = connectWithTemplateDirect(tenant.tenantId, PROMOTION_TEMPLATES.offer);
    const { activityId } = await setupPromotionCatalog(authApi);
    const suffix = uniqueSuffix();
    const party = async (firstName: string) =>
      (await setupCompletedParty(authApi, activityId, { daysAgo: 5, client: { name: `${firstName} Oferta ${suffix}` } })).client;
    const alice = await party('Alice');
    const bruno = await party('Bruno');
    const stopped = await party('Sandra');
    const capped = await party('Tiago');
    await apiCreateContactIdentity(authApi, {
      displayName: `Sandra Oferta ${suffix}`,
      whatsappPhones: [toE164Br(storedPhoneDirect(stopped.id))],
      consentStatus: 'OptOut',
    });
    const validUntil = tenantDayPlus(90);
    const promotionId = await apiCreatePromotion(
      authApi,
      promotionInput({
        name: 'Volte a festejar',
        benefit: { type: 'Percentage', percent: 10 },
        validUntil,
        messageTemplates: [{ purpose: 'Offer', templateId }],
      }),
    );

    // O Tiago recebe uma oferta: é ela que o tira do envio seguinte.
    const since = new Date().toISOString();
    await openPromotionSends(authPage, promotionId, 'Oferecer a promoção');
    await expect(authPage.getByTestId('promotion-send-totals')).toContainText('Podem receber: 3 · Fora do envio: 1');
    await authPage.getByTestId(`promotion-send-client-${capped.id}`).getByRole('checkbox').check();
    await authPage.getByTestId('promotion-send-hook').fill(HOOK);
    await sendToSelected(authPage, 1);
    await expect
      .poll(async () => (await receivedTemplateTexts(capped.id, since, PROMOTION_TEMPLATES.offer)).length, { timeout: 60_000 })
      .toBe(1);

    // O teto conta a mensagem que já saiu da fila: o público relido no clique ainda a traz.
    await openPromotionSends(authPage, promotionId, 'Oferecer a promoção');
    await expect(authPage.getByTestId('promotion-send-totals')).toContainText('Podem receber: 2 · Fora do envio: 2');
    const excluded = authPage.getByTestId('promotion-send-excluded').getByRole('listitem');
    await expect(excluded.filter({ hasText: 'Sandra' })).toContainText(STOPPED);
    await expect(excluded.filter({ hasText: 'Tiago' })).toContainText(CAPPED);
    await expect(excluded.filter({ hasText: 'Tiago' })).toContainText(`Pode receber de novo em ${numericEventDate(tenantDayPlus(30)).slice(0, 5)}.`);
    for (const { id } of [stopped, capped]) {
      await expect(authPage.getByTestId(`promotion-send-client-${id}`), 'quem está fora não pode ser marcado').toHaveCount(0);
    }

    await authPage.getByTestId('promotion-send-select-all').click();
    await authPage.getByTestId('promotion-send-hook').fill(HOOK);
    const preview = authPage.getByTestId('promotion-send-preview');
    await expect(preview).toContainText(/^Oi, (Alice|Bruno)! Sentimos a sua falta! Temos um presente: Desconto de 10%/);
    await expect(preview).toContainText(`Vale até ${numericEventDate(validUntil)}.`);
    await expect(preview).toContainText(address);
    const previewText = (await preview.innerText()).trim();
    const batchId = await sendToSelected(authPage, 2);

    // Cada um recebe uma só, com o próprio nome; a do primeiro é a da prévia.
    const received: string[] = [];
    for (const [client, firstName] of [[alice, 'Alice'], [bruno, 'Bruno']] as const) {
      let texts: string[] = [];
      await expect
        .poll(async () => (texts = await receivedTemplateTexts(client.id, since, PROMOTION_TEMPLATES.offer)).length, { timeout: 60_000 })
        .toBe(1);
      expect(texts[0]).toContain(`Oi, ${firstName}! ${HOOK}`);
      received.push(texts[0]!);
    }
    expect(received, 'a prévia é a mensagem que sai').toContain(previewText);

    // O histórico mostra as duas pessoas do lote como enviadas.
    await expect
      .poll(
        async () => {
          const res = await authApi.get(`/api/promotions/${promotionId}/sends/${batchId}`);
          await assertOk(res, 'GET /api/promotions/{id}/sends/{batchId}');
          return (await readJson<Array<{ status: string }>>(res)).map(({ status }) => status);
        },
        { timeout: 60_000 },
      )
      .toEqual(['Sent', 'Sent']);
    await authPage.getByTestId(`promotion-history-open-${batchId}`).click();
    for (const { id } of [alice, bruno]) {
      await expect(authPage.getByTestId(`promotion-send-person-${id}`)).toContainText('Enviada');
    }

    // A tela não deixa marcar; o servidor também os deixa de fora.
    const refused = await postPromotionSend(authApi, promotionId, {
      purpose: 'Offer',
      segment: 'PastEvent',
      clientIds: [stopped.id, capped.id],
      hookText: HOOK,
    });
    await assertOk(refused, 'POST /api/promotions/{id}/sends');
    const { accepted, skipped } = await readJson<{ accepted: number; skipped: Array<{ clientId: string; reason: string }> }>(refused);
    expect(accepted).toBe(0);
    expect(new Map(skipped.map(({ clientId, reason }) => [clientId, reason]))).toEqual(
      new Map([
        [stopped.id, 'OptOut'],
        [capped.id, 'MarketingCap'],
      ]),
    );
    expect(await fakeCallsMentioning(toE164Br(storedPhoneDirect(stopped.id)), since), 'nada sai para quem pediu SAIR').toHaveLength(0);
    expect(await receivedTemplateTexts(capped.id, since, PROMOTION_TEMPLATES.offer)).toHaveLength(1);
  });
});
