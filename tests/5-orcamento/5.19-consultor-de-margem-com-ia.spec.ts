import { Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import { apiCompleteOnboarding, apiCreateActivity, apiSetAiFeature } from '../../helpers/api-entities';
import {
  apiGetBudgetPricing,
  applyMarginLever,
  LeverId,
  LEVERS_BY_EFFECT,
  marginLever,
  openBudgetForm,
  openMarginLevers,
  postMarginAdvisor,
  postPreview,
  readMarginLevers,
  setupLeverBudget,
  summaryTotal,
} from '../../helpers/budget-pricing';
import { aiCallsWith, apiAiTokensUsed } from '../../helpers/catalog-pricing';
import { seedAiTokensUsedDirect, setSubscriptionPlanDirect } from '../../helpers/db-helper';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, readJson } from '../../helpers/response';
import { loginAsRole, withSessionPage } from '../../helpers/setup-flows';
import { apiErrors } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 5.19 — Consultor de margem com IA
 * Diagrama: docs/fluxos/negocio-5.19-consultor-de-margem-com-ia.mmd
 *
 * E13, E55 e E56 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§11, PO-G,
 * Etapa 385). A IA é o fake da OpenAI, roteirizado pelo nome da regra de
 * deslocamento, que vai no texto de uma das alavancas.
 */

const MARGIN_ADVISOR = 'ai_margin_advisor';
const UNAVAILABLE = 'IA indisponível: ordem pelo efeito na margem';

/** A resposta da IA: a ordem, um parágrafo por alavanca e o resumo. */
function advice(order: string[], explanations: Partial<Record<LeverId, string>>, summary: string): string {
  return JSON.stringify({
    order,
    explanations: Object.entries(explanations).map(([id, text]) => ({ id, text })),
    summary,
  });
}

const ask = (page: Page) => page.getByTestId('margin-advisor-ask');
const badge = (page: Page) => page.getByTestId('margin-advisor-badge');
const explanation = (page: Page, id: LeverId) => marginLever(page, id).getByTestId('margin-lever-explanation');

/** A lista na ordem do efeito, utilizável e sem nada da IA. */
async function expectPlainList(page: Page): Promise<void> {
  expect((await readMarginLevers(page)).map((l) => l.id)).toEqual([...LEVERS_BY_EFFECT]);
  await expect(page.getByTestId('margin-lever-explanation')).toHaveCount(0);
  await expect(page.getByTestId('margin-advisor-summary')).toHaveCount(0);
  await expect(marginLever(page, 'removeDiscount').getByTestId('margin-lever-apply')).toBeEnabled();
}

test.describe('Fluxo 5.19 — Consultor de margem com IA', () => {
  test.describe.configure({ timeout: 180_000 });

  // E13 — §11 back 4 e 6; cenário 5.19, CF-01, CF-03 e CE-05.
  test('E13 @flow a IA reordena e explica as mesmas alavancas; o texto com valor inventado não aparece, e aplicar muda o campo da alavanca clicada, sem salvar', async ({
    authApi,
    authPage,
  }) => {
    await apiSetAiFeature(authApi, MARGIN_ADVISOR, true);
    await apiCompleteOnboarding(authApi);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const { budget } = await setupLeverBudget(authApi, marker);
    const aiOrder: LeverId[] = [
      'chargePersonAtCost',
      'removeDiscount',
      'chargeSuggestedDisplacement',
      'oneLessPerson',
      'billOneMorePerson',
    ];
    await fakeOpenAi.scriptNext(
      marker,
      advice(
        aiOrder,
        {
          chargePersonAtCost: 'O cliente quase não sente, e a pessoa deixa de dar prejuízo.',
          removeDiscount: 'É o que mais ajuda: a margem sobe R$ 105,28.',
          chargeSuggestedDisplacement: 'A viagem passa a ser paga: a margem sobe R$ 50,76.',
          oneLessPerson: 'Suba o preço para R$ 9.999,99.',
          billOneMorePerson: 'A margem sobe R$ 67,68.',
        },
        'Comece pelo valor por pessoa e reveja o desconto.',
      ),
    );

    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await openMarginLevers(authPage);
    await expectPlainList(authPage);
    const calculated = await readMarginLevers(authPage);

    await ask(authPage).click();
    await expect(badge(authPage)).toHaveText('ordenado pela IA', { timeout: 30_000 });
    await expect(ask(authPage)).toHaveCount(0);
    await expect(authPage.getByTestId('margin-advisor-summary')).toHaveText(
      'Comece pelo valor por pessoa e reveja o desconto.',
    );
    const advised = await readMarginLevers(authPage);
    expect(advised.map((l) => l.id), 'a ordem da IA').toEqual(aiOrder);
    expect(advised, 'as mesmas alavancas e os mesmos valores').toEqual(
      aiOrder.map((id) => calculated.find((l) => l.id === id)),
    );
    await expect(explanation(authPage, 'removeDiscount')).toHaveText('É o que mais ajuda: a margem sobe R$ 105,28.');
    await expect(explanation(authPage, 'billOneMorePerson')).toHaveText('A margem sobe R$ 67,68.');
    await expect(explanation(authPage, 'oneLessPerson'), 'fica só o texto fixo').toHaveCount(0);
    await expect(marginLever(authPage, 'oneLessPerson')).toContainText('Levar uma pessoa a menos');
    await expect(authPage.getByTestId('margin-levers-panel')).not.toContainText('9.999,99');

    // A segunda da tela é "Tirar o desconto"; antes da IA, a segunda era "Levar uma pessoa a menos".
    await applyMarginLever(authPage, advised[1]!.id);
    await expect(summaryTotal(authPage)).toHaveText('R$ 1.120,00');
    await expect(authPage.getByTestId('budget-form-teamSize')).toHaveValue('3');
    await expect(badge(authPage)).toHaveCount(0);
    await expect(authPage.getByTestId('margin-lever-explanation')).toHaveCount(0);
    await expect(authPage.getByTestId('margin-levers-outdated')).toBeVisible();
    expect(await apiGetBudgetPricing(authApi, budget.id), 'nada é gravado sem salvar').toMatchObject({
      total: 1008,
      discountApplied: 112,
    });
  });

  // E13 — §11 regra 1; cenário 5.19, CE-01.
  test('E13 @flow com a função desligada a tela mostra o estado e mantém a lista, sem gastar IA', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const { budget, composition } = await setupLeverBudget(authApi, marker);

    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await openMarginLevers(authPage);
    await ask(authPage).click();
    const off = authPage.getByTestId('ai-feature-off-state');
    await expect(off).toContainText('A explicação das alavancas com IA está desligada');
    await expect(off).toContainText(
      'Ative o Consultor de margem do orçamento na Central de IA para a IA ordenar e explicar as alavancas.',
    );
    await expectPlainList(authPage);
    await expect(ask(authPage)).toBeEnabled();

    const refused = await postMarginAdvisor(authApi, composition);
    expect(refused.status()).toBe(403);
    expect(await apiErrorCodes(refused)).toEqual(['AiFeature.Disabled']);
    expect(await aiCallsWith(marker)).toBe(0);
    expect(await apiAiTokensUsed(authApi)).toBe(0);

    await off.getByTestId('ai-feature-off-state-cta').click();
    await expect(authPage).toHaveURL(/\/app\/settings\/ai-features/);
  });

  // E55 — §11 back 4; cenário 5.19, CF-02.
  test('E55 @flow provedor fora ou resposta que não se aproveita: a lista fica na ordem do efeito, a nova tentativa funciona, e o uso só sobe quando o provedor respondeu', async ({
    authApi,
    authPage,
  }) => {
    await apiSetAiFeature(authApi, MARGIN_ADVISOR, true);
    await apiCompleteOnboarding(authApi);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const { budget } = await setupLeverBudget(authApi, marker);
    /** Pede a explicação e espera a resposta do back. */
    const askAndWait = async (): Promise<void> => {
      const answered = authPage.waitForResponse((r) => r.url().endsWith('/api/budgets/margin-advisor'), {
        timeout: 60_000,
      });
      await ask(authPage).click();
      expect((await answered).status(), 'falha da IA não é erro').toBe(200);
    };

    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await openMarginLevers(authPage);

    await fakeOpenAi.failNext(marker, 10);
    try {
      await askAndWait();
    } finally {
      await fakeOpenAi.failNext(marker, 0);
    }
    await expect(badge(authPage)).toHaveText(UNAVAILABLE);
    await expectPlainList(authPage);
    expect(await aiCallsWith(marker), 'o provedor foi chamado').toBeGreaterThan(0);
    expect(await apiAiTokensUsed(authApi), 'sem resposta não há uso').toBe(0);

    // Só ids que o sistema não enviou.
    await fakeOpenAi.scriptNext(marker, advice(['subirPreco'], {}, 'Suba o preço.'));
    await askAndWait();
    await expect(badge(authPage)).toHaveText(UNAVAILABLE);
    await expectPlainList(authPage);
    const afterUnknownIds = await apiAiTokensUsed(authApi);
    expect(afterUnknownIds, 'o provedor respondeu').toBeGreaterThan(0);

    // Texto sem JSON, na tentativa e na repetição.
    await fakeOpenAi.scriptNext(marker, 'Não consigo ajudar com isso.', 2);
    await askAndWait();
    await expect(badge(authPage)).toHaveText(UNAVAILABLE);
    await expectPlainList(authPage);
    const afterInvalid = await apiAiTokensUsed(authApi);
    expect(afterInvalid).toBeGreaterThan(afterUnknownIds);

    const reversed = [...LEVERS_BY_EFFECT].reverse();
    await fakeOpenAi.scriptNext(marker, advice(reversed, { oneLessPerson: 'A margem sobe R$ 100,00.' }, 'Reveja a equipe.'));
    await askAndWait();
    await expect(badge(authPage)).toHaveText('ordenado pela IA');
    expect((await readMarginLevers(authPage)).map((l) => l.id)).toEqual(reversed);
    await expect(explanation(authPage, 'oneLessPerson')).toHaveText('A margem sobe R$ 100,00.');
    expect(await apiAiTokensUsed(authApi)).toBeGreaterThan(afterInvalid);
  });

  // E55 — §11 back 3; "O que conferir" do 5.19 e o filtro único de dados pessoais (docs/LGPD.md).
  test('E55 @flow o pedido que chega ao provedor não tem nome, telefone nem endereço do cliente, e CPF, telefone e e-mail digitados num nome viram marcador', async ({
    authApi,
  }) => {
    await apiSetAiFeature(authApi, MARGIN_ADVISOR, true);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const typed = { phone: '(41) 98877-6655', email: 'ana.lima@e2e.test', cpf: '123.456.789-09' };
    const { budget, address, composition } = await setupLeverBudget(
      authApi,
      `${marker} ${typed.phone} ${typed.email} ${typed.cpf}`,
    );
    const clientRes = await authApi.get(`/api/clients/${budget.clientId}`);
    const client = await readJson<{ name: string; email: string; phone: string }>(clientRes);
    await fakeOpenAi.scriptNext(marker, advice([...LEVERS_BY_EFFECT], {}, 'Reveja o desconto.'));

    // O mesmo pedido da tela, que leva o cliente e o endereço da festa ao back.
    const res = await postMarginAdvisor(authApi, { ...composition, clientId: budget.clientId });
    expect(res.status()).toBe(200);
    expect((await readJson<{ aiOrdered: boolean }>(res)).aiOrdered).toBe(true);

    const calls = (await fakeOpenAi.inbox({ path: '/chat/completions' }))
      .map((e) => JSON.stringify(e.body))
      .filter((body) => body.includes(marker));
    expect(calls).toHaveLength(1);
    const prompt = calls[0]!;
    const secrets = {
      'nome do cliente': client.name,
      'telefone do cliente': client.phone.replace(/\D/g, '').slice(-9),
      'e-mail do cliente': client.email,
      'rua da festa': address.street as string,
      'CEP da festa': address.zipCode as string,
      'telefone digitado': typed.phone,
      'e-mail digitado': typed.email,
      'CPF digitado': typed.cpf,
    };
    for (const [what, value] of Object.entries(secrets)) {
      expect(value, `${what}: há o que procurar`).toBeTruthy();
      expect(prompt, what).not.toContain(value);
    }
    expect(prompt, 'os três viram marcador, no lugar deles').toContain(`${marker} [telefone] [e-mail] [CPF]`);
  });

  // E56 — §11 regra 2; cenário 5.19, CE-03.
  test('E56 @flow o Financeiro vê a lista sem o botão da IA, e pela API recebe 403 por permissão', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await apiSetAiFeature(authApi, MARGIN_ADVISOR, true);
    await apiCompleteOnboarding(authApi);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const { budget, composition } = await setupLeverBudget(authApi, marker);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    await withSessionPage(browser, financial, async (page) => {
      await openBudgetForm(page, budget.id, 'R$ 1.008,00');
      await openMarginLevers(page);
      await expect(marginLever(page, 'removeDiscount')).toBeVisible();
      await expect(ask(page)).toHaveCount(0);
      const refused = await postMarginAdvisor(financial.api, composition);
      expect(refused.status()).toBe(403);
      expect(await apiErrorCodes(refused)).toEqual(['Auth.PermissionDenied']);
    });
    expect(await aiCallsWith(marker)).toBe(0);
    expect(await apiAiTokensUsed(authApi)).toBe(0);
  });

  // E56 — §11 regra 2; cenário 5.19, CE-02.
  test('E56 @flow a empresa sem IA no plano vê a lista sem o botão, e pela API recebe 403 pelo plano', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    setSubscriptionPlanDirect(tenant.tenantId, 'plan_free');
    await apiCompleteOnboarding(authApi);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const { budget, composition } = await setupLeverBudget(authApi, marker);

    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await openMarginLevers(authPage);
    await expectPlainList(authPage);
    await expect(ask(authPage)).toHaveCount(0);
    const refused = await postMarginAdvisor(authApi, composition);
    expect(refused.status()).toBe(403);
    expect(await apiErrorCodes(refused)).toEqual(['Entitlement.NotIncludedInPlan']);
    expect(await aiCallsWith(marker)).toBe(0);
  });

  // E56 — §11 regra 6; cenário 5.19, CE-08.
  test('E56 @flow com o saldo de IA do mês esgotado a tela mostra a frase e mantém a lista, sem chamar o provedor', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    await apiSetAiFeature(authApi, MARGIN_ADVISOR, true);
    await apiCompleteOnboarding(authApi);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const { budget, composition } = await setupLeverBudget(authApi, marker);
    seedAiTokensUsedDirect(tenant.tenantId, 50_000);

    await openBudgetForm(authPage, budget.id, 'R$ 1.008,00');
    await openMarginLevers(authPage);
    await ask(authPage).click();
    await expect(authPage.getByTestId('margin-advisor-error')).toHaveText(
      'Tokens do mês esgotados (50000/50000). Faça upgrade do plano ou aguarde o próximo período.',
    );
    await expectPlainList(authPage);
    const refused = await postMarginAdvisor(authApi, composition);
    expect(refused.status()).toBe(400);
    expect(await apiErrorCodes(refused)).toEqual(['Ai.TokensExhausted']);
    expect(await aiCallsWith(marker)).toBe(0);
    expect(await apiAiTokensUsed(authApi)).toBe(50_000);
  });
});

// E56 — §11 regra 4; cenário 5.19, CE-07.
twoTenantsTest(
  'E56 @flow Fluxo 5.19 — atividade da empresa B na composição é recusada na A como na prévia, sem chamar o provedor',
  async ({ apiA, apiB }) => {
    twoTenantsTest.setTimeout(120_000);
    await apiSetAiFeature(apiA, MARGIN_ADVISOR, true);
    const marker = `Deslocamento ${uniqueSuffix()}`;
    const { activity, composition } = await setupLeverBudget(apiA, marker);
    const theirs = await apiCreateActivity(apiB, { price: 50 });
    const mixed = { ...composition, items: [activity, theirs].map((a) => ({ activityId: a.id, quantity: 1 })) };

    const refused = await postMarginAdvisor(apiA, mixed);
    expect(refused.status()).toBe(400);
    const errors = await apiErrors(refused);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.description).toContain('não existe ou não pertence ao tenant.');
    expect(errors, 'a mesma recusa da prévia').toEqual(await apiErrors(await postPreview(apiA, mixed)));
    expect(await refused.text(), 'não revela nada da outra empresa').not.toContain(theirs.name);
    expect(await aiCallsWith(marker)).toBe(0);
    expect(await apiAiTokensUsed(apiA)).toBe(0);
  },
);
