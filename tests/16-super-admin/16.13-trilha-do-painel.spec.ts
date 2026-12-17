import { APIRequestContext, Locator, Page } from '@playwright/test';

import { superAdminTest as test, expect } from '../../fixtures/super-admin.fixture';
import { createBearerApiContext } from '../../helpers/api-client';
import { apiSetCompanyDocument } from '../../helpers/api-entities';
import { STEP_UP_HEADER } from '../../helpers/external-calendar';
import {
  answerPanelStepUp,
  createEnrolledOperator,
  EnrolledOperator,
  loginOperatorPanelViaUi,
  loginOperatorViaApi,
  newPanelContext,
  superAdminStepUp,
  SUPER_ADMIN_URL,
} from '../../helpers/platform-operators';
import {
  apiPlatformTrail,
  getPlatformTrail,
  saoPauloLocalInput,
  signupCompany,
  TrailEntry,
  TrailKind,
} from '../../helpers/platform-panel';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { PLATFORM_AUTH_BASE } from '../../helpers/super-admin-session';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 16.13 — Confirmação de segurança e trilha do painel (Super Admin)
 * Diagrama: docs/fluxos/negocio-16.13-trilha-do-painel.mmd
 *
 * PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN §5 (ISO-C, Etapa 340). Registro e2e:
 * E5 (suspender e emitir cobrança pedem senha e código; a ação entra na trilha;
 * CF-01, CE-01), E21 (filtros da trilha, empresa B sem linha da A, a leitura
 * também entra, o dono de empresa não abre; CF-02, CE-05, CE-07, CE-08) e E22
 * (add-on e "Devolver acesso" da IA pedem o motivo de 8 a 500 antes da
 * confirmação e viram "Registro de negócio"; CF-03, CE-04).
 *
 * A tela do painel é sempre a de um operador criado pelo teste (uma sessão por
 * operador: o semeado ficaria fora da sessão que os outros specs dividem). O
 * Super Admin semeado só prepara pela API.
 */

const REASON_RULE = 'Informe o motivo (8 a 500 caracteres).';
const PLATFORM_AI_FEATURE = 'platform.setup_interview';
const PLATFORM_AI_LABEL = 'Entrevista de configuração';

const KIND_LABEL: Record<TrailKind, string> = {
  Read: 'Leitura',
  Mutation: 'Ação pedida',
  MutationResult: 'Resultado da ação',
  Manual: 'Registro de negócio',
};

interface TenantAddonState {
  addonId: string;
  name: string;
  isActiveForTenant: boolean;
  addonStatus: string;
}

function trailRows(page: Page): Locator {
  return page.locator('[data-testid^="audit-log-row-"]');
}

/** "Operador" é uma lista pelo nome (revisão pós-entrega da Etapa 346): escolhe o operador nela. */
async function filterByOperator(page: Page, operator: EnrolledOperator): Promise<void> {
  const select = page.getByTestId('audit-log-filter-operator');
  await select.click();
  await page.getByTestId(`audit-log-filter-operator-option-${operator.id}`).click();
  await expect(select).toContainText(operator.name);
}

async function openTenantDetail(page: Page, tenantId: string, name: string): Promise<void> {
  await page.goto(`${SUPER_ADMIN_URL}/super-admin/tenants/${tenantId}`);
  await expect(page.getByTestId('tenant-detail-name')).toHaveText(name, { timeout: 30_000 });
}

/** Suspender pela ficha: motivo, "Confirmação de segurança" e o aviso. */
async function suspendViaUi(page: Page, operator: EnrolledOperator, companyName: string): Promise<void> {
  await page.getByTestId('tenant-suspend').click();
  await page.getByTestId('suspend-reason-input').fill('Suspensão E2E: inadimplência combinada com o dono');
  await page.getByTestId('suspend-confirm').click();
  await expect(page.getByTestId('step-up-message')).toContainText(`Para suspender "${companyName}"`);
  await expect(page.getByTestId('step-up-trust-device'), 'sem "confiar neste dispositivo"').toHaveCount(0);
  const stepUp = await answerPanelStepUp(page, operator);
  expect(stepUp.ok(), 'confirmação de segurança da suspensão').toBe(true);
  await expect(snack(page, 'Empresa suspensa.')).toBeVisible({ timeout: 30_000 });
}

async function tenantStatus(api: APIRequestContext, tenantId: string): Promise<string> {
  const res = await api.get(`/api/super-admin/tenants/${tenantId}`);
  await assertOk(res, 'GET /api/super-admin/tenants/{id}');
  return (await readJson<{ status: string }>(res)).status;
}

/** As linhas de uma ação do operador numa empresa, conferidas por tipo. */
async function expectActionInTrail(
  api: APIRequestContext,
  input: { operator: EnrolledOperator; tenantId: string; companyName: string; action: string; kinds: TrailKind[] },
): Promise<TrailEntry[]> {
  const rows = (
    await apiPlatformTrail(api, { operatorUserId: input.operator.id, tenantId: input.tenantId, action: input.action })
  ).filter((r) => r.action === input.action);
  expect(rows.map((r) => r.kind).sort(), `linhas de ${input.action}`).toEqual([...input.kinds].sort());
  for (const row of rows) {
    expect(row.operatorUserId).toBe(input.operator.id);
    expect(row.operatorName).toBe(input.operator.name);
    expect(row.targetTenantId).toBe(input.tenantId);
    expect(row.targetTenantName).toBe(input.companyName);
  }
  const result = rows.find((r) => r.kind === 'MutationResult');
  if (result) {
    expect(result.statusCode, `status de ${input.action} (sucesso 2xx)`).toBeGreaterThanOrEqual(200);
    expect(result.statusCode, `status de ${input.action} (sucesso 2xx)`).toBeLessThan(300);
  }
  return rows;
}

test.describe('Fluxo 16.13 — Confirmação de segurança e trilha do painel (Super Admin)', () => {
  test('E5 @flow suspender a empresa e emitir a cobrança pedem senha e código do app, e cada ação entra na "Trilha do painel" (CF-01, CE-01)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(360_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const company = await signupCompany();
    const ownerApi = await createBearerApiContext(company.accessToken);
    try {
      await apiSetCompanyDocument(ownerApi);
    } finally {
      await ownerApi.dispose();
    }

    // CE-01: sem a confirmação, o pedido é recusado e a empresa não muda.
    const noStepUp = await superAdminApi.post(`/api/super-admin/tenants/${company.tenantId}/suspend`, {
      data: { reason: 'Suspensão E2E sem a confirmação' },
    });
    expect(noStepUp.status(), 'suspender sem a confirmação').toBe(403);
    expect(await apiErrorCodes(noStepUp)).toContain('Auth.StepUpRequired');
    const noInvoice = await superAdminApi.post(`/api/super-admin/tenants/${company.tenantId}/invoices`, {
      data: { amount: 99.9, dueDate: new Date(Date.now() + 7 * 86_400_000).toISOString(), paymentMethod: 'Pix' },
    });
    expect(noInvoice.status(), 'emitir cobrança sem a confirmação').toBe(403);
    expect(await apiErrorCodes(noInvoice)).toContain('Auth.StepUpRequired');
    expect(await tenantStatus(superAdminApi, company.tenantId)).not.toBe('Suspended');

    // A confirmação pede senha E código: só a senha não emite o token.
    const operatorSession = await loginOperatorViaApi(operator);
    const operatorApi = await createBearerApiContext(operatorSession.accessToken);
    try {
      const passwordOnly = await operatorApi.post(`${PLATFORM_AUTH_BASE}/step-up`, {
        data: { password: operator.password, action: 'tenant.suspend', mfaCode: null, backupCode: null },
      });
      expect(passwordOnly.ok(), 'confirmação só com a senha').toBe(false);
    } finally {
      await operatorApi.dispose();
    }

    const context = await newPanelContext(browser);
    try {
      const page = await context.newPage();
      await loginOperatorPanelViaUi(page, operator);
      await openTenantDetail(page, company.tenantId, company.companyName);

      // Emitir cobrança: o diálogo, depois a "Confirmação de segurança".
      await page.getByTestId('tenant-issue-invoice').click();
      await page.getByTestId('issue-invoice-amount').fill('149.90');
      await page.getByTestId('issue-invoice-description').fill(`Cobrança E2E ${Date.now()}`);
      await page.getByTestId('issue-invoice-confirm').click();
      await expect(page.getByTestId('step-up-message')).toContainText(
        `Para emitir a cobrança de "${company.companyName}", confirme sua senha e o código do app autenticador.`,
      );
      await expect(page.getByTestId('step-up-trust-device'), 'sem "confiar neste dispositivo"').toHaveCount(0);
      const invoiceStepUp = await answerPanelStepUp(page, operator);
      expect(invoiceStepUp.ok(), 'confirmação de segurança da cobrança').toBe(true);
      await expect(snack(page, /Cobrança emitida/)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('tenant-invoices-list')).toBeVisible();

      // Suspender, com a mesma confirmação.
      await suspendViaUi(page, operator, company.companyName);
      expect(await tenantStatus(superAdminApi, company.tenantId)).toBe('Suspended');

      // Na trilha: ação pedida, registro de negócio e resultado, com operador e empresa.
      await expectActionInTrail(superAdminApi, {
        operator,
        tenantId: company.tenantId,
        companyName: company.companyName,
        action: 'tenant.invoice.issue',
        kinds: ['Mutation', 'Manual', 'MutationResult'],
      });
      const suspendRows = await expectActionInTrail(superAdminApi, {
        operator,
        tenantId: company.tenantId,
        companyName: company.companyName,
        action: 'tenant.suspend',
        kinds: ['Mutation', 'Manual', 'MutationResult'],
      });

      // E a mesma coisa na tela "Trilha do painel".
      await page.goto(`${SUPER_ADMIN_URL}/super-admin/audit-log`);
      await filterByOperator(page, operator);
      await page.getByTestId('audit-log-filter-action').fill('tenant.suspend');
      await expect(trailRows(page)).toHaveCount(3, { timeout: 30_000 });
      for (const row of suspendRows) {
        const line = page.getByTestId(`audit-log-row-${row.id}`);
        await expect(line).toContainText(operator.name);
        await expect(line).toContainText(company.companyName);
        await expect(line).toContainText('tenant.suspend');
        await expect(page.getByTestId(`audit-log-kind-${row.id}`)).toHaveText(KIND_LABEL[row.kind]);
      }
    } finally {
      await context.close();
    }
  });

  test('E21 @flow a trilha filtra por operador, empresa, ação e período; a empresa B não mostra linha da A; abrir a trilha também entra nela; o dono de empresa não a abre (CF-02, CE-05, CE-07, CE-08)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(360_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const companyA = await signupCompany();
    const companyB = await signupCompany();

    const context = await newPanelContext(browser);
    try {
      const page = await context.newPage();
      await loginOperatorPanelViaUi(page, operator);
      const before = new Date(Date.now() - 60_000);
      await openTenantDetail(page, companyA.tenantId, companyA.companyName);
      await suspendViaUi(page, operator, companyA.companyName);
      const after = new Date(Date.now() + 120_000);

      await page.goto(`${SUPER_ADMIN_URL}/super-admin/audit-log`);
      await expect(page.getByText('abrir esta tela também fica registrado')).toBeVisible();
      const rows = trailRows(page);

      // Operador: só as linhas dele (espera a lista filtrada, não a de antes do filtro).
      const byOperator = page.waitForResponse(
        (r) => r.url().includes('/api/super-admin/audit-log') && r.url().includes(`operatorUserId=${operator.id}`),
      );
      await filterByOperator(page, operator);
      expect((await byOperator).ok(), 'lista filtrada por operador').toBe(true);
      await expect(page.getByTestId('audit-log-list')).toBeVisible({ timeout: 30_000 });
      await expect(rows.first()).toBeVisible();
      for (const text of await rows.allInnerTexts()) {
        expect(text, 'linha de outro operador com o filtro').toContain(operator.name);
      }

      // Ação: as três linhas da suspensão, todas da empresa A.
      await page.getByTestId('audit-log-filter-action').fill('tenant.suspend');
      await expect(rows).toHaveCount(3, { timeout: 30_000 });
      for (const text of await rows.allInnerTexts()) expect(text).toContain(companyA.companyName);

      // Empresa A, escolhida pela busca do nome.
      await page.getByTestId('audit-log-filter-tenant').fill(companyA.companyName);
      await page.getByTestId(`audit-log-filter-tenant-option-${companyA.tenantId}`).click();
      await expect(rows).toHaveCount(3, { timeout: 30_000 });

      // Período em volta da ação: as mesmas três; um período antes dela: nada.
      await page.getByTestId('audit-log-filter-from').fill(saoPauloLocalInput(before));
      await page.getByTestId('audit-log-filter-to').fill(saoPauloLocalInput(after));
      await expect(rows).toHaveCount(3, { timeout: 30_000 });
      await page.getByTestId('audit-log-filter-from').fill(saoPauloLocalInput(new Date(before.getTime() - 2 * 86_400_000)));
      await page.getByTestId('audit-log-filter-to').fill(saoPauloLocalInput(new Date(before.getTime() - 86_400_000)));
      await expect(page.getByTestId('audit-log-empty')).toHaveText(/Nenhum registro na trilha com os filtros atuais\./, {
        timeout: 30_000,
      });

      // "Limpar" tira todos os filtros.
      await page.getByTestId('audit-log-clear-filters').click();
      await expect(page.getByTestId('audit-log-filter-operator')).toContainText('Todos os operadores');
      await expect(page.getByTestId('audit-log-filter-operator')).not.toContainText(operator.name);
      await expect(page.getByTestId('audit-log-filter-action')).toHaveValue('');
      await expect(rows.first()).toBeVisible({ timeout: 30_000 });

      // CE-08: a empresa B não mostra nenhuma linha da suspensão da A.
      await page.getByTestId('audit-log-filter-action').fill('tenant.suspend');
      await page.getByTestId('audit-log-filter-tenant').fill(companyB.companyName);
      await page.getByTestId(`audit-log-filter-tenant-option-${companyB.tenantId}`).click();
      await expect(page.getByTestId('audit-log-empty')).toBeVisible({ timeout: 30_000 });
      const onlyB = await apiPlatformTrail(superAdminApi, { tenantId: companyB.tenantId });
      expect(
        onlyB.filter((r) => r.targetTenantId === companyA.tenantId),
        'linha da empresa A no filtro da B',
      ).toEqual([]);
      for (const row of onlyB) expect(row.targetTenantId).toBe(companyB.tenantId);

      // Abrir e filtrar a trilha também entrou nela, como leitura do operador.
      const reads = (await apiPlatformTrail(superAdminApi, { operatorUserId: operator.id })).filter(
        (r) => r.kind === 'Read' && r.route.includes('audit-log'),
      );
      expect(reads.length, 'a própria consulta à trilha registrada').toBeGreaterThan(0);
      for (const read of reads) expect(read.statusCode).toBe(200);
    } finally {
      await context.close();
    }

    // CE-07: o dono de empresa não lê a trilha.
    const ownerApi = await createBearerApiContext(companyB.accessToken);
    try {
      const denied = await getPlatformTrail(ownerApi, { tenantId: companyB.tenantId });
      expect([401, 403], `dono de empresa na trilha: ${denied.status()}`).toContain(denied.status());
    } finally {
      await ownerApi.dispose();
    }
  });

  test('E22 @flow ativar add-on de uma empresa e "Devolver acesso" da IA da plataforma pedem o motivo (8 a 500) antes da confirmação e entram na trilha como "Registro de negócio" (CF-03, CE-04)', async ({
    browser,
    superAdminApi,
  }) => {
    test.setTimeout(360_000);
    const operator = await createEnrolledOperator(superAdminApi);
    const companyA = await signupCompany();
    const companyB = await signupCompany();

    const addonsRes = await superAdminApi.get(`/api/super-admin/tenants/${companyA.tenantId}/addons`);
    await assertOk(addonsRes, 'GET /api/super-admin/tenants/{id}/addons');
    const addon = (await readJson<TenantAddonState[]>(addonsRes)).find(
      (a) => a.addonStatus === 'Active' && !a.isActiveForTenant,
    );
    if (!addon) throw new Error('o catálogo do e2e não tem add-on ativo para ligar (AddonsSeeder)');

    // A empresa B sem a IA da plataforma (pré-condição pelo Super Admin semeado).
    const excluded = await superAdminApi.put(
      `/api/super-admin/onboarding/platform-ai/${PLATFORM_AI_FEATURE}/tenants/${companyB.tenantId}`,
      {
        data: { excluded: true, reason: 'Exclusão E2E: consumo acima do combinado' },
        headers: { [STEP_UP_HEADER]: await superAdminStepUp(superAdminApi, 'platform_ai.tenant.update') },
      },
    );
    await assertOk(excluded, 'PUT platform-ai/{feature}/tenants/{id} (excluir)');

    const context = await newPanelContext(browser);
    try {
      const page = await context.newPage();
      await loginOperatorPanelViaUi(page, operator);

      // Add-on: o motivo vem antes da confirmação de segurança.
      await openTenantDetail(page, companyA.tenantId, companyA.companyName);
      await page.getByTestId(`addon-activate-${addon.addonId}`).click();
      const reason = page.getByTestId('override-reason-input');
      await reason.fill('ok');
      await reason.blur();
      await expect(page.getByTestId('override-reason-error')).toHaveText(REASON_RULE);
      await expect(page.getByTestId('override-reason-confirm')).toBeDisabled();
      await reason.fill('          ');
      await reason.blur();
      await expect(page.getByTestId('override-reason-confirm'), 'só espaços').toBeDisabled();
      await expect(page.getByTestId('step-up-password'), 'a confirmação não abre').toHaveCount(0);

      await reason.fill('Cortesia de 30 dias acordada com o dono');
      await expect(page.getByTestId('override-reason-confirm')).toBeEnabled();
      await page.getByTestId('override-reason-confirm').click();
      await expect(page.getByTestId('step-up-message')).toContainText(
        `Para ativar o add-on "${addon.name}" em "${companyA.companyName}"`,
      );
      const addonStepUp = await answerPanelStepUp(page, operator);
      expect(addonStepUp.ok(), 'confirmação de segurança do add-on').toBe(true);
      await expect(snack(page, 'Add-on ativado.')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(`addon-state-${addon.addonId}`)).toHaveText('Ativo', { timeout: 30_000 });

      // "Devolver acesso" da IA da plataforma: o mesmo motivo antes da confirmação.
      await page.goto(`${SUPER_ADMIN_URL}/super-admin/onboarding`);
      await page.getByRole('tab', { name: 'IA da plataforma', exact: true }).click();
      const restore = page.getByTestId(`platform-ai-restore-${PLATFORM_AI_FEATURE}-${companyB.tenantId}`);
      await expect(restore).toBeVisible({ timeout: 30_000 });
      await restore.click();
      const aiReason = page.getByTestId('override-reason-input');
      await aiReason.fill('ok');
      await aiReason.blur();
      await expect(page.getByTestId('override-reason-error')).toHaveText(REASON_RULE);
      await expect(page.getByTestId('override-reason-confirm')).toBeDisabled();
      await expect(page.getByTestId('step-up-password'), 'a confirmação não abre').toHaveCount(0);
      await aiReason.fill('Cliente renegociou o consumo da entrevista');
      await page.getByTestId('override-reason-confirm').click();
      await expect(page.getByTestId('step-up-message')).toContainText(`Para devolver "${PLATFORM_AI_LABEL}" à empresa`);
      const aiStepUp = await answerPanelStepUp(page, operator);
      expect(aiStepUp.ok(), 'confirmação de segurança da IA').toBe(true);
      await expect(restore, 'a empresa sai da lista "Empresas sem acesso"').toHaveCount(0, { timeout: 30_000 });

      // Na trilha, as duas ações como "Registro de negócio" (com ação pedida e resultado).
      const addonRows = await expectActionInTrail(superAdminApi, {
        operator,
        tenantId: companyA.tenantId,
        companyName: companyA.companyName,
        action: 'tenant.addon.activate',
        kinds: ['Mutation', 'Manual', 'MutationResult'],
      });
      const aiRows = await expectActionInTrail(superAdminApi, {
        operator,
        tenantId: companyB.tenantId,
        companyName: companyB.companyName,
        action: 'platform_ai.tenant.update',
        kinds: ['Mutation', 'Manual', 'MutationResult'],
      });

      await page.goto(`${SUPER_ADMIN_URL}/super-admin/audit-log`);
      await filterByOperator(page, operator);
      for (const [action, list] of [
        ['tenant.addon.activate', addonRows],
        ['platform_ai.tenant.update', aiRows],
      ] as const) {
        await page.getByTestId('audit-log-filter-action').fill(action);
        await expect(trailRows(page)).toHaveCount(3, { timeout: 30_000 });
        const manual = list.find((r) => r.kind === 'Manual')!;
        await expect(page.getByTestId(`audit-log-kind-${manual.id}`)).toHaveText('Registro de negócio');
      }
    } finally {
      await context.close();
    }
  });
});
