import { readFileSync } from 'node:fs';
import { APIRequestContext, Locator, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, openPageWithTokens, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { brl, dayOf, lastDayOf, parseCsv, tenantMonth } from '../../helpers/monthly-expenses';
import {
  apiCreatePerson,
  apiCreatePromotion,
  apiInformCoupon,
  apiIssueCoupon,
  apiPromotionSlotsUsed,
  apiRegisterPost,
  PromotionInput,
  promotionInput,
  setupCompletedParty,
  setupPartyWithCoupon,
  setupPromotionCatalog,
  socialPostInput,
} from '../../helpers/promotions';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { loginWithoutPermissions, withSessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo: 18.8 — Resultados das promoções
 * Diagrama: docs/fluxos/negocio-18.8-resultados-das-promocoes.mmd
 * Cenário: docs/cenarios-de-teste/18-promocoes/18.8-resultados-das-promocoes.md
 * (CF-01 a CF-06, CE-02, CE-03)
 *
 * PLANO-PROMOCOES-E-INCENTIVOS (registro e2e E68 a E71 e E84):
 * - §4.4: o mesmo desconto na aba "Resultados", no cartão do mês (Central e Painel) e no
 *   relatório de eventos; cada pendência do cartão abre a lista dos itens contados;
 * - §2.5: a festa cancelada devolve a vaga e sai do desconto, da receita e dos aceitos;
 * - §4.6: canais de mesmo nome e tipo diferente não se somam.
 * O orçamento sem desconto é de R$ 1.000,00 (`setupPromotionCatalog`).
 */

const COLD_LOAD = { timeout: 45_000 };
const MONTH = tenantMonth();
const CODE = 'ANIVERSARIO';

/** Promoção de anúncio com o código público `ANIVERSARIO`; devolve o id da promoção. */
async function setupAdvertised(api: APIRequestContext, overrides: Partial<PromotionInput> = {}): Promise<string> {
  const promotionId = await apiCreatePromotion(api, promotionInput(overrides));
  await apiIssueCoupon(api, promotionId, 'public', { code: CODE, channel: 'Instagram', channelKind: 'Instagram' });
  return promotionId;
}

/** Festa do mês corrente, de um cliente novo, fechada com o cupom. */
async function setupMonthParty(
  api: APIRequestContext,
  activityId: string,
  day: number,
  couponCode = CODE,
  clientName?: string,
): Promise<string> {
  const { id: clientId } = await apiCreatePerson(api, clientName ? { name: clientName } : {});
  return setupPartyWithCoupon(api, { activityId, clientId, couponCode, day: dayOf(MONTH, day) });
}

async function openResults(page: Page, promotionId: string): Promise<void> {
  await page.goto(`/app/promotions/${promotionId}?tab=results`);
  await expect(page.getByTestId('promotion-results')).toBeVisible(COLD_LOAD);
}

/** O número de um quadro da aba "Resultados", pelo rótulo. */
function resultOf(page: Page, group: 'summary' | 'budgets' | 'slots' | 'coupons', label: string): Locator {
  return page
    .getByTestId(`promotion-results-${group}`)
    .locator('div')
    .filter({ has: page.getByText(label, { exact: true }) })
    .locator('dd');
}

async function expectMonthCard(page: Page, route: string, coupons: number, discount: number, revenue: number): Promise<void> {
  await page.goto(route);
  await expect(page.getByTestId('promotions-month-coupons'), route).toHaveText(String(coupons), COLD_LOAD);
  await expect(page.getByTestId('promotions-month-discount'), route).toHaveText(brl(discount));
  await expect(page.getByTestId('promotions-month-revenue'), route).toHaveText(brl(revenue));
}

async function openMonthReport(page: Page): Promise<void> {
  await page.goto(`/app/finance/reports?fromDate=${dayOf(MONTH, 1)}&toDate=${lastDayOf(MONTH)}`);
  await expect(page.getByTestId('reports-page')).toBeVisible(COLD_LOAD);
}

/** "Resultado por canal" da aba "Cupons", que abre no mês corrente. */
async function openChannelResults(page: Page): Promise<Locator> {
  await page.goto('/app/promotions?tab=coupons');
  await page.getByTestId('coupons-channels-toggle').click(COLD_LOAD);
  const table = page.getByTestId('coupon-channel-results').getByTestId('channel-results-table');
  await expect(table).toBeVisible({ timeout: 30_000 });
  return table;
}

test.describe('Fluxo 18.8 — Resultados das promoções', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('E68 @flow the discount of the parties closed with the coupon is the same on the results, on the card of the Center and of the dashboard, and on the events report', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await setupAdvertised(authApi);
    const names = [`Helena ${uniqueSuffix()}`, `Igor ${uniqueSuffix()}`];
    const parties = [
      await setupMonthParty(authApi, activityId, 10, CODE, names[0]),
      await setupMonthParty(authApi, activityId, 15, CODE, names[1]),
    ];

    await openResults(authPage, promotionId);
    await expect(resultOf(authPage, 'summary', 'Desconto concedido em festas aceitas')).toHaveText(brl(200));
    await expect(resultOf(authPage, 'summary', 'Receita das festas aceitas')).toHaveText(brl(1800));
    await expect(resultOf(authPage, 'coupons', 'Festas com cupom')).toHaveText('2');

    await expectMonthCard(authPage, '/app/promotions', 2, 200, 1800);
    await expectMonthCard(authPage, '/app/dashboard', 2, 200, 1800);

    await openMonthReport(authPage);
    for (const eventId of parties) {
      await expect(authPage.getByTestId(`row-promotion-discount-${eventId}`)).toHaveText(brl(100), { timeout: 30_000 });
    }
    await expect(authPage.getByTestId('summary-promotionDiscount')).toHaveText(brl(200));

    const download = authPage.waitForEvent('download');
    await authPage.getByTestId('btn-export-csv').click();
    const [header, ...rows] = parseCsv(readFileSync((await (await download).path())!, 'utf8'));
    const cell = (row: string[], column: string) => row[header!.indexOf(column)];
    expect(rows.map((row) => [cell(row, 'Cliente'), cell(row, 'DescontoPromocao'), cell(row, 'Total')]).sort()).toEqual([
      [names[0], '100,00', '900,00'],
      [names[1], '100,00', '900,00'],
    ]);
  });

  test('E69 @flow canceling the party takes its discount and revenue out of the promotion, of the channel and of the report, returns the slot, and the budget stays as sent', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await setupAdvertised(authApi, { slotsTotal: 20 });
    const kept = await setupMonthParty(authApi, activityId, 10);
    const canceled = await setupMonthParty(authApi, activityId, 15);
    expect(await apiPromotionSlotsUsed(authApi, promotionId)).toBe(2);

    await authPage.goto(`/app/events/${canceled}`);
    await authPage.getByTestId('event-detail-more-actions').click(COLD_LOAD);
    await authPage.getByTestId('event-detail-cancel').click();
    await authPage.getByTestId('cancel-event-reason').fill('A família mudou de cidade');
    await authPage.getByTestId('cancel-event-confirm').click();
    await expect(authPage.getByTestId('event-detail-cancel-reason')).toBeVisible();

    await openResults(authPage, promotionId);
    await expect(resultOf(authPage, 'summary', 'Desconto concedido em festas aceitas')).toHaveText(brl(100));
    await expect(resultOf(authPage, 'summary', 'Receita das festas aceitas')).toHaveText(brl(900));
    await expect(resultOf(authPage, 'budgets', 'Enviados'), 'a proposta saiu').toHaveText('2');
    await expect(resultOf(authPage, 'budgets', 'Aceitos')).toHaveText('1');
    await expect(resultOf(authPage, 'slots', 'Ocupadas')).toHaveText('1 de 20');
    await expect(resultOf(authPage, 'slots', 'Devolvidas')).toHaveText('1');

    const instagram = (await openChannelResults(authPage)).getByRole('row').filter({ hasText: 'Instagram' });
    await expect(instagram.getByRole('cell')).toHaveText(['Instagram', 'Instagram', '1', '1', '1', brl(100), brl(900)]);

    await openMonthReport(authPage);
    await expect(authPage.getByTestId(`row-promotion-discount-${kept}`)).toHaveText(brl(100), { timeout: 30_000 });
    await expect(authPage.getByTestId(`row-promotion-discount-${canceled}`)).toHaveText('–');
    await expect(authPage.getByTestId('summary-promotionDiscount')).toHaveText(brl(100));
  });

  test('E70 @flow without promotions.read the dashboard has no card and the Center is closed; the promotion of another company does not exist and the numbers do not mix', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await setupAdvertised(authApi);
    await setupMonthParty(authApi, activityId, 10);

    const restricted = await loginWithoutPermissions(tenant.tenantId, ['promotions.read', 'promotions.manage']);
    await withSessionPage(browser, restricted, async (page) => {
      const promotionRequests: string[] = [];
      page.on('request', (request) => {
        if (request.url().includes('/api/promotions')) promotionRequests.push(request.url());
      });
      await page.goto('/app/dashboard');
      await expect(page.getByTestId('dashboard')).toBeVisible(COLD_LOAD);
      await page.waitForLoadState('networkidle');
      await expect(page.getByTestId('promotions-month-card')).toHaveCount(0);
      expect(promotionRequests, 'o Painel nem pede os números').toEqual([]);

      await page.goto('/app/promotions');
      await expect(page.getByTestId('not-authorized-icon')).toBeVisible(COLD_LOAD);
      await expect(page.getByText('Você não tem permissão para acessar esta área.')).toBeVisible();
      for (const url of ['/api/promotions/results', `/api/promotions/${promotionId}/results`, '/api/coupons/results']) {
        expect((await restricted.api.get(url)).status(), url).toBe(403);
      }
    });

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    const otherPage = await openPageWithTokens(browser, other);
    try {
      await apiCompleteOnboarding(otherApi);
      const catalog = await setupPromotionCatalog(otherApi);
      await setupAdvertised(otherApi, { benefit: { type: 'FixedAmount', amount: 150 } });
      await setupMonthParty(otherApi, catalog.activityId, 10);
      await expectMonthCard(otherPage, '/app/promotions', 1, 150, 850);
      await otherPage.goto(`/app/promotions/${promotionId}?tab=results`);
      await expect(otherPage.getByTestId('promotion-detail-error')).toContainText('Promoção não encontrada.', COLD_LOAD);
      const foreign = await otherApi.get(`/api/promotions/${promotionId}/results`);
      expect(foreign.status()).toBe(404);
      expect(await apiErrorCodes(foreign)).toEqual(['Promotion.NotFound']);
    } finally {
      await otherPage.context().close();
      await otherApi.dispose();
    }
    await expectMonthCard(authPage, '/app/promotions', 1, 100, 900);
  });

  test('E71 @flow each pending item of the card opens the list with the same number of items', async ({ authApi, authPage }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    // Uma quantidade por pendência: 2 participações, 4 não informados, 1 perto de vencer, 3 festas.
    const postId = await apiCreatePromotion(authApi, socialPostInput());
    for (const withPost of [true, true, false]) {
      const { eventId } = await setupCompletedParty(authApi, activityId, { daysAgo: 10 });
      if (withPost) await apiRegisterPost(authApi, postId, eventId, `https://www.instagram.com/p/${uniqueSuffix()}`);
    }
    const thanksId = await apiCreatePromotion(authApi, promotionInput({ name: 'Cupom de agradecimento', kind: 'Manual' }));
    const issue = async (days: number) =>
      apiIssueCoupon(authApi, thanksId, 'personal', {
        clientId: (await apiCreatePerson(authApi)).id,
        expiresOn: tenantDayPlus(days),
      });
    for (let i = 0; i < 4; i++) await issue(60);
    await apiInformCoupon(authApi, await issue(10));
    const returnId = await apiCreatePromotion(
      authApi,
      promotionInput({
        name: 'Cupom de retorno',
        kind: 'PostEventReturn',
        rule: { issueAfterDays: 10, autoIssue: false },
        validFrom: tenantDayPlus(-60),
      }),
    );

    const pending = [
      { id: 'claims', text: '2 participações para conferir', items: authPage.getByTestId('claim-status'), count: 2 },
      { id: 'coupons', text: '4 cupons ainda não informados ao cliente', items: authPage.getByTestId(/^coupon-status-/), count: 4 },
      { id: 'expiring', text: '1 cupom já informado vence em até 15 dias', items: authPage.getByTestId(/^coupon-status-/), count: 1 },
      {
        id: 'eligible',
        text: '3 festas com direito ao cupom do "Volte sempre"',
        items: authPage.getByTestId(/^eligible-events-client-/),
        count: 3,
      },
    ];
    for (const route of ['/app/promotions', '/app/dashboard']) {
      for (const { id, text, items, count } of pending) {
        await authPage.goto(route);
        const link = authPage.getByTestId(`promotions-month-pending-${id}`);
        await expect(link, route).toHaveText(text, COLD_LOAD);
        await link.click();
        if (id === 'eligible') await authPage.getByTestId(`promotions-open-${returnId}`).click({ timeout: 30_000 });
        await expect(items, `${text}, de ${route}`).toHaveCount(count, { timeout: 30_000 });
      }
    }
  });

  test('E84 @flow the codes of a partner and of an influencer with the same name close parties, and the result by channel keeps them apart', async ({
    authApi,
    authPage,
  }) => {
    const { activityId } = await setupPromotionCatalog(authApi);
    const promotionId = await apiCreatePromotion(authApi, promotionInput());
    await apiIssueCoupon(authApi, promotionId, 'public', {
      code: 'ALEGRIABUFFET',
      channel: 'Alegria',
      channelKind: 'Partner',
      channelContact: '(11) 98888-7777',
    });
    await apiIssueCoupon(authApi, promotionId, 'public', { code: 'ALEGRIAPERFIL', channel: 'alegria', channelKind: 'Influencer' });
    await setupMonthParty(authApi, activityId, 10, 'ALEGRIABUFFET');
    await setupMonthParty(authApi, activityId, 12, 'ALEGRIABUFFET');
    await setupMonthParty(authApi, activityId, 15, 'ALEGRIAPERFIL');

    const expectApart = async (table: Locator, where: string) => {
      const row = (kind: string) => table.getByRole('row').filter({ hasText: kind }).getByRole('cell');
      await expect(row('Parceiro'), where).toHaveText(['Alegria', 'Parceiro', '1', '2', '2', brl(200), brl(1800)]);
      await expect(row('Influenciador'), where).toHaveText(['alegria', 'Influenciador', '1', '1', '1', brl(100), brl(900)]);
    };
    await openResults(authPage, promotionId);
    await expectApart(authPage.getByTestId('channel-results-table'), 'na aba "Resultados"');
    await expectApart(await openChannelResults(authPage), 'na aba "Cupons"');
  });
});
