import { randomBytes } from 'crypto';
import { APIRequestContext } from '@playwright/test';
import { assertOk, readJson } from './response';

/**
 * Endereço próprio da empresa (PLANO-SUBDOMINIO-POR-EMPRESA, Etapas 529 a 531;
 * fluxos 1.10 e 1.11). No e2e o domínio público é o front deste clone
 * (`PublicSite__BaseUrl: FRONT_URL` no `webServer` do back, D16), e o endereço da
 * empresa abre como `http://<endereço>.localhost:<porta do front>/` (o Chromium
 * resolve todo `*.localhost` para o loopback).
 */

const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';

/** Endereço único na base (gravado uma vez por empresa): `<prefixo>-<base36 da hora><hex>`, dentro da forma do `TenantSubdomain`. */
export function uniqueCompanyAddress(prefix = 'e2e'): string {
  return `${prefix}-${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
}

/** `http://<endereço>.localhost:<porta do front><caminho>`: o endereço da empresa no domínio público do e2e. */
export function companySiteUrl(address: string, path = '/'): string {
  const front = new URL(FRONT_URL);
  return `${front.protocol}//${address}.${front.host}${path}`;
}

/** O endereço do sistema (o front do e2e, sem rótulo) com o caminho dado. */
export function systemUrl(path: string): string {
  return `${FRONT_URL.replace(/\/+$/, '')}${path}`;
}

/** A empresa como `GET /api/company` a devolve, no que os specs do endereço leem. */
export interface CompanyAddressView {
  name: string;
  subdomain: string | null;
  leadPageUrl: string | null;
}

export async function apiGetCompanyAddress(api: APIRequestContext): Promise<CompanyAddressView> {
  const res = await api.get('/api/company');
  await assertOk(res, 'GET /api/company');
  return readJson<CompanyAddressView>(res);
}

/** `PUT /api/company/subdomain` (Etapa 529, `Settings.Update`); devolve a resposta crua. */
export function apiTrySetCompanySubdomain(api: APIRequestContext, subdomain: string) {
  return api.put('/api/company/subdomain', { data: { subdomain } });
}

/** Igual ao `apiTrySetCompanySubdomain`, mas lança se o back recusar; devolve a empresa atualizada. */
export async function apiSetCompanySubdomain(api: APIRequestContext, subdomain: string): Promise<CompanyAddressView> {
  const res = await apiTrySetCompanySubdomain(api, subdomain);
  await assertOk(res, 'PUT /api/company/subdomain');
  return readJson<CompanyAddressView>(res);
}
