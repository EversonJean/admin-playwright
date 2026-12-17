import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { enableFeatureFlagDirect, seedWhatsappChannelDirect, setSubscriptionActiveDirect } from '../../helpers/db-helper';
import { fakeWhatsApp } from '../../helpers/fake-providers';
import { apiToggleTenantAddonBySuperAdmin, suspendSubscriptionByOverdueInvoice } from '../../helpers/platform-panel';
import { assertOk } from '../../helpers/response';
import {
  ConversationMessage,
  apiConversationIdByPhone,
  apiListMessages,
  digitsOf,
  enableWhatsAppFeaturesDirect,
  fakeTextsTo,
  uid,
  uniquePhoneE164,
} from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 4.3 — Conversas / WhatsApp
 * Diagrama: docs/fluxos/negocio-4.3-conversas-whatsapp.mmd
 *
 * Conversations + WhatsApp passivo são add-ons gated. Validação completa do
 * webhook está fora de escopo local — aqui validamos o gate de entitlement:
 * sem feature, /api/conversations devolve 403; com `feature_whatsapp`, 200.
 *
 * E72 (PLANO-SIMPLIFICACAO-DO-CODIGO §32 regras 1, 5 e 6, Etapa 512; cenário
 * 4.3/CE-09): a empresa com a assinatura suspensa pela régua de cobrança que
 * recebe um áudio pelo webhook do fake do WhatsApp: com o add-on "IA Multimodal"
 * ativo, a leitura de mídia continua (o add-on vence o plano caído) e o cliente
 * não recebe o pedido de texto; sem o add-on, o áudio fica gravado na conversa e
 * o cliente recebe o pedido de texto. Nenhum plano do catálogo traz
 * `feature_ai_multimodal`: a leitura vem sempre do add-on, ligado e desligado
 * pela ficha do Super Admin (a gravação invalida o cache de entitlements).
 */

/** Webhook de UMA mensagem de áudio (o `triggerWebhook` do fake só monta texto). */
async function receiveAudio(phoneNumberId: string, phoneE164: string, tag: string): Promise<void> {
  const digits = digitsOf(phoneE164);
  const hook = await fakeWhatsApp.triggerRawWebhook({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'fake_waba_id',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '5541999000000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: `Cliente ${digits.slice(-4)}` }, wa_id: digits }],
              messages: [
                {
                  from: digits,
                  id: `wamid.e2e_audio_${tag}`,
                  timestamp: Math.floor(Date.now() / 1000).toString(),
                  type: 'audio',
                  audio: { id: `e2eaudio_${tag}`, mime_type: 'audio/ogg; codecs=opus' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  expect(hook.backStatus, `webhook do áudio: ${hook.backBody}`).toBe(200);
}

/** As mensagens de áudio recebidas na conversa, esperando o webhook gravar `count` delas. */
async function waitInboundAudios(
  api: Parameters<typeof apiListMessages>[0],
  conversationId: string,
  count: number,
): Promise<ConversationMessage[]> {
  let audios: ConversationMessage[] = [];
  await expect
    .poll(
      async () => {
        audios = (await apiListMessages(api, conversationId)).filter(
          (m) => m.direction === 'Inbound' && m.type === 'Audio',
        );
        return audios.length;
      },
      { message: `${count} áudio(s) gravado(s) na conversa` },
    )
    .toBe(count);
  return audios;
}

test.describe('Fluxo 4.3 — Conversas / WhatsApp', () => {
  test('@flow tela de conversas carrega autenticada', async ({ authPage }) => {
    const res = await authPage.goto('/app/conversations');
    expect(res?.status() ?? 0).toBeLessThan(500);
  });

  test('@flow sem feature_whatsapp: /api/conversations responde 403 Entitlement', async ({
    authApi,
  }) => {
    const res = await authApi.get('/api/conversations');
    expect(res.status()).toBe(403);
  });

  test('@crud com feature_whatsapp habilitado: /api/conversations responde 200', async ({
    authApi,
    tenant,
  }) => {
    enableFeatureFlagDirect(tenant.tenantId, 'feature_whatsapp');
    const res = await authApi.get('/api/conversations');
    expect(res.ok()).toBe(true);
    const body = await res.json();
    const data = body.data ?? body;
    // Tenant novo: lista vazia
    const items = data.items ?? data;
    expect(Array.isArray(items) ? items.length : items.items?.length ?? 0).toBe(0);
  });

  test('E72 @flow suspended company receives an audio: with the "IA Multimodal" add-on there is no text request; without it the audio is stored and the client gets the text request (4.3/CE-09)', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(480_000);
    // Por SQL antes de qualquer leitura da empresa (cache de 60 s, `tests/CLAUDE.md`).
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_ai_conversations');
    setSubscriptionActiveDirect(tenant.tenantId);
    const phoneNumberId = seedWhatsappChannelDirect(tenant.tenantId);

    const tag = uid();
    const fallbackText = `Me explica em texto, por favor (${tag})`;
    await apiToggleTenantAddonBySuperAdmin(tenant.tenantId, 'feature_ai_multimodal', 'activate');
    await assertOk(
      await authApi.put('/api/conversation-intelligence/multimodal-config', {
        data: { multimodalEnabled: true, fallbackEnabled: true, fallbackMessage: fallbackText },
      }),
      'PUT /api/conversation-intelligence/multimodal-config',
    );

    await suspendSubscriptionByOverdueInvoice(authApi, tenant.tenantId);

    // 1. Suspensa, com o add-on: o áudio é gravado e o cliente não recebe o pedido de texto.
    const phone = uniquePhoneE164();
    const since = new Date(Date.now() - 1_000).toISOString();
    await receiveAudio(phoneNumberId, phone, `${tag}a`);
    const conversationId = await apiConversationIdByPhone(authApi, phone);
    await waitInboundAudios(authApi, conversationId, 1);
    // O pedido de texto sai no mesmo processamento que grava a mensagem: gravada, já teria saído.
    expect(await fakeTextsTo(phone, since), 'com o add-on, sem pedido de texto').not.toContain(fallbackText);

    // 2. Sem o add-on: o áudio é gravado e o cliente recebe o pedido de texto, uma vez.
    await apiToggleTenantAddonBySuperAdmin(tenant.tenantId, 'feature_ai_multimodal', 'deactivate');
    await receiveAudio(phoneNumberId, phone, `${tag}b`);
    // A mensagem de áudio fica gravada na conversa (o anexo só se grava com "Salvar mídia" no canal,
    // que o canal semeado deixa desligado: a mensagem é o que o cenário afirma).
    await waitInboundAudios(authApi, conversationId, 2);
    await expect
      .poll(async () => (await fakeTextsTo(phone, since)).filter((t) => t === fallbackText).length, {
        message: 'sem o add-on, o cliente recebe o pedido de texto',
      })
      .toBe(1);
  });
});
