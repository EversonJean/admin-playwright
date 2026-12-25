import { APIRequestContext, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { twoTenantsTest } from '../../fixtures/two-tenants.fixture';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateCollaborator,
  apiSetAiFeature,
} from '../../helpers/api-entities';
import { apiAssignCollaborator, apiGetEvent } from '../../helpers/api-event-flow';
import { apiCloseParty, openEventCost, setupCostAndLimits } from '../../helpers/budget-pricing';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { loginWithoutPermissions, setupAcceptedEvent, withSessionPage } from '../../helpers/setup-flows';
import { nextSaturday, WEEK_STAFFING_ROUTE } from '../../helpers/week-staffing';

/**
 * Fluxo: 7.7 — Previsto no orçamento e escala atual
 * Diagrama: docs/fluxos/negocio-7.7-previsto-no-orcamento-e-escala-atual.mmd
 *
 * E11, E47, E48 e E49 do registro e2e do PLANO-PRECIFICACAO-DO-ORCAMENTO (§9,
 * PO-I, Etapa 383). Festa de R$ 1.000,00 com 3 pessoas: 1 líder Pleno (R$ 150,00)
 * e 2 Júnior (R$ 100,00), imposto de 6% e margem de R$ 590,00.
 */

const PLANNED = 'Previsto no orçamento: R$ 350,00 (1 líder Pleno + 2 x Júnior)';

const teamLine = (page: Page) => page.getByTestId('event-team-cost-line');
const getComparison = (api: APIRequestContext, eventId: string) => api.get(`/api/events/${eventId}/team-cost-comparison`);

async function openTeamTab(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}`);
  await page.getByRole('tab', { name: 'Equipe', exact: true }).click({ timeout: 45_000 });
}

/** O quadro "Custo e margem" com o custo e a composição do aceite, sem aviso de reprecificação. */
async function expectFrozenCost(page: Page, eventId: string): Promise<void> {
  await openEventCost(page, eventId);
  await expect(page.getByTestId('event-cost-term-Team')).toHaveText('R$ 350,00');
  await expect(page.getByTestId('event-cost-team-composition')).toHaveText(
    '1 líder (Pleno, R$ 150,00) + 2 x Júnior (R$ 100,00)',
  );
  await expect(page.getByTestId('event-cost-margin')).toHaveText('R$ 590,00 · 59,0%');
  await expect(page.getByTestId('event-cost-stale-banner')).toHaveCount(0);
}

/** O que a escala nunca muda: total, marca de reprecificação e versões do custo congelado. */
async function frozenFacts(api: APIRequestContext, eventId: string) {
  const event = (await apiGetEvent(api, eventId)) as unknown as { total: number; repricingRequired: boolean };
  const res = await api.get(`/api/events/${eventId}/cost-snapshots`);
  await assertOk(res, 'GET /api/events/{id}/cost-snapshots');
  return {
    total: event.total,
    repricingRequired: event.repricingRequired,
    snapshots: await readJson<unknown[]>(res),
  };
}

test.describe('Fluxo 7.7 — Previsto no orçamento e escala atual', () => {
  test.describe.configure({ timeout: 180_000 });

  // E11 — §9 item 3; cenário 7.7, CF-01 e CF-02.
  test('E11 @flow trocar um escalado por outro mais barato muda a escala atual, e não o previsto, o preço nem a margem estimada', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { leadId, supportId } = await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const { eventId } = await apiCloseParty(authApi, { activityIds: [activity.id], teamSize: 3 });
    const leader = await apiCreateCollaborator(authApi, { levelId: leadId });
    const junior = await apiCreateCollaborator(authApi, { levelId: supportId });
    const secondLead = await apiCreateCollaborator(authApi, { levelId: leadId });
    const cheaper = await apiCreateCollaborator(authApi, { levelId: supportId, defaultPaymentPerEvent: 60 });
    await apiAssignCollaborator(authApi, eventId, leader.id, { isLeader: true });
    await apiAssignCollaborator(authApi, eventId, junior.id);
    await apiAssignCollaborator(authApi, eventId, secondLead.id);
    const before = await frozenFacts(authApi, eventId);
    expect(before).toMatchObject({ total: 1000, repricingRequired: false });
    expect(before.snapshots).toHaveLength(1);

    await openTeamTab(authPage, eventId);
    await expect(teamLine(authPage)).toHaveText(`${PLANNED} · Escala atual: R$ 400,00 · R$ 50,00 acima do previsto`);
    await expect(authPage.getByTestId('event-team-cost-note')).toHaveText(
      'Escalar pessoas mais baratas não muda o preço nem a margem estimada. A diferença aparece na margem real.',
    );

    await authPage.getByTestId(`event-detail-team-remove-${secondLead.id}`).click();
    await authPage.getByTestId('confirm-ok').click();
    await expect(teamLine(authPage)).toHaveText(`${PLANNED} · Escala atual: R$ 250,00 · falta 1 pessoa`);

    await authPage.getByTestId('event-detail-team-assign').click();
    await authPage.getByTestId('assign-collaborator-select').click();
    await authPage.getByTestId(`assign-collaborator-option-${cheaper.id}`).click();
    await authPage.getByTestId('assign-collaborator-confirm').click();
    await expect(teamLine(authPage), 'o valor próprio vale no lugar do nível').toHaveText(
      `${PLANNED} · Escala atual: R$ 310,00 · R$ 40,00 abaixo do previsto`,
    );

    await expectFrozenCost(authPage, eventId);
    expect(await frozenFacts(authApi, eventId)).toEqual(before);
  });

  // E47 — §9 back 1 e 2, regra 3; cenário 7.7, CF-01 e CE-06.
  test('E47 @flow o aceite congela a composição, a mesma na aba Equipe e no custo; mudar o valor do nível altera só a escala atual, e equipe incompleta não mostra a diferença', async ({
    authApi,
    authPage,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { leadId, supportId } = await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const { eventId } = await apiCloseParty(authApi, { activityIds: [activity.id], teamSize: 3 });
    const leader = await apiCreateCollaborator(authApi, { levelId: leadId });
    const junior = await apiCreateCollaborator(authApi, { levelId: supportId });
    const secondJunior = await apiCreateCollaborator(authApi, { levelId: supportId });
    await apiAssignCollaborator(authApi, eventId, leader.id, { isLeader: true });
    await apiAssignCollaborator(authApi, eventId, junior.id);

    await openTeamTab(authPage, eventId);
    await expect(teamLine(authPage), 'dois valores, sem a diferença').toHaveText(
      `${PLANNED} · Escala atual: R$ 250,00 · falta 1 pessoa`,
    );
    await expectFrozenCost(authPage, eventId);

    const raised = await authApi.put(`/api/collaborator-levels/${supportId}`, {
      data: { name: 'Júnior', order: 1, baseValue: 130, description: null, canLead: false, status: 'Active' },
    });
    await assertOk(raised, 'PUT /api/collaborator-levels/{id}');
    await openTeamTab(authPage, eventId);
    await expect(teamLine(authPage)).toHaveText(`${PLANNED} · Escala atual: R$ 280,00 · falta 1 pessoa`);

    await apiAssignCollaborator(authApi, eventId, secondJunior.id);
    await openTeamTab(authPage, eventId);
    await expect(teamLine(authPage)).toHaveText(`${PLANNED} · Escala atual: R$ 410,00 · R$ 60,00 acima do previsto`);
    await expectFrozenCost(authPage, eventId);
  });

  // E48 — §9 back 3.
  test('E48 @flow trocar o líder e aplicar a proposta da semana não criam versão do custo congelado, não mudam o total e não pedem reprecificação', async ({
    authApi,
    authPage,
  }) => {
    await apiSetAiFeature(authApi, 'ai_optimal_staffing', true);
    await apiCompleteOnboarding(authApi);
    const { leadId, supportId } = await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const { eventId } = await setupAcceptedEvent(authApi, {
      activityIds: [activity.id],
      budget: { eventDate: nextSaturday(), childrenCount: 20, teamSize: 3, teamPricePerCollaborator: 0 },
    });
    const leader = await apiCreateCollaborator(authApi, { levelId: leadId });
    const newLeader = await apiCreateCollaborator(authApi, { levelId: leadId });
    const junior = await apiCreateCollaborator(authApi, { levelId: supportId });
    await apiAssignCollaborator(authApi, eventId, leader.id, { isLeader: true });
    await apiAssignCollaborator(authApi, eventId, newLeader.id);
    const before = await frozenFacts(authApi, eventId);
    expect(before).toMatchObject({ total: 1000, repricingRequired: false });
    expect(before.snapshots).toHaveLength(1);

    await openTeamTab(authPage, eventId);
    await expect(teamLine(authPage)).toHaveText(`${PLANNED} · Escala atual: R$ 300,00 · falta 1 pessoa`);
    await authPage.getByTestId(`event-detail-team-set-leader-${newLeader.id}`).click();
    await authPage.getByTestId('confirm-ok').click();
    await expect(authPage.getByTestId(`event-detail-team-leader-chip-${newLeader.id}`)).toBeVisible();
    await expect(teamLine(authPage)).toHaveText(`${PLANNED} · Escala atual: R$ 300,00 · falta 1 pessoa`);
    expect(await frozenFacts(authApi, eventId), 'depois de trocar o líder').toEqual(before);

    // A proposta da semana, com a leitura da IA roteirizada: o Júnior é o único livre.
    await fakeOpenAi.scriptNext(
      eventId,
      JSON.stringify({ perEvent: [{ eventId, text: 'Falta uma pessoa de apoio.' }], risks: [], uncovered: [] }),
    );
    await authPage.goto(WEEK_STAFFING_ROUTE);
    await expect(authPage.getByTestId(`week-staffing-row-${eventId}`)).toBeVisible({ timeout: 45_000 });
    await authPage.getByTestId('week-staffing-propose').click();
    await expect(
      authPage.locator(
        `[data-testid^="week-staffing-draft-entry-"][data-collaborator-id="${junior.id}"][data-event-id="${eventId}"]`,
      ),
    ).toBeVisible({ timeout: 30_000 });
    await authPage.getByTestId('week-staffing-draft-accept-all').click();
    await authPage.getByTestId('week-staffing-apply-button').click();
    const applied = authPage.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/draft\/[^/]+\/apply$/.test(new URL(r.url()).pathname),
    );
    await authPage.getByTestId('confirm-ok').click();
    expect((await applied).status(), 'POST apply').toBe(200);
    await expect(authPage.getByTestId(`week-staffing-member-${eventId}-${junior.id}`)).toBeVisible();

    await openTeamTab(authPage, eventId);
    await expect(teamLine(authPage)).toHaveText(`${PLANNED} · Escala atual: R$ 400,00 · R$ 50,00 acima do previsto`);
    await expectFrozenCost(authPage, eventId);
    expect(await frozenFacts(authApi, eventId), 'depois de aplicar a proposta').toEqual(before);
  });

  // E49 — §9 regra 2; cenário 7.7, CE-04.
  test('E49 @flow sem pricing.viewmargin a linha não aparece, a equipe aparece, e o pedido dá 403', async ({
    authApi,
    authPage,
    tenant,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    const { leadId } = await setupCostAndLimits(authApi);
    const activity = await apiCreateActivity(authApi, { price: 50 });
    const { eventId } = await apiCloseParty(authApi, { activityIds: [activity.id], teamSize: 3 });
    const leader = await apiCreateCollaborator(authApi, { levelId: leadId });
    await apiAssignCollaborator(authApi, eventId, leader.id, { isLeader: true });

    await openTeamTab(authPage, eventId);
    await expect(teamLine(authPage), 'o Dono vê').toHaveText(
      `${PLANNED} · Escala atual: R$ 150,00 · faltam 2 pessoas`,
    );

    const session = await loginWithoutPermissions(tenant.tenantId, ['pricing.viewmargin']);
    await withSessionPage(browser, session, async (page) => {
      const asked: string[] = [];
      page.on('request', (r) => {
        if (r.url().includes('/team-cost-comparison')) asked.push(r.url());
      });
      await openTeamTab(page, eventId);
      await expect(page.getByTestId(`event-detail-team-leader-chip-${leader.id}`)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('event-team-cost')).toHaveCount(0);
      expect(asked, 'a tela nem pede').toEqual([]);

      const refused = await getComparison(session.api, eventId);
      expect(refused.status()).toBe(403);
      expect(await apiErrorCodes(refused)).toEqual(['Auth.PermissionDenied']);
    });
  });
});

// E49 — §9 regra 1; cenário 7.7, CE-05.
twoTenantsTest('E49 @flow Fluxo 7.7 — a festa da empresa B dá 404 na A', async ({ apiA, apiB }) => {
  twoTenantsTest.setTimeout(120_000);
  await setupCostAndLimits(apiB);
  const activity = await apiCreateActivity(apiB, { price: 50 });
  const { eventId } = await apiCloseParty(apiB, {
    activityIds: [activity.id],
    teamSize: 3,
    eventDate: tenantDayPlus(20),
  });
  const own = await getComparison(apiB, eventId);
  await assertOk(own, 'GET team-cost-comparison (B)');
  expect(await readJson(own)).toMatchObject({ plannedTeamCost: 350, scheduledCount: 0, missingCount: 3, difference: null });

  const refused = await getComparison(apiA, eventId);
  expect(refused.status()).toBe(404);
  expect(await apiErrorCodes(refused)).toEqual(['Event.NotFound']);
});
