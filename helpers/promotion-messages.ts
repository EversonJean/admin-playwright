import { randomUUID } from 'node:crypto';
import { APIRequestContext, expect, Page } from '@playwright/test';
import {
  execSql,
  seedApprovedWhatsAppTemplateDirect,
  seedConnectedWhatsappTenantDirect,
  seedWhatsAppTemplateBindingDirect,
} from './db-helper';
import { whatsAppTemplateText } from './client-messages';
import { storedPhoneDirect } from './promotions';
import { fakeMessagesTo, toE164Br, uid } from './whatsapp-flow';

/**
 * Incentivo pelo WhatsApp (PLANO-PROMOCOES-E-INCENTIVOS §4.3, fluxo 18.7): os modelos de
 * mensagem, o retorno negativo da Voz do cliente e os gestos da aba "Envios".
 * A massa `seeds/flows/18-promotions.ts` usa os mesmos modelos.
 */

/** Um modelo de Marketing: as variáveis vão na ordem dos `{{n}}` do corpo. */
export interface MarketingTemplate {
  name: string;
  body: string;
  variables: string[];
}

export const PROMOTION_TEMPLATES = {
  offer: {
    name: 'oferta',
    body: 'Oi, {{1}}! {{2}} Temos um presente: {{3}} Vale até {{4}}. Peça o seu orçamento: {{5}}',
    variables: ['primeiro_nome', 'gancho', 'beneficio', 'validade', 'link'],
  },
  delivery: {
    name: 'entrega_cupom',
    body: 'Oi, {{1}}! Você ganhou um cupom: {{2}} Use o código {{3}} até {{4}}.',
    variables: ['primeiro_nome', 'beneficio', 'codigo', 'validade'],
  },
  postInvite: {
    name: 'convite_post',
    body: 'Oi, {{1}}! Poste a sua festa e ganhe: {{2}} Envie o post aqui: {{3}}',
    variables: ['primeiro_nome', 'beneficio', 'link'],
  },
  birthday: {
    name: 'aniversario_cupom',
    body: 'Oi! {{1}} vai fazer {{2}} anos. {{3}} Use o cupom {{4}} até {{5}}.',
    variables: ['nome', 'idade', 'mensagem', 'codigo', 'validade'],
  },
} satisfies Record<string, MarketingTemplate>;

/** O modelo aprovado e vinculado à empresa. O catálogo é da plataforma: quem chama dá um nome único. */
export function seedMarketingTemplateDirect(tenantId: string, template: MarketingTemplate): string {
  const id = seedApprovedWhatsAppTemplateDirect({ ...template, category: 'Marketing' });
  seedWhatsAppTemplateBindingDirect(tenantId, id);
  return id;
}

/** Canal conectado e o modelo dado pronto para uso; devolve o id do modelo e o número do canal (o do webhook). */
export function connectWithTemplateDirect(
  tenantId: string,
  template: MarketingTemplate,
): { templateId: string; phoneNumberId: string } {
  const { phoneNumberId } = seedConnectedWhatsappTenantDirect(tenantId);
  return { phoneNumberId, templateId: seedMarketingTemplateDirect(tenantId, { ...template, name: `${template.name}_${uid()}` }) };
}

/** Retorno negativo já analisado ("Atraso na montagem"), na aba "Retornos" da Voz do cliente; devolve o id. */
export function seedNegativeFeedbackDirect(tenantId: string, clientId: string, conversationId: string | null = null): string {
  const id = randomUUID();
  execSql(`
    INSERT INTO "ClientFeedbacks"
      ("Id", "TenantId", "ClientId", "ConversationId", "Source", "Sentiment", "ThemesJson", "Summary", "HasAiAnalysis", "MarketingConsent",
       "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES ('${id}', '${tenantId}', '${clientId}', ${conversationId ? `'${conversationId}'` : 'NULL'}, 2, 3, '["AtrasoMontagem"]',
       'A montagem atrasou e a festa começou tarde.', true, false, now(), now(), false);
  `);
  return id;
}

/** O que o fake do WhatsApp recebeu por modelo para o cliente desde `since`, já com as variáveis no texto. */
export async function receivedTemplateTexts(clientId: string, since: string, template: MarketingTemplate): Promise<string[]> {
  const messages = await fakeMessagesTo(toE164Br(storedPhoneDirect(clientId)), since);
  return messages.map((entry) => whatsAppTemplateText(entry, template.body));
}

/** `POST /api/promotions/{id}/sends`, com a resposta crua (para a recusa). */
export function postPromotionSend(
  api: APIRequestContext,
  promotionId: string,
  data: { purpose: string; segment: string; clientIds: string[]; hookText: string | null },
) {
  return api.post(`/api/promotions/${promotionId}/sends`, { data });
}

/** Abre a aba "Envios" da promoção e escolhe "O que enviar"; o primeiro "Para quem" vem junto. */
export async function openPromotionSends(page: Page, promotionId: string, purpose: string): Promise<void> {
  await page.goto(`/app/promotions/${promotionId}?tab=sends`);
  await page.getByTestId('promotion-send-purpose').click({ timeout: 45_000 });
  await page.getByRole('option', { name: purpose, exact: true }).click();
  await expect(page.getByTestId('promotion-send-totals')).toBeVisible({ timeout: 30_000 });
}

/** "Enviar (N)" e a confirmação; devolve o id do lote, com o público já relido. */
export async function sendToSelected(page: Page, count: number): Promise<string> {
  await expect(page.getByTestId('promotion-send-submit')).toHaveText(`Enviar (${count})`);
  await page.getByTestId('promotion-send-submit').click();
  const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/sends'));
  await page.getByTestId('confirm-ok').click();
  const response = await sent;
  expect(response.status(), 'POST /api/promotions/{id}/sends').toBe(202);
  const { data } = (await response.json()) as { data: { batchId: string } };
  await expect(page.getByTestId('promotion-send-result')).toContainText(`Mensagens na fila de envio: ${count}`);
  await expect(page.getByTestId('promotion-send-totals')).toBeVisible();
  return data.batchId;
}
