import type { APIRequestContext } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { smokeRoute } from '../../helpers/smoke';
import {
  apiCreateActivity,
  apiCreateClient,
  apiCompleteOnboarding,
  apiCreatePackage,
  createInBatches,
  CreatedEntity,
} from '../../helpers/api-entities';
import { apiCreateBudget, apiGetBudget } from '../../helpers/api-event-flow';
import { setClientProspectDirect } from '../../helpers/db-helper';
import { assertOk, readJson } from '../../helpers/response';
import { fakeAddress, fakeClient } from '../../helpers/test-data';
import { clickNavSub, markPageLoad, pageWasNotReloaded } from '../../helpers/ui';

/**
 * Fluxo: 5.1 — Montagem do orçamento
 * Diagrama: docs/fluxos/negocio-5.1-montagem-orcamento.mmd
 *
 * E23 e E24 (PLANO-PERFORMANCE §15, PF-M, Etapa 359): o campo "Cliente" busca
 * no servidor (regra 2: cliente depois dos 100 primeiros por nome aparece ao
 * digitar, inativo não aparece, "(parceiro)"/"(prospecto)" seguem no rótulo;
 * busca sem resultado mostra "Nenhum resultado."), e o catálogo de pacotes em
 * cache no front é invalidado pela gravação na própria feature (regra 1).
 */

/** Mais que a primeira página por nome (o `mat-select` antigo pegava 100). */
const CLIENTS_BEFORE_TARGET = 101;

/** POST /api/clients de um parceiro (`isPartner: true`). */
async function apiCreatePartnerClient(api: APIRequestContext, name: string): Promise<CreatedEntity> {
  const fake = fakeClient();
  const res = await api.post('/api/clients', {
    data: {
      type: 'PF',
      name,
      email: fake.email,
      phone: fake.phone,
      document: fake.document,
      address: fakeAddress(),
      isPartner: true,
    },
  });
  await assertOk(res, 'POST /api/clients (parceiro)');
  return readJson<CreatedEntity>(res);
}

/** PUT /api/clients/{id} é submissão completa: relê o cadastro e troca só o status. */
async function apiSetClientInactive(api: APIRequestContext, clientId: string): Promise<void> {
  const get = await api.get(`/api/clients/${clientId}`);
  await assertOk(get, 'GET /api/clients/{id}');
  const c = await readJson<Record<string, unknown>>(get);
  const res = await api.put(`/api/clients/${clientId}`, {
    data: {
      type: c.type,
      name: c.name,
      document: c.document ?? null,
      email: c.email ?? null,
      phone: c.phone ?? null,
      address: c.address ?? null,
      notes: c.notes ?? null,
      status: 'Inactive',
      birthDate: c.birthDate ?? null,
    },
  });
  await assertOk(res, 'PUT /api/clients/{id} (Inactive)');
}

test.describe('Fluxo 5.1 — Montagem do orçamento', () => {
  test('@flow tela de listagem carrega autenticada', async ({ authPage, authApi }) => {
    await apiCompleteOnboarding(authApi);
    await smokeRoute(authPage, '/app/budgets/list', { ready: 'budgets-list-page' });
  });

  test('@flow tela de criação rápida carrega autenticada', async ({ authPage, authApi }) => {
    await apiCompleteOnboarding(authApi);
    await smokeRoute(authPage, '/app/budgets/quick', { ready: 'budget-form-page' });
  });

  test('@crud cria orcamento via API com items + valida total/status Draft', async ({ authApi }) => {
    const cliente = await apiCreateClient(authApi);
    const atividade = await apiCreateActivity(authApi);
    const orcamento = await apiCreateBudget(authApi, {
      clientId: cliente.id,
      activityIds: [atividade.id],
    });
    expect(orcamento.id).toBeTruthy();

    const fetched = (await apiGetBudget(authApi, orcamento.id)) as {
      id: string;
      status: string;
      items?: Array<{ activityId: string; quantity: number }>;
      total?: number;
    };
    expect(fetched.status).toBe('Draft');
    expect(fetched.items?.length).toBeGreaterThanOrEqual(1);
    expect(fetched.total ?? 0).toBeGreaterThan(0);
  });

  test('@crud orcamento aparece na listagem com status Draft', async ({ authApi }) => {
    const cliente = await apiCreateClient(authApi);
    const atividade = await apiCreateActivity(authApi);
    const orcamento = await apiCreateBudget(authApi, {
      clientId: cliente.id,
      activityIds: [atividade.id],
    });

    const listRes = await authApi.get('/api/budgets');
    expect(listRes.ok()).toBe(true);
    const body = await listRes.json();
    const items = body.data?.items ?? body.items ?? body.data ?? body;
    const arr = Array.isArray(items) ? items : items.items ?? [];
    const found = arr.find((b: { id: string }) => b.id === orcamento.id);
    expect(found, 'novo orcamento deve aparecer na lista').toBeTruthy();
    expect(found.status).toBe('Draft');
  });

  test('E23 @flow o campo "Cliente" busca no servidor: acha quem fica depois dos 100 primeiros, esconde o inativo, mantém "(parceiro)" e "(prospecto)" e avisa "Nenhum resultado."', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(240_000);
    await apiCompleteOnboarding(authApi);
    // "Cliente <hex>" (fakeClient) vem antes de "Zuleica ..." por nome.
    await createInBatches(CLIENTS_BEFORE_TARGET, () => apiCreateClient(authApi));
    const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const target = await apiCreateClient(authApi, { name: `Zuleica Alvo ${tag}` });
    const partner = await apiCreatePartnerClient(authApi, `Zuleica Salao ${tag}`);
    const prospect = await apiCreateClient(authApi, { name: `Zuleica Prospecta ${tag}` });
    setClientProspectDirect(prospect.id);
    const inactive = await apiCreateClient(authApi, { name: `Zuleica Inativa ${tag}` });
    await apiSetClientInactive(authApi, inactive.id);

    // Pré-condição: o alvo não está entre os 100 primeiros por nome.
    const firstPage = await authApi.get('/api/clients?sortBy=Name&page=1&pageSize=100');
    await assertOk(firstPage, 'GET /api/clients (100 primeiros)');
    const firstIds = (await readJson<{ items: Array<{ id: string }> }>(firstPage)).items.map((c) => c.id);
    expect(firstIds, 'o alvo fica depois dos 100 primeiros').not.toContain(target.id);

    await authPage.goto('/app/budgets/quick');
    await expect(authPage.getByTestId('budget-form-page')).toBeVisible({ timeout: 30_000 });
    const field = authPage.getByTestId('budget-form-clientId');

    // CE: busca sem resultado.
    await field.fill(`sem-cliente-${tag}`);
    await expect(authPage.getByTestId('budget-form-clientId-empty')).toHaveText('Nenhum resultado.', {
      timeout: 30_000,
    });

    // Parte do nome: a busca vai ao servidor e traz o alvo.
    const search = authPage.waitForResponse(
      (r) => /\/api\/clients\?/.test(r.url()) && r.url().includes(`search=${tag}`) && r.request().method() === 'GET',
    );
    await field.fill(tag);
    expect((await search).ok(), 'GET /api/clients com a busca').toBe(true);
    const targetOption = authPage.getByTestId(`budget-form-clientId-option-${target.id}`);
    await expect(targetOption).toBeVisible({ timeout: 30_000 });
    await expect(targetOption).toHaveText(`Zuleica Alvo ${tag}`);
    await expect(authPage.getByTestId(`budget-form-clientId-option-${partner.id}`)).toHaveText(
      `Zuleica Salao ${tag} (parceiro)`,
    );
    await expect(authPage.getByTestId(`budget-form-clientId-option-${prospect.id}`)).toHaveText(
      `Zuleica Prospecta ${tag} (prospecto)`,
    );
    await expect(
      authPage.getByTestId(`budget-form-clientId-option-${inactive.id}`),
      'inativo não aparece',
    ).toHaveCount(0);

    await targetOption.click();
    await expect(field).toHaveValue(`Zuleica Alvo ${tag}`);
    await expect(authPage.getByTestId('budget-form-clientId-unchosen')).toHaveCount(0);
  });

  test('E24 @flow pacote cadastrado na mesma sessão aparece em "Pacote" do orçamento novo, sem esperar o cache de 5 min', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const activity = await apiCreateActivity(authApi);
    const existing = await apiCreatePackage(authApi, { activityIds: [activity.id] });

    // Primeira abertura do orçamento: o catálogo de pacotes entra no cache do front.
    await authPage.goto('/app/budgets/quick');
    await expect(authPage.getByTestId('budget-form-page')).toBeVisible({ timeout: 30_000 });
    await markPageLoad(authPage);
    await authPage.getByTestId('budget-form-packageId').click();
    await expect(authPage.getByTestId(`budget-form-package-option-${existing.id}`)).toBeVisible({ timeout: 30_000 });
    await authPage.keyboard.press('Escape');

    // Cadastro do pacote pela tela, sem recarregar a página.
    await clickNavSub(authPage, 'Catálogo', '/app/packages/list');
    await expect(authPage.getByTestId('packages-list-page')).toBeVisible({ timeout: 30_000 });
    await authPage.getByTestId('packages-new').click();
    await expect(authPage.getByTestId('package-form-page')).toBeVisible({ timeout: 30_000 });
    const name = `Pacote Novo E2E ${Date.now()}`;
    await authPage.getByTestId('package-form-name').fill(name);
    // O formulário nasce em "Rascunho", e o "Pacote" do orçamento só oferece ativos.
    await authPage.getByTestId('package-form-status').click();
    await authPage.getByRole('option', { name: 'Ativo', exact: true }).click();
    await authPage.getByTestId('package-form-collaborators').fill('2');
    await authPage.getByTestId('package-form-minChildren').fill('5');
    await authPage.getByTestId('package-form-maxChildren').fill('30');
    await expect(authPage.getByTestId('package-form-add-activity')).toBeEnabled({ timeout: 10_000 });
    await authPage.getByTestId('package-form-add-activity').click();
    await authPage.getByTestId('package-form-activity-0').click();
    await authPage.locator('mat-option').first().click();
    await authPage.getByTestId('package-form-quantity-0').fill('1');
    await authPage.getByTestId('package-form-discount').fill('0');
    const created = authPage.waitForResponse(
      (r) => /\/api\/packages$/.test(r.url()) && r.request().method() === 'POST',
    );
    await authPage.getByTestId('package-form-save').click();
    const createdRes = await created;
    expect(createdRes.ok(), `POST /api/packages respondeu ${createdRes.status()}`).toBe(true);
    const newPackageId = ((await createdRes.json()) as { data: { id: string } }).data.id;
    await authPage.waitForURL(/\/app\/packages\/list(\?|$)/, { timeout: 30_000 });

    // Orçamento novo em seguida: o "Pacote" já oferece o pacote cadastrado.
    await clickNavSub(authPage, 'Orçamentos', '/app/budgets/quick');
    await expect(authPage.getByTestId('budget-form-page')).toBeVisible({ timeout: 30_000 });
    await authPage.getByTestId('budget-form-packageId').click();
    await expect(authPage.getByTestId(`budget-form-package-option-${newPackageId}`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(authPage.getByTestId(`budget-form-package-option-${newPackageId}`)).toContainText(name);
    await expect(authPage.getByTestId(`budget-form-package-option-${existing.id}`)).toBeVisible();
    expect(await pageWasNotReloaded(authPage), 'tudo na mesma carga da página').toBe(true);
  });
});
