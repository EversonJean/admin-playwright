import { apiCreateClient, apiCreateContactIdentity } from '../../helpers/api-entities';
import { enableFeatureFlagDirect, seedConnectedWhatsappTenantDirect, setTenantSubdomainDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { apiConversationIdByPhone, receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import { clients, companyAccounts, extraCompanyApi, feature, inboundConversations, LeadTarget, leadsAt, noteOwnCompany, otherCompanyScreens, otherCompanyWithData, ownClient, ownCompany, whatsappChannel } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, NotesFor } from '../lib/lot';
import { noteAccounts, noteActivities, noteClients, noteLeads, noteOtherCompany, notePeopleSheets, noteRoleUsers } from '../lib/notes';
import { brDate, randomMobile } from '../lib/random';

const LEAD_STATUS_LABEL: Record<LeadTarget, string> = {
  New: 'Novo',
  InContact: 'Em contato',
  Qualified: 'Qualificado',
  BudgetSent: 'Orçamento enviado',
  Converted: 'Convertido',
  Lost: 'Perdido',
  Discarded: 'Descartado',
};

/**
 * A página pública de pedido de contato da empresa do lote. O endereço sai do
 * subdomínio da empresa, que nenhum endpoint grava: o helper que já existe
 * (`setTenantSubdomainDirect`) o define uma vez por lote.
 */
function publicLeadPage(lot: Lot): Promise<string> {
  return lot.once('publicLeadPage', async () => {
    await feature(lot, 'feature_leads');
    const slug = setTenantSubdomainDirect(lot.company.tenantId, `massa-${lot.id}`);
    return `${lot.frontUrl}/leads/by-slug/${slug}`;
  });
}

/**
 * Etapa 566 (4.4, CF-03) — mais de 100 clientes, com um último em ordem
 * alfabética para o lead ficar ligado a um cliente fora dos 100 primeiros.
 * Cadastro, uma vez por lote.
 */
function manyClientsWithLast(lot: Lot): Promise<{ id: string; name: string }> {
  return lot.once('manyClients', async () => {
    await clients(lot);
    for (let n = 1; n <= 100; n++) await apiCreateClient(lot.api, { name: `Cliente ${lot.id} nº ${String(n).padStart(3, '0')}`, phone: `4198${String(lot.rng.int(1000000, 9999999))}` });
    const name = `Zuleica Zanetti ${lot.id}`;
    const last = await apiCreateClient(lot.api, { name, phone: `4198${String(lot.rng.int(1000000, 9999999))}` });
    return { id: last.id, name };
  });
}

function noteLeadsAt(lot: Lot, list: Array<{ id: string; name: string; phone: string; status: LeadTarget; desiredDate: string | null }>, opts?: NotesFor): void {
  list.forEach((l, i) => {
    const desired = l.desiredDate ? ` · data desejada ${brDate(l.desiredDate)}, 10 crianças` : '';
    lot.note(`Lead "${LEAD_STATUS_LABEL[l.status]}": ${l.name}`, `WhatsApp ${l.phone}${desired} · ${lot.frontUrl}/app/leads/${l.id}`, { for: opts?.for?.[i] });
  });
}

export const salesSeeds: FlowSeed[] = [
  {
    flow: '4.1',
    summary: '3 leads novos no funil (com o add-on de leads ligado), 3 fichas de lead para digitar, o endereço público de pedido de contato da empresa, os 3 clientes do cadastro, uma conversa de WhatsApp de um contato que ainda não é lead, uma outra empresa sem o add-on de leads e uma outra empresa com lead próprio.',
    run: async (lot) => {
      await noteLeads(lot);
      notePeopleSheets(lot, 'lead novo', 'lead.novo', undefined, { for: [['CF-02'], ['CF-03'], ['CF-01']] });
      lot.note('Página pública de pedido de contato', await publicLeadPage(lot), { for: ['CF-01', 'CE-01', 'CE-02', 'CE-07'] });
      await noteClients(lot, { for: [['CF-03'], [], []] });
      await feature(lot, 'feature_conversations');
      const [chat] = await inboundConversations(lot, [{ text: 'Oi! Queria saber o preço de uma festa para 15 crianças.' }]);
      lot.note('Conversa de WhatsApp sem lead', `contato ${chat!.phone} · ${chat!.url}`, { for: ['CF-04'] });
      noteAccounts(lot, 'Empresa sem o add-on de leads', await companyAccounts(lot, 'semleads41', 1, { confirmed: true, onboarded: true }), { for: [['CE-03']] });
      await noteOtherCompany(lot, 'lead', { for: ['CE-06'] });
    },
  },
  {
    flow: '4.2',
    summary: '3 leads na coluna Novo do funil e, próprios do fluxo, 8 leads: 3 em "Novo", 1 em "Em contato", 1 em "Qualificado", 1 "Perdido" com motivo, 1 "Descartado" e 1 "Convertido" (com o orçamento gerado); o usuário Financeiro do lote, uma outra empresa sem o add-on de leads e uma outra empresa com lead próprio.',
    run: async (lot) => {
      await noteLeads(lot, undefined, { for: [['CF-04', 'CF-05'], ['CF-04', 'CF-05'], ['CF-04', 'CF-05']] });
      const list = await leadsAt(lot, 'lead42', [
        { status: 'New' }, { status: 'InContact' }, { status: 'Lost' }, { status: 'New' }, { status: 'Qualified' },
        { status: 'Discarded' }, { status: 'Converted', budget: 'draft' }, { status: 'New' },
      ]);
      noteLeadsAt(lot, list, { for: [['CF-01'], ['CF-02'], ['CF-03'], ['CE-01'], ['CE-02'], ['CE-03'], ['CE-03', 'CF-04'], ['CE-07']] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      noteAccounts(lot, 'Empresa sem o add-on de leads', await companyAccounts(lot, 'semleads42', 1, { confirmed: true, onboarded: true }), { for: [['CE-06']] });
      await noteOtherCompany(lot, 'lead', { for: ['CE-05'] });
    },
  },
  {
    flow: '4.3',
    summary: '3 leads com WhatsApp, o canal de WhatsApp da empresa conectado (número de teste) e 5 conversas de contatos que ainda não são leads, cada uma de um número: 4 com a última mensagem de agora (uma para abrir e responder, uma para corrigir a categoria, uma para virar lead, uma para arquivar) e 1 com a última mensagem de 30 horas atrás; as mensagens de entrada chegam pelo simulador de WhatsApp da stack de e2e. Mais o usuário Financeiro do lote, uma outra empresa sem o add-on de conversas e uma outra empresa com o WhatsApp conectado e uma conversa própria.',
    run: async (lot) => {
      const phoneNumberId = await whatsappChannel(lot);
      lot.note('Canal de WhatsApp da empresa', `conectado · identificador do número: ${phoneNumberId}`);
      await noteLeads(lot);
      const chats = await inboundConversations(lot, [
        { text: 'Boa tarde! Vocês fazem festa no sábado?' },
        { text: 'Olá, tudo bem?' },
        { text: 'Quero um orçamento de festa para o meu filho.' },
        { text: 'Obrigada pela festa de ontem!' },
        { text: 'Oi, ainda tem data em dezembro?', hoursAgo: 30 },
      ]);
      const labels = ['para abrir e responder', 'na categoria "Pendente"', 'para virar lead', 'para arquivar', 'última mensagem há 30 horas'];
      // Etapa 566 — o CE-04 converte de novo a conversa que o CF-04 já converteu (encadeados).
      chats.forEach((c, i) =>
        lot.note(`Conversa ${i + 1} (${labels[i]})`, `contato ${c.phone} · ${c.url}`, { for: [['CF-01', 'CF-02', 'CE-06'], ['CF-03'], ['CF-04', 'CE-04'], ['CE-07'], ['CE-02']][i] }),
      );
      await noteRoleUsers(lot, { for: [[], [], ['CE-03']] });
      noteAccounts(lot, 'Empresa sem o add-on de conversas', await companyAccounts(lot, 'semconv43', 1, { confirmed: true, onboarded: true }), { for: [['CE-01']] });
      // Etapa 566 — a conversa de outra empresa (CE-05): os dois add-ons, o canal e uma mensagem de entrada nela.
      const other = await otherCompanyWithData(lot);
      enableFeatureFlagDirect(other.tenantId, 'feature_whatsapp');
      enableFeatureFlagDirect(other.tenantId, 'feature_conversations');
      await apiChangeTenantPlanBySuperAdmin(other.tenantId, 'plan_professional');
      const otherNumber = seedConnectedWhatsappTenantDirect(other.tenantId).phoneNumberId;
      const otherPhone = toE164Br(randomMobile(lot.rng));
      await receiveInbound(otherNumber, otherPhone, 'Olá, queria um orçamento.');
      const otherApi = await extraCompanyApi(other);
      try {
        const id = await apiConversationIdByPhone(otherApi, otherPhone);
        lot.note(`Conversa de outra empresa: ${other.name}`, `${lot.frontUrl}/app/conversations/${id} · abra logado na empresa do lote`, { for: ['CE-05'] });
      } finally {
        await otherApi.dispose();
      }
    },
  },
  {
    flow: '4.4',
    summary: '3 leads novos, cada um com a data desejada daqui a cerca de 6 semanas e 10 crianças, mais 3 clientes e 3 atividades já cadastrados, e, próprios do fluxo, 9 leads: 2 em "Qualificado" com a data desejada, 2 em "Em contato", 1 ligado ao último de mais de 100 clientes, 3 em "Orçamento enviado" (um com o orçamento já aceito pelo cliente e dois com o rascunho gerado) e 1 "Descartado"; o usuário Financeiro do lote e uma outra empresa com lead próprio.',
    run: async (lot) => {
      // Etapa 310 — com a data desejada, o orçamento convertido mostra
      // "Pedido pelo cliente: … (lead)" sob a data (CF-01). De 40 dias em
      // diante: a validade da conversão (hoje + 30) fica antes da festa.
      await noteLeads(lot, 40);
      await noteClients(lot);
      await noteActivities(lot);
      const qualified = await leadsAt(lot, 'lead44q', [{ status: 'Qualified' }, { status: 'Qualified' }], 43);
      noteLeadsAt(lot, qualified, { for: [['CF-01'], ['CE-04']] });
      const last = await manyClientsWithLast(lot);
      const rest = await leadsAt(lot, 'lead44', [
        { status: 'InContact' }, { status: 'InContact' }, { status: 'InContact', clientId: last.id },
        { status: 'BudgetSent', budget: 'accepted' }, { status: 'BudgetSent', budget: 'draft' }, { status: 'BudgetSent', budget: 'draft' }, { status: 'Discarded' },
      ]);
      noteLeadsAt(lot, rest, { for: [['CF-02'], ['CE-06'], ['CF-03'], ['CF-04'], ['CE-01', 'CE-03'], ['CE-07'], ['CE-02']] });
      lot.note(`Cliente ligado ao lead: ${last.name}`, 'o último em ordem alfabética, depois de 100 clientes numerados', { for: ['CF-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      await noteOtherCompany(lot, 'lead', { for: ['CE-05'] });
    },
  },
  {
    flow: '4.5',
    summary: '3 fichas de pessoa para digitar, 4 identidades de contato na empresa do lote (uma com WhatsApp, uma sem nenhum ponto de contato e duas ligadas a um cliente cada), um usuário de cada perfil, a outra empresa da massa com uma identidade própria e uma empresa própria sem Leads e sem WhatsApp no plano.',
    run: async (lot) => {
      await feature(lot, 'feature_leads');
      notePeopleSheets(lot, 'identidade nova', 'identidade45', undefined, { for: [['CF-01'], [], []] });
      const url = (id: string) => `${lot.frontUrl}/app/contacts/${id}`;
      const usedPhone = randomMobile(lot.rng);
      const used = await apiCreateContactIdentity(lot.api, { displayName: `Contato com telefone já usado ${lot.id}`, whatsappPhones: [toE164Br(usedPhone)] });
      lot.note(`Identidade com WhatsApp: ${used.displayName}`, `WhatsApp ${usedPhone} · sem cliente · ${url(used.id)}`, { for: ['CE-01', 'CE-04'] });
      const bare = await apiCreateContactIdentity(lot.api, { displayName: `Contato sem ponto ${lot.id}`, whatsappPhones: [] });
      lot.note(`Identidade sem ponto de contato: ${bare.displayName}`, `sem cliente · ${url(bare.id)}`, { for: ['CE-01', 'CE-02'] });
      for (const [i, tag] of ['desvincular45', 'excluir45'].entries()) {
        const client = await ownClient(lot, tag);
        const linked = await apiCreateContactIdentity(lot.api, { displayName: client.name, whatsappPhones: [toE164Br(client.phone)], clientId: client.id });
        lot.note(`Identidade ligada a cliente: ${client.name}`, `cliente de mesmo nome · WhatsApp ${client.phone} · ${url(linked.id)}`, { for: [['CF-03'], ['CE-03']][i] });
      }
      lot.note('Duas identidades da mesma pessoa', 'vêm na massa do FC-06: carregue com "npm run seed -- FC-06" e use a "Identidade sobrevivente 1" e a "Identidade absorvida 1"', { for: ['CF-02'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      // O `otherCompanyScreens` liga o add-on de leads na outra empresa.
      const { company } = await otherCompanyScreens(lot);
      const otherApi = await extraCompanyApi(company);
      try {
        const other = await apiCreateContactIdentity(otherApi, { displayName: `Contato da outra empresa ${lot.id}`, whatsappPhones: [toE164Br(randomMobile(lot.rng))] });
        lot.note(`Identidade de outra empresa: ${company.name}`, `${other.displayName} · ${url(other.id)} · abra logado na empresa do lote`, { for: ['CE-05'] });
      } finally {
        await otherApi.dispose();
      }
      // O plano do cadastro (`plan_professional`) não traz Leads nem WhatsApp.
      const { account, api } = await ownCompany(lot, 'semidentidade45');
      await api.dispose();
      noteOwnCompany(lot, 'Empresa sem Leads e sem WhatsApp', account, [`endereço: ${lot.frontUrl}/app/contacts`], { for: ['CE-06'] });
    },
  },
];
