import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createPublicApiContext } from '../../helpers/api-event-flow';
import {
  enableFeatureFlagDirect,
  setSubscriptionActiveDirect,
  setSubscriptionPlanDirect,
  setTenantSubdomainDirect,
  tenantRowCountDirect,
} from '../../helpers/db-helper';
import { suspendSubscriptionByOverdueInvoice } from '../../helpers/platform-panel';
import { apiErrorCodes, readJson } from '../../helpers/response';

/**
 * Fluxo: 4.1 — Captura de lead
 * Diagrama: docs/fluxos/negocio-4.1-captura-de-lead.mmd
 *
 * CRM/Leads é add-on com `[RequiresEntitlement]` em endpoints e
 * `feature_leads` no tenant.
 *
 * E3 (PLANO-SIMPLIFICACAO-DO-CODIGO §32 regras 1 e 2, Etapa 512; cenário
 * 4.1/CE-08): a empresa cujo plano dava o pedido online (`plan_pilot`, o único
 * do catálogo com `feature_leads`) e que tem a assinatura suspensa pela régua de
 * cobrança perde o `feature_leads` efetivo, o mesmo do "Meu plano": a página
 * pública mostra que ela não recebe solicitações, sem o formulário; o envio de
 * uma página aberta antes da suspensão é recusado (403
 * `PublicLead.NotAcceptingLeads`) e nenhum lead nasce.
 */

const NOT_ACCEPTING_MESSAGE = 'Esta empresa não está recebendo solicitações online no momento.';

test.describe('Fluxo 4.1 — Captura de lead', () => {
  test('@flow tela de leads carrega autenticada (com ou sem add-on)', async ({ authPage }) => {
    const res = await authPage.goto('/app/leads');
    expect(res?.status() ?? 0).toBeLessThan(500);
    await expect(authPage.getByText(/erro interno|500/i)).toHaveCount(0);
  });

  test('@crud cria lead via API (com feature_leads) e valida no back', async ({
    authApi,
    tenant,
  }) => {
    // Habilita o entitlement direto no banco — o backend resolve em tempo
    // real. O front guard cacheia entitlements no boot e por isso não vê o
    // novo addon sem hard reload; teste via API contorna isso e valida que
    // o gate de entitlement no endpoint (`[RequiresEntitlement]`) abre.
    enableFeatureFlagDirect(tenant.tenantId, 'feature_leads');

    const nome = `Lead E2E ${Date.now()}`;
    const createRes = await authApi.post('/api/leads', {
      data: {
        name: nome,
        whatsAppPhone: '41999998888',
        email: `${Date.now()}@e2e.test`,
        source: 'WhatsApp',
        isRecurring: false,
      },
    });
    if (!createRes.ok()) {
      throw new Error(`POST /api/leads ${createRes.status()}: ${await createRes.text()}`);
    }

    const listRes = await authApi.get('/api/leads');
    expect(listRes.ok()).toBe(true);
    const body = await listRes.json();
    const items = body.data?.items ?? body.items ?? body.data ?? body;
    const list = Array.isArray(items) ? items : items.items ?? [];
    expect(list.some((l: { name?: string }) => l.name === nome)).toBe(true);
  });

  test('E3 @flow company with the subscription suspended for an overdue charge: the public page says it is not taking requests, without the form; a page opened before is refused and no lead is created (4.1/CE-08)', async ({
    authApi,
    tenant,
    page,
  }) => {
    test.setTimeout(420_000);
    // O plano é que dá o pedido online; gravado antes de qualquer leitura da empresa
    // (cache de entitlements de 60 s, `tests/CLAUDE.md`).
    setSubscriptionPlanDirect(tenant.tenantId, 'plan_pilot');
    setSubscriptionActiveDirect(tenant.tenantId);
    const tag = Date.now().toString(36);
    const slug = setTenantSubdomainDirect(tenant.tenantId, `suspensa-${tag}`);
    const leadName = `Pedido suspensa ${tag}`;

    // Antes da suspensão a página abre com o formulário, e o visitante o preenche.
    await page.goto(`/leads/by-slug/${slug}`);
    await expect(page.getByTestId('public-lead-form-card')).toBeVisible();
    await page.getByTestId('public-lead-name').fill(leadName);
    await page.getByTestId('public-lead-phone').fill('41999887733');

    await suspendSubscriptionByOverdueInvoice(authApi, tenant.tenantId);

    const publicApi = await createPublicApiContext();
    try {
      const config = await publicApi.get(`/api/public/leads/by-slug/${slug}`);
      expect(config.status(), await config.text()).toBe(200);
      const form = await readJson<{ tenantName: string; isAcceptingLeads: boolean }>(config);
      expect(form.isAcceptingLeads, 'a empresa suspensa não recebe pedidos').toBe(false);

      // O envio da página aberta antes é recusado, e a tela troca o formulário pelo aviso.
      const refused = page.waitForResponse(
        (r) => r.url().includes(`/api/public/leads/by-slug/${slug}`) && r.request().method() === 'POST',
      );
      await page.getByTestId('public-lead-submit').click();
      expect((await refused).status(), 'envio da página aberta antes').toBe(403);
      const notAccepting = page.getByTestId('public-lead-not-accepting');
      await expect(notAccepting).toBeVisible();
      await expect(notAccepting).toContainText(`${form.tenantName} não está recebendo solicitações no momento`);
      await expect(page.getByTestId('public-lead-form-card')).toHaveCount(0);

      // O mesmo envio direto na API: 403 com o código e a frase da recusa.
      const post = await publicApi.post(`/api/public/leads/by-slug/${slug}`, {
        data: { name: leadName, whatsAppPhone: '41999887733', website: '', captchaToken: null },
      });
      expect(post.status(), await post.text()).toBe(403);
      expect(await apiErrorCodes(post)).toContain('PublicLead.NotAcceptingLeads');
      const body = (await post.json()) as { errors?: Array<{ description: string }> };
      expect(body.errors?.[0]?.description).toBe(NOT_ACCEPTING_MESSAGE);
    } finally {
      await publicApi.dispose();
    }

    // Quem abre a página agora vê o aviso no lugar do formulário.
    await page.goto(`/leads/by-slug/${slug}`);
    await expect(page.getByTestId('public-lead-not-accepting')).toBeVisible();
    await expect(page.getByTestId('public-lead-form-card')).toHaveCount(0);

    // Nenhum lead no funil da empresa (o funil em si some com o plano: a contagem vai pelo banco).
    expect(tenantRowCountDirect(tenant.tenantId, 'Leads'), 'nenhum lead gravado').toBe(0);
  });
});
