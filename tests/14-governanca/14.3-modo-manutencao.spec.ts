import { test, expect, request as playwrightRequest, APIRequestContext, APIResponse } from '@playwright/test';
import { superAdminTest } from '../../fixtures/super-admin.fixture';
import { STEP_UP_HEADER } from '../../helpers/external-calendar';
import { superAdminStepUp } from '../../helpers/platform-operators';

/**
 * Fluxo: 14.3 — Modo manutenção
 * Diagrama: docs/fluxos/negocio-14.3-modo-manutencao.mmd
 *
 * SuperAdmin liga/desliga via POST /api/super-admin/maintenance/{enable|
 * disable} (override em memoria do `IRuntimeMaintenanceOverride`).
 * Quando ativo (Full), requests pra `/api/*` que nao estao na whitelist
 * respondem 503; SuperAdmin sempre bypassa.
 *
 * Etapa 340 (PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §5 ISO-C): toda mutacao
 * do painel pede step-up; ligar e desligar levam `maintenance.enable` e
 * `maintenance.disable`. Cada step-up gasta um periodo TOTP do semeado (a
 * suite divide o periodo entre os workers), por isso o timeout maior.
 */

const BACK_URL = process.env.BACK_URL ?? 'https://localhost:1501';
/** Dois step-ups por teste, cada um podendo esperar o periodo TOTP seguinte. */
const STEP_UP_TEST_TIMEOUT = 180_000;

async function enableMaintenance(api: APIRequestContext, message: string): Promise<APIResponse> {
  return api.post('/api/super-admin/maintenance/enable', {
    data: { mode: 'Full', message },
    headers: { [STEP_UP_HEADER]: await superAdminStepUp(api, 'maintenance.enable') },
  });
}

/**
 * Desliga com o token de step-up dado (ou um novo). Quem liga pega o token do
 * `disable` ANTES de ligar: a espera pelo periodo TOTP nao fica dentro da janela
 * em que a manutencao Full devolve 503 aos specs dos outros workers.
 */
async function disableMaintenance(api: APIRequestContext, stepUpToken?: string): Promise<APIResponse> {
  return api.post('/api/super-admin/maintenance/disable', {
    headers: { [STEP_UP_HEADER]: stepUpToken ?? (await superAdminStepUp(api, 'maintenance.disable')) },
  });
}

test.describe('Fluxo 14.3 — Modo manutenção (rota publica)', () => {
  test('@flow rota /maintenance carrega', async ({ page }) => {
    const res = await page.goto('/maintenance');
    expect(res?.status() ?? 0).toBeLessThan(500);
    await expect(page).toHaveURL(/\/maintenance/);
  });
});

superAdminTest.describe('Fluxo 14.3 — Modo manutenção (SuperAdmin runtime)', () => {
  // IMPORTANTE: tests dentro deste describe rodam em sequencia (cada um
  // garante que desliga manutencao no finally pra nao quebrar outros specs).
  superAdminTest.describe.configure({ mode: 'serial' });

  superAdminTest('@crud GET status retorna inactive em estado limpo', async ({
    superAdminApi,
  }) => {
    superAdminTest.setTimeout(STEP_UP_TEST_TIMEOUT);
    // Garante limpo
    await disableMaintenance(superAdminApi);
    const res = await superAdminApi.get('/api/super-admin/maintenance');
    expect(res.ok()).toBe(true);
    const body = await res.json();
    expect(body.data.active).toBe(false);
  });

  superAdminTest('@crud enable Full bloqueia anonimo + libera SuperAdmin + disable libera todos', async ({
    superAdminApi,
  }) => {
    superAdminTest.setTimeout(STEP_UP_TEST_TIMEOUT);
    const disableToken = await superAdminStepUp(superAdminApi, 'maintenance.disable');
    // Ativa modo Full
    const enableRes = await enableMaintenance(superAdminApi, 'Manutencao E2E');
    expect(enableRes.ok(), `enable: ${enableRes.status()}`).toBe(true);

    try {
      // Status agora reflete ativo
      const statusRes = await superAdminApi.get('/api/super-admin/maintenance');
      const status = (await statusRes.json()).data;
      expect(status.active).toBe(true);
      expect(status.mode).toBe('Full');

      // Request anonimo (sem Bearer) pra endpoint nao-whitelisted -> 503
      const anon = await playwrightRequest.newContext({
        baseURL: BACK_URL,
        ignoreHTTPSErrors: true,
      });
      try {
        const blocked = await anon.get('/api/clauses');
        expect(
          blocked.status(),
          'anonimo em endpoint protegido deve receber 503',
        ).toBe(503);
      } finally {
        await anon.dispose();
      }

      // SuperAdmin bypassa — GET tenants funciona normalmente
      const bypass = await superAdminApi.get('/api/super-admin/tenants');
      expect(bypass.ok()).toBe(true);
    } finally {
      // Desliga pra nao afetar outros tests
      const off = await disableMaintenance(superAdminApi, disableToken);
      expect(off.ok(), `disable: ${off.status()}`).toBe(true);
    }
  });

  superAdminTest('@crud disable apos enable volta tudo ao normal', async ({
    superAdminApi,
  }) => {
    superAdminTest.setTimeout(STEP_UP_TEST_TIMEOUT);
    const disableToken = await superAdminStepUp(superAdminApi, 'maintenance.disable');
    const enabled = await enableMaintenance(superAdminApi, 'temp');
    expect(enabled.ok(), `enable: ${enabled.status()}`).toBe(true);
    const disable = await disableMaintenance(superAdminApi, disableToken);
    expect(disable.ok(), `disable: ${disable.status()}`).toBe(true);

    const status = (await (await superAdminApi.get('/api/super-admin/maintenance')).json()).data;
    expect(status.active).toBe(false);

    // Anonimo agora retorna 401 (auth required) — nao 503 (manutencao desligada)
    const anon = await playwrightRequest.newContext({
      baseURL: BACK_URL,
      ignoreHTTPSErrors: true,
    });
    try {
      const r = await anon.get('/api/clauses');
      expect(r.status(), 'manutencao desligada: 401 (nao 503)').not.toBe(503);
    } finally {
      await anon.dispose();
    }
  });
});
