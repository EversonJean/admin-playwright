import type { APIRequestContext, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateClient, apiListNotifications } from '../../helpers/api-entities';
import { apiGetPaymentPlan } from '../../helpers/api-event-flow';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { setupConfirmedPortalCollaborator, tenantDayPlus } from '../../helpers/rain-plan';
import { apiIssueRentalHandoverTerm } from '../../helpers/rental-handover-term';
import {
  DamageReport,
  EquipmentUnitListItem,
  Rental,
  apiCreateEquipmentUnitBatch,
  apiCreateRental,
  apiGetDamageReport,
  apiGetEquipmentUnit,
  apiGetRental,
  apiGetRentalPreparation,
  apiListDamageReports,
  apiTransitionRental,
  apiUploadRentalPhoto,
  completePreparationCheck,
  createRental,
  inspectRentalBatch,
  photoFile,
  postMultipart,
  preparationChecks,
  resolveDamageReport,
  swapRentalItemUnit,
  transitionRental,
} from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk, readJson } from '../../helpers/response';
import {
  ReturnOutcome,
  apiCompleteReturnCheck,
  apiGetReturnCheck,
  apiResolveRentalReturnItems,
  apiUploadReturnPhoto,
  fillUnitProblem,
  groupOf,
  itemOf,
  openRentalReturnTab,
  pickOption,
  putUnitOutcome,
  returnCheckLot,
  returnCheckUrl,
  submitUnitProblem,
} from '../../helpers/return-check';
import { setupPaidEvent } from '../../helpers/setup-flows';
import { createReturnCheckType, takeRentalToUse } from '../../seeds/lib/return-check';

/**
 * Fluxo: fluxos-completos/43 — Conferência da volta da locação
 * Diagrama: docs/fluxos/completo-43-conferencia-ao-guardar-locacao.mmd
 * Plano: docs/implementados/PLANO-CONFERENCIA-AO-GUARDAR.md §4 (CG-B)
 *
 * Registro e2e: E1 (conferir 20 cadeiras e um pula-pula e os efeitos), E2 (encontrada e
 * baixa), E9 e E12 (a próxima locação com a unidade perdida ou baixada), E29 (perdida
 * depois da inspeção de saída), E31 (a última foto exigida) e E32 (perda com a avaria
 * da festa já cobrada).
 *
 * O spec afirma o plano; divergência é falha de código, não de asserção.
 */

const SEAT = 'Assento e encosto sem rachadura';
const DRY = 'Lona seca antes de dobrar';
const PHOTO = 'Fotografar a lona aberta';
const STAKE = 'Estaca';

interface Toys {
  clientId: string;
  chairName: string;
  bouncerName: string;
  chairTypeId: string;
  bouncerTypeId: string;
  chairs: EquipmentUnitListItem[];
  bouncers: EquipmentUnitListItem[];
}

/** A cadeirinha com um passo e o pula-pula com foto exigida e 8 estacas contadas na volta. */
async function setupToys(api: APIRequestContext, tenantId: string, chairs: number, bouncers: number): Promise<Toys> {
  enableFeatureFlagDirect(tenantId, 'feature_equipment_rental');
  await apiCompleteOnboarding(api);
  const lot = returnCheckLot(api);
  const chairName = `Cadeirinha ${lot.id}`;
  const bouncerName = `Pula-pula ${lot.id}`;
  const chairTypeId = await createReturnCheckType(lot, {
    name: chairName,
    code: 'CAD',
    category: 'Furniture',
    steps: [{ title: SEAT, category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
  });
  const bouncerTypeId = await createReturnCheckType(lot, {
    name: bouncerName,
    code: 'PUL',
    category: 'Inflatable',
    stakes: 8,
    steps: [
      { title: DRY, category: 'Cleaning', isMandatory: true, requiresPhoto: false, failAction: 'RequireCleaning' },
      { title: PHOTO, category: 'Safety', isMandatory: true, requiresPhoto: true, failAction: 'OpenDamage' },
    ],
  });
  return {
    clientId: (await apiCreateClient(api)).id,
    chairName,
    bouncerName,
    chairTypeId,
    bouncerTypeId,
    chairs: await apiCreateEquipmentUnitBatch(api, { equipmentTypeId: chairTypeId, quantity: chairs, assetCodePrefix: 'CAD-' }),
    bouncers: bouncers
      ? await apiCreateEquipmentUnitBatch(api, { equipmentTypeId: bouncerTypeId, quantity: bouncers, assetCodePrefix: 'PUL-' })
      : [],
  };
}

/** Uma locação que acabou de voltar, com a conferência aberta pela passagem a "Retornada". */
async function setupReturned(
  api: APIRequestContext,
  toys: Toys,
  unitIds: string[],
  eventId?: string,
): Promise<{ rental: Rental; url: string }> {
  const { id } = await apiCreateRental(api, { clientId: toys.clientId, eventId, deliveryDate: tenantDayPlus(2), unitIds });
  await takeRentalToUse(returnCheckLot(api), id);
  await apiTransitionRental(api, id, 'Returned');
  return { rental: await apiGetRental(api, id), url: returnCheckUrl.rental(id) };
}

function itemIdOf(rental: Rental, unitId: string): string {
  return rental.items.find((i) => i.equipmentUnitId === unitId)!.id;
}

/** Marca o problema da unidade pela API, com a foto do dano quando ele a exige. */
async function recordOutcome(api: APIRequestContext, rental: Rental, unitId: string, outcome: ReturnOutcome): Promise<void> {
  const rentalItemId = itemIdOf(rental, unitId);
  if (outcome === 'Damaged' || outcome === 'TotallyDamaged') {
    await apiUploadRentalPhoto(api, rental.id, { context: 'InboundInspection', rentalItemId });
  }
  await assertOk(
    await putUnitOutcome(api, returnCheckUrl.rental(rental.id), rentalItemId, { outcome, notes: `${outcome} na volta (E2E)` }),
    `marcar ${outcome}`,
  );
}

async function finishReturn(api: APIRequestContext, rental: Rental) {
  await apiResolveRentalReturnItems(api, rental.id);
  return apiCompleteReturnCheck(api, returnCheckUrl.rental(rental.id));
}

/** A próxima locação das unidades dadas, "Em preparação" e com a preparação feita. */
async function setupNextRental(api: APIRequestContext, toys: Toys, unitIds: string[]): Promise<Rental> {
  const { id } = await apiCreateRental(api, { clientId: toys.clientId, deliveryDate: tenantDayPlus(6), unitIds });
  await apiTransitionRental(api, id, 'Reserved', 'Confirmed', 'Preparing');
  await finishPreparation(api, id);
  return apiGetRental(api, id);
}

async function finishPreparation(api: APIRequestContext, rentalId: string): Promise<void> {
  for (const check of preparationChecks(await apiGetRentalPreparation(api, rentalId)).filter((c) => c.status === 'Pending')) {
    await assertOk(await completePreparationCheck(api, rentalId, check.id), 'item da preparação');
  }
}

/** Inspeção de saída só dos itens dados (o `inspectRentalBatch` inspeciona a locação inteira). */
function inspectOutbound(api: APIRequestContext, rentalId: string, rentalItemIds: string[]) {
  return api.post(`/api/rentals/${rentalId}/inspections/batch`, {
    data: { type: 'Outbound', defaultCondition: 'Perfect', checklistCompleted: true, rentalItemIds, exceptions: [] },
  });
}

async function expectRefused(res: Awaited<ReturnType<typeof transitionRental>>, code: string, message: string): Promise<void> {
  expect(res.status(), message).toBe(409);
  expect(await apiErrorCodes(res), message).toContain(code);
}

/** "Avançar status → Em trânsito" na tela: a recusa deixa o motivo e o "Trocar" na página. */
async function tryDispatchOnScreen(page: Page, rentalId: string, reason: string): Promise<void> {
  await page.goto(`/app/rentals/${rentalId}`);
  await page.getByTestId('rental-transition-menu').click();
  await page.getByTestId('rental-transition-Dispatched').click();
  await expect(page.getByTestId('rental-return-cleaning-block')).toContainText(reason);
}

/** Troca a unidade pela faixa "Trocar …" da página da locação. */
async function swapOnScreen(page: Page, rentalItemId: string, newUnitId: string): Promise<void> {
  await page.getByTestId(`rental-return-cleaning-swap-${rentalItemId}`).click();
  await expect(page.getByTestId('swap-unit-title')).toBeVisible();
  await page.getByTestId(`swap-unit-option-${newUnitId}`).locator('label').click();
  await page.getByTestId('swap-unit-submit').click();
  await expect(page.getByTestId('swap-unit-title')).toBeHidden();
  await expect(page.getByTestId('rental-return-cleaning-block')).toBeHidden();
}

test.describe('Fluxo completo 43 — Conferência da volta da locação', () => {
  test('@flow E1: 20 chairs and a bouncer come back: checked by group, one damaged with a photo, one missing and two stakes short; completing opens the reports, takes the missing one off the agenda and releases the rental', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const toys = await setupToys(authApi, tenant.tenantId, 20, 1);
    const [damaged, lost] = [toys.chairs[1]!, toys.chairs[2]!];
    const bouncer = toys.bouncers[0]!;
    const { rental, url } = await setupReturned(authApi, toys, [...toys.chairs, bouncer].map((u) => u.id));
    const check = await apiGetReturnCheck(authApi, url);
    const chairGroup = groupOf(check, toys.chairName);
    const bouncerGroup = groupOf(check, toys.bouncerName);

    await expectRefused(
      await transitionRental(authApi, rental.id, 'Completed'),
      'Rental.ReturnCheckPending',
      '§4 item 5: a locação espera a conferência',
    );

    const tab = await openRentalReturnTab(page, rental.id);
    await expect(tab.getByTestId(`return-check-group-title-${chairGroup.id}`)).toContainText('20 unidades');
    await expect(tab.getByTestId(`return-check-group-title-${bouncerGroup.id}`)).toContainText('1 unidade');
    await expect(tab.getByTestId('return-check-complete')).toBeDisabled();

    // A danificada: sem a foto do dano o registro fica desligado (regra 11).
    await tab.getByTestId(`return-check-problem-${chairGroup.id}`).click();
    await fillUnitProblem(page, {
      assetCode: damaged.assetCode,
      outcome: 'Danificado (precisa de conserto)',
      notes: 'Encosto rachado',
    });
    await expect(page.getByTestId('return-outcome-photo-required')).toBeVisible();
    await expect(page.getByTestId('return-outcome-submit')).toBeDisabled();
    await page.getByTestId('return-outcome-cancel').click();
    await expect(page.getByTestId('return-outcome-title')).toHaveCount(0);
    await tab.getByTestId(`return-check-problem-${chairGroup.id}`).click();
    await fillUnitProblem(page, {
      assetCode: damaged.assetCode,
      outcome: 'Danificado (precisa de conserto)',
      notes: 'Encosto rachado',
      photo: true,
    });
    await submitUnitProblem(page);

    await tab.getByTestId(`return-check-problem-${chairGroup.id}`).click();
    await fillUnitProblem(page, {
      assetCode: lost.assetCode,
      outcome: 'Extraviado / não voltou',
      notes: 'Não estava no salão',
    });
    await submitUnitProblem(page);
    await expect(tab.getByTestId(`return-check-group-title-${chairGroup.id}`)).toContainText('1 extraviada');

    // O passo do grupo conta as presentes (regra 4).
    const seat = itemOf(chairGroup, SEAT);
    await expect(tab.getByTestId(`return-check-item-confirm-${seat.id}`)).toContainText('Conferi as 19');
    await tab.getByTestId(`return-check-item-confirm-${seat.id}`).click();
    await expect(tab.getByTestId(`return-check-item-status-${seat.id}`)).toContainText('19 de 19');

    // As estacas: 6 de 8 só passa depois de dizer em qual unidade faltou (regra 5).
    const stake = itemOf(bouncerGroup, STAKE);
    await tab.getByTestId(`return-check-item-count-${stake.id}`).fill('6');
    await tab.getByTestId(`return-check-item-count-save-${stake.id}`).click();
    await expect(tab.getByTestId(`return-check-item-count-issue-${stake.id}`)).toContainText(
      'Faltaram 2: marque em qual unidade.',
    );
    await tab.getByTestId(`return-check-problem-${bouncerGroup.id}`).click();
    await fillUnitProblem(page, {
      assetCode: bouncer.assetCode,
      outcome: 'Faltaram peças',
      missingQuantity: 2,
      notes: 'Ficaram no gramado',
    });
    await submitUnitProblem(page);
    await tab.getByTestId(`return-check-item-count-${stake.id}`).fill('6');
    await tab.getByTestId(`return-check-item-count-save-${stake.id}`).click();
    await expect(tab.getByTestId(`return-check-item-status-${stake.id}`)).toContainText('6 de 8');

    await tab.getByTestId(`return-check-item-confirm-${itemOf(bouncerGroup, DRY).id}`).click();
    const photoStep = itemOf(bouncerGroup, PHOTO);
    await tab.getByTestId(`return-check-item-photos-toggle-${photoStep.id}`).click();
    await tab.getByTestId(`return-check-item-photos-${photoStep.id}-input`).setInputFiles(photoFile());
    await expect(tab.getByTestId(`return-check-item-photos-toggle-${photoStep.id}`)).toContainText('Fotos (1)');
    await tab.getByTestId(`return-check-item-confirm-${photoStep.id}`).click();
    await expect(tab.getByTestId('return-check-mandatory-pending')).toBeHidden();

    await tab.getByTestId('return-check-complete').click();
    await expect(page.getByTestId('complete-return-check-ok')).toHaveText('18 unidades voltaram sem problema.');
    const effects = page.getByTestId('complete-return-check-effects');
    await expect(effects).toContainText(`${damaged.assetCode} vai para avaria`);
    await expect(effects).toContainText(lost.assetCode);
    await expect(effects).toContainText('faltaram 2 de "Estaca"');
    await page.getByTestId('complete-return-check-confirm').click();
    await expect(tab.getByTestId('return-check-read-only')).toContainText('Conferência concluída');

    // §4 item 4: o dano, o extravio e as peças.
    const reports = (await apiListDamageReports(authApi, { rentalId: rental.id })).items;
    expect(reports).toHaveLength(3);
    const reportOf = (unitId: string) => reports.find((r) => r.equipmentUnitId === unitId)!;
    expect(reportOf(damaged.id)).toMatchObject({ kind: 'Damage', severity: 'Moderate', resolution: 'Pending' });
    expect(reportOf(lost.id)).toMatchObject({ kind: 'Loss', severity: 'Irreparable', resolution: 'Pending' });
    expect(reportOf(bouncer.id)).toMatchObject({ kind: 'Loss', severity: 'Minor', resolution: 'Pending' });

    // Uma inspeção de volta por unidade, sem a manual (item 4.1), e a locação conclui.
    const inbound = (await apiGetRental(authApi, rental.id)).inspections.filter((i) => i.type === 'Inbound');
    expect(inbound).toHaveLength(21);
    await apiTransitionRental(authApi, rental.id, 'Completed');
    expect((await apiGetEquipmentUnit(authApi, lost.id)).status, 'a extraviada fora da agenda').toBe('Missing');
    await expectRefused(
      await createRental(authApi, { clientId: toys.clientId, deliveryDate: tenantDayPlus(12), unitIds: [lost.id] }),
      'Rental.UnitMissing',
      'a extraviada não se reserva',
    );
  });

  test('@flow E2: "Encontrada" brings the missing unit back and closes the loss as found; the total loss stays off the agenda until the write-off, which retires it with the reason', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const toys = await setupToys(authApi, tenant.tenantId, 2, 0);
    const [lost, broken] = toys.chairs as [EquipmentUnitListItem, EquipmentUnitListItem];
    const { rental } = await setupReturned(authApi, toys, [lost.id, broken.id]);
    await recordOutcome(authApi, rental, lost.id, 'Lost');
    await recordOutcome(authApi, rental, broken.id, 'TotallyDamaged');
    await finishReturn(authApi, rental);
    const reports = (await apiListDamageReports(authApi, { rentalId: rental.id })).items;
    const lossReport = reports.find((r) => r.equipmentUnitId === lost.id)!;
    const brokenReport = reports.find((r) => r.equipmentUnitId === broken.id)!;
    const reserve = (unitId: string) =>
      createRental(authApi, { clientId: toys.clientId, deliveryDate: tenantDayPlus(12), unitIds: [unitId] });

    await expectRefused(await reserve(lost.id), 'Rental.UnitMissing', 'extraviada não se reserva');
    await expectRefused(await reserve(broken.id), 'Rental.UnitTotalLoss', 'perda total não se reserva');

    await page.goto(`/app/rentals/equipment-units/${lost.id}`);
    await expect(page.getByTestId('eu-missing')).toContainText('Extraviada desde');
    await page.getByTestId('eu-found').click();
    await pickOption(page, 'found-unit-condition', 'Boa');
    await page.getByTestId('found-unit-submit').click();
    await expect(page.getByTestId('eu-missing')).toBeHidden();
    expect((await apiGetEquipmentUnit(authApi, lost.id)).status).toBe('Available');
    await assertOk(await reserve(lost.id), 'a encontrada volta à agenda');

    await page.goto(`/app/rentals/damage-reports/${lossReport.id}`);
    await expect(page.getByTestId('damage-report-status')).toHaveText('Encontrada');
    await expect(page.getByTestId('damage-report-found-note')).toBeVisible();
    await expect(page.getByTestId('damage-report-resolve')).toHaveCount(0);
    expect((await apiGetDamageReport(authApi, lossReport.id)).status).toBe('Found');

    // §4 item 8: a baixa da perda total aposenta sempre, com o motivo.
    await page.goto(`/app/rentals/equipment-units/${broken.id}`);
    await expect(page.getByTestId('eu-total-loss')).toContainText('Perda total: aguardando baixa');
    await page.goto(`/app/rentals/damage-reports/${brokenReport.id}`);
    await page.getByTestId('damage-report-write-off').click();
    await expect(page.getByTestId('damage-repair-always-retires')).toBeVisible();
    await expect(page.getByTestId('damage-repair-retire-unit')).toHaveCount(0);
    await page.getByTestId('damage-repair-submit').click();
    await expect(page.getByTestId('damage-report-write-off')).toHaveCount(0);
    const retired = await authApi.get(`/api/equipment-units/${broken.id}`);
    expect(await readJson(retired)).toMatchObject({ status: 'Retired', retiredReason: 'Irreparable' });
  });

  test('@flow E9: a missing unit already booked in a future rental blocks its dispatch until the swap', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const toys = await setupToys(authApi, tenant.tenantId, 2, 0);
    const [lost, spare] = toys.chairs as [EquipmentUnitListItem, EquipmentUnitListItem];
    const { rental } = await setupReturned(authApi, toys, [lost.id]);
    const next = await setupNextRental(authApi, toys, [lost.id]);
    await recordOutcome(authApi, rental, lost.id, 'Lost');
    const done = await finishReturn(authApi, rental);
    expect(done.affectedRentals, '§4 item 4.6: a próxima locação').toEqual([
      expect.objectContaining({ rentalId: next.id, assetCodes: [lost.assetCode] }),
    ]);

    await expectRefused(
      await inspectRentalBatch(authApi, next.id, { type: 'Outbound' }),
      'Rental.UnitMissing',
      'não se inspeciona o que não sai',
    );
    await tryDispatchOnScreen(page, next.id, `A unidade ${lost.assetCode} está extraviada.`);
    expect((await apiGetRental(authApi, next.id)).status).toBe('Preparing');

    await swapOnScreen(page, itemIdOf(next, lost.id), spare.id);
    await finishPreparation(authApi, next.id);
    await assertOk(await inspectRentalBatch(authApi, next.id, { type: 'Outbound' }), 'inspeção da unidade nova');
    await apiTransitionRental(authApi, next.id, 'Dispatched');
  });

  test('@flow E12: a bouncer in total loss booked for the next rental stays refused after the write-off, and the swap releases the dispatch', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const toys = await setupToys(authApi, tenant.tenantId, 1, 2);
    const [broken, spare] = toys.bouncers as [EquipmentUnitListItem, EquipmentUnitListItem];
    const { rental } = await setupReturned(authApi, toys, [broken.id]);
    const next = await setupNextRental(authApi, toys, [broken.id]);
    await recordOutcome(authApi, rental, broken.id, 'TotallyDamaged');
    await finishReturn(authApi, rental);

    await expectRefused(
      await inspectRentalBatch(authApi, next.id, { type: 'Outbound' }),
      'Rental.UnitTotalLoss',
      'em perda total, antes da baixa',
    );
    const report = (await apiListDamageReports(authApi, { rentalId: rental.id })).items[0]!;
    // Decisão 22: o `retireUnit` do corpo não vale na perda total.
    await assertOk(
      await authApi.post(`/api/damage-reports/${report.id}/write-off`, { data: { replacementCost: null, retireUnit: false } }),
      'baixa',
    );
    expect((await apiGetEquipmentUnit(authApi, broken.id)).status).toBe('Retired');
    await expectRefused(
      await inspectRentalBatch(authApi, next.id, { type: 'Outbound' }),
      'Rental.UnitRetired',
      'depois da baixa',
    );

    await tryDispatchOnScreen(page, next.id, 'foi baixada: troque a unidade antes da saída.');
    await swapOnScreen(page, itemIdOf(next, broken.id), spare.id);
    await finishPreparation(authApi, next.id);
    await assertOk(await inspectRentalBatch(authApi, next.id, { type: 'Outbound' }), 'inspeção da unidade nova');
    await apiTransitionRental(authApi, next.id, 'Dispatched');
  });

  test('@flow E29: a toy already inspected for the next dispatch goes missing: the swap drops its inspection and the pending term, and only the inspection of the new unit releases the dispatch', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const toys = await setupToys(authApi, tenant.tenantId, 4, 0);
    const [lost, sound, spare, other] = toys.chairs as [
      EquipmentUnitListItem,
      EquipmentUnitListItem,
      EquipmentUnitListItem,
      EquipmentUnitListItem,
    ];
    const { rental } = await setupReturned(authApi, toys, [lost.id]);
    const next = await setupNextRental(authApi, toys, [lost.id, sound.id]);
    const [lostItem, soundItem] = [itemIdOf(next, lost.id), itemIdOf(next, sound.id)];
    await assertOk(await inspectRentalBatch(authApi, next.id, { type: 'Outbound' }), 'as duas inspecionadas na saída');
    await apiIssueRentalHandoverTerm(authApi, next.id);
    await expectRefused(
      await swapRentalItemUnit(authApi, next.id, soundItem, other.id),
      'Rental.SwapAfterInspection',
      'unidade sã já inspecionada não troca (decisão 54)',
    );

    await recordOutcome(authApi, rental, lost.id, 'Lost');
    await apiResolveRentalReturnItems(authApi, rental.id);
    const tab = await openRentalReturnTab(page, rental.id);
    await tab.getByTestId('return-check-complete').click();
    await page.getByTestId('complete-return-check-confirm').click();
    await expect(tab.getByTestId('return-check-affected')).toContainText(lost.assetCode);
    await expectRefused(await transitionRental(authApi, next.id, 'Dispatched'), 'Rental.UnitMissing', 'a saída trava');

    await tab.getByTestId(`return-check-affected-link-${next.id}`).click();
    await expect(page.getByTestId('rental-return-cleaning-block')).toContainText(
      `Fora da agenda desde a volta de outra locação: ${lost.assetCode}. Troque antes da saída.`,
    );
    await page.getByTestId(`rental-return-cleaning-swap-${lostItem}`).click();
    await expect(page.getByTestId('swap-unit-inspection-notice')).toContainText(lost.assetCode);
    await page.getByTestId(`swap-unit-option-${spare.id}`).locator('label').click();
    await page.getByTestId('swap-unit-submit').click();
    await expect(page.getByTestId('rental-return-cleaning-block')).toBeHidden();

    const swapped = await apiGetRental(authApi, next.id);
    expect(swapped.items.find((i) => i.id === lostItem)!.equipmentUnitId).toBe(spare.id);
    expect(
      swapped.inspections.filter((i) => i.type === 'Outbound').map((i) => i.rentalItemId),
      'só a inspeção daquele item cai',
    ).toEqual([soundItem]);
    const term = await authApi.get(`/api/rentals/${next.id}/handover-term`);
    expect((await readJson<{ pending: unknown }>(term)).pending, 'o termo pendente sai do ar (decisão 55)').toBeNull();

    await finishPreparation(authApi, next.id);
    expect((await transitionRental(authApi, next.id, 'Dispatched')).ok(), 'sem a inspeção da nova, não sai').toBe(false);
    await assertOk(await inspectOutbound(authApi, next.id, [lostItem]), 'inspeção da unidade nova');
    await apiTransitionRental(authApi, next.id, 'Dispatched');
  });

  test('@flow E31: the last photo a checked step or a recorded damage requires cannot be removed while the check is open; with another one sent, the first goes', async ({
    authApi,
    authPage: page,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const toys = await setupToys(authApi, tenant.tenantId, 1, 1);
    const [chair, bouncer] = [toys.chairs[0]!, toys.bouncers[0]!];
    const { rental, url } = await setupReturned(authApi, toys, [chair.id, bouncer.id]);
    const chairItem = itemIdOf(rental, chair.id);
    const chairGroup = groupOf(await apiGetReturnCheck(authApi, url), toys.chairName);
    const photoStep = itemOf(groupOf(await apiGetReturnCheck(authApi, url), toys.bouncerName), PHOTO);
    const removePhoto = (photoId: string) => authApi.delete(`/api/rentals/${rental.id}/photos/${photoId}`);

    // Regra 7: a foto do item conferido.
    const stepPhoto = await apiUploadReturnPhoto(authApi, rental.id, photoStep.id);
    await assertOk(
      await authApi.post(`${url}/items/${photoStep.id}/complete`, {
        data: { status: 'Done', confirmedUnits: 1, countedQuantity: null, notes: null },
      }),
      'conferir o item com foto',
    );
    await expectRefused(await removePhoto(stepPhoto.id), 'RentalPhoto.RequiredByReturnCheck', 'a última foto do item');
    await apiUploadReturnPhoto(authApi, rental.id, photoStep.id);
    await assertOk(await removePhoto(stepPhoto.id), 'com outra enviada, a primeira sai');

    // Regra 11: a foto do dano marcado, na tela.
    const first = await apiUploadRentalPhoto(authApi, rental.id, { context: 'InboundInspection', rentalItemId: chairItem });
    await assertOk(
      await putUnitOutcome(authApi, url, chairItem, { outcome: 'Damaged', notes: 'Encosto rachado' }),
      'marcar o dano',
    );
    const tab = await openRentalReturnTab(page, rental.id);
    await expect(tab.getByTestId(`return-check-problems-${chairGroup.id}`)).toContainText(chair.assetCode);
    await tab.getByTestId(`return-check-unit-edit-${chairItem}`).click();
    await page.getByTestId(`return-outcome-photos-gallery-remove-${first.id}`).click();
    await expect(page.getByTestId('return-outcome-photos-remove-error')).toHaveText(
      'O problema marcado nesta unidade exige foto do dano: envie outra antes de remover esta.',
    );
    await expect(page.getByTestId(`return-outcome-photos-gallery-item-${first.id}`)).toBeVisible();
    await expectRefused(await removePhoto(first.id), 'RentalPhoto.RequiredByReturnCheck', 'a última foto do dano');
    await apiUploadRentalPhoto(authApi, rental.id, { context: 'InboundInspection', rentalItemId: chairItem });
    await page.getByTestId(`return-outcome-photos-gallery-remove-${first.id}`).click();
    await expect(page.getByTestId(`return-outcome-photos-gallery-item-${first.id}`)).toHaveCount(0);
  });

  test('@flow E32: a party damage already charged and the same unit missing at the return: a second report is born with one notice, and the replacement is charged apart, with both charges in the payment plan', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(240_000);
    const toys = await setupToys(authApi, tenant.tenantId, 1, 0);
    const chair = toys.chairs[0]!;
    const paid = await setupPaidEvent(authApi, { clientId: toys.clientId, budget: { eventDate: tenantDayPlus(2) } });
    const { rental } = await setupReturned(authApi, toys, [chair.id], paid.eventId);
    const rentalItemId = itemIdOf(rental, chair.id);
    const charge = async (report: DamageReport, amount: number) =>
      assertOk(
        await resolveDamageReport(authApi, report.id, {
          resolution: 'ChargeClient',
          amount,
          dueOn: tenantDayPlus(25),
          reason: 'Cobrança da avaria (E2E)',
        }),
        `cobrar ${amount}`,
      );
    const decisionNotices = async () =>
      (await apiListNotifications(authApi)).filter((n) => n.type === 'DamageReportPendingDecision').length;

    // A ocorrência que a equipe registrou na festa vira a primeira avaria.
    const { portal } = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, paid.eventId);
    let incidentId: string;
    try {
      const res = await postMultipart(
        portal.api,
        `/api/portal/my-events/${paid.eventId}/incidents`,
        { Text: 'Encosto trincou na festa', Kind: 'EquipmentDamage', Severity: 'Moderate', UseAi: 'false' },
        null,
      );
      await assertOk(res, 'ocorrência pelo Portal');
      incidentId = (await readJson<{ id: string }>(res)).id;
    } finally {
      await portal.api.dispose();
    }
    await assertOk(
      await authApi.post(`/api/incidents/${incidentId}/convert-to-damage-report`, {
        data: { rentalItemId, equipmentUnitId: chair.id, severity: 'Moderate', liability: 'Client' },
      }),
      'converter em avaria',
    );
    const party = (await apiListDamageReports(authApi, { rentalId: rental.id })).items[0]!;
    await apiUploadRentalPhoto(authApi, rental.id, { context: 'Damage', targetId: party.id });
    await charge(party, 80);
    await expect.poll(decisionNotices, { message: 'o aviso da avaria da festa' }).toBe(1);

    await recordOutcome(authApi, rental, chair.id, 'Lost');
    await finishReturn(authApi, rental);
    const reports = (await apiListDamageReports(authApi, { rentalId: rental.id })).items;
    expect(reports, 'decisão 58: a perda abre a própria avaria').toHaveLength(2);
    expect(reports.find((r) => r.id === party.id)).toMatchObject({ kind: 'Damage', resolution: 'ChargedToClient', chargeAmount: 80 });
    const loss = reports.find((r) => r.id !== party.id)!;
    expect(loss).toMatchObject({ kind: 'Loss', severity: 'Irreparable', resolution: 'Pending' });
    await expect.poll(decisionNotices, { message: 'um aviso da perda, e só um' }).toBe(2);

    // Item 9: a perda se cobra sem foto; as duas cobranças entram no plano da festa.
    await charge(loss, 350);
    const plan = (await apiGetPaymentPlan(authApi, paid.eventId))!;
    expect(plan.installments.filter((i) => i.id !== paid.installmentId).map((i) => i.expectedAmount).sort((a, b) => a - b)).toEqual([
      80, 350,
    ]);
  });
});
