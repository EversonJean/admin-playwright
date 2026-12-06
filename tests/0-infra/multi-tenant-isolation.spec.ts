import type { APIRequestContext, APIResponse } from '@playwright/test';

import { twoTenantsTest as test, expect } from '../../fixtures/two-tenants.fixture';
import {
  apiCreateActivity,
  apiCreateClient,
  apiCreateEventCategory,
  apiCreateProduct,
} from '../../helpers/api-entities';
import { apiCreateBudget, apiGetPaymentPlan, registerPaymentBody } from '../../helpers/api-event-flow';
import { enableFeatureFlagDirect, seedWhatsappChannelDirect } from '../../helpers/db-helper';
import { apiGetRental, setupReservedRental, transitionRental } from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { setupAcceptedEvent, setupFormalizedContract, setupPaidEvent } from '../../helpers/setup-flows';
import {
  apiConversationIdByPhone,
  enableWhatsAppFeaturesDirect,
  receiveInbound,
  uniquePhoneE164,
} from '../../helpers/whatsapp-flow';

/**
 * Cobertura sistemica — Tenant A nao pode acessar recursos do Tenant B.
 * Categoria mais critica em SaaS multi-tenant.
 *
 * Estrategia: 2 tenants frescos (apiA e apiB). Cria entidades em A,
 * tenta ler/escrever pelo B — deve retornar 404 (nao 200, nao 403 vazando
 * existencia).
 */

test.describe('Multi-tenant isolation — recursos do tenant A invisiveis pro B', () => {
  test('@crud GET /api/clients/:id de outro tenant -> 4xx (nao vaza dados)', async ({
    apiA,
    apiB,
  }) => {
    const clienteA = await apiCreateClient(apiA);
    const resB = await apiB.get(`/api/clients/${clienteA.id}`);
    // Back pode retornar 404 (semantico) ou 400 (filtro de tenant rejeita).
    // O QUE NAO pode: 200 (vazamento) ou 500.
    expect([400, 404], `tenant B status: ${resB.status()}`).toContain(resB.status());
  });

  test('@crud GET /api/activities/:id de outro tenant -> 404', async ({ apiA, apiB }) => {
    const ativA = await apiCreateActivity(apiA);
    const resB = await apiB.get(`/api/activities/${ativA.id}`);
    expect([404, 400], `status: ${resB.status()}`).toContain(resB.status());
  });

  test('@crud GET /api/budgets/:id de outro tenant -> 4xx', async ({ apiA, apiB }) => {
    const clienteA = await apiCreateClient(apiA);
    const ativA = await apiCreateActivity(apiA);
    const orcamentoA = await apiCreateBudget(apiA, {
      clientId: clienteA.id,
      activityIds: [ativA.id],
    });
    const resB = await apiB.get(`/api/budgets/${orcamentoA.id}`);
    expect([400, 404], `tenant B status: ${resB.status()}`).toContain(resB.status());
  });

  test('@crud listagem /api/clients NAO inclui clients de outro tenant', async ({
    apiA,
    apiB,
  }) => {
    const clienteA = await apiCreateClient(apiA);
    const listB = await apiB.get('/api/clients');
    expect(listB.ok()).toBe(true);
    const body = await listB.json();
    const items = body.data?.items ?? body.items ?? body.data ?? body;
    const arr: Array<{ id: string }> = Array.isArray(items) ? items : [];
    expect(
      arr.find((c) => c.id === clienteA.id),
      'client do tenant A NAO deve aparecer na lista do B',
    ).toBeFalsy();
  });

  test('@crud PUT /api/clients/:id de outro tenant -> 404', async ({ apiA, apiB }) => {
    const clienteA = await apiCreateClient(apiA);
    const resB = await apiB.put(`/api/clients/${clienteA.id}`, {
      data: {
        type: 'PF',
        name: 'Hijacked by B',
        document: '11144477735',
      },
    });
    expect([404, 400], `status: ${resB.status()}`).toContain(resB.status());
  });

  test('@crud DELETE /api/clients/:id de outro tenant -> 404', async ({ apiA, apiB }) => {
    const clienteA = await apiCreateClient(apiA);
    const resB = await apiB.delete(`/api/clients/${clienteA.id}`);
    expect([404, 400, 405], `status: ${resB.status()}`).toContain(resB.status());
  });
});

/**
 * E10 (PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §9 ISO-G itens 5, 11 e 12, Etapa 344):
 * a empresa B não lê, altera nem apaga evento, contrato, parcela, locação e arquivo
 * da empresa A (404, sem revelar que o id existe), e o id de A no corpo de um
 * pedido de B é recusado com o 404 do módulo dono, sem gravar nada (linha de preço
 * da festa, item do checklist de materiais, categoria ao converter a conversa em
 * lead; cenários 6.2, 6.7 e 4.3).
 */
async function expectNotFound(res: APIResponse, what: string): Promise<void> {
  expect(res.status(), `${what}: status ${res.status()} ${await res.text().catch(() => '')}`).toBe(404);
}

async function expectNotFoundCode(res: APIResponse, code: string, what: string): Promise<void> {
  await expectNotFound(res, what);
  expect(await apiErrorCodes(res), what).toContain(code);
}

test.describe('E10 — empresa B não alcança os registros da empresa A', () => {
  test('E10 @flow evento de A: B não lê, não altera e não cancela', async ({ apiA, apiB }) => {
    const { eventId } = await setupAcceptedEvent(apiA);
    const before = await readJson<{ status: string; childrenCount: number }>(await apiA.get(`/api/events/${eventId}`));

    await expectNotFound(await apiB.get(`/api/events/${eventId}`), 'GET evento de A');
    await expectNotFound(
      await apiB.patch(`/api/events/${eventId}`, { data: { childrenCount: 77 } }),
      'PATCH evento de A',
    );
    await expectNotFound(await apiB.post(`/api/events/${eventId}/cancel`, { data: {} }), 'cancelar evento de A');

    const after = await readJson<{ status: string; childrenCount: number }>(await apiA.get(`/api/events/${eventId}`));
    expect(after.status, 'o evento de A segue como estava').toBe(before.status);
    expect(after.childrenCount, 'o número de crianças de A não mudou').toBe(before.childrenCount);
  });

  test('E10 @flow contrato e arquivo de A: B não lê, não baixa e não cancela', async ({ apiA, apiB, tenantA }) => {
    test.setTimeout(120_000);
    const { contractId } = await setupFormalizedContract(apiA, tenantA.tenantId);
    const before = await readJson<{ status: string }>(await apiA.get(`/api/contracts/${contractId}`));

    let documents: Array<{ id: string }> = [];
    await expect
      .poll(
        async () => {
          const res = await apiA.get(`/api/documents/by-contract/${contractId}`);
          documents = res.ok() ? await unwrapList<{ id: string }>(res) : [];
          return documents.length;
        },
        { timeout: 30_000, message: 'arquivo do contrato formalizado de A' },
      )
      .toBeGreaterThan(0);
    const documentId = documents[0]!.id;

    await expectNotFound(await apiB.get(`/api/contracts/${contractId}`), 'GET contrato de A');
    await expectNotFound(await apiB.get(`/api/contracts/${contractId}/pdf`), 'PDF do contrato de A');
    await expectNotFound(
      await apiB.post(`/api/contracts/${contractId}/cancel`, { data: { reason: 'Tentativa da empresa B' } }),
      'cancelar contrato de A',
    );
    await expectNotFound(await apiB.get(`/api/documents/${documentId}`), 'GET arquivo de A');
    await expectNotFound(await apiB.get(`/api/documents/${documentId}/download`), 'download do arquivo de A');
    const listB = await apiB.get(`/api/documents/by-contract/${contractId}`);
    if (listB.ok()) {
      expect(await unwrapList<{ id: string }>(listB), 'B não lista arquivo de A').toEqual([]);
    } else {
      await expectNotFound(listB, 'arquivos do contrato de A');
    }

    const after = await readJson<{ status: string }>(await apiA.get(`/api/contracts/${contractId}`));
    expect(after.status, 'o contrato de A segue como estava').toBe(before.status);
    await assertOk(await apiA.get(`/api/documents/${documentId}/download`), 'A ainda baixa o próprio arquivo');
  });

  test('E10 @flow parcela de A: B não lê o plano, não paga e não cancela', async ({ apiA, apiB }) => {
    const { eventId, installmentId } = await setupPaidEvent(apiA);
    const planBefore = await apiGetPaymentPlan(apiA, eventId);

    await expectNotFound(await apiB.get(`/api/events/${eventId}/payment-plan`), 'plano de parcelas de A');
    const paymentsB = await apiB.get(`/api/events/${eventId}/payments`);
    if (paymentsB.ok()) {
      const seen = await readJson<unknown[] | { items?: unknown[]; entries?: unknown[] }>(paymentsB);
      const rows = Array.isArray(seen) ? seen : seen.items ?? seen.entries ?? [];
      expect(rows, 'B não vê pagamento de A').toEqual([]);
    } else {
      await expectNotFound(paymentsB, 'pagamentos de A');
    }
    await expectNotFound(
      await apiB.post(`/api/events/${eventId}/payments`, {
        data: registerPaymentBody({ amount: 10, method: 'Pix', installmentId }),
      }),
      'pagamento na parcela de A',
    );
    await expectNotFound(
      await apiB.post(`/api/events/${eventId}/payment-plan/cancel`, { data: {} }),
      'cancelar o plano de A',
    );

    const planAfter = await apiGetPaymentPlan(apiA, eventId);
    expect(planAfter, 'o plano de A continua').not.toBeNull();
    expect(planAfter!.installments.map((i) => [i.id, i.paidAmount])).toEqual(
      planBefore!.installments.map((i) => [i.id, i.paidAmount]),
    );
  });

  test('E10 @flow locação de A: B não lê, não altera e não cancela', async ({ apiA, apiB, tenantA, tenantB }) => {
    const { rental } = await setupReservedRental(apiA, tenantA.tenantId);
    // B com o add-on de locação: a recusa tem de ser a do registro (404), não a do plano.
    enableFeatureFlagDirect(tenantB.tenantId, 'feature_equipment_rental');

    await expectNotFound(await apiB.get(`/api/rentals/${rental.id}`), 'GET locação de A');
    await expectNotFound(await transitionRental(apiB, rental.id, 'Canceled'), 'cancelar locação de A');
    await expectNotFound(await apiB.get(`/api/rentals/${rental.id}/preparation`), 'preparação da locação de A');

    expect((await apiGetRental(apiA, rental.id)).status, 'a locação de A segue reservada').toBe('Reserved');
  });

  test('E10 @flow linha de preço de B com produto ou atividade de A é recusada e nada grava (6.2)', async ({
    apiA,
    apiB,
  }) => {
    const productA = await apiCreateProduct(apiA);
    const activityA = await apiCreateActivity(apiA);
    const { eventId: eventB } = await setupAcceptedEvent(apiB);
    const description = `Linha com id de A ${Date.now()}`;
    const line = (sourceType: string, sourceId: string) => ({
      sourceType,
      sourceId,
      description,
      quantity: 1,
      unit: 'un',
      unitPrice: 10,
      discountAmount: 0,
      additionalAmount: 0,
      notes: null,
    });

    await expectNotFoundCode(
      await apiB.post(`/api/events/${eventB}/pricing-items`, { data: line('Product', productA.id) }),
      'Product.NotFound',
      'linha com produto de A',
    );
    await expectNotFoundCode(
      await apiB.post(`/api/events/${eventB}/pricing-items`, { data: line('Activity', activityA.id) }),
      'Activity.NotFound',
      'linha com atividade de A',
    );

    const items = await readJson<Array<{ description: string }> | { items: Array<{ description: string }> }>(
      await apiB.get(`/api/events/${eventB}/pricing-items`),
    );
    const list = Array.isArray(items) ? items : items.items;
    expect(list.some((i) => i.description === description), 'nenhuma linha gravada em B').toBe(false);
  });

  test('E10 @flow item do checklist de materiais de B com produto de A é recusado e nada grava (6.7)', async ({
    apiA,
    apiB,
  }) => {
    const productA = await apiCreateProduct(apiA);
    const { eventId: eventB, atividadeId: activityB } = await setupAcceptedEvent(apiB);
    const title = `Material com produto de A ${Date.now()}`;

    await expectNotFoundCode(
      await apiB.post(`/api/events/${eventB}/material-checklist/items`, {
        data: { activityId: activityB, title, quantity: 1, unit: 'un', productId: productA.id },
      }),
      'Product.NotFound',
      'item com produto de A',
    );

    const checklist = await readJson<{ groups: Array<{ items: Array<{ title: string }> }> }>(
      await apiB.get(`/api/events/${eventB}/material-checklist`),
    );
    const titles = checklist.groups.flatMap((g) => g.items.map((i) => i.title));
    expect(titles, 'nenhum item gravado em B').not.toContain(title);
  });

  test('E10 @flow converter conversa de B em lead com a categoria de A é recusado e nada grava (4.3)', async ({
    apiA,
    apiB,
    tenantB,
  }) => {
    const categoryA = await apiCreateEventCategory(apiA, { group: 'Festa' });
    enableFeatureFlagDirect(tenantB.tenantId, 'feature_leads');
    enableWhatsAppFeaturesDirect(tenantB.tenantId);
    const phoneNumberId = seedWhatsappChannelDirect(tenantB.tenantId);
    const phone = uniquePhoneE164();
    await receiveInbound(phoneNumberId, phone, `Oi, queria um orçamento ${Date.now()}`);
    const conversationId = await apiConversationIdByPhone(apiB, phone);
    const leadsBefore = await leadCount(apiB);

    await expectNotFoundCode(
      await apiB.post(`/api/conversations/${conversationId}/convert-to-lead`, {
        data: { eventCategoryId: categoryA.id, notes: 'Categoria de outra empresa' },
      }),
      'EventCategory.NotFound',
      'conversão com a categoria de A',
    );

    expect(await leadCount(apiB), 'nenhum lead novo em B').toBe(leadsBefore);
  });
});

/** Total de leads da empresa (a lista é paginada; o total basta para ver que nada entrou). */
async function leadCount(api: APIRequestContext): Promise<number> {
  const res = await api.get('/api/leads?page=1&pageSize=1');
  await assertOk(res, 'GET /api/leads');
  const data = await readJson<{ total?: number; totalCount?: number; items?: unknown[] } | unknown[]>(res);
  if (Array.isArray(data)) return data.length;
  return data.total ?? data.totalCount ?? (data.items ?? []).length;
}
