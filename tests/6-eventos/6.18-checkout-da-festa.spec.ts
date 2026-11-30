import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateEventCategory, apiCreateProduct } from '../../helpers/api-entities';
import {
  apiCreateCheckoutMaterialRule,
  apiCreateCheckoutTemplateItem,
  apiGetCheckoutSetup,
  apiListCheckoutMaterialRules,
  apiTurnOnCheckout,
  materialRuleBody,
  templateItemBody,
} from '../../helpers/event-checkout';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes } from '../../helpers/response';
import { RoleSession, loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { smokeRoute } from '../../helpers/smoke';

/**
 * Fluxo: 6.18 — Checkout da festa (modelo e regras por material)
 * Diagrama: docs/fluxos/negocio-6.18-checkout-da-festa.mmd
 * Plano: docs/implementar/PLANO-CHECKOUT-DA-FESTA.md §3 (CK-A), R9; registro e2e E8 (o modelo).
 *
 * E8: o Gerente e o Financeiro leem o modelo (itens de toda festa e regras por
 * material) sem nenhum botão de escrita e com o interruptor desabilitado, e a
 * escrita feita por fora da tela é recusada com 403 sem mudar nada (CE-07,
 * CE-08); a empresa B não vê o modelo nem a regra da A, e gravar ou excluir o
 * item, a regra, o produto ou a categoria da A responde 404 (CE-10, R2, R3, R9).
 * O checkout de cada festa (o resto do E8) está no `6.20`.
 */

const SETUP_ROUTE = '/app/settings/event-checkout';

test.describe('Fluxo 6.18 — Checkout da festa: modelo e regras por material', () => {
  test('@flow E8: Manager and Financial read the template and the rules without any write button, with the switch disabled, and every write through the API returns 403 and changes nothing', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await apiCompleteOnboarding(authApi);
    const s = uniqueSuffix();
    await apiTurnOnCheckout(authApi);
    const category = await apiCreateEventCategory(authApi, { group: 'Festa', name: `Aniversário ${s}` });
    const categoryItem = await apiCreateCheckoutTemplateItem(authApi, {
      title: `Cantar parabéns com a família ${s}`,
      isMandatory: true,
      eventCategoryId: category.id,
    });
    const product = await apiCreateProduct(authApi, { name: `Pula-pula Castelo ${s}`, isReusable: true });
    const rule = await apiCreateCheckoutMaterialRule(authApi, {
      targetType: 'Product',
      targetId: product.id,
      title: `Contar as 8 estacas ${s}`,
      kind: 'ReturnMaterial',
    });
    const before = await apiGetCheckoutSetup(authApi);
    const rulesBefore = await apiListCheckoutMaterialRules(authApi);
    expect(before.items.length, 'os seis sugeridos e o da categoria').toBe(7);

    const sessions: RoleSession[] = [];
    try {
      for (const role of ['Manager', 'Financial'] as const) {
        const session = await loginAsRole(tenant.tenantId, role);
        sessions.push(session);

        // Leitura: o modelo inteiro e a regra, como o dono vê.
        const read = await apiGetCheckoutSetup(session.api);
        expect(read.items.map((i) => i.id).sort(), `${role} lê os itens de toda festa`).toEqual(
          before.items.map((i) => i.id).sort(),
        );
        expect(read.enabled, `${role} vê o checkout ligado`).toBe(true);
        const rules = await apiListCheckoutMaterialRules(session.api);
        expect(rules.map((r) => r.id), `${role} lê as regras por material`).toEqual([rule.id]);

        // Escrita por fora da tela: 403 em todas.
        const writes = [
          { what: 'POST item', res: () => session.api.post('/api/checkout/template-items', { data: templateItemBody({ title: `Item do ${role} ${s}` }) }) },
          {
            what: 'PUT item',
            res: () =>
              session.api.put(`/api/checkout/template-items/${categoryItem.id}`, {
                data: templateItemBody({ title: `Trocado pelo ${role}`, eventCategoryId: category.id }, categoryItem.sortOrder),
              }),
          },
          { what: 'DELETE item', res: () => session.api.delete(`/api/checkout/template-items/${categoryItem.id}`) },
          { what: 'POST starter', res: () => session.api.post('/api/checkout/template-items/starter') },
          {
            what: 'POST regra',
            res: () =>
              session.api.post('/api/checkout/material-rules', {
                data: materialRuleBody({ targetType: 'Product', targetId: product.id, title: `Regra do ${role} ${s}` }),
              }),
          },
          {
            what: 'PUT regra',
            res: () =>
              session.api.put(`/api/checkout/material-rules/${rule.id}`, {
                data: materialRuleBody({ targetType: 'Product', targetId: product.id, title: `Trocada pelo ${role}` }, rule.sortOrder),
              }),
          },
          { what: 'DELETE regra', res: () => session.api.delete(`/api/checkout/material-rules/${rule.id}`) },
        ];
        for (const w of writes) {
          const res = await w.res();
          expect(res.status(), `${role}: ${w.what}`).toBe(403);
        }

        // A tela: tudo à vista, nenhum botão de escrita, interruptor desabilitado.
        const view = await openSessionPage(browser, session.tokens);
        try {
          const page = view.page;
          await smokeRoute(page, SETUP_ROUTE, { ready: 'event-checkout-setup-page' });
          await expect(page.getByTestId('event-checkout-setup-items-list')).toBeVisible({ timeout: 20_000 });
          for (const item of before.items) {
            await expect(page.getByTestId(`event-checkout-setup-item-${item.id}`), `${role} vê "${item.title}"`).toBeVisible();
          }
          await expect(page.getByTestId(`event-checkout-setup-item-category-${categoryItem.id}`)).toContainText(category.name);
          await expect(page.getByTestId(`event-checkout-setup-item-mandatory-${categoryItem.id}`)).toBeVisible();
          await expect(page.getByTestId(`event-checkout-setup-rule-group-${product.id}`)).toContainText(product.name);
          await expect(page.getByTestId(`event-checkout-setup-rule-${rule.id}`)).toContainText(rule.title);

          for (const testId of [
            'event-checkout-setup-items-add',
            'event-checkout-setup-items-add-empty',
            'event-checkout-setup-starter',
            'event-checkout-setup-rules-add',
          ]) {
            await expect(page.getByTestId(testId), `${role} não tem ${testId}`).toHaveCount(0);
          }
          for (const prefix of [
            'event-checkout-setup-item-edit-',
            'event-checkout-setup-item-delete-',
            'event-checkout-setup-rule-edit-',
            'event-checkout-setup-rule-delete-',
            'event-checkout-setup-rule-group-add-',
          ]) {
            await expect(page.locator(`[data-testid^="${prefix}"]`), `${role} não tem ${prefix}*`).toHaveCount(0);
          }
          await expect(page.getByTestId('event-checkout-setup-enabled').getByRole('switch')).toBeDisabled();
          await expect(page.getByTestId('event-checkout-setup-enabled-readonly')).toHaveText(
            'Só quem edita as configurações da empresa liga ou desliga o checkout.',
          );
        } finally {
          await view.context.close();
        }
      }

      // Nada mudou no modelo do dono.
      const after = await apiGetCheckoutSetup(authApi);
      expect(after.items.map((i) => `${i.id}|${i.title}|${i.isMandatory}`).sort()).toEqual(
        before.items.map((i) => `${i.id}|${i.title}|${i.isMandatory}`).sort(),
      );
      const rulesAfter = await apiListCheckoutMaterialRules(authApi);
      expect(rulesAfter.map((r) => `${r.id}|${r.title}`)).toEqual(rulesBefore.map((r) => `${r.id}|${r.title}`));
    } finally {
      for (const session of sessions) await session.api.dispose();
    }
  });

  test('@flow E8: company B does not see the template items nor the rules of company A, and writing or deleting them, or pointing to the product or the category of A, returns 404 and changes nothing', async ({
    authApi,
  }) => {
    test.setTimeout(180_000);
    const s = uniqueSuffix();
    await apiTurnOnCheckout(authApi);
    const category = await apiCreateEventCategory(authApi, { group: 'Festa', name: `Aniversário ${s}` });
    const item = await apiCreateCheckoutTemplateItem(authApi, { title: `Item só da A ${s}`, eventCategoryId: category.id });
    const product = await apiCreateProduct(authApi, { name: `Pula-pula da A ${s}`, isReusable: true });
    const rule = await apiCreateCheckoutMaterialRule(authApi, {
      targetType: 'Product',
      targetId: product.id,
      title: `Regra só da A ${s}`,
    });
    const before = await apiGetCheckoutSetup(authApi);
    const rulesBefore = await apiListCheckoutMaterialRules(authApi);

    const other = await signupNewTenant();
    const apiB = await createBearerApiContext(other.accessToken);
    try {
      // Leitura: a B não vê nada da A, e o interruptor da A não vale para ela.
      const setupB = await apiGetCheckoutSetup(apiB);
      const idsA = new Set(before.items.map((i) => i.id));
      expect(setupB.items.filter((i) => idsA.has(i.id)), 'itens da A na lista da B').toEqual([]);
      expect(setupB.enabled, 'o checkout da B nasce desligado').toBe(false);
      const rulesB = await apiListCheckoutMaterialRules(apiB);
      expect(rulesB.filter((r) => r.id === rule.id || r.targetId === product.id), 'regra da A na lista da B').toEqual([]);

      // Item e regra da A: 404 com o código de "não encontrado" (R9).
      const putItem = await apiB.put(`/api/checkout/template-items/${item.id}`, {
        data: templateItemBody({ title: 'Trocado pela B' }, item.sortOrder),
      });
      expect(putItem.status(), 'PUT do item da A').toBe(404);
      expect(await apiErrorCodes(putItem)).toContain('CheckoutTemplate.NotFound');
      const deleteItem = await apiB.delete(`/api/checkout/template-items/${item.id}`);
      expect(deleteItem.status(), 'DELETE do item da A').toBe(404);
      expect(await apiErrorCodes(deleteItem)).toContain('CheckoutTemplate.NotFound');

      const putRule = await apiB.put(`/api/checkout/material-rules/${rule.id}`, {
        data: materialRuleBody({ targetType: 'Product', targetId: product.id, title: 'Trocada pela B' }, rule.sortOrder),
      });
      expect(putRule.status(), 'PUT da regra da A').toBe(404);
      expect(await apiErrorCodes(putRule)).toContain('CheckoutRule.NotFound');
      const deleteRule = await apiB.delete(`/api/checkout/material-rules/${rule.id}`);
      expect(deleteRule.status(), 'DELETE da regra da A').toBe(404);
      expect(await apiErrorCodes(deleteRule)).toContain('CheckoutRule.NotFound');

      // Produto e categoria da A no corpo de um item novo da B (R3, R2).
      const ruleOnProductOfA = await apiB.post('/api/checkout/material-rules', {
        data: materialRuleBody({ targetType: 'Product', targetId: product.id, title: `Regra da B no produto da A ${s}` }),
      });
      expect(ruleOnProductOfA.status(), 'regra da B com o produto da A').toBe(404);
      expect(await apiErrorCodes(ruleOnProductOfA)).toContain('CheckoutRule.TargetNotFound');
      const itemOnCategoryOfA = await apiB.post('/api/checkout/template-items', {
        data: templateItemBody({ title: `Item da B na categoria da A ${s}`, eventCategoryId: category.id }),
      });
      expect(itemOnCategoryOfA.status(), 'item da B com a categoria da A').toBe(404);
      expect(await apiErrorCodes(itemOnCategoryOfA)).toContain('CheckoutTemplate.CategoryNotFound');

      // Nada mudou na A, e a B continua sem item nem regra.
      const after = await apiGetCheckoutSetup(authApi);
      expect(after.items.map((i) => `${i.id}|${i.title}`).sort()).toEqual(before.items.map((i) => `${i.id}|${i.title}`).sort());
      expect((await apiListCheckoutMaterialRules(authApi)).map((r) => `${r.id}|${r.title}`)).toEqual(
        rulesBefore.map((r) => `${r.id}|${r.title}`),
      );
      expect((await apiGetCheckoutSetup(apiB)).items).toEqual([]);
      expect(await apiListCheckoutMaterialRules(apiB)).toEqual([]);
    } finally {
      await apiB.dispose();
    }
  });
});
