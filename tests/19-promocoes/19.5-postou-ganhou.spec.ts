import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiListNotifications } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator } from '../../helpers/api-event-flow';
import { apiListClientEvents, weeklySeries } from '../../helpers/budget-pricing';
import { processedMessageExistsDirect, seedConnectedWhatsappTenantDirect } from '../../helpers/db-helper';
import {
  answerSurveyAsPromoterDirect,
  apiCreatePerson,
  apiCreatePromotion,
  apiListClaims,
  completeDaysAgoDirect,
  openClaims,
  openInviteToPost,
  postPostInvite,
  setupPromotionCatalog,
  socialPostInput,
} from '../../helpers/promotions';
import { setupConfirmedPortalCollaborator, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { setupAcceptedEvent, withSessionPage } from '../../helpers/setup-flows';
import { enableWhatsAppFeaturesDirect } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 19.5 — Postou, ganhou
 * Diagrama: docs/fluxos/negocio-19.5-postou-ganhou.mmd
 * Cenário: docs/cenarios-de-teste/19-promocoes/19.5-postou-ganhou.md (CE-06)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E89, revisão pós-entrega), §4.1 item 3a: a
 * festa de série fica de fora do convite em toda porta de entrada. Ao lado dela, uma festa
 * avulsa igual prova que cada porta estava aberta.
 */

test.describe('Fluxo 19.5 — Postou, ganhou', () => {
  test('E89 @flow a completed party of a recurring budget is not invited to post: not on the panel, on the Portal, on the WhatsApp audience nor on the promoter notice', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(420_000);
    // Os add-ons antes de qualquer leitura da empresa (cache de entitlements, `tests/CLAUDE.md`).
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    seedConnectedWhatsappTenantDirect(tenant.tenantId);
    await apiCompleteOnboarding(authApi);
    const { activityId } = await setupPromotionCatalog(authApi);
    const suffix = uniqueSuffix();
    const party = async (name: string, eventDate: string, recurring: boolean) => {
      const { id } = await apiCreatePerson(authApi, { name: `${name} ${suffix}` });
      const { eventId } = await setupAcceptedEvent(authApi, {
        clientId: id,
        activityIds: [activityId],
        budget: { eventDate, ...(recurring ? { recurrence: weeklySeries(eventDate, 2) } : {}) },
      });
      return { eventId, client: { id, name: `${name} ${suffix}` } };
    };
    // Em dias diferentes, para a mesma pessoa ser escalada nas duas.
    const series = await party('Seriada', tenantDayPlus(20), true);
    const single = await party('Avulsa', tenantDayPlus(21), false);
    expect(await apiListClientEvents(authApi, series.client.id), 'o aceite criou a série').toHaveLength(2);
    const { collaboratorId, portal } = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, series.eventId);
    await apiAssignCollaborator(authApi, single.eventId, collaboratorId, { isLeader: true });
    await apiConfirmCollaborator(authApi, single.eventId, collaboratorId);
    completeDaysAgoDirect(series.eventId, 1);
    completeDaysAgoDirect(single.eventId, 1);
    const promotionId = await apiCreatePromotion(authApi, socialPostInput());

    // Aviso do promotor: a nota da série entra antes, e a da avulsa prova que a fila andou.
    const ofSeries = answerSurveyAsPromoterDirect(tenant.tenantId, series.eventId, series.client);
    answerSurveyAsPromoterDirect(tenant.tenantId, single.eventId, single.client);
    const notices = async (): Promise<string[]> =>
      (await apiListNotifications(authApi)).filter((n) => n.type === 'PromoterInviteSuggested').map((n) => n.message);
    await expect
      .poll(async () => (await notices()).length > 0 && processedMessageExistsDirect(ofSeries.messageId, 'PromoterInviteHandler'), {
        message: 'as duas notas foram processadas',
        timeout: 120_000,
        intervals: [2_000],
      })
      .toBe(true);
    expect(await notices()).toEqual([expect.stringMatching(/^Convide Avulsa para postar/)]);

    // Painel: a festa avulsa oferece o convite; a de série, não, e a busca do registro à mão não a traz.
    await openInviteToPost(authPage, single.eventId);
    await expect(authPage.getByTestId(`invite-to-post-send-${promotionId}`)).toBeVisible();
    await authPage.goto(`/app/events/${series.eventId}`);
    await expect(authPage.getByTestId('event-detail-title')).toBeVisible({ timeout: 45_000 });
    await expect(authPage.getByTestId('event-detail-more-actions'), 'sem o convite, não sobra ação no menu').toHaveCount(0);
    const refused = await postPostInvite(authApi, promotionId, series.eventId);
    expect(refused.status()).toBe(409);
    expect(await apiErrorCodes(refused)).toEqual(['PromotionClaim.EventNotEligible']);
    await openClaims(authPage);
    await authPage.getByTestId('claims-register').click();
    await authPage.getByTestId('manual-claim-event').fill(suffix);
    await expect(authPage.getByTestId(`manual-claim-event-option-${single.eventId}`)).toBeVisible();
    await expect(authPage.getByTestId(`manual-claim-event-option-${series.eventId}`)).toHaveCount(0);

    // Público do WhatsApp.
    await authPage.goto(`/app/promotions/${promotionId}`);
    await authPage.getByRole('tab', { name: 'Envios', exact: true }).click({ timeout: 45_000 });
    await authPage.getByTestId('promotion-send-purpose').click();
    await authPage.getByRole('option', { name: 'Convidar para postar', exact: true }).click();
    await expect(authPage.getByTestId('promotion-send-segment')).toContainText('Festa realizada nos últimos N dias');
    await expect(authPage.getByTestId(`promotion-send-client-${single.client.id}`)).toBeVisible({ timeout: 30_000 });
    await expect(authPage.getByTestId('promotion-send-totals')).toContainText('Podem receber: 1 · Fora do envio: 0');
    await expect(authPage.getByTestId(`promotion-send-client-${series.client.id}`)).toHaveCount(0);

    // Portal, por último: abrir a festa avulsa já cria o convite dela.
    await withSessionPage(browser, portal, async (page) => {
      await page.goto(`/portal/events/${single.eventId}`);
      await expect(page.getByTestId('portal-event-promotion-title')).toHaveText('Poste a sua festa e ganhe', { timeout: 45_000 });
      const asked = page.waitForResponse((r) => r.url().includes(`/events/${series.eventId}/end-of-party-promotion`));
      await page.goto(`/portal/events/${series.eventId}`);
      expect((await asked).status(), 'nada a mostrar ao responsável').toBe(204);
      await expect(page.getByTestId('portal-event-promotion')).toHaveCount(0);
    });
    expect((await apiListClaims(authApi)).map((claim) => claim.eventId), 'só a avulsa foi convidada').toEqual([single.eventId]);
  });
});
