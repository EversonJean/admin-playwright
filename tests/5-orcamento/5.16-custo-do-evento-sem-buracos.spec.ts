import { APIRequestContext, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateProduct } from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  publicAcceptBody,
} from '../../helpers/api-event-flow';
import {
  apiCreatePricedBudget,
  apiGetBudgetPricing,
  apiListClientEvents,
  leaveDraftOnScreen,
  openBudgetForm,
  openEventCost,
  openInNewTab,
  setupCostAndLimits,
} from '../../helpers/budget-pricing';
import { openActivityPrice, partyTerm } from '../../helpers/catalog-pricing';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { uniquePointNear } from '../../helpers/fake-providers';
import { apiGetMaterialLines, openMaterialsTab } from '../../helpers/material-margin';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiCreateEquipmentType, apiCreateEquipmentUnit } from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { loginAsRole, openSessionPage, withSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import { addressAt } from '../../helpers/week-staffing';

/**
 * Fluxo: 5.16 — Custo do evento sem buracos
 * Diagrama: docs/fluxos/negocio-5.16-custo-do-evento-sem-buracos.mmd
 *
 * E7, E36, E37, E38 e E39 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§6,
 * PO-D, Etapa 380). Equipe de 2 pessoas = R$ 250,00, imposto de 6% e brinquedo a
 * R$ 250,00 a diária.
 */

const RENTAL_ADD_ON = 'feature_equipment_rental';

/** Add-on de locação (por SQL, antes de qualquer leitura do plano), níveis e imposto. */
async function setupRentalCompany(api: APIRequestContext, tenantId: string): Promise<void> {
  enableFeatureFlagDirect(tenantId, RENTAL_ADD_ON);
  await apiCompleteOnboarding(api);
  await setupCostAndLimits(api);
}

/** Brinquedo com `units` unidades, sem custo por locação quando `costPerRental` não vem. */
async function createToy(api: APIRequestContext, name: string, units: number, costPerRental?: number) {
  const type = await apiCreateEquipmentType(api, { name, costPerRental });
  for (let i = 0; i < units; i++) await apiCreateEquipmentUnit(api, type.id);
  return type;
}

/** O endereço que o brinquedo exige para o orçamento sair do rascunho. */
const venue = () => addressAt(uniquePointNear({ lat: -25.4284, lng: -49.2733 }), 'Centro');

/** Na tela do tipo, já aberta: aba "Preço e taxas", novo custo por locação e "Salvar". */
async function saveCostPerRental(page: Page, cost: string): Promise<void> {
  await page.getByRole('tab', { name: 'Preço e taxas', exact: true }).click({ timeout: 45_000 });
  await page.getByTestId('et-cost-per-rental').fill(cost);
  await page.getByTestId('et-submit').click();
  await expect(snack(page, 'Tipo atualizado.')).toBeVisible();
}

async function openToy(page: Page, typeId: string): Promise<void> {
  await page.goto(`/app/rentals/equipment-types/${typeId}`);
  await expect(page.getByTestId('et-name')).toBeVisible({ timeout: 45_000 });
}

const uncosted = (page: Page, name: string) => page.getByTestId('uncosted-cost-line').filter({ hasText: name });

test.describe('Fluxo 5.16 — Custo do evento sem buracos', () => {
  test.describe.configure({ timeout: 180_000 });

  // E7 — §6 itens 2 e 3; cenário 5.16, CF-01 e CF-04.
  test('E7 @flow o custo por locação entra na margem, congela no evento aceito, e o custo novo só vale para o orçamento seguinte', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    await setupRentalCompany(authApi, tenant.tenantId);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const toy = await createToy(authApi, `Cama elástica ${uniqueSuffix()}`, 2, 40);
    const equipmentLines = [{ equipmentTypeId: toy.id, quantity: 2 }];
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id], address: venue(), equipmentLines });

    await openBudgetForm(authPage, budget.id, 'R$ 1.500,00');
    await expect(authPage.getByTestId('budget-cost-term-Equipment')).toHaveText('R$ 80,00');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 1.080,00');
    await expect(authPage.getByTestId('budget-cost-uncosted')).toHaveCount(0);
    expect((await leaveDraftOnScreen(authPage, budget.id, 'accept')).status).toBe(200);
    const [event] = await apiListClientEvents(authApi, budget.clientId);

    const expectFrozenCost = async () => {
      await openEventCost(authPage, event!.id);
      await expect(authPage.getByTestId('event-cost-frozen-badge')).toBeVisible();
      await expect(authPage.getByTestId('event-cost-term-Equipment')).toHaveText('R$ 80,00');
      await expect(authPage.getByTestId('event-cost-margin')).toContainText('R$ 1.080,00');
    };
    await expectFrozenCost();

    await openToy(authPage, toy.id);
    await saveCostPerRental(authPage, '55');
    await expectFrozenCost();

    const next = await apiCreatePricedBudget(authApi, {
      activityIds: [activity.id],
      address: venue(),
      equipmentLines,
      eventDate: tenantDayPlus(37),
    });
    await openBudgetForm(authPage, next.id, 'R$ 1.500,00');
    await expect(authPage.getByTestId('budget-cost-term-Equipment')).toHaveText('R$ 110,00');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 1.050,00');
  });

  // E36 — §6 itens 1, 2 e 5; cenário 5.16, CF-01, CE-02 e CE-03.
  test('E36 @flow brinquedo e material sem custo aparecem com o link do cadastro e o piso é parcial; informado o custo pelo link, o brinquedo sai da lista e a margem cai', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    await setupRentalCompany(authApi, tenant.tenantId);
    const suffix = uniqueSuffix();
    const glue = await apiCreateProduct(authApi, { name: `Cola branca ${suffix}`, unitCost: 0 });
    const activity = await apiCreateActivity(authApi, {
      price: 50,
      activityProducts: [{ productId: glue.id, qtyPerChild: 1, isChecklistOnly: false }],
    });
    const toy = await createToy(authApi, `Cama elástica ${suffix}`, 2);
    const budget = await apiCreatePricedBudget(authApi, {
      activityIds: [activity.id],
      address: venue(),
      equipmentLines: [{ equipmentTypeId: toy.id, quantity: 2 }],
    });
    const floor = authPage.getByTestId('budget-cost-floor');

    await openBudgetForm(authPage, budget.id, 'R$ 1.500,00');
    await expect(uncosted(authPage, toy.name)).toContainText('R$ 500,00 de receita, sem custo cadastrado');
    await expect(uncosted(authPage, glue.name)).toContainText('custo não informado');
    await expect(uncosted(authPage, glue.name)).not.toContainText('de receita');
    await expect(floor).toContainText('Piso de pelo menos R$ 265,96: não inclui o custo de');
    await expect(floor).toContainText(toy.name);
    await expect(floor).toContainText(glue.name);
    await expect(authPage.getByTestId('budget-cost-term-Equipment')).toHaveText('R$ 0,00');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 1.160,00');

    const productTab = await openInNewTab(authPage, uncosted(authPage, glue.name).getByTestId('uncosted-cost-line-link'));
    await expect(productTab).toHaveURL(new RegExp(`/app/products/${glue.id}$`), { timeout: 45_000 });
    await expect(productTab.getByTestId('product-form-page')).toBeVisible({ timeout: 45_000 });
    await productTab.close();

    const toyTab = await openInNewTab(authPage, uncosted(authPage, toy.name).getByTestId('uncosted-cost-line-link'));
    await expect(toyTab).toHaveURL(new RegExp(`/app/rentals/equipment-types/${toy.id}$`), { timeout: 45_000 });
    await saveCostPerRental(toyTab, '40');
    await toyTab.close();
    await expect(authPage.getByTestId('budget-form-page'), 'o orçamento continua aberto').toBeVisible();

    await openBudgetForm(authPage, budget.id, 'R$ 1.500,00');
    await expect(authPage.getByTestId('budget-cost-term-Equipment')).toHaveText('R$ 80,00');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 1.080,00');
    await expect(uncosted(authPage, toy.name)).toHaveCount(0);
    await expect(uncosted(authPage, glue.name)).toHaveCount(1);
    await expect(floor, 'falta só a cola').toHaveText(
      `Piso de pelo menos R$ 351,06: não inclui o custo de ${glue.name}`,
    );
  });

  // E37 — §6 item 6; cenário 5.16, CF-02 e "O que conferir em outras telas".
  test('E37 @flow pote de R$ 30,00 que rende 60 crianças custa R$ 10,00 na festa de 20 no cadastro, no orçamento, no evento e na aba Materiais', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const suffix = uniqueSuffix();
    const paint = await apiCreateProduct(authApi, { name: `Tinta facial ${suffix}`, unit: 'pote', unitCost: 30 });
    const activity = await apiCreateActivity(authApi, {
      price: 50,
      status: 'Active',
      activityProducts: [{ productId: paint.id, qtyPerChild: 0, childrenPerUnit: 60, isChecklistOnly: false }],
    });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] });

    await openActivityPrice(authPage, activity.id);
    await expect(authPage.getByTestId('activity-price-card-party-title')).toContainText('20 crianças');
    await expect(partyTerm(authPage, 'Material')).toContainText(/R\$\s10,00/);

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await expect(authPage.getByTestId('budget-cost-term-Material')).toHaveText('R$ 10,00');
    expect((await leaveDraftOnScreen(authPage, budget.id, 'accept')).status).toBe(200);
    const [event] = await apiListClientEvents(authApi, budget.clientId);

    await openEventCost(authPage, event!.id);
    await expect(authPage.getByTestId('event-cost-term-Material')).toHaveText('R$ 10,00');

    await openMaterialsTab(authPage, event!.id);
    const line = (await apiGetMaterialLines(authApi, event!.id)).find((l) => l.productId === paint.id);
    expect(line).toMatchObject({ predictedQty: 0.333, totalCost: 10 });
    await expect(authPage.getByTestId(`materials-predicted-qty-${line!.id}`)).toHaveText('0,333 pote');
    await expect(authPage.getByTestId('materials-total-cost')).toContainText('R$ 10,00');
  });

  // E39 — §6 "Testes" (permissão); cenário 5.16, CE-09.
  test('E39 @flow o Financeiro consulta o custo por locação sem mudar, na tela e pela API', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await setupRentalCompany(authApi, tenant.tenantId);
    const toy = await createToy(authApi, `Cama elástica ${uniqueSuffix()}`, 1, 40);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, financial, async (page) => {
      await openToy(page, toy.id);
      await page.getByRole('tab', { name: 'Preço e taxas', exact: true }).click();
      await expect(page.getByTestId('et-cost-per-rental')).toHaveValue('40');
      await expect(page.getByTestId('et-cost-per-rental')).not.toBeEditable();
      await expect(page.getByTestId('et-submit')).toHaveCount(0);

      const current = await financial.api.get(`/api/equipment-types/${toy.id}`);
      await assertOk(current, 'GET /api/equipment-types/{id}');
      const update = await financial.api.put(`/api/equipment-types/${toy.id}`, {
        data: { ...(await readJson<Record<string, unknown>>(current)), costPerRental: 1 },
      });
      expect(update.status()).toBe(403);
    });
    const after = await authApi.get(`/api/equipment-types/${toy.id}`);
    expect((await readJson<{ costPerRental: number }>(after)).costPerRental).toBe(40);
  });

  // E39 — §6 "Testes" (add-on); cenário 5.16, CE-05.
  test('E39 @flow a empresa sem locação não abre o cadastro de brinquedos nem vê o termo no orçamento', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] });

    const list = await authApi.get('/api/equipment-types');
    expect(list.status()).toBe(403);
    expect(await apiErrorCodes(list)).toEqual(['Entitlement.NotIncludedInPlan']);

    await authPage.goto('/app/rentals/equipment-types');
    await expect(authPage.getByText('Locação de equipamentos não está disponível')).toBeVisible({ timeout: 45_000 });

    await openBudgetForm(authPage, budget.id, 'R$ 1.000,00');
    await expect(authPage.getByTestId('budget-cost-term-Team')).toHaveText('R$ 250,00');
    await expect(authPage.getByTestId('budget-cost-term-Equipment')).toHaveCount(0);
  });
});

twoTenantsTest.describe('Fluxo 5.16 — Isolamento entre empresas', () => {
  twoTenantsTest.describe.configure({ timeout: 180_000 });

  // E38 — §6 item 2 e "Testes" (aceite anônimo); cenário 5.16, CE-08.
  twoTenantsTest(
    'E38 @flow custo do brinquedo acima do preço recusa o envio e o fechar; corrigido, o aceite pelo link público congela o custo da própria empresa',
    async ({ apiA, apiB, tenantA, tenantB, browser }) => {
      const name = `Piscina de bolinhas ${uniqueSuffix()}`;
      await setupRentalCompany(apiB, tenantB.tenantId);
      await createToy(apiB, name, 1, 999);

      await setupRentalCompany(apiA, tenantA.tenantId);
      const activity = await apiCreateActivity(apiA, { price: 50 });
      const toy = await createToy(apiA, name, 1, 1000);
      const budget = await apiCreatePricedBudget(apiA, {
        activityIds: [activity.id],
        address: venue(),
        equipmentLines: [{ equipmentTypeId: toy.id, quantity: 1 }],
      });

      const owner = await openSessionPage(browser, tenantA);
      try {
        await openBudgetForm(owner.page, budget.id, 'R$ 1.250,00');
        await expect(owner.page.getByTestId('budget-cost-margin')).toContainText('-R$ 75,00');
        for (const action of ['send', 'accept'] as const) {
          const refused = await leaveDraftOnScreen(owner.page, budget.id, action);
          expect(refused.status, action).toBe(409);
          expect(refused.body.errors?.map((e) => e.code), action).toEqual(['Budget.NegativeMargin']);
          await expect(snack(owner.page, 'Este orçamento fecha no prejuízo')).toBeVisible();
          expect((await apiGetBudgetPricing(apiA, budget.id)).status).toBe('Draft');
          expect(await apiListClientEvents(apiA, budget.clientId), 'nenhum evento criado').toEqual([]);
        }

        await openToy(owner.page, toy.id);
        await saveCostPerRental(owner.page, '40');
        const token = extractTokenFromPublicUrl((await apiSendBudget(apiA, budget.id)).publicUrl);
        const publicApi = await createPublicApiContext();
        let eventId: string;
        try {
          // Endereço nulo = o do orçamento.
          ({ eventId } = await apiAcceptPublicBudget(publicApi, token, { ...publicAcceptBody(), address: null }));
        } finally {
          await publicApi.dispose();
        }

        await openEventCost(owner.page, eventId);
        await expect(owner.page.getByTestId('event-cost-frozen-badge')).toBeVisible();
        await expect(owner.page.getByTestId('event-cost-term-Equipment')).toHaveText('R$ 40,00');
        await expect(owner.page.getByTestId('event-cost-margin')).toContainText('R$ 885,00');
      } finally {
        await owner.context.close();
      }
    },
  );

  // E39 — §6 "Testes" (cross-tenant); cenário 5.16, CE-06.
  twoTenantsTest(
    'E39 @flow o custo do brinquedo da empresa B não entra no orçamento da A',
    async ({ apiA, apiB, tenantA, tenantB, browser }) => {
      const name = `Piscina de bolinhas ${uniqueSuffix()}`;
      await setupRentalCompany(apiB, tenantB.tenantId);
      const toyB = await createToy(apiB, name, 1, 999);

      await setupRentalCompany(apiA, tenantA.tenantId);
      const activity = await apiCreateActivity(apiA, { price: 50 });
      const toy = await createToy(apiA, name, 1);
      const budget = await apiCreatePricedBudget(apiA, {
        activityIds: [activity.id],
        address: venue(),
        equipmentLines: [{ equipmentTypeId: toy.id, quantity: 1 }],
      });
      expect((await apiA.get(`/api/equipment-types/${toyB.id}`)).status(), 'o cadastro da B não abre na A').toBe(404);

      const owner = await openSessionPage(browser, tenantA);
      try {
        await openBudgetForm(owner.page, budget.id, 'R$ 1.250,00');
        await expect(owner.page.getByTestId('budget-cost-term-Equipment')).toHaveText('R$ 0,00');
        await expect(uncosted(owner.page, name)).toContainText('R$ 250,00 de receita, sem custo cadastrado');
        await expect(owner.page.getByTestId('budget-cost-margin')).toContainText('R$ 925,00');
      } finally {
        await owner.context.close();
      }
    },
  );
});
