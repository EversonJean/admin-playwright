import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { smokeRoute } from '../../helpers/smoke';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { createApiContext, loginViaApi } from '../../helpers/api-client';
import { emailsTo, waitEmails } from '../../helpers/platform-operators';
import { signupCompany } from '../../helpers/platform-panel';
import { apiErrorCodes, assertOk, unwrapList } from '../../helpers/response';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 1.3 — Convidar equipe interna
 * Diagrama: docs/fluxos/negocio-1.3-convidar-equipe-interna.mmd
 * Especificação: docs/FUNCIONALIDADES-NEGOCIO.md §1.3
 */

test.describe('Fluxo 1.3 — Convidar equipe interna', () => {
  // Tenant recém-criado cai no assistente de configuração (onboardingGuard).
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow tela de invites carrega autenticada', async ({ authPage }) => {
    await smokeRoute(authPage, '/app/users/invites', { ready: 'invitations-page' });
  });

  test('@flow listar invitations autenticado retorna ok', async ({ authApi }) => {
    const res = await authApi.get('/api/invitations');
    expect(res.ok()).toBe(true);
  });

  test('@crud cria invite pela UI e valida via API', async ({ authPage, authApi }) => {
    const inviteEmail = `convidado-${Date.now()}@e2e.test`;

    await authPage.goto('/app/users/invites');
    await authPage.getByTestId('invitations-new-email').fill(inviteEmail);
    // role tem default; submeter direto
    await authPage.getByTestId('invitations-new-submit').click();

    // Aguarda confirmação visual (token-block aparece em dev após criar)
    await expect(authPage.getByTestId('invitations-last-token')).toBeVisible({ timeout: 10_000 });

    // Confirma via API que o invite existe no back
    const res = await authApi.get('/api/invitations');
    expect(res.ok()).toBe(true);
    const body = await res.json();
    const items = body.data?.items ?? body.items ?? body.data ?? body;
    const list = Array.isArray(items) ? items : items.items ?? [];
    expect(list.some((i: { email?: string }) => i.email === inviteEmail)).toBe(true);
  });

  test('@flow aceitar invite via UI com token devolvido em dev', async ({ authApi, browser }) => {
    // 1. Admin cria invite via API; em dev a response devolve o inviteToken
    const inviteEmail = `convidado-aceite-${Date.now()}@e2e.test`;
    const createRes = await authApi.post('/api/invitations', {
      data: { email: inviteEmail, role: 'Manager' },
    });
    expect(createRes.ok()).toBe(true);
    const createBody = await createRes.json();
    const token = createBody.data?.inviteToken ?? createBody.inviteToken;
    expect(token).toBeTruthy();

    // 2. Novo context limpo (sem o cookie de sessão do admin) simula
    // o convidado abrindo o link de aceite no browser dele.
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      baseURL: process.env.FRONT_URL ?? 'http://localhost:4200',
    });
    const page = await ctx.newPage();
    try {
      await page.goto(`/auth/accept-invitation?token=${token}`);
      await page.getByTestId('accept-username').fill('Membro Convidado');
      await page.getByTestId('accept-password').fill('Membro@Senha2026');
      await page.getByTestId('accept-confirm').fill('Membro@Senha2026');
      await page.getByTestId('accept-submit').click();

      // Após aceite, redireciona pra /auth/login?inviteAccepted=1
      // (convidado precisa logar manualmente com a senha que acabou de definir)
      await page.waitForURL(/\/auth\/login.*inviteAccepted/, { timeout: 15_000 });

      // Valida que conseguimos logar com a credencial criada no aceite
      await page.getByTestId('login-email').fill(inviteEmail);
      await page.getByTestId('login-password').fill('Membro@Senha2026');
      await page.getByTestId('login-submit').click();
      await page.waitForURL(/\/app(\/|$)/, { timeout: 15_000 });
    } finally {
      await ctx.close();
    }
  });

  /**
   * E12 (PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §9 ISO-G item 2, Etapa 344;
   * cenário 1.3 CF-04): o e-mail com conta em OUTRA empresa responde como um
   * convite novo, o convite fica pendente na lista e o convidado recebe "Você já
   * tem conta no Recreativo", sem link de aceite. O gestor não descobre a conta.
   */
  test('E12 @flow convite para e-mail com conta em outra empresa aparece como enviado e fica pendente; o convidado recebe "Você já tem conta no Recreativo" sem link (CF-04)', async ({
    authPage,
    authApi,
  }) => {
    const other = await signupCompany();
    const since = Date.now() - 1_000;

    await authPage.goto('/app/users/invites');
    await authPage.getByTestId('invitations-new-email').fill(other.email);
    await authPage.getByTestId('invitations-new-submit').click();
    await expect(snack(authPage, `Convite criado para ${other.email}`)).toBeVisible({ timeout: 15_000 });

    const row = authPage.getByTestId('invitations-list').locator('li').filter({ hasText: other.email });
    await expect(row, 'o convite entra na lista').toHaveCount(1);
    await expect(row).toContainText('Pendente');

    const listed = await authApi.get('/api/invitations');
    await assertOk(listed, 'GET /api/invitations');
    const invitations = await unwrapList<{ email: string; status: string }>(listed);
    expect(
      invitations.find((i) => i.email.toLowerCase() === other.email.toLowerCase())?.status,
      'o convite fica pendente',
    ).toBe('Pending');

    const [mail] = await waitEmails(other.email, ACCOUNT_EXISTS_SUBJECT, since);
    expect(mail!.bodyHtml, 'o e-mail não traz link de aceite').not.toMatch(/href=/i);
    expect(mail!.bodyHtml).not.toContain('accept-invitation');
    const regularInvites = (await emailsTo(other.email, since)).filter((e) => e.subject.startsWith('Convite para o Recreativo'));
    expect(regularInvites, 'nenhum convite com link vai para quem já tem conta').toHaveLength(0);

    // Nada muda na conta que a pessoa já tem.
    const api = await createApiContext();
    try {
      await loginViaApi(api, other.email, other.password);
    } finally {
      await api.dispose();
    }
  });

  /**
   * E12 (§9 ISO-G item 2; cenário 1.3 CE-02): o e-mail de um usuário desta
   * empresa segue recusado com "Este email já está cadastrado no sistema." e
   * nenhum convite nasce.
   */
  test('E12 @flow convite para e-mail de usuário da própria empresa mostra o aviso e não cria convite (CE-02)', async ({
    authPage,
    authApi,
    tenant,
  }) => {
    await authPage.goto('/app/users/invites');
    await authPage.getByTestId('invitations-new-email').fill(tenant.email);
    await authPage.getByTestId('invitations-new-submit').click();
    await expect(snack(authPage, EMAIL_ALREADY_REGISTERED)).toBeVisible({ timeout: 15_000 });
    await expect(
      authPage.getByTestId('invitations-page').locator('li').filter({ hasText: tenant.email }),
      'nenhum convite na lista',
    ).toHaveCount(0);

    const res = await authApi.post('/api/invitations', { data: { email: tenant.email, role: 'Manager' } });
    expect(res.status()).toBe(409);
    expect(await apiErrorCodes(res)).toContain('Invitation.EmailAlreadyRegistered');
    const listed = await authApi.get('/api/invitations');
    await assertOk(listed, 'GET /api/invitations');
    const invitations = await unwrapList<{ email: string }>(listed);
    expect(invitations.some((i) => i.email.toLowerCase() === tenant.email.toLowerCase())).toBe(false);
  });
});

const ACCOUNT_EXISTS_SUBJECT = 'Você já tem conta no Recreativo';
const EMAIL_ALREADY_REGISTERED = 'Este email já está cadastrado no sistema.';
