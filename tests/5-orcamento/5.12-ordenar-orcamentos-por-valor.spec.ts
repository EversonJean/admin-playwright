import type { APIRequestContext, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiCreatePackage,
  CreatedEntity,
} from '../../helpers/api-entities';
import { apiCreateBudget, apiGetBudget } from '../../helpers/api-event-flow';
import { assertOk, readJson } from '../../helpers/response';

/**
 * Fluxo: 5.12 — Ordenar e filtrar orçamentos por valor
 * Diagrama: docs/fluxos/negocio-5.12-ordenar-orcamentos-por-valor.mmd
 *
 * E20: a lista de orçamentos ordena por Total e filtra por faixa de valor no
 * banco, com contagem e página no SQL (regra 3); mudar o preço da atividade de
 * um pacote reordena a lista depois da propagação pelo evento de integração
 * (regra 2a), e o valor exibido na lista é sempre o do detalhe (regra 4).
 *
 * Três orçamentos, cada um com um pacote de uma atividade de preço diferente.
 * O tenant é novo (fixture): a lista só tem os três.
 */

interface BudgetListPage {
  items: Array<{ id: string; total: number }>;
  total: number;
}

/** GET /api/budgets com ordenação e filtros de valor. */
async function apiListBudgets(
  api: APIRequestContext,
  query: { sortBy?: string; sortDescending?: boolean; minTotal?: number; maxTotal?: number; page?: number; pageSize?: number },
): Promise<BudgetListPage> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  const res = await api.get(`/api/budgets?${params.toString()}`);
  await assertOk(res, 'GET /api/budgets');
  return readJson<BudgetListPage>(res);
}

async function detailTotal(api: APIRequestContext, budgetId: string): Promise<number> {
  return ((await apiGetBudget(api, budgetId)) as unknown as { total: number }).total;
}

/** PUT /api/activities/{id} é estado completo: relê o cadastro e troca só o preço por criança. */
async function apiSetActivityPrice(api: APIRequestContext, activityId: string, pricePerChild: number): Promise<void> {
  const get = await api.get(`/api/activities/${activityId}`);
  await assertOk(get, 'GET /api/activities/{id}');
  const a = await readJson<{
    name: string;
    category: string;
    description: string | null;
    minAge: number;
    maxAge: number;
    durationMinutes: number;
    minChildren: number;
    maxChildren: number;
    status: string;
    activityProducts: Array<{ productId: string; qtyPerChild: number; isChecklistOnly: boolean }>;
    targetMarkupPercent: number | null;
    indoorSuitability: string;
    minSquareMetersPerChild: number | null;
    rainSubstitutes: Array<{ substituteActivityId: string }> | null;
    filledByRepertoire: boolean;
  }>(get);
  const res = await api.put(`/api/activities/${activityId}`, {
    data: {
      name: a.name,
      category: a.category,
      pricePerChild,
      minAge: a.minAge,
      maxAge: a.maxAge,
      durationMinutes: a.durationMinutes,
      minChildren: a.minChildren,
      maxChildren: a.maxChildren,
      description: a.description,
      status: a.status,
      activityProducts: a.activityProducts.map((p) => ({
        productId: p.productId,
        qtyPerChild: p.qtyPerChild,
        isChecklistOnly: p.isChecklistOnly,
      })),
      targetMarkupPercent: a.targetMarkupPercent,
      indoorSuitability: a.indoorSuitability,
      minSquareMetersPerChild: a.minSquareMetersPerChild,
      rainSubstituteActivityIds: (a.rainSubstitutes ?? []).map((s) => s.substituteActivityId),
      filledByRepertoire: a.filledByRepertoire,
    },
  });
  await assertOk(res, 'PUT /api/activities/{id}');
}

/** Orçamento em rascunho com um pacote de uma atividade de `pricePerChild`. */
async function budgetWithPackagePrice(
  api: APIRequestContext,
  clientId: string,
  pricePerChild: number,
): Promise<{ budget: CreatedEntity; activityId: string }> {
  const activity = await apiCreateActivity(api, { pricePerChild });
  const pkg = await apiCreatePackage(api, { activityIds: [activity.id] });
  // Só o pacote: a mesma atividade em `activityIds` viraria também linha avulsa,
  // que congela o preço e entraria em dobro no total.
  const budget = await apiCreateBudget(api, { clientId, activityIds: [], packageId: pkg.id });
  return { budget, activityId: activity.id };
}

/** Só os dígitos do valor em reais (`R$ 1.234,50` -> `123450`). */
function centsText(value: number): string {
  return String(Math.round(value * 100));
}

/** Ordem das linhas da tabela e o texto do Total de cada uma. */
async function tableRows(page: Page): Promise<Array<{ id: string; totalDigits: string }>> {
  return page.locator('tr[data-testid^="budgets-row-"]').evaluateAll((rows) =>
    rows.map((row) => {
      const id = row.getAttribute('data-testid')!.replace('budgets-row-', '');
      const cell = row.querySelector(`[data-testid="budgets-row-total-${id}"]`);
      return { id, totalDigits: (cell?.textContent ?? '').replace(/\D/g, '') };
    }),
  );
}

test.describe('Fluxo 5.12 — Ordenar e filtrar orçamentos por valor', () => {
  test('E20 @flow a lista ordena e filtra por Total no banco, reordena depois de mudar o preço da atividade do pacote e mostra o valor do detalhe', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    await apiCompleteOnboarding(authApi);
    const client = await apiCreateClient(authApi);
    const cheap = await budgetWithPackagePrice(authApi, client.id, 40);
    const middle = await budgetWithPackagePrice(authApi, client.id, 60);
    const expensive = await budgetWithPackagePrice(authApi, client.id, 80);
    const ids = { cheap: cheap.budget.id, middle: middle.budget.id, expensive: expensive.budget.id };

    const before = {
      cheap: await detailTotal(authApi, ids.cheap),
      middle: await detailTotal(authApi, ids.middle),
      expensive: await detailTotal(authApi, ids.expensive),
    };
    expect(before.cheap, 'pré-condição: o pacote mais barato dá o menor total').toBeLessThan(before.middle);
    expect(before.middle, 'pré-condição: totais distintos').toBeLessThan(before.expensive);

    // Regra 3: ordenação por Total no banco, com contagem e página.
    const asc = await apiListBudgets(authApi, { sortBy: 'Total', sortDescending: false, pageSize: 50 });
    expect(asc.items.map((b) => b.id)).toEqual([ids.cheap, ids.middle, ids.expensive]);
    const desc = await apiListBudgets(authApi, { sortBy: 'Total', sortDescending: true, pageSize: 50 });
    expect(desc.items.map((b) => b.id)).toEqual([ids.expensive, ids.middle, ids.cheap]);
    const page2 = await apiListBudgets(authApi, { sortBy: 'Total', sortDescending: false, page: 2, pageSize: 2 });
    expect(page2.total, 'contagem do filtro inteiro').toBe(3);
    expect(page2.items.map((b) => b.id), 'a segunda página traz o terceiro').toEqual([ids.expensive]);

    // Regra 3: faixa de valor.
    const fromMiddle = await apiListBudgets(authApi, {
      sortBy: 'Total',
      sortDescending: false,
      minTotal: before.middle,
      pageSize: 50,
    });
    expect(fromMiddle.items.map((b) => b.id)).toEqual([ids.middle, ids.expensive]);
    expect(fromMiddle.total).toBe(2);
    const upToMiddle = await apiListBudgets(authApi, {
      sortBy: 'Total',
      sortDescending: false,
      maxTotal: before.middle,
      pageSize: 50,
    });
    expect(upToMiddle.items.map((b) => b.id)).toEqual([ids.cheap, ids.middle]);
    expect(upToMiddle.total).toBe(2);

    // Regra 4: o valor da lista é o do detalhe.
    for (const item of asc.items) {
      expect(item.total, `total da lista = detalhe (${item.id})`).toBe(await detailTotal(authApi, item.id));
    }

    // Na tela: clicar em "Total" ordena pelo valor, com o valor do detalhe.
    await authPage.goto('/app/budgets/list');
    await expect(authPage.getByTestId('budgets-table')).toBeVisible({ timeout: 30_000 });
    const sorted = authPage.waitForResponse(
      (r) => /\/api\/budgets\?/.test(r.url()) && r.url().includes('sortBy=Total') && r.request().method() === 'GET',
    );
    await authPage.locator('th.mat-column-total').click();
    expect((await sorted).ok()).toBe(true);
    await expect
      .poll(async () => (await tableRows(authPage)).map((r) => r.id))
      .toEqual([ids.cheap, ids.middle, ids.expensive]);
    for (const row of await tableRows(authPage)) {
      const expected = row.id === ids.cheap ? before.cheap : row.id === ids.middle ? before.middle : before.expensive;
      expect(row.totalDigits, `Total exibido de ${row.id}`).toBe(centsText(expected));
    }

    // Regra 2a: o preço da atividade do pacote mais barato sobe; o detalhe já
    // calcula com o preço novo, e a lista reordena depois da propagação.
    await apiSetActivityPrice(authApi, cheap.activityId, 300);
    const raised = await detailTotal(authApi, ids.cheap);
    expect(raised, 'o detalhe usa o preço novo').toBeGreaterThan(before.expensive);
    await expect
      .poll(
        async () =>
          (await apiListBudgets(authApi, { sortBy: 'Total', sortDescending: false, pageSize: 50 })).items.map((b) => b.id),
        { message: 'a lista reordena depois do handler do Budgets', timeout: 90_000, intervals: [1_000, 2_000, 5_000] },
      )
      .toEqual([ids.middle, ids.expensive, ids.cheap]);
    const reordered = await apiListBudgets(authApi, { sortBy: 'Total', sortDescending: false, pageSize: 50 });
    expect(reordered.items.find((b) => b.id === ids.cheap)?.total, 'valor da lista = detalhe').toBe(raised);
    const aboveExpensive = await apiListBudgets(authApi, {
      sortBy: 'Total',
      sortDescending: false,
      minTotal: before.expensive + 0.01,
      pageSize: 50,
    });
    expect(aboveExpensive.items.map((b) => b.id), 'o filtro por faixa usa o valor novo').toEqual([ids.cheap]);

    // Na tela, a mesma ordem e o valor novo.
    await authPage.reload();
    await expect(authPage.getByTestId('budgets-table')).toBeVisible({ timeout: 30_000 });
    const resorted = authPage.waitForResponse(
      (r) => /\/api\/budgets\?/.test(r.url()) && r.url().includes('sortBy=Total') && r.request().method() === 'GET',
    );
    await authPage.locator('th.mat-column-total').click();
    expect((await resorted).ok()).toBe(true);
    await expect
      .poll(async () => (await tableRows(authPage)).map((r) => r.id))
      .toEqual([ids.middle, ids.expensive, ids.cheap]);
    const cheapRow = (await tableRows(authPage)).find((r) => r.id === ids.cheap);
    expect(cheapRow?.totalDigits, 'Total exibido = detalhe').toBe(centsText(raised));
  });
});
