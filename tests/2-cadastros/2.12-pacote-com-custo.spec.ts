import { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateCollaboratorLevel,
  apiCreateProduct,
} from '../../helpers/api-entities';
import { CatalogCostKind } from '../../helpers/catalog-pricing';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { unwrapList } from '../../helpers/response';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 2.12 — Pacote com custo
 * Diagrama: docs/fluxos/negocio-2.12-pacote-com-custo.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §6 (PC-D): E5.
 */

/** Mínimo, festa padrão (valor de fábrica) e máximo do pacote. */
const SIZES = [10, 20, 30] as const;

/**
 * Pintura (R$ 30,00, material R$ 3,00), slime (R$ 35,00, material R$ 6,00 e um
 * tapete de R$ 500,00 para 100 festas, 0,1 por criança) e mágica (R$ 40,00, sem
 * material), de 60 min; quem lidera vale R$ 120,00 e quem não lidera, R$ 100,00.
 */
async function setupCatalog(api: APIRequestContext): Promise<string[]> {
  const suffix = uniqueSuffix();
  await apiCreateCollaboratorLevel(api, { name: `Recreador ${suffix}`, baseValue: 120, canLead: true, order: 1 });
  await apiCreateCollaboratorLevel(api, { name: `Animador ${suffix}`, baseValue: 100, canLead: false, order: 2 });
  const makeup = await apiCreateProduct(api, { name: `Kit de maquiagem ${suffix}`, unitCost: 3 });
  const slime = await apiCreateProduct(api, { name: `Pote de slime ${suffix}`, unitCost: 6 });
  const rug = await apiCreateProduct(api, {
    name: `Tapete de atividades ${suffix}`,
    unitCost: 500,
    isReusable: true,
    lifeExpectancyEvents: 100,
  });
  const activities = [
    await apiCreateActivity(api, {
      name: `Pintura de rosto ${suffix}`,
      status: 'Active',
      price: 30,
      activityProducts: [{ productId: makeup.id, qtyPerChild: 1, isChecklistOnly: false }],
    }),
    await apiCreateActivity(api, {
      name: `Slime colorido ${suffix}`,
      status: 'Active',
      price: 35,
      activityProducts: [
        { productId: slime.id, qtyPerChild: 1, isChecklistOnly: false },
        { productId: rug.id, qtyPerChild: 0.1, isChecklistOnly: true },
      ],
    }),
    await apiCreateActivity(api, { name: `Show de mágica ${suffix}`, status: 'Active', price: 40 }),
  ];
  return activities.map((a) => a.name);
}

/** Pacote calculado de 10 a 30 crianças, 2 colaboradores e 10% de desconto, com as três atividades. */
async function composePackage(page: Page, name: string, activityNames: string[]): Promise<void> {
  await page.goto('/app/packages/new');
  await page.getByTestId('package-form-name').fill(name);
  await page.getByTestId('package-form-collaborators').fill('2');
  await page.getByTestId('package-form-minChildren').fill(String(SIZES[0]));
  await page.getByTestId('package-form-maxChildren').fill(String(SIZES[2]));
  await page.getByTestId('package-form-discount').fill('10');
  await expect(page.getByTestId('package-form-summary-incomplete')).toHaveText(
    'Complete a composição para ver o preço.',
  );

  await expect(page.getByTestId('package-form-add-activity')).toBeEnabled();
  for (const [i, activityName] of activityNames.entries()) {
    await page.getByTestId('package-form-add-activity').click();
    await page.getByTestId(`package-form-activity-${i}`).click();
    await page.getByRole('option', { name: activityName }).click();
    await page.getByTestId(`package-form-quantity-${i}`).fill('1');
  }
  await expect(page.getByTestId('package-form-summary-table')).toBeVisible();
}

/** Uma linha do painel, nas três colunas (mínimo, festa padrão, máximo). */
async function expectColumns(page: Page, row: string, values: readonly [string, string, string]): Promise<void> {
  for (const [i, size] of SIZES.entries()) {
    await expect(page.getByTestId(`package-form-summary-${row}-${size}`)).toHaveText(values[i]!);
  }
}

async function expectTerm(page: Page, kind: CatalogCostKind, values: readonly string[]): Promise<void> {
  // A primeira célula é o rótulo da linha.
  await expect(page.getByTestId(`package-form-summary-term-${kind}`).locator('td')).toHaveText([/./, ...values]);
}

test.describe('Fluxo 2.12 — Pacote com custo', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E5 — §6 itens 4 e 5; cenário 2.12, CF-01 e CF-02.
  test('@crud o painel mostra preço, desconto, custo e sobra para mínimo, festa padrão e máximo', async ({
    authPage,
    authApi,
  }) => {
    const activityNames = await setupCatalog(authApi);
    const name = `Festa completa ${uniqueSuffix()}`;
    await composePackage(authPage, name, activityNames);

    await expectColumns(authPage, 'total', ['R$ 945,00', 'R$ 1.890,00', 'R$ 2.835,00']);
    for (const [i, label] of ['Mínimo', 'Festa padrão', 'Máximo'].entries()) {
      const header = authPage.getByTestId(`package-form-summary-col-${SIZES[i]}`);
      await expect(header).toContainText(label);
      await expect(header).toContainText(`${SIZES[i]} crianças`);
    }
    await expectColumns(authPage, 'per-child', ['R$ 94,50', 'R$ 94,50', 'R$ 94,50']);
    await expectColumns(authPage, 'loose', ['R$ 1.050,00', 'R$ 2.100,00', 'R$ 3.150,00']);
    await expectColumns(authPage, 'discount', ['R$ 105,00 (10%)', 'R$ 210,00 (10%)', 'R$ 315,00 (10%)']);
    await expectColumns(authPage, 'duration', ['180 min', '180 min', '180 min']);

    await expectTerm(authPage, 'Material', ['R$ 90,00', 'R$ 180,00', 'R$ 270,00']);
    // R$ 5,00 por tapete e por festa; 1, 2 e 3 tapetes.
    await expectTerm(authPage, 'ReusableWear', ['R$ 5,00', 'R$ 10,00', 'R$ 15,00']);
    await expectTerm(authPage, 'People', ['R$ 220,00', 'R$ 220,00', 'R$ 220,00']);
    await expectColumns(authPage, 'leftover', ['R$ 630,00', 'R$ 1.480,00', 'R$ 2.330,00']);

    await authPage.getByTestId('package-form-collaborators').fill('0');
    const chargedInBudget = '0: a equipe é cobrada no orçamento';
    await expectTerm(authPage, 'People', [chargedInBudget, chargedInBudget, chargedInBudget]);
    await expectColumns(authPage, 'leftover', ['R$ 850,00', 'R$ 1.700,00', 'R$ 2.550,00']);
    await expectColumns(authPage, 'total', ['R$ 945,00', 'R$ 1.890,00', 'R$ 2.835,00']);

    await authPage.getByTestId('package-form-save').click();
    await expect(snack(authPage, 'Pacote cadastrado')).toBeVisible();
    await authPage.waitForURL(/\/app\/packages\/list(\?|$)/);
    const row = authPage.getByTestId('packages-table').getByRole('row').filter({ hasText: name });
    await expect(row).toContainText(/R\$\s94,50/);
  });

  // E5 — §6 regra 1; cenário 2.12, CE-01.
  test('@crud tirar a última atividade volta a "Complete a composição" e nada é gravado', async ({
    authPage,
    authApi,
  }) => {
    const activityNames = await setupCatalog(authApi);
    await composePackage(authPage, `Festa vazia ${uniqueSuffix()}`, activityNames);

    for (let left = activityNames.length; left > 0; left--) {
      await authPage.getByTestId('package-form-remove-activity-0').click();
      await expect(authPage.locator('[data-testid^="package-form-activity-row-"]')).toHaveCount(left - 1);
    }
    await expect(authPage.getByTestId('package-form-summary-incomplete')).toHaveText(
      'Complete a composição para ver o preço.',
    );
    await expect(authPage.getByTestId('package-form-summary-table')).toHaveCount(0);

    await authPage.getByTestId('package-form-save').click();
    await expect(authPage.getByTestId('package-form-activities-empty-error')).toHaveText(
      'Pacote precisa ter ao menos uma atividade.',
    );
    await expect(authPage).toHaveURL(/\/app\/packages\/new$/);
    expect(await unwrapList(await authApi.get('/api/packages')), 'nenhum pacote gravado').toHaveLength(0);
  });
});
