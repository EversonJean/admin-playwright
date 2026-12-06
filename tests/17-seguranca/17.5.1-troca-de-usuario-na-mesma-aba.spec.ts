import { Page, test, expect } from '@playwright/test';

import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiListNotifications } from '../../helpers/api-entities';
import { seedUnreadNotificationDirect, setTenantOnboardedDirect } from '../../helpers/db-helper';

/**
 * Fluxo: 17.5 — Sessão (variante: outra pessoa entra na mesma aba)
 * Diagrama: docs/fluxos/negocio-17.5-sessao.mmd
 *
 * PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §8 (ISO-F, Etapa 343) regras 8 e 9,
 * D9; registro e2e E9; cenário 17.5 CE-05. "Sair" recarrega a página, então
 * nada da sessão anterior fica em memória: o contador do sino começa do zero e
 * o reporte de problema da conta nova não leva o último erro de console da
 * anterior nem a parte do endereço depois do "?".
 */

const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';
const PREVIOUS_SESSION_ERROR = `E2E-ERRO-DA-SESSAO-ANTERIOR-${Date.now()}`;

async function loginViaUi(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/auth/login');
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL(/\/app(\/|$)/, { timeout: 30_000 });
  await expect(page.getByTestId('notification-bell')).toBeVisible({ timeout: 30_000 });
}

async function unreadCount(accessToken: string): Promise<number> {
  const api = await createBearerApiContext(accessToken);
  try {
    return (await apiListNotifications(api)).filter((n) => !n.readAt).length;
  } finally {
    await api.dispose();
  }
}

test.describe('Fluxo 17.5.1 — Outra pessoa entra na mesma aba', () => {
  test('E9 @flow sair e entrar com outra conta na mesma aba: sino sem o contador e reporte sem o erro nem a URL da conta anterior', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const previous = await signupNewTenant();
    const next = await signupNewTenant();
    setTenantOnboardedDirect(previous.tenantId);
    setTenantOnboardedDirect(next.tenantId);
    seedUnreadNotificationDirect(previous.tenantId, previous.userId, 'Aviso E2E da conta anterior');

    // Conta anterior: o sino mostra o aviso não lido e um erro fica no buffer do console.
    await loginViaUi(page, previous.email, previous.password);
    const bell = page.getByTestId('notification-bell');
    await expect(bell.locator('.mat-badge-content')).toHaveText(String(await unreadCount(previous.accessToken)));
    await expect(bell).not.toHaveClass(/mat-badge-hidden/);
    await page.evaluate((message) => {
      setTimeout(() => {
        throw new Error(message);
      }, 0);
    }, PREVIOUS_SESSION_ERROR);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));

    // "Sair" recarrega a página (o marcador em memória some).
    await page.evaluate(() => {
      (window as unknown as { __e2eSameDocument?: boolean }).__e2eSameDocument = true;
    });
    await page.getByTestId('user-menu-trigger').click();
    await page.getByTestId('user-menu-logout').click();
    await page.waitForURL(/\/auth\/login/);
    await expect(page.getByTestId('login-email')).toBeVisible();
    expect(
      await page.evaluate(() => (window as unknown as { __e2eSameDocument?: boolean }).__e2eSameDocument ?? false),
      'sair recarrega a página',
    ).toBe(false);

    // Conta nova na mesma aba: o sino tem só o que é dela.
    await loginViaUi(page, next.email, next.password);
    const nextUnread = await unreadCount(next.accessToken);
    if (nextUnread === 0) {
      await expect(bell, 'sem contador da conta anterior').toHaveClass(/mat-badge-hidden/);
    } else {
      await expect(bell.locator('.mat-badge-content')).toHaveText(String(nextUnread));
    }

    // Reporte de problema numa tela com "?" no endereço.
    await page.goto('/app/clients/list?e2e=troca-de-usuario');
    await expect(page.getByTestId('topbar-bug-report')).toBeVisible();
    await page.getByTestId('topbar-bug-report').click();
    await page.getByTestId('bug-report-title').fill(`Reporte E2E ${Date.now()}`);
    // O rótulo do `mat-select` vazio fica por cima do campo: abre pelo teclado.
    await page.getByTestId('bug-report-module').focus();
    await page.keyboard.press('Enter');
    await page.getByRole('option').first().click();
    await page.getByTestId('bug-report-description').fill('Conferir o contexto técnico depois da troca de usuário.');
    const sent = page.waitForRequest((r) => /\/api\/bugs$/.test(r.url()) && r.method() === 'POST');
    await page.getByTestId('bug-report-submit').click();
    const body = (await sent).postDataJSON() as { context: { currentUrl: string; lastConsoleError: string | null } };

    expect(body.context.currentUrl, 'só o endereço da tela, sem a query').toBe(`${FRONT_URL}/app/clients/list`);
    expect(body.context.lastConsoleError ?? '', 'nenhum erro da conta anterior').not.toContain(PREVIOUS_SESSION_ERROR);
  });
});
