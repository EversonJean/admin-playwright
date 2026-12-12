import { APIRequestContext, APIResponse } from '@playwright/test';

import { createApiContext, createBearerApiContext, signupAndConfirm, SignupResult } from './api-client';
import { STEP_UP_HEADER } from './external-calendar';
import { superAdminStepUp } from './platform-operators';
import { assertOk, readJson } from './response';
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
