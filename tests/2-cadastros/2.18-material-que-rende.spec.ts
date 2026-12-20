import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateProduct } from '../../helpers/api-entities';
import { openActivityPrice, partyTerm, pickRemoteOption } from '../../helpers/catalog-pricing';
import { apiGetMaterialLines } from '../../helpers/material-margin';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { setupAcceptedEvent } from '../../helpers/setup-flows';

/**
 * Fluxo: 2.18 — Material que rende
 * Diagrama: docs/fluxos/negocio-2.18-material-que-rende.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §3 itens 7 a 11 (PC-A): E20.
 */

const YIELD = 60;

/** Pote de tinta de R$ 30,00, com a perda pedida. */
function createPaintPot(api: APIRequestContext, suffix: string, wastePercent = 0) {
  return apiCreateProduct(api, { name: `Tinta facial ${suffix}`, unit: 'pote', unitCost: 30, wastePercent });
}

/** Festa aceita de 20 crianças com uma atividade cujo pote rende 60. */
async function setupPaintParty(api: APIRequestContext) {
  const suffix = uniqueSuffix();
  const paint = await createPaintPot(api, suffix);
  const activity = await apiCreateActivity(api, {
    name: `Pintura de rosto ${suffix}`,
    status: 'Active',
    activityProducts: [{ productId: paint.id, qtyPerChild: 0, childrenPerUnit: YIELD, isChecklistOnly: false }],
  });
  const { eventId } = await setupAcceptedEvent(api, { activityIds: [activity.id], budget: { childrenCount: 20 } });
  const line = (await apiGetMaterialLines(api, eventId)).find((l) => l.productId === paint.id);
  expect(line, 'a tinta está na lista de material da festa').toBeDefined();
  return { eventId, line: line! };
}

async function expectYieldRow(page: Page, prefix: 'activity-form-product' | 'product-form-activity'): Promise<void> {
  await expect(page.getByTestId(`${prefix}-usageMode-0`)).toContainText('1 pote rende');
  await expect(page.getByTestId(`${prefix}-childrenPerUnit-0`)).toHaveValue(String(YIELD));
}

test.describe('Fluxo 2.18 — Material que rende', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E20 — §3 itens 7, 9 e 10; cenário 2.18, CF-01 e CF-02.
  test('@crud pote que rende 60 custa R$ 0,50 por criança e o rendimento sobrevive ao salvar pelo produto', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const paint = await createPaintPot(authApi, suffix);
    const activity = await apiCreateActivity(authApi, { name: `Pintura de rosto ${suffix}`, status: 'Active' });

    await openActivityPrice(authPage, activity.id);
    await authPage.getByTestId('activity-form-product-add').click();
    await pickRemoteOption(authPage, 'activity-form-product-input-0', paint.name, paint.id);
    await authPage.getByTestId('activity-form-product-usageMode-0').click();
    await authPage.getByRole('option', { name: '1 pote rende', exact: true }).click();
    await authPage.getByTestId('activity-form-product-childrenPerUnit-0').fill(String(YIELD));

    const cardLine = authPage.getByTestId(`activity-price-card-line-${paint.id}`);
    await expect(cardLine).toContainText('rende 60 crianças');
    await expect(cardLine).toContainText(/R\$\s0,50/);
    await authPage.getByTestId('activity-form-open-pricing').click();
    await expect(authPage.getByTestId(`activity-pricing-yield-${paint.id}`)).toHaveText('rende 60 crianças');
    await expect(authPage.getByTestId(`activity-pricing-line-${paint.id}`).locator('td').last()).toHaveText('R$ 0,50');
    await authPage.getByTestId('activity-pricing-cancel').click();
    await expect(authPage.getByTestId('activity-pricing-cancel')).toHaveCount(0);

    await authPage.getByTestId('activity-form-save').click();
    await authPage.waitForURL(/\/app\/activities\/list(\?|$)/);

    // Pelo produto: a linha abre na mesma forma, e salvar sem mexer não a apaga.
    await authPage.goto(`/app/products/${paint.id}`);
    await expectYieldRow(authPage, 'product-form-activity');
    await authPage.getByTestId('product-form-save').click();
    await authPage.waitForURL(/\/app\/products\/list(\?|$)/);

    await openActivityPrice(authPage, activity.id);
    await expectYieldRow(authPage, 'activity-form-product');
  });

  // E20 — §3 regra 10 e §2.2 (revisão final, 2026-12-20): a perda entra no
  // rendimento, e o material por criança só vai a centavos no total da festa.
  // 0,016667 x 1,15 x R$ 30,00 = R$ 0,5750115; em 20 crianças, R$ 11,50 (e não 20 x 0,58).
  test('@flow pote com 15% de perda mostra o rendimento de 52 e o total da festa sem arredondar por criança', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const paint = await createPaintPot(authApi, suffix, 15);
    const activity = await apiCreateActivity(authApi, {
      name: `Pintura de rosto ${suffix}`,
      status: 'Active',
      activityProducts: [{ productId: paint.id, qtyPerChild: 0, childrenPerUnit: YIELD, isChecklistOnly: false }],
    });

    await openActivityPrice(authPage, activity.id);
    await expect(authPage.getByTestId('activity-form-product-waste-0')).toHaveText('A perda de 15% do produto é somada.');
    await expect(authPage.getByTestId('activity-price-card-material')).toHaveText('R$ 0,58');
    await expect(partyTerm(authPage, 'Material')).toContainText(/R\$\s11,50/);
    await authPage.getByTestId('activity-form-open-pricing').click();
    await expect(authPage.getByTestId(`activity-pricing-effective-yield-${paint.id}`)).toHaveText('com a perda: 52');
  });

  // E20 — §3 item 11: a festa de 20 crianças prevê 0,333 pote, e não 0,34.
  test('@flow festa de 20 crianças prevê 0,333 do pote', async ({ authApi }) => {
    const { line } = await setupPaintParty(authApi);
    expect(line.predictedQty).toBe(0.333);
  });

  // E20 — §3 item 11 na tela: cenário 2.18, "O que conferir em outras telas".
  test('@flow a lista de material da festa mostra 0,333 pote', async ({ authPage, authApi }) => {
    const { eventId, line } = await setupPaintParty(authApi);
    await authPage.goto(`/app/events/${eventId}`);
    await authPage.getByRole('tab', { name: 'Materiais', exact: true }).click();
    await expect(authPage.getByTestId(`materials-predicted-qty-${line.id}`)).toHaveText('0,333 pote');
  });
});
