import { Page, Response } from '@playwright/test';
import { smokeRoute } from '../helpers/smoke';
import { SmokeArea } from './manager-areas';
import { SmokeEnv } from './smoke-env';
import { LOGIN_PATH, LOGOUT_PATH, WriteGuard, pathOf, throttledMessage } from './write-guard';

/**
 * Passos da fumaça remota (PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §7, regras 2, 6, 7, 8 e 10).
 * Cada um lança `Error` com a mensagem do runbook (§5) quando para a execução.
 */

const ME_PATH = '/api/auth/me';
const TRAVA_PATH = '/api/_fumaca/trava';

/**
 * Prova que a trava está ativa antes de abrir qualquer tela: `POST` numa rota
 * que não existe. Com a trava quebrada o pedido sai, leva 404 e não grava nada.
 */
export async function proveWriteGuard(page: Page, guard: WriteGuard, baseUrl: string): Promise<void> {
  guard.area = TRAVA_PATH;
  const before = guard.blocked;
  await page.evaluate(
    (url) => fetch(url, { method: 'POST' }).then(
      () => undefined,
      () => undefined,
    ),
    `${baseUrl}${TRAVA_PATH}`,
  );
  if (guard.blocked === before) throw new Error('A trava de escrita não está ativa: nada foi aberto.');
  // A escrita abortada aqui é a prova, não falha de tela nem escrita barrada da execução.
  guard.failures.length = 0;
  guard.blocked = before;
}

/**
 * Entra uma vez pela tela de login, sem "Lembrar-me". Devolve a resposta do
 * `/api/auth/me` que a própria tela pede depois do login (`null` se não veio).
 */
export async function signIn(page: Page, guard: WriteGuard, env: SmokeEnv): Promise<Response | null> {
  guard.area = '/auth/login';
  await page.goto('/auth/login');
  await page.getByTestId('login-email').fill(env.email);
  // [ALERTA] Nunca `fill`/`pressSequentially` na senha: o título da ação leva o
  // texto digitado e vai para o relatório HTML. O `evaluate` não leva o argumento.
  await page.getByTestId('login-password').evaluate((input, value) => {
    (input as HTMLInputElement).value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, env.password);

  // [ALERTA] O `error-context.md` de uma falha leva o valor dos campos da tela,
  // inclusive o da senha (correta, no bloqueio e na suspensão). O campo é limpo
  // antes de qualquer falha possível enquanto a tela de login estiver aberta.
  let meResponse: Promise<Response | null>;
  try {
    const loginResponse = page.waitForResponse(
      (r) => r.request().method() === 'POST' && pathOf(r.url()) === LOGIN_PATH,
    );
    meResponse = page
      .waitForResponse((r) => r.request().method() === 'GET' && pathOf(r.url()) === ME_PATH, { timeout: 30_000 })
      .catch(() => null);
    await page.getByTestId('login-submit').click();

    const login = await loginResponse;
    if (login.status() === 429) throw new Error(throttledMessage('/auth/login'));
    if (!login.ok()) throw new Error(loginRefusedMessage(await errorCodes(login), env.url, login.status()));

    // Segundo fator pedido, inclusive o forçado por login de lugar distante.
    await page.waitForURL((u) => u.pathname === '/auth/mfa/challenge' || /^\/app(\/|$)/.test(u.pathname));
  } finally {
    await clearPassword(page);
  }
  if (new URL(page.url()).pathname === '/auth/mfa/challenge') {
    throw new Error(
      'A conta de fumaça pediu o código do segundo fator: desligue o segundo fator dela, ' +
        'ou espere 1 hora se o último login foi de um lugar distante (runbook).',
    );
  }
  return meResponse;
}

/** Esvazia o campo de senha se a tela de login ainda estiver aberta; fora dela, nada a limpar. */
async function clearPassword(page: Page): Promise<void> {
  await page
    .getByTestId('login-password')
    .evaluateAll((inputs) => inputs.forEach((input) => ((input as HTMLInputElement).value = '')))
    .catch(() => undefined);
}

function loginRefusedMessage(codes: string[], url: string, status: number): string {
  if (codes.includes('Auth.InvalidCredentials')) {
    return (
      `Login recusado em ${url}: a conta de fumaça não existe neste ambiente ou a senha mudou. ` +
      'Confira SMOKE_URL e o cofre; não repita (cada erro conta para o bloqueio da conta).'
    );
  }
  if (codes.includes('Auth.UserBlocked')) {
    return 'A conta de fumaça está bloqueada: desbloqueie pelo dono da empresa ou pelo painel (runbook).';
  }
  if (codes.includes('Auth.TenantSuspended') || codes.includes('Auth.TenantClosed')) {
    return 'A empresa de fumaça está suspensa ou encerrada: reative pelo painel (runbook).';
  }
  return `Login recusado em ${url} (HTTP ${status}${codes.length ? `, ${codes.join(', ')}` : ''}).`;
}

async function errorCodes(response: Response): Promise<string[]> {
  const body = (await response.json().catch(() => ({}))) as { errors?: Array<{ code?: string }> };
  return (body.errors ?? []).map((e) => e.code ?? '');
}

/** Perfil Gestor numa empresa só de fumaça (regras 7 e 10): senão, para antes da primeira tela. */
export async function checkAccount(me: Response | null): Promise<void> {
  if (!me?.ok()) throw new Error(`A tela de login não recebeu ${ME_PATH} (HTTP ${me?.status() ?? 'sem resposta'}).`);
  const body = (await me.json()) as { data?: { role?: string; tenantName?: string } };
  const role = body.data?.role ?? '';
  const tenantName = body.data?.tenantName ?? '';
  if (role !== 'Manager') throw new Error(`A conta de fumaça tem de ter o perfil Gestor (veio ${role}).`);
  if (!tenantName.startsWith('Fumaça')) {
    throw new Error(
      `A conta não é de uma empresa só de fumaça (empresa: ${tenantName}). ` +
        'A fumaça não entra em empresa de cliente (decisão 5).',
    );
  }
}

/**
 * Abre uma área e espera a raiz da tela (`smokeRoute`). Devolve a falha do
 * passo, ou `null`: escrita barrada e 429 vêm primeiro, depois add-on e IA.
 */
export async function openArea(page: Page, guard: WriteGuard, area: SmokeArea): Promise<string | null> {
  guard.area = area.route;
  const before = guard.failures.length;
  let error: string | null = null;
  try {
    await smokeRoute(page, area.route, { ready: area.ready });
  } catch (e) {
    error = (e instanceof Error ? e.message : String(e)).split('\n')[0];
  }

  const guardFailures = guard.failures.slice(before);
  if (guardFailures.length > 0) return [...new Set(guardFailures)].join(' ');
  if (new URL(page.url()).pathname === '/app/billing/blocked') {
    return `A área ${area.route} está bloqueada pelo plano: ligue ${area.addOn ?? 'o add-on da área'} na empresa de fumaça (runbook).`;
  }
  if (await page.getByTestId('ai-feature-off-state').isVisible()) {
    return `A função de IA de ${area.route} está desligada na empresa de fumaça (Configurações > IA, pelo dono da empresa).`;
  }
  return error ? `${area.label} (${area.route}): ${error}` : null;
}

/** Encerra a sessão pelo menu da conta (`POST /api/auth/logout`). */
export async function signOut(page: Page, guard: WriteGuard): Promise<void> {
  guard.area = 'saída';
  if (!(await page.getByTestId('user-menu-trigger').isVisible())) await page.goto('/app');
  const logout = page.waitForResponse((r) => r.request().method() === 'POST' && pathOf(r.url()) === LOGOUT_PATH);
  await page.getByTestId('user-menu-trigger').click();
  await page.getByTestId('user-menu-logout').click();
  await logout;
}
