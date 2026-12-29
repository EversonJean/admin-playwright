import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerMultipartContext } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateClient, apiCreateProduct, apiSetAiFeature } from '../../helpers/api-entities';
import { aiCallsWith, apiAiTokensUsed } from '../../helpers/catalog-pricing';
import {
  enableFeatureFlagDirect,
  forceFeatureFlagOffDirect,
  setQuotaDirect,
} from '../../helpers/db-helper';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { storedDocumentFile } from '../../helpers/local-storage';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  PhotoFile,
  apiCreateEquipmentType,
  apiCreateEquipmentUnitBatch,
  apiCreateRental,
  apiTransitionRental,
  photoFile,
} from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import { apiGetReturnCheck, groupOf, returnCheckLot, returnCheckUrl } from '../../helpers/return-check';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import { takeRentalToUse } from '../../seeds/lib/return-check';

/**
 * Fluxo: fluxos-completos/46 — Checklist do brinquedo montado pela IA
 * Diagrama: docs/fluxos/completo-46-checklist-do-brinquedo-por-ia.mmd
 * Plano: docs/implementados/PLANO-CONFERENCIA-AO-GUARDAR.md §8 (CG-F)
 *
 * Registro e2e: E6 (rascunho, aceitar dois e salvar), E22 (o aceito chega à conferência
 * da volta), E23 (quem não pode e a empresa sem a locação) e E24 (foto, manual e franquia).
 *
 * O fake da IA casa a resposta pelo nome do brinquedo, único do teste.
 *
 * O spec afirma o plano; divergência é falha de código, não de asserção.
 */

const BEFORE = 'Conferir as costuras da lona';
const ON_SITE = 'Fixar todas as estacas';
const ON_RETURN = 'Lona seca antes de dobrar';
const REQUIREMENT = 'Estaca de aço';

type Stage = 'BeforeDispatch' | 'OnSite' | 'OnReturn';

function step(stage: Stage, title: string) {
  return {
    stage,
    title,
    category: 'Safety',
    isMandatory: true,
    requiresPhoto: false,
    failAction: stage === 'OnReturn' ? 'NoteOnly' : null,
    instructions: null,
    reason: `Motivo de ${title}`,
  };
}

const DRAFT = JSON.stringify({
  steps: [step('BeforeDispatch', BEFORE), step('OnSite', ON_SITE), step('OnReturn', ON_RETURN)],
  requirements: [{ name: REQUIREMENT, quantity: 8, countOnReturn: true, category: 'Accessory' }],
});

/** Liga o que a função pede ANTES da primeira leitura dos add-ons, e a função na Central de IA. */
async function setupCompany(
  api: APIRequestContext,
  tenantId: string,
  opts: { rental?: boolean; multimodal?: boolean; imageQuota?: number } = {},
): Promise<void> {
  enableFeatureFlagDirect(tenantId, 'feature_ai');
  const toggle = (key: string, on: boolean) => (on ? enableFeatureFlagDirect : forceFeatureFlagOffDirect)(tenantId, key);
  toggle('feature_equipment_rental', opts.rental ?? true);
  toggle('feature_ai_multimodal', opts.multimodal ?? true);
  if (opts.imageQuota !== undefined) setQuotaDirect(tenantId, 'max_ai_images_per_month', opts.imageQuota);
  await apiCompleteOnboarding(api);
  await apiSetAiFeature(api, 'ai_toy_checklist', true);
}

async function openTypeOperational(page: Page, typeId: string): Promise<void> {
  await page.goto(`/app/rentals/equipment-types/${typeId}`);
  await page.getByRole('tab', { name: 'Operacional', exact: true }).click();
  await expect(page.getByTestId('et-preparation')).toBeVisible({ timeout: 30_000 });
}

/** "Montar com IA" com o que o formulário já sabe, até o rascunho aparecer. */
async function generateDraft(page: Page): Promise<void> {
  await page.getByTestId('toy-checklist-open').click();
  await page.getByTestId('toy-checklist-generate').click();
  await expect(page.getByTestId('toy-checklist-draft')).toBeVisible({ timeout: 30_000 });
}

function draftItem(page: Page, title: string) {
  return page.getByTestId('toy-checklist-item').filter({ hasText: title });
}

interface SavedSteps {
  preparationSteps: Array<{ title: string; stage: Stage; suggestedByAi: boolean }>;
}

async function savedSteps(api: APIRequestContext, url: string): Promise<SavedSteps['preparationSteps']> {
  const res = await api.get(url);
  await assertOk(res, `GET ${url}`);
  return (await readJson<SavedSteps>(res)).preparationSteps;
}

/** POST .../preparation-steps/suggest — resposta crua. `api` é o contexto sem Content-Type fixo. */
function suggest(
  api: APIRequestContext,
  target: 'equipment-types' | 'products',
  name: string,
  files: { photo?: PhotoFile; manual?: PhotoFile } = {},
): Promise<APIResponse> {
  return api.post(`/api/${target}/preparation-steps/suggest`, {
    multipart: {
      Name: name,
      Stages: 'OnReturn',
      ...(files.photo ? { Photo: files.photo } : {}),
      ...(files.manual ? { Manual: files.manual } : {}),
    },
  });
}

async function expectRefused(res: APIResponse, status: number, code: string, label: string): Promise<void> {
  expect(res.status(), label).toBe(status);
  expect(await apiErrorCodes(res), label).toContain(code);
}

/** PDF de uma página com as linhas (ASCII); com menos de 100 caracteres o back o trata como digitalizado. */
function pdfFile(lines: string[]): PhotoFile {
  const stream = `BT /F1 12 Tf 14 TL 40 700 Td ${lines.map((l) => `(${l}) Tj T*`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((content, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${content}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { name: 'manual.pdf', mimeType: 'application/pdf', buffer: Buffer.from(body, 'latin1') };
}

test.describe('Fluxo completo 46 — Checklist do brinquedo montado pela IA', () => {
  test('@flow E6: "Montar com IA" brings the draft into the toy type; accepting two and saving stores only those two, with the badge; with the function off the button is gone', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(180_000);
    await setupCompany(authApi, tenant.tenantId);
    const type = await apiCreateEquipmentType(authApi, { name: `Pula-pula ${uniqueSuffix()}` });
    const before = await savedSteps(authApi, `/api/equipment-types/${type.id}`);
    await fakeOpenAi.scriptNext(type.name, DRAFT);

    await openTypeOperational(page, type.id);
    await generateDraft(page);
    await expect(page.getByTestId('toy-checklist-item')).toHaveCount(4);
    await expect(draftItem(page, BEFORE).getByTestId('toy-checklist-reason')).toHaveText(`Motivo: Motivo de ${BEFORE}`);
    await draftItem(page, BEFORE).getByTestId('toy-checklist-accept').click();
    await draftItem(page, ON_RETURN).getByTestId('toy-checklist-accept').click();
    await expect(page.getByTestId('toy-checklist-item'), 'os outros seguem no rascunho').toHaveCount(2);
    expect(await savedSteps(authApi, `/api/equipment-types/${type.id}`), 'nada é gravado antes do "Salvar"').toEqual(before);
    await page.getByTestId('et-submit').click();
    await expect(snack(page, 'Tipo atualizado.')).toBeVisible();

    const saved = (await savedSteps(authApi, `/api/equipment-types/${type.id}`)).filter((s) => s.suggestedByAi);
    expect(saved.map(({ title, stage }) => ({ title, stage }))).toEqual([
      { title: BEFORE, stage: 'BeforeDispatch' },
      { title: ON_RETURN, stage: 'OnReturn' },
    ]);
    expect(await savedSteps(authApi, `/api/equipment-types/${type.id}`), 'só os dois aceitos entraram').toHaveLength(before.length + 2);
    await openTypeOperational(page, type.id);
    await expect(page.locator('[data-testid^="et-preparation-ai-badge-"]')).toHaveCount(2);
    await expect(page.getByTestId('toy-checklist-draft')).toHaveCount(0);

    await expect(page.getByTestId('toy-checklist-open')).toBeVisible();
    await apiSetAiFeature(authApi, 'ai_toy_checklist', false);
    await openTypeOperational(page, type.id);
    await expect(page.locator('[data-testid^="et-preparation-ai-badge-"]')).toHaveCount(2);
    await expect(page.getByTestId('toy-checklist-open')).toHaveCount(0);
  });

  test('@flow E6: without the AI add-on the button is not there', async ({ authApi, authPage: page, tenant }) => {
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    forceFeatureFlagOffDirect(tenant.tenantId, 'feature_ai');
    await apiCompleteOnboarding(authApi);
    const type = await apiCreateEquipmentType(authApi, { name: `Pula-pula ${uniqueSuffix()}` });
    await openTypeOperational(page, type.id);
    await expect(page.getByTestId('toy-checklist-open')).toHaveCount(0);
  });

  test('@flow E22: the accepted return step and the counted requirement show in the return check of a new rental of that type', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await setupCompany(authApi, tenant.tenantId);
    const type = await apiCreateEquipmentType(authApi, { name: `Castelo ${uniqueSuffix()}` });
    await fakeOpenAi.scriptNext(type.name, DRAFT);
    await openTypeOperational(page, type.id);
    await generateDraft(page);
    await draftItem(page, ON_RETURN).getByTestId('toy-checklist-accept').click();
    await draftItem(page, REQUIREMENT).getByTestId('toy-checklist-accept').click();
    await page.getByTestId('et-submit').click();
    await expect(snack(page, 'Tipo atualizado.')).toBeVisible();

    const [unit] = await apiCreateEquipmentUnitBatch(authApi, { equipmentTypeId: type.id, quantity: 1, assetCodePrefix: 'CAS-' });
    const rental = await apiCreateRental(authApi, {
      clientId: (await apiCreateClient(authApi)).id,
      deliveryDate: tenantDayPlus(2),
      unitIds: [unit!.id],
    });
    await takeRentalToUse(returnCheckLot(authApi), rental.id);
    await apiTransitionRental(authApi, rental.id, 'Returned');
    const items = groupOf(await apiGetReturnCheck(authApi, returnCheckUrl.rental(rental.id)), type.name).items;
    expect(items.find((i) => i.title === ON_RETURN)).toMatchObject({ source: 'Step', status: 'Pending' });
    expect(items.find((i) => i.title === REQUIREMENT)).toMatchObject({ source: 'Requirement', expectedCount: 8 });
  });

  test('@flow E22: on the product the draft brings only its two stages, without setup steps nor requirements', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(180_000);
    await setupCompany(authApi, tenant.tenantId);
    const name = `Túnel de tecido ${uniqueSuffix()}`;
    const product = await apiCreateProduct(authApi, { name, unitCost: 80, isReusable: true, lifeExpectancyEvents: 20 });
    await fakeOpenAi.scriptNext(name, DRAFT);
    await page.goto(`/app/products/${product.id}`);
    await generateDraft(page);
    await expect(page.getByTestId('toy-checklist-item')).toHaveCount(2);
    await expect(draftItem(page, BEFORE)).toBeVisible();
    await expect(draftItem(page, ON_RETURN)).toBeVisible();
    await page.getByTestId('toy-checklist-accept-all').click();
    await page.getByTestId('product-form-save').click();
    await expect(snack(page, 'Produto atualizado')).toBeVisible();
    const saved = await savedSteps(authApi, `/api/products/${product.id}`);
    expect(saved.map(({ title, stage, suggestedByAi }) => ({ title, stage, suggestedByAi }))).toEqual([
      { title: BEFORE, stage: 'BeforeDispatch', suggestedByAi: true },
      { title: ON_RETURN, stage: 'OnReturn', suggestedByAi: true },
    ]);
  });

  test('@flow E23: the financial user does not see the button and is refused by the API without spending AI', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(180_000);
    await setupCompany(authApi, tenant.tenantId);
    const type = await apiCreateEquipmentType(authApi, { name: `Tobogã ${uniqueSuffix()}` });
    const name = `Fantasia ${uniqueSuffix()}`;
    const product = await apiCreateProduct(authApi, { name, unitCost: 25, isReusable: true, lifeExpectancyEvents: 20 });
    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const upload = await createBearerMultipartContext(financial.tokens.accessToken);
    const { page, context } = await openSessionPage(browser, financial.tokens);
    try {
      await openTypeOperational(page, type.id);
      await expect(page.getByTestId('toy-checklist-open')).toHaveCount(0);
      await page.goto(`/app/products/${product.id}`);
      await expect(page.getByTestId('product-form-preparation-steps')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('toy-checklist-open')).toHaveCount(0);

      await expectRefused(await suggest(upload, 'equipment-types', type.name), 403, 'Auth.PermissionDenied', 'tipo');
      await expectRefused(await suggest(upload, 'products', name), 403, 'Auth.PermissionDenied', 'produto');
      expect(await aiCallsWith(type.name)).toBe(0);
      expect(await aiCallsWith(name)).toBe(0);
      expect(await apiAiTokensUsed(authApi), 'nenhum crédito gasto').toBe(0);
    } finally {
      await context.close();
      await upload.dispose();
      await financial.api.dispose();
    }
  });

  test('@flow E23: a company without the rental uses the function on the product and is refused on the toy type', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(180_000);
    await setupCompany(authApi, tenant.tenantId, { rental: false });
    const name = `Bandeira ${uniqueSuffix()}`;
    const product = await apiCreateProduct(authApi, { name, unitCost: 25, isReusable: true, lifeExpectancyEvents: 20 });
    await fakeOpenAi.scriptNext(name, DRAFT);
    await page.goto(`/app/products/${product.id}`);
    await generateDraft(page);
    await expect(draftItem(page, ON_RETURN)).toBeVisible();

    const upload = await createBearerMultipartContext(tenant.accessToken);
    try {
      const typeName = `Tipo sem locação ${uniqueSuffix()}`;
      await expectRefused(
        await suggest(upload, 'equipment-types', typeName),
        403,
        'Entitlement.NotIncludedInPlan',
        'tipo sem a locação',
      );
      expect(await aiCallsWith(typeName)).toBe(0);
    } finally {
      await upload.dispose();
    }
  });

  test('@flow E24: the photo and the text of the manual reach the AI and are not stored', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(180_000);
    await setupCompany(authApi, tenant.tenantId);
    const type = await apiCreateEquipmentType(authApi, { name: `Pula-pula ${uniqueSuffix()}` });
    const manualMarker = `MANUAL-${uniqueSuffix()}`;
    await fakeOpenAi.scriptNext(type.name, DRAFT);
    const since = new Date().toISOString();

    await openTypeOperational(page, type.id);
    // Uma imagem que o navegador decodifica: a tela a reduz antes de enviar.
    const photo = { name: 'pula-pula.png', mimeType: 'image/png', buffer: await page.screenshot() };
    await page.getByTestId('toy-checklist-open').click();
    await expect(page.getByTestId('toy-checklist-photo-notice')).toContainText('Fotografe só o brinquedo, sem crianças.');
    await page.getByTestId('toy-checklist-photo-input').setInputFiles(photo);
    await expect(page.getByTestId('toy-checklist-photo-name')).toBeVisible();
    await page.getByTestId('toy-checklist-manual-input').setInputFiles(
      pdfFile([
        `Manual do brinquedo ${manualMarker}`,
        'Peso maximo de cem quilos por vez, com um adulto por perto.',
        'Fixe as oito estacas antes de ligar o soprador.',
        'Guarde a lona somente depois de seca e limpa.',
      ]),
    );
    await expect(page.getByTestId('toy-checklist-manual-name')).toHaveText('manual.pdf');
    await page.getByTestId('toy-checklist-generate').click();
    await expect(page.getByTestId('toy-checklist-draft')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('toy-checklist-warning'), 'o manual foi lido').toHaveCount(0);

    const calls = (await fakeOpenAi.inbox({ path: '/chat/completions', since }))
      .map((e) => JSON.stringify(e.body))
      .filter((body) => body.includes(type.name));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(manualMarker);
    expect(calls[0]).toMatch(/data:image\/jpeg;base64,/);
    expect(calls[0], 'a empresa não vai para a IA').not.toContain(tenant.companyName);
    expect(calls[0]).not.toContain(tenant.tenantId);

    await page.getByTestId('toy-checklist-accept-all').click();
    await page.getByTestId('et-submit').click();
    await expect(snack(page, 'Tipo atualizado.')).toBeVisible();
    expect(storedDocumentFile(tenant.tenantId), 'nenhum arquivo da empresa no storage').toBeNull();
    const saved = await authApi.get(`/api/equipment-types/${type.id}`);
    await assertOk(saved, 'GET /api/equipment-types/{id}');
    expect(await saved.text()).not.toContain(manualMarker);
  });

  test('@flow E24: the photo without the multimodal add-on is refused and the same request without it goes through', async ({
    authApi,
    tenant,
  }) => {
    await setupCompany(authApi, tenant.tenantId, { multimodal: false });
    const name = `Pula-pula ${uniqueSuffix()}`;
    await fakeOpenAi.scriptNext(name, DRAFT);
    const upload = await createBearerMultipartContext(tenant.accessToken);
    try {
      await expectRefused(
        await suggest(upload, 'equipment-types', name, { photo: photoFile() }),
        403,
        'ToyChecklistAi.MultimodalNotIncluded',
        'foto sem o complemento',
      );
      expect(await aiCallsWith(name), 'recusada antes da IA').toBe(0);
      const res = await suggest(upload, 'equipment-types', name);
      await assertOk(res, 'sem a foto');
      expect((await readJson<{ steps: Array<{ title: string }> }>(res)).steps.map((s) => s.title)).toEqual([ON_RETURN]);
    } finally {
      await upload.dispose();
    }
  });

  test('@flow E24: the AI out of service does not spend the image quota; with the quota over the photo is refused and the request without it goes through', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(240_000);
    await setupCompany(authApi, tenant.tenantId, { imageQuota: 1 });
    const name = `Pula-pula ${uniqueSuffix()}`;
    const upload = await createBearerMultipartContext(tenant.accessToken);
    try {
      await fakeOpenAi.failNext(name, 20);
      try {
        await expectRefused(
          await suggest(upload, 'equipment-types', name, { photo: photoFile() }),
          400,
          'Ai.AllProvidersFailed',
          'IA fora do ar',
        );
      } finally {
        await fakeOpenAi.failNext(name, 0);
      }

      await fakeOpenAi.scriptNext(name, DRAFT, 2);
      await assertOk(await suggest(upload, 'equipment-types', name, { photo: photoFile() }), 'a falha não gastou a franquia de 1');
      await expectRefused(
        await suggest(upload, 'equipment-types', name, { photo: photoFile() }),
        400,
        'ToyChecklistAi.ImageQuotaExceeded',
        'franquia esgotada',
      );
      await assertOk(await suggest(upload, 'equipment-types', name), 'sem a foto passa');
    } finally {
      await upload.dispose();
    }
  });
});
