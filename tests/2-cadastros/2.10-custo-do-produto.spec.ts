import { Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { expectMaskedMoney } from '../../helpers/catalog-pricing';
import { apiPurchase } from '../../helpers/material-margin';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 2.10 — Custo do produto
 * Diagrama: docs/fluxos/negocio-2.10-custo-do-produto.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §3 (PC-A): E1.
 */

interface ProductCost {
  id: string;
  name: string;
  unitCost: number;
  referencePurchasePrice: number | null;
  referencePurchaseQuantity: number | null;
}

const costMode = (page: Page, mode: 'typed' | 'purchase') =>
  page.getByTestId(`product-form-costMode-${mode}`).getByRole('radio');

async function openProduct(page: Page, productId: string): Promise<void> {
  await page.goto(`/app/products/${productId}`);
  await expect(page.getByTestId('product-form')).toBeVisible({ timeout: 30_000 });
}

test.describe('Fluxo 2.10 — Custo do produto', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E1 — §3 itens 1, 4 e 6 e "Front"; cenário 2.10, CF-01, CF-03 e CE-06.
  test('@crud custo pela compra é salvo com 4 casas, "Usar o custo médio" limpa a compra e o Financeiro só lê', async ({
    authPage,
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(120_000);
    const name = `Papel sulfite ${uniqueSuffix()}`;

    await test.step('500 folhas por R$ 25,90 dão R$ 0,0518 por folha, salvos e na lista', async () => {
      await authPage.goto('/app/products/new');
      await authPage.getByTestId('product-form-name').fill(name);
      await authPage.getByTestId('product-form-category').fill('Papelaria');
      await authPage.getByTestId('product-form-unit').fill('folha');
      await costMode(authPage, 'purchase').check();
      await authPage.getByTestId('product-form-referencePurchasePrice').fill('2590');
      await expectMaskedMoney(authPage.getByTestId('product-form-referencePurchasePrice'), '25,90');
      await authPage.getByTestId('product-form-referencePurchaseQuantity').fill('500');
      await expect(authPage.getByTestId('product-form-cost-preview-unit')).toHaveText('Custo por unidade: R$ 0,0518');

      await authPage.getByTestId('product-form-save').click();
      await authPage.waitForURL(/\/app\/products\/list(\?|$)/);
      const row = authPage.getByTestId('products-table').getByRole('row').filter({ hasText: name });
      await expect(row).toContainText(/R\$\s0,0518/);
    });

    const listed = (await unwrapList<ProductCost>(await authApi.get('/api/products'))).find((p) => p.name === name);
    expect(listed, 'o produto salvo está na lista da empresa').toBeDefined();
    const productId = listed!.id;
    const readProduct = async () => {
      const res = await authApi.get(`/api/products/${productId}`);
      await assertOk(res, 'GET /api/products/{id}');
      return readJson<ProductCost>(res);
    };
    expect(await readProduct()).toMatchObject({
      unitCost: 0.0518,
      referencePurchasePrice: 25.9,
      referencePurchaseQuantity: 500,
    });

    await test.step('reabrir volta em "Calcular pelo que comprei"', async () => {
      await openProduct(authPage, productId);
      await expect(costMode(authPage, 'purchase')).toBeChecked();
      await expectMaskedMoney(authPage.getByTestId('product-form-referencePurchasePrice'), '25,90');
      await expect(authPage.getByTestId('product-form-referencePurchaseQuantity')).toHaveValue('500');
    });

    await test.step('o Financeiro de verdade vê o bloco desabilitado e a gravação dele é recusada', async () => {
      const financial = await loginAsRole(tenant.tenantId, 'Financial');
      const { page, context } = await openSessionPage(browser, financial.tokens);
      try {
        await openProduct(page, productId);
        await expect(costMode(page, 'purchase')).toBeChecked();
        await expect(costMode(page, 'purchase')).toBeDisabled();
        await expect(costMode(page, 'typed')).toBeDisabled();
        await expect(page.getByTestId('product-form-referencePurchasePrice')).toBeDisabled();
        await expect(page.getByTestId('product-form-referencePurchaseQuantity')).toBeDisabled();
        await expect(page.getByTestId('product-form-save')).toBeDisabled();

        const refused = await financial.api.put(`/api/products/${productId}`, {
          data: { name, category: 'Papelaria', unit: 'folha', unitCost: 9, isReusable: false, activityProducts: [] },
        });
        expect(refused.status(), 'PUT do Financeiro').toBe(403);
      } finally {
        await context.close();
        await financial.api.dispose();
      }
      expect((await readProduct()).unitCost).toBe(0.0518);
    });

    await test.step('"Usar o custo médio" volta ao custo digitado e limpa a compra', async () => {
      // Compra no estoque a R$ 1,50 a unidade: a média diverge do custo de referência.
      await apiPurchase(authApi, productId, 10);
      await openProduct(authPage, productId);
      await expect(authPage.getByTestId('product-form-cost-divergence')).toContainText(/custo médio de\s+R\$\s1,50/);
      await authPage.getByTestId('product-form-use-average').click();
      await expect(costMode(authPage, 'typed')).toBeChecked();
      await expect(authPage.getByTestId('product-form-unitCost')).toHaveValue('1.5');
      await expect(authPage.getByTestId('product-form-referencePurchasePrice')).toHaveCount(0);
      await expect(authPage.getByTestId('product-form-referencePurchaseQuantity')).toHaveCount(0);

      await authPage.getByTestId('product-form-save').click();
      await expect(snack(authPage, 'Produto atualizado')).toBeVisible();
      await authPage.waitForURL(/\/app\/products\/list(\?|$)/);
      expect(await readProduct()).toMatchObject({
        unitCost: 1.5,
        referencePurchasePrice: null,
        referencePurchaseQuantity: null,
      });

      await openProduct(authPage, productId);
      await expect(costMode(authPage, 'typed')).toBeChecked();
      await expect(authPage.getByTestId('product-form-unitCost')).toHaveValue('1.5');
    });
  });
});
