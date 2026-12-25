import { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, openPageWithTokens, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateCollaboratorLevel,
  apiCreateProduct,
} from '../../helpers/api-entities';
import { apiActivityPrice, expectMaskedMoney, openActivityPrice, partyTerm } from '../../helpers/catalog-pricing';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { unwrapList } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 2.11 — Preço da atividade
 * Diagrama: docs/fluxos/negocio-2.11-preco-da-atividade.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO: E26 (§4, PC-B), E2, E4, E27 e
 * E28 (§5, PC-C).
 */

const STANDARD_PARTY_KEY = 'CATALOG_STANDARD_PARTY_CHILDREN';

/** Atividade ativa com um consumível a 1 unidade por criança. */
async function createWorkshop(
  api: APIRequestContext,
  input: { price: number; unitCost: number; dedicatedPeople?: number },
) {
  const suffix = uniqueSuffix();
  const clay = await apiCreateProduct(api, {
    name: `Massa de modelar ${suffix}`,
    unit: 'pote',
    unitCost: input.unitCost,
  });
  const activity = await apiCreateActivity(api, {
    name: `Oficina de massinha ${suffix}`,
    status: 'Active',
    price: input.price,
    dedicatedPeople: input.dedicatedPeople,
    activityProducts: [{ productId: clay.id, qtyPerChild: 1, isChecklistOnly: false }],
  });
  return { clay, activity };
}

/** Personagem vivo: R$ 40,00 por criança, sem material, 1 pessoa dedicada. */
function createLiveCharacter(api: APIRequestContext) {
  return apiCreateActivity(api, {
    name: `Personagem vivo ${uniqueSuffix()}`,
    status: 'Active',
    price: 40,
    dedicatedPeople: 1,
  });
}

test.describe('Fluxo 2.11 — Preço da atividade', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E26 — §4 itens 1, 2 e regra 4; cenário 2.11, CF-01 e CE-02.
  test('@crud o cartão mostra material e sobra enquanto se digita; abaixo do material avisa e salva', async ({
    authPage,
    authApi,
  }) => {
    const { clay, activity } = await createWorkshop(authApi, { price: 20, unitCost: 8 });
    await openActivityPrice(authPage, activity.id);
    const price = authPage.getByTestId('activity-form-price');

    await price.fill('4500');
    await expectMaskedMoney(price, '45,00');
    await expect(authPage.getByTestId('activity-price-card-leftover')).toHaveText('R$ 37,00');
    await expect(price, 'o cartão recalculou sem sair do campo').toBeFocused();
    await expect(authPage.getByTestId('activity-price-card-material')).toHaveText('R$ 8,00');
    await expect(authPage.getByTestId(`activity-price-card-line-${clay.id}`)).toContainText('usa 1 por criança');
    await expect(authPage.getByTestId('activity-price-card-below-floor')).toHaveCount(0);

    await price.fill('500');
    await expect(authPage.getByTestId('activity-price-card-below-floor')).toContainText(
      /Preço abaixo do custo de material: prejuízo de\s+R\$\s3,00\s+por criança\. Você pode\s+salvar assim\./,
    );
    await authPage.getByTestId('activity-form-save').click();
    await expect(snack(authPage, 'Atividade atualizada')).toBeVisible();
    await authPage.waitForURL(/\/app\/activities\/list(\?|$)/);
    expect(await apiActivityPrice(authApi, activity.id)).toBe(5);
  });

  // E26 — §4 item 2 (D45); cenário 2.11, CE-01.
  test('@flow produto sem custo aparece como "custo não informado" e o material como parcial', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const kit = await apiCreateProduct(authApi, { name: `Kit de pintura ${suffix}`, unitCost: 5 });
    const brush = await apiCreateProduct(authApi, { name: `Pincel especial ${suffix}`, unitCost: 0 });
    const activity = await apiCreateActivity(authApi, {
      name: `Pintura em tela ${suffix}`,
      status: 'Active',
      price: 30,
      activityProducts: [kit, brush].map((p) => ({ productId: p.id, qtyPerChild: 1, isChecklistOnly: false })),
    });

    await openActivityPrice(authPage, activity.id);
    await expect(authPage.getByTestId('activity-price-card-partial')).toHaveText('(parcial)');
    await expect(authPage.getByTestId('activity-price-card-material')).toHaveText('R$ 5,00');
    await expect(authPage.getByTestId(`activity-price-card-cost-missing-${brush.id}`)).toHaveText('custo não informado');
    await expect(authPage.getByTestId(`activity-price-card-line-${brush.id}`)).not.toContainText(/R\$/);
    await expect(partyTerm(authPage, 'Material')).toContainText('custo não informado');
    await expect(partyTerm(authPage, 'Material')).toContainText(/conhecido:\s*R\$\s100,00/);
  });

  // E26 — §4 itens 3 (D47) e "Front" do pricing-dialog; cenário 2.11, CF-02 e CF-03.
  test('@crud aplicar o acréscimo preenche o preço, e mudar o custo do produto mostra "custo mudou"', async ({
    authPage,
    authApi,
  }) => {
    const { clay, activity } = await createWorkshop(authApi, { price: 20, unitCost: 8 });

    await openActivityPrice(authPage, activity.id);
    await authPage.getByTestId('activity-form-open-pricing').click();
    await authPage.getByTestId('activity-pricing-markup').fill('100');
    await expectMaskedMoney(authPage.getByTestId('activity-pricing-price'), '16,00');
    const apply = authPage.getByTestId('activity-pricing-apply');
    await expect(apply).toHaveText('Aplicar preço de R$ 16,00');
    await apply.click();
    await expectMaskedMoney(authPage.getByTestId('activity-form-price'), '16,00');
    await expect(authPage.getByTestId('activity-form-markup-badge')).toHaveText(
      'preço definido com acréscimo de 100% sobre o material',
    );
    await expect(authPage.getByTestId('activity-price-card-divergence')).toHaveCount(0);
    await authPage.getByTestId('activity-form-save').click();
    await authPage.waitForURL(/\/app\/activities\/list(\?|$)/);
    expect(await apiActivityPrice(authApi, activity.id)).toBe(16);

    // O custo sobe em Produtos, pela tela.
    await authPage.goto(`/app/products/${clay.id}`);
    await expect(authPage.getByTestId('product-form-unitCost')).toHaveValue('8');
    await authPage.getByTestId('product-form-unitCost').fill('10');
    await authPage.getByTestId('product-form-save').click();
    await authPage.waitForURL(/\/app\/products\/list(\?|$)/);

    await openActivityPrice(authPage, activity.id);
    await expect(authPage.getByTestId('activity-price-card-divergence')).toHaveText(
      /O custo de material subiu\s+25%\s+desde \d{2}\/\d{2}\/\d{2,4}, quando este preço foi definido\./,
    );
    await expect(authPage.getByTestId('activity-price-card-material')).toHaveText('R$ 10,00');
    // O sistema avisa, não muda o preço.
    await expectMaskedMoney(authPage.getByTestId('activity-form-price'), '16,00');
    expect(await apiActivityPrice(authApi, activity.id)).toBe(16);
  });

  // E26 — §2.2 (revisão final, 2026-12-20): R$ 0,0518 por criança aparece como
  // R$ 0,05, a sobra por criança usa os centavos (10,00 - 0,05) e a festa de 20
  // soma sem arredondar antes: 1,036 vira R$ 1,04, e não 20 x 0,05 = R$ 1,00.
  test('@flow material de fração de centavo só arredonda no total da festa', async ({ authPage, authApi }) => {
    const { activity } = await createWorkshop(authApi, { price: 10, unitCost: 0.0518, dedicatedPeople: 0 });
    await openActivityPrice(authPage, activity.id);
    await expect(authPage.getByTestId('activity-price-card-material')).toHaveText('R$ 0,05');
    await expect(authPage.getByTestId('activity-price-card-leftover')).toHaveText('R$ 9,95');
    await expect(partyTerm(authPage, 'Material')).toContainText(/R\$\s1,04/);
    await expect(authPage.getByTestId('activity-price-card-party-leftover-label')).toHaveText('Sobra');
    await expect(authPage.getByTestId('activity-price-card-party-leftover')).toHaveText('R$ 198,96');
  });

  // E2 — §3 (desgaste) e §5 itens 3 e 4; cenário 2.11, CF-04.
  test('@flow reutilizável com vida útil cadastrado em Produtos vira desgaste na festa padrão', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const tableName = `Mesa infantil ${suffix}`;

    await authPage.goto('/app/products/new');
    await authPage.getByTestId('product-form-name').fill(tableName);
    await authPage.getByTestId('product-form-category').fill('Móveis');
    await authPage.getByTestId('product-form-unit').fill('un');
    await authPage.getByTestId('product-form-unitCost').fill('200');
    await authPage.getByTestId('product-form-isReusable').getByRole('checkbox').check();
    await authPage.getByTestId('product-form-lifeExpectancyEvents').fill('50');
    await expect(authPage.getByTestId('product-form-cost-preview-wear')).toHaveText(
      /Desgaste por festa:\s*R\$\s4,00\s*\(custo dividido pela vida útil de\s+50 festas\)/,
    );
    await authPage.getByTestId('product-form-save').click();
    await authPage.waitForURL(/\/app\/products\/list(\?|$)/);
    const table = (await unwrapList<{ id: string; name: string }>(await authApi.get('/api/products'))).find(
      (p) => p.name === tableName,
    );
    expect(table, 'a mesa foi cadastrada').toBeDefined();

    // Quem lidera vale outro valor: a pessoa dedicada conta pelo maior nível que não lidera.
    await apiCreateCollaboratorLevel(authApi, { name: `Recreador ${suffix}`, baseValue: 120, canLead: true, order: 1 });
    await apiCreateCollaboratorLevel(authApi, { name: `Animador ${suffix}`, baseValue: 100, canLead: false, order: 2 });
    const clay = await apiCreateProduct(authApi, { name: `Massa de modelar ${suffix}`, unitCost: 8 });
    const activity = await apiCreateActivity(authApi, {
      name: `Oficina de slime ${suffix}`,
      status: 'Active',
      price: 35,
      dedicatedPeople: 1,
      activityProducts: [
        { productId: clay.id, qtyPerChild: 1, isChecklistOnly: false },
        { productId: table!.id, qtyPerChild: 0.1, isChecklistOnly: true },
      ],
    });

    await openActivityPrice(authPage, activity.id);
    await expect(authPage.getByTestId('activity-price-card-party-title')).toHaveText('Numa festa de 20 crianças');
    await expect(authPage.getByTestId('activity-price-card-party-revenue')).toHaveText('R$ 700,00');
    await expect(partyTerm(authPage, 'Material')).toContainText(/R\$\s160,00/);
    // 20 x 0,1 = 2 mesas, a R$ 200,00 / 50 festas = R$ 4,00 cada.
    await expect(partyTerm(authPage, 'ReusableWear')).toContainText(/R\$\s8,00/);
    await expect(partyTerm(authPage, 'People')).toContainText(/R\$\s100,00/);
    await expect(authPage.getByTestId('activity-price-card-party-leftover-label')).toHaveText('Sobra');
    await expect(authPage.getByTestId('activity-price-card-party-leftover')).toHaveText('R$ 432,00');
  });

  // E4 — §5 item 1, decisão 22; cenário 2.11, CF-06.
  test('@crud mudar a festa padrão em Parâmetros muda o cartão desta empresa e não o da outra', async ({
    authPage,
    authApi,
    browser,
  }) => {
    test.setTimeout(120_000);
    const otherTenant = await signupNewTenant();
    const otherApi = await createBearerApiContext(otherTenant.accessToken);
    const otherPage = await openPageWithTokens(browser, otherTenant);
    try {
      await apiCompleteOnboarding(otherApi);
      const mine = await createWorkshop(authApi, { price: 40, unitCost: 8 });
      const other = await createWorkshop(otherApi, { price: 40, unitCost: 8 });

      await openActivityPrice(authPage, mine.activity.id);
      await expect(authPage.getByTestId('activity-price-card-party-title')).toHaveText('Numa festa de 20 crianças');

      await authPage.goto('/app/settings/parameters');
      await authPage.getByRole('tab', { name: 'Financeiro', exact: true }).click();
      await authPage.getByTestId(`setting-input-${STANDARD_PARTY_KEY}`).fill('30');
      await authPage.getByTestId(`setting-save-${STANDARD_PARTY_KEY}`).click();
      await expect(snack(authPage, '"Festa padrão (número de crianças)" salvo com sucesso.')).toBeVisible();

      await openActivityPrice(authPage, mine.activity.id);
      await expect(authPage.getByTestId('activity-price-card-party-title')).toHaveText('Numa festa de 30 crianças');
      await expect(authPage.getByTestId('activity-price-card-party-revenue')).toHaveText('R$ 1.200,00');
      await expect(partyTerm(authPage, 'Material')).toContainText(/R\$\s240,00/);

      await openActivityPrice(otherPage, other.activity.id);
      await expect(otherPage.getByTestId('activity-price-card-party-title')).toHaveText('Numa festa de 20 crianças');
      await expect(otherPage.getByTestId('activity-price-card-party-revenue')).toHaveText('R$ 800,00');
    } finally {
      await otherPage.context().close();
      await otherApi.dispose();
    }
  });

  // E27 — §5 "Front"; cenário 2.11, CE-11.
  test('@flow o Financeiro vê a festa padrão sem o link "mudar o tamanho"; o gestor vê e ele abre Parâmetros', async ({
    authPage,
    authApi,
    tenant,
    browser,
  }) => {
    await apiCreateCollaboratorLevel(authApi, { baseValue: 100, canLead: false });
    const activity = await createLiveCharacter(authApi);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const { page, context } = await openSessionPage(browser, financial.tokens);
    try {
      expect((await financial.api.get('/api/settings/parameters')).status(), 'Financeiro sem settings.read').toBe(403);
      await openActivityPrice(page, activity.id);
      await expect(page.getByTestId('activity-price-card-party-title')).toHaveText('Numa festa de 20 crianças');
      await expect(page.getByTestId('activity-price-card-party-leftover')).toHaveText('R$ 700,00');
      await expect(page.getByTestId('activity-price-card-party-size-link')).toHaveCount(0);
    } finally {
      await context.close();
      await financial.api.dispose();
    }

    await openActivityPrice(authPage, activity.id);
    const link = authPage.getByTestId('activity-price-card-party-size-link');
    await expect(link).toHaveText('mudar o tamanho');
    await link.click();
    await expect(authPage.getByTestId('parameters-page')).toBeVisible();
    await expect(authPage).toHaveURL(/\/app\/settings\/parameters(\?|$)/);
  });

  // E28 — §5 regra 3; cenário 2.11, CE-09.
  test('@crud sem nível de equipe as pessoas ficam sem custo e a sobra é parcial; com o nível, completa', async ({
    authPage,
    authApi,
  }) => {
    const activity = await createLiveCharacter(authApi);

    await openActivityPrice(authPage, activity.id);
    await expect(partyTerm(authPage, 'People')).toContainText('Informe a tabela de cachê por nível para ver este custo');
    await expect(partyTerm(authPage, 'People')).not.toContainText(/R\$/);
    await expect(authPage.getByTestId('activity-price-card-party-leftover-label')).toHaveText(
      'Sobra antes de pessoas dedicadas',
    );
    await expect(authPage.getByTestId('activity-price-card-party-leftover')).toHaveText('R$ 800,00');

    await authPage.goto('/app/settings/collaborator-levels/new');
    await authPage.getByTestId('level-form-name').fill(`Animador ${uniqueSuffix()}`);
    await authPage.getByTestId('level-form-order').fill('1');
    await authPage.getByTestId('level-form-base-value').fill('100');
    await authPage.getByTestId('level-form-save').click();
    await expect(authPage.getByTestId('levels-list-page')).toBeVisible();

    await openActivityPrice(authPage, activity.id);
    await expect(partyTerm(authPage, 'People')).toContainText(/R\$\s100,00/);
    await expect(authPage.getByTestId('activity-price-card-party-leftover-label')).toHaveText('Sobra');
    await expect(authPage.getByTestId('activity-price-card-party-leftover')).toHaveText('R$ 700,00');
  });
});
