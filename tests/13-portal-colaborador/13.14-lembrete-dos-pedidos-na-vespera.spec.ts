import { APIRequestContext } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCreateCollaborator, apiListNotifications } from '../../helpers/api-entities';
import { apiAssignCollaborator } from '../../helpers/api-event-flow';
import { apiAddEventRequest, apiMarkNotMet } from '../../helpers/client-requests';
import { seedWhatsappChannelDirect } from '../../helpers/db-helper';
import {
  TRIGGER_TIMEOUT,
  apiPatchFormData,
  apiTriggerDailyJob,
  setupConfirmedPortalCollaborator,
  tenantDayPlus,
  uniqueSuffix,
} from '../../helpers/rain-plan';
import { loginPortalCollaborator, openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';
import { enableWhatsAppFeaturesDirect, fakeTextsTo, receiveInbound, uniquePhoneE164 } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 13.14 — Lembrete dos pedidos do cliente na véspera
 * Diagrama: docs/fluxos/negocio-13.14-lembrete-dos-pedidos-na-vespera.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §14 (PC-L), registro e2e E19.
 *
 * [NOTA] O texto livre do WhatsApp leva os pedidos numa linha própria
 * ("🙋 Pedidos do cliente:"), ajuste posterior ao plano.
 */

test.describe('Fluxo 13.14 — Lembrete dos pedidos na véspera', () => {
  test('@flow E19: the confirmed collaborator gets the eve notice with the requests by bell and WhatsApp; whoever was only invited gets none, and the request not met stays out', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(TRIGGER_TIMEOUT + 240_000);
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    const phoneNumberId = seedWhatsappChannelDirect(tenant.tenantId);
    const tomorrow = tenantDayPlus(1);
    const { eventId } = await setupAcceptedEvent(authApi, {
      budget: { eventDate: tomorrow, startTime: '08:00', endTime: '10:00' },
    });
    await apiAddEventRequest(authApi, eventId, 'Cor da roupa da equipe', {
      selectedOptions: ['Azul'],
      visibleToTeam: true,
    });
    const costumeId = await apiAddEventRequest(authApi, eventId, 'Fantasia da equipe', {
      description: 'Capa de super-herói',
      visibleToTeam: true,
    });
    await apiMarkNotMet(authApi, eventId, costumeId, 'a capa não chegou');
    await apiPatchFormData(authApi, eventId, {
      safetyItems: [{ kind: 'Allergy', description: 'amendoim', childName: 'Duda' }],
    });

    // As duas escreveram hoje para a empresa: a janela de 24 h aberta deixa o texto livre
    // sair, então o silêncio para a convidada é da regra e não do canal.
    const [confirmedPhone, invitedPhone] = [uniquePhoneE164(), uniquePhoneE164()];
    await receiveInbound(phoneNumberId, confirmedPhone, 'Oi, sou da equipe');
    await receiveInbound(phoneNumberId, invitedPhone, 'Oi, também sou da equipe');
    const since = new Date().toISOString();

    const invitedPerson = await apiCreateCollaborator(authApi, { name: `Bia ${uniqueSuffix()}`, phone: invitedPhone });
    await apiAssignCollaborator(authApi, eventId, invitedPerson.id, { isLeader: false });
    const invited = await loginPortalCollaborator(tenant.tenantId, invitedPerson.id);
    // Confirma por último: o ciclo automático que caísse antes avisaria com a festa incompleta.
    const confirmed = await setupConfirmedPortalCollaborator(authApi, tenant.tenantId, eventId, {
      name: `Ana ${uniqueSuffix()}`,
      phone: confirmedPhone,
    });
    await apiTriggerDailyJob(authApi);

    const notices = async (api: APIRequestContext) =>
      (await apiListNotifications(api)).filter(
        (n) => n.type === 'ClientRequestEveReminder' && n.contextEntityId === eventId,
      );
    const texts = async (phone: string) =>
      (await fakeTextsTo(phone, since)).filter((t) => t.includes('Pedidos do cliente:'));

    // Sino da confirmada.
    await expect.poll(async () => (await notices(confirmed.portal.api)).length, { timeout: 60_000 }).toBe(1);
    const notice = (await notices(confirmed.portal.api))[0]!;
    const [, month, day] = tomorrow.split('-');
    expect(notice.title).toBe('Pedidos do cliente para amanhã');
    expect(notice.message).toMatch(new RegExp(`^Amanhã: festa de .+, ${day}/${month}, às 08:00\\.`));
    expect(notice.message).toContain('Pedidos do cliente: Cor da roupa da equipe: Azul.');
    expect(notice.message).toContain('Cuidados de saúde: alergia.');

    // WhatsApp da confirmada, com os pedidos numa linha própria.
    await expect.poll(async () => (await texts(confirmedPhone)).length, { timeout: 60_000 }).toBe(1);
    const text = (await texts(confirmedPhone))[0]!;
    expect(text.split('\n').map((line) => line.trim())).toContainEqual(
      expect.stringMatching(/^🙋 Pedidos do cliente: Cor da roupa da equipe: Azul\.?$/u),
    );

    // O não atendido e o detalhe da saúde ficam fora dos dois canais.
    for (const [channel, message] of Object.entries({ sino: notice.message, whatsapp: text })) {
      for (const hidden of ['Fantasia', 'Capa de super-herói', 'amendoim', 'Duda']) {
        expect(message, `${channel} sem "${hidden}"`).not.toContain(hidden);
      }
    }

    // A só convidada: nada em nenhum canal, com o ciclo já rodado.
    expect(await notices(invited.api), 'sino da convidada').toHaveLength(0);
    expect(await texts(invitedPhone), 'WhatsApp da convidada').toHaveLength(0);

    const { page, context } = await openSessionPage(browser, confirmed.portal.tokens);
    try {
      await page.goto('/portal/notifications');
      await expect(page.getByTestId(`portal-notification-${notice.id}`)).toContainText(
        'Pedidos do cliente para amanhã',
        { timeout: 20_000 },
      );
    } finally {
      await context.close();
      await confirmed.portal.api.dispose();
      await invited.api.dispose();
    }
  });
});
