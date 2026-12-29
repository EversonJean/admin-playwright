import type { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateClient } from '../../helpers/api-entities';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { setupUnassignedPortalCollaborator, tenantDayPlus } from '../../helpers/rain-plan';
import {
  EquipmentUnitListItem,
  apiCreateEquipmentUnitBatch,
  apiCreateRental,
} from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { returnCheckLot } from '../../helpers/return-check';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import {
  ReturnProblem,
  completeRentalReturn,
  createReturnCheckType,
  takeRentalToUse,
} from '../../seeds/lib/return-check';

/**
 * Fluxo: negócio 15.4 — Unidade para revisar
 * Diagrama: docs/fluxos/negocio-15.4-unidade-para-revisar.mmd
 * Plano: docs/implementados/PLANO-CONFERENCIA-AO-GUARDAR.md §9 (CG-G); decisão 52
 *
 * Registro e2e: E26 (o selo nasce na terceira volta com problema e sai com a manutenção)
 * e E27 (quem só consulta e quem não chega à unidade).
 *
 * O spec afirma o plano; divergência é falha de código, não de asserção.
 */

const CANVAS = 'Lona sem furo';
const STAKE = 'Estaca';
const REASON = `falhou '${CANVAS}' 3 vezes em 60 dias`;

interface UnitReview {
  status: string;
  needsReview: boolean;
  needsReviewReason: string | null;
}

async function getReview(api: APIRequestContext, unitId: string): Promise<UnitReview> {
  const res = await api.get(`/api/equipment-units/${unitId}`);
  await assertOk(res, 'GET /api/equipment-units/{id}');
  return readJson<UnitReview>(res);
}

interface RentalsDashboard {
  unitsToReview: Array<{ equipmentUnitId: string; reason: string }>;
  unitsToReviewCount: number;
}

async function getDashboard(api: APIRequestContext): Promise<RentalsDashboard> {
  const res = await api.get('/api/rentals/dashboard');
  await assertOk(res, 'GET /api/rentals/dashboard');
  return readJson<RentalsDashboard>(res);
}

/** Uma unidade cujo tipo tem o passo que falha e estacas contadas na volta. */
async function setupUnit(api: APIRequestContext, tenantId: string): Promise<{ unit: EquipmentUnitListItem; clientId: string }> {
  enableFeatureFlagDirect(tenantId, 'feature_equipment_rental');
  await apiCompleteOnboarding(api);
  const lot = returnCheckLot(api);
  const equipmentTypeId = await createReturnCheckType(lot, {
    name: `Pula-pula da revisão ${lot.id}`,
    code: 'RVO',
    category: 'Inflatable',
    stakes: 4,
    steps: [{ title: CANVAS, category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'NoteOnly' }],
  });
  const [unit] = await apiCreateEquipmentUnitBatch(api, { equipmentTypeId, quantity: 1, assetCodePrefix: 'RVO-' });
  return { unit: unit!, clientId: (await apiCreateClient(api)).id };
}

/** A unidade sai numa locação e volta com o problema, com a conferência concluída `daysAgo` dias atrás. */
async function returnWithProblem(
  api: APIRequestContext,
  setup: { unit: EquipmentUnitListItem; clientId: string },
  daysAgo: number,
  problem: Omit<ReturnProblem, 'unitId'> = { outcome: 'MinorWear', itemTitle: CANVAS },
): Promise<string> {
  const lot = returnCheckLot(api);
  const rental = await apiCreateRental(api, {
    clientId: setup.clientId,
    deliveryDate: tenantDayPlus(-daysAgo),
    unitIds: [setup.unit.id],
  });
  await takeRentalToUse(lot, rental.id);
  await completeRentalReturn(lot, rental.id, [{ unitId: setup.unit.id, ...problem }], daysAgo);
  return rental.id;
}

test.describe('Negócio 15.4 — Unidade para revisar', () => {
  test('@flow E26: at the third return with the same step failing the unit gets the seal, the filter and the dashboard, and the history shows the missing part; the maintenance opened by the seal takes it off the dashboard keeping the seal, and completing it takes the seal too', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(360_000);
    const setup = await setupUnit(authApi, tenant.tenantId);
    const { unit } = setup;
    // Fora dos 60 dias: entra no histórico, e não na conta do selo.
    const missingParts = await returnWithProblem(authApi, setup, 70, {
      outcome: 'MissingParts',
      itemTitle: STAKE,
      missingQuantity: 2,
      notes: 'Ficaram enterradas no gramado',
    });
    const failed = [await returnWithProblem(authApi, setup, 20), await returnWithProblem(authApi, setup, 10)];
    expect(await getReview(authApi, unit.id), 'duas voltas ainda não bastam').toMatchObject({ needsReview: false });
    expect((await getDashboard(authApi)).unitsToReviewCount).toBe(0);
    failed.push(await returnWithProblem(authApi, setup, 5));
    expect(await getReview(authApi, unit.id)).toMatchObject({ needsReview: true, needsReviewReason: REASON });

    // O painel, o filtro e a unidade.
    await page.goto('/app/rentals');
    await expect(page.getByTestId(`rentals-dashboard-unit-to-review-${unit.id}`)).toContainText(REASON, { timeout: 30_000 });
    await expect(page.getByTestId('rentals-dashboard-units-to-review-count')).toContainText('1');
    await page.getByTestId('rentals-dashboard-units-to-review-link').click();
    await page.waitForURL(/needsReview=true/);
    await expect(page.getByTestId(`equipment-unit-review-${unit.id}`)).toContainText(REASON);
    await page.getByTestId(`equipment-unit-review-${unit.id}`).click();
    await page.waitForURL(new RegExp(`/app/rentals/equipment-units/${unit.id}`));
    await expect(page.getByTestId('eu-review')).toContainText('Revisar unidade');
    await expect(page.getByTestId('eu-review')).toContainText(REASON);

    await page.getByRole('tab', { name: 'Histórico da volta', exact: true }).click();
    const rows = page.locator('[data-testid^="eu-history-item-"]');
    await expect(rows).toHaveCount(4);
    for (const [i, rentalId] of [...failed].reverse().entries()) {
      await expect(rows.nth(i), 'da mais nova para a mais antiga').toHaveAttribute('data-testid', `eu-history-item-${rentalId}`);
      await expect(rows.nth(i)).toContainText(`Passo que falhou: ${CANVAS}`);
    }
    const oldest = page.getByTestId(`eu-history-item-${missingParts}`);
    await expect(oldest).toContainText('Faltaram peças');
    await expect(oldest).toContainText(`Faltaram 2 de "${STAKE}"`);
    await expect(oldest).toContainText('Ficaram enterradas no gramado');

    // Decisão 52: a manutenção começando hoje tira do painel e mantém o selo.
    await page.getByTestId('eu-review-maintenance').click();
    await expect(page.getByTestId('maint-type')).toContainText('Corretiva');
    await expect(page.locator('textarea[formControlName="description"]')).toHaveValue(new RegExp(REASON));
    await page.locator('input[formControlName="startDate"]').fill(tenantDayPlus(0));
    await page.getByTestId('maint-submit').click();
    await expect(snack(page, 'Manutenção registrada.')).toBeVisible();
    await expect(page.getByTestId('eu-review')).toContainText(REASON);
    await expect(page.getByTestId('eu-review-maintenance')).toHaveCount(0);
    expect(await getReview(authApi, unit.id)).toMatchObject({ status: 'InMaintenance', needsReview: true });
    expect((await getDashboard(authApi)).unitsToReviewCount, 'sai do painel').toBe(0);

    const records = await authApi.get(`/api/maintenance-records?equipmentUnitId=${unit.id}`);
    await assertOk(records, 'GET /api/maintenance-records');
    const open = (await unwrapList<{ id: string; type: string }>(records)).find((m) => m.type === 'Corrective')!;
    await page.goto('/app/rentals/maintenance/list');
    await page.getByTestId(`maintenance-complete-${open.id}`).click();
    await page.getByTestId('maintenance-complete-submit').click();
    await expect(snack(page, 'Manutenção concluída.')).toBeVisible();
    expect(await getReview(authApi, unit.id)).toMatchObject({ needsReview: false, needsReviewReason: null });
    expect((await getDashboard(authApi)).unitsToReviewCount).toBe(0);
    await page.goto(`/app/rentals/equipment-units/${unit.id}`);
    await expect(page.getByTestId('eu-submit')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('eu-review')).toHaveCount(0);
    await page.getByRole('tab', { name: 'Histórico da volta', exact: true }).click();
    await expect(rows, 'o histórico continua').toHaveCount(4);
  });

  test('@flow E27: the financial user sees the seal and the history without opening maintenance; the Portal collaborator and another company, also with the rental, do not reach the unit nor see it on the dashboard', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(360_000);
    const setup = await setupUnit(authApi, tenant.tenantId);
    const { unit } = setup;
    for (const daysAgo of [20, 10, 5]) await returnWithProblem(authApi, setup, daysAgo);
    const unitRoute = `/app/rentals/equipment-units/${unit.id}`;
    const maintenance = {
      equipmentUnitId: unit.id,
      type: 'Corrective',
      description: 'Revisar unidade (E2E)',
      startDate: tenantDayPlus(0),
    };

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const { portal } = await setupUnassignedPortalCollaborator(authApi, tenant.tenantId);
    const company = await signupNewTenant();
    enableFeatureFlagDirect(company.tenantId, 'feature_equipment_rental');
    const companyApi = await createBearerApiContext(company.accessToken);
    await apiCompleteOnboarding(companyApi);
    const views = [];
    try {
      const reader = await openSessionPage(browser, financial.tokens);
      views.push(reader);
      await reader.page.goto(unitRoute);
      await expect(reader.page.getByTestId('eu-review')).toContainText(REASON, { timeout: 30_000 });
      await expect(reader.page.getByTestId('eu-review-maintenance')).toHaveCount(0);
      await expect(reader.page.getByTestId('eu-submit')).toHaveCount(0);
      await reader.page.getByRole('tab', { name: 'Histórico da volta', exact: true }).click();
      await expect(reader.page.locator('[data-testid^="eu-history-item-"]')).toHaveCount(3);
      expect((await financial.api.post('/api/maintenance-records', { data: maintenance })).status()).toBe(403);

      const collaborator = await openSessionPage(browser, portal.tokens);
      views.push(collaborator);
      await collaborator.page.goto(unitRoute);
      await collaborator.page.waitForURL(/\/portal/);
      for (const path of [`/api/equipment-units/${unit.id}`, `/api/equipment-units/${unit.id}/return-history`, '/api/rentals/dashboard']) {
        expect((await portal.api.get(path)).status(), `colaborador: ${path}`).toBe(403);
      }

      const stranger = await openSessionPage(browser, company);
      views.push(stranger);
      await stranger.page.goto(unitRoute);
      await expect(stranger.page.getByText('Unidade de equipamento não encontrada.').first()).toBeVisible({ timeout: 30_000 });
      await expect(stranger.page.getByTestId('eu-review')).toHaveCount(0);
      await stranger.page.goto('/app/rentals');
      await expect(stranger.page.getByTestId('rentals-dashboard-units-to-review-empty')).toBeVisible({ timeout: 30_000 });
      for (const path of [`/api/equipment-units/${unit.id}`, `/api/equipment-units/${unit.id}/return-history`]) {
        const res = await companyApi.get(path);
        expect(res.status(), `outra empresa: ${path}`).toBe(404);
        expect(await apiErrorCodes(res)).toContain('EquipmentUnit.NotFound');
      }
      expect((await getDashboard(companyApi)).unitsToReviewCount).toBe(0);
      expect((await getDashboard(authApi)).unitsToReview.map((u) => u.equipmentUnitId)).toEqual([unit.id]);
    } finally {
      for (const view of views) await view.context.close();
      await financial.api.dispose();
      await portal.api.dispose();
      await companyApi.dispose();
    }
  });
});
