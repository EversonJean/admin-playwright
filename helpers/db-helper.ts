import { execFileSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';

import { encryptForBackend, rowAssociatedData } from './backend-cipher';

/**
 * Helper de DB via `psql.exe` local. Usado para operações que não têm endpoint
 * público — principalmente marcar email como confirmado pra bypass do fluxo
 * de verificação por email durante testes.
 *
 * Não é elegante, mas é simples e funciona contra o Postgres local sem
 * precisar mockar provider de email no back.
 */

const PSQL_PATH = process.env.PSQL_PATH ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const PG_HOST = process.env.PG_HOST ?? 'localhost';
const PG_PORT = process.env.PG_PORT ?? '5432';
const PG_USER = process.env.PG_USER ?? 'postgres';
const PG_PASSWORD = process.env.PG_PASSWORD ?? 'postgres';
const PG_DATABASE = process.env.PG_DATABASE ?? 'adminbackend';

/**
 * [ALERTA] No Windows o `psql.exe` recebe o `-c` na página de código ANSI, e o
 * texto acentuado chegava ao banco como byte inválido em UTF-8 (`sequência de
 * bytes é inválida para codificação "UTF8"`; massa 6.21, 2026-11-29). SQL com
 * caractere fora do ASCII vai pela entrada padrão, em UTF-8, numa transação só
 * e parando no primeiro erro, como o `-c` faz; o resto segue pelo `-c`. Pela
 * entrada padrão sai o resultado de cada comando, não só o do último: com
 * acento, leia de volta num `execSql` à parte.
 */
export function execSql(sql: string): string {
  const base = ['-U', PG_USER, '-h', PG_HOST, '-p', PG_PORT, '-d', PG_DATABASE, '-t', '-A'];
  const viaStdin = /[^\x00-\x7f]/.test(sql);
  return execFileSync(PSQL_PATH, viaStdin ? [...base, '-q', '-1', '-v', 'ON_ERROR_STOP=1'] : [...base, '-c', sql], {
    env: { ...process.env, PGPASSWORD: PG_PASSWORD, PGCLIENTENCODING: 'UTF8' },
    encoding: 'utf-8',
    input: viaStdin ? sql : undefined,
    stdio: [viaStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Vence os códigos de troca da impersonação ainda não usados de uma empresa
 * (`ImpersonationHandoffs.ExpiresAt` no passado), para o caso "código vencido"
 * sem esperar os 60 s (PLANO-ISOLAMENTO §6 ISO-D; cenário 16.14 CE-04).
 */
export function expireImpersonationHandoffsDirect(tenantId: string): void {
  const safeId = tenantId.replace(/'/g, "''");
  execSql(
    `UPDATE "ImpersonationHandoffs" SET "ExpiresAt" = now() - interval '5 minutes' ` +
      `WHERE "TenantId" = '${safeId}' AND "ConsumedAt" IS NULL;`,
  );
}

/**
 * Vence os códigos de vínculo do WhatsApp ainda não usados de um colaborador
 * (`CollaboratorWhatsappLinkCodes.ExpiresAt` no passado), para o caso "código
 * vencido" sem esperar os 15 min (cenário 13.15 CE-04).
 */
export function expireCollaboratorWhatsappLinkCodesDirect(collaboratorId: string): void {
  const safeId = collaboratorId.replace(/'/g, "''");
  execSql(
    `UPDATE "CollaboratorWhatsappLinkCodes" SET "ExpiresAt" = now() - interval '5 minutes' ` +
      `WHERE "CollaboratorId" = '${safeId}' AND "ConsumedAt" IS NULL;`,
  );
}

/**
 * Marca o usuário como ativo direto no banco — usado após signup nos testes
 * E2E pra pular a etapa de verificação por email. O signup cria User com
 * Status='PendingEmailVerification'; aqui força pra 'Active', que é o estado
 * pós-confirmação esperado pelos endpoints autenticados.
 */
export function confirmEmailDirect(email: string): void {
  const safeEmail = email.replace(/'/g, "''");
  execSql(
    `UPDATE "Users" SET "Status" = 'Active' WHERE LOWER("Email") = LOWER('${safeEmail}');`,
  );
}

/**
 * Força status do orçamento direto no banco — usado pra simular cenários que
 * não têm endpoint público (ex: cliente comunica recusa por fora, gestor
 * historicamente marcou como Refused; ou orçamento expirou). Necessário pro
 * fluxo de versionamento (restart-as-draft só aceita Refused/Expired como
 * origem da transição).
 *
 * `status` aceita string do enum BudgetStatus (Draft/Sent/Accepted/Refused/
 * Expired/Canceled) — o EF persiste enum por nome (ProviderValueComparer).
 */
export function setBudgetStatusDirect(budgetId: string, status: string): void {
  const safeId = budgetId.replace(/'/g, "''");
  const safeStatus = status.replace(/'/g, "''");
  execSql(`UPDATE "Budgets" SET "Status" = '${safeStatus}' WHERE "Id" = '${safeId}';`);
}

/**
 * Crédito do cliente vencido sem esperar o calendário: o back recusa emitir
 * crédito com validade no passado (`FinancialAdjustment.CreditExpiresInPast`),
 * então o vencimento de pré-condição é gravado direto. O status fica como
 * está (`Available`): é a data que decide, como no back até o `expire-due` rodar.
 */
export function setCreditExpiresAtDirect(creditBalanceId: string, isoDate: string): void {
  const safeId = creditBalanceId.replace(/'/g, "''");
  const safeDate = isoDate.replace(/'/g, "''");
  execSql(`UPDATE "CreditBalances" SET "ExpiresAt" = '${safeDate}' WHERE "Id" = '${safeId}';`);
}

/**
 * Habilita um entitlement (feature flag bool) para um tenant via INSERT direto
 * em AddonActivations. Usado pra testar telas com `entitlementGuard` no front
 * (feature_leads, feature_equipment_rental, feature_stock, feature_ai,
 * feature_whatsapp, feature_conversations) sem precisar passar pelo fluxo
 * completo de assinatura de plano.
 *
 * AddonCode usa "e2e_test" pra deixar rastreável que veio dos testes.
 *
 * [ALERTA] Vale só ANTES de a empresa usar o sistema no teste. O back guarda o
 * efetivo de entitlements por empresa por 60 s (PLANO-PERFORMANCE §3) e só o
 * invalida quando a gravação passa pelo `SaveChanges`; este INSERT não passa.
 * Depois da primeira chamada que lê entitlements (orçamento, festa, locação,
 * estoque, checkout, quase todo setup; o `apiCompleteOnboarding` hoje não lê), o
 * add-on só vale quando o cache vencer. Ligue no começo do teste;
 * trocar o plano depois do uso é pelo painel (`apiChangeTenantPlanBySuperAdmin`,
 * `helpers/platform-panel.ts`), que invalida e leva junto o que este SQL gravou.
 * O mesmo vale para `disableFeatureFlagDirect`, `forceFeatureFlagOffDirect` e
 * as funções que gravam `Subscriptions`.
 */
export function enableFeatureFlagDirect(tenantId: string, entitlementKey: string): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeKey = entitlementKey.replace(/'/g, "''").toLowerCase();
  execSql(`
    INSERT INTO "AddonActivations"
      ("Id", "TenantId", "AddonCode", "EntitlementKey", "Type", "ValueBool",
       "IsActive", "ActivatedAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'e2e_test', '${safeKey}', 'Bool', true,
       true, now(), now(), now(), false);
  `);
}

/**
 * Limite numérico de um entitlement (`max_ai_images_per_month`) numa empresa,
 * pela ativação de add-on que vence o plano. Mesmo cuidado do
 * `enableFeatureFlagDirect`: vale antes de a empresa ler os entitlements.
 */
export function setNumberEntitlementDirect(tenantId: string, entitlementKey: string, value: number): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeKey = entitlementKey.replace(/'/g, "''").toLowerCase();
  execSql(`
    INSERT INTO "AddonActivations"
      ("Id", "TenantId", "AddonCode", "EntitlementKey", "Type", "ValueNumber",
       "IsActive", "ActivatedAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'e2e_test', '${safeKey}', 'Number', ${Math.trunc(value)},
       true, now(), now(), now(), false);
  `);
}

/**
 * Desliga o add-on ligado por `enableFeatureFlagDirect` (`IsActive = false` em
 * todas as ativações da chave no tenant). Para o cenário "tenant sem o add-on"
 * que precisa de dado que só nasce com ele ligado (avaria de locação, por
 * exemplo): cria com o add-on, desliga, lê.
 */
export function disableFeatureFlagDirect(tenantId: string, entitlementKey: string): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeKey = entitlementKey.replace(/'/g, "''").toLowerCase();
  execSql(`
    UPDATE "AddonActivations"
       SET "IsActive" = false, "UpdatedAt" = now()
     WHERE "TenantId" = '${safeTenant}' AND lower("EntitlementKey") = '${safeKey}';
  `);
}

/**
 * Desliga a chave mesmo quando o PLANO a inclui (o trial traz parte dos
 * add-ons): desativa as ativações da chave e grava uma ativação com
 * `ValueBool = false`, que vence o plano (`EntitlementService`: add-on ativo
 * sobrescreve). O `disableFeatureFlagDirect` só desfaz o que o
 * `enableFeatureFlagDirect` ligou.
 */
export function forceFeatureFlagOffDirect(tenantId: string, entitlementKey: string): void {
  disableFeatureFlagDirect(tenantId, entitlementKey);
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeKey = entitlementKey.replace(/'/g, "''").toLowerCase();
  execSql(`
    INSERT INTO "AddonActivations"
      ("Id", "TenantId", "AddonCode", "EntitlementKey", "Type", "ValueBool",
       "IsActive", "ActivatedAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'e2e_test_off', '${safeKey}', 'Bool', false,
       true, now(), now(), now(), false);
  `);
}

/**
 * Grava a franquia numérica do tenant (ex.: `max_ai_images_per_month`), que vence a
 * do plano. Vale o mesmo alerta do `enableFeatureFlagDirect`: só no começo do teste.
 */
export function setQuotaDirect(tenantId: string, entitlementKey: string, value: number): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeKey = entitlementKey.replace(/'/g, "''").toLowerCase();
  execSql(`
    INSERT INTO "AddonActivations"
      ("Id", "TenantId", "AddonCode", "EntitlementKey", "Type", "ValueNumber",
       "IsActive", "ActivatedAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'e2e_test', '${safeKey}', 'Number', ${Math.trunc(value)},
       true, now(), now(), now(), false);
  `);
}

/**
 * Cria um WhatsAppTemplate Approved direto no banco — necessario pros
 * specs de outbound (11.2) ja que templates sao cross-tenant gerenciados
 * por SuperAdmin, e o fixture `tenant` so cria admin de tenant. Devolve
 * o Id pra spec usar no POST /api/whatsapp/outbound/send.
 *
 * MetaTemplateId fica `meta_tmpl_<id>` — o fake WhatsApp tambem auto-cria
 * com Approved no GET, entao o sync nao quebra.
 */
export function seedApprovedWhatsAppTemplateDirect(input: {
  name: string;
  body: string;
  category?: 'Utility' | 'Authentication' | 'Marketing';
  language?: string;
  /**
   * Chaves das variáveis, na ordem dos placeholders `{{1}}`, `{{2}}`… do
   * corpo (`WhatsAppTemplateVariables`). Omitida = template sem variável.
   */
  variables?: string[];
}): string {
  const id = execSql(`SELECT gen_random_uuid()::text;`);
  const safeName = input.name.replace(/'/g, "''");
  const safeBody = input.body.replace(/'/g, "''");
  const safeCat = (input.category ?? 'Utility').replace(/'/g, "''");
  const safeLang = (input.language ?? 'pt_BR').replace(/'/g, "''");
  const variableRows = (input.variables ?? []).map((key, i) => {
    const safeKey = key.replace(/'/g, "''");
    return `(gen_random_uuid(), '${id}', ${i + 1}, '${safeKey}', '${safeKey}', '${safeKey} E2E', now(), now(), false)`;
  });
  execSql(`
    INSERT INTO "WhatsAppTemplates"
      ("Id", "Name", "Language", "Category", "Status", "Body",
       "MetaTemplateId", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      ('${id}', '${safeName}', '${safeLang}', '${safeCat}', 'Approved',
       '${safeBody}', 'meta_tmpl_${id}', now(), now(), false);
    ${
      variableRows.length > 0
        ? `INSERT INTO "WhatsAppTemplateVariables"
             ("Id", "WhatsAppTemplateId", "Placeholder", "Key", "Description", "Example",
              "CreatedAt", "UpdatedAt", "IsDeleted")
           VALUES ${variableRows.join(', ')};`
        : ''
    }
  `);
  return id;
}

/**
 * O template APROVADO do catálogo associado a um disparo automático
 * (`WhatsAppTemplateTrigger`, ex. `CollaboratorNoticeForwarded`), que o
 * `WhatsAppAutomaticDispatcher` usa com a janela de 24 h fechada. O catálogo é
 * da plataforma e o banco só aceita UM template vivo por trigger (índice único
 * parcial em `Trigger`), então o helper devolve o que já existe (aprovando-o) e
 * só cria quando não há nenhum. O envio pelo canal do tenant ainda exige o
 * vínculo na WABA dele (`seedConnectedWhatsappTenantDirect(tenant, [id])`).
 *
 * [ALERTA] O template fica no banco do E2E depois do spec: em tenant SEM o
 * vínculo, um disparo do mesmo trigger com a janela fechada passa de "sem
 * modelo" a falha de canal (`WhatsAppOutbound.TemplateNotInWaba`); nos dois
 * casos o WhatsApp não sai. Nenhum spec afirma o motivo do não envio hoje.
 *
 * [NOTA] `body` pode ter acento: o `execSql` manda SQL fora do ASCII pela
 * entrada padrão, em UTF-8 (2026-11-29; antes o "Olá" quebrava o INSERT).
 */
export function ensureTriggerWhatsAppTemplateDirect(input: {
  trigger: string;
  namePrefix: string;
  body: string;
  variables: string[];
}): { id: string; name: string } {
  const safeTrigger = input.trigger.replace(/'/g, "''");
  const existing = execSql(`
    SELECT "Id"::text || '|' || "Name" FROM "WhatsAppTemplates"
     WHERE "Trigger" = '${safeTrigger}' AND "IsDeleted" = false
       AND "Status" IN ('Draft', 'Pending', 'Approved')
     ORDER BY "CreatedAt" LIMIT 1;
  `);
  if (existing) {
    const [id, name] = existing.split('|');
    execSql(`UPDATE "WhatsAppTemplates" SET "Status" = 'Approved', "UpdatedAt" = now() WHERE "Id" = '${id}';`);
    return { id: id!, name: name! };
  }
  const name = `${input.namePrefix}_${Date.now().toString(36)}`;
  const id = seedApprovedWhatsAppTemplateDirect({ name, body: input.body, variables: input.variables });
  execSql(`UPDATE "WhatsAppTemplates" SET "Trigger" = '${safeTrigger}' WHERE "Id" = '${id}';`);
  return { id, name };
}

/** Id do template do catálogo pelo nome (`orcamento_pronto` é semeado pelo back em E2E). */
export function whatsAppTemplateIdByNameDirect(name: string): string {
  const safeName = name.replace(/'/g, "''");
  const id = execSql(
    `SELECT "Id"::text FROM "WhatsAppTemplates" WHERE "Name" = '${safeName}' AND "IsDeleted" = false ORDER BY "CreatedAt" LIMIT 1;`,
  );
  if (!id) throw new Error(`template ${name} não está no catálogo — o back E2E semeia o orcamento_pronto no boot`);
  return id;
}

/**
 * A Meta atribuiu o id ao template da conta da plataforma: sem `MetaTemplateId`
 * o `sync-approval` devolve `Pending` sem consultar (o fake aprova quem ele
 * conhece). Pré-condição de quem testa a aprovação do catálogo (Etapa 242).
 */
export function setWhatsAppTemplateMetaIdDirect(templateId: string, metaTemplateId: string): void {
  const safeId = templateId.replace(/'/g, "''");
  const safeMeta = metaTemplateId.replace(/'/g, "''");
  execSql(`UPDATE "WhatsAppTemplates" SET "MetaTemplateId" = '${safeMeta}' WHERE "Id" = '${safeId}';`);
}

/**
 * `count` envios de template (`OutboundDispatch` manual, `Sent`) criados agora
 * no tenant, para encher a cota diária sem passar pelo rate limit de 30/min do
 * envio (Etapa 239: a cota conta os dispatches não `Failed` desde a
 * meia-noite do tenant). A conversa e o template são do próprio teste.
 */
export function seedOutboundDispatchesDirect(input: {
  tenantId: string;
  conversationId: string;
  templateId: string;
  toPhone: string;
  count: number;
}): void {
  const safeTenant = input.tenantId.replace(/'/g, "''");
  const safeConversation = input.conversationId.replace(/'/g, "''");
  const safeTemplate = input.templateId.replace(/'/g, "''");
  const safePhone = input.toPhone.replace(/'/g, "''");
  execSql(`
    INSERT INTO "OutboundDispatches"
      ("Id", "TenantId", "ConversationId", "WhatsAppTemplateId", "TemplateNameSnapshot",
       "ToPhone", "Source", "Status", "RenderedBody", "SentAt", "Attempts", "MaxAttempts",
       "CreatedAt", "UpdatedAt", "IsDeleted")
    SELECT gen_random_uuid(), '${safeTenant}', '${safeConversation}', '${safeTemplate}', 'cota_e2e',
       '${safePhone}', 'Manual', 'Sent', 'Envio semeado (cota E2E)', now(), 1, 3,
       now(), now(), false
      FROM generate_series(1, ${Math.trunc(input.count)});
  `);
}

/**
 * Campanha "Festa de novo" `Suggested` (Etapa 121) direto no banco: o worker
 * diário que a gera roda a cada 24 h. A festa concluída com o formulário e o
 * consentimento é do spec: aprovar e regerar reconferem os dois pelo cliente e
 * pelo `honoreeBirthDate` (YYYY-MM-DD), e sem eles vem 409
 * `BirthdayCampaign.ContactNotAllowed`.
 */
export function seedBirthdayCampaignDirect(input: {
  tenantId: string;
  clientId: string;
  sourceEventId: string;
  honoreeFirstName: string;
  honoreeBirthDate: string;
  messageText: string;
  /** A idade que a criança faz: a do `honoreeBirthDate` do chamador. Omitida: 6. */
  ageTurning?: number;
}): string {
  const id = randomUUID();
  const safeTenant = input.tenantId.replace(/'/g, "''");
  const safeClient = input.clientId.replace(/'/g, "''");
  const safeEvent = input.sourceEventId.replace(/'/g, "''");
  const safeName = input.honoreeFirstName.replace(/'/g, "''");
  const safeBirth = input.honoreeBirthDate.replace(/'/g, "''");
  const safeText = input.messageText.replace(/'/g, "''");
  const age = Math.trunc(input.ageTurning ?? 6);
  execSql(`
    INSERT INTO "BirthdayCampaigns"
      ("Id", "TenantId", "ClientId", "SourceEventId", "HonoreeFirstName", "HonoreeBirthDate",
       "AgeTurning", "BirthdayYear", "BirthdayDate", "Status", "MessageText", "RenderedPreview",
       "GeneratedAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      ('${id}', '${safeTenant}', '${safeClient}', '${safeEvent}', '${safeName}',
       '${safeBirth}',
       ${age}, extract(year from current_date + 70)::int, (current_date + 70)::date, 1,
       '${safeText}', '${safeText}',
       now(), now(), now(), false);
  `);
  return id;
}

/**
 * Liga o canal WhatsApp de um tenant direto no banco, para o webhook de
 * entrada (fake `whatsapp-meta`, `/_control/trigger-webhook` kind=inbound)
 * achar o tenant. Nao ha caminho por API: o `connect` do Embedded Signup troca
 * `code` por token na Graph API, que o fake nao implementa.
 *
 * O back resolve o tenant pelo PRIMEIRO canal ATIVO com o `phone_number_id`
 * do payload (sem unique global). Por isso o canal ganha um id PROPRIO DO
 * TENANT (`fake_phone_<tenant>`), devolvido aqui, e o spec o passa ao
 * `fakeWhatsApp.triggerWebhook({ phoneNumberId })`.
 *
 * [ALERTA] Ate 2026-10-07 todos usavam o mesmo `fake_phone` e este helper
 * desligava o canal dos outros tenants: dois specs em workers paralelos (ou
 * as copias de um `--repeat`) roubavam o canal um do outro no meio do teste,
 * e o webhook seguinte caia no tenant alheio, ignorado com 200 (status do
 * envio parado em `Delivered`/`Sent`, conversa que nao aparece). O
 * `describe.configure({ mode: 'serial' })` so serializa DENTRO do arquivo.
 *
 * Os canais ativos com o mesmo id ainda sao desligados antes (o banco E2E e
 * sujo por design); com o id por tenant isso so alcanca o proprio tenant.
 *
 * [ALERTA] Canal ativo criado ha mais de 1 h (de qualquer tenant) tambem e
 * desligado antes. A aprovacao de um template no Super Admin faz fan-out para
 * TODO tenant com canal ativo (E147, PLANO-SEGURANCA): com os canais das
 * execucoes anteriores vivos, cada aprovacao submetia o modelo a todas as WABAs
 * acumuladas no banco, e a espera pela do proprio tenant crescia a cada execucao. Nenhum
 * teste dura 1 h, entao o canal de um teste em curso nunca e alcancado; nenhum
 * spec depende de canal semeado antes da propria execucao.
 *
 * Classificacao e auto-lead ficam desligados: o spec quer so a conversa.
 *
 * Etapa 242 (SEG-C2): o envio ativo sai pelo canal DO TENANT, com o token dele
 * decifrado pelo back. O canal nasce com `AccessTokenCipher` (token
 * `whatsappChannelToken(phoneNumberId)`, cifrado com o AAD da linha por
 * `helpers/backend-cipher`) e `ConnectedAt`; sem isso todo envio do tenant
 * volta 409 `WhatsAppOutbound.ChannelNotConfigured`. Template enviado tambem
 * precisa do vinculo aprovado na WABA: `seedWhatsAppTemplateBindingDirect`.
 */
export function seedWhatsappChannelDirect(
  tenantId: string,
  phoneNumberId = `fake_phone_${tenantId.replace(/-/g, '')}`,
  businessAccountId: string = WHATSAPP_E2E_WABA_ID,
): string {
  const channelId = randomUUID();
  const safeTenant = tenantId.replace(/'/g, "''");
  const safePhone = phoneNumberId.replace(/'/g, "''");
  const safeWaba = businessAccountId.replace(/'/g, "''");
  const cipher = encryptForBackend(
    whatsappChannelToken(phoneNumberId),
    rowAssociatedData('WhatsappChannelConfig', tenantId, channelId),
  );
  execSql(`
    UPDATE "WhatsappChannelConfigs" SET "IsActive" = false, "UpdatedAt" = now()
     WHERE "IsActive" = true
       AND ("PhoneNumberId" = '${safePhone}' OR "CreatedAt" < now() - interval '1 hour');
    INSERT INTO "WhatsappChannelConfigs"
      ("Id", "TenantId", "PhoneNumberId", "BusinessAccountId", "VerifyTokenHash",
       "IsActive", "MirrorSentMessages", "SaveMedia", "IgnoreGroups",
       "AutoClassify", "UseAiClassifier", "AutoCreateLeadFromWhatsapp",
       "StoreMediaFiles", "AccessTokenCipher", "ConnectedAt",
       "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      ('${channelId}', '${safeTenant}', '${safePhone}', '${safeWaba}', 'e2e',
       true, false, false, true,
       false, false, false,
       false, '${cipher}', now(),
       now(), now(), false);
  `);
  return phoneNumberId;
}

/**
 * WABA dos canais semeados. A mesma para todos os tenants: o vinculo do template
 * e por (tenant, template) e o back o compara com a WABA do canal do proprio
 * tenant, entao um id compartilhado nao cruza tenants no ENVIO.
 *
 * [ALERTA] O webhook `message_template_status_update` acha os tenants pela WABA
 * (`entry.id`) e o vinculo pelo id da Meta, que o seed deriva do template: com a
 * WABA compartilhada, o status mandado para um tenant muda o vinculo do mesmo
 * template em todo tenant semeado. Spec que dispara esse webhook passa uma WABA
 * propria em `seedConnectedWhatsappTenantDirect(..., { businessAccountId })`.
 */
export const WHATSAPP_E2E_WABA_ID = 'fake_waba_id';

/**
 * Token do canal semeado por `seedWhatsappChannelDirect`. Deterministico por
 * numero para o spec conferir, no inbox do fake, que o envio saiu com o token
 * DO TENANT e nao com o `WhatsApp:ApiKey` da plataforma (Etapa 242).
 */
export function whatsappChannelToken(phoneNumberId: string): string {
  return `fake_token_${phoneNumberId}`;
}

/**
 * Vinculo (tenant, template) APROVADO na WABA do canal semeado (Etapa 242), o
 * que o back exige para enviar template pelo canal do tenant (senao 409
 * `WhatsAppOutbound.TemplateNotInWaba`). Em producao ele nasce na conexao (o
 * back submete os templates aprovados do catalogo a WABA); no E2E o canal e
 * semeado, entao o vinculo tambem.
 *
 * O `MetaTemplateId` e o da WABA do tenant, nao o do catalogo
 * (`meta_tmpl_<id>` de `seedApprovedWhatsAppTemplateDirect`): `waba_tmpl_<id>`.
 */
export function seedWhatsAppTemplateBindingDirect(
  tenantId: string,
  templateId: string,
  businessAccountId = WHATSAPP_E2E_WABA_ID,
): string {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeTemplate = templateId.replace(/'/g, "''");
  const safeWaba = businessAccountId.replace(/'/g, "''");
  const metaTemplateId = `waba_tmpl_${templateId.replace(/-/g, '')}`.slice(0, 64);
  execSql(`
    INSERT INTO "WhatsAppTemplateWabaBindings"
      ("Id", "TenantId", "WhatsAppTemplateId", "BusinessAccountId", "MetaTemplateId",
       "Status", "RejectionReason", "SubmittedAt", "StatusUpdatedAt",
       "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', '${safeTemplate}', '${safeWaba}', '${metaTemplateId}',
       'Approved', NULL, now(), now(),
       now(), now(), false);
  `);
  return metaTemplateId;
}

/**
 * Tenant pronto para enviar WhatsApp pelo proprio canal (Etapa 242): canal
 * ativo com token e, para cada template, o vinculo aprovado na WABA. Devolve o
 * `phoneNumberId` (o do webhook) e o token que o fake deve receber.
 */
export function seedConnectedWhatsappTenantDirect(
  tenantId: string,
  templateIds: string[] = [],
  opts: { businessAccountId?: string } = {},
): {
  phoneNumberId: string;
  accessToken: string;
  businessAccountId: string;
  /** Id da Meta de cada vínculo, por template (o `message_template_id` do webhook de status). */
  metaTemplateIds: Record<string, string>;
} {
  const businessAccountId = opts.businessAccountId ?? WHATSAPP_E2E_WABA_ID;
  const phoneNumberId = seedWhatsappChannelDirect(tenantId, undefined, businessAccountId);
  const metaTemplateIds: Record<string, string> = {};
  for (const templateId of templateIds) {
    metaTemplateIds[templateId] = seedWhatsAppTemplateBindingDirect(tenantId, templateId, businessAccountId);
  }
  return {
    phoneNumberId,
    accessToken: whatsappChannelToken(phoneNumberId),
    businessAccountId,
    metaTemplateIds,
  };
}

/**
 * Cria User adicional num tenant com role especifico (Owner/Admin/Manager/
 * Financial) reusando o PasswordHash do superadmin. Usado pra exercitar
 * gates de permission (403) sem rodar fluxo de invite.
 */
export function seedUserWithRoleDirect(input: {
  tenantId: string;
  role: 'Owner' | 'Admin' | 'Manager' | 'Financial' | RoleWithoutPermissions;
  emailPrefix?: string;
}): { email: string; password: string } {
  const safeTenant = input.tenantId.replace(/'/g, "''");
  const email = `${input.emailPrefix ?? 'user'}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@e2e.test`;
  const safeEmail = email.replace(/'/g, "''");
  const hash = execSql(
    `SELECT "PasswordHash" FROM "Users" WHERE "Email" = 'superadmin@dev.local';`,
  );
  if (!hash) {
    throw new Error('superadmin@dev.local nao seedado — rode npm run db:reset');
  }
  const safeHash = hash.replace(/'/g, "''");
  execSql(`
    INSERT INTO "Users"
      ("Id", "TenantId", "Type", "Email", "PasswordHash", "Name",
       "Role", "Status", "HasPasswordCredential", "FailedLoginAttempts",
       "SecurityStamp", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'User', '${safeEmail}',
       '${safeHash}', 'Test ${input.role}', '${input.role}', 'Active',
       true, 0, ${NEW_SECURITY_STAMP_SQL}, now(), now(), false);
  `);
  return { email, password: 'Dev12345!' };
}

/** Nome do papel criado por `createRoleWithoutPermissionsDirect`. */
export type RoleWithoutPermissions = `${number}`;

/**
 * Papel só deste teste: o do Dono sem as permissions dadas. Serve ao "usuário sem
 * a permission X" quando nenhum perfil do sistema fica sem ela. Não mexe nos
 * perfis do sistema, que são globais e valem para os testes em paralelo.
 *
 * [NOTA] O nome é um número porque o back guarda o papel como o enum `UserRole` em
 * texto: um número fora do enum é lido e gravado como está, e o
 * `PermissionService` acha as permissions pelo nome.
 */
export function createRoleWithoutPermissionsDirect(permissions: string[]): RoleWithoutPermissions {
  const name: RoleWithoutPermissions = `${1_000_000 + Math.floor(Math.random() * 2_000_000_000)}`;
  const codes = permissions.map((code) => `'${code.replace(/'/g, "''")}'`).join(', ');
  const known = execSql(`SELECT count(*) FROM "Permissions" WHERE "Code" IN (${codes});`);
  if (Number(known) !== permissions.length) throw new Error(`permission inexistente em: ${permissions.join(', ')}`);
  execSql(`
    INSERT INTO "Roles" ("Id", "Name", "IsSystemRole", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES (gen_random_uuid(), '${name}', false, now(), now(), false);
    INSERT INTO "RolePermissions" ("RoleId", "PermissionId")
    SELECT (SELECT "Id" FROM "Roles" WHERE "Name" = '${name}'), rp."PermissionId"
      FROM "RolePermissions" rp
      JOIN "Roles" r ON r."Id" = rp."RoleId" AND r."Name" = 'Owner'
      JOIN "Permissions" p ON p."Id" = rp."PermissionId"
     WHERE p."Code" NOT IN (${codes});
  `);
  return name;
}

/**
 * Carimbo de segurança de usuário semeado por SQL, no formato do
 * `User.SecurityStamp` (Guid "N"). Desde a Etapa 231 o token sem
 * `security_stamp` toma 401 em todo request autenticado (falha fechada), e a
 * coluna nasce vazia por default: sem isto, o usuário semeado loga mas não
 * passa de nenhuma rota autenticada.
 */
const NEW_SECURITY_STAMP_SQL = `replace(gen_random_uuid()::text, '-', '')`;

/**
 * Cria User com role=CollaboratorPortal vinculado a um Collaborator
 * existente, reusando o PasswordHash do `superadmin@dev.local` (senha
 * "Dev12345!"). Devolve email+senha pra login subsequente em portal.
 */
export function seedCollaboratorPortalUserDirect(input: {
  tenantId: string;
  collaboratorId: string;
  emailPrefix?: string;
}): { email: string; password: string } {
  const safeTenant = input.tenantId.replace(/'/g, "''");
  const safeCollab = input.collaboratorId.replace(/'/g, "''");
  const email = `${input.emailPrefix ?? 'portal'}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@e2e.test`;
  const safeEmail = email.replace(/'/g, "''");
  const hash = execSql(
    `SELECT "PasswordHash" FROM "Users" WHERE "Email" = 'superadmin@dev.local';`,
  );
  if (!hash) {
    throw new Error('superadmin@dev.local nao seedado — rode npm run db:reset');
  }
  const safeHash = hash.replace(/'/g, "''");
  execSql(`
    INSERT INTO "Users"
      ("Id", "TenantId", "Type", "Email", "PasswordHash", "Name",
       "Role", "CollaboratorId", "Status",
       "HasPasswordCredential", "FailedLoginAttempts",
       "SecurityStamp", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'User', '${safeEmail}',
       '${safeHash}', 'Portal User',
       'CollaboratorPortal', '${safeCollab}', 'Active',
       true, 0,
       ${NEW_SECURITY_STAMP_SQL}, now(), now(), false);
  `);
  return { email, password: 'Dev12345!' };
}

/**
 * Fuso do tenant e fim do período de teste N dias depois de HOJE NO FUSO DELE
 * (meio-dia local). Sem endpoint: o fim do teste nasce no signup (14 dias) e só
 * o Super Admin o estende. O e-mail de fim do teste (Etapa 201) conta os dias
 * pelo calendário do tenant, então a data é montada no fuso informado.
 */
export function setTrialEndDirect(tenantId: string, timezone: string, daysFromTenantToday: number): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeTz = timezone.replace(/'/g, "''");
  const days = Math.trunc(daysFromTenantToday);
  execSql(`
    UPDATE "Tenants" SET "Timezone" = '${safeTz}', "UpdatedAt" = now() WHERE "Id" = '${safeTenant}';
    UPDATE "Subscriptions"
       SET "TrialEndsAt" = (((now() AT TIME ZONE '${safeTz}')::date + ${days}) + time '12:00') AT TIME ZONE '${safeTz}',
           "UpdatedAt" = now()
     WHERE "TenantId" = '${safeTenant}' AND "Status" <> 'Canceled';
  `);
}

/**
 * Assinatura do tenant como paga (`Active`, prazo de 30 dias). Sem endpoint de
 * tenant para isso: contratar passa pelo Asaas e pelo Super Admin.
 * `keepTrialEndsAt` deixa a data do teste gravada — mais estrito que o real
 * (`Subscription.Activate()` a zera), para provar que quem decide é o status.
 */
export function setSubscriptionActiveDirect(tenantId: string, opts: { keepTrialEndsAt?: boolean } = {}): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  execSql(`
    UPDATE "Subscriptions"
       SET "Status" = 'Active',
           "ExpiresAt" = now() + interval '30 days',
           ${opts.keepTrialEndsAt ? '' : '"TrialEndsAt" = NULL,'}
           "UpdatedAt" = now()
     WHERE "TenantId" = '${safeTenant}' AND "Status" <> 'Canceled';
  `);
}

/**
 * Troca o plano da assinatura vigente do tenant, pelo código (`plan_free`,
 * `plan_essential`…). O signup nasce em teste do `plan_professional`, que já
 * traz `feature_ai`: o tenant "sem IA" de um gate de entitlement é o do
 * `plan_free`.
 *
 * [ALERTA] Vale só antes de a empresa usar o sistema no teste: desde a Etapa 347
 * o efetivo de entitlements tem cache de 60 s por empresa, invalidado só pela
 * gravação do back (ver `enableFeatureFlagDirect`). Depois do primeiro uso, use
 * `apiChangeTenantPlanBySuperAdmin` (`helpers/platform-panel.ts`).
 */
export function setSubscriptionPlanDirect(tenantId: string, planCode: string): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeCode = planCode.replace(/'/g, "''");
  execSql(`
    UPDATE "Subscriptions"
       SET "PlanId" = (SELECT "Id" FROM "Plans" WHERE "Code" = '${safeCode}'),
           "UpdatedAt" = now()
     WHERE "TenantId" = '${safeTenant}' AND "Status" <> 'Canceled';
  `);
}

/**
 * Fatura vencida sem esperar o calendário: a fatura que nasce do webhook do
 * Asaas é emitida "agora" e o domínio recusa vencimento anterior à emissão
 * (`Invoice.Create`), então o vencimento passado da pré-condição é gravado
 * direto, pela id do payment no Asaas. Mesmo desenho do `setCreditExpiresAtDirect`.
 */
export function setInvoiceDueDateDirect(asaasPaymentId: string, isoDate: string): void {
  const safeId = asaasPaymentId.replace(/'/g, "''");
  const safeDate = isoDate.replace(/'/g, "''");
  execSql(
    `UPDATE "Invoices" SET "DueDate" = '${safeDate}', "UpdatedAt" = now() WHERE "AsaasPaymentId" = '${safeId}';`,
  );
}

/**
 * Envelhece o `CreatedAt` do evento. Para métrica com carência sobre a criação
 * (o alerta `missing-links` do SuperAdmin ignora os criados nos últimos 15 min,
 * que ainda estariam no Outbox): sem isto o evento do spec nunca entra na conta.
 */
export function backdateEventCreatedAtDirect(eventId: string, minutes: number): void {
  const safeId = eventId.replace(/'/g, "''");
  const safeMinutes = Math.trunc(minutes);
  execSql(
    `UPDATE "Events" SET "CreatedAt" = "CreatedAt" - interval '${safeMinutes} minutes' WHERE "Id" = '${safeId}';`,
  );
}

/**
 * Troca o local do evento direto no banco, sem passar pela trava do contrato
 * assinado (a tela e o `PATCH` não mudam o local da festa com contrato
 * formalizado). É a "festa que mudou depois da proposta" do 9.13, como a massa.
 */
export function setEventLocationDirect(eventId: string, location: string): void {
  const safeId = eventId.replace(/'/g, "''");
  execSql(`UPDATE "Events" SET "Location" = ${unicodeSqlLiteral(location)} WHERE "Id" = '${safeId}';`);
}

/**
 * Literal de texto do Postgres so com ASCII na linha de comando (`U&'...'`, cada
 * caractere fora do ASCII como `\XXXX` ou `\+XXXXXX`). O `psql.exe` recebe o `-c`
 * na pagina de codigo ANSI do Windows: "Chácara" cru chega como byte invalido em
 * UTF-8 e o UPDATE falha (a massa do 9.11 e do 9.13 caiu nisso, 2026-11-26).
 *
 * [NOTA] Desde 2026-11-29 o `execSql` manda o SQL com caractere fora do ASCII
 * pela entrada padrão, em UTF-8; este literal continua valendo (sai só em
 * ASCII, então segue pelo `-c`) e os dois caminhos convivem.
 */
export function unicodeSqlLiteral(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "'") out += "''";
    else if (ch === '\\') out += '\\\\';
    else if (code < 0x80) out += ch;
    else if (code <= 0xffff) out += '\\' + code.toString(16).padStart(4, '0');
    else out += '\\+' + code.toString(16).padStart(6, '0');
  }
  return `U&'${out}'`;
}

/**
 * Mensagens do outbox da formalização de um aditivo (AD-D): status e quantas
 * vezes foram tentadas. Filtra pelo id do aditivo no payload.
 */
export function addendumFormalizedOutboxDirect(
  tenantId: string,
  addendumId: string,
): Array<{ id: string; status: string; attempts: number }> {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeAddendum = addendumId.replace(/'/g, "''").toLowerCase();
  const out = execSql(`
    SELECT "Id" || '|' || "Status" || '|' || "Attempts" FROM "OutboxMessages"
     WHERE "TenantId" = '${safeTenant}'
       AND "MessageType" LIKE '%ContractAddendumFormalized%'
       AND lower("Payload") LIKE '%${safeAddendum}%'
     ORDER BY "CreatedAt";`);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, status, attempts] = line.split('|');
      return { id: id!, status: status!, attempts: Number(attempts) };
    });
}

/**
 * Reentrega a mensagem do outbox (o que um retry do publicador faria): volta
 * para `Pending`, sem claim e sem `PublishedAt`. O consumidor deduplica por
 * `(MessageId, ConsumerName)`, então a segunda entrega não pode aplicar de novo.
 */
export function redeliverOutboxMessageDirect(outboxMessageId: string): void {
  const safeId = outboxMessageId.replace(/'/g, "''");
  execSql(`
    UPDATE "OutboxMessages"
       SET "Status" = 'Pending', "PublishedAt" = NULL, "NextRetryAt" = NULL,
           "ClaimedBy" = NULL, "ClaimedAt" = NULL
     WHERE "Id" = '${safeId}';`);
}

/**
 * Link de aceite do aditivo vencido sem esperar a validade (Etapa 290, A23): a
 * validade é de até 15 dias, e só o `AddendumExpiryWorker` passa o aditivo a
 * `Expired`. O spec põe o `ExpiresAt` no passado e pede "rodar agora".
 */
export function expireAddendumLinkDirect(addendumId: string): void {
  const safeId = addendumId.replace(/'/g, "''");
  execSql(`UPDATE "ContractAddendums" SET "ExpiresAt" = now() - interval '1 hour' WHERE "Id" = '${safeId}';`);
}

/**
 * Documentos gravados para um aditivo (`DocumentFiles.AddendumId`, que o DTO
 * de documento não expõe): tipo e nome original, na ordem do upload.
 */
export function addendumDocumentFilesDirect(addendumId: string): Array<{ documentType: string; originalFilename: string }> {
  const safeId = addendumId.replace(/'/g, "''");
  const out = execSql(`
    SELECT "DocumentType" || '|' || coalesce("OriginalFilename", '') FROM "DocumentFiles"
     WHERE "AddendumId" = '${safeId}' ORDER BY "UploadedAt";`);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [documentType, originalFilename] = line.split('|');
      return { documentType: documentType!, originalFilename: originalFilename ?? '' };
    });
}

/** Status de um envelope de assinatura digital pela chave do provedor (o `GET` do aditivo só traz o mais novo). */
export function signatureEnvelopeStatusDirect(providerDocumentKey: string): string {
  const safeKey = providerDocumentKey.replace(/'/g, "''");
  return execSql(`SELECT "Status" FROM "DigitalSignatureEnvelopes" WHERE "ProviderDocumentKey" = '${safeKey}';`);
}

/**
 * Formulário pós-aceite respondido com "festa ao ar livre e descoberta". O
 * `PATCH /api/events/{id}/form-data` devolve 409 na PRIMEIRA gravação do
 * formulário (achado do e2e de 2026-10-04: o AppService faz `AddAsync` e depois
 * `Update` da mesma entidade nova), então a pré-condição vai direto no banco.
 */
export function seedOpenAirFormDataDirect(eventId: string): void {
  const safeId = eventId.replace(/'/g, "''");
  execSql(`
    INSERT INTO "PostApprovalFormData"
      ("Id", "TenantId", "EventId", "IsCovered", "IsIndoor", "IsConfirmed",
       "LastFilledAt", "CreatedAt", "UpdatedAt", "IsDeleted", "ReengagementConsent")
    SELECT gen_random_uuid(), e."TenantId", e."Id", false, false, false,
           now(), now(), now(), false, false
      FROM "Events" e WHERE e."Id" = '${safeId}';
  `);
}

/**
 * Endereço estruturado do evento (cidade e UF do argumento, o resto fixo).
 * Evento aberto ao público nasce só com o texto de `location` e não há
 * endpoint que grave o endereço dele (o do evento comercial vem do aceite do
 * orçamento). Todos os campos obrigatórios do `Address` vão preenchidos: com
 * algum nulo, o EF materializa o endereço como ausente.
 */
export function setEventAddressDirect(eventId: string, city: string, state: string): void {
  const safeId = eventId.replace(/'/g, "''");
  const safeCity = city.replace(/'/g, "''");
  const safeState = state.replace(/'/g, "''");
  execSql(`
    UPDATE "Events"
       SET "Address_ZipCode" = '80010-000', "Address_Street" = 'Rua XV de Novembro',
           "Address_Number" = '1000', "Address_Neighborhood" = 'Centro',
           "Address_City" = '${safeCity}', "Address_State" = '${safeState}',
           "Address_Country" = 'BR', "UpdatedAt" = now()
     WHERE "Id" = '${safeId}';
  `);
}

/**
 * Super Admin novo SEM MFA (o `superadmin@dev.local` do seed nasce com TOTP
 * desde a Etapa 235). Sem fluxo de criação de Super Admin pela API, vai por SQL
 * como o `User.CreateSuperAdmin` do back: `TenantId` vazio, `Type`/`Role`
 * `SuperAdmin`; senha `Dev12345!` pelo hash reusado do seed.
 */
export function seedSuperAdminDirect(emailPrefix = 'superadmin'): { email: string; password: string } {
  const email = `${emailPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@e2e.test`;
  const safeEmail = email.replace(/'/g, "''");
  const hash = execSql(
    `SELECT "PasswordHash" FROM "Users" WHERE "Email" = 'superadmin@dev.local';`,
  );
  if (!hash) {
    throw new Error('superadmin@dev.local nao seedado — rode npm run db:reset');
  }
  const safeHash = hash.replace(/'/g, "''");
  execSql(`
    INSERT INTO "Users"
      ("Id", "TenantId", "Type", "Email", "PasswordHash", "Name",
       "Role", "Status", "HasPasswordCredential", "FailedLoginAttempts",
       "SecurityStamp", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '00000000-0000-0000-0000-000000000000', 'SuperAdmin', '${safeEmail}',
       '${safeHash}', 'E2E SuperAdmin', 'SuperAdmin', 'Active',
       true, 0, ${NEW_SECURITY_STAMP_SQL}, now(), now(), false);
  `);
  return { email, password: 'Dev12345!' };
}

/**
 * Envelhece o `CreatedAt` do usuário: a carência do MFA obrigatório (Etapa 235)
 * conta da criação da conta. Chamar ANTES do primeiro request autenticado do
 * usuário: o validador de token guarda a data num snapshot em cache.
 */
export function backdateUserCreatedAtDirect(userId: string, days: number): void {
  const safeId = userId.replace(/'/g, "''");
  const safeDays = Math.trunc(days);
  execSql(
    `UPDATE "Users" SET "CreatedAt" = now() - interval '${safeDays} days' WHERE "Id" = '${safeId}';`,
  );
}

/**
 * Marca o tenant como já configurado (`Tenant.CompleteOnboarding`). Para o dono
 * que toma 403 do MFA em toda rota, inclusive no `complete-onboarding`, e para a
 * sessão de impersonação, que é só leitura.
 */
export function setTenantOnboardedDirect(tenantId: string): void {
  const safeId = tenantId.replace(/'/g, "''");
  execSql(`UPDATE "Tenants" SET "IsOnboarded" = true WHERE "Id" = '${safeId}';`);
}

/** Quantos links mágicos já foram emitidos para a conta deste e-mail (só o hash fica no banco). */
export function countMagicLinkTokensDirect(email: string): number {
  const safeEmail = email.replace(/'/g, "''");
  const result = execSql(`
    SELECT COUNT(*) FROM "MagicLinkTokens" m
      JOIN "Users" u ON u."Id" = m."UserId"
     WHERE LOWER(u."Email") = LOWER('${safeEmail}');
  `);
  return parseInt(result, 10);
}

/**
 * Exclusão lógica do evento. Não há endpoint que exclua evento comercial (o
 * caminho é cancelar); o soft-delete existe para o que vem de fora (purga do
 * tenant), e o link público do formulário tem de fechar nele também (Etapa 233).
 */
export function softDeleteEventDirect(eventId: string): void {
  const safeId = eventId.replace(/'/g, "''");
  execSql(`UPDATE "Events" SET "IsDeleted" = true, "UpdatedAt" = now() WHERE "Id" = '${safeId}';`);
}

/**
 * Validade do link do formulário pós-aceite vencida agora. O prazo real é o
 * fim de D+1 no fuso do evento, gravado na emissão (Etapa 233); a festa não
 * nasce no passado, então o "depois de D+1" se reproduz movendo o prazo.
 */
export function expireEventFormLinkDirect(eventId: string): void {
  const safeId = eventId.replace(/'/g, "''");
  execSql(
    `UPDATE "Events" SET "FormPublicTokenExpiresAt" = now() - interval '1 minute' WHERE "Id" = '${safeId}';`,
  );
}

/**
 * Festa de ontem encerrada há `hoursAgo` horas (Etapa 296, checkout da festa).
 * Não há endpoint que encerre festa no passado: a festa não nasce no passado e
 * o encerramento usa o relógio do back, então data, status e `CompletedAt` vão
 * direto no banco. Com `hoursAgo` acima do prazo da conclusão automática (12 h
 * por padrão), o ciclo diário (`trigger-overdue`) já alcança a festa.
 */
export function completeEventInThePastDirect(eventId: string, hoursAgo: number): void {
  const safeId = eventId.replace(/'/g, "''");
  const safeHours = Math.trunc(hoursAgo);
  execSql(`
    UPDATE "Events"
       SET "EventDate" = current_date - 1, "EndDate" = current_date - 1,
           "Status" = 'Completed', "CompletedAt" = now() - interval '${safeHours} hours'
     WHERE "Id" = '${safeId}';
  `);
}

/** Números do `RefusalReasonCategory` do back. */
const REFUSAL_CATEGORY = { Price: 1, DateUnavailable: 2 } as const;

/**
 * Análise do Raio-X já concluída para a recusa vigente do orçamento (fluxo 5.20).
 * Direto no banco porque quem conclui é o worker, com um provedor de IA. O evento
 * da recusa pode ter criado a análise pendente antes: a chave é a mesma, e a linha
 * vira concluída.
 */
export function seedCompletedRefusalAnalysisDirect(
  budgetId: string,
  analysis: { category: keyof typeof REFUSAL_CATEGORY; summary: string; lostValue: number },
): void {
  execSql(`
    INSERT INTO "RefusalAnalyses"
      ("Id", "TenantId", "SourceType", "SourceId", "SourceClosedAt", "Status", "AttemptCount", "ProcessedAt",
       "Category", "Confidence", "Summary", "LostValue", "SourceReason", "RelatedBudgetId", "CreatedAt", "UpdatedAt", "IsDeleted")
    SELECT gen_random_uuid(), "TenantId", 2, "Id", "RefusedAt", 2, 1, now(),
           ${REFUSAL_CATEGORY[analysis.category]}, 0.95, '${analysis.summary.replace(/'/g, "''")}', ${analysis.lostValue},
           "RefusalReason", "Id", now(), now(), false
      FROM "Budgets" WHERE "Id" = '${budgetId.replace(/'/g, "''")}'
    ON CONFLICT ("TenantId", "SourceType", "SourceId", "SourceClosedAt") DO UPDATE
       SET "Status" = 2, "ProcessedAt" = now(), "NextAttemptAt" = NULL, "Category" = EXCLUDED."Category",
           "Confidence" = EXCLUDED."Confidence", "Summary" = EXCLUDED."Summary", "UpdatedAt" = now();
  `);
}

/** Uso de IA do mês igual a `tokens`: o saldo esgotado (50.000 no período de teste) sem milhares de chamadas. */
export function seedAiTokensUsedDirect(tenantId: string, tokens: number): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeTokens = Math.trunc(tokens);
  execSql(`
    INSERT INTO "AiUsageLogs"
      ("Id", "TenantId", "Provider", "Model", "Action", "PromptTokens", "CompletionTokens", "TotalTokens",
       "CostUsd", "Source", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'OpenAi', 'fake-gpt-4-e2e', 'ProposeBudget', ${safeTokens}, 0, ${safeTokens},
       0, 'Global', now(), now(), false);
  `);
}

/** Uma sugestão da IA para o checkout (Etapa 297): o tipo pelo nome do enum `CheckoutItemKind`. */
export interface CheckoutAiSuggestionSeed {
  title: string;
  kind: 'Task' | 'ReturnMaterial' | 'ClientTalk';
  reason: string;
}

/** Id do checkout vivo da festa; lança se a festa ainda não abriu o checkout (o GET gera). */
function eventCheckoutIdDirect(eventId: string): string {
  const safeId = eventId.replace(/'/g, "''");
  const id = execSql(`SELECT "Id" FROM "EventCheckouts" WHERE "EventId" = '${safeId}' AND "IsDeleted" = false;`);
  if (!id) throw new Error(`a festa ${eventId} não tem checkout: abra-o (GET /api/events/{id}/checkout) antes`);
  return id;
}

/**
 * Sugestões da IA gravadas no checkout já aberto da festa (Etapa 297, 6.21):
 * `Suggested`, origem `Ai`, sem chave, não obrigatórias, com o motivo, como o
 * `EventCheckout.AddAiSuggestions` grava, e `LastAiSuggestedAt` de
 * `suggestedMinutesAgo` minutos atrás (o cooldown de 1 hora do "Sugerir de
 * novo" conta dele). Direto no banco porque o provedor de IA de teste não
 * devolve itens de checkout, e aceitar ou descartar precisa de sugestão gravada.
 */
export function seedCheckoutAiSuggestionsDirect(
  eventId: string,
  suggestions: CheckoutAiSuggestionSeed[],
  suggestedMinutesAgo: number,
): void {
  const checkoutId = eventCheckoutIdDirect(eventId);
  const minutes = Math.trunc(suggestedMinutesAgo);
  const esc = (v: string) => v.replace(/'/g, "''");
  const values = suggestions
    .map((s, i) => `(${i + 1}, '${esc(s.title)}', '${esc(s.kind)}', '${esc(s.reason)}')`)
    .join(', ');
  execSql(`
    INSERT INTO "EventCheckoutItems"
      ("Id", "TenantId", "EventCheckoutId", "Source", "Title", "Kind", "IsMandatory", "Status",
       "IsStale", "IsTouched", "AiReason", "SortOrder", "CreatedAt", "UpdatedAt", "IsDeleted")
    SELECT gen_random_uuid(), c."TenantId", c."Id", 'Ai', s.title, s.kind, false, 'Suggested',
           false, false, s.reason,
           (SELECT COALESCE(MAX(i."SortOrder"), 0) FROM "EventCheckoutItems" i WHERE i."EventCheckoutId" = c."Id") + s.ord,
           now(), now(), false
      FROM "EventCheckouts" c
     CROSS JOIN (VALUES ${values}) AS s(ord, title, kind, reason)
     WHERE c."Id" = '${checkoutId}';
    UPDATE "EventCheckouts"
       SET "LastAiSuggestedAt" = now() - interval '${minutes} minutes', "UpdatedAt" = now()
     WHERE "Id" = '${checkoutId}';
  `);
}

/**
 * Recua o `LastAiSuggestedAt` do checkout da festa para `minutesAgo` minutos
 * antes do `now()` do banco, que é o relógio do back (Etapa 297, 6.21): a stack
 * do e2e não tem relógio controlável, e o "Sugerir de novo" depois de 1 hora
 * (R-E5) precisa do cooldown vencido sem esperar.
 */
export function backdateCheckoutAiSuggestedAtDirect(eventId: string, minutesAgo: number): void {
  const checkoutId = eventCheckoutIdDirect(eventId);
  const minutes = Math.trunc(minutesAgo);
  execSql(`
    UPDATE "EventCheckouts"
       SET "LastAiSuggestedAt" = now() - interval '${minutes} minutes', "UpdatedAt" = now()
     WHERE "Id" = '${checkoutId}';
  `);
}

/**
 * Completa o checkout aberto da festa com itens manuais pendentes até `total`
 * itens vivos (Etapa 297, 6.21: o teto de 60 do "Sugerir de novo"). Montar 60
 * itens pela tela ou pela API custaria dezenas de chamadas sem provar nada.
 */
export function fillCheckoutItemsDirect(eventId: string, total: number): void {
  const checkoutId = eventCheckoutIdDirect(eventId);
  const target = Math.trunc(total);
  execSql(`
    INSERT INTO "EventCheckoutItems"
      ("Id", "TenantId", "EventCheckoutId", "Source", "Title", "Kind", "IsMandatory", "Status",
       "IsStale", "IsTouched", "SortOrder", "CreatedAt", "UpdatedAt", "IsDeleted")
    SELECT gen_random_uuid(), c."TenantId", c."Id", 'Manual', 'Item extra ' || n || ' da massa', 'Task', false, 'Pending',
           false, false,
           (SELECT COALESCE(MAX(i."SortOrder"), 0) FROM "EventCheckoutItems" i WHERE i."EventCheckoutId" = c."Id") + n,
           now(), now(), false
      FROM "EventCheckouts" c
     CROSS JOIN generate_series(1, GREATEST(0, ${target} - (
       SELECT COUNT(*) FROM "EventCheckoutItems" i WHERE i."EventCheckoutId" = '${checkoutId}' AND i."IsDeleted" = false
     ))::int) AS n
     WHERE c."Id" = '${checkoutId}';
  `);
}

/**
 * Link público do orçamento vencido agora. A validade real é a do envio
 * (`Budget:PublicLinkValidityDays`); o aceite não a renova (PLANO-HISTORICO-DO-EVENTO
 * §8 item 2 regra 3), então o "link vencido" se reproduz movendo o prazo.
 */
export function expireBudgetPublicLinkDirect(budgetId: string): void {
  const safeId = budgetId.replace(/'/g, "''");
  execSql(
    `UPDATE "Budgets" SET "PublicTokenExpiresAt" = now() - interval '1 minute' WHERE "Id" = '${safeId}';`,
  );
}

/**
 * Vencimento da parcela movido sem passar pelo plano. Criar a parcela já
 * vencida não reproduz o "venceu ontem": o `CreateAsync` do plano recalcula o
 * status na hora e ela nasce `Overdue`, que a varredura do ciclo diário
 * (`Pending`/`PartiallyPaid`) não lê. No uso real a parcela nasce antes do
 * vencimento e fica `Pending` até alguém pagar; aqui ela nasce no futuro e a
 * data volta para o passado, com o status intocado.
 */
export function setInstallmentDueDateDirect(installmentId: string, isoDate: string): void {
  const safeId = installmentId.replace(/'/g, "''");
  const safeDate = isoDate.replace(/'/g, "''");
  execSql(`UPDATE "EventInstallments" SET "DueDate" = '${safeDate}' WHERE "Id" = '${safeId}';`);
}

/**
 * Prazo de confirmação da escala vencido agora: a confirmação automática
 * (`POST /api/events/collaborators/auto-confirm`) só pega a escala `Pending`
 * com o prazo no passado, e a festa não nasce com o prazo vencido.
 */
export function expireCollaboratorConfirmationDeadlineDirect(eventId: string, collaboratorId: string): void {
  const safeEvent = eventId.replace(/'/g, "''");
  const safeCollaborator = collaboratorId.replace(/'/g, "''");
  execSql(
    `UPDATE "EventCollaborators" SET "ConfirmationDeadline" = now() - interval '1 hour' ` +
      `WHERE "EventId" = '${safeEvent}' AND "CollaboratorId" = '${safeCollaborator}';`,
  );
}

/**
 * Exclusão lógica da conversa. Não há endpoint nem tela que exclua conversa (o
 * caminho é arquivar); o soft-delete existe e a anonimização por titular tem de
 * alcançá-lo (PLANO-SEGURANCA §14, E167).
 */
/**
 * Quantas avaliações do cliente (item `ClientRating` do checkout) o
 * `EventCheckoutClientRatingHandler` da Voz do cliente (Etapa 298) já tratou:
 * o transporte grava `ProcessedMessages` depois do handler, inclusive quando ele
 * sai sem gravar (card desligado, plano sem `feature_ai`). É o sinal de que o
 * Outbox já entregou, para afirmar "não gravou" sem corrida com quem muda o
 * card ou o plano logo depois.
 */
export function checkoutRatingHandledCountDirect(checkoutItemId: string): number {
  const safeItem = checkoutItemId.replace(/'/g, "''").toLowerCase();
  return parseInt(
    execSql(`
      SELECT COUNT(*)
        FROM "ProcessedMessages" p
        JOIN "OutboxMessages" o ON o."MessageId" = p."MessageId"
       WHERE p."Consumer" = 'EventCheckoutClientRatingHandler'
         AND o."MessageType" = 'EventCheckoutClientRatingRecordedIntegrationEvent'
         AND lower(o."Payload") LIKE '%${safeItem}%';
    `),
    10,
  );
}

/**
 * Quantos pedidos de sugestão da IA do checkout da festa (Etapa 297) o
 * `EventCheckoutAiSuggestionHandler` já tratou: o transporte grava
 * `ProcessedMessages` depois do handler, inclusive quando ele sai sem pedir à
 * IA (plano sem `feature_ai`, cota). É o sinal de que o Outbox já entregou,
 * para afirmar "nasceu só com o modelo" sem sleep fixo.
 */
export function checkoutAiSuggestionHandledCountDirect(eventId: string): number {
  const safeEvent = eventId.replace(/'/g, "''").toLowerCase();
  return parseInt(
    execSql(`
      SELECT COUNT(*)
        FROM "ProcessedMessages" p
        JOIN "OutboxMessages" o ON o."MessageId" = p."MessageId"
       WHERE p."Consumer" = 'EventCheckoutAiSuggestionHandler'
         AND o."MessageType" = 'EventCheckoutAiSuggestionRequestedIntegrationEvent'
         AND lower(o."Payload") LIKE '%${safeEvent}%';
    `),
    10,
  );
}

export function softDeleteConversationDirect(conversationId: string): void {
  const safeId = conversationId.replace(/'/g, "''");
  execSql(`UPDATE "Conversations" SET "IsDeleted" = true, "UpdatedAt" = now() WHERE "Id" = '${safeId}';`);
}

/**
 * Canal semeado passa a guardar a mídia recebida (`SaveMedia`) e a arquivar o
 * binário no storage (`StoreMediaFiles`, opt-in LGPD da Etapa 106): o
 * `ConversationMediaDownloadWorker` baixa do fake e grava a key no anexo.
 */
export function enableChannelMediaStorageDirect(phoneNumberId: string): void {
  const safePhone = phoneNumberId.replace(/'/g, "''");
  execSql(`
    UPDATE "WhatsappChannelConfigs"
       SET "SaveMedia" = true, "StoreMediaFiles" = true, "UpdatedAt" = now()
     WHERE "PhoneNumberId" = '${safePhone}' AND "IsActive" = true;
  `);
}

/** Anexos das mensagens de uma conversa como estão no banco (key de storage, nome e legenda). */
export function messageAttachmentsDirect(
  conversationId: string,
): Array<{ mediaUrl: string; fileName: string | null; caption: string | null }> {
  const safeId = conversationId.replace(/'/g, "''");
  const json = execSql(`
    SELECT COALESCE(json_agg(json_build_object(
             'mediaUrl', a."MediaUrl", 'fileName', a."FileName", 'caption', a."Caption")), '[]')
      FROM "MessageAttachments" a
      JOIN "Messages" m ON m."Id" = a."MessageId"
     WHERE m."ConversationId" = '${safeId}';
  `);
  return JSON.parse(json || '[]') as Array<{ mediaUrl: string; fileName: string | null; caption: string | null }>;
}

/** Id do usuário pelo e-mail (o `seedUserWithRoleDirect` só devolve e-mail e senha). */
export function userIdByEmailDirect(email: string): string {
  const safeEmail = email.replace(/'/g, "''");
  const id = execSql(`SELECT "Id" FROM "Users" WHERE LOWER("Email") = LOWER('${safeEmail}');`);
  if (!id) throw new Error(`usuário ${email} não encontrado`);
  return id;
}

/**
 * Recua o `CreatedAt` dos avisos de uma festa com os títulos dados, para o
 * teste andar além da janela de dedupe sem esperar o relógio (o aviso
 * "Repertório para avaliar" é um por gestor e festa a cada 20 h, PLANO-
 * REPERTORIO-DA-FESTA §5). Pelo título, que é texto; o `Type` é o enum do back.
 */
export function backdateEventNotificationsDirect(eventId: string, titles: string[], hours: number): void {
  const safeId = eventId.replace(/'/g, "''");
  const list = titles.map((t) => unicodeSqlLiteral(t)).join(', ');
  execSql(`
    UPDATE "Notifications"
       SET "CreatedAt" = "CreatedAt" - interval '${Math.trunc(hours)} hours'
     WHERE "ContextEntityId" = '${safeId}' AND "Title" IN (${list});
  `);
}

/**
 * Aviso não lido no sino do usuário (`Notifications`, status `Unread` = 1, tipo
 * `EventUpcoming` = 4, sem festa de contexto). Para o spec que precisa do
 * contador do sino sem montar o fluxo que gera o aviso (troca de usuário na
 * mesma aba, PLANO-ISOLAMENTO-DE-TENANT-E-SUPER-ADMIN E9).
 */
export function seedUnreadNotificationDirect(tenantId: string, userId: string, title: string): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeUser = userId.replace(/'/g, "''");
  execSql(`
    INSERT INTO "Notifications"
      ("Id", "TenantId", "RecipientUserId", "Type", "Status", "Title", "Message",
       "CreatedAt", "UpdatedAt", "IsDeleted", "RequiresAcknowledgement")
    VALUES
      (gen_random_uuid(), '${safeTenant}', '${safeUser}', 4, 1, ${unicodeSqlLiteral(title)},
       'Aviso semeado pelo e2e.', now(), now(), false, false);
  `);
}

/** Quantos avisos o usuário tem sobre a festa (o colaborador inativo não loga para ler o sino). */
export function countUserEventNotificationsDirect(userId: string, eventId: string): number {
  const safeUser = userId.replace(/'/g, "''");
  const safeEvent = eventId.replace(/'/g, "''");
  return Number(
    execSql(
      `SELECT count(*) FROM "Notifications" WHERE "RecipientUserId" = '${safeUser}' AND "ContextEntityId" = '${safeEvent}';`,
    ),
  );
}

/**
 * Troca o papel do usuário e gira o `SecurityStamp`, como faria a troca de papel
 * de uma tela que ainda não existe: o access token aberto morre no próximo
 * request (depois que o cache de estado do token é esquecido) e o refresh emite
 * outro com o papel novo. Usado para o "Admin rebaixado com a tela aberta".
 * O refresh so renova a familia com o carimbo atual do usuario
 * (`RefreshToken.HasSessionStamp`), entao as sessoes abertas levam o carimbo novo.
 */
export function setUserRoleDirect(userId: string, role: 'Owner' | 'Admin' | 'Manager' | 'Financial'): void {
  const safeId = userId.replace(/'/g, "''");
  execSql(`
    WITH changed AS (
      UPDATE "Users"
         SET "Role" = '${role}', "SecurityStamp" = replace(gen_random_uuid()::text, '-', ''), "UpdatedAt" = now()
       WHERE "Id" = '${safeId}'
      RETURNING "Id", "SecurityStamp"
    )
    UPDATE "RefreshTokens" t
       SET "SessionStamp" = changed."SecurityStamp"
      FROM changed
     WHERE t."UserId" = changed."Id" AND t."Status" = 'Active';
  `);
}

/**
 * Grava a categoria do orçamento sem passar pela validação do back: é a
 * referência a uma categoria de OUTRO tenant que já estava no banco antes da
 * Etapa 230, e que o aceite não pode transformar em checklist do evento.
 */
export function setBudgetEventCategoryDirect(budgetId: string, eventCategoryId: string): void {
  const safeId = budgetId.replace(/'/g, "''");
  const safeCategory = eventCategoryId.replace(/'/g, "''");
  execSql(`UPDATE "Budgets" SET "EventCategoryId" = '${safeCategory}' WHERE "Id" = '${safeId}';`);
}

/**
 * Gateway de cartão do tenant como TESTADO (`Enabled`). O teste de conexão
 * (`POST /api/ticketing/gateway/verify`) chama o Asaas de verdade, com o
 * endereço fixo no provider, e o E2E não tem essa saída: a credencial é gravada
 * pelo `PUT` (cifrada pelo back) e só a marca de verificado vai por SQL.
 */
export function enableTicketingGatewayDirect(tenantId: string): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  execSql(`
    UPDATE "TenantPaymentGatewayConfigs"
       SET "Enabled" = true, "LastVerifiedAt" = now(), "UpdatedAt" = now()
     WHERE "TenantId" = '${safeTenant}';
  `);
}

/** `Document` e `DocumentHash` do cliente como estão no banco (Etapa 234: cifrado + hash). */
export function getClientDocumentColumnsDirect(clientId: string): { document: string; documentHash: string } {
  const safeId = clientId.replace(/'/g, "''");
  const row = execSql(
    `SELECT coalesce("Document", '') || '|' || coalesce("DocumentHash", '') FROM "Clients" WHERE "Id" = '${safeId}';`,
  );
  const [document = '', documentHash = ''] = row.split('|');
  return { document, documentHash };
}

/**
 * Cliente em `Prospect` sem passar pela conversão do lead: o PUT de cliente
 * recusa voltar a prospecto (`ClientAppService`), e o único caminho pela API é o
 * lead convertido, que exige o add-on `feature_leads`. Para o teste que só
 * precisa do rótulo "(prospecto)" numa lista.
 */
export function setClientProspectDirect(clientId: string): void {
  const safeId = clientId.replace(/'/g, "''");
  execSql(`UPDATE "Clients" SET "Status" = 'Prospect', "UpdatedAt" = now() WHERE "Id" = '${safeId}';`);
}

/** `ClientCpf` e `Restrictions` do formulário pós-aceite como estão no banco. */
export function getFormDataPersonalColumnsDirect(eventId: string): { clientCpf: string; restrictions: string } {
  const safeId = eventId.replace(/'/g, "''");
  const row = execSql(`
    SELECT coalesce("ClientCpf", '') || '|' || coalesce("Restrictions", '')
      FROM "PostApprovalFormData" WHERE "EventId" = '${safeId}' AND "IsDeleted" = false;
  `);
  const [clientCpf = '', restrictions = ''] = row.split('|');
  return { clientCpf, restrictions };
}

/** Nomes das colunas de uma tabela, para afirmar que uma coluna NÃO existe mais. */
export function tableColumnsDirect(table: string): string[] {
  const safeTable = table.replace(/'/g, "''");
  return execSql(
    `SELECT column_name FROM information_schema.columns WHERE table_name = '${safeTable}' ORDER BY 1;`,
  )
    .split(/\r?\n/)
    .filter((c) => c.length > 0);
}

/** A linha inteira do pedido de exportação em JSON (`row_to_json`), para procurar o token cru nela. */
export function dataExportRowJsonDirect(exportId: string): string {
  const safeId = exportId.replace(/'/g, "''");
  return execSql(`SELECT row_to_json(r)::text FROM "DataExportRequests" r WHERE "Id" = '${safeId}';`);
}

/**
 * Slug do link público de leads (`/leads/by-slug/{slug}`): é o `Subdomain` do
 * tenant, que o signup não grava e o tenant não edita pela API (fica com o
 * Super Admin). Grava um slug único, minúsculo como o lookup espera, e o
 * devolve.
 */
export function setTenantSubdomainDirect(tenantId: string, slug: string): string {
  const safeId = tenantId.replace(/'/g, "''");
  const safeSlug = slug.toLowerCase().replace(/'/g, "''");
  execSql(`UPDATE "Tenants" SET "Subdomain" = '${safeSlug}', "UpdatedAt" = now() WHERE "Id" = '${safeId}';`);
  return safeSlug;
}

/**
 * Insight do Painel (`AiInsights`) já detectado, status `New`. Quem os cria é o
 * worker de detecção, que precisa de meses de histórico: para a tela mostrar a
 * faixa com um cartão, a linha vai direto no banco. Devolve o id.
 */
export function seedAiInsightDirect(tenantId: string, title: string): string {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeTitle = title.replace(/'/g, "''");
  return execSql(`
    INSERT INTO "AiInsights"
      ("Id", "TenantId", "Kind", "Severity", "DedupeKey", "Title", "Explanation",
       "SuggestedAction", "MetricSnapshotJson", "AiGenerated", "DetectedAt", "DetectedOn",
       "Status", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 1, 2, 'e2e-' || gen_random_uuid()::text,
       '${safeTitle}', 'Receita do mes abaixo da media (E2E).', 'Revise as cobrancas em aberto.',
       '{}', false, now(), current_date, 1, now(), now(), false)
    RETURNING "Id";
  `).split(/\r?\n/)[0]!.trim();
}

// ─────────────────────────── expurgo aprovado (PLANO-EXPURGO-DE-DADOS) ───────────────────────────

/**
 * Entrega e retirada da locação recuadas para `isoDate` (`yyyy-MM-dd`). O prazo
 * do endereço de entrega (P7) conta 5 anos da retirada, e a locação não nasce
 * no passado (Etapa 336).
 */
export function backdateRentalPickupDirect(rentalId: string, isoDate: string): void {
  const safeId = rentalId.replace(/'/g, "''");
  const safeDate = isoDate.replace(/'/g, "''");
  execSql(`
    UPDATE "Rentals"
       SET "DeliveryDate" = '${safeDate}', "PickupDate" = '${safeDate}', "UpdatedAt" = now()
     WHERE "Id" = '${safeId}';
  `);
}

export interface PendingPurgeRow {
  status: string;
  detectedAt: string;
  lastDetectedAt: string;
  postponedUntil: string | null;
}

/**
 * A `PendingPurge` como está no banco. O `LastDetectedAt` não sai na API: é
 * por ele que o spec sabe que mais um ciclo da detecção passou sem apagar nada.
 */
export function pendingPurgeDirect(pendingPurgeId: string): PendingPurgeRow {
  const safeId = pendingPurgeId.replace(/'/g, "''");
  const json = execSql(`
    SELECT json_build_object(
             'status', "Status", 'detectedAt', "DetectedAt", 'lastDetectedAt', "LastDetectedAt",
             'postponedUntil', "PostponedUntil")
      FROM "PendingPurges" WHERE "Id" = '${safeId}';
  `);
  if (!json) throw new Error(`PendingPurge ${pendingPurgeId} não encontrada`);
  return JSON.parse(json) as PendingPurgeRow;
}

/**
 * Traz a data do adiamento para ontem (UTC). A data mínima aceita é amanhã, e a
 * detecção devolve a `AwaitingApproval` quando `PostponedUntil <= hoje` (UTC).
 */
export function expirePendingPurgePostponementDirect(pendingPurgeId: string): void {
  const safeId = pendingPurgeId.replace(/'/g, "''");
  execSql(`
    UPDATE "PendingPurges"
       SET "PostponedUntil" = (now() at time zone 'utc')::date - 1, "UpdatedAt" = now()
     WHERE "Id" = '${safeId}' AND "Status" = 'Postponed';
  `);
}

/** `TenantClosureStatus` do back, gravado como inteiro. */
const TENANT_CLOSURE_STATUS: Record<number, string> = {
  1: 'PendingGracePeriod',
  2: 'Canceled',
  3: 'Closed',
  4: 'Purged',
};

export interface TenantClosureRow {
  id: string;
  status: string;
  closedAt: string | null;
  scheduledPurgeAt: string | null;
  purgedAt: string | null;
}

/** O encerramento mais recente do tenant como está no banco, ou `undefined`. */
export function tenantClosureDirect(tenantId: string): TenantClosureRow | undefined {
  const safeTenant = tenantId.replace(/'/g, "''");
  const json = execSql(`
    SELECT json_build_object(
             'id', "Id", 'status', "Status", 'closedAt', "ClosedAt",
             'scheduledPurgeAt', "ScheduledPurgeAt", 'purgedAt', "PurgedAt")
      FROM "TenantClosures" WHERE "TenantId" = '${safeTenant}'
     ORDER BY "CreatedAt" DESC LIMIT 1;
  `);
  if (!json) return undefined;
  const row = JSON.parse(json) as Omit<TenantClosureRow, 'status'> & { status: number };
  return { ...row, status: TENANT_CLOSURE_STATUS[row.status] ?? String(row.status) };
}

/** Carência do encerramento vencida agora: o sweep leva a `Closed` e agenda a purga. */
export function expireTenantClosureGraceDirect(closureId: string): void {
  const safeId = closureId.replace(/'/g, "''");
  execSql(`
    UPDATE "TenantClosures"
       SET "GracePeriodEndsAt" = now() - interval '1 minute', "UpdatedAt" = now()
     WHERE "Id" = '${safeId}';
  `);
}

/**
 * Encerramento `Closed` há `closedDaysAgo` dias, com a purga agendada para 90
 * dias depois do fechamento (vencida quando `closedDaysAgo` passa de 90).
 * Chamar depois do fechamento: o sweep regrava as duas datas ao fechar.
 */
export function backdateTenantClosureDirect(closureId: string, closedDaysAgo: number): void {
  const safeId = closureId.replace(/'/g, "''");
  const days = Math.trunc(closedDaysAgo);
  execSql(`
    UPDATE "TenantClosures"
       SET "ClosedAt" = now() - interval '${days} days',
           "ScheduledPurgeAt" = now() - interval '${days} days' + interval '90 days',
           "UpdatedAt" = now()
     WHERE "Id" = '${safeId}';
  `);
}

/** Linhas de uma tabela tenant-scoped do tenant, inclusive as soft-deletadas. */
export function tenantRowCountDirect(tenantId: string, table: string): number {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeTable = table.replace(/"/g, '');
  return parseInt(execSql(`SELECT COUNT(*) FROM "${safeTable}" WHERE "TenantId" = '${safeTenant}';`), 10);
}

/**
 * A empresa-isca semeada no boot do E2E (`E2ECanaryTenantSeeder`, PLANO-ISOLAMENTO
 * §11 regra 1) e o e-mail do dono dela, que tem o marcador; `undefined` sem isca.
 */
export function canaryTenantDirect(): { tenantId: string; ownerEmail: string } | undefined {
  const row = execSql(
    `SELECT t."Id" || '|' || u."Email" FROM "Tenants" t JOIN "Users" u ON u."TenantId" = t."Id" ` +
      `WHERE t."IsCanary" = true ORDER BY u."CreatedAt" LIMIT 1;`,
  );
  if (!row) return undefined;
  const [tenantId, ownerEmail] = row.split('|');
  return { tenantId: tenantId!, ownerEmail: ownerEmail! };
}

/**
 * Ids dos `SecurityEvent` de um tipo (o nome do enum, gravado como texto) de uma
 * empresa a partir de um instante, do mais antigo ao mais novo.
 */
export function securityEventIdsDirect(tenantId: string, eventType: string, sinceIso: string): string[] {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safeType = eventType.replace(/'/g, "''");
  const safeSince = sinceIso.replace(/'/g, "''");
  const out = execSql(
    `SELECT "Id" FROM "SecurityEvents" WHERE "TenantId" = '${safeTenant}' AND "EventType" = '${safeType}' ` +
      `AND "CreatedAt" >= '${safeSince}'::timestamptz ORDER BY "CreatedAt";`,
  );
  return out ? out.split(/\r?\n/).filter(Boolean) : [];
}

/** A reivindicação de um consumidor do `IWorkLedger` (`ProcessedMessages`) para uma mensagem. */
export function processedMessageExistsDirect(messageId: string, consumer: string): boolean {
  const safeId = messageId.replace(/'/g, "''");
  const safeConsumer = consumer.replace(/'/g, "''");
  return (
    execSql(
      `SELECT COUNT(*) FROM "ProcessedMessages" WHERE "MessageId" = '${safeId}' AND "Consumer" = '${safeConsumer}';`,
    ) !== '0'
  );
}

/**
 * Conta tenants — útil pra smoke tests de "API está respondendo e DB tem dados".
 */
export function countTenants(): number {
  const result = execSql('SELECT COUNT(*) FROM "Tenants";');
  return parseInt(result, 10);
}

/**
 * Apaga tudo do banco (cuidado!). Usado pelo script db:reset.
 * Preserva schema (não dropa tabelas) — só limpa dados.
 *
 * [ALERTA] A trilha do painel (`SuperAdminAuditLogs`) recusa TRUNCATE pelo
 * trigger `super_admin_audit_logs_no_truncate` (Etapa 346). Ele é desligado
 * antes do laço e religado depois, no mesmo bloco DO (uma transação: se cair, o
 * trigger volta ligado), só se existir. Antes do laço porque o CASCADE de outra
 * tabela também alcançaria a trilha. Mesma SQL de `scripts/db-reset.js`.
 */
export function truncateAllData(): void {
  execSql(`
    DO $$
    DECLARE
      r RECORD;
      has_guard boolean := EXISTS (
        SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'SuperAdminAuditLogs'
          AND t.tgname = 'super_admin_audit_logs_no_truncate'
      );
    BEGIN
      IF has_guard THEN
        EXECUTE 'ALTER TABLE "SuperAdminAuditLogs" DISABLE TRIGGER super_admin_audit_logs_no_truncate';
      END IF;
      FOR r IN (
        SELECT tablename FROM pg_tables
        WHERE schemaname = 'public' AND tablename != '__EFMigrationsHistory'
      ) LOOP
        EXECUTE 'TRUNCATE TABLE "' || r.tablename || '" RESTART IDENTITY CASCADE';
      END LOOP;
      IF has_guard THEN
        EXECUTE 'ALTER TABLE "SuperAdminAuditLogs" ENABLE TRIGGER super_admin_audit_logs_no_truncate';
      END IF;
    END $$;
  `);
}

// ─────────────────────────── telas de IA (Etapa 483, área 18) ───────────────────────────

/**
 * Uma chamada de IA no extrato (`AiUsageLogs`), o consumo que a tela "Uso de
 * IA" soma e que a franquia do mês desconta. A API só grava no instante da
 * chamada e com os créditos do provedor: mês passado e número escolhido vão
 * direto no banco. `action`: o nome do enum `AiAction`. `mediaUnits`: imagens
 * (`AnalyzeImage`) ou minutos de áudio, que a franquia de mídia do mês soma.
 * `costUsd` e `model`: o que o painel do Super Admin mostra (16.23).
 */
export function seedAiUsageDirect(input: { tenantId: string; action: string; tokens: number; createdAt: Date; mediaUnits?: number; costUsd?: number; model?: string }): void {
  const safeTenant = input.tenantId.replace(/'/g, "''");
  const safeAction = input.action.replace(/'/g, "''");
  const safeModel = (input.model ?? 'gpt-4o-mini').replace(/'/g, "''");
  const total = Math.trunc(input.tokens);
  const prompt = Math.trunc(total * 0.7);
  const at = input.createdAt.toISOString();
  execSql(`
    INSERT INTO "AiUsageLogs"
      ("Id", "TenantId", "Provider", "Model", "Action", "PromptTokens", "CompletionTokens",
       "TotalTokens", "MediaUnits", "CostUsd", "Source", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      (gen_random_uuid(), '${safeTenant}', 'OpenAi', '${safeModel}', '${safeAction}', ${prompt}, ${total - prompt},
       ${total}, ${input.mediaUnits ?? 'NULL'}, ${input.costUsd ?? 0}, 'Global', '${at}', '${at}', false);
  `);
}

/**
 * Uma conversa e os envios de WhatsApp dela (`WhatsAppOutboundMessages`), o que
 * o "Uso WhatsApp" do painel conta por empresa e mês (16.23). A API grava o
 * envio no instante em que ele sai, então o mês passado vai direto no banco.
 * `outsideWindow`: fora das 24 horas (modelo); só esses entram na conta.
 */
export function seedWhatsAppSendsDirect(tenantId: string, phone: string, sends: Array<{ sentAt: Date; outsideWindow: boolean }>): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const safePhone = phone.replace(/'/g, "''");
  const conversationId = randomUUID();
  const rows = sends.map(({ sentAt, outsideWindow }) => {
    const at = sentAt.toISOString();
    return `(gen_random_uuid(), '${safeTenant}', '${conversationId}', '${outsideWindow ? 'Template' : 'Text'}', 'Reply', ${outsideWindow}, '${safePhone}', '${at}', '${at}', '${at}', false)`;
  });
  execSql(`
    INSERT INTO "Conversations"
      ("Id", "TenantId", "Channel", "ContactPhone", "ContactName", "Category", "Status", "LastMessageAt",
       "UnreadCount", "IsRecurring", "AiHandling", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      ('${conversationId}', '${safeTenant}', 'Whatsapp', '${safePhone}', 'Cliente da massa', 'Other', 'Active', now(),
       0, false, 'Automatic', now(), now(), false);
    INSERT INTO "WhatsAppOutboundMessages"
      ("Id", "TenantId", "ConversationId", "ContentType", "Origin", "SentOutsideWindow", "ToPhone", "SentAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES ${rows.join(', ')};
  `);
}

/**
 * Situação do modelo de WhatsApp do catálogo trocada sem passar pela Meta
 * (modelo reprovado depois de escolhido na Central de IA): a gravação da
 * configuração só aceita modelo aprovado.
 */
export function setWhatsAppTemplateStatusDirect(templateId: string, status: 'Approved' | 'Rejected' | 'Disabled'): void {
  const safeId = templateId.replace(/'/g, "''");
  execSql(`UPDATE "WhatsAppTemplates" SET "Status" = '${status}' WHERE "Id" = '${safeId}';`);
}

/** Categoria do modelo trocada depois de escolhido: a "Festa de novo" recusa gravar modelo que não é de Divulgação. */
export function setWhatsAppTemplateCategoryDirect(templateId: string, category: 'Utility' | 'Marketing'): void {
  const safeId = templateId.replace(/'/g, "''");
  execSql(`UPDATE "WhatsAppTemplates" SET "Category" = '${category}' WHERE "Id" = '${safeId}';`);
}

/**
 * Telefone do cliente sem utilidade para o WhatsApp: `null` (sem telefone) ou
 * curto demais ("4199"), que o cadastro recusa e só existe em dado antigo.
 */
export function setClientPhoneDirect(clientId: string, phone: string | null): void {
  const safeId = clientId.replace(/'/g, "''");
  const value = phone === null ? 'NULL' : `'${phone.replace(/'/g, "''")}'`;
  execSql(`UPDATE "Clients" SET "Phone" = ${value}, "PhoneNormalized" = NULL WHERE "Id" = '${safeId}';`);
}

/** Previsão de caixa calculada há `hours` horas: passa do prazo de 1 h entre um cálculo e outro. */
export function backdateCashflowForecastDirect(tenantId: string, hours: number): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  execSql(`UPDATE "CashflowForecasts" SET "GeneratedAt" = now() - interval '${Math.trunc(hours)} hours' WHERE "TenantId" = '${safeTenant}';`);
}

/** Resumo da semana gerado há `hours` horas: passa do prazo de 1 h entre um e outro. */
export function backdateWeeklyDigestDirect(tenantId: string, hours: number): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  execSql(`UPDATE "WeeklyDigests" SET "GeneratedAt" = now() - interval '${Math.trunc(hours)} hours' WHERE "TenantId" = '${safeTenant}';`);
}

/**
 * O resumo mais recente da empresa copiado para `weeksAgo` semanas antes, com
 * os números e o texto dados: a API só gera o da semana atual. A agenda e os
 * orçamentos a vencer saem vazios (eram da semana de origem).
 */
export function cloneWeeklyDigestToPastDirect(
  tenantId: string,
  weeksAgo: number,
  week: { previousEvents: number; previousRevenue: number; currentEvents: number; content: string },
): void {
  const safeTenant = tenantId.replace(/'/g, "''");
  const days = Math.trunc(weeksAgo) * 7;
  const shifted = (key: string) => `to_char(("DataSnapshotJson"::jsonb ->> '${key}')::date - ${days}, 'YYYY-MM-DD')`;
  execSql(`
    INSERT INTO "WeeklyDigests"
      ("Id", "TenantId", "WeekStart", "GeneratedAt", "Source", "ContentMarkdown", "DataSnapshotJson",
       "GeneratedByUserId", "DeliveredInApp", "DeliveredViaEmail", "CreatedAt", "UpdatedAt", "IsDeleted")
    SELECT gen_random_uuid(), "TenantId", "WeekStart" - ${days},
           "GeneratedAt" - interval '${days} days', "Source", '${week.content.replace(/'/g, "''")}',
           ("DataSnapshotJson"::jsonb
             || jsonb_build_object(
                  'weekStart', ${shifted('weekStart')},
                  'previousWeekStart', ${shifted('previousWeekStart')},
                  'previousWeekEnd', ${shifted('previousWeekEnd')},
                  'previousWeek', ("DataSnapshotJson"::jsonb -> 'previousWeek')
                    || jsonb_build_object('eventsCount', ${Math.trunc(week.previousEvents)}, 'revenue', ${week.previousRevenue}),
                  'currentWeek', ("DataSnapshotJson"::jsonb -> 'currentWeek')
                    || jsonb_build_object('eventsCount', ${Math.trunc(week.currentEvents)}),
                  'upcomingEvents', '[]'::jsonb,
                  'expiringBudgets', '[]'::jsonb))::text,
           "GeneratedByUserId", "DeliveredInApp", "DeliveredViaEmail",
           "CreatedAt" - interval '${days} days', "UpdatedAt" - interval '${days} days', false
      FROM "WeeklyDigests"
     WHERE "TenantId" = '${safeTenant}' AND "IsDeleted" = false
     ORDER BY "WeekStart" DESC
     LIMIT 1;
  `);
}

/** Festa concluída no dia dado, no passado (o `completeEventInThePastDirect` só põe em ontem). */
export function completeEventOnDirect(eventId: string, isoDate: string): void {
  const safeId = eventId.replace(/'/g, "''");
  const safeDate = isoDate.replace(/'/g, "''");
  execSql(`
    UPDATE "Events"
       SET "EventDate" = '${safeDate}', "EndDate" = '${safeDate}',
           "Status" = 'Completed', "CompletedAt" = '${safeDate}'::date + interval '22 hours'
     WHERE "Id" = '${safeId}';
  `);
}

/** Dia da semana (0 = domingo) e hora da rotina, como `CashflowForecastOptions` e `WeeklyDigestOptions` do back. */
const WEEKLY_SCHEDULES = {
  CashflowForecastWorker: { weekday: 0, hour: 6 },
  WeeklyDigestWorker: { weekday: 1, hour: 8 },
} as const;

/** Namespace do `WorkLedger.MessageIdFor` do back (UUID v5 de `empresa|consumidor|chave`). */
const WORK_LEDGER_NAMESPACE = '5b0f3c1e8f7a4d2b9c612a7e4d9b0c35';

/**
 * Marca a rotina semanal como já feita nesta empresa, no período atual e no
 * seguinte (`ProcessedMessages`, consumidor `Schedule:<worker>`), para a
 * empresa "sem previsão" ou "sem resumo" continuar assim: a rotina passa de
 * hora em hora e calcula sozinha toda empresa com o recurso ligado cujo
 * período ainda não foi feito.
 *
 * [ALERTA] Repete a chave do `WorkLedger.MessageIdFor` e o período do
 * `ScheduleRule` do back. Mudança lá exige mudar aqui; a quebra aparece como
 * empresa que ganha a previsão ou o resumo sozinha.
 */
export function claimWeeklyScheduleDirect(tenantId: string, worker: keyof typeof WEEKLY_SCHEDULES): void {
  const { weekday, hour } = WEEKLY_SCHEDULES[worker];
  const consumer = `Schedule:${worker}`;
  const [today, hourNow] = execSql(`SELECT to_char(now() AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD HH24');`).split(' ');
  const midnight = Date.parse(`${today}T00:00:00Z`);
  let daysBack = (new Date(midnight).getUTCDay() - weekday + 7) % 7;
  if (daysBack === 0 && Number(hourNow) < hour) daysBack = 7;
  const rows = [-daysBack, 7 - daysBack].map((days) => {
    const period = new Date(midnight + days * 86_400_000).toISOString().slice(0, 10);
    const id = createHash('sha1')
      .update(Buffer.from(WORK_LEDGER_NAMESPACE, 'hex'))
      .update(`${tenantId.toLowerCase()}|${consumer}|${period}`, 'utf8')
      .digest()
      .subarray(0, 16);
    id[6] = (id[6]! & 0x0f) | 0x50;
    id[8] = (id[8]! & 0x3f) | 0x80;
    return `(gen_random_uuid(), '${id.toString('hex')}', '${consumer}', '${tenantId.replace(/'/g, "''")}', now(), now(), now(), false)`;
  });
  execSql(`
    INSERT INTO "ProcessedMessages"
      ("Id", "MessageId", "Consumer", "TenantId", "ProcessedAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES ${rows.join(', ')}
    ON CONFLICT DO NOTHING;
  `);
}

// ─────────────────────────── acervo da comunidade (Etapa 568, fluxo 2.21) ───────────────────────────

/**
 * Item da Biblioteca de Atividades, publicado ou, com `status: 'PendingReview'`,
 * na fila "Pendentes" do painel (16.20). `sourceTenantId`: a empresa que o doou
 * (origem "Doada por um buffet"). O acervo é um só para todas as
 * empresas e nenhum endpoint cria item: ele nasce do seeder do boot ou da
 * contribuição de uma empresa. Ponha o id do lote no nome: o `ContentHash`
 * (mesma conta do `CommunityActivity.ComputeContentHash`) é único na plataforma.
 */
export function seedCommunityActivityDirect(input: {
  name: string;
  category: string;
  description: string;
  minAge: number;
  maxAge: number;
  durationMinutes: number;
  materialsText?: string;
  status?: 'Published' | 'PendingReview';
  sourceTenantId?: string;
  importCount?: number;
}): string {
  const id = randomUUID();
  const status = input.status ?? 'Published';
  const source = input.sourceTenantId === undefined ? 'NULL' : `'${input.sourceTenantId.replace(/'/g, "''")}'`;
  const normalize = (text: string) => text.trim().split(/\s+/).join(' ').toLowerCase();
  const hash = createHash('sha256').update(`${normalize(input.name)}\n${normalize(input.description)}`, 'utf8').digest('hex');
  const materials = input.materialsText === undefined ? 'NULL' : unicodeSqlLiteral(input.materialsText);
  execSql(`
    INSERT INTO "CommunityActivities"
      ("Id", "Name", "Category", "Description", "MinAge", "MaxAge", "DurationMinutes", "MinChildren", "MaxChildren",
       "MaterialsText", "Status", "Origin", "SourceTenantId", "ContentHash", "PublishedAt", "ImportCount", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES
      ('${id}', ${unicodeSqlLiteral(input.name)}, ${unicodeSqlLiteral(input.category)}, ${unicodeSqlLiteral(input.description)},
       ${Math.trunc(input.minAge)}, ${Math.trunc(input.maxAge)}, ${Math.trunc(input.durationMinutes)}, 4, 30,
       ${materials}, '${status}', '${input.sourceTenantId === undefined ? 'PlatformSeed' : 'TenantContribution'}', ${source}, '${hash}',
       ${status === 'Published' ? 'now()' : 'NULL'}, ${Math.trunc(input.importCount ?? 0)}, now(), now(), false);
  `);
  return id;
}
