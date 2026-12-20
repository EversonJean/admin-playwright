import { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, openPageWithTokens, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateActivity, apiCreatePackage } from '../../helpers/api-entities';
import {
  expectMaskedMoney,
  openActivityPrice,
  openPriceTable,
  priceTableRows,
} from '../../helpers/catalog-pricing';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 2.15 — Atividade com valor por festa
 * Diagrama: docs/fluxos/negocio-2.15-atividade-com-valor-por-festa.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §9 (PC-G): E11, E34 e E35. O
 * orçamento, a festa e o aditivo (E10) estão em fluxos-completos/42.
 */

interface SavedActivity extends Record<string, unknown> {
  price: number;
  priceMode: 'PerChild' | 'PerParty';
}

async function savedActivity(api: APIRequestContext, activityId: string): Promise<SavedActivity> {
  const res = await api.get(`/api/activities/${activityId}`);
  await assertOk(res, 'GET /api/activities/{id}');
  return readJson<SavedActivity>(res);
}

/** O PUT que a tela mandaria para esta atividade sem material, só com o modo trocado. */
function updateBody(activity: SavedActivity, priceMode: SavedActivity['priceMode']): Record<string, unknown> {
  return {
    name: activity.name,
    category: activity.category,
    price: activity.price,
    minAge: activity.minAge,
    maxAge: activity.maxAge,
    durationMinutes: activity.durationMinutes,
    minChildren: activity.minChildren,
    maxChildren: activity.maxChildren,
    description: activity.description,
    status: activity.status,
    activityProducts: [],
    rainSubstituteActivityIds: [],
    filledByRepertoire: false,
    priceMode,
  };
}

/** Mágico de palco: R$ 390,00 por festa, sem material. */
function createMagician(api: APIRequestContext, suffix = uniqueSuffix()) {
  return apiCreateActivity(api, {
    name: `Mágico de palco ${suffix}`,
    status: 'Active',
    price: 390,
    priceMode: 'PerParty',
    dedicatedPeople: 0,
  });
}

test.describe('Fluxo 2.15 — Atividade com valor por festa', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // E11 — §9 item 5 e regra 3 (D40); cenário 2.15, CE-03.
  test('E11 @crud a atividade de um pacote calculado não vira "Por festa": a recusa nomeia o pacote', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const painting = await apiCreateActivity(authApi, {
      name: `Pintura artística ${suffix}`,
      status: 'Active',
      price: 30,
      dedicatedPeople: 0,
    });
    const combo = await apiCreatePackage(authApi, {
      name: `Combo pintura ${suffix}`,
      activityIds: [painting.id],
      pricing: { pricingStrategy: 'Calculated', discountPercentage: 10 },
    });

    await openActivityPrice(authPage, painting.id);
    await authPage.getByTestId('activity-form-price-mode').click();
    await expect(authPage.getByRole('option')).toHaveText(['Por criança', 'Por festa (valor fixo)']);
    await authPage.getByTestId('activity-form-price-mode-PerParty').click();
    await expect(authPage.getByTestId('activity-form-price-label')).toHaveText('Preço da festa');
    await authPage.getByTestId('activity-form-save').click();
    await expect(
      snack(
        authPage,
        `'${painting.name}' está no pacote '${combo.name}', que soma o preço por criança das atividades. ` +
          'Troque a estratégia do pacote ou tire a atividade dele antes de cobrar por festa.',
      ),
    ).toBeVisible();

    expect(await savedActivity(authApi, painting.id)).toMatchObject({ price: 30, priceMode: 'PerChild' });
    await openActivityPrice(authPage, painting.id);
    await expect(authPage.getByTestId('activity-form-price-mode')).toContainText('Por criança');
  });

  // E11 — §9 item 5 e regra 4 (D40); cenário 2.15, CE-04 e CF-03.
  test('E11 @crud o pacote calculado recusa a atividade por festa no painel e no salvar; com "Preço fechado" ele salva', async ({
    authPage,
    authApi,
  }) => {
    const magician = await createMagician(authApi);
    const name = `Pacote mágico ${uniqueSuffix()}`;
    const refusal =
      `Pacote com preço calculado soma o preço por criança das atividades, e '${magician.name}' é cobrada por festa. ` +
      "Use 'Fixo por criança' ou 'Preço fechado', ou tire a atividade.";
    const savedStrategies = async () =>
      (await unwrapList<{ name: string; pricingStrategy: string }>(await authApi.get('/api/packages')))
        .filter((p) => p.name === name)
        .map((p) => p.pricingStrategy);

    await authPage.goto('/app/packages/new');
    await authPage.getByTestId('package-form-name').fill(name);
    await authPage.getByTestId('package-form-collaborators').fill('1');
    await authPage.getByTestId('package-form-minChildren').fill('10');
    await authPage.getByTestId('package-form-maxChildren').fill('30');
    await authPage.getByTestId('package-form-discount').fill('10');
    await expect(authPage.getByTestId('package-form-add-activity')).toBeEnabled();
    await authPage.getByTestId('package-form-add-activity').click();
    await authPage.getByTestId('package-form-activity-0').click();
    const option = authPage.getByRole('option').filter({ hasText: magician.name });
    await expect(option).toContainText(/R\$\s390,00 por festa/);
    await option.click();
    await authPage.getByTestId('package-form-quantity-0').fill('1');

    await expect(authPage.getByTestId('package-form-summary-refused')).toHaveText(refusal);
    await authPage.getByTestId('package-form-save').click();
    await expect(snack(authPage, refusal)).toBeVisible();
    expect(await savedStrategies(), 'nada é gravado').toEqual([]);

    await authPage.getByTestId('package-form-strategy').click();
    await authPage.getByRole('option', { name: 'Preço fechado (com extra acima do limite)', exact: true }).click();
    await authPage.getByTestId('package-form-flatPrice').fill('90000');
    await authPage.getByTestId('package-form-flatMaxChildren').fill('20');
    await authPage.getByTestId('package-form-extra').fill('3000');
    await expect(authPage.getByTestId('package-form-summary-refused')).toHaveCount(0);
    await authPage.getByTestId('package-form-save').click();
    await expect(snack(authPage, 'Pacote cadastrado')).toBeVisible();
    await authPage.waitForURL(/\/app\/packages\/list(\?|$)/);
    expect(await savedStrategies()).toEqual(['FixedFlat']);
  });

  // E34 — §9 "Testes" (permissão); cenário 2.15, CE-05.
  test('E34 @flow o Financeiro vê "Por festa" e o preço sem salvar, e pela API a mudança do modo é 403', async ({
    authApi,
    tenant,
    browser,
  }) => {
    const magician = await createMagician(authApi);
    const before = await savedActivity(authApi, magician.id);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const { page, context } = await openSessionPage(browser, financial.tokens);
    try {
      await page.goto('/app/activities/list');
      await expect(page.getByTestId(`activities-list-price-basis-${magician.id}`)).toHaveText('por festa');
      await expect(page.getByTestId('activities-new')).toHaveCount(0);
      await expect(page.getByTestId(`activities-edit-${magician.id}`)).toHaveCount(0);

      await openActivityPrice(page, magician.id);
      await expect(page.getByTestId('activity-form-price-mode')).toContainText('Por festa (valor fixo)');
      await expect(page.getByTestId('activity-form-price-label')).toHaveText('Preço da festa');
      await expectMaskedMoney(page.getByTestId('activity-form-price'), '390,00');
      await expect(page.getByTestId('activity-price-card-price')).toHaveText('R$ 390,00 por festa');
      await expect(page.getByTestId('activity-form-save')).toBeDisabled();

      const put = await financial.api.put(`/api/activities/${magician.id}`, { data: updateBody(before, 'PerChild') });
      expect(put.status(), 'Financeiro sem activities.update').toBe(403);
    } finally {
      await context.close();
      await financial.api.dispose();
    }
    expect(await savedActivity(authApi, magician.id), 'nada muda').toEqual(before);
  });

  // E35 — §9 "Testes" (cross-tenant); cenário 2.15, CE-08.
  test('E35 @flow o dono de outra empresa não vê a atividade, e mudar o modo dela pela API é 404', async ({
    authApi,
    browser,
  }) => {
    test.setTimeout(120_000);
    const suffix = uniqueSuffix();
    const magician = await createMagician(authApi, suffix);
    const bracelets = await apiCreateActivity(authApi, {
      name: `Oficina de pulseiras ${suffix}`,
      status: 'Active',
      price: 20,
    });
    const before = await savedActivity(authApi, bracelets.id);

    const otherTenant = await signupNewTenant();
    const otherApi = await createBearerApiContext(otherTenant.accessToken);
    const otherPage = await openPageWithTokens(browser, otherTenant);
    try {
      await apiCompleteOnboarding(otherApi);
      const own = await createMagician(otherApi);

      await otherPage.goto('/app/activities/list');
      await expect(otherPage.getByTestId(`activities-list-price-basis-${own.id}`)).toHaveText('por festa');
      await expect(otherPage.getByTestId(`activities-list-price-basis-${magician.id}`)).toHaveCount(0);
      await otherPage.getByTestId('activities-search').fill(magician.name);
      await expect(otherPage.getByTestId('activities-empty')).toContainText('Nenhuma atividade encontrada.');

      await openPriceTable(otherPage);
      await expect(priceTableRows(otherPage)).toHaveCount(1);
      await expect(otherPage.getByTestId(`price-table-row-${own.id}`)).toBeVisible();

      await otherPage.goto(`/app/activities/${magician.id}`);
      await expect(otherPage.getByTestId('activity-form-load-error')).toContainText('Atividade não encontrada.');

      const put = await otherApi.put(`/api/activities/${bracelets.id}`, { data: updateBody(before, 'PerParty') });
      expect(put.status()).toBe(404);
      expect(await apiErrorCodes(put)).toContain('Activity.NotFound');
    } finally {
      await otherPage.context().close();
      await otherApi.dispose();
    }
    expect(await savedActivity(authApi, bracelets.id), 'nada muda').toEqual(before);
  });
});
