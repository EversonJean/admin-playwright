import type { Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import {
  apiGetCompanyAddress,
  apiSetCompanySubdomain,
  apiTrySetCompanySubdomain,
  companySiteUrl,
  systemUrl,
  uniqueCompanyAddress,
} from '../../helpers/company-address';
import { enableFeatureFlagDirect, tenantRowCountDirect } from '../../helpers/db-helper';
import { apiErrorCodes, unwrapList } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 1.10 — Endereço próprio da empresa
 * Diagrama: docs/fluxos/negocio-1.10-endereco-proprio-da-empresa.mmd
 * Cenário: docs/cenarios-de-teste/1-onboarding/1.10-endereco-proprio-da-empresa.md
 * (CF-01 a CF-04, CE-03, CE-05, CE-07, CE-08, CE-10)
 *
 * PLANO-SUBDOMINIO-POR-EMPRESA (registro e2e E1, E2, E3 e E17):
 * - §3 (SD-A): o gestor aceita a sugestão do nome, confirma e a seção fica só
 *   leitura com o link e "Copiar link" (D5: gravado uma vez); o endereço de outra
 *   empresa é recusado com `Tenant.SubdomainTaken` e o campo continua editável;
 *   sem `settings.update` a seção só mostra o texto, e a gravação direta é 403;
 * - §4 (SD-B): a raiz do endereço abre a página de pedido da empresa, e o pedido
 *   entra só nos Leads dela (regra 4); endereço sem empresa dá "Página não
 *   encontrada" e empresa sem Leads diz que não recebe solicitações (regra 6);
 *   `/auth/login` e `/app` no domínio público vão ao endereço do sistema, no mesmo
 *   caminho e query, inclusive em `www.` e em dois níveis (regra 5, D12).
 *
 * No e2e o domínio público e o endereço do sistema são o mesmo
 * `localhost:<porta do front>` (`PublicSite__BaseUrl: FRONT_URL`, D16).
 */

const TAKEN_MESSAGE = 'Esse endereço já está em uso por outra empresa. Escolha outro.';
const NO_PERMISSION_TEXT = 'Peça a quem administra a empresa para escolher o endereço.';

/** Configurações → Empresa com a seção do endereço carregada. */
async function openCompanySubdomain(page: Page): Promise<void> {
  await page.goto('/app/settings/company');
  await expect(page.getByTestId('company-page')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('company-subdomain')).toBeVisible({ timeout: 30_000 });
}

/** "Salvar endereço" + confirmar; devolve o status do `PUT /api/company/subdomain`. */
async function saveAddress(page: Page, expectedConfirmation?: string): Promise<number> {
  await page.getByTestId('company-subdomain-save').click();
  if (expectedConfirmation) await expect(page.getByTestId('confirm-message')).toHaveText(expectedConfirmation);
  const put = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().endsWith('/api/company/subdomain'),
  );
  await page.getByTestId('confirm-ok').click();
  const status = (await put).status();
  await expect(page.getByTestId('confirm-ok')).toHaveCount(0);
  return status;
}

/**
 * Abre `from` e devolve a URL da navegação de documento seguinte que sai do host
 * de `from`: o `platformHostGuard` troca de origem por `location.assign`, e o
 * guard de sessão do endereço do sistema reescreve a URL logo depois (sem sessão,
 * vai à tela de entrar), então quem diz para onde o guard mandou é o pedido.
 */
async function systemRedirectOf(page: Page, from: string): Promise<string> {
  const fromHost = new URL(from).host;
  const navigation = page.waitForRequest(
    (r) => r.isNavigationRequest() && r.frame() === page.mainFrame() && new URL(r.url()).host !== fromHost,
    { timeout: 30_000 },
  );
  await page.goto(from, { waitUntil: 'commit' });
  const target = (await navigation).url();
  // A página assenta no host de destino antes da próxima navegação: um `goto` no
  // meio do carregamento disparado pelo `location.assign` não chega a confirmar.
  const targetHost = new URL(target).host;
  await page.waitForURL((url) => url.host === targetHost, { waitUntil: 'load', timeout: 30_000 });
  return target;
}

test.describe('Fluxo 1.10 — Endereço próprio da empresa', () => {
  test.describe.configure({ timeout: 180_000 });

  test('E1 @crud the manager accepts the suggestion, confirms and then sees the read-only link with "Copiar link"; back on the screen it stays read-only (1.10 CF-01, CF-02)', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    await apiCompleteOnboarding(authApi);
    const frontHost = new URL(systemUrl('/')).host;
    // A sugestão é o nome fantasia em minúsculas, sem acento e com hífen no lugar do espaço.
    const suggestion = tenant.companyName.toLowerCase().replace(/\s+/g, '-');
    expect(suggestion).toBe(tenant.subdomain);
    const expectedLink = companySiteUrl(suggestion, '').replace(/\/$/, '');

    // CF-01 passos 1 e 2 — o campo vem com a sugestão, o sufixo e a prévia.
    await openCompanySubdomain(authPage);
    const input = authPage.getByTestId('company-subdomain-input');
    await expect(input).toHaveValue(suggestion);
    await expect(authPage.getByTestId('company-subdomain-form')).toContainText(`.${frontHost}`);
    await expect(authPage.getByTestId('company-subdomain-preview')).toHaveText(`${suggestion}.${frontHost}`);

    // CF-01 passos 3 e 4 — a confirmação com o endereço completo; depois, só leitura.
    const status = await saveAddress(
      authPage,
      `Depois de salvo, o endereço não pode ser trocado. Salvar ${suggestion}.${frontHost}?`,
    );
    expect(status, 'PUT /api/company/subdomain').toBe(200);
    await expect(authPage.getByTestId('company-subdomain-readonly')).toBeVisible();
    await expect(authPage.getByTestId('company-subdomain-link')).toHaveText(expectedLink);
    await expect(authPage.getByTestId('company-subdomain-input')).toHaveCount(0);
    await expect(authPage.getByTestId('company-subdomain-save')).toHaveCount(0);

    // CF-01 passo 5 — "Copiar link" mostra "Link copiado." e copia o mesmo link da tela.
    await authPage.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(systemUrl('/')).origin,
    });
    await authPage.getByTestId('company-subdomain-copy').click();
    await expect(snack(authPage, 'Link copiado.')).toBeVisible();
    expect(await authPage.evaluate(() => navigator.clipboard.readText())).toBe(expectedLink);

    // O back gravou o endereço normalizado, e o link da página de pedido é o da tela.
    const company = await apiGetCompanyAddress(authApi);
    expect(company.subdomain).toBe(suggestion);
    expect(company.leadPageUrl).toBe(expectedLink);

    // CF-02 — de volta à tela (F5): só leitura, sem campo e sem "Salvar endereço".
    await authPage.reload();
    await expect(authPage.getByTestId('company-subdomain-readonly')).toBeVisible({ timeout: 30_000 });
    await expect(authPage.getByTestId('company-subdomain-link')).toHaveText(expectedLink);
    await expect(authPage.getByTestId('company-subdomain-copy')).toBeVisible();
    await expect(authPage.getByTestId('company-subdomain-input')).toHaveCount(0);
    await expect(authPage.getByTestId('company-subdomain-save')).toHaveCount(0);
  });

  test('E2 @flow the address of another company is refused and the field stays editable; the user without settings.update only sees the text, gets 403 on the direct save and later sees the read-only link (1.10 CE-03, CE-05)', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    await apiCompleteOnboarding(authApi);

    // Outra empresa, com o endereço já gravado.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    const otherAddress = uniqueCompanyAddress('outra');
    const manager = await loginAsRole(tenant.tenantId, 'Manager');
    const managerPage = await openSessionPage(browser, manager.tokens);
    try {
      await apiSetCompanySubdomain(otherApi, otherAddress);

      // CE-05 — o Gestor (sem settings.update) vê só o texto, sem campo e sem botão.
      await openCompanySubdomain(managerPage.page);
      await expect(managerPage.page.getByTestId('company-subdomain-no-permission')).toHaveText(NO_PERMISSION_TEXT);
      await expect(managerPage.page.getByTestId('company-subdomain-input')).toHaveCount(0);
      await expect(managerPage.page.getByTestId('company-subdomain-save')).toHaveCount(0);

      // CE-05 — a gravação direta é recusada (403) e nada muda.
      const direct = await apiTrySetCompanySubdomain(manager.api, uniqueCompanyAddress('gestor'));
      expect(direct.status(), 'PUT /api/company/subdomain sem settings.update').toBe(403);
      expect((await apiGetCompanyAddress(authApi)).subdomain, 'o Gestor não grava').toBeNull();

      // CE-03 passos 1 e 2 — o endereço da outra empresa: a mensagem abaixo do campo, que continua editável.
      await openCompanySubdomain(authPage);
      const input = authPage.getByTestId('company-subdomain-input');
      await input.fill(otherAddress);
      expect(await saveAddress(authPage), 'endereço em uso por outra empresa').toBe(409);
      await expect(authPage.getByTestId('company-subdomain-error')).toHaveText(TAKEN_MESSAGE);
      await expect(input).toBeEditable();
      await expect(authPage.getByTestId('company-subdomain-readonly')).toHaveCount(0);
      const taken = await apiTrySetCompanySubdomain(authApi, otherAddress);
      expect(taken.status()).toBe(409);
      expect(await apiErrorCodes(taken)).toContain('Tenant.SubdomainTaken');

      // CE-03 passo 3 — outro endereço livre grava e a seção fica só leitura.
      const ownAddress = uniqueCompanyAddress('propria');
      await input.fill(ownAddress);
      expect(await saveAddress(authPage), 'endereço livre').toBe(200);
      await expect(authPage.getByTestId('company-subdomain-link')).toHaveText(companySiteUrl(ownAddress, ''));
      expect((await apiGetCompanyAddress(authApi)).subdomain).toBe(ownAddress);

      // CE-03 — o endereço da outra empresa continua o mesmo, e ela não vê o desta.
      expect((await apiGetCompanyAddress(otherApi)).subdomain).toBe(otherAddress);

      // CE-05 — depois que o dono salvou, o Gestor vê o link só leitura, com "Copiar link".
      await openCompanySubdomain(managerPage.page);
      await expect(managerPage.page.getByTestId('company-subdomain-link')).toHaveText(companySiteUrl(ownAddress, ''));
      await expect(managerPage.page.getByTestId('company-subdomain-copy')).toBeVisible();
      await expect(managerPage.page.getByTestId('company-subdomain-no-permission')).toHaveCount(0);
    } finally {
      await managerPage.context.close();
      await manager.api.dispose();
      await otherApi.dispose();
    }
  });

  test('E3 @flow the client opens the root of the company address, sends the request and the lead shows up only for that company; an address without company and a company without Leads show the refusal (1.10 CF-03, CE-07, CE-08)', async ({
    authApi,
    browser,
    tenant,
  }) => {
    // O add-on antes de qualquer leitura da empresa (cache de entitlements de 60 s, `tests/CLAUDE.md`).
    enableFeatureFlagDirect(tenant.tenantId, 'feature_leads');
    const address = uniqueCompanyAddress('festas');
    const company = await apiSetCompanySubdomain(authApi, address);

    // A empresa sem o módulo de Leads, também com endereço.
    const noLeads = await signupNewTenant();
    const noLeadsApi = await createBearerApiContext(noLeads.accessToken);
    const noLeadsAddress = uniqueCompanyAddress('semleads');
    // O navegador do cliente: contexto novo, sem sessão.
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    try {
      const noLeadsCompany = await apiSetCompanySubdomain(noLeadsApi, noLeadsAddress);

      // CF-03 — a raiz abre direto o formulário com o nome da empresa; o pedido é recebido.
      const leadName = `Pedido pelo endereco ${Date.now().toString(36)}`;
      await page.goto(companySiteUrl(address));
      const form = page.getByTestId('public-lead-form-card');
      await expect(form).toBeVisible({ timeout: 30_000 });
      await expect(form.locator('h1')).toHaveText(company.name);
      await page.getByTestId('public-lead-name').fill(leadName);
      await page.getByTestId('public-lead-phone').fill('41999887744');
      await page.getByTestId('public-lead-children').fill('15');
      const submit = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().includes(`/api/public/leads/by-slug/${address}`),
      );
      await page.getByTestId('public-lead-submit').click();
      expect((await submit).status(), 'envio do pedido pela raiz do endereço').toBeLessThan(300);
      await expect(page.getByTestId('public-lead-submitted')).toContainText('Solicitação recebida!');

      // O pedido entra nos Leads desta empresa, e só nela.
      const leads = await unwrapList<{ name: string }>(await authApi.get('/api/leads'));
      expect(leads.map((l) => l.name), 'o pedido nos Leads da empresa do endereço').toContain(leadName);
      expect(tenantRowCountDirect(noLeads.tenantId, 'Leads'), 'nenhum lead na outra empresa').toBe(0);

      // CE-07 — endereço que nenhuma empresa usa: "Página não encontrada", sem formulário.
      await page.goto(companySiteUrl(uniqueCompanyAddress('ninguem-usa')));
      const invalid = page.getByTestId('public-lead-invalid');
      await expect(invalid).toBeVisible({ timeout: 30_000 });
      await expect(invalid.locator('h2')).toHaveText('Página não encontrada');
      await expect(invalid).toContainText('Verifique se o link está correto.');
      await expect(page.getByTestId('public-lead-form-card')).toHaveCount(0);

      // CE-08 — empresa sem o módulo de Leads: não está recebendo solicitações, sem formulário.
      await page.goto(companySiteUrl(noLeadsAddress));
      const notAccepting = page.getByTestId('public-lead-not-accepting');
      await expect(notAccepting).toBeVisible({ timeout: 30_000 });
      await expect(notAccepting.locator('h2')).toHaveText(
        `${noLeadsCompany.name} não está recebendo solicitações no momento`,
      );
      await expect(notAccepting).toContainText(
        'Tente entrar em contato pelos canais habituais (WhatsApp, telefone ou redes sociais).',
      );
      await expect(page.getByTestId('public-lead-form-card')).toHaveCount(0);
    } finally {
      await page.context().close();
      await noLeadsApi.dispose();
    }
  });

  test('E17 @flow /auth/login and /app opened on the company address, on www. and on two levels go to the system address with the same path and query (1.10 CF-04, CE-10)', async ({
    browser,
  }) => {
    const address = uniqueCompanyAddress('sistema');
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    try {
      // CF-04 — no endereço da empresa, a tela de entrar e o painel vão ao endereço do sistema.
      expect(await systemRedirectOf(page, companySiteUrl(address, '/auth/login'))).toBe(systemUrl('/auth/login'));
      // Sem sessão, a tela de entrar aparece ali, no endereço do sistema.
      await expect(page.getByTestId('login-email')).toBeVisible({ timeout: 30_000 });
      expect(new URL(page.url()).host).toBe(new URL(systemUrl('/')).host);

      expect(await systemRedirectOf(page, companySiteUrl(address, '/app/leads?x=1'))).toBe(
        systemUrl('/app/leads?x=1'),
      );

      // CE-10 — `www.` e dois níveis não são empresa: nenhuma página de empresa, a
      // raiz vai ao endereço do sistema (o `/app`, que sem sessão pede para entrar),
      // e as telas do sistema mantêm caminho e query.
      for (const label of ['www', `a.${address}`]) {
        const target = new URL(await systemRedirectOf(page, companySiteUrl(label)));
        expect(target.origin, `raiz de ${label}`).toBe(new URL(systemUrl('/')).origin);
        await expect(page.getByTestId('login-email')).toBeVisible({ timeout: 30_000 });
        expect(new URL(page.url()).host).toBe(new URL(systemUrl('/')).host);
        await expect(page.getByTestId('public-lead')).toHaveCount(0);
      }
      expect(await systemRedirectOf(page, companySiteUrl('www', '/auth/login?y=2'))).toBe(
        systemUrl('/auth/login?y=2'),
      );
      expect(await systemRedirectOf(page, companySiteUrl(`a.${address}`, '/app/budgets?z=3'))).toBe(
        systemUrl('/app/budgets?z=3'),
      );
    } finally {
      await context.close();
    }
  });
});
