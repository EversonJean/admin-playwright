import { unlinkSync } from 'fs';
import { APIRequestContext } from '@playwright/test';
import { createApiContext, createBearerMultipartContext, loginViaApi, signupAndConfirm } from '../../helpers/api-client';
import { apiSetCompanyDocument } from '../../helpers/api-entities';
import { pngBytes } from '../../helpers/binary-files';
import {
  execSql,
  expireTenantClosureGraceDirect,
  seedApprovedWhatsAppTemplateDirect,
  seedSuperAdminDirect,
  setInvoiceDueDateDirect,
  setSubscriptionActiveDirect,
  setTrialEndDirect,
  tenantClosureDirect,
} from '../../helpers/db-helper';
import { STEP_UP_HEADER } from '../../helpers/external-calendar';
import { fakeAsaas } from '../../helpers/fake-providers';
import { storedDocumentFile } from '../../helpers/local-storage';
import { apiToggleTenantAddonBySuperAdmin, seededPanelApi } from '../../helpers/platform-panel';
import { apiEnrollWithToken, apiInviteOperator, fragmentToken, superAdminStepUp, waitEnrollmentLink } from '../../helpers/platform-operators';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { companyAccounts, extraCompanyApi, noteOwnCompany, otherCompanyWithData, SeededAccount, superAdminLogin } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, LOT_PASSWORD, lotFile, NoteFor } from '../lib/lot';
import { noteCompany, noteCompanySheets, noteOtherCompany, notePeopleSheets, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomCompanyName, randomPeople, VENUES } from '../lib/random';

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
async function activeOperator(lot: Lot, tag: string): Promise<{ email: string; secret: string }> {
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

function operatorLine(op: { email: string; secret: string }): string {
  return `Login: ${op.email} · Senha: ${LOT_PASSWORD} · cadastre o segredo ${op.secret} num app autenticador · situação "Ativo"`;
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
    summary: 'O acesso do Super Admin, a empresa do lote com o login do dono, 4 empresas próprias com o encerramento pedido (2 no prazo de desistência, uma com o prazo vencido e outra com o pedido cancelado pelo painel) e os endereços das telas.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-02', 'CE-05', 'CE-07', 'CE-08'] });
      noteCompany(lot, { for: ['CF-01', 'CE-01'] });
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
    summary: 'O acesso do Super Admin e 8 empresas próprias com o login do dono, cada uma com uma festa aceita e o cliente dela, uma para cada entrada na conta (olhar, encerrar, baixar o PDF, tentar alterar, links e exportação, link usado e outra aba) e uma para o motivo e a confirmação errada.',
    run: async (lot) => {
      noteSuperAdmin(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-06', 'CE-09'] });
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
];
