import { createApiContext, createBearerApiContext, signupAndConfirm } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { enableFeatureFlagDirect, setTenantSubdomainDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { draftBudgets, noteBudgets, sentBudgets } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { LOT_PASSWORD, Lot } from '../lib/lot';
import { noteActivities, noteClients, noteCollaborators, noteCompany, noteCompanySheets, notePeopleSheets, noteRoleUsers } from '../lib/notes';
import { randomCompanyName, randomPeople } from '../lib/random';

const ROLES = ['Administrador', 'Gestor', 'Financeiro'];

/** Plano que o signup dá; reaplicado pelo painel depois do add-on por SQL (armadilha do `feature` em `seeds/CLAUDE.md`). */
const SIGNUP_PLAN_CODE = 'plan_professional';

/**
 * Etapa 529 (fluxo 1.10) — outra empresa, com o endereço já gravado por SQL
 * (a tela grava uma vez só, e o fluxo precisa de empresas que já passaram por
 * ela) ou, com `address` nulo, ainda sem endereço (cada cenário que grava gasta
 * uma empresa de partida); se pedido, com o add-on de Leads. Onboarding
 * concluído, para o dono entrar direto nas telas.
 */
async function companyWithAddress(lot: Lot, index: number, address: string | null, withLeads: boolean): Promise<void> {
  const [owner] = randomPeople(lot.rng, lot.id, 1, `endereco${index}`);
  const name = randomCompanyName(lot.rng, `${lot.id}-e${index}`);
  const anon = await createApiContext();
  let signup;
  try {
    signup = await signupAndConfirm(anon, { companyName: name, adminName: owner!.name, adminEmail: owner!.email, adminPassword: LOT_PASSWORD });
  } finally {
    await anon.dispose();
  }
  const api = await createBearerApiContext(signup.accessToken);
  try {
    await apiCompleteOnboarding(api);
  } finally {
    await api.dispose();
  }
  if (address === null) {
    lot.addLogin({ role: `Dono de OUTRA empresa sem endereço: ${name}`, url: `${lot.frontUrl}/auth/login`, email: owner!.email, password: LOT_PASSWORD, note: 'ainda sem endereço' });
    lot.note(`Empresa sem endereço: ${name}`, `Login do dono: ${owner!.email} · Senha: ${LOT_PASSWORD} · use uma por cenário que grava o endereço`);
    return;
  }
  const slug = setTenantSubdomainDirect(signup.tenantId, address);
  if (withLeads) {
    enableFeatureFlagDirect(signup.tenantId, 'feature_leads');
    await apiChangeTenantPlanBySuperAdmin(signup.tenantId, SIGNUP_PLAN_CODE);
  }
  lot.addLogin({ role: `Dono de OUTRA empresa: ${name}`, url: `${lot.frontUrl}/auth/login`, email: owner!.email, password: LOT_PASSWORD, note: `endereço "${slug}" já gravado` });
  lot.note(
    `Empresa com endereço ${withLeads ? 'e com' : 'e sem'} o add-on de Leads: ${name}`,
    `Endereço: ${slug} · Login do dono: ${owner!.email} · Senha: ${LOT_PASSWORD} · digite "${slug}" na empresa do lote para ver a recusa de endereço em uso`,
  );
}

export const onboardingSeeds: FlowSeed[] = [
  {
    flow: '1.1',
    summary: '3 fichas de empresa nova para digitar no cadastro (nome, CNPJ, responsável, e-mail, senha) e a empresa do lote, cujo e-mail já está em uso (para a exceção de e-mail repetido).',
    run: async (lot) => {
      noteCompanySheets(lot);
      noteCompany(lot);
    },
  },
  {
    flow: '1.2',
    summary: 'A empresa do lote, recém-criada e sem identidade preenchida, e 3 fichas com dados de empresa (CNPJ válido, endereço, telefone) para digitar.',
    run: async (lot) => {
      noteCompany(lot);
      noteCompanySheets(lot);
    },
  },
  {
    flow: '1.3',
    summary: '3 fichas de pessoas para convidar (uma para cada perfil) e 3 usuários que já existem na empresa (para a exceção de e-mail já usado).',
    run: async (lot) => {
      notePeopleSheets(lot, 'convite', 'convite', (i) => `Perfil: ${ROLES[i]}`);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '1.4',
    summary: '3 usuários com login, um de cada perfil (Administrador, Gestor, Financeiro), além do dono, e 3 clientes cadastrados para as telas terem o que mostrar.',
    run: async (lot) => {
      await noteRoleUsers(lot);
      await noteClients(lot);
    },
  },
  {
    flow: '1.5',
    summary: '3 usuários com login e senha conhecidos (Administrador, Gestor, Financeiro), além do dono, para entrar, errar a senha e recuperar o acesso.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '1.6',
    summary: 'A empresa do lote com 3 clientes e 3 atividades cadastrados, para percorrer as telas gerais com dados.',
    run: async (lot) => {
      noteCompany(lot);
      await noteClients(lot);
      await noteActivities(lot);
    },
  },
  {
    flow: '1.7',
    summary: 'A empresa do lote, 3 usuários internos com login e 3 colaboradores cadastrados.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      await noteCollaborators(lot);
    },
  },
  {
    flow: '1.8',
    summary: '3 usuários ativos com login (Administrador, Gestor, Financeiro) para bloquear e desbloquear, além do dono que faz o bloqueio.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '1.10',
    summary: 'A empresa do lote e 2 outras empresas sem endereço (uma para cada cenário que grava), a do lote com os usuários Administrador, Gestor (sem permissão de editar as configurações) e Financeiro, e 2 empresas com o endereço já gravado, uma com o add-on de Leads e outra sem, com o login de cada dono.',
    run: async (lot) => {
      noteCompany(lot);
      lot.note('Empresa do lote sem endereço', 'Configurações → Empresa mostra a seção "Endereço da empresa" com o campo e a sugestão do nome');
      await noteRoleUsers(lot);
      await companyWithAddress(lot, 3, null, false);
      await companyWithAddress(lot, 4, null, false);
      await companyWithAddress(lot, 1, `festas-${lot.id}`, true);
      await companyWithAddress(lot, 2, `recreacao-${lot.id}`, false);
    },
  },
  {
    flow: '1.11',
    summary: 'A empresa do lote com 3 orçamentos enviados ANTES de ela ter endereço (o link de cada um no endereço padrão) e 3 orçamentos em rascunho para enviar na tela; depois o endereço da empresa do lote é gravado, e uma outra empresa com endereço e o login do dono, para abrir nela o link da empresa do lote.',
    run: async (lot) => {
      noteCompany(lot);
      // Etapa 531 — enviados antes do endereço: o link continua no endereço padrão (CF-04).
      noteBudgets(lot, 'enviado antes do endereço', await sentBudgets(lot, 30));
      noteBudgets(lot, 'rascunho, para enviar na tela', await draftBudgets(lot, 60));
      const slug = setTenantSubdomainDirect(lot.company.tenantId, `links-${lot.id}`);
      lot.note('Endereço da empresa do lote', `${slug} · gravado depois dos 3 orçamentos enviados; os links novos saem nele`);
      await companyWithAddress(lot, 5, `outra-${lot.id}`, false);
    },
  },
];
