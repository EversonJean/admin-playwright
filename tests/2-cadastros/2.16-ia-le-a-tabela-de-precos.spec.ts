import { APIRequestContext, Locator, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  createBearerApiContext,
  createBearerMultipartContext,
  openPageWithTokens,
  signupNewTenant,
} from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateActivity, apiCreatePackage } from '../../helpers/api-entities';
import {
  aiCallsWith,
  apiActivityPrice,
  apiAiTokensUsed,
  apiListPriceChanges,
  enableCatalogAi,
  historyItem,
  openPriceTable,
  waitForBatchHistory,
} from '../../helpers/catalog-pricing';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo: 2.16 — IA lê a tabela de preços
 * Diagrama: docs/fluxos/negocio-2.16-ia-le-a-tabela-de-precos.mmd
 *
 * Registro e2e do PLANO-PRECIFICACAO-DO-CATALOGO, §10 (PC-H): E12 e E36. A IA é o
 * fake da OpenAI, roteirizado pelo sufixo único do teste, que está nos nomes da
 * tabela; casar, conferir e aplicar são do código.
 */

const READING_API = '/api/catalog-pricing/price-table-reading';

/** Uma linha da tabela do dono, como a IA a transcreve. */
interface TableLine {
  name: string;
  amount: string;
  unit: 'PerChild' | 'PerParty';
}

const unitText = (line: TableLine) => (line.unit === 'PerChild' ? 'por criança' : 'por festa');
const pastedLine = (line: TableLine) => `${line.name} - R$ ${line.amount} ${unitText(line)}`;

/** A próxima leitura cujo documento tenha o `marker` recebe estas linhas da IA, com o trecho dado por `source`. */
function scriptReading(marker: string, lines: TableLine[], source: (line: TableLine) => string): Promise<void> {
  const transcribed = lines.map((l) => ({ ...l, unitText: unitText(l), sourceLine: source(l) }));
  return fakeOpenAi.scriptNext(marker, JSON.stringify({ lines: transcribed }));
}

/**
 * O catálogo da massa do 2.16: pula-pula (R$ 25,00 por criança), show de bolhas
 * (R$ 350,00 por festa), a atividade e o pacote "Oficina de cupcake" (R$ 30,00 e
 * R$ 45,00 por criança) e o "Combo alegria" (calculado, 10% de desconto).
 */
async function setupCatalog(api: APIRequestContext, suffix: string) {
  const activity = (name: string, price: number, priceMode: 'PerChild' | 'PerParty' = 'PerChild') =>
    apiCreateActivity(api, { name: `${name} ${suffix}`, status: 'Active', price, priceMode, dedicatedPeople: 0 });
  const jump = await activity('Pula-pula gigante', 25);
  const bubbles = await activity('Show de bolhas', 350, 'PerParty');
  const cupcake = await activity('Oficina de cupcake', 30);
  const cupcakePackage = await apiCreatePackage(api, {
    name: cupcake.name,
    activityIds: [cupcake.id],
    pricing: { pricingStrategy: 'FixedPerChild', fixedPricePerChild: 45 },
  });
  const combo = await apiCreatePackage(api, {
    name: `Combo alegria ${suffix}`,
    activityIds: [jump.id, cupcake.id],
    pricing: { pricingStrategy: 'Calculated', discountPercentage: 10 },
  });
  return { jump, bubbles, cupcake, cupcakePackage, combo };
}

const check = (page: Page, line: number): Locator =>
  page.getByTestId(`price-table-reading-check-${line}`).getByRole('checkbox');

async function openReading(page: Page): Promise<void> {
  await openPriceTable(page);
  await page.getByTestId('price-table-ai-reading').click();
  await expect(page.getByTestId('price-table-reading-privacy')).toContainText(
    'Não envie documentos com dados de clientes.',
  );
}

async function readPastedTable(page: Page, lines: TableLine[]): Promise<void> {
  await openReading(page);
  await page.getByTestId('price-table-reading-text').fill(lines.map(pastedLine).join('\n'));
  await page.getByTestId('price-table-reading-read').click();
  await expect(page.getByTestId('price-table-reading-line-0')).toBeVisible({ timeout: 30_000 });
}

/** "Aplicar selecionados"; devolve o id do lote gravado. */
async function applyReading(page: Page): Promise<string> {
  const applied = page.waitForResponse(
    (r) => r.url().endsWith(`${READING_API}/apply`) && r.request().method() === 'POST',
  );
  await page.getByTestId('price-table-reading-apply').click();
  const res = await applied;
  expect(res.status(), 'POST price-table-reading/apply').toBe(200);
  await expect(page.getByTestId('price-table-reading-success')).toContainText('Preços aplicados.');
  return ((await res.json()) as { data: { batchId: string } }).data.batchId;
}

async function packagePricing(api: APIRequestContext, packageId: string) {
  const res = await api.get(`/api/packages/${packageId}`);
  await assertOk(res, 'GET /api/packages/{id}');
  const { pricingStrategy, discountPercentage, fixedPricePerChild } = await readJson<{
    pricingStrategy: string;
    discountPercentage: number | null;
    fixedPricePerChild: number | null;
  }>(res);
  return { pricingStrategy, discountPercentage, fixedPricePerChild };
}

test.describe('Fluxo 2.16 — IA lê a tabela de preços', () => {
  test.beforeEach(async ({ authApi, tenant }) => {
    await enableCatalogAi(authApi, tenant.tenantId, 'ai_price_table');
    await apiCompleteOnboarding(authApi);
  });

  // E12 — §10 itens 3, 5 e 7; cenário 2.16, CF-01.
  test('E12 @crud a planilha enviada muda os preços num lote só, com a origem "Leitura por IA"', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const { jump, bubbles } = await setupCatalog(authApi, suffix);
    const lines: TableLine[] = [
      { name: jump.name, amount: '28,00', unit: 'PerChild' },
      { name: bubbles.name, amount: '380,00', unit: 'PerParty' },
    ];
    await scriptReading(suffix, lines, (l) => `${l.name} ${l.amount} ${unitText(l)}`);

    await openReading(authPage);
    const csv = ['Item;Valor;Unidade', ...lines.map((l) => `${l.name};${l.amount};${unitText(l)}`)].join('\r\n');
    await authPage
      .getByTestId('price-table-reading-file-input')
      .setInputFiles({ name: 'tabela.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf-8') });
    await expect(authPage.getByTestId('price-table-reading-file-0')).toContainText('tabela.csv');
    await authPage.getByTestId('price-table-reading-read').click();

    await expect(authPage.getByTestId('price-table-reading-line-0')).toContainText(
      `Trecho: "${jump.name} 28,00 por criança"`,
      { timeout: 30_000 },
    );
    await expect(authPage.getByTestId('price-table-reading-change-0')).toHaveText(
      /Preço da atividade \(por criança\):\s+R\$\s25,00 → R\$\s28,00/,
    );
    await expect(authPage.getByTestId('price-table-reading-change-1')).toHaveText(
      /Preço da atividade \(por festa\):\s+R\$\s350,00 → R\$\s380,00/,
    );
    await expect(check(authPage, 0)).toBeChecked();
    await expect(check(authPage, 1)).toBeChecked();
    await expect(authPage.getByTestId('price-table-reading-usage')).toContainText(
      /Uso de IA nesta leitura: [1-9]\d* tokens/,
    );
    expect(await apiActivityPrice(authApi, jump.id), 'a leitura não grava nada').toBe(25);

    const batchId = await applyReading(authPage);
    await expect(authPage.getByTestId('price-table-reading-success-summary')).toHaveText('2 itens com preço novo.');
    expect(await apiActivityPrice(authApi, jump.id)).toBe(28);
    expect(await apiActivityPrice(authApi, bubbles.id)).toBe(380);

    await waitForBatchHistory(authApi, batchId, 2);
    await authPage.getByTestId('price-table-reading-history-link').click();
    await expect(authPage.getByTestId('price-table-reading-title')).toHaveCount(0);
    const batch = authPage.getByTestId(`price-adjustments-item-${batchId}`);
    await expect(batch).toContainText('Leitura por IA');
    await expect(batch).toContainText('2 com reajuste · 0 sem reajuste');
    await expect(authPage.locator('[data-testid^="price-adjustments-item-"]'), 'um lote só').toHaveCount(1);

    await openPriceTable(authPage);
    for (const [item, before, after] of [
      [jump, '25,00', '28,00'],
      [bubbles, '350,00', '380,00'],
    ] as const) {
      await authPage.getByTestId(`price-table-history-${item.id}`).click();
      await expect(authPage.getByTestId('price-table-history-name')).toContainText(item.name);
      const change = historyItem(authPage, 'Leitura por IA');
      await expect(change).toHaveCount(1);
      await expect(change).toContainText(new RegExp(`Preço da atividade:\\s+R\\$\\s${before}\\s+→\\s+R\\$\\s${after}`));
    }
  });

  // E12 — §10 itens 5 e 7; cenário 2.16, CF-02 e CE-24 (revisão final, 2026-12-20).
  test('E12 @crud do texto colado, só as linhas marcadas mudam: uma desmarcada, a ambígua escolhida e o pacote calculado intacto', async ({
    authPage,
    authApi,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const { jump, bubbles, cupcake, cupcakePackage, combo } = await setupCatalog(authApi, suffix);
    const comboBefore = await packagePricing(authApi, combo.id);
    const lines: TableLine[] = [
      { name: jump.name, amount: '30,00', unit: 'PerChild' },
      { name: bubbles.name, amount: '400,00', unit: 'PerParty' },
      { name: cupcake.name, amount: '33,00', unit: 'PerChild' },
      { name: combo.name, amount: '40,00', unit: 'PerChild' },
      { name: 'Algodão-doce', amount: '12,00', unit: 'PerChild' },
    ];
    await scriptReading(suffix, lines, pastedLine);
    await readPastedTable(authPage, lines);

    await expect(check(authPage, 0)).toBeChecked();
    await expect(check(authPage, 1)).toBeChecked();
    await check(authPage, 1).uncheck();

    // Nome ambíguo: a atividade e o pacote "Oficina de cupcake". O rótulo do mat-select
    // vazio fica por cima do campo: abre pelo teclado.
    await expect(check(authPage, 2)).not.toBeChecked();
    await expect(check(authPage, 2)).toBeDisabled();
    await authPage.getByTestId('price-table-reading-candidate-2').press('Enter');
    await expect(authPage.getByRole('option')).toHaveCount(2);
    await expect(authPage.getByRole('option', { name: '(Pacote · fixo por criança)' })).toBeVisible();
    await authPage.getByRole('option', { name: '(Atividade · por criança)' }).click();
    await expect(authPage.getByTestId('price-table-reading-change-2')).toHaveText(
      /Preço da atividade \(por criança\):\s+R\$\s30,00 → R\$\s33,00/,
    );
    await expect(check(authPage, 2), 'escolher não marca').not.toBeChecked();
    await check(authPage, 2).check();

    await expect(authPage.getByTestId('price-table-reading-not-applicable-3')).toHaveText(
      'Pacote calculado: o preço segue as atividades e não é alterado pela leitura.',
    );
    await expect(check(authPage, 3)).toBeDisabled();

    // Item escolhido à mão com outra unidade: a tela avisa e não marca.
    await authPage.getByTestId('price-table-reading-search-4').fill(bubbles.name);
    await authPage.getByTestId(`price-table-reading-search-4-option-${bubbles.id}`).click();
    await expect(authPage.getByTestId('price-table-reading-unit-4')).toHaveText(
      'A unidade lida (por criança) difere da base do item (por festa).',
    );
    await expect(check(authPage, 4)).not.toBeChecked();

    const batchId = await applyReading(authPage);
    await expect(authPage.getByTestId('price-table-reading-success-summary')).toHaveText('2 itens com preço novo.');
    await authPage.getByTestId('price-table-reading-close').click();
    await expect(authPage.getByTestId(`price-table-price-${jump.id}`)).toContainText(/R\$\s30,00/);
    await expect(authPage.getByTestId(`price-table-price-${bubbles.id}`)).toContainText(/R\$\s350,00/);

    expect(await apiActivityPrice(authApi, jump.id)).toBe(30);
    expect(await apiActivityPrice(authApi, cupcake.id)).toBe(33);
    expect(await apiActivityPrice(authApi, bubbles.id), 'a linha desmarcada não muda').toBe(350);
    expect((await packagePricing(authApi, cupcakePackage.id)).fixedPricePerChild, 'o pacote de mesmo nome').toBe(45);
    expect(await packagePricing(authApi, combo.id), 'o pacote calculado').toEqual(comboBefore);

    await waitForBatchHistory(authApi, batchId, 2);
    const changes = await apiListPriceChanges(authApi, { batchId });
    expect(changes.map((c) => c.itemId).sort()).toEqual([jump.id, cupcake.id].sort());
    expect(changes.map((c) => c.source)).toEqual(['AiReading', 'AiReading']);
  });

  // E12 — §10 item 5 (revisão final, 2026-12-20); cenário 2.16, CE-11 e CE-23.
  test('E12 @flow o número cortado fica de fora, e do item repetido vem marcada só a primeira linha igual, ou nenhuma', async ({
    authPage,
    authApi,
  }) => {
    const suffix = uniqueSuffix();
    const { jump, bubbles, cupcake } = await setupCatalog(authApi, suffix);
    const lines: TableLine[] = [
      { name: jump.name, amount: '31,00', unit: 'PerChild' },
      { name: jump.name, amount: '31,00', unit: 'PerChild' },
      { name: bubbles.name, amount: '410,00', unit: 'PerParty' },
      { name: bubbles.name, amount: '430,00', unit: 'PerParty' },
    ];
    // O documento diz R$ 45,90; a IA devolve o trecho cortado em "R$ 45".
    const written: TableLine = { name: cupcake.name, amount: '45,90', unit: 'PerChild' };
    const cut: TableLine = { ...written, amount: '45' };
    await scriptReading(suffix, [...lines, cut], (l) => (l === cut ? `${l.name} - R$ 45` : pastedLine(l)));
    await readPastedTable(authPage, [...lines, written]);

    await expect(authPage.getByTestId('price-table-reading-discarded')).toHaveText(
      '1 linha ficou de fora porque o valor não aparece no documento.',
    );
    await expect(authPage.locator('[data-testid^="price-table-reading-line-"]')).toHaveCount(4);
    await expect(check(authPage, 0)).toBeChecked();
    await expect(check(authPage, 1)).not.toBeChecked();
    await expect(check(authPage, 2)).not.toBeChecked();
    await expect(check(authPage, 3)).not.toBeChecked();

    await check(authPage, 2).check();
    await check(authPage, 3).check();
    await authPage.getByTestId('price-table-reading-apply').click();
    await expect(authPage.getByTestId('price-table-reading-apply-error')).toHaveText(
      'O mesmo item aparece em mais de uma linha marcada. Deixe só uma.',
    );
    expect(await apiActivityPrice(authApi, jump.id)).toBe(25);
    expect(await apiActivityPrice(authApi, bubbles.id)).toBe(350);
  });

  // E36 — §10 "Testes" (permissão); cenário 2.16, CE-14.
  test('E36 @flow o Financeiro não vê "Ler minha tabela com IA", e ler e aplicar pela API são 403 sem gastar IA', async ({
    authApi,
    tenant,
    browser,
  }) => {
    const suffix = uniqueSuffix();
    const { jump } = await setupCatalog(authApi, suffix);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const uploadApi = await createBearerMultipartContext(financial.tokens.accessToken);
    const { page, context } = await openSessionPage(browser, financial.tokens);
    try {
      await openPriceTable(page);
      await expect(page.getByTestId(`price-table-row-${jump.id}`)).toBeVisible();
      await expect(page.getByTestId('price-table-ai-reading')).toHaveCount(0);

      const read = await uploadApi.post(READING_API, { multipart: { text: `${jump.name} - R$ 30,00 por criança` } });
      expect(read.status(), 'ler sem activities.update').toBe(403);
      const apply = await financial.api.post(`${READING_API}/apply`, {
        data: { items: [{ kind: 'Activity', id: jump.id, field: 'ActivityPrice', expectedBefore: 25, price: 30 }] },
      });
      expect(apply.status(), 'aplicar sem activities.update').toBe(403);
    } finally {
      await context.close();
      await uploadApi.dispose();
      await financial.api.dispose();
    }
    expect(await aiCallsWith(suffix), 'a recusa não chama a IA').toBe(0);
    expect(await apiAiTokensUsed(authApi), 'nem gasta o saldo').toBe(0);
    expect(await apiActivityPrice(authApi, jump.id)).toBe(25);
  });

  // E36 — §10 "Testes" (cross-tenant); cenário 2.16, CE-12.
  test('E36 @flow a tabela com os nomes de outra empresa não casa nenhuma linha, e aplicar com o id dela é 404', async ({
    authApi,
    browser,
  }) => {
    test.setTimeout(120_000);
    const suffix = uniqueSuffix();
    const { jump, bubbles } = await setupCatalog(authApi, suffix);

    const otherTenant = await signupNewTenant();
    const otherApi = await createBearerApiContext(otherTenant.accessToken);
    const otherPage = await openPageWithTokens(browser, otherTenant);
    try {
      await enableCatalogAi(otherApi, otherTenant.tenantId, 'ai_price_table');
      await apiCompleteOnboarding(otherApi);
      await apiCreateActivity(otherApi, { status: 'Active' });

      const lines: TableLine[] = [
        { name: jump.name, amount: '30,00', unit: 'PerChild' },
        { name: bubbles.name, amount: '400,00', unit: 'PerParty' },
      ];
      await scriptReading(suffix, lines, pastedLine);
      await readPastedTable(otherPage, lines);
      for (const i of [0, 1]) {
        await expect(otherPage.getByTestId(`price-table-reading-search-${i}`)).toBeVisible();
        await expect(otherPage.getByTestId(`price-table-reading-change-${i}`)).toHaveCount(0);
        await expect(check(otherPage, i)).toBeDisabled();
      }
      await otherPage.getByTestId('price-table-reading-search-0').fill(suffix);
      await expect(otherPage.getByTestId('price-table-reading-search-0-empty')).toHaveText('Nenhum resultado.');

      const apply = await otherApi.post(`${READING_API}/apply`, {
        data: { items: [{ kind: 'Activity', id: jump.id, field: 'ActivityPrice', expectedBefore: 25, price: 30 }] },
      });
      expect(apply.status()).toBe(404);
      expect(await apiErrorCodes(apply)).toContain('CatalogPricing.ItemNotFound');
    } finally {
      await otherPage.context().close();
      await otherApi.dispose();
    }
    expect(await apiActivityPrice(authApi, jump.id)).toBe(25);
  });
});
