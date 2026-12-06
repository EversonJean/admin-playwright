import { randomBytes } from 'node:crypto';
import { APIRequestContext, APIResponse, Browser, BrowserContext, Page, Response, expect } from '@playwright/test';

import { createApiContext } from './api-client';
import { STEP_UP_HEADER } from './external-calendar';
import { FakeEmailEntry, fakeEmail } from './fake-providers';
import { assertOk, readJson } from './response';
import {
  apiPlatformStepUp,
  PLATFORM_AUTH_BASE,
  readPlatformRefreshCookie,
  reserveSuperAdminTotpCode,
  SUPER_ADMIN_PASSWORD,
  SuperAdminTokens,
} from './super-admin-session';
import { msUntilTimeStep, totpCode, totpTimeStep } from './totp';

/**
 * Operadores da plataforma criados pelo spec (Etapa 342, PLANO-ISOLAMENTO-DE-
 * TENANT-E-SUPER-ADMIN §7 ISO-E): convite pelo Super Admin semeado, link de
 * inscrição lido na caixa do fake de e-mail, inscrição (senha + TOTP) e login
 * no painel pela base `/api/super-admin/auth`.
 *
 * Por que um operador novo e não o `superadmin@dev.local`: o painel tem uma
 * sessão por operador (Etapa 339, ISO-B regra 4). Entrar com o semeado pela
 * tela derrubaria a sessão que o `superAdminTest` divide com os outros specs;
 * o operador do spec entra, sai e é bloqueado sem tocar em ninguém.
 */

export const OPERATOR_INVITE_SUBJECT = 'Conclua a sua inscrição no painel Super Admin';
export const PLATFORM_NEW_ACCESS_SUBJECT = 'Novo acesso ao painel Super Admin';

/** Ações de step-up das rotas de operador (`PlatformOperatorAppService`). */
export const OPERATOR_STEP_UP = {
  invite: 'operator.invite',
  block: 'operator.block',
  unblock: 'operator.unblock',
  mfaReset: 'operator.mfa_reset',
} as const;

export type OperatorStatus = 'Active' | 'Blocked' | 'PendingEnrollment';

export interface PlatformOperatorRow {
  id: string;
  name: string;
  email: string;
  status: OperatorStatus;
  isSelf: boolean;
  isLoginLocked: boolean;
}

export interface InvitedOperator {
  id: string;
  name: string;
  email: string;
  /** Instante do convite: filtra a caixa do fake para os e-mails deste operador. */
  sinceMs: number;
}

/** Operador inscrito: senha, segredo TOTP e o último período gasto (o back recusa período repetido). */
export interface EnrolledOperator extends InvitedOperator {
  password: string;
  secret: string;
  lastStep: number;
}

/** Senha que passa na `PasswordPolicy` e não se repete entre execuções. */
export function strongPassword(): string {
  return `Painel-${randomBytes(4).toString('hex')}-Xq7!`;
}

function uniqueSuffix(): string {
  return `${Date.now()}-${randomBytes(2).toString('hex')}`;
}

/**
 * Código TOTP de um período ainda não gasto pela conta: o atual ou o seguinte
 * ao último usado (o back aceita um de folga para frente); além disso espera.
 * Atualiza `lastStep`.
 */
export async function nextOperatorTotp(account: { secret: string; lastStep: number }): Promise<string> {
  const now = totpTimeStep();
  const step = Math.max(now, account.lastStep + 1);
  if (step > now + 1) {
    // 250 ms de folga para não cair na borda do período.
    await new Promise((resolve) => setTimeout(resolve, msUntilTimeStep(step - 1) + 250));
  }
  account.lastStep = step;
  return totpCode(account.secret, step);
}

/** Step-up do Super Admin semeado para uma ação de operador. */
export async function superAdminStepUp(superAdminApi: APIRequestContext, action: string): Promise<string> {
  return apiPlatformStepUp(superAdminApi, SUPER_ADMIN_PASSWORD, action, await reserveSuperAdminTotpCode());
}

/** `POST /api/super-admin/operators` pelo Super Admin semeado, com step-up e motivo. */
export async function apiInviteOperator(
  superAdminApi: APIRequestContext,
  input: { name?: string; email?: string } = {},
): Promise<InvitedOperator> {
  const suffix = uniqueSuffix();
  const name = input.name ?? `Operador E2E ${suffix}`;
  const email = (input.email ?? `operador-${suffix}@e2e.test`).toLowerCase();
  const sinceMs = Date.now() - 1_000;
  const res = await superAdminApi.post('/api/super-admin/operators', {
    data: { name, email, reason: 'Convite E2E: operador do teste' },
    headers: { [STEP_UP_HEADER]: await superAdminStepUp(superAdminApi, OPERATOR_STEP_UP.invite) },
  });
  await assertOk(res, 'POST /api/super-admin/operators');
  const created = await readJson<{ id: string }>(res);
  return { id: created.id, name, email, sinceMs };
}

/**
 * Ação de escrita sobre um operador (`block`, `unblock`, `mfa-reset`) pelo Super
 * Admin semeado. Devolve a resposta crua, para o spec afirmar o status.
 */
export async function apiOperatorAction(
  superAdminApi: APIRequestContext,
  operatorId: string,
  action: 'block' | 'unblock' | 'mfa-reset',
  reason: string,
): Promise<APIResponse> {
  const stepUpAction = {
    block: OPERATOR_STEP_UP.block,
    unblock: OPERATOR_STEP_UP.unblock,
    'mfa-reset': OPERATOR_STEP_UP.mfaReset,
  }[action];
  return superAdminApi.post(`/api/super-admin/operators/${operatorId}/${action}`, {
    data: { reason },
    headers: { [STEP_UP_HEADER]: await superAdminStepUp(superAdminApi, stepUpAction) },
  });
}

/** `GET /api/super-admin/operators` e a linha do operador pedido. */
export async function apiOperatorRow(superAdminApi: APIRequestContext, operatorId: string): Promise<PlatformOperatorRow> {
  const res = await superAdminApi.get('/api/super-admin/operators');
  await assertOk(res, 'GET /api/super-admin/operators');
  const rows = await readJson<PlatformOperatorRow[]>(res);
  const row = rows.find((r) => r.id === operatorId);
  if (!row) throw new Error(`operador ${operatorId} fora da lista`);
  return row;
}

/** E-mails para o endereço a partir de um instante (a caixa do fake é de toda a suíte). */
export async function emailsTo(to: string, sinceMs: number): Promise<FakeEmailEntry[]> {
  const items = await fakeEmail.emails({ to: to.toLowerCase() });
  return items.filter((e) => Date.parse(e.receivedAt) >= sinceMs);
}

/** Espera os e-mails com o assunto pedido chegarem a `count` e devolve todos, do mais antigo ao mais novo. */
export async function waitEmails(
  to: string,
  subject: string,
  sinceMs: number,
  count = 1,
): Promise<FakeEmailEntry[]> {
  let found: FakeEmailEntry[] = [];
  await expect
    .poll(
      async () => {
        found = (await emailsTo(to, sinceMs)).filter((e) => e.subject.includes(subject));
        return found.length;
      },
      { timeout: 30_000, intervals: [500, 1_000], message: `e-mail "${subject}" para ${to}` },
    )
    .toBeGreaterThanOrEqual(count);
  return found.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
}

/** Link do primeiro `href` do e-mail que contém o caminho pedido (`/auth/enroll#token=`, `/auth/reset-password#token=`). */
export function linkFrom(mail: FakeEmailEntry, pathPart: string): string {
  const hrefs = [...mail.bodyHtml.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));
  const href = hrefs.find((h) => h.includes(pathPart));
  if (!href) throw new Error(`e-mail "${mail.subject}" sem link com ${pathPart}: ${mail.bodyHtml.slice(0, 400)}`);
  return href;
}

/** Token cru do fragmento `#token=` de um link do painel. */
export function fragmentToken(link: string): string {
  const fragment = new URL(link).hash.replace(/^#/, '');
  const token = new URLSearchParams(fragment).get('token');
  if (!token) throw new Error(`link sem #token=: ${link}`);
  return token;
}

/** O link de inscrição mais novo do operador (o reenvio e o reset de MFA mandam outro). */
export async function waitEnrollmentLink(email: string, sinceMs: number, count = 1): Promise<string> {
  const mails = await waitEmails(email, OPERATOR_INVITE_SUBJECT, sinceMs, count);
  return linkFrom(mails[mails.length - 1]!, '/auth/enroll');
}

/** Inscrição pela API (`enroll/start` + `enroll/complete`) com o token do link. */
export async function apiEnrollWithToken(
  token: string,
  password: string,
): Promise<{ secret: string; lastStep: number; backupCodes: string[] }> {
  const api = await createApiContext();
  try {
    const start = await api.post(`${PLATFORM_AUTH_BASE}/enroll/start`, { data: { token } });
    await assertOk(start, 'POST enroll/start');
    const { secret } = await readJson<{ secret: string }>(start);
    const step = totpTimeStep();
    const complete = await api.post(`${PLATFORM_AUTH_BASE}/enroll/complete`, {
      data: { token, password, totpCode: totpCode(secret, step) },
    });
    await assertOk(complete, 'POST enroll/complete');
    const { codes } = await readJson<{ codes: string[] }>(complete);
    return { secret, lastStep: step, backupCodes: codes };
  } finally {
    await api.dispose();
  }
}

/** Operador convidado e já inscrito pela API, pronto para entrar no painel. */
export async function createEnrolledOperator(superAdminApi: APIRequestContext): Promise<EnrolledOperator> {
  const invited = await apiInviteOperator(superAdminApi);
  const link = await waitEnrollmentLink(invited.email, invited.sinceMs);
  const password = strongPassword();
  const enrolled = await apiEnrollWithToken(fragmentToken(link), password);
  return { ...invited, password, secret: enrolled.secret, lastStep: enrolled.lastStep };
}

export interface LoginAttempt {
  status: number;
  /** `code` de cada erro do envelope; vazio no sucesso. */
  codes: string[];
  /** `data` do envelope (no sucesso, `mfaRequired` e o resto do `LoginResultDto`). */
  data: Record<string, unknown> | null;
  /** Algum `Set-Cookie` de sessão (do painel ou das empresas) na resposta. */
  setsSessionCookie: boolean;
}

/** Tentativa de login anônima numa base de sessão (`/api/auth` ou `/api/super-admin/auth`). */
export async function loginAttempt(base: string, email: string, password: string): Promise<LoginAttempt> {
  const api = await createApiContext();
  try {
    const res = await api.post(`${base}/login`, { data: { email, password } });
    const body = (await res.json().catch(() => ({}))) as {
      data?: Record<string, unknown> | null;
      errors?: Array<{ code: string }>;
    };
    return {
      status: res.status(),
      codes: (body.errors ?? []).map((e) => e.code),
      data: body.data ?? null,
      setsSessionCookie: res
        .headersArray()
        .some((h) => h.name.toLowerCase() === 'set-cookie' && /^recreativo_(platform_)?refresh=[^;]/.test(h.value)),
    };
  } finally {
    await api.dispose();
  }
}

// ─── Tela do painel (lote B do /e2e-plano do PLANO-ISOLAMENTO) ─────────────

/** Origem do painel no e2e (o `.env` do clone troca a porta). */
export const SUPER_ADMIN_URL = process.env.SUPER_ADMIN_URL ?? 'http://localhost:4201';

/** Origem do app da empresa no e2e (o `.env` do clone troca a porta). */
const TENANT_APP_URL = process.env.FRONT_URL ?? 'http://localhost:4200';

/**
 * O painel abre o app da empresa pelo `tenantAppUrl` do ambiente de
 * desenvolvimento (porta 4200, fixa; Etapa 341, §6 ISO-D). No clone com portas
 * próprias (`.env`) o app da empresa está no `FRONT_URL`: a navegação para a
 * 4200 é redirecionada para lá. O código vai no fragmento, que o navegador
 * mantém no redirecionamento.
 */
export async function routeHandoffToThisClone(context: BrowserContext): Promise<void> {
  const devTenantApp = 'http://localhost:4200';
  if (new URL(TENANT_APP_URL).origin === devTenantApp) return;
  await context.route(`${devTenantApp}/impersonation*`, (route) =>
    route.fulfill({ status: 302, headers: { location: `${TENANT_APP_URL}/impersonation` } }),
  );
}

/** Contexto de navegador limpo, com o fuso e o idioma das telas do painel. */
export async function newPanelContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ ignoreHTTPSErrors: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
}

/**
 * Entrada do operador pela tela do painel: senha, desafio do app e o painel
 * aberto. A mesma sequência dos specs 16.15 e 17.16 (lote A), aqui exportada
 * para os specs da trilha e da impersonação.
 */
export async function loginOperatorPanelViaUi(page: Page, account: EnrolledOperator): Promise<void> {
  await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
  await page.getByTestId('login-email').fill(account.email);
  await page.getByTestId('login-password').fill(account.password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL(/\/auth\/mfa\/challenge/);
  await page.getByTestId('mfa-code').fill(await nextOperatorTotp(account));
  await page.getByTestId('mfa-submit').click();
  await page.waitForURL(/\/super-admin(\/|$)/, { timeout: 30_000 });
  await expect(page.getByTestId('super-admin-sidebar')).toBeVisible();
}

/**
 * Responde a "Confirmação de segurança" do painel (já aberta) e devolve a
 * resposta do `POST /api/super-admin/auth/step-up`. Sem `password`/`code`, a
 * senha do operador e o próximo código do app.
 */
export async function answerPanelStepUp(
  page: Page,
  account: EnrolledOperator,
  input: { password?: string; code?: string } = {},
): Promise<Response> {
  await expect(page.getByTestId('step-up-password')).toBeVisible();
  await page.getByTestId('step-up-password').fill(input.password ?? account.password);
  await page.getByTestId('step-up-mfa-code').fill(input.code ?? (await nextOperatorTotp(account)));
  const response = page.waitForResponse(
    (r) => r.url().includes(`${PLATFORM_AUTH_BASE}/step-up`) && r.request().method() === 'POST',
  );
  await page.getByTestId('step-up-submit').click();
  return response;
}

/** Login do operador no painel pela API (senha + desafio TOTP). */
export async function loginOperatorViaApi(account: EnrolledOperator): Promise<SuperAdminTokens> {
  const api = await createApiContext();
  try {
    const login = await api.post(`${PLATFORM_AUTH_BASE}/login`, {
      data: { email: account.email, password: account.password },
    });
    await assertOk(login, `login do operador ${account.email}`);
    const challenge = await readJson<{ mfaRequired: boolean; mfaSessionToken: string }>(login);
    expect(challenge.mfaRequired, 'o painel sempre pede o código do app').toBe(true);
    const verify = await api.post(`${PLATFORM_AUTH_BASE}/mfa/verify`, {
      data: {
        mfaSessionToken: challenge.mfaSessionToken,
        method: 'Totp',
        code: await nextOperatorTotp(account),
        trustDevice: false,
      },
    });
    await assertOk(verify, `MFA do operador ${account.email}`);
    const verified = await readJson<{ accessToken: string }>(verify);
    return { accessToken: verified.accessToken, refreshToken: readPlatformRefreshCookie(verify) };
  } finally {
    await api.dispose();
  }
}
