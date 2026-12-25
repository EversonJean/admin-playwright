import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import { apiCompleteOnboarding, apiSetAiFeature } from '../../helpers/api-entities';
import { apiGetBudget, apiRestartBudgetAsDraft, apiSendBudget, extractTokenFromPublicUrl } from '../../helpers/api-event-flow';
import {
  apiGetBudgetPricing,
  apiListPricedVersions,
  leaveDraftOnScreen,
  openBudgetForm,
  openPublicBudget,
  saveBudgetForm,
} from '../../helpers/budget-pricing';
import { aiCallsWith, apiAiTokensUsed } from '../../helpers/catalog-pricing';
import {
  alternative,
  alternativeIdsByMargin,
  apiCounterProposalAvailable,
  apiCreateFullPartyBudget,
  apiRefuseBudget,
  applyAlternative,
  buildCounterProposal,
  COUNTER_PROPOSAL,
  counterProposalPanel,
  openRefusedBudget,
  postCounterProposal,
  readAlternatives,
  REFUSAL_XRAY,
  setupCounterProposalCatalog,
  setupPriceRefusal,
  setupRefusedBudget,
  waitForRefusalAnalysis,
} from '../../helpers/counter-proposal';
import { setSubscriptionPlanDirect } from '../../helpers/db-helper';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, readJson } from '../../helpers/response';
import { loginAsRole, withSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo completo 44 — contraproposta depois da recusa por preço
 *
 * E14, E58, E59, E60 e E61 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO
 * (§12, PO-H, Etapa 386). A conta de cada número está na tabela do cenário 5.20,
 * CF-01. A IA é o fake da OpenAI, roteirizado pelo sufixo do nome dos pacotes, que
 * só vai no pedido da contraproposta (o do Raio-X leva o motivo da recusa).
 * Diagrama: docs/fluxos/negocio-5.20-contraproposta-depois-da-recusa.mmd
 */

const UNAVAILABLE = 'IA indisponível: ordem pela margem';
const NEEDS_PRICE_REFUSAL =
  'O Raio-X das recusas não classificou esta recusa como preço. A contraproposta por escopo vale só para recusa por preço.';

/** Total e margem de cada troca, na ordem do `alternativeIdsByMargin`. */
const VALUES_BY_MARGIN = [
  ['cliente paga R$ 1.340,00 (R$ 100,00 a menos)', 'margem R$ 849,60 · com o mesmo valor em desconto: R$ 729,60'],
  ['cliente paga R$ 1.360,00 (R$ 80,00 a menos)', 'margem R$ 848,40 · com o mesmo valor em desconto: R$ 748,40'],
  ['cliente paga R$ 1.240,00 (R$ 200,00 a menos)', 'margem R$ 755,60 · com o mesmo valor em desconto: R$ 635,60'],
  ['cliente paga R$ 1.240,00 (R$ 200,00 a menos)', 'margem R$ 695,60 · com o mesmo valor em desconto: R$ 635,60'],
  ['cliente paga R$ 1.040,00 (R$ 400,00 a menos)', 'margem R$ 567,60 · com o mesmo valor em desconto: R$ 447,60'],
] as const;

/** A lista que o cartão mostra para estas trocas, na ordem dada. */
function expectedList(idsByMargin: string[], order: string[] = idsByMargin) {
  return order.map((id) => {
    const [total, margin] = VALUES_BY_MARGIN[idsByMargin.indexOf(id)]!;
    return { id, total, margin };
  });
}

/** A resposta da IA: a ordem, um parágrafo por troca e o resumo. */
function advice(order: string[], explanations: Record<string, string>, summary: string): string {
  return JSON.stringify({
    order,
    explanations: Object.entries(explanations).map(([id, text]) => ({ id, text })),
    summary,
  });
}

test.describe('Fluxo completo 44 — contraproposta depois da recusa por preço', () => {
  test.describe.configure({ timeout: 240_000 });

  // E14 — §12 back 1, 2 e 6; cenário 5.20, CF-01, CF-02 e CE-02.
  test('E14 @flow o cartão só aparece depois da análise do Raio-X; a troca escolhida reabre o rascunho só no formulário e, salva, o reenvio gera nova versão', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(420_000);
    await apiSetAiFeature(authApi, REFUSAL_XRAY, true);
    await apiSetAiFeature(authApi, COUNTER_PROPOSAL, true);
    await apiCompleteOnboarding(authApi);
    const catalog = await setupCounterProposalCatalog(authApi);
    const { medium, full } = catalog.packages;
    const budget = await apiCreateFullPartyBudget(authApi, catalog);
    await openBudgetForm(authPage, budget.id, 'R$ 1.440,00');
    expect((await leaveDraftOnScreen(authPage, budget.id, 'send')).status).toBe(200);

    await openBudgetForm(authPage, budget.id, 'R$ 1.440,00');
    await authPage.getByTestId('budget-form-refuse').click();
    await authPage.getByTestId('refuse-budget-reason').fill('Achou o valor alto');
    await authPage.getByTestId('refuse-budget-confirm').click();
    await expect(authPage.getByTestId('budget-form-refusal-reason')).toHaveText('Achou o valor alto');
    await expect(counterProposalPanel(authPage), 'ainda sem análise').toHaveCount(0);
    expect(await waitForRefusalAnalysis(authApi, budget.id)).toBe('Price');

    await openRefusedBudget(authPage, budget.id);
    await expect(counterProposalPanel(authPage)).toContainText('Contraproposta por escopo');
    await expect(authPage.getByTestId('counter-proposal-list'), 'só quando pedida').toHaveCount(0);

    const byMargin = alternativeIdsByMargin(catalog);
    const aiOrder = [byMargin[3]!, byMargin[0]!, byMargin[4]!, byMargin[1]!, byMargin[2]!];
    await fakeOpenAi.scriptNext(
      catalog.marker,
      advice(
        aiOrder,
        { [byMargin[0]!]: 'O cliente economiza R$ 100,00 e quase nada muda na festa.' },
        'Comece pela troca de pacote.',
      ),
    );
    expect(await buildCounterProposal(authPage, budget.id)).toBe(200);
    await expect(authPage.getByTestId('counter-proposal-badge')).toHaveText('ordenado pela IA');
    await expect(authPage.getByTestId('counter-proposal-summary')).toHaveText('Comece pela troca de pacote.');
    expect(await readAlternatives(authPage), 'a ordem da IA, com os valores do sistema').toEqual(
      expectedList(byMargin, aiOrder),
    );
    const chosen = alternative(authPage, byMargin[0]!);
    await expect(chosen).toContainText(`Trocar para o pacote ${medium.name}`);
    await expect(chosen.getByTestId('counter-proposal-explanation')).toHaveText(
      'O cliente economiza R$ 100,00 e quase nada muda na festa.',
    );

    // Desistir da janela não muda nada.
    await chosen.getByTestId('counter-proposal-use').click();
    await authPage.getByTestId('confirm-cancel').click();
    await expect(authPage.getByTestId('confirm-ok')).toHaveCount(0);
    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Refused');

    await applyAlternative(authPage, byMargin[0]!, 'R$ 1.340,00');
    await expect(snack(authPage, 'Alternativa aplicada ao rascunho. Revise e salve.')).toBeVisible();
    await expect(authPage.getByTestId('budget-form-packageId')).toContainText(medium.name);
    await expect(authPage.getByTestId('budget-form-billedTeamSize')).toHaveValue('3');
    await expect(authPage.getByTestId('budget-cost-margin')).toContainText('R$ 849,60');
    expect(await apiGetBudget(authApi, budget.id), 'a troca está só no formulário').toMatchObject({
      status: 'Draft',
      total: 1440,
      packageId: full.id,
    });

    await saveBudgetForm(authPage, budget.id);
    expect(await apiGetBudget(authApi, budget.id)).toMatchObject({ status: 'Draft', total: 1340, packageId: medium.id });
    await openBudgetForm(authPage, budget.id, 'R$ 1.340,00');
    expect((await leaveDraftOnScreen(authPage, budget.id, 'send')).status).toBe(200);

    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Sent');
    const versions = await apiListPricedVersions(authApi, budget.id);
    expect(versions.map((v) => [v.version, v.reason, v.pricingFacts?.marginAmount])).toEqual([
      [1, 'Sent', 823.6],
      [2, 'Sent', 849.6],
    ]);
  });

  // E58 — §12 back 3 e 6; cenário 5.20, CF-02.
  test('E58 @flow o valor prometido é o que acontece: cada troca aplicada e salva dá o total e a margem mostrados, e o total novo chega à proposta do cliente', async ({
    authApi,
    authPage,
    browser,
  }) => {
    await apiSetAiFeature(authApi, COUNTER_PROPOSAL, true);
    await apiCompleteOnboarding(authApi);
    const catalog = await setupCounterProposalCatalog(authApi);
    const byMargin = alternativeIdsByMargin(catalog);

    for (const { what, id, total, margin } of [
      { what: 'tirar atividade', id: byMargin[3]!, total: 'R$ 1.240,00', margin: 'R$ 695,60' },
      { what: 'uma pessoa a menos', id: byMargin[1]!, total: 'R$ 1.360,00', margin: 'R$ 848,40' },
      { what: 'outro pacote', id: byMargin[2]!, total: 'R$ 1.240,00', margin: 'R$ 755,60' },
    ]) {
      await test.step(what, async () => {
        const budget = await setupRefusedBudget(authApi, catalog);
        await openRefusedBudget(authPage, budget.id);
        expect(await buildCounterProposal(authPage, budget.id)).toBe(200);
        const offer = alternative(authPage, id);
        await expect(offer.getByTestId('counter-proposal-total')).toContainText(`cliente paga ${total} `);
        await expect(offer.getByTestId('counter-proposal-margin')).toContainText(`margem ${margin} `);

        await applyAlternative(authPage, id, total);
        await expect(authPage.getByTestId('budget-cost-margin')).toContainText(margin);
        await saveBudgetForm(authPage, budget.id);
        await openBudgetForm(authPage, budget.id, total);
        await expect(authPage.getByTestId('budget-cost-margin')).toContainText(margin);

        const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);
        const publicPage = await openPublicBudget(browser, token);
        try {
          await expect(publicPage.getByTestId('public-budget-total')).toHaveText(total);
        } finally {
          await publicPage.context().close();
        }
      });
    }
  });

  // E58 — §12 back 6; cenário 5.20, CF-02.
  test('E58 @flow sair sem salvar deixa o rascunho com a composição antiga', async ({ authApi, authPage }) => {
    await apiCompleteOnboarding(authApi);
    const { catalog, budget } = await setupPriceRefusal(authApi);
    const { full, mini } = catalog.packages;

    await openRefusedBudget(authPage, budget.id);
    expect(await buildCounterProposal(authPage, budget.id)).toBe(200);
    await applyAlternative(authPage, `swapPackage:${mini.id}`, 'R$ 1.040,00');
    await expect(authPage.getByTestId('budget-form-packageId')).toContainText(mini.name);

    await openBudgetForm(authPage, budget.id, 'R$ 1.440,00');
    await expect(authPage.getByTestId('budget-form-packageId')).toContainText(full.name);
    expect(await apiGetBudget(authApi, budget.id)).toMatchObject({ status: 'Draft', total: 1440, packageId: full.id });
  });

  // E59 — §12 back 1; cenário 5.20, CE-02.
  test('E59 @flow corrigir a categoria no Raio-X liga e desliga o cartão, e o orçamento recusado de novo por outro motivo o perde', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(420_000);
    await apiSetAiFeature(authApi, REFUSAL_XRAY, true);
    await apiSetAiFeature(authApi, COUNTER_PROPOSAL, true);
    await apiCompleteOnboarding(authApi);
    const catalog = await setupCounterProposalCatalog(authApi);
    const budget = await setupRefusedBudget(authApi, catalog, { category: 'DateUnavailable' });
    /** Troca a categoria da única análise da empresa, em outra aba do navegador. */
    const correctCategory = async (from: string, to: string): Promise<void> => {
      const xray = await authPage.context().newPage();
      await xray.goto('/app/ai/refusal-insights');
      const chip = xray.getByTestId('refusal-category-chip');
      await expect(chip).toHaveText(from, { timeout: 45_000 });
      await chip.click();
      await xray.getByRole('menuitem', { name: to, exact: true }).click();
      await expect(snack(xray, 'Categoria corrigida.')).toBeVisible();
      await expect(chip).toHaveText(to);
      await xray.close();
    };

    await openRefusedBudget(authPage, budget.id);
    await expect(counterProposalPanel(authPage)).toHaveCount(0);

    await correctCategory('Data indisponível', 'Preço');
    await openRefusedBudget(authPage, budget.id);
    await expect(counterProposalPanel(authPage)).toBeVisible();

    // A aba do orçamento segue aberta: quem recusa é o back.
    await correctCategory('Preço', 'Data indisponível');
    expect(await buildCounterProposal(authPage, budget.id)).toBe(409);
    await expect(authPage.getByTestId('counter-proposal-error')).toHaveText(NEEDS_PRICE_REFUSAL);
    await expect(authPage.getByTestId('counter-proposal-list')).toHaveCount(0);
    await openRefusedBudget(authPage, budget.id);
    await expect(counterProposalPanel(authPage)).toHaveCount(0);

    await correctCategory('Data indisponível', 'Preço');
    expect(await apiCounterProposalAvailable(authApi, budget.id)).toBe(true);

    // O mesmo orçamento volta ao cliente e é recusado por outro motivo.
    await apiRestartBudgetAsDraft(authApi, budget.id);
    await apiSendBudget(authApi, budget.id);
    const reason = `A data não serve mais ${uniqueSuffix()}`;
    await fakeOpenAi.scriptNext(
      reason,
      JSON.stringify({
        category: 'date_unavailable',
        customCategory: null,
        confidence: 0.9,
        summary: 'A data deixou de servir.',
        competitorName: null,
      }),
    );
    await apiRefuseBudget(authApi, budget.id, reason);
    expect(await waitForRefusalAnalysis(authApi, budget.id, 2)).toBe('DateUnavailable');

    await openRefusedBudget(authPage, budget.id);
    await expect(authPage.getByTestId('budget-form-refusal-reason')).toHaveText(reason);
    await expect(counterProposalPanel(authPage)).toHaveCount(0);
    const refused = await postCounterProposal(authApi, budget.id);
    expect(refused.status()).toBe(409);
    expect(await apiErrorCodes(refused)).toEqual(['Budget.CounterProposalNeedsPriceRefusal']);
    expect(await aiCallsWith(catalog.marker), 'a IA da contraproposta nunca foi chamada').toBe(0);
  });

  // E60 — §12 back 4; cenário 5.20, CF-03.
  test('E60 @flow com o provedor fora as trocas vêm na ordem da margem, com "IA indisponível", e a nova tentativa funciona', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { catalog, budget } = await setupPriceRefusal(authApi);
    const byMargin = alternativeIdsByMargin(catalog);

    await openRefusedBudget(authPage, budget.id);
    await fakeOpenAi.failNext(catalog.marker, 10);
    try {
      expect(await buildCounterProposal(authPage, budget.id), 'falha da IA não é erro').toBe(200);
    } finally {
      await fakeOpenAi.failNext(catalog.marker, 0);
    }
    await expect(authPage.getByTestId('counter-proposal-badge')).toHaveText(UNAVAILABLE);
    expect(await readAlternatives(authPage)).toEqual(expectedList(byMargin));
    await expect(authPage.getByTestId('counter-proposal-explanation')).toHaveCount(0);
    await expect(authPage.getByTestId('counter-proposal-summary')).toHaveCount(0);
    await expect(authPage.getByTestId('counter-proposal-error')).toHaveCount(0);
    await expect(alternative(authPage, byMargin[0]!).getByTestId('counter-proposal-use')).toBeEnabled();
    expect(await aiCallsWith(catalog.marker), 'o provedor foi chamado').toBeGreaterThan(0);

    const reversed = [...byMargin].reverse();
    await fakeOpenAi.scriptNext(catalog.marker, advice(reversed, {}, 'Reveja o pacote.'));
    await expect(authPage.getByTestId('counter-proposal-build')).toHaveText('Montar de novo');
    expect(await buildCounterProposal(authPage, budget.id)).toBe(200);
    await expect(authPage.getByTestId('counter-proposal-badge')).toHaveText('ordenado pela IA');
    expect(await readAlternatives(authPage)).toEqual(expectedList(byMargin, reversed));
  });

  // E60 — §12 back 4 (conferência pós-implementação) e o filtro de dados pessoais (docs/LGPD.md).
  test('E60 @flow o valor que só o cliente escreveu no motivo não aparece, e o pedido ao provedor leva o motivo sem CPF, telefone e e-mail e nada do cadastro do cliente', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const typed = { phone: '(41) 98877-6655', email: 'ana.lima@e2e.test', cpf: '123.456.789-09' };
    const { catalog, budget } = await setupPriceRefusal(
      authApi,
      `Achou caro: pago R$ 900 e nada mais. Retorno em ${typed.phone}, ${typed.email}, ${typed.cpf}`,
    );
    const byMargin = alternativeIdsByMargin(catalog);
    const clientRes = await authApi.get(`/api/clients/${budget.clientId}`);
    const client = await readJson<{ name: string; email: string; phone: string; address: { street: string } }>(clientRes);
    await fakeOpenAi.scriptNext(
      catalog.marker,
      advice(
        byMargin,
        {
          [byMargin[0]!]: 'Feche por R$ 900,00, como o cliente pediu.',
          [byMargin[1]!]: 'O cliente economiza R$ 80,00.',
        },
        'O cliente paga R$ 900.',
      ),
    );

    await openRefusedBudget(authPage, budget.id);
    expect(await buildCounterProposal(authPage, budget.id)).toBe(200);
    await expect(authPage.getByTestId('counter-proposal-badge')).toHaveText('ordenado pela IA');
    expect(await readAlternatives(authPage)).toEqual(expectedList(byMargin));
    await expect(alternative(authPage, byMargin[1]!).getByTestId('counter-proposal-explanation')).toHaveText(
      'O cliente economiza R$ 80,00.',
    );
    await expect(alternative(authPage, byMargin[0]!).getByTestId('counter-proposal-explanation')).toHaveCount(0);
    await expect(authPage.getByTestId('counter-proposal-summary')).toHaveCount(0);
    await expect(counterProposalPanel(authPage)).not.toContainText(/R\$\s*900/);

    const calls = (await fakeOpenAi.inbox({ path: '/chat/completions' }))
      .map((e) => JSON.stringify(e.body))
      .filter((body) => body.includes(catalog.marker));
    expect(calls).toHaveLength(1);
    const prompt = calls[0]!;
    expect(prompt, 'o motivo vai, com os marcadores no lugar dos dados').toContain(
      'Achou caro: pago R$ 900 e nada mais. Retorno em [telefone], [e-mail], [CPF]',
    );
    const secrets = {
      'nome do cliente': client.name,
      'telefone do cliente': client.phone.replace(/\D/g, '').slice(-9),
      'e-mail do cliente': client.email,
      'rua do cliente': client.address.street,
      'telefone digitado': typed.phone,
      'e-mail digitado': typed.email,
      'CPF digitado': typed.cpf,
    };
    for (const [what, value] of Object.entries(secrets)) {
      expect(value, `${what}: há o que procurar`).toBeTruthy();
      expect(prompt, what).not.toContain(value);
    }
  });

  // E61 — §12 regra 5; cenário 5.20, CE-06.
  test('E61 @flow o Financeiro vê o motivo sem o cartão, e pela API recebe 403 por permissão', async ({
    authApi,
    authPage,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { catalog, budget } = await setupPriceRefusal(authApi);
    await openRefusedBudget(authPage, budget.id);
    await expect(counterProposalPanel(authPage), 'o Dono vê').toBeVisible();

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, financial, async (page) => {
      await openRefusedBudget(page, budget.id);
      await expect(page.getByTestId('budget-form-refusal-reason')).toHaveText('Achou o valor alto');
      await expect(counterProposalPanel(page)).toHaveCount(0);
      const refused = await postCounterProposal(financial.api, budget.id);
      expect(refused.status()).toBe(403);
      expect(await apiErrorCodes(refused)).toEqual(['Auth.PermissionDenied']);
    });
    expect(await aiCallsWith(catalog.marker)).toBe(0);
    expect(await apiAiTokensUsed(authApi)).toBe(0);
  });

  // E61 — §12 regra 5; cenário 5.20, CE-05.
  test('E61 @flow a empresa sem IA no plano não vê o cartão, e pela API recebe 403 pelo plano', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    setSubscriptionPlanDirect(tenant.tenantId, 'plan_free');
    await apiCompleteOnboarding(authApi);
    const catalog = await setupCounterProposalCatalog(authApi);
    const budget = await setupRefusedBudget(authApi, catalog);
    expect(await apiCounterProposalAvailable(authApi, budget.id), 'só o plano esconde o cartão').toBe(true);

    await openRefusedBudget(authPage, budget.id);
    await expect(counterProposalPanel(authPage)).toHaveCount(0);
    const refused = await postCounterProposal(authApi, budget.id);
    expect(refused.status()).toBe(403);
    expect(await apiErrorCodes(refused)).toEqual(['Entitlement.NotIncludedInPlan']);
    expect(await aiCallsWith(catalog.marker)).toBe(0);
  });

  // E61 — §12 regra 5; cenário 5.20, CE-05.
  test('E61 @flow com a função desligada o cartão mostra o estado, sem trocas e sem chamar o provedor', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const catalog = await setupCounterProposalCatalog(authApi);
    const budget = await setupRefusedBudget(authApi, catalog);

    await openRefusedBudget(authPage, budget.id);
    expect(await buildCounterProposal(authPage, budget.id)).toBe(403);
    const off = authPage.getByTestId('ai-feature-off-state');
    await expect(off).toContainText('A contraproposta por escopo está desligada');
    await expect(off).toContainText(
      'Ative a função na Central de IA para montar trocas de escopo depois de uma recusa por preço.',
    );
    await expect(authPage.getByTestId('counter-proposal-list')).toHaveCount(0);
    await expect(authPage.getByTestId('counter-proposal-error')).toHaveCount(0);

    const refused = await postCounterProposal(authApi, budget.id);
    expect(refused.status()).toBe(403);
    expect(await apiErrorCodes(refused)).toEqual(['AiFeature.Disabled']);
    expect(await aiCallsWith(catalog.marker)).toBe(0);
    expect(await apiAiTokensUsed(authApi)).toBe(0);
  });
});

// E61 — §12 regra 1; cenário 5.20, CE-07.
twoTenantsTest(
  'E61 @flow Fluxo completo 44 — o orçamento recusado da empresa B dá 404 na A, sem chamar o provedor',
  async ({ apiA, apiB }) => {
    twoTenantsTest.setTimeout(120_000);
    await apiSetAiFeature(apiA, COUNTER_PROPOSAL, true);
    const { catalog, budget } = await setupPriceRefusal(apiB);

    const refused = await postCounterProposal(apiA, budget.id);
    expect(refused.status()).toBe(404);
    expect(await apiErrorCodes(refused)).toEqual(['Budget.NotFound']);
    expect(await aiCallsWith(catalog.marker)).toBe(0);
    expect(await apiAiTokensUsed(apiA)).toBe(0);

    expect((await postCounterProposal(apiB, budget.id)).status(), 'a B monta a dela').toBe(200);
  },
);
