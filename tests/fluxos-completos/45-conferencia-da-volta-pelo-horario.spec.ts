import { APIRequestContext, mergeTests } from '@playwright/test';
import { authTest, expect } from '../../fixtures/auth.fixture';
import { superAdminTest } from '../../fixtures/super-admin.fixture';
import {
  NotificationItem,
  apiCompleteOnboarding,
  apiCreateClient,
  apiCreateCollaborator,
  apiListNotifications,
} from '../../helpers/api-entities';
import {
  apiAssignCollaborator,
  apiCompleteEvent,
  apiConfirmCollaborator,
  apiStartEvent,
} from '../../helpers/api-event-flow';
import { enableFeatureFlagDirect, seedWhatsappChannelDirect } from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import {
  Rental,
  apiCreateEquipmentUnitBatch,
  apiCreateRental,
  apiGetRental,
  apiTransitionRental,
  putRentalLogistics,
} from '../../helpers/rental-preparation';
import { assertOk } from '../../helpers/response';
import {
  EventReturnCheck,
  PartyMaterial,
  apiAddEventOutcome,
  apiCompleteReturnCheck,
  apiGetReturnCheck,
  apiResolveEventReturnItems,
  apiResolveRentalReturnItems,
  eventGroupOf,
  putUnitOutcome,
  returnCheckLot,
  returnCheckUrl,
  setupPartyMaterial,
  setupReturnParty,
} from '../../helpers/return-check';
import { loginPortalCollaborator, openSessionPage } from '../../helpers/setup-flows';
import { fakeTextsTo, receiveInbound, uniquePhoneE164 } from '../../helpers/whatsapp-flow';
import { apiRunWorkerNow, waitForWorkerCycleAfter } from '../../helpers/workers';
import { createReturnCheckType, takeRentalToUse } from '../../seeds/lib/return-check';

/**
 * Fluxo: fluxos-completos/45 — Conferência da volta que abre pelo horário
 * Diagrama: docs/fluxos/completo-45-conferencia-da-volta-pelo-horario.mmd
 * Plano: docs/implementados/PLANO-CONFERENCIA-AO-GUARDAR.md §6 (CG-D)
 *
 * Registro e2e: E4 (a retirada passou), E17 (a festa acabou) e a parte do aviso da E20
 * (o aviso da locação abre a conferência no Portal).
 *
 * [NOTA] O relógio não se simula no e2e: as locações e as festas nascem com o horário no
 * passado e o `ReturnCheckDueWorker` roda pelo "Rodar agora" do painel. Os avisos esperam
 * das 22h às 8h no fuso da empresa (`NoticeQuietHours` do back): das 21:45 às 8h os testes
 * são pulados, porque o aviso não sairia ou o teste poderia atravessar as 22h.
 *
 * O spec afirma o plano; divergência é falha de código, não de asserção.
 */

const test = mergeTests(authTest, superAdminTest);

const WORKER = 'ReturnCheckDueWorker';
/** Despertar do worker (até 60 s) + consulta do pedido (até 50 s) + o ciclo, com folga. */
const WORKER_POLL = { timeout: 240_000, intervals: [5_000] };

const TEST_TIMEOUT = 900_000;

/** O instante de `hours` horas atrás, na hora cheia do fuso da empresa. */
function tenantHoursAgo(hours: number): { date: string; time: string } {
  const at = new Date(Date.now() - hours * 3_600_000);
  const timeZone = 'America/Sao_Paulo';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(at);
  return { date, time: `${hour}:00` };
}

/** Locação "Em uso" de uma cadeirinha, com a retirada `hoursAgo` horas atrás e a entrega na véspera dela. */
async function setupPastPickup(
  api: APIRequestContext,
  input: { clientId: string; unitId: string; hoursAgo: number; driverId?: string },
): Promise<Rental> {
  const pickup = tenantHoursAgo(input.hoursAgo);
  const { id } = await apiCreateRental(api, {
    clientId: input.clientId,
    deliveryDate: tenantHoursAgo(input.hoursAgo + 24).date,
    unitIds: [input.unitId],
    pickupDate: pickup.date,
    pickupTime: `${pickup.time}:00`,
  });
  if (input.driverId) {
    await assertOk(
      await putRentalLogistics(api, id, [{ kind: 'Pickup', crew: [{ collaboratorId: input.driverId, isDriver: true }] }]),
      'equipe da retirada',
    );
  }
  await takeRentalToUse(returnCheckLot(api), id);
  return apiGetRental(api, id);
}

async function setupChairs(api: APIRequestContext, quantity: number) {
  const lot = returnCheckLot(api);
  const equipmentTypeId = await createReturnCheckType(lot, {
    name: `Cadeirinha da volta ${lot.id}`,
    code: 'HVO',
    category: 'Furniture',
    steps: [
      { title: 'Assento e encosto sem rachadura', category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' },
    ],
  });
  return apiCreateEquipmentUnitBatch(api, { equipmentTypeId, quantity, assetCodePrefix: 'HVO-' });
}

/** O silêncio dos avisos (22h às 8h) vale agora ou começa nos 15 min que o teste pode levar. */
function isNearQuietHours(): boolean {
  const now = tenantHoursAgo(0).time;
  const latestEnd = tenantHoursAgo(-TEST_TIMEOUT / 3_600_000).time;
  return now < '08:00' || now >= '22:00' || latestEnd >= '22:00';
}

/** Festa encerrada há `hoursAgo` horas; a que viraria o dia termina às 23:59 do dia em que começou. */
function setupPastParty(api: APIRequestContext, material: PartyMaterial, hoursAgo: number): Promise<string> {
  const start = tenantHoursAgo(hoursAgo + 2);
  const end = tenantHoursAgo(hoursAgo);
  return setupReturnParty(api, material, {
    eventDate: start.date,
    startTime: start.time,
    endTime: end.date === start.date ? end.time : '23:59',
  });
}

/** Os avisos do sino sobre a locação ou a festa, do tipo dado. */
async function noticesOf(api: APIRequestContext, type: string, contextEntityId: string): Promise<NotificationItem[]> {
  return (await apiListNotifications(api)).filter((n) => n.type === type && n.contextEntityId === contextEntityId);
}

test.describe('Fluxo completo 45 — Conferência da volta que abre pelo horário', () => {
  test.skip(
    () => isNearQuietHours(),
    'Os avisos da conferência da volta esperam das 22h às 8h (America/Sao_Paulo); rode entre 8h e 21:45.',
  );

  test('@flow E4: past the pickup the worker opens the check without changing the rental, notifies the crew in the Portal and on WhatsApp and the managers; without a crew only the managers; the late one notifies the manager once; E20: the notice opens the check in the Portal', async ({
    authApi,
    tenant,
    superAdminApi,
    browser,
  }) => {
    test.setTimeout(TEST_TIMEOUT);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    enableFeatureFlagDirect(tenant.tenantId, 'feature_whatsapp');
    const phoneNumberId = seedWhatsappChannelDirect(tenant.tenantId);
    await apiCompleteOnboarding(authApi);

    // O motorista já falou com o número da empresa: a janela de 24 h está aberta.
    const phone = uniquePhoneE164();
    const driver = await apiCreateCollaborator(authApi, { phone });
    const portal = await loginPortalCollaborator(tenant.tenantId, driver.id);
    await receiveInbound(phoneNumberId, phone, 'Oi, sou da equipe');

    const since = new Date().toISOString();
    const clientId = (await apiCreateClient(authApi)).id;
    const chairs = await setupChairs(authApi, 3);
    const recent = await setupPastPickup(authApi, { clientId, unitId: chairs[0]!.id, hoursAgo: 2, driverId: driver.id });
    const late = await setupPastPickup(authApi, { clientId, unitId: chairs[1]!.id, hoursAgo: 40 });
    const old = await setupPastPickup(authApi, { clientId, unitId: chairs[2]!.id, hoursAgo: 96 });

    try {
      await apiRunWorkerNow(superAdminApi, WORKER);
      await expect
        .poll(async () => (await noticesOf(authApi, 'ReturnCheckOverdue', late.id)).length, WORKER_POLL)
        .toBe(1);
      await expect
        .poll(async () => (await fakeTextsTo(phone, since)).filter((t) => t.includes(recent.rentalNumber)).length, WORKER_POLL)
        .toBe(1);

      for (const rental of [recent, late]) {
        const check = await apiGetReturnCheck(authApi, returnCheckUrl.rental(rental.id));
        expect(check, `conferência de ${rental.rentalNumber}`).toMatchObject({ exists: true, status: 'Pending', openedBy: 'Schedule' });
        expect((await apiGetRental(authApi, rental.id)).status, 'o gatilho não muda a situação').toBe('InUse');
      }
      expect(
        (await apiGetReturnCheck(authApi, returnCheckUrl.rental(old.id))).exists,
        'só abre o que venceu nas últimas 48 h',
      ).toBe(false);

      // Um segundo ciclo inteiro não repete nada (§6, regra 1).
      await apiRunWorkerNow(superAdminApi, WORKER);
      await waitForWorkerCycleAfter(superAdminApi, WORKER, Date.now(), { timeout: 240_000 });

      const [due] = await noticesOf(authApi, 'ReturnCheckDue', recent.id);
      expect(due!.title).toBe(`Conferência da volta: ${recent.rentalNumber}`);
      expect(due!.message).toBe(`Ao guardar o pedido ${recent.rentalNumber}: confira 1 brinquedo.`);
      expect(await noticesOf(authApi, 'ReturnCheckDue', recent.id)).toHaveLength(1);
      expect(await noticesOf(authApi, 'ReturnCheckDue', late.id), 'sem equipe, o gestor é avisado').toHaveLength(1);
      const overdue = await noticesOf(authApi, 'ReturnCheckOverdue', late.id);
      expect(overdue, 'o atraso avisa uma vez').toHaveLength(1);
      expect(overdue[0]!.title).toBe(`Conferência da volta atrasada: ${late.rentalNumber}`);
      expect(overdue[0]!.message).toMatch(new RegExp(`pedido ${late.rentalNumber} segue aberta há \\d+ h\\.`));
      expect(await noticesOf(authApi, 'ReturnCheckOverdue', recent.id), 'ainda não passou de 24 h').toHaveLength(0);
      const everything = (await apiListNotifications(authApi)).filter((n) => n.contextEntityId === old.id && n.type.startsWith('ReturnCheck'));
      expect(everything, 'fora da janela, nenhum aviso').toHaveLength(0);

      const texts = (await fakeTextsTo(phone, since)).filter((t) => t.includes('LOC-'));
      expect(texts, 'um WhatsApp só, e só da locação dele').toHaveLength(1);
      expect(texts[0]).toContain(`Ao guardar o pedido ${recent.rentalNumber}: confira 1 brinquedo.`);

      const mine = (await apiListNotifications(portal.api)).filter((n) => `${n.title} ${n.message}`.includes('LOC-'));
      expect(mine, 'no Portal, só o aviso da locação dele').toHaveLength(1);
      expect(`${mine[0]!.title} ${mine[0]!.message}`).toContain(recent.rentalNumber);

      // E20: o aviso abre a conferência da volta.
      const view = await openSessionPage(browser, portal.tokens);
      try {
        await view.page.goto('/portal/notifications');
        const notice = view.page.getByTestId(`portal-notification-${mine[0]!.id}`);
        await expect(notice).toContainText(recent.rentalNumber, { timeout: 30_000 });
        await notice.click();
        await view.page.waitForURL(new RegExp(`/portal/rental-returns/${recent.id}`));
        await expect(view.page.getByTestId('portal-rental-return-header')).toContainText(recent.rentalNumber);
        await expect(view.page.getByTestId('portal-rental-return-mandatory-pending')).toBeVisible();
      } finally {
        await view.context.close();
      }
    } finally {
      await portal.api.dispose();
    }
  });

  test('@flow E17: past the end of the party the check of the material opens and the confirmed leader is notified, the canceled one does not open; the home joins rental and party, the rental dashboard shows only the rental, and completing with a problem sends the summary', async ({
    authApi,
    authPage: page,
    tenant,
    superAdminApi,
  }) => {
    test.setTimeout(TEST_TIMEOUT);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    await apiCompleteOnboarding(authApi);
    // O apoio da festa sobe o atraso para 12 h; a que acabou há 14 h já passou dele.
    const material = await setupPartyMaterial(authApi);
    const partyId = await setupPastParty(authApi, material, 14);
    const canceledId = await setupPastParty(authApi, material, 14);
    await apiCancelEvent(authApi, canceledId, 'Cancelada (E2E)');

    const leader = await apiCreateCollaborator(authApi);
    const pending = await apiCreateCollaborator(authApi);
    const overrideReason = 'Festa no passado (E2E)';
    await apiAssignCollaborator(authApi, partyId, leader.id, { isLeader: true, overrideReason });
    await apiConfirmCollaborator(authApi, partyId, leader.id);
    await apiAssignCollaborator(authApi, partyId, pending.id, { isLeader: false, overrideReason });
    await apiStartEvent(authApi, partyId);
    await apiCompleteEvent(authApi, partyId);
    const leaderPortal = await loginPortalCollaborator(tenant.tenantId, leader.id);
    const pendingPortal = await loginPortalCollaborator(tenant.tenantId, pending.id);

    const clientId = (await apiCreateClient(authApi)).id;
    const [chair] = await setupChairs(authApi, 1);
    const rental = await setupPastPickup(authApi, { clientId, unitId: chair!.id, hoursAgo: 2 });

    try {
      await apiRunWorkerNow(superAdminApi, WORKER);
      await expect
        .poll(async () => (await noticesOf(authApi, 'ReturnCheckDue', partyId)).length, WORKER_POLL)
        .toBe(1);
      await expect
        .poll(async () => (await noticesOf(authApi, 'ReturnCheckDue', rental.id)).length, WORKER_POLL)
        .toBe(1);
      const partyUrl = returnCheckUrl.event(partyId);
      const check = await apiGetReturnCheck<EventReturnCheck>(authApi, partyUrl);
      expect(check).toMatchObject({ exists: true, status: 'Pending', openedBy: 'Schedule' });
      expect((await apiGetReturnCheck<EventReturnCheck>(authApi, returnCheckUrl.event(canceledId))).exists).toBe(false);
      expect(await noticesOf(authApi, 'ReturnCheckDue', canceledId)).toHaveLength(0);

      await expect
        .poll(async () =>
          (await apiListNotifications(leaderPortal.api)).filter((n) =>
            n.message.includes('Você é o líder desta festa. Ao guardar o material da festa de'),
          ).length,
        )
        .toBe(1);
      expect(
        (await apiListNotifications(pendingPortal.api)).filter((n) => n.message.includes('Ao guardar o material')),
        'só o confirmado é avisado',
      ).toHaveLength(0);

      await page.goto('/app');
      await expect(page.getByTestId('home-card-count-return-checks')).toHaveText('2', { timeout: 30_000 });
      await expect(page.getByTestId(`home-return-check-item-${rental.id}`)).toContainText('Locação');
      await expect(page.getByTestId(`home-return-check-item-${partyId}`)).toContainText('Festa');
      await page.goto('/app/rentals');
      await expect(page.getByTestId(`rentals-dashboard-return-check-${rental.id}`)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('rentals-dashboard-return-checks-count')).toContainText('1');
      await expect(page.getByTestId(`rentals-dashboard-return-check-${partyId}`)).toHaveCount(0);

      await apiAddEventOutcome(authApi, partyUrl, {
        groupId: eventGroupOf(check, material.costume.id).id,
        outcome: 'Lost',
        quantity: 1,
        notes: 'Ficou no salão',
      });
      await apiResolveEventReturnItems(authApi, partyUrl);
      await apiCompleteReturnCheck(authApi, partyUrl);
      await apiTransitionRental(authApi, rental.id, 'Returned');
      await assertOk(
        await putUnitOutcome(authApi, returnCheckUrl.rental(rental.id), rental.items[0]!.id, { outcome: 'NeedsCleaning' }),
        'precisa higienizar',
      );
      await apiResolveRentalReturnItems(authApi, rental.id);
      await apiCompleteReturnCheck(authApi, returnCheckUrl.rental(rental.id));

      const summary = async (id: string) => {
        await expect.poll(async () => (await noticesOf(authApi, 'ReturnCheckExceptions', id)).length).toBe(1);
        return (await noticesOf(authApi, 'ReturnCheckExceptions', id))[0]!;
      };
      const ofParty = await summary(partyId);
      expect(ofParty.title).toMatch(/^Volta com problema: festa de /);
      expect(ofParty.message).toContain('1 extraviado.');
      const ofRental = await summary(rental.id);
      expect(ofRental.title).toBe(`Volta com problema: ${rental.rentalNumber}`);
      expect(ofRental.message).toContain('1 para limpar.');

      await expect(async () => {
        await page.goto('/app');
        await expect(page.getByTestId('home-greeting')).toBeVisible();
        await expect(page.getByTestId(`home-return-check-item-${partyId}`)).toHaveCount(0, { timeout: 5_000 });
        await expect(page.getByTestId(`home-return-check-item-${rental.id}`)).toHaveCount(0, { timeout: 5_000 });
      }, 'as duas concluídas saem do Início').toPass({ timeout: 60_000 });
    } finally {
      await leaderPortal.api.dispose();
      await pendingPortal.api.dispose();
    }
  });
});
