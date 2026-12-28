import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateClient, apiCreateCollaborator } from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiStartEvent,
} from '../../helpers/api-event-flow';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { timesAroundNow } from '../../helpers/event-history';
import { tenantDayPlus } from '../../helpers/rain-plan';
import {
  Rental,
  apiCreateEquipmentUnitBatch,
  apiCreateRental,
  apiGetRental,
  apiListDamageReports,
  apiListRentalPhotos,
  photoFile,
  putRentalLogistics,
} from '../../helpers/rental-preparation';
import { apiErrorCodes, assertOk } from '../../helpers/response';
import {
  COSTUME_STEP,
  EventReturnCheck,
  PartyMaterial,
  RentalReturnCheck,
  TUNNEL_STEP,
  apiCompleteReturnCheck,
  apiGetReturnCheck,
  apiResolveEventReturnItems,
  apiResolveRentalReturnItems,
  apiStartReturnCheck,
  eventGroupOf,
  fillUnitProblem,
  itemOf,
  openRentalReturnTab,
  returnCheckLot,
  returnCheckUrl,
  setupPartyMaterial,
  setupReturnParty,
  submitUnitProblem,
} from '../../helpers/return-check';
import { RoleSession, loginAsRole, loginPortalCollaborator, openSessionPage } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';
import { createReturnCheckType, takeRentalToUse } from '../../seeds/lib/return-check';

/**
 * Fluxo: negócio 13.17 — Conferência da volta no Portal
 * Diagrama: docs/fluxos/negocio-13.17-conferencia-da-volta-no-portal.mmd
 * Plano: docs/implementados/PLANO-CONFERENCIA-AO-GUARDAR.md §7 (CG-E)
 *
 * Registro e2e: E5 (a equipe confere e conclui), E19 (foto do dano e quem desfaz a marca
 * de quem) e E20 (o Início junta as duas; quem só consulta e quem é recusado). O aviso
 * que abre a conferência, da E20, está no `45-conferencia-da-volta-pelo-horario.spec.ts`.
 *
 * O spec afirma o plano; divergência é falha de código, não de asserção.
 */

const SEAT = 'Assento e encosto sem rachadura';
const DRY = 'Lona seca antes de dobrar';
const PHOTO = 'Fotografar a lona aberta';
const STAKE = 'Estaca';
const NOT_YOURS = 'Só quem marcou ou quem conclui pode desfazer.';

interface Member extends RoleSession {
  collaboratorId: string;
  name: string;
}

async function setupMember(api: APIRequestContext, tenantId: string, name: string): Promise<Member> {
  const fullName = `${name} ${returnCheckLot(api).id}`;
  const collaborator = await apiCreateCollaborator(api, { name: fullName });
  return { ...(await loginPortalCollaborator(tenantId, collaborator.id)), collaboratorId: collaborator.id, name: fullName };
}

/** Os tipos da retirada: a cadeirinha com um passo e, se pedido, o pula-pula com foto e estacas. */
async function setupToyTypes(api: APIRequestContext): Promise<{ chairName: string; bouncerName: string; chairTypeId: string; bouncerTypeId: string }> {
  const lot = returnCheckLot(api);
  const chairName = `Cadeirinha do Portal ${lot.id}`;
  const bouncerName = `Pula-pula do Portal ${lot.id}`;
  return {
    chairName,
    bouncerName,
    chairTypeId: await createReturnCheckType(lot, {
      name: chairName,
      code: 'CPO',
      category: 'Furniture',
      steps: [{ title: SEAT, category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
    }),
    bouncerTypeId: await createReturnCheckType(lot, {
      name: bouncerName,
      code: 'PPO',
      category: 'Inflatable',
      stakes: 8,
      steps: [
        { title: DRY, category: 'Cleaning', isMandatory: true, requiresPhoto: false, failAction: 'RequireCleaning' },
        { title: PHOTO, category: 'Safety', isMandatory: true, requiresPhoto: true, failAction: 'OpenDamage' },
      ],
    }),
  };
}

/** Locação em uso, entregue ontem e com a retirada hoje às 23:00 (o horário não abre a conferência sozinho). */
async function setupRentalInUse(api: APIRequestContext, unitIds: string[], crew: Member[]): Promise<Rental> {
  const { id } = await apiCreateRental(api, {
    clientId: (await apiCreateClient(api)).id,
    deliveryDate: tenantDayPlus(-1),
    unitIds,
    pickupDate: tenantDayPlus(0),
    pickupTime: '23:00:00',
  });
  await assertOk(
    await putRentalLogistics(api, id, [
      { kind: 'Pickup', crew: crew.map((m, i) => ({ collaboratorId: m.collaboratorId, isDriver: i === 0 })) },
    ]),
    'equipe da retirada',
  );
  await takeRentalToUse(returnCheckLot(api), id);
  return apiGetRental(api, id);
}

/** Festa de agora (o Portal só encerra perto do horário dela), em andamento: o primeiro é o líder confirmado, os do meio confirmam e `invited` não responde. */
async function setupStartedParty(
  api: APIRequestContext,
  material: PartyMaterial,
  confirmed: Member[],
  invited?: Member,
): Promise<string> {
  const eventId = await setupReturnParty(api, material, timesAroundNow());
  for (const [i, member] of [...confirmed, ...(invited ? [invited] : [])].entries()) {
    await apiAssignCollaborator(api, eventId, member.collaboratorId, { isLeader: i === 0, overrideReason: 'Escala da festa (E2E)' });
    if (member !== invited) await apiConfirmCollaborator(api, eventId, member.collaboratorId);
  }
  await apiStartEvent(api, eventId);
  return eventId;
}

/** "Iniciar conferência" da locação pelo Portal, que devolve a conferência dentro da retirada. */
async function apiStartPortalRental(portalApi: APIRequestContext, rentalId: string): Promise<RentalReturnCheck> {
  const url = returnCheckUrl.portalRental(rentalId);
  return (await apiStartReturnCheck<{ check: RentalReturnCheck }>(portalApi, url)).check;
}

function completeItem(api: APIRequestContext, url: string, itemId: string, data: Record<string, unknown>): Promise<APIResponse> {
  return api.post(`${url}/items/${itemId}/complete`, { data: { status: 'Done', notes: null, ...data } });
}

async function expectRefused(res: APIResponse, status: number, code: string, label: string): Promise<void> {
  expect(res.status(), label).toBe(status);
  expect(await apiErrorCodes(res), label).toContain(code);
}

async function openPortalReturn(page: Page, rentalId: string): Promise<void> {
  await page.goto(`/portal/rental-returns/${rentalId}`);
  await expect(page.getByTestId('portal-rental-return-detail')).toBeVisible({ timeout: 30_000 });
}

test.describe('Negócio 13.17 — Conferência da volta no Portal', () => {
  test('@flow E5: the pickup driver starts, checks with photo and count and completes in the Portal, and the manager sees "(equipe)"; who is out of the pickup crew does not see it', async ({
    authApi,
    authPage,
    tenant,
    browser,
  }) => {
    test.setTimeout(300_000);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    await apiCompleteOnboarding(authApi);
    const types = await setupToyTypes(authApi);
    const chairs = await apiCreateEquipmentUnitBatch(authApi, { equipmentTypeId: types.chairTypeId, quantity: 4, assetCodePrefix: 'CPO-' });
    const bouncers = await apiCreateEquipmentUnitBatch(authApi, { equipmentTypeId: types.bouncerTypeId, quantity: 1, assetCodePrefix: 'PPO-' });
    const driver = await setupMember(authApi, tenant.tenantId, 'Motorista da Retirada');
    const outsider = await setupMember(authApi, tenant.tenantId, 'Fora da Retirada');
    const rental = await setupRentalInUse(authApi, [...chairs, ...bouncers].map((u) => u.id), [driver]);

    const { page, context } = await openSessionPage(browser, driver.tokens);
    const other = await openSessionPage(browser, outsider.tokens);
    try {
      await page.goto('/portal/profile');
      await page.getByTestId('portal-profile-rental-returns-link').click();
      const entry = page.getByTestId(`portal-rental-return-${rental.id}`);
      await expect(entry).toContainText('Conferência por iniciar');
      await entry.click();
      await page.getByTestId('portal-rental-return-start').click();
      await expect(snack(page, 'Conferência iniciada.')).toBeVisible();
      await expect(page.getByTestId('portal-rental-return-mandatory-pending')).toHaveText('Faltam 4 itens obrigatórios da conferência.');

      const check = await apiGetReturnCheck(authApi, returnCheckUrl.rental(rental.id));
      const chairGroup = check.groups.find((g) => g.typeName === types.chairName)!;
      const bouncerGroup = check.groups.find((g) => g.typeName === types.bouncerName)!;
      const seat = itemOf(chairGroup, SEAT);
      const dry = itemOf(bouncerGroup, DRY);
      const photo = itemOf(bouncerGroup, PHOTO);
      const stake = itemOf(bouncerGroup, STAKE);

      await expect(page.getByTestId(`portal-rental-return-confirm-${seat.id}`)).toContainText('Conferi as 4');
      await page.getByTestId(`portal-rental-return-confirm-${seat.id}`).click();
      await expect(page.getByTestId(`portal-rental-return-item-${seat.id}`)).toContainText(driver.name);
      await page.getByTestId(`portal-rental-return-confirm-${dry.id}`).click();
      await expect(page.getByTestId(`portal-rental-return-item-${dry.id}`)).toContainText(driver.name);

      const photoInput = page.getByTestId(`portal-rental-return-photos-${photo.id}-input`);
      if ((await photoInput.count()) === 0) await page.getByTestId(`portal-rental-return-photos-toggle-${photo.id}`).click();
      await photoInput.setInputFiles(photoFile());
      await expect
        .poll(async () => (await apiListRentalPhotos(authApi, rental.id)).filter((p) => p.context === 'ReturnCheck').length)
        .toBe(1);
      await page.getByTestId(`portal-rental-return-confirm-${photo.id}`).click();
      await expect(page.getByTestId(`portal-rental-return-item-${photo.id}`)).toContainText(driver.name);

      await page.getByTestId(`portal-rental-return-count-${stake.id}`).fill('8');
      await page.getByTestId(`portal-rental-return-count-save-${stake.id}`).click();
      await expect(page.getByTestId(`portal-rental-return-item-${stake.id}`)).toContainText(driver.name);

      await page.getByTestId('portal-rental-return-complete').click();
      await expect(page.getByTestId('complete-return-check-ok')).toHaveText('5 unidades voltaram sem problema.');
      await page.getByTestId('complete-return-check-confirm').click();
      await expect(page.getByTestId('portal-rental-return-read-only')).toContainText(`Concluída por: ${driver.name}`);

      const tab = await openRentalReturnTab(authPage, rental.id);
      await expect(tab.getByTestId('return-check-completed')).toContainText(`${driver.name} (equipe)`);

      // §7, regra 2: fora da perna da retirada, o mesmo 404 na leitura e na escrita.
      const url = returnCheckUrl.portalRental(rental.id);
      await expectRefused(await outsider.api.get(url), 404, 'RentalReturnCheck.NotFound', 'leitura');
      await expectRefused(await outsider.api.post(`${url}/start`), 404, 'RentalReturnCheck.NotFound', 'escrita');
      await other.page.goto('/portal/rental-returns');
      await expect(other.page.getByTestId('portal-rental-returns-empty')).toBeVisible({ timeout: 30_000 });
      await openPortalReturn(other.page, rental.id);
      await expect(other.page.getByTestId('portal-rental-return-not-found')).toHaveText('Esta conferência não está mais com você.');
    } finally {
      await context.close();
      await other.context.close();
      await driver.api.dispose();
      await outsider.api.dispose();
    }
  });

  test('@flow E5: at the party the colleague checks the material and only the leader completes, after finishing the party', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(300_000);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    await apiCompleteOnboarding(authApi);
    const material = await setupPartyMaterial(authApi);
    const leader = await setupMember(authApi, tenant.tenantId, 'Líder da Festa');
    const colleague = await setupMember(authApi, tenant.tenantId, 'Colega da Festa');
    const eventId = await setupStartedParty(authApi, material, [leader, colleague]);
    const url = returnCheckUrl.portalEvent(eventId);

    const mine = await openSessionPage(browser, colleague.tokens);
    const boss = await openSessionPage(browser, leader.tokens);
    try {
      const page = mine.page;
      await page.goto(`/portal/events/${eventId}`);
      await page.getByTestId('portal-event-return-check-start').click();
      await expect(page.getByTestId('portal-event-return-check-mandatory-pending')).toBeVisible();
      const check = await apiGetReturnCheck<EventReturnCheck>(colleague.api, url);
      const costume = eventGroupOf(check, material.costume.id);
      const step = itemOf(costume, COSTUME_STEP);
      await expect(page.getByTestId(`portal-event-return-check-confirm-${step.id}`)).toContainText('Conferi as 12');
      await page.getByTestId(`portal-event-return-check-confirm-${step.id}`).click();
      await expect(page.getByTestId(`portal-event-return-check-item-${step.id}`)).toContainText(colleague.name);
      await apiResolveEventReturnItems(colleague.api, url);
      await page.goto(`/portal/events/${eventId}`);
      await expect(page.getByTestId('portal-event-return-check-leader-only')).toHaveText('Só o líder da festa conclui a conferência.');
      await expect(page.getByTestId('portal-event-return-check-complete')).toHaveCount(0);
      await expectRefused(await colleague.api.post(`${url}/complete`), 403, 'EventReturnCheck.LeaderOnly', 'colega conclui');

      await expectRefused(await leader.api.post(`${url}/complete`), 409, 'EventReturnCheck.EventNotCompleted', 'antes de encerrar');
      await boss.page.goto(`/portal/events/${eventId}`);
      const complete = boss.page.getByTestId('portal-event-return-check-complete');
      await expect(boss.page.getByTestId('portal-event-return-check-event-not-completed')).toHaveText(
        'Encerre a festa antes de concluir a conferência da volta.',
      );
      await expect(complete).toBeDisabled();
      await boss.page.getByTestId('portal-event-detail-finish').click();
      await expect(complete, 'encerrada, o botão liga sem recarregar').toBeEnabled();
      await complete.click();
      await boss.page.getByTestId('complete-event-return-check-confirm').click();
      await expect(boss.page.getByTestId('portal-event-return-check-read-only')).toContainText(`Concluída por: ${leader.name}`);
      await expect(boss.page.getByTestId('portal-event-return-check-stock')).toContainText('tudo voltou, lançado na conferência de estoque');
    } finally {
      await mine.context.close();
      await boss.context.close();
      await leader.api.dispose();
      await colleague.api.dispose();
    }
  });

  test('@flow E19: at the pickup the photo of the damage survives giving up and reopening the unit, one undoes the mark of the other, nobody undoes the office, completing opens the damage, and the office completing with the screen open leaves the Portal read only', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(360_000);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    await apiCompleteOnboarding(authApi);
    const types = await setupToyTypes(authApi);
    const chairs = await apiCreateEquipmentUnitBatch(authApi, { equipmentTypeId: types.chairTypeId, quantity: 5, assetCodePrefix: 'CPO-' });
    const driver = await setupMember(authApi, tenant.tenantId, 'Motorista da Retirada');
    const helper = await setupMember(authApi, tenant.tenantId, 'Ajudante da Retirada');
    const rental = await setupRentalInUse(authApi, chairs.slice(0, 4).map((u) => u.id), [driver, helper]);
    const url = returnCheckUrl.portalRental(rental.id);
    const group = (await apiStartPortalRental(driver.api, rental.id)).groups[0]!;
    const seat = itemOf(group, SEAT);
    const broken = chairs[0]!;

    const { page, context } = await openSessionPage(browser, driver.tokens);
    try {
      // A foto sobe antes de registrar; desistir e reabrir a mesma unidade a mantém.
      await openPortalReturn(page, rental.id);
      const gallery = page.locator('[data-testid^="return-outcome-photos-gallery-item-"]');
      await page.getByTestId(`portal-rental-return-problem-${group.id}`).click();
      await fillUnitProblem(page, {
        assetCode: broken.assetCode,
        outcome: 'Danificado (precisa de conserto)',
        notes: 'Encosto quebrado',
        photo: true,
      });
      await expect(gallery).toHaveCount(1);
      await page.getByTestId('return-outcome-cancel').click();
      await expect(page.getByTestId('return-outcome-title')).toBeHidden();
      await page.getByTestId(`portal-rental-return-problem-${group.id}`).click();
      await fillUnitProblem(page, {
        assetCode: broken.assetCode,
        outcome: 'Danificado (precisa de conserto)',
        notes: 'Encosto quebrado',
      });
      await expect(gallery, 'a foto já está lá').toHaveCount(1);
      await submitUnitProblem(page);
      const item = rental.items.find((i) => i.equipmentUnitId === broken.id)!;
      await expect(page.getByTestId(`portal-rental-return-unit-${item.id}`)).toContainText('Encosto quebrado');

      // Na retirada, qualquer um da equipe desfaz a marca do outro.
      const itemRow = page.getByTestId(`portal-rental-return-item-${seat.id}`);
      await assertOk(await completeItem(helper.api, url, seat.id, { confirmedUnits: 4 }), 'marca do ajudante');
      await openPortalReturn(page, rental.id);
      await expect(itemRow).toContainText(helper.name);
      await page.getByTestId(`portal-rental-return-reopen-${seat.id}`).click();
      await expect(page.getByTestId(`portal-rental-return-item-status-${seat.id}`)).toHaveText('Pendente');
      await page.getByTestId(`portal-rental-return-confirm-${seat.id}`).click();
      await expect(itemRow).toContainText(driver.name);

      // O escritório refaz a marca com a tela do motorista aberta: ela não é mais dele.
      const office = returnCheckUrl.rental(rental.id);
      await assertOk(await authApi.post(`${office}/items/${seat.id}/reopen`), 'escritório reabre');
      await assertOk(await completeItem(authApi, office, seat.id, { confirmedUnits: 4, countedQuantity: null }), 'escritório marca');
      await page.getByTestId(`portal-rental-return-reopen-${seat.id}`).click();
      await expect(snack(page, NOT_YOURS)).toBeVisible();
      await expect(itemRow).toContainText('escritório');
      await expect(page.getByTestId(`portal-rental-return-reopen-${seat.id}`)).toHaveCount(0);
      await expectRefused(await helper.api.post(`${url}/items/${seat.id}/reopen`), 403, 'RentalReturnCheck.NotYourMark', 'ajudante');

      await page.getByTestId('portal-rental-return-complete').click();
      await page.getByTestId('complete-return-check-confirm').click();
      await expect(page.getByTestId('portal-rental-return-read-only')).toContainText(`Concluída por: ${driver.name}`);
      const reports = (await apiListDamageReports(authApi, { rentalId: rental.id })).items;
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ equipmentUnitId: broken.id, kind: 'Damage', resolution: 'Pending' });
      const photos = (await apiListRentalPhotos(authApi, rental.id)).filter((p) => p.context === 'InboundInspection');
      expect(photos.map((p) => p.rentalItemId), 'uma foto só, a da unidade').toEqual([item.id]);

      // Outra locação: o escritório conclui com a tela da equipe aberta.
      const second = await setupRentalInUse(authApi, [chairs[4]!.id], [driver, helper]);
      const secondUrl = returnCheckUrl.rental(second.id);
      const opened = await apiStartPortalRental(driver.api, second.id);
      await openPortalReturn(page, second.id);
      const onlyStep = itemOf(opened.groups[0]!, SEAT);
      await page.getByTestId(`portal-rental-return-confirm-${onlyStep.id}`).click();
      await expect(page.getByTestId('portal-rental-return-complete')).toBeEnabled();
      await apiResolveRentalReturnItems(authApi, second.id);
      await apiCompleteReturnCheck(authApi, secondUrl);
      await page.getByTestId('portal-rental-return-complete').click();
      await page.getByTestId('complete-return-check-confirm').click();
      await expect(page.getByText('A conferência já foi concluída. Se algo mudou, avise o escritório.').first()).toBeVisible();
      await expect(page.getByTestId('portal-rental-return-read-only')).toContainText('Concluída por: escritório');
      await expect(page.getByTestId(`portal-rental-return-reopen-${onlyStep.id}`)).toHaveCount(0);
      await expect(page.getByTestId('portal-rental-return-complete')).toHaveCount(0);
    } finally {
      await context.close();
      await driver.api.dispose();
      await helper.api.dispose();
    }
  });

  test('@flow E19: at the party only the author or the leader undoes a mark, and nobody of the team undoes the one of the office', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(240_000);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    await apiCompleteOnboarding(authApi);
    const material = await setupPartyMaterial(authApi);
    const leader = await setupMember(authApi, tenant.tenantId, 'Líder da Festa');
    const colleague = await setupMember(authApi, tenant.tenantId, 'Colega da Festa');
    const eventId = await setupStartedParty(authApi, material, [leader, colleague]);
    const url = returnCheckUrl.portalEvent(eventId);
    try {
      const check = await apiStartReturnCheck<EventReturnCheck>(leader.api, url);
      const costume = itemOf(eventGroupOf(check, material.costume.id), COSTUME_STEP).id;
      const tunnel = itemOf(eventGroupOf(check, material.tunnel.id), TUNNEL_STEP).id;
      const reopen = (api: APIRequestContext, itemId: string) => api.post(`${url}/items/${itemId}/reopen`);

      await assertOk(await completeItem(colleague.api, url, costume, { confirmedQuantity: 12 }), 'colega marca');
      await assertOk(await reopen(leader.api, costume), 'o líder desfaz a do colega');
      await assertOk(await completeItem(leader.api, url, costume, { confirmedQuantity: 12 }), 'líder marca');
      await expectRefused(await reopen(colleague.api, costume), 403, 'EventReturnCheck.NotYourMark', 'colega × líder');
      await assertOk(await completeItem(colleague.api, url, tunnel, { confirmedQuantity: null }), 'colega marca o túnel');
      await assertOk(await reopen(colleague.api, tunnel), 'o autor desfaz a própria');

      await assertOk(
        await completeItem(authApi, returnCheckUrl.event(eventId), tunnel, { confirmedQuantity: null }),
        'escritório marca o túnel',
      );
      await expectRefused(await reopen(leader.api, tunnel), 403, 'EventReturnCheck.NotYourMark', 'líder × escritório');
      await expectRefused(await reopen(colleague.api, tunnel), 403, 'EventReturnCheck.NotYourMark', 'colega × escritório');
    } finally {
      await leader.api.dispose();
      await colleague.api.dispose();
    }
  });

  test('@flow E20: the Portal home joins the open checks of rental and party; a pending assignment only reads; an account without a collaborator, the manager and another company are refused', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(360_000);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    await apiCompleteOnboarding(authApi);
    const types = await setupToyTypes(authApi);
    const chairs = await apiCreateEquipmentUnitBatch(authApi, { equipmentTypeId: types.chairTypeId, quantity: 2, assetCodePrefix: 'CPO-' });
    const leader = await setupMember(authApi, tenant.tenantId, 'Líder da Festa');
    const invited = await setupMember(authApi, tenant.tenantId, 'Convidado da Festa');
    const rental = await setupRentalInUse(authApi, [chairs[0]!.id], [leader]);
    const notStarted = await setupRentalInUse(authApi, [chairs[1]!.id], [leader]);
    const eventId = await setupStartedParty(authApi, await setupPartyMaterial(authApi), [leader], invited);
    const rentalUrl = returnCheckUrl.portalRental(rental.id);
    const eventUrl = returnCheckUrl.portalEvent(eventId);
    await apiStartReturnCheck(leader.api, rentalUrl);
    const check = await apiStartReturnCheck<EventReturnCheck>(leader.api, eventUrl);

    const manager = await loginAsRole(tenant.tenantId, 'Manager');
    const company = await signupNewTenant();
    const companyApi = await createBearerApiContext(company.accessToken);
    enableFeatureFlagDirect(company.tenantId, 'feature_equipment_rental');
    const stranger = await setupMember(companyApi, company.tenantId, 'Colaborador de Outra Empresa');
    const mine = await openSessionPage(browser, leader.tokens);
    const waiting = await openSessionPage(browser, invited.tokens);
    try {
      const { page } = mine;
      await page.goto('/portal');
      const card = page.getByTestId('home-card-return-checks');
      await expect(page.getByTestId('home-card-count-return-checks')).toHaveText('2', { timeout: 30_000 });
      await expect(card.getByTestId(`portal-home-return-check-${rental.id}`)).toContainText('locação');
      await expect(card.getByTestId(`portal-home-return-check-${eventId}`)).toContainText('festa');
      await expect(card.getByTestId(`portal-home-return-check-${notStarted.id}`), 'por iniciar não aparece').toHaveCount(0);
      await card.getByTestId(`portal-home-return-check-${rental.id}`).getByRole('link').click();
      await page.waitForURL(new RegExp(`/portal/rental-returns/${rental.id}`));
      await page.goBack();
      await card.getByTestId(`portal-home-return-check-${eventId}`).getByRole('link').click();
      await page.waitForURL(new RegExp(`/portal/events/${eventId}`));
      await expect(page.getByTestId('portal-event-return-check')).toBeVisible();

      // Escala sem resposta: lê, não escreve.
      const step = check.groups[0]!.items[0]!;
      await waiting.page.goto(`/portal/events/${eventId}`);
      await expect(waiting.page.getByTestId('portal-event-return-check-confirm-hint')).toHaveText(
        'Confirme a escala para conferir o material.',
        { timeout: 30_000 },
      );
      await expect(waiting.page.getByTestId(`portal-event-return-check-item-${step.id}`)).toContainText(step.title);
      await expect(waiting.page.getByTestId('portal-event-return-check').getByRole('button')).toHaveCount(0);
      await expectRefused(
        await completeItem(invited.api, eventUrl, step.id, { confirmedQuantity: check.groups[0]!.presentQuantity }),
        403,
        'Portal.AssignmentNotConfirmed',
        'escala pendente',
      );

      for (const url of [rentalUrl, eventUrl]) {
        // O dono tem a permissão do Portal, mas não é um colaborador; o Gerente não a tem.
        await expectRefused(await authApi.get(url), 403, 'Portal.NotLinked', `sem vínculo: ${url}`);
        await expectRefused(await authApi.post(`${url}/complete`), 403, 'Portal.NotLinked', `sem vínculo conclui: ${url}`);
        expect((await manager.api.get(url)).status(), `gestor: ${url}`).toBe(403);
        expect((await manager.api.post(`${url}/complete`)).status(), `gestor conclui: ${url}`).toBe(403);
      }
      await expectRefused(await stranger.api.get(rentalUrl), 404, 'RentalReturnCheck.NotFound', 'outra empresa: locação');
      await expectRefused(await stranger.api.get(eventUrl), 404, 'Portal.EventNotFound', 'outra empresa: festa');
      expect((await apiGetReturnCheck(authApi, returnCheckUrl.rental(rental.id))).status, 'nada mudou').toBe('Pending');
    } finally {
      await mine.context.close();
      await waiting.context.close();
      for (const api of [leader.api, invited.api, manager.api, stranger.api, companyApi]) await api.dispose();
    }
  });

  test('@flow E20: without the rental add-on the shortcut of the profile is gone and the check of the party works as usual', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(240_000);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    await apiCompleteOnboarding(authApi);
    const leader = await setupMember(authApi, tenant.tenantId, 'Líder da Festa');
    const eventId = await setupStartedParty(authApi, await setupPartyMaterial(authApi), [leader]);
    await apiCompleteEvent(authApi, eventId);
    const url = returnCheckUrl.portalEvent(eventId);
    const { page, context } = await openSessionPage(browser, leader.tokens);
    try {
      await page.goto('/portal/profile');
      await expect(page.getByTestId('portal-profile')).toBeVisible({ timeout: 30_000 });
      await page.goto('/portal/rental-returns');
      await page.waitForURL(/\/portal\/?$/);
      await page.goto('/portal/profile');
      await expect(page.getByTestId('portal-profile')).toBeVisible();
      await expect(page.getByTestId('portal-profile-rental-returns-link')).toHaveCount(0);

      await page.goto(`/portal/events/${eventId}`);
      await page.getByTestId('portal-event-return-check-start').click();
      await expect(page.getByTestId('portal-event-return-check-mandatory-pending')).toBeVisible();
      await apiResolveEventReturnItems(leader.api, url);
      await page.goto(`/portal/events/${eventId}`);
      await page.getByTestId('portal-event-return-check-complete').click();
      await page.getByTestId('complete-event-return-check-confirm').click();
      await expect(page.getByTestId('portal-event-return-check-read-only')).toContainText(`Concluída por: ${leader.name}`);
    } finally {
      await context.close();
      await leader.api.dispose();
    }
  });
});
