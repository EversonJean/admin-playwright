import type { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCreateActivity, apiCreateClient, apiCreateCollaborator } from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiAssignCollaborator,
  apiConfirmCollaborator,
  apiCreateBudget,
  apiGetBudget,
  apiGetPublicBudget,
  apiSendBudget,
  apiTryAcceptPublicBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from '../../helpers/api-event-flow';
import { expireBudgetPublicLinkDirect } from '../../helpers/db-helper';
import { longEventDate, passAcceptEventDateStep } from '../../helpers/event-date-check';
import { apiGetPublicBudgetActivity, brl, getPublicBudgetActivity } from '../../helpers/event-history';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk } from '../../helpers/response';
import { loginPortalCollaborator, openSessionPage, setupAcceptedEvent, setupPaidEvent } from '../../helpers/setup-flows';
import { fakeCpf, formatCpf } from '../../helpers/test-data';

/**
 * Fluxo: 5.3 — Aceite pelo cliente
 * Diagrama: docs/fluxos/negocio-5.3-aceite-pelo-cliente.mmd
 *
 * Aceite acontece via página pública anônima `/budgets/:token`. Cobre:
 * - GET publico devolve dados sem auth
 * - POST publico /accept transiciona Sent -> Accepted + gera EventId
 * - Token invalido -> 404
 * - Etapa 188: corpo sem o endereço de residência -> 400, orcamento intacto
 */

test.describe('Fluxo 5.3 — Aceite pelo cliente', () => {
  test('@flow rota pública /budgets/:token responde (sem auth)', async ({ page }) => {
    const res = await page.goto('/budgets/token-invalido-teste');
    expect(res?.status() ?? 0).toBeLessThan(500);
  });

  test('@crud cliente aceita orcamento publico -> Accepted + EventId criado', async ({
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
    try {
      // GET publico sem auth devolve dados do orcamento
      const fetched = await apiGetPublicBudget(publicApi, token);
      expect(fetched.status).toBe('Sent');

      const aceito = await apiAcceptPublicBudget(publicApi, token);
      expect(aceito.eventId).toBeTruthy();
      expect(aceito.status).toBe('Accepted');
    } finally {
      await publicApi.dispose();
    }

    // Confirmacao via API autenticada
    const after = (await apiGetBudget(authApi, orcamento.id)) as unknown as { status: string };
    expect(after.status).toBe('Accepted');
  });

  test('@crud aceite sem endereco de residencia devolve 400 e mantem o orcamento ofertavel', async ({
    authApi,
  }) => {
    // Etapa 188 — a residência virou obrigatória porque chega PRÉ-PREENCHIDA
    // com o que a empresa tem; sem ela o cadastro fica sem o endereço que o
    // contrato precisa. O orçamento não pode ser consumido por uma recusa.
    const cliente = await apiCreateClient(authApi);
    const atividade = await apiCreateActivity(authApi);
    const orcamento = await apiCreateBudget(authApi, {
      clientId: cliente.id,
      activityIds: [atividade.id],
    });
    const sent = await apiSendBudget(authApi, orcamento.id);
    const token = extractTokenFromPublicUrl(sent.publicUrl);

    const publicApi = await createPublicApiContext();
    try {
      const recusado = await apiTryAcceptPublicBudget(publicApi, token);
      expect(recusado.ok).toBe(false);
      expect(recusado.status).toBe(400);

      // E o link continua servindo: o cliente corrige e aceita na mesma tela.
      const aceito = await apiAcceptPublicBudget(publicApi, token);
      expect(aceito.status).toBe('Accepted');
    } finally {
      await publicApi.dispose();
    }
  });

  test('@flow token invalido devolve 404 sem vazar info', async () => {
    const publicApi = await createPublicApiContext();
    try {
      const r = await apiTryAcceptPublicBudget(publicApi, 'token-fake-inexistente');
      expect(r.ok).toBe(false);
      expect([400, 401, 404]).toContain(r.status);
    } finally {
      await publicApi.dispose();
    }
  });

  /**
   * E6 do PLANO-CONFERENCIA-DA-DATA-DO-EVENTO (§5 CD-C, Etapa 308): a regressão do
   * aceite pela tela, com o passo novo "Data do evento" antes dos dados do
   * cliente. O "Continuar" só habilita depois de marcar a data por extenso, o
   * corpo do aceite leva a data confirmada e o card de aceite mostra a data.
   */
  test('@crud E6: the client accepts on the public page only after ticking the event date written out; the accept carries the confirmed date and the accepted card shows it', async ({
    authApi,
    page,
  }) => {
    const cpf = fakeCpf();
    const cliente = await apiCreateClient(authApi, { name: `Cliente Aceite ${uniqueSuffix()}`, document: cpf });
    const atividade = await apiCreateActivity(authApi);
    const eventDate = tenantDayPlus(30);
    const orcamento = await apiCreateBudget(authApi, { clientId: cliente.id, activityIds: [atividade.id], eventDate });
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, orcamento.id)).publicUrl);

    await page.goto(`/budgets/${token}`);
    await page.getByTestId('public-budget-accept').click();
    // Passo 0: a data por extenso, a contagem e o horário, antes de tudo.
    await expect(page.getByTestId('accept-dialog-event-date-relative')).toContainText('daqui a 30 dias');
    await passAcceptEventDateStep(page, eventDate);

    await page.getByTestId('accept-dialog-cpf').fill(formatCpf(cpf));
    await page.getByTestId('accept-dialog-next').click();
    // Orçamento sem endereço estruturado: o local é o da residência.
    await page.getByTestId('accept-dialog-event-address-same-as-residence').click();

    const acceptRequest = page.waitForRequest(
      (r) => r.method() === 'POST' && /\/api\/public\/budgets\/[^/]+\/accept$/.test(r.url()),
    );
    await page.getByTestId('accept-dialog-confirm').click();
    const request = await acceptRequest;
    expect((request.postDataJSON() as { confirmedEventDate?: string | null }).confirmedEventDate, 'a data confirmada vai no aceite').toBe(
      eventDate,
    );
    expect((await request.response())?.status(), 'o aceite passa').toBe(200);

    await expect(page.getByTestId('public-budget-accepted-title')).toBeVisible();
    await expect(page.getByTestId('public-budget-accepted-date')).toContainText(longEventDate(eventDate));
    const after = (await apiGetBudget(authApi, orcamento.id)) as unknown as { status: string };
    expect(after.status).toBe('Accepted');
  });
});

/**
 * E29 do PLANO-HISTORICO-DO-EVENTO (§8 item 2, decisão 15; cenário 5.3 CF-04 e
 * CE-08 a CE-11): o cliente reabre o link do orçamento aceito e vê "Acompanhe seu
 * evento" com o aceite, o pagamento pelo valor e sem o meio, uma linha por
 * confirmação da equipe ("Mais uma pessoa da equipe confirmada", sem nome nem
 * número) e "Equipe <empresa>" no lugar de nomes; na venda via parceiro, nenhum
 * pagamento; o link de uma proposta ainda enviada, o vencido e o inválido
 * respondem o mesmo 404 `PublicBudget.NotFound`; o token de A, chamado com o login
 * de B, só lê a festa de A.
 */

const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';
const CLIENT_VISIBLE = new Set([
  'event.created_from_budget',
  'contract.formalized',
  'addendum.formalized',
  'payments.entry.registered',
  'team.collaborator.confirmed',
  'event.status.started',
  'event.status.completed',
]);

async function tenantNameOf(token: string): Promise<string> {
  const publicApi = await createPublicApiContext();
  try {
    const budget = (await apiGetPublicBudget(publicApi, token)) as unknown as { tenantName: string };
    return budget.tenantName;
  } finally {
    await publicApi.dispose();
  }
}

async function withPublicApi<T>(fn: (api: APIRequestContext) => Promise<T>): Promise<T> {
  const api = await createPublicApiContext();
  try {
    return await fn(api);
  } finally {
    await api.dispose();
  }
}

test.describe('Fluxo 5.3 — Acompanhe seu evento (resumo ao cliente)', () => {
  // Pré-condição por API + tela: o padrão de 60 s não cabia no modo leve.
  test.describe.configure({ timeout: 180_000 });

  test('@flow E29 CF-04: the client reopens the accepted link and sees the acceptance, the payment by the amount without the method, one line per team confirmation without names, and "Equipe <empresa>"', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(180_000);
    const paid = await setupPaidEvent(authApi);
    const portalName = `Carla Segredo ${uniqueSuffix()}`;
    const managedName = `Dani Segredo ${uniqueSuffix()}`;
    const viaPortal = await apiCreateCollaborator(authApi, { name: portalName });
    const viaManager = await apiCreateCollaborator(authApi, { name: managedName });
    await apiAssignCollaborator(authApi, paid.eventId, viaPortal.id, { isLeader: true });
    await apiAssignCollaborator(authApi, paid.eventId, viaManager.id);
    const portal = await loginPortalCollaborator(tenant.tenantId, viaPortal.id);
    try {
      await assertOk(await portal.api.post(`/api/portal/my-events/${paid.eventId}/confirm`), 'POST portal confirm');
    } finally {
      await portal.api.dispose();
    }
    await apiConfirmCollaborator(authApi, paid.eventId, viaManager.id);
    const onlyAccepted = await setupAcceptedEvent(authApi);
    const tenantName = await tenantNameOf(paid.publicToken);

    const items = await withPublicApi((api) => apiGetPublicBudgetActivity(api, paid.publicToken));
    expect(items.every((i) => CLIENT_VISIBLE.has(i.type)), 'só os tipos visíveis ao cliente').toBe(true);
    expect(items.filter((i) => i.type === 'team.collaborator.confirmed'), 'uma por confirmação').toHaveLength(2);
    const payment = items.find((i) => i.type === 'payments.entry.registered');
    expect(Object.keys(payment?.params ?? {}), 'o pagamento só com o valor').toEqual(['amount']);
    expect(Number(payment!.params!['amount'])).toBeCloseTo(paid.total, 2);
    const raw = JSON.stringify(items);
    expect(raw).not.toContain(portalName);
    expect(raw).not.toContain(managedName);
    expect(raw).not.toContain('Pix');

    const anonymous = await browser.newContext({ baseURL: FRONT_URL, ignoreHTTPSErrors: true });
    try {
      const page = await anonymous.newPage();
      await page.goto(`/budgets/${paid.publicToken}`);
      const block = page.getByTestId('public-budget-party-updates');
      await expect(block).toBeVisible({ timeout: 30_000 });
      await expect(block).toContainText('Acompanhe seu evento');
      const lines = block.getByTestId('party-updates-item');
      await expect(lines).toHaveCount(4);
      const team = lines.filter({ hasText: 'Mais uma pessoa da equipe confirmada' });
      await expect(team).toHaveCount(2);
      const paymentLine = lines.filter({ hasText: `Pagamento de ${brl(paid.total)} recebido` });
      await expect(paymentLine).toHaveCount(1);
      await expect(paymentLine.getByTestId('party-updates-item-author')).toContainText(`Equipe ${tenantName}`);
      for (const line of await team.all()) {
        await expect(line.getByTestId('party-updates-item-author')).toContainText(`Equipe ${tenantName}`);
      }
      const acceptance = lines.filter({ hasText: 'Proposta aceita' });
      await expect(acceptance).toHaveCount(1);
      await expect(acceptance.getByTestId('party-updates-item-author'), 'o aceite é do cliente').toHaveCount(0);
      await expect(lines.last(), 'mais recente primeiro: o aceite por último').toContainText('Proposta aceita');
      await expect(block).not.toContainText(portalName);
      await expect(block).not.toContainText(managedName);
      await expect(block).not.toContainText('Pix');

      // Só o aceite.
      await page.goto(`/budgets/${onlyAccepted.publicToken}`);
      const onlyBlock = page.getByTestId('public-budget-party-updates');
      await expect(onlyBlock.getByTestId('party-updates-item')).toHaveCount(1, { timeout: 30_000 });
      await expect(onlyBlock.getByTestId('party-updates-item-phrase')).toHaveText('Proposta aceita');
    } finally {
      await anonymous.close();
    }
  });

  test('@flow E29 CE-10: a partner sale shows no payment, even paid', async ({ authApi, browser }) => {
    const partner = await authApi.post('/api/clients', {
      data: {
        type: 'PF',
        name: `Parceiro Buffet ${uniqueSuffix()}`,
        document: fakeCpf(),
        phone: '41988887777',
        email: `parceiro-${uniqueSuffix()}@e2e.test`,
        isPartner: true,
        partnerCategory: 'Buffet',
      },
    });
    await assertOk(partner, 'POST parceiro');
    const partnerId = ((await partner.json()) as { data: { id: string } }).data.id;
    const paid = await setupPaidEvent(authApi, {
      clientId: partnerId,
      budget: { partnerSale: { endCustomerName: 'Família Souza', celebrantName: 'João', celebrantAge: 5 } },
    });

    const items = await withPublicApi((api) => apiGetPublicBudgetActivity(api, paid.publicToken));
    expect(items.map((i) => i.type)).toContain('event.created_from_budget');
    expect(items.filter((i) => i.type.startsWith('payments.')), 'venda via parceiro sem pagamentos').toHaveLength(0);

    const anonymous = await browser.newContext({ baseURL: FRONT_URL, ignoreHTTPSErrors: true });
    try {
      const page = await anonymous.newPage();
      await page.goto(`/budgets/${paid.publicToken}`);
      const block = page.getByTestId('public-budget-party-updates');
      await expect(block.getByTestId('party-updates-item')).toHaveCount(1, { timeout: 30_000 });
      await expect(block.getByTestId('party-updates-item-phrase')).toHaveText('Proposta aceita');
      await expect(block).not.toContainText('Pagamento');
    } finally {
      await anonymous.close();
    }
  });

  test('@flow E29 CE-08 CE-09: a proposal still sent, an expired link and an invalid link answer the same 404 PublicBudget.NotFound', async ({
    authApi,
    browser,
  }) => {
    const client = await apiCreateClient(authApi);
    const activity = await apiCreateActivity(authApi);
    const budget = await apiCreateBudget(authApi, { clientId: client.id, activityIds: [activity.id] });
    const sentToken = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);
    const expired = await setupAcceptedEvent(authApi);
    expireBudgetPublicLinkDirect(expired.orcamentoId);

    const answers = await withPublicApi(async (api) => {
      const out: Array<{ label: string; status: number; errors: unknown }> = [];
      for (const [label, token] of [
        ['ainda enviada', sentToken],
        ['vencido', expired.publicToken],
        ['inválido', 'token-que-nao-existe-e2e'],
      ] as const) {
        const res = await getPublicBudgetActivity(api, token);
        const body = (await res.json().catch(() => ({}))) as { errors?: unknown };
        out.push({ label, status: res.status(), errors: body.errors });
      }
      return out;
    });
    for (const a of answers) {
      expect(a.status, `link ${a.label}`).toBe(404);
      expect(JSON.stringify(a.errors), `link ${a.label}`).toContain('PublicBudget.NotFound');
    }
    expect(JSON.stringify(answers[1]!.errors), 'o vencido igual ao da proposta enviada').toBe(JSON.stringify(answers[0]!.errors));
    expect(JSON.stringify(answers[2]!.errors), 'o inválido igual ao da proposta enviada').toBe(JSON.stringify(answers[0]!.errors));

    const anonymous = await browser.newContext({ baseURL: FRONT_URL, ignoreHTTPSErrors: true });
    try {
      const page = await anonymous.newPage();
      await page.goto(`/budgets/${sentToken}`);
      await expect(page.getByTestId('public-budget-accept'), 'a proposta enviada com o aceite').toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByTestId('public-budget-party-updates'), 'sem o quadro do evento').toHaveCount(0);

      await page.goto('/budgets/token-que-nao-existe-e2e');
      await expect(page.getByTestId('public-budget-invalid')).toContainText('Link inválido ou expirado', {
        timeout: 30_000,
      });
      await expect(page.getByTestId('public-budget-party-updates')).toHaveCount(0);
    } finally {
      await anonymous.close();
    }
  });

  test('@flow E29 CE-11: the token of company A called with the login of company B reads only the party of A', async ({
    authApi,
    browser,
  }) => {
    const paid = await setupPaidEvent(authApi);
    const tenantName = await tenantNameOf(paid.publicToken);
    const anonymousItems = await withPublicApi((api) => apiGetPublicBudgetActivity(api, paid.publicToken));

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      // B tem a própria festa paga: nada dela pode vir pelo token de A.
      const otherParty = await setupPaidEvent(otherApi);
      const withBearer = await apiGetPublicBudgetActivity(otherApi, paid.publicToken);
      expect(withBearer.map((i) => [i.type, i.occurredAt])).toEqual(anonymousItems.map((i) => [i.type, i.occurredAt]));
      const otherItems = await withPublicApi((api) => apiGetPublicBudgetActivity(api, otherParty.publicToken));
      for (const item of otherItems) {
        expect(withBearer.some((i) => i.occurredAt === item.occurredAt && i.type === item.type), 'nada da B').toBe(false);
      }
    } finally {
      await otherApi.dispose();
    }

    const session = await openSessionPage(browser, other);
    try {
      await session.page.goto(`/budgets/${paid.publicToken}`);
      const block = session.page.getByTestId('public-budget-party-updates');
      await expect(block.getByTestId('party-updates-item')).toHaveCount(anonymousItems.length, { timeout: 30_000 });
      await expect(block.getByTestId('party-updates-item-author').first()).toContainText(`Equipe ${tenantName}`);
    } finally {
      await session.context.close();
    }
  });
});
