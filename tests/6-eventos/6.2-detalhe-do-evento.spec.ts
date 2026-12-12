import type { APIRequestContext } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiAddCollaboratorSkill,
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateCollaborator,
  apiCreateSkill,
} from '../../helpers/api-entities';
import { smokeRoute } from '../../helpers/smoke';
import { apiAssignCollaborator, apiGetEvent } from '../../helpers/api-event-flow';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { setupReservedRental } from '../../helpers/rental-preparation';
import { assertOk } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import type { EventDTO } from '../../helpers/types';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 6.2 — Detalhe do evento
 * Diagrama: docs/fluxos/negocio-6.2-detalhe-do-evento.mmd
 *
 * E10 (PLANO-PERFORMANCE §9, PF-G, Etapa 353): "Escalar colaborador" abre
 * depois de UMA requisição (`GET /api/events/{id}/assignable-collaborators`),
 * sem um pedido de habilidades por colaborador, com o indicador de habilidade
 * calculado pelo back e sem quem já está escalado (regras 1, 2 e 4); o painel
 * "Transporte dos brinquedos" carrega numa requisição (`GET
 * /api/rentals/logistics?eventId=`, regras 3 e 4), e a falha dela vira um erro
 * do painel com "Tentar novamente", uma vez só (Telas; cenário 6.2 CE-07).
 */

const ASSIGNABLE_PATH = (eventId: string) => `/api/events/${eventId}/assignable-collaborators`;
const RENTAL_LOGISTICS_BY_EVENT = /\/api\/rentals\/logistics\?/;
const RENTAL_LOGISTICS_BY_RENTAL = /\/api\/rentals\/[0-9a-f-]{36}\/logistics/;
const PER_COLLABORATOR_SKILLS = /\/api\/collaborators\/[0-9a-f-]{36}\/skills/;

/** POST /api/activities/{id}/skill-requirements — habilidade obrigatória na atividade. */
async function apiRequireSkill(api: APIRequestContext, activityId: string, skillId: string): Promise<void> {
  const res = await api.post(`/api/activities/${activityId}/skill-requirements`, {
    data: { skillId, isRequired: true },
  });
  await assertOk(res, 'POST /api/activities/{id}/skill-requirements');
}

/**
 * Espera o add-on ligado por SQL valer no back. O `enableFeatureFlagDirect`
 * grava `AddonActivations` por fora do `SaveChanges`, e o cache de
 * entitlements do tenant (PLANO-PERFORMANCE §3, 60 s) só é invalidado pela
 * gravação do EF: se o tenant já foi lido antes, a chave nova aparece quando o
 * cache vence. A espera termina no primeiro 200 da rota com o entitlement.
 */
async function waitEntitlementLive(api: APIRequestContext, path: string): Promise<void> {
  await expect
    .poll(async () => (await api.get(path)).status(), {
      message: `${path} com o add-on ligado`,
      timeout: 90_000,
      intervals: [1_000, 2_000, 5_000],
    })
    .toBe(200);
}

test.describe('Fluxo 6.2 — Detalhe do evento', () => {
  test('@flow listagem de eventos carrega autenticada', async ({ authPage, authApi }) => {
    // Tenant novo cai no onboardingGuard (Etapa 109) e o goto vira /app/onboarding.
    await apiCompleteOnboarding(authApi);
    await smokeRoute(authPage, '/app/events/list', { ready: 'events-list-page' });
  });

  test('@crud GET /api/events/:id devolve detalhes completos pos-aceite', async ({ authApi }) => {
    const { eventId, clienteId } = await setupAcceptedEvent(authApi);

    const ev = (await apiGetEvent(authApi, eventId)) as unknown as Pick<
      EventDTO,
      'id' | 'clientId' | 'clientName' | 'teamSize' | 'pricingItems' | 'total' | 'status'
    >;
    expect(ev.id).toBe(eventId);
    expect(ev.clientId).toBe(clienteId);
    expect(ev.clientName).toBeTruthy();
    expect(ev.teamSize).toBeGreaterThanOrEqual(0);
    expect(ev.pricingItems?.length).toBeGreaterThanOrEqual(1);
    expect(ev.total).toBeGreaterThan(0);
  });

  test('@crud GET evento inexistente devolve 400 ou 404 (sem 5xx)', async ({ authApi }) => {
    // Back atual devolve 400 (validacao do route param) pra guid que nao
    // corresponde a evento do tenant. Aceita 400 ou 404 — fica documentado
    // que ambos sao OK desde que nao vaze 5xx nem 200.
    const randomGuid = '11111111-2222-3333-4444-555555555555';
    const r = await authApi.get(`/api/events/${randomGuid}`);
    expect([400, 404], `status: ${r.status()}`).toContain(r.status());
  });

  test('E10 @flow "Escalar colaborador" abre com uma requisição, mostra o indicador de habilidade do back, deixa de fora quem já está escalado e escala o escolhido', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const skill = await apiCreateSkill(authApi);
    const activity = await apiCreateActivity(authApi);
    await apiRequireSkill(authApi, activity.id, skill.id);
    const { eventId } = await setupAcceptedEvent(authApi, { activityIds: [activity.id] });

    const skilled = await apiCreateCollaborator(authApi);
    await apiAddCollaboratorSkill(authApi, skilled.id, skill.id);
    const unskilled = await apiCreateCollaborator(authApi);
    const alreadyAssigned = await apiCreateCollaborator(authApi);
    await apiAssignCollaborator(authApi, eventId, alreadyAssigned.id);

    const assignableCalls: string[] = [];
    const perCollaboratorSkillCalls: string[] = [];
    authPage.on('request', (req) => {
      const url = req.url();
      if (url.includes(ASSIGNABLE_PATH(eventId))) assignableCalls.push(url);
      if (PER_COLLABORATOR_SKILLS.test(url)) perCollaboratorSkillCalls.push(url);
    });

    await authPage.goto(`/app/events/${eventId}`);
    await expect(authPage.getByTestId('event-detail-page')).toBeVisible({ timeout: 30_000 });
    await authPage.getByRole('tab', { name: 'Equipe', exact: true }).click();
    await authPage.getByTestId('event-detail-team-assign').click();
    await expect(authPage.getByTestId('assign-collaborator-title')).toHaveText('Escalar colaborador');

    // Regra 4: uma requisição, nenhum pedido de habilidades por colaborador.
    expect(assignableCalls, 'GET assignable-collaborators').toHaveLength(1);
    expect(perCollaboratorSkillCalls, 'nenhum GET .../collaborators/{id}/skills').toHaveLength(0);

    // Regra 2: o requisito da atividade e o indicador calculado no back.
    await expect(authPage.getByTestId(`required-skill-${skill.name}`)).toBeVisible();
    await authPage.getByTestId('assign-collaborator-select').click();
    await expect(authPage.getByTestId(`assign-collaborator-option-${skilled.id}`)).toBeVisible();
    await expect(authPage.getByTestId(`skill-match-full-${skilled.id}`)).toBeVisible();
    await expect(authPage.getByTestId(`skill-match-none-${unskilled.id}`)).toBeVisible();
    await expect(
      authPage.getByTestId(`assign-collaborator-option-${alreadyAssigned.id}`),
      'quem já está escalado fica de fora',
    ).toHaveCount(0);
    // Ordem: por nome, depois estável por Full, Partial, None.
    const optionIds = await authPage
      .locator('mat-option[data-testid^="assign-collaborator-option-"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')!.replace('assign-collaborator-option-', '')));
    expect(optionIds.indexOf(skilled.id), 'Full antes de None').toBeLessThan(optionIds.indexOf(unskilled.id));

    await authPage.getByTestId(`assign-collaborator-option-${skilled.id}`).click();
    await expect(authPage.getByTestId('skill-detail-full')).toBeVisible();
    await authPage.getByTestId('assign-collaborator-confirm').click();
    await expect(snack(authPage, 'Colaborador escalado')).toBeVisible({ timeout: 30_000 });
    await expect(authPage.getByTestId(`event-detail-team-remove-${skilled.id}`)).toBeVisible({ timeout: 30_000 });

    const ev = (await apiGetEvent(authApi, eventId)) as unknown as {
      collaborators: Array<{ collaboratorId: string }>;
    };
    expect(ev.collaborators.map((c) => c.collaboratorId)).toContain(skilled.id);
  });

  test('E10 @flow painel "Transporte dos brinquedos" carrega numa requisição e, se ela falha, mostra o aviso e "Tentar novamente" uma vez só (CE-07)', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(240_000);
    // Antes de qualquer outra chamada do tenant: o cache de entitlements ainda
    // não tem leitura dele (ver `waitEntitlementLive`).
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    await apiCompleteOnboarding(authApi);
    const date = tenantDayPlus(20);
    const { eventId, clienteId } = await setupAcceptedEvent(authApi, { budget: { eventDate: date } });
    await waitEntitlementLive(authApi, `/api/rentals/logistics?eventId=${eventId}`);
    const { rental } = await setupReservedRental(authApi, tenant.tenantId, {
      eventId,
      clientId: clienteId,
      deliveryDate: date,
      enableAddOn: false,
    });

    const byEventCalls: string[] = [];
    const byRentalCalls: string[] = [];
    authPage.on('request', (req) => {
      const url = req.url();
      if (RENTAL_LOGISTICS_BY_EVENT.test(url)) byEventCalls.push(url);
      if (RENTAL_LOGISTICS_BY_RENTAL.test(url)) byRentalCalls.push(url);
    });

    // CE-07 passo 1: o quadro lista a locação com a entrega e a retirada.
    await authPage.goto(`/app/events/${eventId}`);
    const panel = authPage.getByTestId('rental-transport-panel');
    const row = authPage.getByTestId(`rental-transport-panel-row-${rental.id}`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(authPage.getByTestId(`rental-transport-panel-leg-${rental.id}-Delivery`)).toBeVisible();
    await expect(authPage.getByTestId(`rental-transport-panel-leg-${rental.id}-Pickup`)).toBeVisible();
    expect(byEventCalls, 'GET /api/rentals/logistics?eventId=').toHaveLength(1);
    expect(byEventCalls[0]).toContain(`eventId=${eventId}`);
    expect(byRentalCalls, 'nenhum GET /api/rentals/{id}/logistics').toHaveLength(0);

    // Passos 2 e 3: a requisição do painel falha; o erro é do painel, uma vez.
    await authPage.route(RENTAL_LOGISTICS_BY_EVENT, (route) => route.abort());
    await authPage.reload();
    const error = authPage.getByTestId('rental-transport-panel-error');
    await expect(error).toBeVisible({ timeout: 30_000 });
    await expect(error).toContainText('Não foi possível carregar o transporte das locações.');
    await expect(authPage.getByTestId('rental-transport-panel-retry')).toHaveCount(1);
    await expect(authPage.getByTestId('rental-transport-panel-retry')).toHaveText('Tentar novamente');
    await expect(panel.locator('[data-testid^="rental-transport-panel-row-"]'), 'nenhum erro por locação').toHaveCount(0);

    // Passo 4: liberada a rota, "Tentar novamente" volta a listar a locação.
    await authPage.unroute(RENTAL_LOGISTICS_BY_EVENT);
    await authPage.getByTestId('rental-transport-panel-retry').click();
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(authPage.getByTestId(`rental-transport-panel-leg-${rental.id}-Delivery`)).toBeVisible();
    await expect(authPage.getByTestId('rental-transport-panel-error')).toHaveCount(0);
  });
});
