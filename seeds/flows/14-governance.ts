import { apiSetAiFeature } from '../../helpers/api-entities';
import { apiIssueEventFormLink, createPublicApiContext } from '../../helpers/api-event-flow';
import { enableFeatureFlagDirect, seedAiInsightDirect, seedUserWithRoleDirect, seedWhatsappChannelDirect } from '../../helpers/db-helper';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { displayCode } from '../../helpers/display-code';
import { assertOk } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { apiConversationIdByPhone, receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';
import { acceptedEventsAt, companyAccounts, extraCompanyApi, noteEvents, ownClient, ownCompany, SeededClient, superAdminLogin } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteAccounts, noteCompany, noteOtherCompany, noteRoleUsers } from '../lib/notes';
import { dayPlus, randomMobile } from '../lib/random';

/**
 * Etapa 566 — a massa da governança com um registro por cenário: usuários e
 * clientes próprios de cada fluxo e empresas próprias quando o cenário depende
 * do estado da empresa inteira (o único administrador, os acessos do suporte,
 * as análises de IA e o encerramento).
 */

const ROLE_LABEL = { Admin: 'Administrador', Manager: 'Gestor', Financial: 'Financeiro' } as const;

/** Um usuário interno próprio do cenário na empresa dada (padrão: a do lote). */
function ownUser(lot: Lot, role: keyof typeof ROLE_LABEL, tag: string, tenantId = lot.company.tenantId): string {
  const user = seedUserWithRoleDirect({ tenantId, role, emailPrefix: `${tag}.${lot.id}` });
  return `perfil ${ROLE_LABEL[role]} · Login: ${user.email} · Senha: ${user.password}`;
}

function clientLine(c: SeededClient): string {
  return `${c.name} · E-mail: ${c.email} · Celular: ${c.phone} · CPF: ${c.cpf}`;
}

/** Uma festa aceita na data dada (padrão: o cliente sorteado do cadastro). */
async function partyFor(lot: Lot, day: number, client?: SeededClient) {
  const [party] = await acceptedEventsAt(lot, [{ date: dayPlus(day), ...(client ? { client } : {}) }]);
  return party!;
}

/** 14.2 CE-06 — o titular responsável pelo aniversariante: festa aceita e o formulário pós-aceite com a criança. */
async function clientWithChild(lot: Lot): Promise<{ client: SeededClient; childName: string }> {
  const client = await ownClient(lot, 'crianca142');
  const party = await partyFor(lot, 55, client);
  const { token } = await apiIssueEventFormLink(lot.api, party.id);
  const childName = `Aniversariante ${lot.id}`;
  const publicApi = await createPublicApiContext();
  try {
    await assertOk(
      await publicApi.put(`/api/public/events/${token}/form`, {
        data: { clientFullName: client.name, clientEmail: client.email, birthdayChildName: childName, birthdayChildBirthDate: '2020-05-10', restrictions: 'Alergia a amendoim', isConfirmed: false },
      }),
      'PUT /api/public/events/{token}/form (massa 14.2)',
    );
  } finally {
    await publicApi.dispose();
  }
  return { client, childName };
}

/**
 * 14.5 — empresa própria com as telas de IA ligadas (a análise do Painel e a
 * previsão de caixa calculada), uma festa nos próximos dias, uma conversa na
 * caixa de entrada e o usuário de perfil Financeiro: as análises e o plano
 * valem para a empresa inteira.
 */
async function permissionsCompany(lot: Lot): Promise<{ owner: string; financial: string; parts: string[] }> {
  const [account] = await companyAccounts(lot, 'permissao145', 1, { confirmed: true, onboarded: true });
  const tenantId = account!.tenantId;
  // add-ons por SQL antes de qualquer leitura da empresa (cache de entitlements)
  enableFeatureFlagDirect(tenantId, 'feature_conversations');
  enableFeatureFlagDirect(tenantId, 'feature_whatsapp');
  const api = await extraCompanyApi(account!);
  try {
    await apiSetAiFeature(api, 'ai_insights', true);
    await apiSetAiFeature(api, 'ai_cashflow_forecast', true);
    const insight = `Receita do mês abaixo da média ${lot.id}`;
    seedAiInsightDirect(tenantId, insight);
    const { eventId } = await setupAcceptedEvent(api, { budget: { eventDate: tenantDayPlus(3), childrenCount: 15 } });
    await assertOk(await api.post('/api/ai/cashflow-forecast/recalculate'), 'POST /api/ai/cashflow-forecast/recalculate (massa 14.5)');
    const phoneNumberId = seedWhatsappChannelDirect(tenantId);
    const phone = toE164Br(randomMobile(lot.rng));
    await receiveInbound(phoneNumberId, phone, 'Oi, quero um orçamento');
    const conversationId = await apiConversationIdByPhone(api, phone);
    return {
      owner: `Login do dono (Proprietário): ${account!.email} · Senha: ${account!.password}`,
      financial: ownUser(lot, 'Financial', 'financeiro145', tenantId),
      parts: [
        `análise "${insight}" no Painel`,
        'previsão de caixa calculada',
        `festa aceita em 3 dias: ${lot.frontUrl}/app/events/${eventId}`,
        `conversa do ${phone}: ${lot.frontUrl}/app/conversations/${conversationId}`,
      ],
    };
  } finally {
    await api.dispose();
  }
}

export const governanceSeeds: FlowSeed[] = [
  {
    flow: '14.1',
    summary: 'A empresa do lote com um cliente cadastrado e duas festas aceitas há pouco pelo dono (cadastro, envio e aceite de orçamento na trilha), os logins de perfil e a outra empresa da massa.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CF-01', 'CF-02', 'CF-03', 'CF-06', 'CE-01', 'CE-02', 'CE-06'] });
      const client = await ownClient(lot, 'auditoria141');
      lot.note('Cliente cadastrado pela carga', `${client.name} · código ${displayCode(client.id)} · cadastrado há pouco pelo dono`, { for: ['CE-05'] });
      noteEvents(lot, 'aceita há pouco', [await partyFor(lot, 61)], () => 'orçamento enviado e aceito pela carga', { for: [['CF-04']] });
      const traced = await partyFor(lot, 64);
      lot.note('Festa com o histórico', `${lot.frontUrl}/app/events/${traced.id} · aba "Histórico" com o "Ver detalhe técnico" do aceite`, { for: ['CF-05'] });
      await noteRoleUsers(lot, { for: [[], ['CE-03'], ['CE-03']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-04'] });
    },
  },
  {
    flow: '14.2',
    summary: '5 clientes pessoa física próprios (nome, e-mail, celular e CPF), um deles com festa e o aniversariante no formulário pós-aceite, 2 usuários próprios de perfil Gestor, os logins de perfil e a outra empresa da massa.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CF-02', 'CF-03', 'CF-04', 'CE-01', 'CE-03', 'CE-06'] });
      lot.note('Usuário que exporta os próprios dados', ownUser(lot, 'Manager', 'exporta142a'), { for: ['CF-01'] });
      lot.note('Usuário que pede a exportação duas vezes', ownUser(lot, 'Manager', 'exporta142b'), { for: ['CE-04'] });
      lot.note('Cliente que pede a cópia', clientLine(await ownClient(lot, 'copia142')), { for: ['CF-03'] });
      lot.note('Cliente que pede a eliminação', `${clientLine(await ownClient(lot, 'apaga142'))} · sem festa nem orçamento`, { for: ['CF-04'] });
      lot.note('Cliente da anonimização desistida', clientLine(await ownClient(lot, 'desiste142')), { for: ['CE-03'] });
      lot.note('Cliente da empresa do lote para buscar de fora', clientLine(await ownClient(lot, 'fora142')), { for: ['CE-05'] });
      const child = await clientWithChild(lot);
      lot.note('Responsável pelo aniversariante', `${clientLine(child.client)} · festa aceita com o formulário pós-aceite: aniversariante "${child.childName}", nascido em 10/05/2020`, { for: ['CE-06'] });
      await noteRoleUsers(lot, { for: [[], ['CE-02'], ['CE-02']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-05'] });
    },
  },
  {
    flow: '14.3',
    summary: '4 usuários de perfil Gestor da empresa do lote, um por cenário, um cliente para editar no somente leitura, o dono e o acesso do Super Admin, que liga e desliga o modo manutenção.',
    run: async (lot) => {
      superAdminLogin(lot);
      lot.note('Super Admin', 'login e segredo do app autenticador na tabela "Como entrar" do lote', { for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-05'] });
      lot.note('Usuário da empresa com o sistema aberto', ownUser(lot, 'Manager', 'manut143a'), { for: ['CF-01'] });
      const client = await ownClient(lot, 'manut143');
      lot.note('Usuário que tenta salvar', `${ownUser(lot, 'Manager', 'manut143b')} · cliente para editar: ${lot.frontUrl}/app/clients/${client.id}`, { for: ['CF-02'] });
      lot.note('Usuário que volta a entrar', ownUser(lot, 'Manager', 'manut143c'), { for: ['CF-03'] });
      lot.note('Usuário da manutenção sem mensagem', ownUser(lot, 'Manager', 'manut143d'), { for: ['CE-01'] });
      noteCompany(lot, { for: ['CE-04'] });
    },
  },
  {
    flow: '14.4',
    summary: '3 usuários próprios de perfil Gestor (a empresa do lote não fica sem administrador), um cliente pessoa física com festa aceita, uma empresa própria em que o dono é o único administrador, outra com o encerramento pedido, os logins de perfil e o acesso do Super Admin.',
    run: async (lot) => {
      lot.note('Usuário que pede a exclusão da conta', ownUser(lot, 'Manager', 'exclui144a'), { for: ['CF-01', 'CF-02'] });
      lot.note('Usuário do texto de confirmação errado', ownUser(lot, 'Manager', 'exclui144b'), { for: ['CE-01'] });
      lot.note('Usuário que desiste da exclusão', ownUser(lot, 'Manager', 'exclui144c'), { for: ['CE-02'] });
      noteCompany(lot, { for: ['CF-03'] });
      const client = await ownClient(lot, 'titular144');
      const party = await partyFor(lot, 66, client);
      lot.note('Cliente com festa que pede a eliminação', `${clientLine(client)} · festa aceita: ${lot.frontUrl}/app/events/${party.id}`, { for: ['CF-03'] });
      const sole = await ownCompany(lot, 'unicoadm144');
      await sole.api.dispose();
      noteAccounts(lot, 'Empresa com um único administrador', [sole.account], { for: [['CE-03']] });
      const closing = await ownCompany(lot, 'encerra144');
      try {
        await assertOk(await closing.api.post('/api/privacy/request-tenant-closure', { data: { confirmText: 'ENCERRAR CONTA' } }), 'POST /api/privacy/request-tenant-closure (massa 14.4)');
      } finally {
        await closing.api.dispose();
      }
      noteAccounts(lot, 'Empresa com o encerramento pedido', [closing.account], { for: [['CF-04']] });
      superAdminLogin(lot);
      lot.note('Super Admin', 'login e segredo do app autenticador na tabela "Como entrar" do lote', { for: ['CF-04'] });
      await noteRoleUsers(lot, { for: [[], ['CE-04'], ['CE-04']] });
    },
  },
  {
    flow: '14.5',
    summary: 'Uma empresa própria com a análise do Painel, a previsão de caixa calculada, uma festa aceita nos próximos dias, uma conversa na caixa de entrada e os logins do Proprietário e do Financeiro.',
    run: async (lot) => {
      const company = await permissionsCompany(lot);
      lot.note('Empresa das ações por permissão', `${company.owner} · ${company.parts.join(' · ')}`, { for: ['CF-01', 'CF-02', 'CE-01', 'CE-02', 'CE-03', 'CE-04'] });
      lot.note('Financeiro da empresa das ações por permissão', company.financial, { for: ['CF-02', 'CE-01', 'CE-02', 'CE-03', 'CE-04'] });
    },
  },
  {
    flow: '14.6',
    summary: '4 empresas próprias com o dono logável, nenhuma acessada pelo suporte, uma empresa própria sem dono ativo (o dono pediu a exclusão da conta) com um Administrador ativo, os logins de perfil da empresa do lote e o acesso do Super Admin.',
    run: async (lot) => {
      superAdminLogin(lot);
      lot.note('Super Admin', 'login e segredo do app autenticador na tabela "Como entrar" do lote', { for: ['CF-01', 'CE-05'] });
      const accounts = await companyAccounts(lot, 'acesso146', 4, { confirmed: true, onboarded: true });
      noteAccounts(lot, 'Empresa', accounts, { for: [['CF-01', 'CF-02'], ['CE-02'], ['CE-03'], ['CE-04']] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-01']] });
      // CE-05 — o back recusa bloquear o dono (`Users.CannotBlockOwner`): o dono pede a própria exclusão e fica `PendingDeletion`; o Administrador passa a ser o alvo do acesso e quem recebe o e-mail.
      const noOwner = await ownCompany(lot, 'semdono146');
      try {
        const admin = seedUserWithRoleDirect({ tenantId: noOwner.account.tenantId, role: 'Admin', emailPrefix: `admin.semdono146.${lot.id}` });
        await assertOk(await noOwner.api.post('/api/privacy/request-user-deletion', { data: { confirmText: 'EXCLUIR MINHA CONTA' } }), 'POST /api/privacy/request-user-deletion (massa 14.6)');
        lot.note(`Empresa sem dono ativo: ${noOwner.account.name}`, `dono ${noOwner.account.email} com a exclusão da conta pedida · Administrador ativo: ${admin.email} · Senha: ${admin.password}`, { for: ['CE-05'] });
      } finally {
        await noOwner.api.dispose();
      }
    },
  },
];
