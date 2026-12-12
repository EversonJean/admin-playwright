import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCreateActivity, apiCreateClient } from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiCreatePaymentPlan,
  apiGetPaymentSummary,
  apiListPendingPayments,
  apiRefundInstallment,
  apiReversePaymentEntry,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from '../../helpers/api-event-flow';
import { assertOk } from '../../helpers/response';
import { setupPaidEvent } from '../../helpers/setup-flows';

/**
 * Fluxo: 10.6 — Pendências financeiras
 * Diagrama: docs/fluxos/negocio-10.6-pendencias-financeiras.mmd
 *
 * GET /api/events/pending-payments lista parcelas/saldos pendentes
 * (PagedList + totalPendingBalance agregado).
 */

test.describe('Fluxo 10.6 — Pendências financeiras', () => {
  test('@flow tela de recebíveis carrega autenticada', async ({ authPage }) => {
    const res = await authPage.goto('/app/finance/receivables');
    expect(res?.status() ?? 0).toBeLessThan(500);
  });

  test('@flow tela de relatórios financeiros carrega autenticada', async ({ authPage }) => {
    const res = await authPage.goto('/app/finance/reports');
    expect(res?.status() ?? 0).toBeLessThan(500);
  });

  test('@crud evento aceito com payment-plan aparece em pending-payments', async ({
    authApi,
  }) => {
    const cliente = await apiCreateClient(authApi);
    const atividade = await apiCreateActivity(authApi);
    const orcamento = await apiCreateBudget(authApi, {
      clientId: cliente.id,
      activityIds: [atividade.id],
    });
    const sent = await apiSendBudget(authApi, orcamento.id);
    const token = extractTokenFromPublicUrl(sent.publicUrl);
    const publicApi = await createPublicApiContext();
    let eventId: string;
    try {
      eventId = (await apiAcceptPublicBudget(publicApi, token)).eventId;
    } finally {
      await publicApi.dispose();
    }

    const due = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    await apiCreatePaymentPlan(authApi, eventId, [
      { order: 1, label: 'Parcela unica', expectedAmount: 250, dueDate: due },
    ]);

    const pending = await apiListPendingPayments(authApi);
    expect(pending.totalPendingBalance).toBeGreaterThanOrEqual(250);
    const myEvent = pending.items.find((p) => p.eventId === eventId);
    expect(myEvent, 'evento com plano deve aparecer em pendencias').toBeTruthy();
  });

  // E21 (PLANO-PERFORMANCE §14, PF-L, Etapa 358, regras 1, 1b e 3): a festa
  // quitada sai de Pendências; o estorno, o reembolso ou o aumento do valor
  // devido a trazem de volta, com o saldo certo. A marca de quitação só recorta
  // candidatos: na dúvida o evento fica na varredura, nunca some dívida.
  test('E21 @flow festa quitada some de Pendências e volta depois do estorno, do reembolso ou do aumento do valor, com o saldo certo', async ({
    authApi,
  }) => {
    test.setTimeout(180_000);

    // Filtro pelo cliente da festa (cada `setupPaidEvent` cria um): a linha e o
    // total pendente do recorte, que tem de ser o saldo dela.
    const pendingOf = async (clientId: string, eventId: string) => {
      const page = await apiListPendingPayments(authApi, { clientId });
      const row = page.items.find((p) => p.eventId === eventId);
      if (row) expect(page.totalPendingBalance, 'total pendente do cliente').toBeCloseTo(row.balance, 2);
      return row;
    };

    // Estorno do pagamento inteiro: volta com o total da festa.
    const reversed = await setupPaidEvent(authApi);
    expect(await pendingOf(reversed.clienteId, reversed.eventId), 'quitada fica fora').toBeUndefined();
    const reversedEntry = (await apiGetPaymentSummary(authApi, reversed.eventId)).entries.find(
      (e) => e.kind === 'Regular',
    );
    expect(reversedEntry, 'pagamento da quitação').toBeTruthy();
    await apiReversePaymentEntry(authApi, reversed.eventId, reversedEntry!.id);
    const afterReversal = await pendingOf(reversed.clienteId, reversed.eventId);
    expect(afterReversal, 'estorno traz a festa de volta').toBeTruthy();
    expect(afterReversal!.balance).toBeCloseTo(reversed.total, 2);

    // Reembolso parcial da parcela: volta com o valor devolvido.
    const refunded = await setupPaidEvent(authApi);
    expect(await pendingOf(refunded.clienteId, refunded.eventId), 'quitada fica fora').toBeUndefined();
    const refundAmount = 50;
    await apiRefundInstallment(authApi, refunded.eventId, refunded.installmentId, refundAmount);
    const afterRefund = await pendingOf(refunded.clienteId, refunded.eventId);
    expect(afterRefund, 'reembolso traz a festa de volta').toBeTruthy();
    expect(afterRefund!.balance).toBeCloseTo(refundAmount, 2);

    // Aumento do valor devido da festa quitada: volta com o acréscimo.
    const increased = await setupPaidEvent(authApi);
    expect(await pendingOf(increased.clienteId, increased.eventId), 'quitada fica fora').toBeUndefined();
    const increaseAmount = 75;
    const inc = await authApi.post(`/api/events/${increased.eventId}/financial-adjustments/increase`, {
      data: { installmentId: increased.installmentId, amount: increaseAmount, reason: 'Aumento E2E', notes: null },
    });
    await assertOk(inc, 'POST .../financial-adjustments/increase');
    const afterIncrease = await pendingOf(increased.clienteId, increased.eventId);
    expect(afterIncrease, 'aumento traz a festa de volta').toBeTruthy();
    expect(afterIncrease!.balance).toBeCloseTo(increaseAmount, 2);
  });
});
