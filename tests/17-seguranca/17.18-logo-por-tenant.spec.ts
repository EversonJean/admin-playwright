import type { APIRequestContext } from '@playwright/test';

import { twoTenantsTest as test, expect } from '../../fixtures/two-tenants.fixture';
import { addSessionToContext, createApiContext } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiSetCompanyLogo } from '../../helpers/api-entities';
import { pngBytes } from '../../helpers/binary-files';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';

/**
 * Fluxo: 17.18 — Logo da empresa por rota própria e isolado por empresa
 * Diagrama: docs/fluxos/negocio-17.18-logo-por-tenant.mmd
 *
 * E29: o logo deixa de viajar em base64 dentro do `/api/auth/me` (o campo
 * `logoUrl` vira `"/api/company/logo"` ou `null`); a barra lateral o baixa pela
 * rota própria; `GET /api/company/logo` responde pela empresa do token, com
 * `ETag` forte e 304 no `If-None-Match`, 404 `Company.LogoNotFound` sem logo e
 * 401 sem sessão. Com o token da empresa B, nunca o logo de A.
 */

const LOGO_PATH = '/api/company/logo';

async function apiMe(api: APIRequestContext): Promise<{ raw: string; logoUrl: string | null }> {
  const res = await api.get('/api/auth/me');
  await assertOk(res, 'GET /api/auth/me');
  const raw = await res.text();
  const body = JSON.parse(raw) as { data?: { logoUrl?: string | null } };
  return { raw, logoUrl: body.data?.logoUrl ?? null };
}

async function apiLogo(api: APIRequestContext): Promise<{ status: number; bytes: Buffer; etag: string | undefined }> {
  const res = await api.get(LOGO_PATH);
  return { status: res.status(), bytes: res.ok() ? await res.body() : Buffer.alloc(0), etag: res.headers()['etag'] };
}

test.describe('Fluxo 17.18 — Logo da empresa por rota própria e isolado por empresa', () => {
  test('E29 @flow a barra lateral mostra o logo pela rota própria; o token de B recebe 404 ou o logo de B, nunca o de A; o /me não traz a imagem', async ({
    apiA,
    apiB,
    tenantA,
    page,
  }) => {
    test.setTimeout(180_000);
    const logoA = pngBytes({ width: 32, height: 16 });
    const logoB = pngBytes({ width: 24, height: 24 });
    expect(logoA.equals(logoB), 'pré-condição: logos diferentes').toBe(false);

    await apiCompleteOnboarding(apiA);
    await apiSetCompanyLogo(apiA, logoA);

    // O /me aponta a rota e não carrega mais a imagem.
    const meA = await apiMe(apiA);
    expect(meA.logoUrl).toBe(LOGO_PATH);
    expect(meA.raw, 'o /me sem data-URL').not.toContain('data:image');
    expect(meA.raw, 'o /me sem o base64 do logo').not.toContain(logoA.toString('base64').slice(0, 40));

    // A rota devolve os bytes do logo de A, com ETag forte e 304 na revalidação.
    const ownA = await apiLogo(apiA);
    expect(ownA.status).toBe(200);
    expect(ownA.bytes.equals(logoA), 'A recebe o próprio logo').toBe(true);
    expect(ownA.etag, 'ETag forte').toMatch(/^"[^"]+"$/);
    const revalidate = await apiA.get(LOGO_PATH, { headers: { 'If-None-Match': ownA.etag! } });
    expect(revalidate.status(), 'If-None-Match igual').toBe(304);

    // Sem sessão: 401.
    const anonymous = await createApiContext();
    try {
      expect((await anonymous.get(LOGO_PATH)).status()).toBe(401);
    } finally {
      await anonymous.dispose();
    }

    // B sem logo: 404 com o código do plano, nunca o logo de A.
    const meB = await apiMe(apiB);
    expect(meB.logoUrl, 'B sem logo').toBeNull();
    const noLogoB = await apiB.get(LOGO_PATH);
    expect(noLogoB.status()).toBe(404);
    expect(await apiErrorCodes(noLogoB)).toContain('Company.LogoNotFound');

    // B com o próprio logo: recebe o de B; A continua recebendo o de A.
    await apiSetCompanyLogo(apiB, logoB);
    const ownB = await apiLogo(apiB);
    expect(ownB.status).toBe(200);
    expect(ownB.bytes.equals(logoB), 'B recebe o próprio logo').toBe(true);
    expect(ownB.bytes.equals(logoA), 'B nunca recebe o logo de A').toBe(false);
    expect(ownB.etag, 'ETag de B difere do de A').not.toBe(ownA.etag);
    const crossEtag = await apiB.get(LOGO_PATH, { headers: { 'If-None-Match': ownA.etag! } });
    expect(crossEtag.status(), 'o ETag de A não vale para B').toBe(200);
    expect((await crossEtag.body()).equals(logoB)).toBe(true);
    expect((await apiLogo(apiA)).bytes.equals(logoA), 'A segue com o próprio logo').toBe(true);

    // A tela de A: a barra lateral baixa o logo pela rota e o mostra.
    const logoRequest = page.waitForResponse(
      (r) => new URL(r.url()).pathname === LOGO_PATH && r.request().method() === 'GET',
    );
    await addSessionToContext(page.context(), tenantA.refreshToken);
    await page.goto('/app/home');
    const logoResponse = await logoRequest;
    expect(logoResponse.status()).toBe(200);
    expect((await logoResponse.body()).equals(logoA), 'a tela de A baixa o logo de A').toBe(true);
    const sidebarLogo = page.getByTestId('tenant-logo');
    await expect(sidebarLogo).toBeVisible({ timeout: 30_000 });
    await expect(sidebarLogo).toHaveAttribute('src', /^blob:/);
    await expect(page.getByTestId('tenant-logo-placeholder')).toHaveCount(0);

    // Regra 1: o `GET /api/company` (edição do cadastro) segue com o data-URL.
    const companyRes = await apiA.get('/api/company');
    await assertOk(companyRes, 'GET /api/company');
    const company = await readJson<{ logoUrl?: string | null }>(companyRes);
    expect(company.logoUrl ?? '', 'a edição do cadastro segue com o data-URL').toMatch(/^data:image\/png;base64,/);
  });
});
