import { APIRequestContext, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiSetCompanyAddress,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import { apiSendBudget } from '../../helpers/api-event-flow';
import {
  apiCreateFlatDisplacementRule,
  apiCreatePricedBudget,
  apiGetBudgetPricing,
  apiListClientEvents,
  leaveDraftOnScreen,
  openBudgetForm,
  percentDiscount,
  setupCostAndLimits,
  weeklySeries,
} from '../../helpers/budget-pricing';
import { seedConnectedWhatsappTenantDirect, whatsAppTemplateIdByNameDirect } from '../../helpers/db-helper';
import { uniquePointNear } from '../../helpers/fake-providers';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { loginAsRole, openSessionPage, RoleSession } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import { addressAt } from '../../helpers/week-staffing';
import {
  digitsOf,
  enableWhatsAppFeaturesDirect,
  fakeCallsMentioning,
  fakeMessagesTo,
  uniquePhoneE164,
} from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 5.14 — Piso, folga e limites do orçamento
 * Diagrama: docs/fluxos/negocio-5.14-piso-folga-e-limites-do-orcamento.mmd
 *
 * E4, E5, E26, E27 e E28 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§4,
 * PO-B, Etapa 378).
 */

const refusalText = (verb: 'enviar' | 'fechar'): string =>
  'Desconto de 30% acima do limite de 20% da empresa. Reduza o desconto ou peça a quem tem a ' +
  `permissão de liberar desconto para ${verb} este orçamento.`;

/** Sessão de um papel do tenant, com página própria. */
async function withRole(
  browser: Parameters<typeof openSessionPage>[0],
  tenantId: string,
  role: 'Admin' | 'Manager',
  run: (page: Page, session: RoleSession) => Promise<void>,
): Promise<void> {
  const session = await loginAsRole(tenantId, role);
  const view = await openSessionPage(browser, session.tokens);
  try {
    await run(view.page, session);
  } finally {
    await view.context.close();
    await session.api.dispose();
  }
}

/** O orçamento continua em rascunho e nenhuma festa nasceu. */
async function expectStillDraft(api: APIRequestContext, budget: { id: string; clientId: string }): Promise<void> {
  expect((await apiGetBudgetPricing(api, budget.id)).status).toBe('Draft');
  expect(await apiListClientEvents(api, budget.clientId), 'nenhum evento criado').toEqual([]);
}

test.describe('Fluxo 5.14 — Piso, folga e limites do orçamento', () => {
  test.describe.configure({ timeout: 180_000 });

  test('E4 @flow Gestor não envia nem fecha com desconto acima do limite; Administrador envia', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] }, percentDiscount(30));

    await withRole(browser, tenant.tenantId, 'Manager', async (page) => {
      await openBudgetForm(page, budget.id, 'R$ 700,00');
      await expect(page.getByTestId('budget-form-discount-limit')).toHaveText(
        'Acima do limite de 20%: só quem tem a permissão de liberar desconto envia ou fecha',
      );
      for (const [action, verb] of [['send', 'enviar'], ['accept', 'fechar']] as const) {
        const refused = await leaveDraftOnScreen(page, budget.id, action);
        expect(refused.status, action).toBe(409);
        expect(refused.body.errors?.map((e) => e.code), action).toEqual(['Budget.DiscountAboveLimit']);
        await expect(snack(page, refusalText(verb))).toBeVisible();
        await expectStillDraft(authApi, budget);
      }
    });

    await withRole(browser, tenant.tenantId, 'Admin', async (page) => {
      await openBudgetForm(page, budget.id, 'R$ 700,00');
      await expect(page.getByTestId('budget-form-discount-limit')).toHaveText('Acima do limite de 20% (você pode liberar)');
      expect((await leaveDraftOnScreen(page, budget.id, 'send')).status).toBe(200);
      await expect(page.getByTestId('send-budget-link')).toBeVisible();
    });
    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Sent');
  });

  test('E5 @flow piso e folga aparecem com o custo completo; com o transporte não estimado, o atalho leva ao local e, resolvido, eles aparecem', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    await apiSetCompanyAddress(authApi, addressAt(uniquePointNear({ lat: -25.4284, lng: -49.2733 }), 'Centro'));
    const displacementRuleId = await apiCreateFlatDisplacementRule(authApi, {
      name: 'Combustível',
      amount: 80,
      purpose: 'Cost',
    });
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const complete = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] });
    const incomplete = await apiCreatePricedBudget(
      authApi,
      { activityIds: [activity.id] },
      { additionalCostLines: [{ name: 'Transporte da equipe', kind: 'ByDistance', amount: 0, displacementRuleId }] },
    );
    const floor = authPage.getByTestId('budget-cost-floor');
    const room = authPage.getByTestId('budget-cost-discount-room');

    // CF-01 — custo de R$ 250,00 e imposto de 6%.
    await openBudgetForm(authPage, complete.id, 'R$ 1.000,00');
    await expect(floor).toHaveText('R$ 265,96');
    await expect(room).toHaveText('R$ 734,04');
    await expect(authPage.getByTestId('budget-form-discount-room')).toHaveText(
      'Ainda cabem R$ 200,00 de desconto dentro do limite',
    );

    // CF-04 — sem endereço no mapa não há piso; o atalho leva ao campo.
    await openBudgetForm(authPage, incomplete.id, 'R$ 1.000,00');
    await expect(authPage.getByTestId('budget-cost-floor-incomplete')).toHaveText(
      'Piso e folga aparecem quando todo o custo estiver estimado',
    );
    await expect(floor).toHaveCount(0);
    await expect(room).toHaveCount(0);
    const shortcut = authPage.getByTestId('budget-cost-unavailable').getByRole('button', {
      name: 'Informar o local do evento',
    });
    await shortcut.click();
    await expect(authPage.getByTestId('budget-form-eventLocation')).toBeFocused();

    await authPage.getByTestId('budget-form-find-address').click();
    await authPage.getByTestId('find-address-query').fill('Rua das Festas Curitiba');
    await authPage.locator('[data-testid^="find-address-option-"]').first().click();
    const confirm = authPage.getByTestId('find-address-confirm');
    await expect(confirm).toBeEnabled({ timeout: 15_000 });
    await confirm.click();

    await expect(floor).toHaveText('R$ 351,06', { timeout: 30_000 });
    await expect(room).toHaveText('R$ 648,94');
    await expect(shortcut).toHaveCount(0);
    await expect(authPage.getByTestId('budget-cost-floor-incomplete')).toHaveCount(0);
  });

  test('E26 @flow orçamento recorrente com prejuízo em cada data é recusado no envio e no fechar, mesmo com o total da série acima do custo de uma festa', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 10 });
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreatePricedBudget(authApi, {
      activityIds: [activity.id],
      eventDate,
      recurrence: weeklySeries(eventDate, 4),
    });

    await openBudgetForm(authPage, budget.id, 'R$ 800,00');
    await expect(authPage.getByTestId('budget-cost-per-occurrence')).toHaveText('(por ocorrência)');
    await expect(authPage.getByTestId('budget-cost-floor')).toHaveText('R$ 265,96');
    await expect(authPage.getByTestId('budget-cost-negative')).toBeVisible();

    for (const action of ['send', 'accept'] as const) {
      const refused = await leaveDraftOnScreen(authPage, budget.id, action);
      expect(refused.status, action).toBe(409);
      expect(refused.body.errors?.map((e) => e.code), action).toEqual(['Budget.NegativeMargin']);
      await expect(snack(authPage, 'Este orçamento fecha no prejuízo')).toBeVisible();
      await expectStillDraft(authApi, budget);
    }
  });

  test('E27 @flow WhatsApp a partir de rascunho com desconto acima do limite: o Gestor é recusado e nada sai; o Administrador envia', async ({
    authApi,
    tenant,
    browser,
  }) => {
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    const channel = seedConnectedWhatsappTenantDirect(tenant.tenantId, [whatsAppTemplateIdByNameDirect('orcamento_pronto')]);
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const phone = uniquePhoneE164();
    const client = await apiCreateClient(authApi, { phone: digitsOf(phone).slice(2) });
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const budget = await apiCreatePricedBudget(
      authApi,
      { clientId: client.id, activityIds: [activity.id] },
      percentDiscount(30),
    );
    const since = new Date().toISOString();

    /** "Enviar por WhatsApp" na tela (sem edição pendente não há confirmação); devolve a resposta do back. */
    const sendOnScreen = async (page: Page) => {
      await openBudgetForm(page, budget.id, 'R$ 700,00');
      const response = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/budgets/${budget.id}/send-whatsapp`),
      );
      await page.getByTestId('budget-form-send-whatsapp').click();
      return response;
    };

    await withRole(browser, tenant.tenantId, 'Manager', async (page) => {
      const refused = await sendOnScreen(page);
      expect(refused.status()).toBe(409);
      const { errors } = (await refused.json()) as { errors: Array<{ code: string }> };
      expect(errors.map((e) => e.code)).toEqual(['Budget.DiscountAboveLimit']);
      await expect(snack(page, refusalText('enviar'))).toBeVisible();
      await expectStillDraft(authApi, budget);
      expect(await fakeCallsMentioning(phone, since), 'nada chega ao WhatsApp').toEqual([]);
    });

    await withRole(browser, tenant.tenantId, 'Admin', async (page) => {
      const sent = await sendOnScreen(page);
      expect(sent.status(), await sent.text()).toBe(200);
    });
    await expect
      .poll(async () => (await fakeMessagesTo(phone, since)).map((e) => e.path), {
        message: 'uma mensagem sai pelo número da empresa',
      })
      .toEqual([`/${channel.phoneNumberId}/messages`]);
    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Sent');
  });

  test('E28 @flow abaixo do valor mínimo a tela avisa e o envio segue', async ({ authApi, authPage }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    await apiSetSettingParameter(authApi, 'FINANCIAL_MIN_EVENT_TOTAL', 500);
    const activity = await apiCreateActivity(authApi, { price: 20 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] });

    await openBudgetForm(authPage, budget.id, 'R$ 400,00');
    await expect(authPage.getByTestId('budget-summary-below-minimum')).toHaveText(
      'Abaixo do valor mínimo por evento (R$ 500,00)',
    );
    expect((await leaveDraftOnScreen(authPage, budget.id, 'send')).status).toBe(200);
    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Sent');
  });

  test('E28 @flow orçamento acima do limite já enviado pelo Administrador é fechado pelo Gestor', async ({
    authApi,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const budget = await apiCreatePricedBudget(authApi, { activityIds: [activity.id] }, percentDiscount(30));
    const admin = await loginAsRole(tenant.tenantId, 'Admin');
    try {
      await apiSendBudget(admin.api, budget.id);
    } finally {
      await admin.api.dispose();
    }

    await withRole(browser, tenant.tenantId, 'Manager', async (page) => {
      await openBudgetForm(page, budget.id, 'R$ 700,00');
      await expect(page.getByTestId('budget-form-discount-limit')).toHaveText(
        'Acima do limite de 20%. Já enviado: "Fechar orçamento" usa o desconto salvo; se você salvar uma alteração, o limite volta a valer',
      );
      expect((await leaveDraftOnScreen(page, budget.id, 'accept')).status).toBe(200);
    });
    expect((await apiGetBudgetPricing(authApi, budget.id)).status).toBe('Accepted');
    expect((await apiListClientEvents(authApi, budget.clientId)).map((e) => e.total)).toEqual([700]);
  });
});

twoTenantsTest.describe('Fluxo 5.14 — Isolamento entre empresas', () => {
  twoTenantsTest.describe.configure({ timeout: 180_000 });

  twoTenantsTest(
    'E28 @flow limite de desconto e valor mínimo da empresa B não valem na A',
    async ({ apiA, apiB, tenantA, browser }) => {
      await apiCompleteOnboarding(apiA);
      await setupCostAndLimits(apiA);
      await apiSetSettingParameter(apiB, 'FINANCIAL_MAX_DISCOUNT_PERCENT', 50);
      await apiSetSettingParameter(apiB, 'FINANCIAL_MIN_EVENT_TOTAL', 5000);
      const activity = await apiCreateActivity(apiA, { price: 50 });
      const budget = await apiCreatePricedBudget(apiA, { activityIds: [activity.id] }, percentDiscount(30));

      await withRole(browser, tenantA.tenantId, 'Manager', async (page) => {
        await openBudgetForm(page, budget.id, 'R$ 700,00');
        await expect(page.getByTestId('budget-form-discount-limit')).toContainText('Acima do limite de 20%');
        await expect(page.getByTestId('budget-summary-below-minimum')).toHaveCount(0);
        const refused = await leaveDraftOnScreen(page, budget.id, 'send');
        expect(refused.status).toBe(409);
        expect(refused.body.errors?.[0]?.description).toBe(refusalText('enviar'));
      });
    },
  );
});
