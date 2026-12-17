import { APIRequestContext, APIResponse, expect } from '@playwright/test';

import { createApiContext, createBearerApiContext, signupAndConfirm, SignupResult } from './api-client';
import { setInvoiceDueDateDirect } from './db-helper';
import { STEP_UP_HEADER } from './external-calendar';
import { fakeAsaas } from './fake-providers';
import { superAdminStepUp } from './platform-operators';
import { assertOk, readJson, unwrapList } from './response';
import { getSuperAdminTokens } from './super-admin-session';
import { fakeTenant } from './test-data';

/**
 * Pré-condições e leituras dos specs do painel do PLANO-ISOLAMENTO-DE-TENANT-E-
 * SUPER-ADMIN (§5 ISO-C e §6 ISO-D): a "Trilha do painel"
 * (`GET /api/super-admin/audit-log`), a impersonação pela API do Super Admin
 * semeado e a empresa com o nome guardado (o painel busca e mostra pelo nome).
 *
 * Tudo aqui é API; a entrada pela TELA do painel é sempre de um operador criado
 * pelo próprio teste (`helpers/platform-operators.ts`), nunca do semeado.
 */

/** Tipo da linha da trilha (`SuperAdminAuditKind`, como string). */
export type TrailKind = 'Read' | 'Mutation' | 'MutationResult' | 'Manual';

/** `SuperAdminAuditLogEntryDto`. */
export interface TrailEntry {
  id: string;
  sequence: number;
  occurredAt: string;
  kind: TrailKind;
  action: string;
  route: string;
  statusCode: number | null;
  operatorUserId: string;
  operatorName: string | null;
  targetTenantId: string | null;
  targetTenantName: string | null;
  ipAddress: string | null;
  sessionId: string | null;
}

export interface TrailQuery {
  operatorUserId?: string;
  tenantId?: string;
  action?: string;
  from?: string;
  to?: string;
  pageSize?: number;
}

/** Contexto com o Bearer do Super Admin semeado (sessão do cache). Quem chama dá `dispose`. */
export async function seededPanelApi(): Promise<APIRequestContext> {
  return createBearerApiContext((await getSuperAdminTokens()).accessToken);
}

/** `GET /api/super-admin/audit-log` cru, para o teste afirmar 401/403. */
export function getPlatformTrail(api: APIRequestContext, query: TrailQuery = {}): Promise<APIResponse> {
  const params = new URLSearchParams();
  if (query.operatorUserId) params.set('operatorUserId', query.operatorUserId);
  if (query.tenantId) params.set('tenantId', query.tenantId);
  if (query.action) params.set('action', query.action);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  params.set('page', '1');
  params.set('pageSize', String(query.pageSize ?? 100));
  return api.get(`/api/super-admin/audit-log?${params.toString()}`);
}

/** As linhas da trilha com os filtros pedidos (a leitura também entra na trilha). */
export async function apiPlatformTrail(api: APIRequestContext, query: TrailQuery = {}): Promise<TrailEntry[]> {
  const res = await getPlatformTrail(api, query);
  await assertOk(res, 'GET /api/super-admin/audit-log');
  const body = await readJson<{ items: TrailEntry[] }>(res);
  return body.items;
}

/** Empresa nova (signup + confirmação) com o nome guardado. */
export async function signupCompany(): Promise<SignupResult & { companyName: string }> {
  const fake = fakeTenant();
  const api = await createApiContext();
  try {
    const result = await signupAndConfirm(api, {
      companyName: fake.companyName,
      adminName: fake.adminName,
      adminEmail: fake.adminEmail,
      adminPassword: fake.adminPassword,
    });
    return { ...result, companyName: fake.companyName };
  } finally {
    await api.dispose();
  }
}

/**
 * `POST /api/super-admin/tenants/{id}/impersonate` pelo Super Admin semeado, com
 * o step-up `tenant.impersonate`. Devolve o código de troca (uso único, 60 s).
 */
export async function apiImpersonationHandoff(
  saApi: APIRequestContext,
  tenantId: string,
  reason: string,
): Promise<string> {
  const res = await saApi.post(`/api/super-admin/tenants/${tenantId}/impersonate`, {
    data: { reason },
    headers: { [STEP_UP_HEADER]: await superAdminStepUp(saApi, 'tenant.impersonate') },
  });
  await assertOk(res, 'POST /api/super-admin/tenants/{id}/impersonate');
  return (await readJson<{ handoffCode: string }>(res)).handoffCode;
}

/** Prazo do teste mantido na troca de plano pelo painel (o do signup). */
const TRIAL_DAYS_ON_PLAN_CHANGE = 14;

/**
 * Troca o plano da assinatura vigente da empresa pelo Super Admin semeado
 * (`POST /api/super-admin/tenants/{id}/subscription/change-plan`, step-up
 * `tenant.subscription.change_plan`), mantendo o período de teste, como o
 * `setSubscriptionPlanDirect` deixava o status.
 *
 * Por que a rota e não o SQL: a gravação passa pelo `SaveChanges` e invalida o
 * cache de entitlements da empresa (PLANO-PERFORMANCE §3, regra 5), então o
 * plano novo vale na chamada seguinte mesmo depois de a empresa já ter usado o
 * sistema no teste. O SQL direto só vale antes da primeira leitura (ver o
 * `setSubscriptionPlanDirect`). Gravação de add-on por SQL feita antes desta
 * chamada passa a valer junto, pela mesma invalidação.
 */
export async function apiChangeTenantPlanBySuperAdmin(tenantId: string, planCode: string): Promise<void> {
  const saApi = await seededPanelApi();
  try {
    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS_ON_PLAN_CHANGE * 24 * 60 * 60 * 1000).toISOString();
    const res = await saApi.post(`/api/super-admin/tenants/${tenantId}/subscription/change-plan`, {
      data: { planCode, billingPeriod: 'Monthly', expiresAt: null, trialEndsAt },
      headers: { [STEP_UP_HEADER]: await superAdminStepUp(saApi, 'tenant.subscription.change_plan') },
    });
    await assertOk(res, 'POST /api/super-admin/tenants/{id}/subscription/change-plan');
  } finally {
    await saApi.dispose();
  }
}

/**
 * Liga ou desliga para a empresa o add-on do catálogo que traz a chave
 * (`AddonsSeeder`), pela ficha do Super Admin semeado
 * (`POST /api/super-admin/tenants/{id}/addons/{addonId}/{activate|deactivate}`,
 * step-up `tenant.addon.*`). A gravação passa pelo `SaveChanges` e invalida o
 * cache de entitlements da empresa (PLANO-PERFORMANCE §3, regra 5): vale na
 * chamada seguinte, mesmo depois de a empresa já ter usado o sistema no teste.
 */
export async function apiToggleTenantAddonBySuperAdmin(
  tenantId: string,
  entitlementKey: string,
  action: 'activate' | 'deactivate',
): Promise<void> {
  const saApi = await seededPanelApi();
  try {
    const list = await saApi.get(`/api/super-admin/tenants/${tenantId}/addons`);
    await assertOk(list, 'GET /api/super-admin/tenants/{id}/addons');
    const addon = (
      await readJson<Array<{ addonId: string; addonStatus: string; entitlementKeys: string[] }>>(list)
    ).find((a) => a.addonStatus === 'Active' && a.entitlementKeys.includes(entitlementKey));
    if (!addon) throw new Error(`o catálogo do e2e não tem add-on ativo com ${entitlementKey} (AddonsSeeder)`);

    const res = await saApi.post(`/api/super-admin/tenants/${tenantId}/addons/${addon.addonId}/${action}`, {
      data: { reason: `E2E: ${action} do add-on pela ficha da empresa` },
      headers: { [STEP_UP_HEADER]: await superAdminStepUp(saApi, `tenant.addon.${action}`) },
    });
    await assertOk(res, `POST /api/super-admin/tenants/{id}/addons/{addonId}/${action}`);
  } finally {
    await saApi.dispose();
  }
}

/** `WebhookToken` do Asaas no `appsettings.E2E.json`. */
const ASAAS_WEBHOOK_TOKEN = 'fake-asaas-webhook-token-e2e';

/** Status da assinatura vigente pelo "Meu plano" da empresa (`none` sem assinatura). */
export async function apiSubscriptionStatus(api: APIRequestContext): Promise<string> {
  const res = await api.get('/api/billing/my-plan');
  await assertOk(res, 'GET /api/billing/my-plan');
  const plan = await readJson<{ subscription: { status: string } | null }>(res);
  return plan.subscription?.status ?? 'none';
}

/**
 * Suspende a assinatura da empresa pelo caminho real da inadimplência
 * (PLANO-SIMPLIFICACAO-DO-CODIGO §32, "cobrança vencida além da carência"):
 * cobrança criada pelo webhook `PAYMENT_CREATED` do fake do Asaas, vencimento
 * gravado 20 dias no passado (a fatura do webhook não nasce vencida, como no
 * 16.3.1) e a régua de cobrança (`DunningService`) rodada pelo Super Admin
 * (`POST /api/super-admin/billing/dunning/run-overdue`) até a assinatura ficar
 * `Suspended`. A régua anda um degrau por passada (D+5, D+12, suspensão no
 * D+15): são três passadas, que o `SubscriptionLifecycleWorker` do E2E também
 * faz a cada 60 s. A suspensão grava a assinatura pelo `SaveChanges` e invalida
 * o cache de entitlements da empresa.
 *
 * Pré-condição do chamador: a assinatura não é `Canceled` (o `Suspend` recusa).
 */
export async function suspendSubscriptionByOverdueInvoice(api: APIRequestContext, tenantId: string): Promise<void> {
  const description = `E2E inadimplência ${tenantId.slice(0, 8)} ${Date.now()}`;
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const created = await fakeAsaas.triggerWebhook({
    event: 'PAYMENT_CREATED',
    payment: {
      customer: `fake_cus_${tenantId.slice(0, 8)}`,
      value: 149.9,
      billingType: 'PIX',
      dueDate: tomorrow,
      externalReference: tenantId,
      status: 'PENDING',
      description,
    },
    accessToken: ASAAS_WEBHOOK_TOKEN,
  });
  expect(created.backStatus, `PAYMENT_CREATED: ${created.backBody}`).toBe(200);

  let paymentId: string | null = null;
  await expect
    .poll(
      async () => {
        const res = await api.get('/api/billing/invoices?page=1&pageSize=50');
        await assertOk(res, 'GET /api/billing/invoices');
        const items = await unwrapList<{ asaasPaymentId: string | null; description: string | null }>(res);
        paymentId = items.find((i) => i.description === description)?.asaasPaymentId ?? null;
        return paymentId;
      },
      { message: 'cobrança criada pelo webhook do Asaas' },
    )
    .not.toBeNull();
  setInvoiceDueDateDirect(paymentId!, new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10));

  const saApi = await seededPanelApi();
  try {
    await expect
      .poll(
        async () => {
          if ((await apiSubscriptionStatus(api)) === 'Suspended') return 'Suspended';
          const run = await saApi.post('/api/super-admin/billing/dunning/run-overdue', {
            headers: { [STEP_UP_HEADER]: await superAdminStepUp(saApi, 'billing.dunning.run_overdue') },
          });
          await assertOk(run, 'POST /api/super-admin/billing/dunning/run-overdue');
          return apiSubscriptionStatus(api);
        },
        { message: 'assinatura suspensa pela régua de cobrança', timeout: 300_000, intervals: [1_000] },
      )
      .toBe('Suspended');
  } finally {
    await saApi.dispose();
  }
}

/** Instante local de São Paulo no formato do `<input type="datetime-local">` (`YYYY-MM-DDTHH:mm`). */
export function saoPauloLocalInput(instant: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}
