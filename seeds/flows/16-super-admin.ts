import { unlinkSync } from 'fs';
import { APIRequestContext } from '@playwright/test';
import { createApiContext, createBearerMultipartContext, loginViaApi, signupAndConfirm } from '../../helpers/api-client';
import { apiSetCompanyDocument } from '../../helpers/api-entities';
import { pngBytes } from '../../helpers/binary-files';
import {
  execSql,
  expireTenantClosureGraceDirect,
  seedAiUsageDirect,
  seedApprovedWhatsAppTemplateDirect,
  seedCommunityActivityDirect,
  seedSuperAdminDirect,
  seedUserWithRoleDirect,
  seedWhatsAppSendsDirect,
  setInvoiceDueDateDirect,
  setNumberEntitlementDirect,
  setSubscriptionActiveDirect,
  setTrialEndDirect,
  tenantClosureDirect,
} from '../../helpers/db-helper';
import { STEP_UP_HEADER } from '../../helpers/external-calendar';
import { fakeAsaas } from '../../helpers/fake-providers';
import { storedDocumentFile } from '../../helpers/local-storage';
import { apiToggleTenantAddonBySuperAdmin, seededPanelApi } from '../../helpers/platform-panel';
import { apiEnrollWithToken, apiInviteOperator, fragmentToken, superAdminStepUp, waitEnrollmentLink } from '../../helpers/platform-operators';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { toE164Br } from '../../helpers/whatsapp-flow';
import { companyAccounts, extraCompanyApi, inOtherCompany, noteOwnCompany, otherCompanyWithData, SeededAccount, superAdminLogin, wrongLogins } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, LOT_PASSWORD, lotFile, NoteFor } from '../lib/lot';
import { noteCompany, noteCompanySheets, noteOtherCompany, notePeopleSheets, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomCompanyName, randomMobile, randomPeople, VENUES } from '../lib/random';

/**
 * Etapa 566 — a massa do painel da plataforma com um registro por cenário:
 * toda ação do Super Admin que muda uma empresa (suspensão, plano, add-on,
 * cobrança, encerramento, entrada na conta) acontece numa empresa própria do
 * cenário; a do lote fica no estado com que os outros fluxos contam.
 */

/** O Super Admin semeado: o login vai para "Como entrar"; a nota diz a que cenários ele serve. */
export function noteSuperAdmin(lot: Lot, noteFor: NoteFor): void {
  superAdminLogin(lot);
  lot.note('Super Admin', 'login e segredo do app autenticador na tabela "Como entrar" do lote', noteFor);
}

/** Uma empresa própria do cenário, em período de teste e com a configuração inicial concluída. */
async function panelCompany(lot: Lot, tag: string): Promise<SeededAccount> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  return account!;
}

/** Ação do Super Admin semeado com a confirmação de segurança (`action`). */
export async function asSuperAdmin(action: string, call: (sa: APIRequestContext, stepUp: Record<string, string>) => Promise<unknown>): Promise<void> {
  const sa = await seededPanelApi();
  try {
    await call(sa, { [STEP_UP_HEADER]: await superAdminStepUp(sa, action) });
  } finally {
    await sa.dispose();
  }
}

// ───────────────────────────── 16.3 — cobrança ─────────────────────────────

const ASAAS_WEBHOOK_TOKEN = 'fake-asaas-webhook-token-e2e';

/** Empresa própria do 16.3, com o CNPJ/CPF no cadastro quando `document`. */
async function billingCompany(lot: Lot, tag: string, document: boolean): Promise<SeededAccount> {
  const account = await panelCompany(lot, tag);
  if (document) {
    const api = await extraCompanyApi(account);
    await apiSetCompanyDocument(api).finally(() => api.dispose());
  }
  return account;
}

/** Cobrança emitida pelo painel (Pix, vencendo em 10 dias); devolve o pagamento no Asaas. */
async function issueInvoice(account: SeededAccount, description: string): Promise<string> {
  let paymentId = '';
  await asSuperAdmin('tenant.invoice.issue', async (sa, headers) => {
    const res = await sa.post(`/api/super-admin/tenants/${account.tenantId}/invoices`, {
      headers,
      data: { amount: 149.9, dueDate: dayPlus(10), paymentMethod: 'Pix', description },
    });
    await assertOk(res, 'POST /api/super-admin/tenants/{id}/invoices (massa 16.3)');
    paymentId = (await readJson<{ asaasPaymentId: string | null }>(res)).asaasPaymentId ?? '';
  });
  if (!paymentId) throw new Error('a cobrança emitida pelo painel não trouxe o pagamento do Asaas');
  return paymentId;
}

/** Fatura criada pelo aviso de cobrança do Asaas (simulador), com o vencimento recuado 3 dias; devolve o pagamento. */
async function overdueInvoice(account: SeededAccount, description: string): Promise<string> {
  const created = await fakeAsaas.triggerWebhook({
    event: 'PAYMENT_CREATED',
    payment: {
      customer: `fake_cus_${account.tenantId.slice(0, 8)}`,
      value: 89.9,
      billingType: 'PIX',
      // o aviso não aceita vencimento antes da emissão: nasce amanhã e o vencimento recua pelo banco
      dueDate: dayPlus(1),
      externalReference: account.tenantId,
      status: 'PENDING',
      description,
    },
    accessToken: ASAAS_WEBHOOK_TOKEN,
  });
  if (created.backStatus !== 200) throw new Error(`PAYMENT_CREATED (massa 16.3): ${created.backBody}`);
  const api = await extraCompanyApi(account);
  try {
    for (let i = 0; i < 30; i++) {
      const res = await api.get('/api/billing/invoices?page=1&pageSize=50');
      await assertOk(res, 'GET /api/billing/invoices (massa 16.3)');
      const paymentId = (await unwrapList<{ asaasPaymentId: string | null; description: string | null }>(res)).find((x) => x.description === description)?.asaasPaymentId;
      if (paymentId) {
        setInvoiceDueDateDirect(paymentId, dayPlus(-3));
        return paymentId;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    await api.dispose();
  }
  throw new Error('a fatura do aviso do Asaas não apareceu em 30 s (massa 16.3)');
}

async function asaasWebhook(event: string, paymentId: string): Promise<void> {
  const res = await fakeAsaas.triggerWebhook({ event, paymentId, accessToken: ASAAS_WEBHOOK_TOKEN });
  if (res.backStatus !== 200) throw new Error(`${event} (massa 16.3): ${res.backBody}`);
}

// ───────────────────────────── 16.4 — relatos ─────────────────────────────

const BUG_CONTEXT = {
  currentUrl: 'http://localhost:4200/app/events',
  currentModule: 'Events',
  browser: 'Chrome 130',
  device: 'Desktop',
  os: 'Windows 11',
  screenResolution: '1920x1080',
  appVersion: '1.0.0',
};

/** Um relato da empresa de `api`, com status "Novo". */
async function createBug(api: APIRequestContext, title: string, severity: 'Medium' | 'High' = 'Medium'): Promise<string> {
  const res = await api.post('/api/bugs', {
    data: {
      title,
      description: 'Relato da massa de teste: esperava salvar e apareceu um erro.',
      stepsToReproduce: '1. Abrir a lista de eventos. 2. Salvar uma festa.',
      affectedModule: 'Events',
      severity,
      context: BUG_CONTEXT,
    },
  });
  await assertOk(res, 'POST /api/bugs (massa 16.4)');
  return (await readJson<{ id: string }>(res)).id;
}

/** Anexa a imagem ao relato pelo dono da empresa do lote (o upload pede o contexto sem `Content-Type` fixo). */
async function attachImage(lot: Lot, bugId: string, name: string): Promise<void> {
  const anon = await createApiContext();
  const { accessToken } = await loginViaApi(anon, lot.company.email, lot.company.password).finally(() => anon.dispose());
  const upload = await createBearerMultipartContext(accessToken);
  try {
    const res = await upload.post(`/api/bugs/${bugId}/attachments`, { multipart: { file: { name, mimeType: 'image/png', buffer: pngBytes({ width: 32, height: 32 }) } } });
    await assertOk(res, 'POST /api/bugs/{id}/attachments (massa 16.4)');
  } finally {
    await upload.dispose();
  }
}

/** Um relato "Novo" na outra empresa da massa; devolve o título. */
async function otherCompanyBug(lot: Lot): Promise<string> {
  const api = await extraCompanyApi(await otherCompanyWithData(lot));
  const title = `Relato da outra empresa ${lot.id}`;
  try {
    await createBug(api, title);
  } finally {
    await api.dispose();
  }
  return title;
}

// ───────────────────────────── 16.5, 16.6 e 16.8 ─────────────────────────────

/** Empresa própria com as cores #FF5500 e #0055FF e o título "Bem-vindo E2E" já salvos em "Personalização". */
async function themedCompany(lot: Lot, tag: string): Promise<SeededAccount> {
  const account = await panelCompany(lot, tag);
  const api = await extraCompanyApi(account);
  try {
    const theme = { primaryColor: '#FF5500', secondaryColor: '#0055FF', logoUrl: null, faviconUrl: null, loginTitle: 'Bem-vindo E2E', loginText: null };
    await assertOk(await api.put('/api/settings/theme', { data: theme }), 'PUT /api/settings/theme (massa 16.5)');
  } finally {
    await api.dispose();
  }
  return account;
}

/** Modelo de WhatsApp em rascunho no catálogo da plataforma, pelo Super Admin semeado. */
async function createDraftTemplate(name: string): Promise<void> {
  const sa = await seededPanelApi();
  try {
    const res = await sa.post('/api/super-admin/whatsapp-templates', {
      data: { name, language: 'pt_BR', category: 'Utility', trigger: null, body: 'Olá! Este é um modelo da massa de teste.', variables: [] },
    });
    await assertOk(res, 'POST /api/super-admin/whatsapp-templates (massa 16.6)');
  } finally {
    await sa.dispose();
  }
}

/** Empresa própria com o encerramento pedido pelo dono (no prazo de desistência). */
async function closingCompany(lot: Lot, tag: string): Promise<{ account: SeededAccount; closureId: string }> {
  const account = await panelCompany(lot, tag);
  const api = await extraCompanyApi(account);
  try {
    await assertOk(await api.post('/api/privacy/request-tenant-closure', { data: { confirmText: 'ENCERRAR CONTA' } }), 'POST /api/privacy/request-tenant-closure (massa 16.8)');
  } finally {
    await api.dispose();
  }
  const closure = tenantClosureDirect(account.tenantId);
  if (!closure) throw new Error(`a empresa ${account.name} ficou sem o pedido de encerramento (massa 16.8)`);
  return { account, closureId: closure.id };
}

// ───────────────────────────── 16.14 — acesso de suporte ─────────────────────────────

/** Empresa própria com uma festa aceita (e o cliente dela), para entrar na conta só para olhar. */
async function supportCompany(lot: Lot, tag: string, day: number): Promise<{ account: SeededAccount; parts: string[] }> {
  const account = await panelCompany(lot, tag);
  const api = await extraCompanyApi(account);
  try {
    const party = await setupAcceptedEvent(api, { budget: { eventDate: dayPlus(day), eventLocation: lot.rng.pick(VENUES) } });
    return {
      account,
      parts: [`festa aceita em ${brDate(dayPlus(day))}: ${lot.frontUrl}/app/events/${party.eventId}`, `cliente da festa: ${lot.frontUrl}/app/clients/${party.clienteId}`],
    };
  } finally {
    await api.dispose();
  }
}

// ───────────────────────────── 16.15 — operadores ─────────────────────────────

/** Operador convidado pelo Super Admin e já inscrito (senha do lote e o segredo do app), "Ativo". */
export async function activeOperator(lot: Lot, tag: string): Promise<{ email: string; secret: string }> {
  const [person] = randomPeople(lot.rng, lot.id, 1, tag);
  const sa = await seededPanelApi();
  try {
    const invited = await apiInviteOperator(sa, { name: person!.name, email: person!.email });
    const link = await waitEnrollmentLink(invited.email, invited.sinceMs);
    const { secret } = await apiEnrollWithToken(fragmentToken(link), LOT_PASSWORD);
    return { email: invited.email, secret };
  } finally {
    await sa.dispose();
  }
}

export function operatorLine(op: { email: string; secret: string }): string {
  return `Login: ${op.email} · Senha: ${LOT_PASSWORD} · cadastre o segredo ${op.secret} num app autenticador · situação "Ativo"`;
}

// ───────────────────────────── 16.19 e 16.21 a 16.23 ─────────────────────────────

/** Uma sugestão "Recebida" da empresa de `api`; devolve o número que as duas telas mostram e o identificador. */
async function createSuggestion(api: APIRequestContext, title: string, category: 'UX' | 'Reports' | 'Integrations'): Promise<{ id: string; number: number }> {
  const res = await api.post('/api/feature-suggestions', { data: { title, description: 'Sugestão da massa de teste, para acompanhar o status.', category } });
  await assertOk(res, 'POST /api/feature-suggestions (massa 16.19)');
  return readJson<{ id: string; number: number }>(res);
}

export const PLATFORM_AI_URL = '/api/super-admin/onboarding/platform-ai';

/** Etapa 569 — liga uma IA da plataforma (entrevista, ajuda), que nasce desligada; a confirmação do painel só se gasta quando falta ligar. */
export async function turnOnPlatformAi(feature: string): Promise<void> {
  const sa = await seededPanelApi();
  let enabled: boolean;
  try {
    const features = await unwrapList<{ featureCode: string; enabled: boolean }>(await sa.get(PLATFORM_AI_URL));
    enabled = features.some((f) => f.featureCode === feature && f.enabled);
  } finally {
    await sa.dispose();
  }
  if (enabled) return;
  await asSuperAdmin('platform_ai.update', async (panel, headers) => assertOk(await panel.put(`${PLATFORM_AI_URL}/${feature}`, { headers, data: { enabled: true } }), `ligar ${feature} (massa)`));
}

/** Artigo do manual do produto em rascunho e, com `publish`, publicado na Documentação de todas as empresas. */
async function createManualArticle(article: { slug: string; title: string; body: string }, publish: boolean): Promise<void> {
  const sa = await seededPanelApi();
  try {
    const res = await sa.post('/api/super-admin/onboarding/manual', { data: { ...article, topic: 'geral' } });
    await assertOk(res, 'POST /api/super-admin/onboarding/manual (massa 16.21)');
    const { id } = await readJson<{ id: string }>(res);
    if (publish) await assertOk(await sa.post(`/api/super-admin/onboarding/manual/${id}/publish`), 'publicar artigo (massa 16.21)');
  } finally {
    await sa.dispose();
  }
}

/**
 * Add-on do lote no catálogo, "Ativo"; devolve o id. A função é a "Inteligência
 * de Conversas", nunca a IA multimodal: o `apiToggleTenantAddonBySuperAdmin` do
 * e2e procura o add-on dela pela função e acharia este.
 */
async function createLotAddon(code: string, name: string, monthlyPrice: number): Promise<string> {
  let id = '';
  await asSuperAdmin('addon.create', async (sa, headers) => {
    const res = await sa.post('/api/super-admin/addons', {
      headers,
      data: { code, name, description: 'Add-on da massa de teste.', monthlyPrice, requiredPlanId: null, entitlements: [{ key: 'feature_ai_conversations', type: 'Bool', valueBool: true, valueNumber: null }] },
    });
    await assertOk(res, 'POST /api/super-admin/addons (massa 16.22)');
    id = (await readJson<{ id: string }>(res)).id;
  });
  return id;
}

const decimal = (value: number) => value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const monthName = (at: Date) => at.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Dia 10 do mês anterior, ao meio-dia de Brasília (o painel conta o mês em UTC). */
function previousMonthDay(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 10, 15));
}

/** N dias atrás sem sair do mês atual: nos dias 1 e 2 do mês, as chamadas se juntam nos dias que já existem. */
function thisMonthDay(daysAgo: number): Date {
  const now = new Date();
  const day = Math.max(1, now.getUTCDate() - daysAgo);
  return day === now.getUTCDate()
    ? new Date(Math.max(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day), now.getTime() - 60_000))
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day, 15));
}

/** Nome do enum do back e o nome que a tela mostra (`ai-action-label.ts`). */
const USAGE_LABELS = { ProposeBudget: 'Proposta de orçamento', GenerateTimeline: 'Cronograma', Chat: 'Chat' } as const;

interface UsageCall {
  daysAgo: number;
  action: keyof typeof USAGE_LABELS;
  model: 'gpt-4o' | 'gpt-4o-mini';
  tokens: number;
  costUsd: number;
}

/** Consumo de IA da empresa neste mês e uma chamada no anterior; devolve as partes da nota. */
function seedCompanyUsage(tenantId: string, calls: UsageCall[], previous: { tokens: number; costUsd: number }): string[] {
  const days = new Set<string>();
  for (const { daysAgo, ...call } of calls) {
    const createdAt = thisMonthDay(daysAgo);
    days.add(brDate(createdAt.toISOString().slice(0, 10)));
    seedAiUsageDirect({ tenantId, ...call, createdAt });
  }
  const before = previousMonthDay();
  seedAiUsageDirect({ tenantId, action: 'Chat', createdAt: before, ...previous });
  const tokens = calls.reduce((sum, c) => sum + c.tokens, 0);
  const cost = calls.reduce((sum, c) => sum + c.costUsd, 0);
  return [
    `IA em ${monthName(new Date())}: ${tokens.toLocaleString('pt-BR')} créditos, US$ ${decimal(cost)}, ${calls.length} chamadas em ${days.size} dia(s) (${[...days].join(', ')}): ${calls.map((c) => `${USAGE_LABELS[c.action]} ${c.tokens.toLocaleString('pt-BR')} (${c.model})`).join(', ')}`,
    `IA em ${monthName(before)}: ${previous.tokens.toLocaleString('pt-BR')} créditos, US$ ${decimal(previous.costUsd)}, 1 chamada`,
  ];
}

/** Envios de WhatsApp da empresa: fora das 24 horas neste mês e no anterior, e dentro delas neste mês (que não contam). */
function seedCompanySends(lot: Lot, tenantId: string, sends: { current: number; previous: number; inside: number }): string {
  const repeat = (count: number, sentAt: Date, outsideWindow: boolean) => Array.from({ length: count }, () => ({ sentAt, outsideWindow }));
  seedWhatsAppSendsDirect(tenantId, toE164Br(randomMobile(lot.rng)), [
    ...repeat(sends.current, thisMonthDay(0), true),
    ...repeat(sends.previous, previousMonthDay(), true),
    ...repeat(sends.inside, thisMonthDay(0), false),
  ]);
  return `WhatsApp fora das 24 horas: ${sends.current} em ${monthName(new Date())} e ${sends.previous} em ${monthName(previousMonthDay())}${sends.inside ? `, mais ${sends.inside} dentro das 24 horas neste mês, que não contam` : ''}`;
}

export const superAdminSeeds: FlowSeed[] = [
  {
    flow: '16.1',
    summary: 'O acesso do Super Admin, a empresa do lote, 2 empresas próprias em período de teste com o login do dono (uma para suspender e reativar, outra para desistir da suspensão) e 3 fichas de empresa nova para o cadastro pelo painel.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-03', 'CE-06', 'CE-12'] });
      noteCompany(lot, { for: ['CF-01'] });
      lot.note('Endereço do painel', `${lot.superAdminUrl}/super-admin`, { for: ['CE-01'] });
      lot.note('Endereço do sistema das empresas', `${lot.frontUrl}/super-admin`, { for: ['CE-02'] });
      noteOwnCompany(lot, 'Empresa da suspensão', await panelCompany(lot, 'suspende161'), ['em período de teste'], { for: ['CF-02'] });
      noteOwnCompany(lot, 'Empresa da suspensão sem motivo', await panelCompany(lot, 'semmotivo161'), ['em período de teste'], { for: ['CE-03'] });
      noteCompanySheets(lot, { for: [['CF-03'], ['CE-12'], []] });
    },
  },
  {
    flow: '16.2',
    summary: 'O acesso do Super Admin, um plano arquivado e os dados de um plano novo, 7 empresas próprias em período de teste com o login do dono (consultar, fazer upgrade, errar a senha, pedir a contratação, trocar o plano pelo painel, estender o teste e uma com o add-on de IA multimodal ligado pela ficha) e o usuário de perfil Financeiro da empresa do lote.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-04', 'CE-01', 'CE-02', 'CE-03', 'CE-06', 'CE-08'] });
      lot.note('Plano para cadastrar', `Código: plano_${lot.id} · Nome: Plano da massa ${lot.id} · Preço mensal (R$): 99,90 · trial de 7 dias`, { for: ['CF-01'] });
      const archivedName = `Plano arquivado ${lot.id}`;
      let planId = '';
      await asSuperAdmin('plan.create', async (sa, headers) => {
        const res = await sa.post('/api/super-admin/plans', {
          headers,
          data: {
            code: `arquivado_${lot.id}`, name: archivedName, description: null, monthlyPrice: 49.9, yearlyPrice: null, trialEnabled: false, trialDurationDays: 0,
            displayOrder: 99, highlight: false, visibleCommercially: false, allowsAddonPurchase: false, entitlements: [],
          },
        });
        await assertOk(res, 'POST /api/super-admin/plans (massa 16.2)');
        planId = (await readJson<{ id: string }>(res)).id;
      });
      await asSuperAdmin('plan.archive', async (sa, headers) => assertOk(await sa.post(`/api/super-admin/plans/${planId}/archive`, { headers }), 'arquivar plano (massa 16.2)'));
      lot.note(`Plano arquivado: ${archivedName}`, `situação "Arquivado" na lista "Planos": ${lot.superAdminUrl}/super-admin/plans`, { for: ['CE-03'] });
      noteOwnCompany(lot, 'Empresa que consulta o plano', await panelCompany(lot, 'consulta162'), ['em período de teste'], { for: ['CF-02'] });
      noteOwnCompany(lot, 'Empresa do upgrade', await panelCompany(lot, 'upgrade162'), ['em período de teste'], { for: ['CF-03'] });
      noteOwnCompany(lot, 'Empresa da senha errada no upgrade', await panelCompany(lot, 'senha162'), ['em período de teste'], { for: ['CE-05'] });
      noteOwnCompany(lot, 'Empresa do pedido de contratação', await panelCompany(lot, 'pedido162'), ['em período de teste, sem pedido de contratação'], { for: ['CE-07'] });
      noteOwnCompany(lot, 'Empresa da troca de plano pelo painel', await panelCompany(lot, 'troca162'), ['em período de teste'], { for: ['CF-04'] });
      noteOwnCompany(lot, 'Empresa do teste estendido sem data', await panelCompany(lot, 'estende162'), ['em período de teste'], { for: ['CE-06'] });
      const withAddon = await panelCompany(lot, 'addon162');
      await apiToggleTenantAddonBySuperAdmin(withAddon.tenantId, 'feature_ai_multimodal', 'activate');
      noteOwnCompany(lot, 'Empresa com o add-on ligado pela ficha', withAddon, ['add-on "IA Multimodal (Leitura de Áudio e Imagem)" ativo, ligado pelo Super Admin'], { for: ['CE-08'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
    },
  },
  {
    flow: '16.3',
    summary: 'O acesso do Super Admin, 8 empresas próprias com o login do dono (com o CNPJ/CPF para emitir, com uma cobrança pendente, com uma cobrança paga, sem o CNPJ/CPF, para a cobrança sem valor, com uma fatura vencida paga no Asaas sem o aviso, com uma vencida sem pagamento e para a rede que cai na emissão) e o login da outra empresa da massa (na stack de e2e a cobrança vai para o simulador do Asaas).',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-04', 'CE-01', 'CE-02', 'CE-07'] });
      noteOwnCompany(lot, 'Empresa com documento para cobrar', await billingCompany(lot, 'emite163', true), ['CNPJ/CPF preenchido, nenhuma cobrança'], { for: ['CF-01'] });
      const pendingDescription = `Mensalidade da massa ${lot.id}`;
      const pending = await billingCompany(lot, 'pendente163', true);
      await issueInvoice(pending, pendingDescription);
      noteOwnCompany(lot, 'Empresa com cobrança pendente', pending, [`fatura "${pendingDescription}" de R$ 149,90, Pix, vence em ${brDate(dayPlus(10))}, "Pendente"`], { for: ['CF-02', 'CE-06'] });
      const paidDescription = `Mensalidade paga da massa ${lot.id}`;
      const paid = await billingCompany(lot, 'paga163', true);
      await asaasWebhook('PAYMENT_CONFIRMED', await issueInvoice(paid, paidDescription));
      noteOwnCompany(lot, 'Empresa com cobrança paga', paid, [`fatura "${paidDescription}" de R$ 149,90 emitida pelo painel e com o pagamento confirmado pelo Asaas`], { for: ['CF-03'] });
      noteOwnCompany(lot, 'Empresa sem documento', await billingCompany(lot, 'semdoc163', false), ['CNPJ/CPF "Não informado"'], { for: ['CE-01'] });
      noteOwnCompany(lot, 'Empresa da cobrança sem valor', await billingCompany(lot, 'semvalor163', true), ['CNPJ/CPF preenchido'], { for: ['CE-02'] });
      const lost = await billingCompany(lot, 'semaviso163', false);
      setSubscriptionActiveDirect(lost.tenantId);
      const lostPayment = await overdueInvoice(lost, `Fatura com aviso perdido ${lot.id}`);
      await asaasWebhook('PAYMENT_OVERDUE', lostPayment);
      await fakeAsaas.setPaymentStatus(lostPayment, 'RECEIVED');
      noteOwnCompany(lot, 'Empresa com o aviso de pagamento perdido', lost, [`assinatura paga, em "Pagamento em atraso"; fatura "Fatura com aviso perdido ${lot.id}" de R$ 89,90 "Vencida" desde ${brDate(dayPlus(-3))}, já paga no Asaas sem o aviso chegar`], { for: ['CE-04'] });
      const unpaid = await billingCompany(lot, 'vencida163', false);
      await overdueInvoice(unpaid, `Fatura vencida sem pagamento ${lot.id}`);
      noteOwnCompany(lot, 'Empresa com fatura vencida sem pagamento', unpaid, [`fatura "Fatura vencida sem pagamento ${lot.id}" de R$ 89,90 com vencimento em ${brDate(dayPlus(-3))}, sem pagamento no Asaas`], { for: ['CE-05'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-06'] });
      noteOwnCompany(lot, 'Empresa da rede que cai na emissão', await billingCompany(lot, 'rede163', true), ['CNPJ/CPF preenchido'], { for: ['CE-07'] });
    },
  },
  {
    flow: '16.4',
    summary: 'O acesso do Super Admin, a empresa do lote com 5 relatos "Novo" da carga (um para acompanhar, um para a triagem, um com anexo, um para as etapas e um para o comentário) e um com o anexo apagado do armazenamento, um arquivo de texto com final .png, e a outra empresa da massa com um relato próprio.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-03', 'CF-04', 'CE-02', 'CE-03', 'CE-04', 'CE-07'] });
      noteCompany(lot, { for: ['CF-01', 'CF-02', 'CE-01', 'CE-04', 'CE-05'] });
      const follow = `Relato para acompanhar ${lot.id}`;
      await createBug(lot.api, follow);
      lot.note(`Relato "${follow}"`, 'da empresa do lote, severidade "Média", status "Novo"', { for: ['CF-02', 'CE-04'] });
      const triage = `Relato para a triagem ${lot.id}`;
      await createBug(lot.api, triage, 'High');
      lot.note(`Relato "${triage}"`, 'da empresa do lote, status "Novo"', { for: ['CF-03'] });
      const withFile = `Relato com anexo ${lot.id}`;
      await attachImage(lot, await createBug(lot.api, withFile), `print-${lot.id}.png`);
      lot.note(`Relato "${withFile}"`, `status "Novo" · anexo print-${lot.id}.png`, { for: ['CF-04'] });
      const steps = `Relato para conferir as etapas ${lot.id}`;
      await createBug(lot.api, steps);
      lot.note(`Relato "${steps}"`, 'status "Novo"', { for: ['CE-02'] });
      const comment = `Relato para o comentário vazio ${lot.id}`;
      await createBug(lot.api, comment);
      lot.note(`Relato "${comment}"`, 'status "Novo"', { for: ['CE-03'] });
      const gone = `Relato com o anexo apagado ${lot.id}`;
      const goneId = await createBug(lot.api, gone);
      await attachImage(lot, goneId, `apagado-${lot.id}.png`);
      const key = execSql(`SELECT "Key" FROM "BugAttachments" WHERE "BugReportId" = '${goneId}' LIMIT 1;`);
      const stored = key ? storedDocumentFile(key) : null;
      if (!stored) throw new Error(`o anexo do relato "${gone}" não está no armazenamento local do e2e (carregue com --up)`);
      unlinkSync(stored);
      lot.note(`Relato "${gone}"`, `anexo apagado-${lot.id}.png listado, com o arquivo apagado do armazenamento`, { for: ['CE-07'] });
      const fake = lotFile(lot, 'texto-com-final-png.png', 'Isto é um texto, não uma imagem.\n');
      lot.note('Arquivo de texto com final .png', fake, { for: ['CE-05'] });
      const other = await otherCompanyBug(lot);
      lot.note(`Relato "${other}"`, 'da outra empresa da massa, status "Novo"', { for: ['CE-04'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-04'] });
    },
  },
  {
    flow: '16.5',
    summary: '8 empresas próprias com o login do dono (6 sem personalização, uma com as cores e o título salvos para limpar e outra com eles salvos para comparar), uma imagem pública para o logotipo, o usuário de perfil Gestor da empresa do lote e a outra empresa da massa, sem personalização.',
    run: async (lot) => {
      noteOwnCompany(lot, 'Empresa que define as cores', await panelCompany(lot, 'cores165'), ['sem personalização'], { for: ['CF-01'] });
      noteOwnCompany(lot, 'Empresa da prévia', await panelCompany(lot, 'previa165'), ['sem personalização'], { for: ['CF-02'] });
      noteOwnCompany(lot, 'Empresa da tela de login', await panelCompany(lot, 'login165'), ['sem personalização'], { for: ['CF-03'] });
      lot.note('Imagem pública para o logotipo', 'https://www.gstatic.com/images/branding/product/2x/googleg_48dp.png', { for: ['CF-03'] });
      noteOwnCompany(lot, 'Empresa que volta ao padrão', await themedCompany(lot, 'padrao165'), ['cores #FF5500 e #0055FF e título "Bem-vindo E2E" já salvos'], { for: ['CF-04'] });
      noteOwnCompany(lot, 'Empresa da cor inválida', await panelCompany(lot, 'cor165'), ['sem personalização'], { for: ['CE-01'] });
      noteOwnCompany(lot, 'Empresa do endereço de imagem inválido', await panelCompany(lot, 'imagem165'), ['sem personalização'], { for: ['CE-02'] });
      noteOwnCompany(lot, 'Empresa do texto longo', await panelCompany(lot, 'texto165'), ['sem personalização'], { for: ['CE-03'] });
      await noteRoleUsers(lot, { for: [[], ['CE-04'], []] });
      noteOwnCompany(lot, 'Empresa personalizada', await themedCompany(lot, 'tema165'), ['cores #FF5500 e #0055FF e título "Bem-vindo E2E" já salvos'], { for: ['CE-05'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-05'] });
    },
  },
  {
    flow: '16.6',
    summary: 'O acesso do Super Admin, 2 modelos de WhatsApp em rascunho (alterar e excluir), 4 modelos aprovados e nunca sincronizados (sincronizar, editar, excluir e sincronizar com a Meta fora do ar), o nome de um modelo novo e a empresa do lote com o login do dono.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CF-05', 'CF-06', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-06'] });
      lot.note('Nome do modelo novo', `lembrete_${lot.id}_01`, { for: ['CF-01'] });
      const drafts = ['alterar', 'excluir'];
      for (let i = 0; i < drafts.length; i++) {
        const name = `rascunho_${drafts[i]}_${lot.id}`;
        await createDraftTemplate(name);
        lot.note(`Modelo em rascunho: ${name}`, 'categoria "Utilitário", situação "Rascunho"', { for: [['CF-02'], ['CF-04']][i] });
      }
      // "Sincronizar com Meta" só aparece em Em aprovação, Aprovado e Rejeitado; o POST cria em Rascunho.
      const approvedModels = ['sincronizar', 'editar', 'excluir', 'metaforadoar'];
      for (let i = 0; i < approvedModels.length; i++) {
        const approved = `aprovado_${approvedModels[i]}_${lot.id}`;
        seedApprovedWhatsAppTemplateDirect({ name: approved, body: 'Olá! Sua festa está confirmada. Até lá!' });
        lot.note(`Modelo aprovado: ${approved}`, 'situação "Aprovado", com a marca "Nunca sincronizado"', { for: [['CF-03'], ['CE-02'], ['CE-03'], ['CE-06']][i] });
      }
      noteCompany(lot, { for: ['CE-05'] });
    },
  },
  {
    flow: '16.7',
    summary: 'O acesso do Super Admin, o endereço da tela "Observabilidade" e a empresa do lote com o login do dono; o movimento da carga alimenta os números.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01'] });
      lot.note('Endereço da tela "Observabilidade"', `${lot.superAdminUrl}/super-admin/observability`, { for: ['CE-02', 'CE-03'] });
      noteCompany(lot, { for: ['CF-02', 'CE-03'] });
    },
  },
  {
    flow: '16.8',
    summary: 'O acesso do Super Admin, a empresa do lote com o login do dono, 4 empresas próprias com o encerramento pedido (2 no prazo de desistência, uma com o prazo vencido e outra com o pedido cancelado pelo painel), uma quinta empresa própria com 3 tentativas de entrada com a senha errada e os endereços das telas.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CF-05', 'CE-02', 'CE-05', 'CE-07', 'CE-08'] });
      noteCompany(lot, { for: ['CF-01', 'CE-01', 'CE-09'] });
      noteOwnCompany(lot, 'Empresa em encerramento', (await closingCompany(lot, 'acompanha168')).account, ['encerramento pedido hoje, no prazo de desistência'], { for: ['CF-02'] });
      noteOwnCompany(lot, 'Empresa que desiste do encerramento', (await closingCompany(lot, 'desiste168')).account, ['encerramento pedido hoje, no prazo de desistência'], { for: ['CF-03'] });
      const expired = await closingCompany(lot, 'vencido168');
      expireTenantClosureGraceDirect(expired.closureId);
      noteOwnCompany(lot, 'Empresa com o prazo de desistência vencido', expired.account, ['encerramento pedido, prazo de desistência já vencido, ainda "Encerramento pendente"'], { for: ['CF-04'] });
      const cancelled = await closingCompany(lot, 'cancelado168');
      await asSuperAdmin('tenant_closure.cancel', async (sa, headers) =>
        assertOk(await sa.post(`/api/super-admin/tenant-closures/${cancelled.closureId}/cancel`, { headers }), 'cancelar encerramento (massa 16.8)'),
      );
      noteOwnCompany(lot, 'Empresa com o encerramento cancelado', cancelled.account, ['pedido "Encerramento cancelado" pelo painel'], { for: ['CE-05'] });
      lot.note('Endereços das telas', `${lot.superAdminUrl}/super-admin/email-logs · ${lot.superAdminUrl}/super-admin/tenant-closures`, { for: ['CE-06'] });
      // Conta própria: 3 falhas ficam abaixo do bloqueio (10), e ninguém mais entra com ela.
      const mistyped = await panelCompany(lot, 'errou168');
      await wrongLogins(mistyped.email, 3);
      const at = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
      noteOwnCompany(lot, 'Empresa com a senha errada na entrada', mistyped, [`3 tentativas de entrada com a senha errada em ${at} (horário de Brasília): na "Auditoria de requests", 3 linhas POST /api/auth/login, ação auth.login_attempt, status 401`], { for: ['CF-05'] });
      lot.note('Endereço da "Auditoria de requests"', `${lot.superAdminUrl}/super-admin/request-audit-logs`, { for: ['CF-05', 'CE-09'] });
    },
  },
  {
    flow: '16.9',
    summary: 'O acesso do Super Admin, o endereço da tela "Workers" do painel e a empresa do lote com o login do dono; as rotinas são as da plataforma inteira.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CE-01'] });
      lot.note('Endereço da tela "Workers"', `${lot.superAdminUrl}/super-admin/workers`, { for: ['CE-02'] });
      noteCompany(lot, { for: ['CE-02'] });
    },
  },
  {
    flow: '16.13',
    summary: 'O acesso do Super Admin (com o código do app autenticador), 6 empresas próprias em período de teste (suspender, ligar add-on, desistir da troca de plano, errar a confirmação, motivo curto, esta sem a IA da plataforma, e uma sem nenhuma ação do painel) e a empresa do lote com o login do dono.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-04', 'CE-05', 'CE-06', 'CE-08'] });
      noteOwnCompany(lot, 'Empresa da suspensão com a trilha', await panelCompany(lot, 'trilha1613'), ['em período de teste'], { for: ['CF-01', 'CF-02', 'CE-08'] });
      noteOwnCompany(lot, 'Empresa do add-on com motivo', await panelCompany(lot, 'addon1613'), ['em período de teste, sem add-on'], { for: ['CF-03'] });
      noteOwnCompany(lot, 'Empresa da troca de plano desistida', await panelCompany(lot, 'plano1613'), ['em período de teste'], { for: ['CE-01'] });
      noteOwnCompany(lot, 'Empresa das confirmações erradas', await panelCompany(lot, 'erros1613'), ['em período de teste'], { for: ['CE-02'] });
      const noAi = await panelCompany(lot, 'semia1613');
      await asSuperAdmin('platform_ai.tenant.update', async (sa, headers) =>
        assertOk(
          await sa.put(`/api/super-admin/onboarding/platform-ai/platform.setup_interview/tenants/${noAi.tenantId}`, { headers, data: { excluded: true, reason: `Consumo acima do combinado (massa ${lot.id})` } }),
          'tirar a IA da plataforma (massa 16.13)',
        ),
      );
      noteOwnCompany(lot, 'Empresa do motivo curto', noAi, ['sem acesso à IA da plataforma (entrevista de configuração)'], { for: ['CE-04'] });
      noteOwnCompany(lot, 'Empresa sem ação no painel', await panelCompany(lot, 'semacao1613'), ['nenhuma ação do Super Admin'], { for: ['CE-08'] });
      noteCompany(lot, { for: ['CE-07'] });
    },
  },
  {
    flow: '16.14',
    summary: 'O acesso do Super Admin, dois operadores (um para ser bloqueado, outro para errar a confirmação) e 10 empresas próprias com o login do dono, cada uma com uma festa aceita e o cliente dela, uma para cada entrada na conta (olhar, encerrar, baixar o PDF, tentar alterar, links e exportação, link usado, outra aba, operador bloqueado e operador que errou a confirmação) e uma para o motivo e a confirmação errada.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-06', 'CE-09', 'CE-11'] });
      const look = await supportCompany(lot, 'olha1614', 20);
      noteOwnCompany(lot, 'Empresa para olhar', look.account, look.parts, { for: ['CF-01'] });
      const close = await supportCompany(lot, 'encerra1614', 21);
      noteOwnCompany(lot, 'Empresa do acesso encerrado', close.account, close.parts, { for: ['CF-02'] });
      const pdf = await supportCompany(lot, 'pdf1614', 22);
      noteOwnCompany(lot, 'Empresa do PDF baixado', pdf.account, pdf.parts, { for: ['CF-03'] });
      const edit = await supportCompany(lot, 'altera1614', 23);
      noteOwnCompany(lot, 'Empresa da alteração recusada', edit.account, edit.parts, { for: ['CE-02'] });
      const links = await supportCompany(lot, 'links1614', 24);
      noteOwnCompany(lot, 'Empresa dos links escondidos', links.account, links.parts, { for: ['CE-03'] });
      const used = await supportCompany(lot, 'usado1614', 25);
      noteOwnCompany(lot, 'Empresa do link de entrada usado', used.account, used.parts, { for: ['CE-04'] });
      const tab = await supportCompany(lot, 'aba1614', 26);
      noteOwnCompany(lot, 'Empresa da outra aba', tab.account, tab.parts, { for: ['CE-06'] });
      const reason = await supportCompany(lot, 'motivo1614', 27);
      noteOwnCompany(lot, 'Empresa do motivo e da confirmação errada', reason.account, reason.parts, { for: ['CE-01', 'CE-09'] });
      const blocked = await supportCompany(lot, 'bloqueado1614', 28);
      noteOwnCompany(lot, 'Empresa do operador bloqueado', blocked.account, blocked.parts, { for: ['CE-11'] });
      lot.note('Operador que perde o acesso', operatorLine(await activeOperator(lot, 'perde1614')), { for: ['CE-11'] });
      const mistaken = await supportCompany(lot, 'errou1614', 29);
      noteOwnCompany(lot, 'Empresa do operador que errou', mistaken.account, mistaken.parts, { for: ['CE-12'] });
      lot.note('Operador que erra a confirmação', operatorLine(await activeOperator(lot, 'erra1614')), { for: ['CE-12'] });
    },
  },
  {
    flow: '16.15',
    summary: 'O acesso do Super Admin (com o código do app autenticador), 3 operadores "Aguardando inscrição", 5 operadores "Ativo" com o segredo do app (bloquear, redefinir o MFA, trocar a senha esquecida, errar o código na troca da senha e errar a senha), 3 fichas para digitar no convite e a empresa do lote, cujo dono não pode ser convidado.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-03', 'CF-04', 'CE-01', 'CE-03', 'CE-04', 'CE-08', 'CE-09', 'CE-11'] });
      for (let i = 0; i < 3; i++) {
        const operator = seedSuperAdminDirect(`operador.${lot.id}-${i + 1}`);
        lot.note(`Operador aguardando inscrição ${i + 1}`, `Login: ${operator.email} · Senha: ${operator.password} · sem app autenticador: não entra no painel`, { for: [['CE-01', 'CE-02'], ['CE-05'], ['CE-07', 'CE-11']][i] });
      }
      notePeopleSheets(lot, 'operador novo', 'operador', undefined, { for: [['CF-01', 'CF-02'], [], []] });
      lot.note('Operador ativo para bloquear', operatorLine(await activeOperator(lot, 'bloqueia1615')), { for: ['CF-03'] });
      lot.note('Operador ativo que perdeu o celular', operatorLine(await activeOperator(lot, 'mfa1615')), { for: ['CF-04'] });
      lot.note('Operador ativo da senha esquecida', operatorLine(await activeOperator(lot, 'senha1615')), { for: ['CF-05'] });
      lot.note('Operador ativo que erra o código na troca da senha', operatorLine(await activeOperator(lot, 'codigo1615')), { for: ['CE-07'] });
      lot.note('Operador ativo que erra a senha', operatorLine(await activeOperator(lot, 'trava1615')), { for: ['CE-08'] });
      noteCompany(lot, { for: ['CE-03', 'CE-06'] });
    },
  },
  {
    flow: '16.18',
    summary: 'O acesso do Super Admin e 3 empresas próprias com o período de teste vencido ontem, para "Expirar testes vencidos" encerrar as três.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CE-01', 'CE-02'] });
      for (let i = 1; i <= 3; i++) {
        const [owner] = randomPeople(lot.rng, lot.id, 1, `varredura${i}`);
        const name = randomCompanyName(lot.rng, `${lot.id}-varredura-${i}`);
        const anon = await createApiContext();
        try {
          const company = await signupAndConfirm(anon, { companyName: name, adminName: owner!.name, adminEmail: owner!.email, adminPassword: LOT_PASSWORD });
          // Teste vencido ontem, no fuso da empresa: é o estado em que a varredura começa.
          setTrialEndDirect(company.tenantId, 'America/Sao_Paulo', -1);
        } finally {
          await anon.dispose();
        }
        lot.note(`Empresa com teste vencido ${i}: ${name}`, `teste gratuito terminou ontem · Login do dono: ${owner!.email} · Senha: ${LOT_PASSWORD}`, { for: ['CF-01'] });
      }
    },
  },
  {
    flow: '16.19',
    summary: 'O acesso do Super Admin, uma empresa própria com 5 sugestões "Recebida" (3 do Dono, uma do Gestor e uma do Financeiro, com os três logins), uma ideia para digitar e uma sugestão da outra empresa da massa.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-02', 'CE-03'] });
      const company = await panelCompany(lot, 'ideias1619');
      const api = await extraCompanyApi(company);
      try {
        const titles = [`Filtro por bairro na agenda ${lot.id}`, `Relatório de festas por mês ${lot.id}`, `Atalho para o último orçamento ${lot.id}`];
        for (const [i, title] of titles.entries()) {
          const { number } = await createSuggestion(api, title, (['UX', 'Reports', 'UX'] as const)[i]!);
          lot.note(`Sugestão do Dono: ${title}`, `#${number} · da Empresa das sugestões · status "Recebida"`, { for: [['CF-02'], ['CE-03'], ['CE-04']][i] });
        }
      } finally {
        await api.dispose();
      }
      noteOwnCompany(lot, 'Empresa das sugestões', company, ['5 sugestões: 3 do Dono, uma do Gestor e uma do Financeiro'], { for: ['CF-01', 'CF-02', 'CE-01', 'CE-02', 'CE-04', 'CE-05', 'CE-06'] });
      const roles = [
        { role: 'Manager', label: 'Gestor', title: `Cores por tipo de festa ${lot.id}` },
        { role: 'Financial', label: 'Financeiro', title: `Exportar as parcelas para planilha ${lot.id}` },
      ] as const;
      for (const [i, { role, label, title }] of roles.entries()) {
        const user = seedUserWithRoleDirect({ tenantId: company.tenantId, role, emailPrefix: `${role.toLowerCase()}1619.${lot.id}` });
        const userApi = await extraCompanyApi(user);
        const { number } = await createSuggestion(userApi, title, 'UX').finally(() => userApi.dispose());
        lot.note(`${label} da Empresa das sugestões`, `Login: ${user.email} · Senha: ${user.password} · fez só a sugestão #${number} "${title}"`, { for: [['CE-04'], []][i] });
      }
      lot.note('Ideia para digitar', `Título: Lista de músicas da festa ${lot.id} · Categoria: Outro · Descrição: Guardar a lista de músicas que o cliente pediu para a festa.`, { for: ['CF-01'] });
      const foreignTitle = `Sugestão da outra empresa ${lot.id}`;
      const foreign = await inOtherCompany(lot, (other) => createSuggestion(other, foreignTitle, 'Integrations'));
      lot.note(`Sugestão da outra empresa: ${foreignTitle}`, `#${foreign.number} · da outra empresa da massa · identificador ${foreign.id}`, { for: ['CE-05'] });
    },
  },
  {
    flow: '16.20',
    summary: 'O acesso do Super Admin, a empresa do lote e 9 atividades da biblioteca com o código do lote no nome: 3 em "Pendentes" (aprovar, rejeitar e uma cópia de outra já publicada) e 6 em "Publicadas" (a original da cópia, duas quase iguais para fundir, uma que a empresa do lote já importou, uma para arquivar em duas abas e uma para desistir de arquivar).',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-05', 'CE-06', 'CE-07', 'CE-08'] });
      noteCompany(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-04'] });
      const find = `busque por "${lot.id}"`;
      // Todas a partir de 7 anos: a busca "4 a 6 anos" do 2.21 conta com uma só atividade do lote.
      const phone = { category: 'Música e dança', description: 'A roda passa uma frase cantada de ouvido em ouvido até a última criança.', minAge: 7, maxAge: 12, durationMinutes: 20 };
      const original = `Telefone sem fio cantado ${lot.id}`;
      const pending = [
        { name: `Passa anel de fita ${lot.id}`, category: 'Circuito e movimento', description: 'O anel corre pela fita e a turma adivinha com quem ele parou.', minAge: 7, maxAge: 10, durationMinutes: 20 },
        { name: `Morto-vivo no escuro ${lot.id}`, category: 'Circuito e movimento', description: 'Morto-vivo com as luzes apagadas e lanternas na mão.', minAge: 8, maxAge: 12, durationMinutes: 15 },
        { ...phone, name: `Telefone sem fio cantado cópia ${lot.id}` },
      ];
      for (const [i, item] of pending.entries()) {
        seedCommunityActivityDirect({ ...item, status: 'PendingReview', sourceTenantId: lot.company.tenantId });
        lot.note(`Atividade pendente: ${item.name}`, `em "Pendentes", origem "Doada por um buffet" · ${item.minAge} a ${item.maxAge} anos · ${item.durationMinutes} minutos · ${find}`, { for: [['CF-01', 'CE-07'], ['CE-01', 'CE-08'], ['CE-02']][i] });
      }
      seedCommunityActivityDirect({ ...phone, name: original });
      lot.note(`Atividade publicada, a original da cópia: ${original}`, `em "Publicadas" · mesma descrição da pendente "${pending[2]!.name}": "${phone.description}"`, { for: ['CE-02', 'CE-05', 'CE-06', 'CE-07'] });

      const duplicates = [`Estátua colorida ${lot.id}`, `Estátua colorida repetida ${lot.id}`];
      for (const [i, name] of duplicates.entries()) {
        seedCommunityActivityDirect({ name, category: 'Música e dança', description: 'Quando a música para, cada criança congela na cor sorteada.', minAge: 7, maxAge: 11, durationMinutes: 25, importCount: i + 2 });
        lot.note(`Atividade ${i === 0 ? 'que fica na fusão' : 'duplicada'}: ${name}`, `em "Publicadas" · ${i + 2} importações (as duas somam 5) · ${find}`, { for: [['CF-02'], ['CF-02']][i] });
      }

      const published = [`Corrida de colher ${lot.id}`, `Boliche de garrafas ${lot.id}`, `Pescaria de tampinhas ${lot.id}`];
      for (const [i, name] of published.entries()) {
        const id = seedCommunityActivityDirect({ name, category: 'Circuito e movimento', description: 'Brincadeira de quintal em duplas, com material simples.', minAge: 7, maxAge: 12, durationMinutes: 30 });
        if (i === 0) await assertOk(await lot.api.post(`/api/community-library/${id}/import`), 'POST /api/community-library/{id}/import (massa 16.20)');
        lot.note(`Atividade publicada: ${name}`, `em "Publicadas"${i === 0 ? ' · a empresa do lote já a importou para o catálogo dela' : ''} · ${find}`, { for: [['CF-03'], ['CE-03'], ['CE-05', 'CE-06']][i] });
      }
    },
  },
  {
    flow: '16.21',
    summary: 'O acesso do Super Admin, a empresa do lote, 3 empresas próprias com o teste acabando em 1, 2 e 3 dias e a configuração parada, o vídeo e o artigo para digitar, um artigo publicado, um artigo em rascunho e o assistente de ajuda com IA ligado para a plataforma.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-01', 'CE-02', 'CE-03', 'CE-05'] });
      noteCompany(lot, { for: ['CF-02', 'CF-03', 'CF-04', 'CE-04'] });
      const atRisk = await companyAccounts(lot, 'risco1621', 3, { confirmed: true });
      for (const [i, account] of atRisk.entries()) {
        setTrialEndDirect(account.tenantId, 'America/Sao_Paulo', i + 1);
        noteOwnCompany(lot, `Empresa em risco ${i + 1}`, account, [`o teste acaba em ${brDate(tenantDayPlus(i + 1))}, sem nada configurado`, 'não é preciso entrar nela: entrar pode mudar o percentual'], { for: [['CF-01'], ['CF-01'], ['CF-01']][i] });
      }
      lot.note('Vídeo para digitar', `Título: Primeiros passos em vídeo ${lot.id} · Endereço: https://www.youtube.com/watch?v=aqz-KE-bpKQ`, { for: ['CF-02'] });
      lot.note('Vídeo de um site não aceito', `Título: Vídeo de outro site ${lot.id} · Endereço: https://exemplo.com/video`, { for: ['CE-01'] });
      lot.note('Artigo para digitar', `Identificador: guardar-fantasias-${lot.id} · Tópico: geral · Título: Como guardar as fantasias ${lot.id} · Conteúdo: Lave, seque e guarde cada fantasia num saco com o tamanho escrito.`, { for: ['CF-03'] });
      const taken = { slug: `separar-brinquedos-${lot.id}`, title: `Como separar os brinquedos ${lot.id}`, body: 'Separe os brinquedos por idade antes de sair para a festa.' };
      await createManualArticle(taken, true);
      lot.note(`Artigo publicado: ${taken.title}`, `Identificador: ${taken.slug} · tópico geral`, { for: ['CE-02'] });
      const draft = { slug: `conferir-caixa-de-som-${lot.id}`, title: `Como conferir a caixa de som ${lot.id}`, body: 'Ligue a caixa de som na véspera e confira a bateria.' };
      await createManualArticle(draft, false);
      lot.note(`Artigo em rascunho: ${draft.title}`, `Identificador: ${draft.slug} · "Rascunho", sem nenhum termo proibido`, { for: ['CE-03'] });
      // A carga só liga; quem desliga e religa é o CF-04.
      await turnOnPlatformAi('platform.help_chat');
      lot.note('Recurso "Chat de ajuda (tela e WhatsApp)"', 'ligado para todas as empresas da plataforma: religue no fim do cenário que o desliga', { for: ['CF-04', 'CE-05'] });
    },
  },
  {
    flow: '16.22',
    summary: 'O acesso do Super Admin, 3 add-ons do lote no catálogo, "Ativo" (um já ligado numa empresa própria, um com o código para repetir e um para desistir de desativar), os dados de um add-on novo para digitar e a empresa do lote com o login do dono.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CE-01', 'CE-02', 'CE-03', 'CE-04'] });
      noteCompany(lot, { for: ['CF-01', 'CE-05'] });
      const addons = ['ligado na empresa', 'do código repetido', 'da desistência'];
      const ids: string[] = [];
      for (const [i, kind] of addons.entries()) {
        const code = `lote_${lot.id}_${i + 1}`;
        const name = `Add-on ${kind} ${lot.id}`;
        const price = 19.9 + i * 10;
        ids.push(await createLotAddon(code, name, price));
        lot.note(`Add-on: ${name}`, `Código: ${code} · R$ ${decimal(price)} por mês · função "Inteligência de Conversas (IA)" · "Ativo"`, { for: [['CF-02'], ['CE-01'], ['CE-04']][i] });
      }
      const company = await panelCompany(lot, 'addon1622');
      await asSuperAdmin('tenant.addon.activate', async (sa, headers) =>
        assertOk(await sa.post(`/api/super-admin/tenants/${company.tenantId}/addons/${ids[0]}/activate`, { headers, data: { reason: `Add-on do lote ligado na carga (massa ${lot.id})` } }), 'ligar o add-on do lote (massa 16.22)'),
      );
      noteOwnCompany(lot, 'Empresa que já tem o add-on', company, [`"Add-on ${addons[0]} ${lot.id}" ligado, no bloco "Add-ons" da ficha dela`], { for: ['CF-02'] });
      lot.note('Add-on para digitar', `Código: novo_${lot.id} · Nome: Add-on novo ${lot.id} · Preço mensal (R$): 59,90 · marque "Inteligência de Conversas (IA)"`, { for: ['CF-01', 'CE-02', 'CE-03', 'CE-04'] });
    },
  },
  {
    flow: '16.23',
    summary: 'O acesso do Super Admin, a empresa do lote e 3 empresas próprias com consumo de IA e envios de WhatsApp neste mês e no anterior: uma sem limite de créditos, a que mais gastou; uma com 94% da quota, que só enviou WhatsApp fora das 24 horas no mês anterior; e uma com 24% da quota.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03'] });
      noteCompany(lot, { for: ['CE-02'] });
      const [unlimited, nearLimit, small] = await companyAccounts(lot, 'consumo1623', 3, { confirmed: true, onboarded: true });
      // Limite 0 = "Ilimitado" na tela; as outras duas ficam com os 50.000 créditos por mês do período de teste.
      setNumberEntitlementDirect(unlimited!.tenantId, 'max_ai_tokens_per_month', 0);
      const unlimitedUsage = seedCompanyUsage(unlimited!.tenantId, [
        { daysAgo: 2, action: 'ProposeBudget', model: 'gpt-4o', tokens: 30_000, costUsd: 2.4 },
        { daysAgo: 1, action: 'Chat', model: 'gpt-4o-mini', tokens: 20_000, costUsd: 0.35 },
        { daysAgo: 0, action: 'GenerateTimeline', model: 'gpt-4o-mini', tokens: 12_000, costUsd: 0.15 },
      ], { tokens: 41_000, costUsd: 1.8 });
      noteOwnCompany(lot, 'Empresa sem limite de créditos', unlimited!, ['quota "Ilimitado"', ...unlimitedUsage, seedCompanySends(lot, unlimited!.tenantId, { current: 3, previous: 1, inside: 2 })], { for: ['CF-01', 'CF-02', 'CF-03'] });
      const nearLimitUsage = seedCompanyUsage(nearLimit!.tenantId, [
        { daysAgo: 2, action: 'ProposeBudget', model: 'gpt-4o', tokens: 25_000, costUsd: 1.95 },
        { daysAgo: 1, action: 'GenerateTimeline', model: 'gpt-4o-mini', tokens: 15_000, costUsd: 0.25 },
        { daysAgo: 0, action: 'Chat', model: 'gpt-4o-mini', tokens: 5_000, costUsd: 0.05 },
        { daysAgo: 0, action: 'Chat', model: 'gpt-4o-mini', tokens: 2_000, costUsd: 0.02 },
      ], { tokens: 9_000, costUsd: 0.3 });
      noteOwnCompany(lot, 'Empresa perto do limite', nearLimit!, ['94% da quota de 50.000 créditos', ...nearLimitUsage, seedCompanySends(lot, nearLimit!.tenantId, { current: 0, previous: 4, inside: 0 })], { for: ['CF-01', 'CF-03'] });
      const smallUsage = seedCompanyUsage(small!.tenantId, [
        { daysAgo: 1, action: 'Chat', model: 'gpt-4o-mini', tokens: 8_000, costUsd: 0.12 },
        { daysAgo: 0, action: 'Chat', model: 'gpt-4o-mini', tokens: 4_000, costUsd: 0.06 },
      ], { tokens: 21_000, costUsd: 0.55 });
      noteOwnCompany(lot, 'Empresa de pouco consumo', small!, ['24% da quota de 50.000 créditos', ...smallUsage, seedCompanySends(lot, small!.tenantId, { current: 5, previous: 2, inside: 0 })], { for: ['CF-01', 'CF-03'] });
    },
  },
];
