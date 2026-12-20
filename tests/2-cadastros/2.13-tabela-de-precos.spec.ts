import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreatePackage,
  apiCreateProduct,
} from '../../helpers/api-entities';
import {
  apiActivityPrice,
  expectMaskedMoney,
  historyItem,
  openPriceTable,
  PRICE_TABLE_ROUTE,
  priceTableRows,
} from '../../helpers/catalog-pricing';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { loginAsRole, openSessionPage, setupPortalUser } from '../../helpers/setup-flows';
import { clickNavSub, markPageLoad, pageWasNotReloaded, snack } from '../../helpers/ui';

/**
 * Fluxo: 2.13 — Tabela de preços
 * Diagrama: docs/fluxos/negocio-2.13-tabela-de-precos.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO: E6 e E30 (§7, PC-E) e E32
 * (§8, PC-F).
 */

/**
 * O catálogo da massa do 2.13: duas atividades com preço (a pintura abaixo do
 * material), três sem preço e um pacote de cada estratégia. O `suffix` igual em
 * duas empresas dá o mesmo catálogo, nome por nome.
 */
async function setupCatalog(api: APIRequestContext, suffix: string) {
  const refill = await apiCreateProduct(api, { name: `Refil de bolha ${suffix}`, unitCost: 4 });
  const canvasKit = await apiCreateProduct(api, { name: `Kit de pintura em tela ${suffix}`, unitCost: 8 });
  const activity = (name: string, price: number, productId?: string) =>
    apiCreateActivity(api, {
      name: `${name} ${suffix}`,
      status: 'Active',
      price,
      dedicatedPeople: 0,
      activityProducts: productId ? [{ productId, qtyPerChild: 1, isChecklistOnly: false }] : [],
    });
  const bubbles = await activity('Bolhas de sabão', 25, refill.id);
  const painting = await activity('Pintura em tela', 5, canvasKit.id);
  const hunt = await activity('Caça ao tesouro', 0);
  const story = await activity('Contação de histórias', 0);
  const balloon = await activity('Escultura de balões', 0);
  const fixed = await apiCreatePackage(api, {
    name: `Combo bolhas ${suffix}`,
    activityIds: [bubbles.id],
    includedCollaborators: 0,
    pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild: 30 },
  });
  const flat = await apiCreatePackage(api, {
    name: `Festa fechada ${suffix}`,
    activityIds: [bubbles.id, painting.id],
    includedCollaborators: 0,
    pricing: { pricingStrategy: 'FixedFlat', flatPrice: 900, flatMaxChildren: 20, extraPerChildAfterFlat: 40 },
  });
  const calculated = await apiCreatePackage(api, {
    name: `Combo calculado ${suffix}`,
    activityIds: [bubbles.id, painting.id],
    includedCollaborators: 0,
    pricing: { pricingStrategy: 'Calculated', discountPercentage: 10 },
  });
  return { bubbles, painting, hunt, story, balloon, fixed, flat, calculated };
}

async function expectQueueCount(page: Page, queue: string, count: number): Promise<void> {
  await expect(page.getByTestId(`price-table-queue-count-${queue}`)).toHaveText(String(count));
}

/** Os testids das linhas, na ordem da tela. */
function rowIds(page: Page): Promise<string[]> {
  return priceTableRows(page).evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-testid')!.replace('price-table-row-', '')),
  );
}

test.describe('Fluxo 2.13 — Tabela de preços', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E6 — §7 itens 2 e 3; cenário 2.13, CF-01 e CE-09.
  test('@smoke @flow a tabela abre pelo menu "Catálogo" e traz atividades e pacotes só da própria empresa', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const mine = await setupCatalog(authApi, suffix);
    const otherTenant = await signupNewTenant();
    const otherApi = await createBearerApiContext(otherTenant.accessToken);
    try {
      await setupCatalog(otherApi, suffix);
    } finally {
      await otherApi.dispose();
    }

    await authPage.goto('/app/activities/list');
    await clickNavSub(authPage, 'Catálogo', PRICE_TABLE_ROUTE);
    await expect(authPage.getByTestId('price-table-page')).toContainText('Sobra na festa padrão de 20 crianças.');

    // O catálogo da outra empresa tem os mesmos nomes: quem distingue é o id.
    await expect(priceTableRows(authPage)).toHaveCount(8);
    expect((await rowIds(authPage)).sort()).toEqual(
      Object.values(mine)
        .map((item) => item.id)
        .sort(),
    );
    await expectQueueCount(authPage, 'None', 8);
    await expectQueueCount(authPage, 'NoPrice', 3);
    await expectQueueCount(authPage, 'BelowFloor', 1);
    await expectQueueCount(authPage, 'CostChanged', 0);

    await expect(authPage.getByTestId(`price-table-price-${mine.bubbles.id}`)).toContainText(/R\$\s25,00\s+por criança/);
    await expect(authPage.getByTestId(`price-table-material-${mine.bubbles.id}`)).toHaveText('R$ 4,00');
    await expect(authPage.getByTestId(`price-table-leftover-${mine.bubbles.id}`)).toHaveText('R$ 21,00');
    await expect(authPage.getByTestId(`price-table-leftover-party-${mine.bubbles.id}`)).toHaveText('R$ 420,00');
    await expect(authPage.getByTestId(`price-table-below-floor-${mine.painting.id}`)).toHaveText('abaixo do piso');
    await expect(authPage.getByTestId(`price-table-display-${mine.flat.id}`)).toHaveText('vitrine R$ 45,00/criança');
    await expect(authPage.getByTestId(`price-table-display-${mine.calculated.id}`)).toHaveText(
      'vitrine R$ 27,00/criança',
    );
    await expect(authPage.getByTestId(`price-table-open-package-${mine.calculated.id}`)).toHaveText('Abrir pacote');
    await expect(authPage.getByTestId(`price-table-edit-${mine.calculated.id}`)).toHaveCount(0);
  });

  // E6 — §7 item 6 e "Front" (edição em sequência); cenário 2.13, CF-01 e CF-02.
  test('@crud na fila "Sem preço", "Salvar e ir para o próximo" tira a linha da fila e abre a próxima até o fim', async ({
    authPage,
    authApi,
  }) => {
    const catalog = await setupCatalog(authApi, uniqueSuffix());
    await openPriceTable(authPage);
    await authPage.getByTestId('price-table-queue-NoPrice').click();
    await expect(priceTableRows(authPage)).toHaveCount(3);
    expect(await rowIds(authPage)).toEqual([catalog.hunt.id, catalog.story.id, catalog.balloon.id]);
    await expect(authPage.getByTestId(`price-table-price-${catalog.hunt.id}`)).toContainText('Sem preço');

    const panelName = authPage.getByTestId('price-table-panel-name');
    const price = authPage.getByTestId('price-table-panel-price');
    const saveAndNext = authPage.getByTestId('price-table-save-next');

    await authPage.getByTestId(`price-table-edit-${catalog.hunt.id}`).click();
    await expect(panelName).toHaveText(catalog.hunt.name);
    await price.fill('4000');
    await expectMaskedMoney(price, '40,00');
    await saveAndNext.click();
    await expect(snack(authPage, `Preço de "${catalog.hunt.name}" salvo`)).toBeVisible();
    await expect(authPage.getByTestId(`price-table-row-${catalog.hunt.id}`)).toHaveCount(0);
    await expectQueueCount(authPage, 'NoPrice', 2);
    await expect(panelName).toHaveText(catalog.story.name);
    await expectMaskedMoney(price, '0,00');

    await price.fill('3000');
    await saveAndNext.click();
    await expect(panelName).toHaveText(catalog.balloon.name);
    await expectQueueCount(authPage, 'NoPrice', 1);

    await price.fill('3500');
    await saveAndNext.click();
    await expect(snack(authPage, 'Fim da fila.')).toBeVisible();
    await expect(authPage.getByTestId('price-table-panel')).toHaveCount(0);
    await expect(authPage.getByTestId('price-table-empty')).toContainText('Nada nesta fila');
    await expectQueueCount(authPage, 'NoPrice', 0);

    expect(await apiActivityPrice(authApi, catalog.hunt.id)).toBe(40);
    expect(await apiActivityPrice(authApi, catalog.story.id)).toBe(30);
    expect(await apiActivityPrice(authApi, catalog.balloon.id)).toBe(35);
  });

  // E6 — §7 item 6; cenário 2.13, CF-03.
  test('@crud o preço fechado do pacote salvo no painel muda a vitrine por criança', async ({ authPage, authApi }) => {
    const { flat } = await setupCatalog(authApi, uniqueSuffix());
    await openPriceTable(authPage);
    await authPage.getByTestId('price-table-filter-kind').click();
    await authPage.getByRole('option', { name: 'Pacotes', exact: true }).click();
    await expect(priceTableRows(authPage)).toHaveCount(3);
    await expect(authPage.getByTestId(`price-table-display-${flat.id}`)).toHaveText('vitrine R$ 45,00/criança');

    await authPage.getByTestId(`price-table-edit-${flat.id}`).click();
    const flatPrice = authPage.getByTestId('price-table-panel-flatPrice');
    await expectMaskedMoney(flatPrice, '900,00');
    await expectMaskedMoney(authPage.getByTestId('price-table-panel-extraPerChildAfterFlat'), '40,00');
    await flatPrice.fill('100000');
    await authPage.getByTestId('price-table-save').click();
    await expect(snack(authPage, `Preço de "${flat.name}" salvo`)).toBeVisible();

    await expect(authPage.getByTestId(`price-table-price-${flat.id}`)).toContainText(/R\$\s1\.000,00/);
    await expect(authPage.getByTestId(`price-table-display-${flat.id}`)).toHaveText('vitrine R$ 50,00/criança');
    await expect(authPage.getByTestId(`price-table-leftover-${flat.id}`)).toHaveText('R$ 38,00');
    await expect(authPage.getByTestId(`price-table-leftover-party-${flat.id}`)).toHaveText('R$ 760,00');
  });

  // E30 — §7 regras 1 e 6; cenário 2.13, CE-07.
  test('@flow o Financeiro vê filas e colunas de custo sem "Editar preço"; o recreador do Portal volta ao Portal', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(120_000);
    const catalog = await setupCatalog(authApi, uniqueSuffix());

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const financialView = await openSessionPage(browser, financial.tokens);
    try {
      const { page } = financialView;
      await openPriceTable(page);
      await expect(priceTableRows(page)).toHaveCount(8);
      await expectQueueCount(page, 'BelowFloor', 1);
      await expectQueueCount(page, 'CostChanged', 0);
      await expect(page.getByTestId(`price-table-material-${catalog.bubbles.id}`)).toHaveText('R$ 4,00');
      await expect(page.getByTestId(`price-table-leftover-${catalog.bubbles.id}`)).toHaveText('R$ 21,00');
      await expect(page.getByTestId(`price-table-leftover-party-${catalog.bubbles.id}`)).toHaveText('R$ 420,00');
      await expect(page.locator('[data-testid^="price-table-edit-"]')).toHaveCount(0);
      await expect(page.getByTestId('price-table-ai-reading')).toHaveCount(0);

      await page.getByTestId('price-table-queue-BelowFloor').click();
      await expect(priceTableRows(page)).toHaveCount(1);
      await expect(page.getByTestId(`price-table-row-${catalog.painting.id}`)).toBeVisible();

      const activityPut = await financial.api.put(`/api/activities/${catalog.bubbles.id}/price`, {
        data: { price: 99 },
      });
      expect(activityPut.status(), 'Financeiro sem activities.update').toBe(403);
      const packagePut = await financial.api.put(`/api/packages/${catalog.fixed.id}/price`, {
        data: { fixedPricePerChild: 99 },
      });
      expect(packagePut.status(), 'Financeiro sem packages.update').toBe(403);
    } finally {
      await financialView.context.close();
      await financial.api.dispose();
    }

    const portal = await setupPortalUser(authApi, tenant.tenantId);
    const portalView = await openSessionPage(browser, portal.tokens);
    try {
      await portalView.page.goto(PRICE_TABLE_ROUTE);
      await portalView.page.waitForURL(/\/portal(\/|\?|$)/, { timeout: 30_000 });
      await expect(portalView.page.getByTestId('price-table-page')).toHaveCount(0);
      expect((await portal.portalApi.get('/api/catalog-pricing/price-table')).status()).toBe(403);
    } finally {
      await portalView.context.close();
      await portal.portalApi.dispose();
    }
  });

  // E32 — §8 item 2 e "Front"; cenário 2.14, CF-02.
  test('@crud "Salvar" passa o painel ao histórico com "registrando..." e a linha nova chega sem recarregar', async ({
    authPage,
    authApi,
  }) => {
    const { bubbles } = await setupCatalog(authApi, uniqueSuffix());
    await openPriceTable(authPage);
    await markPageLoad(authPage);

    await authPage.getByTestId(`price-table-edit-${bubbles.id}`).click();
    await authPage.getByTestId('price-table-panel-price').fill('3000');
    await authPage.getByTestId('price-table-save').click();

    await expect(authPage.getByTestId('price-table-history-name')).toContainText(bubbles.name);
    await expect(authPage.getByTestId('price-table-panel')).toHaveCount(0);
    await expect(authPage.getByTestId('price-history-registering')).toHaveText('registrando...');

    const change = historyItem(authPage, 'Tabela de preços');
    await expect(change).toHaveCount(1, { timeout: 20_000 });
    await expect(change).toContainText(/Preço da atividade:\s+R\$\s25,00\s+→\s+R\$\s30,00/);
    await expect(authPage.getByTestId('price-history-registering')).toHaveCount(0);
    expect(await pageWasNotReloaded(authPage), 'o histórico chegou sem recarregar a página').toBe(true);
  });
});
