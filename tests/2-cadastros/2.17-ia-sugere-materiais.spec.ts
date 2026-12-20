import { APIRequestContext, Locator, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, openPageWithTokens, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateProduct } from '../../helpers/api-entities';
import { aiCallsWith, apiAiTokensUsed, enableCatalogAi, openActivityPrice } from '../../helpers/catalog-pricing';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 2.17 — IA sugere os materiais da atividade
 * Diagrama: docs/fluxos/negocio-2.17-ia-sugere-materiais.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §11 (PC-I): E13 e E37. A IA é o
 * fake da OpenAI, roteirizado pelo sufixo único do nome da atividade; casar com os
 * produtos é do código.
 */

const SUGGEST_API = '/api/activities/ai-materials/suggest';

interface SuggestedMaterial {
  name: string;
  unit: string;
  kind: 'Consumable' | 'Reusable';
  qtyPerChild?: number;
  childrenPerUnit?: number;
}

/** O próximo pedido cuja atividade tenha o `marker` no nome recebe estes materiais da IA. */
function scriptMaterials(marker: string, lines: SuggestedMaterial[]): Promise<void> {
  return fakeOpenAi.scriptNext(marker, JSON.stringify({ lines }));
}

/** "Oficina de slime" sem material, com o sufixo que roteiriza a IA. */
function createSlimeWorkshop(api: APIRequestContext, suffix: string) {
  return apiCreateActivity(api, {
    name: `Oficina de slime ${suffix}`,
    status: 'Active',
    price: 30,
    dedicatedPeople: 0,
  });
}

interface LinkedProduct {
  productId: string;
  qtyPerChild: number;
  childrenPerUnit: number | null;
  isChecklistOnly: boolean;
}

async function linkedProducts(api: APIRequestContext, activityId: string): Promise<LinkedProduct[]> {
  const res = await api.get(`/api/activities/${activityId}`);
  await assertOk(res, 'GET /api/activities/{id}');
  return (await readJson<{ activityProducts: LinkedProduct[] }>(res)).activityProducts;
}

async function productByName(api: APIRequestContext, name: string) {
  const products = await unwrapList<{ id: string; name: string; unit: string; unitCost: number }>(
    await api.get('/api/products'),
  );
  return products.find((p) => p.name === name);
}

/** Abre a atividade e o diálogo, e espera as linhas da sugestão. */
async function openSuggestion(page: Page, activityId: string): Promise<void> {
  await openActivityPrice(page, activityId);
  await page.getByTestId('activity-form-ai-materials').click();
  await expect(page.getByTestId('ai-material-list-line-0')).toBeVisible({ timeout: 30_000 });
}

const checkbox = (page: Page, testId: string): Locator => page.getByTestId(testId).getByRole('checkbox');

test.describe('Fluxo 2.17 — IA sugere os materiais da atividade', () => {
  test.beforeEach(async ({ authApi, tenant }) => {
    await enableCatalogAi(authApi, tenant.tenantId, 'ai_material_list');
    await apiCompleteOnboarding(authApi);
  });

  // E13 — §11 itens 2 a 4 e "Front" (D45, D48); cenário 2.17, CF-01 e CF-03.
  test('E13 @crud só as linhas marcadas entram em "Produtos utilizados", nas duas formas, e só o "Salvar" grava', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(120_000);
    const suffix = uniqueSuffix();
    const activator = await apiCreateProduct(authApi, { name: 'Ativador de slime', unit: 'frasco', unitCost: 10 });
    const bowl = await apiCreateProduct(authApi, { name: 'Bacia plástica', isReusable: true, unitCost: 15 });
    await apiCreateProduct(authApi, { name: 'Bacia descartável', unitCost: 2 });
    const workshop = await createSlimeWorkshop(authApi, suffix);
    await scriptMaterials(suffix, [
      { name: 'ativador de SLIME', unit: 'frasco', kind: 'Consumable', qtyPerChild: 0.1 },
      { name: 'Bacia', unit: 'unidade', kind: 'Reusable' },
      { name: 'Tinta facial', unit: 'pote', kind: 'Consumable', childrenPerUnit: 60 },
      { name: 'Glitter', unit: 'pote', kind: 'Consumable', qtyPerChild: 0.05 },
    ]);

    await openSuggestion(authPage, workshop.id);
    await expect(authPage.locator('[data-testid^="ai-material-list-line-"]')).toHaveCount(4);
    await expect(authPage.getByTestId('ai-material-list-found-0')).toHaveText('Produto encontrado: Ativador de slime');
    await expect(authPage.getByTestId('ai-material-list-usageMode-0')).toContainText('Cada criança usa');
    await expect(authPage.getByTestId('ai-material-list-qty-0')).toHaveValue('0.1');
    await expect(authPage.getByTestId('ai-material-list-usageMode-2')).toContainText('1 pote rende');
    await expect(authPage.getByTestId('ai-material-list-childrenPerUnit-2')).toHaveValue('60');

    // Linha marcada sem o parecido escolhido ou sem o produto criado segura o adicionar.
    const add = authPage.getByTestId('ai-material-list-add');
    await expect(authPage.getByTestId('ai-material-list-unresolved')).toBeVisible();
    await expect(add).toBeDisabled();
    await checkbox(authPage, 'ai-material-list-check-3').uncheck();

    // O rótulo do mat-select vazio fica por cima do campo: abre pelo teclado.
    await authPage.getByTestId('ai-material-list-candidate-1').press('Enter');
    await expect(authPage.getByRole('option')).toHaveCount(2);
    await expect(authPage.getByRole('option', { name: 'Bacia descartável' })).toBeVisible();
    await authPage.getByRole('option', { name: 'Bacia plástica' }).click();
    await expect(checkbox(authPage, 'ai-material-list-checklistOnly-1')).toBeChecked();

    await expect(authPage.getByTestId('ai-material-list-new-name-2')).toHaveValue('Tinta facial');
    await expect(authPage.getByTestId('ai-material-list-new-unit-2')).toHaveValue('pote');
    await authPage.getByTestId('ai-material-list-create-2').click();
    await expect(authPage.getByTestId('ai-material-list-created-2')).toHaveText('Produto criado: Tinta facial');
    const paint = await productByName(authApi, 'Tinta facial');
    expect(paint, 'nasce em Produtos sem custo').toMatchObject({ unit: 'pote', unitCost: 0 });

    await add.click();
    await expect(snack(authPage, 'Materiais adicionados ao formulário. Salve para gravar.')).toBeVisible();
    await expect(authPage.locator('[data-testid^="activity-form-product-row-"]')).toHaveCount(3);
    await expect(authPage.getByTestId('activity-form-product-input-0')).toHaveValue('Ativador de slime');
    await expect(authPage.getByTestId('activity-form-product-qty-0')).toHaveValue('0.1');
    await expect(authPage.getByTestId('activity-form-product-input-1')).toHaveValue('Bacia plástica');
    await expect(checkbox(authPage, 'activity-form-product-checklistOnly-1')).toBeChecked();
    await expect(authPage.getByTestId('activity-form-product-input-2')).toHaveValue('Tinta facial');
    await expect(authPage.getByTestId('activity-form-product-usageMode-2')).toContainText('1 pote rende');
    await expect(authPage.getByTestId('activity-form-product-childrenPerUnit-2')).toHaveValue('60');
    await expect(authPage.getByTestId(`activity-price-card-cost-missing-${paint!.id}`)).toHaveText(
      'custo não informado',
    );
    await expect(authPage.getByTestId(`activity-price-card-line-${paint!.id}`)).not.toContainText(/R\$/);
    expect(await linkedProducts(authApi, workshop.id), 'nada gravado antes do salvar').toEqual([]);

    await authPage.getByTestId('activity-form-save').click();
    await expect(snack(authPage, 'Atividade atualizada')).toBeVisible();
    const saved = await linkedProducts(authApi, workshop.id);
    expect(saved).toHaveLength(3);
    const link = (productId: string) => saved.find((p) => p.productId === productId);
    expect(link(activator.id)).toMatchObject({ qtyPerChild: 0.1, childrenPerUnit: null, isChecklistOnly: false });
    expect(link(bowl.id)).toMatchObject({ childrenPerUnit: null, isChecklistOnly: true });
    expect(link(paint!.id)).toMatchObject({ childrenPerUnit: 60, isChecklistOnly: false });
    expect(await productByName(authApi, 'Glitter'), 'a linha desmarcada não cria produto').toBeUndefined();
  });

  // E13 — §11 item 4 (D48); cenário 2.17, CF-02.
  test('E13 @crud fechar sem adicionar não muda a atividade, e o produto criado continua em Produtos', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const workshop = await createSlimeWorkshop(authApi, suffix);
    await scriptMaterials(suffix, [{ name: 'Cola branca', unit: 'litro', kind: 'Consumable', childrenPerUnit: 20 }]);

    await openSuggestion(authPage, workshop.id);
    await authPage.getByTestId('ai-material-list-create-0').click();
    await expect(authPage.getByTestId('ai-material-list-created-0')).toHaveText('Produto criado: Cola branca');
    await authPage.getByTestId('ai-material-list-cancel').click();
    await expect(authPage.getByTestId('ai-material-list-title')).toHaveCount(0);

    await expect(authPage.getByTestId('activity-form-products-empty')).toBeVisible();
    await expect(snack(authPage, 'Materiais adicionados')).toHaveCount(0);
    expect(await linkedProducts(authApi, workshop.id)).toEqual([]);
    expect(await productByName(authApi, 'Cola branca')).toMatchObject({ unit: 'litro', unitCost: 0 });
  });

  // E37 — §11 "Testes" (permissão); cenário 2.17, CE-06.
  test('E37 @flow o Financeiro não vê "Sugerir materiais com IA", e pela API a sugestão é 403 sem gastar IA', async ({
    authApi,
    tenant,
    browser,
  }) => {
    const suffix = uniqueSuffix();
    const workshop = await createSlimeWorkshop(authApi, suffix);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const { page, context } = await openSessionPage(browser, financial.tokens);
    try {
      await openActivityPrice(page, workshop.id);
      await expect(page.getByTestId('activity-form-products-empty')).toBeVisible();
      await expect(page.getByTestId('activity-form-ai-materials')).toHaveCount(0);

      const suggest = await financial.api.post(SUGGEST_API, { data: { name: workshop.name } });
      expect(suggest.status(), 'sugerir sem activities.update').toBe(403);
    } finally {
      await context.close();
      await financial.api.dispose();
    }
    expect(await aiCallsWith(suffix), 'a recusa não chama a IA').toBe(0);
    expect(await apiAiTokensUsed(authApi), 'nem gasta o saldo').toBe(0);
  });

  // E37 — §11 "Testes" (cross-tenant); cenário 2.17, CE-05.
  test('E37 @flow o produto de outra empresa não aparece como encontrado nem entre os parecidos', async ({
    authApi,
    browser,
  }) => {
    test.setTimeout(120_000);
    const suffix = uniqueSuffix();
    const activator = await apiCreateProduct(authApi, { name: 'Ativador de slime' });
    const bowl = await apiCreateProduct(authApi, { name: 'Bacia plástica' });

    const otherTenant = await signupNewTenant();
    const otherApi = await createBearerApiContext(otherTenant.accessToken);
    const otherPage = await openPageWithTokens(browser, otherTenant);
    try {
      await enableCatalogAi(otherApi, otherTenant.tenantId, 'ai_material_list');
      await apiCompleteOnboarding(otherApi);
      await apiCreateProduct(otherApi, { name: 'Bacia descartável' });
      const workshop = await createSlimeWorkshop(otherApi, suffix);
      await scriptMaterials(suffix, [
        { name: 'Ativador de slime', unit: 'frasco', kind: 'Consumable', qtyPerChild: 0.1 },
        { name: 'Ativador', unit: 'frasco', kind: 'Consumable', qtyPerChild: 0.1 },
        { name: 'Bacia', unit: 'unidade', kind: 'Consumable', qtyPerChild: 1 },
      ]);

      const answered = otherPage.waitForResponse((r) => r.url().endsWith(SUGGEST_API));
      await openSuggestion(otherPage, workshop.id);
      const answer = await (await answered).text();
      for (const product of [activator, bowl]) expect(answer).not.toContain(product.id);

      // Na empresa A, o primeiro seria encontrado e o segundo, parecido; aqui os dois são produto novo.
      for (const i of [0, 1]) {
        await expect(otherPage.getByTestId(`ai-material-list-new-product-${i}`)).toContainText(
          'Nenhum produto com este nome. Crie o produto agora',
        );
        await expect(otherPage.getByTestId(`ai-material-list-found-${i}`)).toHaveCount(0);
        await expect(otherPage.getByTestId(`ai-material-list-candidate-${i}`)).toHaveCount(0);
      }
      await otherPage.getByTestId('ai-material-list-candidate-2').press('Enter');
      await expect(otherPage.getByRole('option')).toHaveText([/Bacia descartável/]);
    } finally {
      await otherPage.context().close();
      await otherApi.dispose();
    }
  });
});
