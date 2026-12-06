import { randomUUID } from 'node:crypto';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { superAdminTest } from '../../fixtures/super-admin.fixture';

/**
 * Cobertura sistemica — o token da empresa nao abre o painel, e o do painel nao
 * abre a API das empresas.
 *
 * Tenant Admin (Owner default do signup) NAO deve poder acessar
 * /api/super-admin/* — permissions de SuperAdmin sao exclusivas.
 *
 * [NOTA] Desde a Etapa 339 (PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §4 ISO-B
 * regra 3; cenario 17.16 CE-08) o token do painel tem `aud` e chave proprias:
 * rota de plataforma so aceita o token de plataforma, e rota de empresa so o de
 * empresa. A recusa deixou de ser o 403 da permission (Etapa 338) e passou a ser
 * 401 na autenticacao, antes de qualquer filtro. Os 403 da ISO-A
 * (`Auth.PlatformAccountOutsidePanel` e `Auth.PermissionDenied`) seguem como
 * segunda barreira, provada pelos testes de back.
 *
 * Tambem cobre o caso de role limitada (Manager/Financial) nao ter
 * permissions de Owner — exercitado em specs especificos quando o
 * back tem permission granular.
 */

test.describe('Permission gates — tenant admin nao acessa SuperAdmin', () => {
  const panelGets = [
    '/api/super-admin/tenants',
    '/api/super-admin/plans',
    '/api/super-admin/bugs',
    '/api/super-admin/observability/metrics',
    '/api/super-admin/maintenance',
    '/api/super-admin/tenant-closures',
    '/api/super-admin/whatsapp-templates',
  ];

  for (const path of panelGets) {
    test(`@crud admin de tenant NAO acessa ${path}`, async ({ authApi }) => {
      const res = await authApi.get(path);
      expect(res.status(), 'token da empresa em rota do painel -> 401 (§4 regra 3)').toBe(401);
    });
  }
});

/**
 * E1 (PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §3 ISO-A regras 1, 2 e 6, Etapa 338;
 * cenario 16.1 CE-08 e CE-09): o Super Admin logado nao lista clientes, nao baixa
 * contrato nem exporta relatorio pela API das empresas, e o dono de empresa nao
 * alcanca as funcoes do painel, inclusive as duas varreduras de cobranca que
 * passaram a `/api/super-admin/billing`. Pela HTTP a recusa e o 401 da §4 regra 3
 * (ver a nota do topo).
 */
superAdminTest.describe('E1 — Super Admin fora da API das empresas', () => {
  const tenantRoutes: Array<{ name: string; path: string }> = [
    { name: 'lista de clientes', path: '/api/clients' },
    { name: 'PDF de contrato', path: `/api/contracts/${randomUUID()}/pdf` },
    { name: 'exportação de relatório', path: '/api/reports/events/export?format=Csv' },
  ];

  for (const route of tenantRoutes) {
    superAdminTest(
      `E1 @flow Super Admin logado não alcança a ${route.name} das empresas (16.1 CE-08)`,
      async ({ superAdminApi }) => {
        const res = await superAdminApi.get(route.path);
        expect(res.status(), `GET ${route.path} com o token do painel (§4 regra 3)`).toBe(401);
      },
    );
  }

  superAdminTest('E1 @flow o mesmo token segue valendo no painel', async ({ superAdminApi }) => {
    expect((await superAdminApi.get('/api/super-admin/tenants')).status()).toBe(200);
  });
});

test.describe('E1 — dono de empresa nas funções do painel', () => {
  const panelCalls: Array<{ method: 'get' | 'post'; path: string }> = [
    { method: 'get', path: '/api/super-admin/email-logs' },
    { method: 'get', path: '/api/super-admin/request-audit-logs' },
    // Regra 6: as duas varreduras de cobrança saíram de `/api/billing`.
    { method: 'post', path: '/api/super-admin/billing/trial/expire-overdue' },
    { method: 'post', path: '/api/super-admin/billing/dunning/run-overdue' },
  ];

  for (const call of panelCalls) {
    test(`E1 @flow dono de empresa não alcança ${call.method.toUpperCase()} ${call.path} (16.1 CE-09)`, async ({
      authApi,
    }) => {
      const res = call.method === 'get' ? await authApi.get(call.path) : await authApi.post(call.path, { data: {} });
      expect(res.status(), `${call.method.toUpperCase()} ${call.path} com o token da empresa (§4 regra 3)`).toBe(401);
    });
  }

  test('E1 @flow as varreduras de cobrança não existem mais em /api/billing', async ({ authApi }) => {
    for (const path of ['/api/billing/trial/expire-overdue', '/api/billing/dunning/run-overdue']) {
      const res = await authApi.post(path, { data: {} });
      expect([404, 405], `POST ${path}: status ${res.status()}`).toContain(res.status());
    }
  });
});
