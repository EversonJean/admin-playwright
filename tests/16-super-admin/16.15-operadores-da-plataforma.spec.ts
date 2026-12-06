import { Browser, BrowserContext, Page } from '@playwright/test';

import { superAdminTest as test, expect } from '../../fixtures/super-admin.fixture';
import { createApiContext } from '../../helpers/api-client';
import { seedSuperAdminDirect } from '../../helpers/db-helper';
import {
  apiEnrollWithToken,
  apiInviteOperator,
  apiOperatorAction,
  apiOperatorRow,
  createEnrolledOperator,
  EnrolledOperator,
  fragmentToken,
  linkFrom,
  loginAttempt,
  nextOperatorTotp,
  strongPassword,
  waitEmails,
  waitEnrollmentLink,
} from '../../helpers/platform-operators';
import { assertOk, readJson } from '../../helpers/response';
import { PLATFORM_AUTH_BASE } from '../../helpers/super-admin-session';
import { totpCode, totpTimeStep } from '../../helpers/totp';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 16.15 — Operadores da plataforma (Super Admin)
 * Diagrama: docs/fluxos/negocio-16.15-operadores-da-plataforma.mmd
 *
 * PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §7 (ISO-E, Etapa 342). Registro e2e:
 * E8 (inscrição pelo link; CF-01, CF-02, CE-01, CE-05), E28 (bloquear e
 * redefinir o MFA; CF-03, CF-04) e E29 (senha esquecida com o código; CF-05,
 * CE-07).
 *
 * O convite e as ações sobre o operador saem do Super Admin semeado pela API
 * (pré-condição); a tela exercitada é a do operador convidado: inscrição,
 * entrada, sessão derrubada e redefinição de senha.
 */

const SUPER_ADMIN_URL = process.env.SUPER_ADMIN_URL ?? 'http://localhost:4201';

const ENROLLMENT_INVALID = 'Este link de inscrição não vale mais. Peça um novo a outro operador.';
const ENROLLMENT_REQUIRED =
  'Esta conta ainda não concluiu a inscrição. Use o link enviado por e-mail ou peça um novo a outro operador.';
const INVALID_CODE = 'Código inválido. Verifique o app autenticador e tente novamente.';
const RESET_SUBJECT = 'Redefini';

async function newContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ ignoreHTTPSErrors: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
}

async function fillLogin(page: Page, email: string, password: string): Promise<void> {
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
}

/** Entrada no painel pela tela: senha, desafio do app e o painel aberto. */
async function loginPanelViaUi(page: Page, account: EnrolledOperator): Promise<void> {
  await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
  await fillLogin(page, account.email, account.password);
  await page.waitForURL(/\/auth\/mfa\/challenge/);
  await page.getByTestId('mfa-code').fill(await nextOperatorTotp(account));
  await page.getByTestId('mfa-submit').click();
  await page.waitForURL(/\/super-admin(\/|$)/, { timeout: 30_000 });
  await expect(page.getByTestId('super-admin-sidebar')).toBeVisible();
}

/** Navega pelo menu até a sessão cair na entrada (o token antigo vale até 60 s depois do giro do carimbo). */
async function expectSessionDropped(page: Page): Promise<void> {
  const items = ['super-admin-nav-Empresas', 'super-admin-nav-Planos'];
  let click = 0;
  await expect
    .poll(
      async () => {
        if (!/\/auth\/login/.test(page.url())) {
          await page.getByTestId(items[click++ % items.length]!).click({ timeout: 5_000 }).catch(() => undefined);
        }
        return /\/auth\/login/.test(page.url());
      },
      { timeout: 90_000, intervals: [5_000], message: 'a sessão do operador volta à entrada' },
    )
    .toBe(true);
}

/** Código de 6 dígitos que não casa com nenhum período aceito agora (±1). */
function wrongCode(secret: string): string {
  const now = totpTimeStep();
  const accepted = new Set([now - 1, now, now + 1].map((s) => totpCode(secret, s)));
  for (let offset = 10; ; offset++) {
    const candidate = totpCode(secret, now + offset);
    if (!accepted.has(candidate)) return candidate;
  }
}

test.describe('Fluxo 16.15 — Operadores da plataforma (Super Admin)', () => {
  test('E8 @flow operador convidado só entra depois de criar a senha e cadastrar o app pelo link; o link usado mostra "Link inválido" (CF-01, CF-02, CE-01)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(240_000);
    const invited = await apiInviteOperator(superAdminApi);
    expect((await apiOperatorRow(superAdminApi, invited.id)).status).toBe('PendingEnrollment');

    // CF-01: o convite chega por e-mail com o link do painel; nada de link na resposta.
    const link = await waitEnrollmentLink(invited.email, invited.sinceMs);
    expect(link.startsWith(`${SUPER_ADMIN_URL}/auth/enroll#token=`), `link no endereço do painel: ${link}`).toBe(true);

    // Antes da inscrição não há senha: nenhuma entra.
    const password = strongPassword();
    const beforeEnroll = await loginAttempt(PLATFORM_AUTH_BASE, invited.email, password);
    expect(beforeEnroll.status, 'login antes da inscrição').toBe(401);
    expect(beforeEnroll.codes).toContain('Auth.InvalidCredentials');

    const context = await newContext(browser);
    try {
      const page = await context.newPage();

      // CF-02: a inscrição pela tela.
      await page.goto(link);
      await expect(page.getByTestId('enroll-password')).toBeVisible({ timeout: 30_000 });
      await expect(page, 'o endereço perde o código do link').not.toHaveURL(/token=/);
      const masked = (await page.getByTestId('enroll-email').innerText()).trim();
      expect(masked, 'e-mail com parte das letras escondida').not.toBe(invited.email);
      expect(masked).not.toBe('');

      const secret = (await page.getByTestId('enroll-secret').innerText()).trim();
      expect(secret).toMatch(/^[A-Z2-7]+=*$/);
      const account: EnrolledOperator = { ...invited, password, secret, lastStep: 0 };

      await page.getByTestId('enroll-password').fill(password);
      await page.getByTestId('enroll-confirm-password').fill(password);
      await page.getByTestId('enroll-totp-code').fill(await nextOperatorTotp(account));
      await page.getByTestId('enroll-submit').click();
      await expect(page.getByTestId('enroll-done')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('enroll-done')).toContainText('Salve estes códigos agora.');

      await page.getByTestId('enroll-go-login').click();
      await page.waitForURL(/\/auth\/login/);
      await fillLogin(page, account.email, account.password);
      await page.waitForURL(/\/auth\/mfa\/challenge/);
      await page.getByTestId('mfa-code').fill(await nextOperatorTotp(account));
      await page.getByTestId('mfa-submit').click();
      await page.waitForURL(/\/super-admin(\/|$)/, { timeout: 30_000 });

      // Na lista, a pessoa passa a "Ativo".
      await page.getByTestId('super-admin-nav-Operadores').click();
      await expect(page.getByTestId(`operator-status-${invited.id}`)).toHaveText('Ativo');
      await expect(page.getByTestId(`operator-row-${invited.id}`).getByTestId('operator-self')).toBeVisible();
      expect((await apiOperatorRow(superAdminApi, invited.id)).status).toBe('Active');

      // CE-01: o link já usado não vale mais.
      const other = await context.newPage();
      await other.goto(link);
      await expect(other.getByTestId('enroll-invalid')).toBeVisible({ timeout: 30_000 });
      await expect(other.getByTestId('enroll-invalid')).toContainText('Link inválido');
      await expect(other.getByTestId('enroll-invalid')).toContainText(ENROLLMENT_INVALID);
    } finally {
      await context.close();
    }
  });

  test('E8 @flow link de inscrição trocado por um novo deixa de valer, e o novo abre a inscrição (CE-01)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(180_000);
    const invited = await apiInviteOperator(superAdminApi);
    const firstLink = await waitEnrollmentLink(invited.email, invited.sinceMs);

    // "Reenviar link de inscrição" é a mesma rota do reset de MFA.
    const resend = await apiOperatorAction(superAdminApi, invited.id, 'mfa-reset', 'Reenvio E2E: link anterior perdido');
    await assertOk(resend, 'reenviar link de inscrição');
    const secondLink = await waitEnrollmentLink(invited.email, invited.sinceMs, 2);
    expect(secondLink).not.toBe(firstLink);
    expect((await apiOperatorRow(superAdminApi, invited.id)).status).toBe('PendingEnrollment');

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(firstLink);
      await expect(page.getByTestId('enroll-invalid')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('enroll-invalid')).toContainText(ENROLLMENT_INVALID);

      const fresh = await context.newPage();
      await fresh.goto(secondLink);
      await expect(fresh.getByTestId('enroll-password')).toBeVisible({ timeout: 30_000 });
    } finally {
      await context.close();
    }
  });

  test('E8 @flow conta da plataforma sem o app cadastrado: senha certa mostra o aviso da inscrição, senha errada só "Email ou senha inválidos." (CE-05)', async ({
    browser,
  }) => {
    const pending = seedSuperAdminDirect('operador-sem-app');

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
      await fillLogin(page, pending.email, pending.password);
      await expect(snack(page, ENROLLMENT_REQUIRED)).toBeVisible();
      await expect(page).toHaveURL(/\/auth\/login/);
      await expect(page.getByTestId('super-admin-sidebar')).toHaveCount(0);
    } finally {
      await context.close();
    }

    const right = await loginAttempt(PLATFORM_AUTH_BASE, pending.email, pending.password);
    expect(right.status).toBe(403);
    expect(right.codes).toContain('Auth.PlatformEnrollmentRequired');
    expect(right.setsSessionCookie).toBe(false);

    const wrong = await loginAttempt(PLATFORM_AUTH_BASE, pending.email, `${pending.password}-errada`);
    expect(wrong.status).toBe(401);
    expect(wrong.codes).toEqual(['Auth.InvalidCredentials']);
  });

  test('E28 @flow operador bloqueado perde a sessão aberta e não entra até ser desbloqueado (CF-03)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(300_000);
    const operator = await createEnrolledOperator(superAdminApi);

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await loginPanelViaUi(page, operator);

      const block = await apiOperatorAction(superAdminApi, operator.id, 'block', 'Bloqueio E2E: saiu da equipe');
      await assertOk(block, 'bloquear operador');
      expect((await apiOperatorRow(superAdminApi, operator.id)).status).toBe('Blocked');

      // A sessão aberta cai.
      await expectSessionDropped(page);

      // E a entrada não abre, nem pela tela nem pela API.
      await fillLogin(page, operator.email, operator.password);
      await expect(page.locator('mat-snack-bar-container').last()).toBeVisible();
      await expect(page).toHaveURL(/\/auth\/login/);
      await expect(page.getByTestId('mfa-code')).toHaveCount(0);
      const blocked = await loginAttempt(PLATFORM_AUTH_BASE, operator.email, operator.password);
      expect(blocked.status, 'login do operador bloqueado').toBeGreaterThanOrEqual(400);
      expect(blocked.data?.mfaRequired ?? false).toBe(false);
      expect(blocked.setsSessionCookie).toBe(false);

      // Desbloqueado, a mesma senha e o mesmo app entram de novo.
      const unblock = await apiOperatorAction(superAdminApi, operator.id, 'unblock', 'Desbloqueio E2E: voltou à equipe');
      await assertOk(unblock, 'desbloquear operador');
      expect((await apiOperatorRow(superAdminApi, operator.id)).status).toBe('Active');
      await loginPanelViaUi(page, operator);
    } finally {
      await context.close();
    }
  });

  test('E28 @flow com o MFA redefinido, a senha e o app antigos deixam de valer e o link novo inscreve de novo (CF-04)', async ({
    superAdminApi,
  }) => {
    test.setTimeout(300_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const since = Date.now() - 1_000;

    const reset = await apiOperatorAction(superAdminApi, operator.id, 'mfa-reset', 'Reset E2E: perdeu o celular do app');
    await assertOk(reset, 'redefinir MFA');
    expect((await apiOperatorRow(superAdminApi, operator.id)).status).toBe('PendingEnrollment');

    // A senha antiga não entra mais.
    const oldPassword = await loginAttempt(PLATFORM_AUTH_BASE, operator.email, operator.password);
    expect(oldPassword.status, 'senha antiga depois do reset').toBe(401);
    expect(oldPassword.setsSessionCookie).toBe(false);

    // O link novo inscreve de novo, com outra senha e outro app.
    const link = await waitEnrollmentLink(operator.email, since);
    const newPassword = strongPassword();
    const enrolled = await apiEnrollWithToken(fragmentToken(link), newPassword);
    expect(enrolled.secret).not.toBe(operator.secret);
    expect((await apiOperatorRow(superAdminApi, operator.id)).status).toBe('Active');

    const api = await createApiContext();
    try {
      // O app antigo não serve com a senha nova.
      const login = await api.post(`${PLATFORM_AUTH_BASE}/login`, { data: { email: operator.email, password: newPassword } });
      await assertOk(login, 'login com a senha nova');
      const challenge = await readJson<{ mfaRequired: boolean; mfaSessionToken: string }>(login);
      expect(challenge.mfaRequired).toBe(true);
      const oldApp = await api.post(`${PLATFORM_AUTH_BASE}/mfa/verify`, {
        data: {
          mfaSessionToken: challenge.mfaSessionToken,
          method: 'Totp',
          code: totpCode(operator.secret, totpTimeStep()),
          trustDevice: false,
        },
      });
      expect(oldApp.ok(), 'código do app antigo').toBe(false);
    } finally {
      await api.dispose();
    }

    // A senha e o app novos entram.
    const renewed: EnrolledOperator = { ...operator, password: newPassword, secret: enrolled.secret, lastStep: enrolled.lastStep };
    const fresh = await createApiContext();
    try {
      const login = await fresh.post(`${PLATFORM_AUTH_BASE}/login`, { data: { email: renewed.email, password: renewed.password } });
      await assertOk(login, 'login depois da nova inscrição');
      const challenge = await readJson<{ mfaSessionToken: string }>(login);
      const verify = await fresh.post(`${PLATFORM_AUTH_BASE}/mfa/verify`, {
        data: { mfaSessionToken: challenge.mfaSessionToken, method: 'Totp', code: await nextOperatorTotp(renewed), trustDevice: false },
      });
      await assertOk(verify, 'código do app novo');
    } finally {
      await fresh.dispose();
    }
  });

  test('E29 @flow "Esqueceu a senha?" do painel: o link abre "Redefinir senha" no painel, o código errado não troca nem gasta o link, o certo troca (CF-05, CE-07)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(240_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const since = Date.now() - 1_000;

    const context = await newContext(browser);
    try {
      const page = await context.newPage();
      await page.goto(`${SUPER_ADMIN_URL}/auth/login`);
      await page.getByRole('link', { name: 'Esqueceu a senha?' }).click();
      await page.waitForURL(/\/auth\/forgot-password/);
      await page.getByTestId('forgot-email').fill(operator.email);
      await page.getByTestId('forgot-submit').click();
      await expect(page.getByText('E-mail enviado!')).toBeVisible();

      const [mail] = await waitEmails(operator.email, RESET_SUBJECT, since);
      const link = linkFrom(mail!, '/auth/reset-password');
      expect(link.startsWith(`${SUPER_ADMIN_URL}/auth/reset-password#token=`), `link no endereço do painel: ${link}`).toBe(true);

      await page.goto(link);
      await expect(page.getByTestId('reset-totp-code')).toBeVisible({ timeout: 30_000 });
      await expect(page, 'o endereço perde o código do link').not.toHaveURL(/token=/);
      expect(page.url().startsWith(SUPER_ADMIN_URL)).toBe(true);

      // CE-07: o código errado marca o campo e a senha não muda.
      const newPassword = strongPassword();
      await page.getByTestId('reset-new-password').fill(newPassword);
      await page.getByTestId('reset-confirm-password').fill(newPassword);
      await page.getByTestId('reset-totp-code').fill(wrongCode(operator.secret));
      const refused = page.waitForResponse((r) => r.url().includes(`${PLATFORM_AUTH_BASE}/reset-password`) && r.request().method() === 'POST');
      await page.getByTestId('reset-submit').click();
      expect((await refused).ok(), 'reset com código errado').toBe(false);
      await expect(page.getByTestId('reset-totp-error')).toHaveText(INVALID_CODE);
      const stillOld = await loginAttempt(PLATFORM_AUTH_BASE, operator.email, operator.password);
      expect(stillOld.status, 'a senha antiga continua').toBe(200);

      // O mesmo link, com o código certo, troca a senha.
      await page.getByTestId('reset-totp-code').fill(await nextOperatorTotp(operator));
      await page.getByTestId('reset-submit').click();
      await page.waitForURL(/\/auth\/login/, { timeout: 30_000 });
      await expect(snack(page, 'Senha redefinida — faça login com a nova senha')).toBeVisible();
      expect(page.url().startsWith(SUPER_ADMIN_URL)).toBe(true);

      const old = await loginAttempt(PLATFORM_AUTH_BASE, operator.email, operator.password);
      expect(old.status, 'a senha antiga não entra mais').toBe(401);
      const renewed = await loginAttempt(PLATFORM_AUTH_BASE, operator.email, newPassword);
      expect(renewed.status, 'a senha nova entra').toBe(200);
      expect(renewed.data?.mfaRequired).toBe(true);
    } finally {
      await context.close();
    }
  });
});
