import type { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { smokeRoute } from '../../helpers/smoke';
import { apiCompleteOnboarding, apiSetCompanyDocument } from '../../helpers/api-entities';
import { STEP_UP_HEADER } from '../../helpers/external-calendar';
import { fakeAsaas } from '../../helpers/fake-providers';
import { superAdminStepUp } from '../../helpers/platform-operators';
import { seededPanelApi } from '../../helpers/platform-panel';
import { assertOk, readJson } from '../../helpers/response';

interface TenantInvoiceRow {
  id: string;
  amount: number;
  status: string;
  asaasPaymentId?: string | null;
}

/** Faturas da empresa (`GET /api/billing/invoices`), lista ou página. */
async function tenantInvoices(api: APIRequestContext): Promise<TenantInvoiceRow[]> {
  const res = await api.get('/api/billing/invoices');
  await assertOk(res, 'GET /api/billing/invoices');
  const data = await readJson<TenantInvoiceRow[] | { items: TenantInvoiceRow[] }>(res);
  return Array.isArray(data) ? data : (data.items ?? []);
}

/**
 * Fluxo: 16.3 — Cobrança Asaas (webhook + faturas)
 * Diagrama: docs/fluxos/negocio-16.3-cobranca-asaas.mmd
 *
 * Asaas eh integracao externa real — em E2E, sobe `fake-providers/asaas`
 * (porta 1510) com state in-memory que responde como API Asaas v3, e
 * `POST /_control/trigger-webhook` dispara HTTP real pro back em
 * `/api/webhooks/asaas` (com header `asaas-access-token`).
 *
 * Cenario deep: trigger PAYMENT_CREATED com externalReference=TenantId →
 * back auto-cria Invoice (Pending). trigger PAYMENT_CONFIRMED → Invoice
 * passa pra Paid. GET /api/billing/invoices visualiza no tenant correto.
 */

test.describe('Fluxo 16.3 — Cobrança Asaas', () => {
  test('@flow tela de faturas carrega autenticada', async ({ authPage, authApi }) => {
    await apiCompleteOnboarding(authApi);
    await smokeRoute(authPage, '/app/billing/invoices', { ready: 'invoices-page' });
  });

  test('@crud webhook PAYMENT_CREATED → auto-cria Invoice → PAYMENT_CONFIRMED → Paid', async ({
    authApi,
    tenant,
  }) => {
    // Specs paralelos: cada um cria seu proprio payment id no fake (sequencial),
    // entao nao colidem. Cada tenant so ve suas proprias invoices via authApi.

    // 1. PAYMENT_CREATED com externalReference = TenantId (back cria Invoice)
    const amount = 199.9;
    const dueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const customerId = `fake_cus_for_${tenant.tenantId.slice(0, 8)}`;

    const createdRes = await fakeAsaas.triggerWebhook({
      event: 'PAYMENT_CREATED',
      payment: {
        customer: customerId,
        value: amount,
        billingType: 'PIX',
        dueDate,
        externalReference: tenant.tenantId,
        status: 'PENDING',
        description: `E2E invoice ${Date.now()}`,
      },
      accessToken: 'fake-asaas-webhook-token-e2e',
    });
    expect(createdRes.backStatus, 'back deve aceitar webhook com token correto').toBe(200);

    // 2. Localiza a invoice criada no back por amount + status (filtra por
    //    tenant via authApi que jah carrega Bearer do tenant atual).
    const listed = await authApi.get('/api/billing/invoices');
    if (!listed.ok()) {
      throw new Error(`GET /api/billing/invoices ${listed.status()}: ${await listed.text()}`);
    }
    const listedBody = await listed.json();
    const dataRoot = listedBody.data ?? listedBody;
    const items: Array<{
      id: string;
      amount: number;
      status: string;
      asaasPaymentId?: string;
    }> = dataRoot.items ?? dataRoot;
    const arr = Array.isArray(items) ? items : (items as any).items ?? [];
    const invoice = arr.find(
      (i: { amount: number; status: string }) =>
        Math.abs(i.amount - amount) < 0.01 && i.status === 'Pending',
    );
    if (!invoice) {
      throw new Error(
        `Invoice nao encontrada. Response: ${JSON.stringify(listedBody).slice(0, 500)}`,
      );
    }
    const paymentId = invoice.asaasPaymentId;
    expect(paymentId, 'Invoice deve carregar AsaasPaymentId').toBeTruthy();

    // 4. PAYMENT_CONFIRMED no mesmo paymentId → back marca Paid
    const confirmedRes = await fakeAsaas.triggerWebhook({
      event: 'PAYMENT_CONFIRMED',
      paymentId,
      accessToken: 'fake-asaas-webhook-token-e2e',
    });
    expect(confirmedRes.backStatus).toBe(200);

    // 5. Polling pra eliminar race: webhook eh processado async no back;
    //    re-lista invoice ate status virar Paid (ou estoura timeout de 5s).
    await expect
      .poll(
        async () => {
          const r = await authApi.get('/api/billing/invoices');
          const b = await r.json();
          const items = (b.data?.items ?? b.items ?? b.data ?? b) as Array<{
            id: string;
            status: string;
          }>;
          const arr = Array.isArray(items) ? items : [];
          return arr.find((i) => i.id === invoice!.id)?.status;
        },
        {
          message: 'Invoice deve transicionar pra Paid apos webhook CONFIRMED',
          timeout: 5_000,
          intervals: [200, 300, 500],
        },
      )
      .toBe('Paid');
  });

  test('@crud back faz HTTP real pro fake quando webhook chega sem invoice', async ({
    tenant,
  }) => {
    // Valida que o controller /api/webhooks/asaas eh atingido com HMAC
    // correto (asaas-access-token). Token errado deve retornar 401.
    const wrongTokenRes = await fakeAsaas.triggerWebhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: 'fake_cus_test',
        value: 50,
        dueDate: new Date().toISOString().slice(0, 10),
        externalReference: tenant.tenantId,
      },
      accessToken: 'wrong-token',
    });
    expect(wrongTokenRes.backStatus).toBe(401);
  });

  test('E36 @flow a cobrança emitida pelo painel e o aviso do Asaas sobre ela viram uma fatura só, que passa a "Paga" (CF-01 e CF-03)', async ({
    authApi,
    tenant,
  }) => {
    // PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §5 (Etapa 340): o painel emite
    // a cobrança; o PAYMENT_CREATED que o Asaas manda sobre o mesmo pagamento
    // não cria uma segunda fatura, e o PAYMENT_CONFIRMED marca a mesma como paga.
    await apiSetCompanyDocument(authApi);
    const amount = 187.45;
    const dueDate = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);

    const saApi = await seededPanelApi();
    let issued: { invoiceId: string; asaasPaymentId: string | null; status: string };
    try {
      const res = await saApi.post(`/api/super-admin/tenants/${tenant.tenantId}/invoices`, {
        headers: { [STEP_UP_HEADER]: await superAdminStepUp(saApi, 'tenant.invoice.issue') },
        data: { amount, dueDate, paymentMethod: 'Pix', description: `E2E E36 ${Date.now()}` },
      });
      await assertOk(res, 'POST /api/super-admin/tenants/{id}/invoices');
      issued = await readJson(res);
    } finally {
      await saApi.dispose();
    }
    expect(issued.asaasPaymentId, 'a cobrança emitida leva o pagamento do Asaas').toBeTruthy();
    const paymentId = issued.asaasPaymentId!;

    // O aviso de criação do Asaas chega depois da emissão: a fatura continua uma só.
    const created = await fakeAsaas.triggerWebhook({
      event: 'PAYMENT_CREATED',
      paymentId,
      accessToken: 'fake-asaas-webhook-token-e2e',
    });
    expect(created.backStatus, 'PAYMENT_CREATED aceito').toBe(200);

    const confirmed = await fakeAsaas.triggerWebhook({
      event: 'PAYMENT_CONFIRMED',
      paymentId,
      accessToken: 'fake-asaas-webhook-token-e2e',
    });
    expect(confirmed.backStatus, 'PAYMENT_CONFIRMED aceito').toBe(200);

    await expect
      .poll(
        async () => {
          const rows = (await tenantInvoices(authApi)).filter((i) => i.asaasPaymentId === paymentId);
          return rows.map((i) => `${i.id}:${i.status}`);
        },
        { message: 'uma fatura só, a emitida pelo painel, paga', timeout: 15_000, intervals: [300, 500, 1_000] },
      )
      .toEqual([`${issued.invoiceId}:Paid`]);
    const sameAmount = (await tenantInvoices(authApi)).filter((i) => Math.abs(i.amount - amount) < 0.01);
    expect(sameAmount, 'nenhuma fatura a mais com o mesmo valor').toHaveLength(1);
  });
});
