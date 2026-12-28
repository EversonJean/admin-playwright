import { createApiContext, createBearerApiContext, signupAndConfirm } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { enableFeatureFlagDirect, seedUserWithRoleDirect, setTenantSubdomainDirect } from '../../helpers/db-helper';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { apiChangeTenantPlanBySuperAdmin, seededPanelApi } from '../../helpers/platform-panel';
import { assertOk } from '../../helpers/response';
import { blockedUsers, companyAccounts, draftBudgets, extraCompanyApi, invitations, noteBudgets, noteOwnCompany, SeededAccount, sentBudgets } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { LOT_PASSWORD, Lot, lotFile } from '../lib/lot';
import {
  noteAccounts,
  noteActivities,
  noteClients,
  noteCollaborators,
  noteCompany,
  noteCompanySheets,
  noteOtherCompany,
  notePeopleSheets,
  notePortalUsers,
  noteRoleUsers,
} from '../lib/notes';
import { randomCompanyName, randomPeople } from '../lib/random';
import { asSuperAdmin, PLATFORM_AI_URL, turnOnPlatformAi } from './16-super-admin';
import { noteOwner, owner } from './17-security';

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

/** Empresa própria sem uma IA da plataforma, tirada pelo Super Admin. */
async function companyWithoutPlatformAi(lot: Lot, tag: string, feature: string): Promise<SeededAccount> {
  const account = await setupCompany(lot, tag);
  await asSuperAdmin('platform_ai.tenant.update', async (panel, headers) =>
    assertOk(await panel.put(`${PLATFORM_AI_URL}/${feature}/tenants/${account.tenantId}`, { headers, data: { excluded: true, reason: `Empresa sem o assistente (massa ${lot.id})` } }), `tirar ${feature} da empresa (massa)`),
  );
  return account;
}

/** Empresa própria do cenário, com o assistente inicial concluído e nada configurado depois dele. */
async function setupCompany(lot: Lot, tag: string): Promise<SeededAccount> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  return account!;
}

export const onboardingSeeds: FlowSeed[] = [
  {
    flow: '1.1',
    summary: '3 fichas de empresa nova para digitar no cadastro (nome, CNPJ, responsável, e-mail, senha), a empresa do lote, cujo e-mail já está em uso, uma conta de outra empresa com e-mail confirmado para trocar a senha e uma conta que ainda não confirmou o e-mail.',
    run: async (lot) => {
      // Etapa 566 — o CF-02 confirma o cadastro que o CF-01 acabou de fazer (encadeados na ficha 1).
      noteCompanySheets(lot, { for: [['CF-01', 'CF-02'], ['CE-01', 'CE-03'], []] });
      noteCompany(lot, { for: ['CF-04', 'CE-04', 'CE-05'] });
      noteAccounts(lot, 'Conta com e-mail confirmado', await companyAccounts(lot, 'senha11', 1, { confirmed: true, onboarded: true }), { for: [['CF-03']] });
      noteAccounts(lot, 'Conta sem e-mail confirmado', await companyAccounts(lot, 'naoconf11', 1, { confirmed: false }), { for: [['CE-06']] });
    },
  },
  {
    flow: '1.2',
    summary: 'A empresa do lote, recém-criada e sem identidade preenchida, 3 outras empresas com a configuração inicial concluída (uma para os dados, uma para a logo e uma para as cores), 3 fichas com dados de empresa (CNPJ válido, endereço, telefone) para digitar, o usuário Financeiro do lote e uma outra empresa com dados.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CE-01', 'CE-02', 'CE-03'] });
      noteAccounts(lot, 'Empresa para mudar a identidade', await companyAccounts(lot, 'ident12', 3, { confirmed: true, onboarded: true }), {
        for: [['CF-01'], ['CF-02'], ['CF-03']],
      });
      noteCompanySheets(lot, { for: [['CF-01'], [], []] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-04']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-05'] });
    },
  },
  {
    flow: '1.3',
    summary: '3 fichas de pessoas para convidar (uma para cada perfil), 3 usuários que já existem na empresa (para a exceção de e-mail já usado), 4 convites de Gestor pendentes e 1 revogado, cada um com o link de aceite, e o dono de outra empresa, que já tem conta.',
    run: async (lot) => {
      // Etapa 566 — o CF-02 aceita o convite que o CF-01 criou (encadeados na ficha 1).
      notePeopleSheets(lot, 'convite', 'convite', (i) => `Perfil: ${ROLES[i]}`, { for: [['CF-01', 'CF-02'], [], []] });
      await noteRoleUsers(lot, { for: [['CE-02'], [], ['CE-06']] });
      const states = ['Pending', 'Pending', 'Pending', 'Pending', 'Revoked'] as const;
      const labels = ['pendente, para revogar', 'pendente, para repetir o convite', 'pendente, para a senha fora da regra', 'pendente, para aceitar e revogar em seguida', 'revogado'];
      (await invitations(lot, 'convidado13', [...states])).forEach((inv, i) =>
        lot.note(`Convite ${i + 1} (${labels[i]})`, `E-mail: ${inv.email} · link de aceite: ${inv.link}`, { for: [['CF-03'], ['CE-03'], ['CE-05'], ['CE-07'], ['CE-04']][i] }),
      );
      await noteOtherCompany(lot, undefined, { for: ['CF-04'] });
    },
  },
  {
    flow: '1.4',
    summary: '3 usuários com login, um de cada perfil (Administrador, Gestor, Financeiro), além do dono, 3 clientes cadastrados para as telas terem o que mostrar, 3 acessos ao Portal de colaborador e uma outra empresa com dados.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CF-01', 'CF-02'] });
      await noteRoleUsers(lot, { for: [[], [], ['CF-03', 'CE-01']] });
      await noteClients(lot);
      await notePortalUsers(lot, { for: [['CE-02'], [], []] });
      await noteOtherCompany(lot, 'client', { for: ['CE-04'] });
    },
  },
  {
    flow: '1.5',
    summary: '3 usuários com login e senha conhecidos (Administrador, Gestor, Financeiro), além do dono, 2 contas de outra empresa que ainda não confirmaram o e-mail (o link está no simulador de e-mail), 5 contas com e-mail confirmado para recuperar a senha, 2 empresas com o Dono já com o app autenticador e 3 acessos ao Portal de colaborador.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      noteAccounts(lot, 'Conta sem e-mail confirmado', await companyAccounts(lot, 'naoconf15', 2, { confirmed: false }), { for: [['CF-01'], ['CE-01']] });
      noteAccounts(lot, 'Conta com e-mail confirmado', await companyAccounts(lot, 'senha15', 5, { confirmed: true, onboarded: true }), {
        for: [['CF-02'], ['CE-03'], ['CE-05'], ['CF-05'], ['CE-07']],
      });
      noteOwner(lot, 'Empresa da senha redefinida com o app', await owner(lot, 'senha15app', true), ['nenhum dispositivo confiável'], { for: ['CF-04'] });
      noteOwner(lot, 'Empresa da verificação aberta antes da senha nova', await owner(lot, 'senha15aberta', true), [], { for: ['CE-08'] });
      await notePortalUsers(lot, { for: [['CF-03'], ['CE-06'], ['CE-09']] });
    },
  },
  {
    flow: '1.6',
    summary: 'A empresa do lote com 3 clientes e 3 atividades cadastrados, uma outra empresa com a configuração inicial concluída no plano do cadastro (sem "Evento público com ingressos"), 4 outras empresas que ainda não concluíram a configuração inicial e uma quinta, também sem a configuração, com um usuário Financeiro.',
    run: async (lot) => {
      noteCompany(lot);
      // Etapa 566 — a empresa do lote ganha "Evento público com ingressos" na carga de tudo (6.x, 17.x): o aviso de fora do plano tem conta própria.
      noteAccounts(lot, 'Empresa sem ingressos no plano', await companyAccounts(lot, 'semingresso16', 1, { confirmed: true, onboarded: true }), { for: [['CF-02', 'CF-03', 'CE-05']] });
      await noteClients(lot);
      await noteActivities(lot);
      noteAccounts(lot, 'Empresa sem a configuração inicial', await companyAccounts(lot, 'assist16', 4, { confirmed: true }), {
        for: [['CF-01'], ['CE-01'], ['CE-02'], ['CE-04']],
      });
      const [pending] = await companyAccounts(lot, 'assistfin16', 1, { confirmed: true });
      const financial = seedUserWithRoleDirect({ tenantId: pending!.tenantId, role: 'Financial', emailPrefix: `financeiro16.${lot.id}` });
      lot.note(`Financeiro de empresa sem a configuração inicial: ${pending!.name}`, `Login: ${financial.email} · Senha: ${financial.password}`, { for: ['CE-03'] });
    },
  },
  {
    flow: '1.7',
    summary: 'A empresa do lote, 3 usuários internos com login e 3 colaboradores cadastrados.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot, { for: [['CF-01'], ['CE-02'], []] });
      await noteCollaborators(lot);
    },
  },
  {
    flow: '1.8',
    summary: '3 usuários ativos com login (Administrador, Gestor, Financeiro) para bloquear e desbloquear, além do dono que faz o bloqueio, 3 Gestores já bloqueados, com login e senha, 1 Gestor próprio para pedir a exclusão da conta, e uma outra empresa com dados.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CE-02'] });
      await noteRoleUsers(lot, { for: [[], ['CF-01', 'CF-02', 'CE-01'], ['CE-04']] });
      (await blockedUsers(lot)).forEach((u, i) =>
        lot.note(`Gestor bloqueado ${i + 1}`, `Login: ${u.email} · Senha: ${u.password}`, { for: [['CE-03'], ['CE-05'], ['CF-03']][i] }),
      );
      const leaving = seedUserWithRoleDirect({ tenantId: lot.company.tenantId, role: 'Manager', emailPrefix: `exclui18.${lot.id}` });
      lot.note('Gestor que pede a exclusão da conta', `Login: ${leaving.email} · Senha: ${leaving.password}`, { for: ['CF-04', 'CF-05'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-06'] });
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
  {
    flow: '1.12',
    summary: '6 empresas próprias recém-criadas, com a sede sem endereço: uma para preencher a sede na tela, uma para adiar e dispensar itens, uma para a entrevista com a IA, uma que ainda não aceitou o aviso, uma com o aviso já aceito e duas respostas prontas (uma que a IA não entende e uma sem nenhum dado) e uma sem o assistente; a entrevista com a IA ligada para a plataforma, os logins de Administrador, Gestor e Financeiro do lote e a outra empresa da massa, já mais configurada.',
    run: async (lot) => {
      await turnOnPlatformAi('platform.setup_interview');
      noteOwnCompany(lot, 'Empresa sem sede', await setupCompany(lot, 'sede112'), ['sede sem endereço'], { for: ['CF-01'] });
      noteOwnCompany(lot, 'Empresa com itens a dispensar', await setupCompany(lot, 'dispensa112'), ['todos os itens pendentes, nenhum adiado nem dispensado'], { for: ['CF-02', 'CF-04', 'CE-01'] });

      // As respostas da IA ficam armadas na memória do simulador, cada uma pelo código que vai dentro da frase digitada.
      const address = `sede${lot.id}`;
      await fakeOpenAi.scriptNext(address, JSON.stringify({ zipCode: '80020100', street: 'Rua das Palmeiras', number: '120', neighborhood: 'Centro', city: 'Curitiba', state: 'PR' }));
      noteOwnCompany(
        lot,
        'Empresa da entrevista',
        await setupCompany(lot, 'entrevista112'),
        [`responda à pergunta da sede com: "Ficamos na Rua das Palmeiras, 120, Centro, Curitiba, PR, CEP 80020-100 (${address})"`, 'uma vez só: a resposta da IA vale para o primeiro envio'],
        { for: ['CF-03'] },
      );
      noteOwnCompany(lot, 'Empresa do aviso', await setupCompany(lot, 'aviso112'), ['nunca aceitou o aviso do assistente'], { for: ['CE-02'] });

      const answers = await setupCompany(lot, 'respostas112');
      const api = await extraCompanyApi(answers);
      try {
        await assertOk(await api.post('/api/company-setup/interview/consent'), 'aceitar o aviso da entrevista (massa 1.12)');
      } finally {
        await api.dispose();
      }
      const [unclear, empty] = [`confuso${lot.id}`, `vazio${lot.id}`];
      // Resposta fora do formato: o back pede de novo uma vez, então ela vale para as duas tentativas.
      await fakeOpenAi.scriptNext(unclear, 'Desculpe, nao entendi o que foi escrito.', 2);
      await fakeOpenAi.scriptNext(empty, '{}');
      noteOwnCompany(
        lot,
        'Empresa das respostas',
        answers,
        ['aviso do assistente já aceito', `resposta que a IA não entende: "Fica ali perto daquele lugar de sempre (${unclear})"`, `resposta sem nenhum dado: "Ainda não sei, vejo depois (${empty})"`, 'cada resposta vale para um envio'],
        { for: ['CE-04', 'CE-05', 'CE-08'] },
      );
      noteOwnCompany(lot, 'Empresa sem o assistente', await companyWithoutPlatformAi(lot, 'semia112', 'platform.setup_interview'), ['entrevista com a IA tirada pelo Super Admin'], { for: ['CE-03'] });
      await noteRoleUsers(lot, { for: [[], ['CE-06'], []] });
      noteCompany(lot, { for: ['CE-07'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-07'] });
    },
  },
  {
    flow: '1.13',
    summary: 'O manual publicado e o assistente de ajuda ligado para a plataforma, a empresa do lote com o Dono e os logins de Administrador, Gestor e Financeiro, uma pergunta com a resposta do assistente já pronta, uma pergunta que o manual não cobre, um texto com mais de 2.000 caracteres para colar, 3 fichas de mensagem de contato e uma empresa própria sem o assistente.',
    run: async (lot) => {
      await turnOnPlatformAi('platform.help_chat');
      const sa = await seededPanelApi();
      try {
        // O manual é da plataforma: repetir a chamada não duplica nem apaga artigo.
        await assertOk(await sa.post('/api/super-admin/onboarding/manual/seed'), 'publicar o manual (massa 1.13)');
      } finally {
        await sa.dispose();
      }
      noteCompany(lot, { for: ['CF-01', 'CF-02', 'CE-01', 'CE-04', 'CE-05', 'CE-06', 'CE-07'] });
      await noteRoleUsers(lot, { for: [['CE-03'], ['CF-03'], []] });
      lot.note('Busca que acha artigo', 'digite "calculo", sem acento: o manual tem artigo que fala de "cálculo"', { for: ['CF-01'] });
      const question = `logo${lot.id}`;
      await fakeOpenAi.scriptNext(
        question,
        JSON.stringify({ answer: 'Abra Configurações, Empresa, e envie a imagem no campo do logo.', whereToFindLabel: 'Configurações > Empresa', route: '/app/settings/company', articleSlugs: ['configurar-empresa'], confidence: 'high' }),
      );
      lot.note('Pergunta com resposta pronta', `digite: "Onde mudo o logo da minha empresa? (${question})" · resposta: "Abra Configurações, Empresa, e envie a imagem no campo do logo." · vale para um envio`, { for: ['CF-02'] });
      lot.note('Texto com mais de 2.000 caracteres', lotFile(lot, '1-13-pergunta-longa.txt', 'Como configuro a minha empresa no sistema? '.repeat(60)), { for: ['CE-01'] });
      lot.note('Busca sem resultado', 'digite "xyzinexistente"', { for: ['CE-05'] });
      lot.note('Pergunta que o manual não cobre', 'digite "Como faço para clonar a lua?"', { for: ['CE-03', 'CE-07'] });
      const sheets = [
        ['Dúvida sobre orçamento', 'Consigo mandar o mesmo orçamento para dois clientes?'],
        ['(deixe em branco)', 'Mensagem sem assunto, para ver o aviso no campo.'],
        ['Dúvida sobre a agenda', 'Como vejo as festas do mês que vem?'],
      ];
      for (const [i, [subject, message]] of sheets.entries()) {
        lot.note(`Mensagem de contato ${i + 1}`, `Categoria: Dúvida · Assunto: ${i === 1 ? subject : `${subject} ${lot.id}`} · Mensagem: ${message}`, { for: [['CF-03'], ['CE-04'], ['CE-06']][i] });
      }
      noteOwnCompany(lot, 'Empresa sem o assistente de ajuda', await companyWithoutPlatformAi(lot, 'semajuda113', 'platform.help_chat'), ['assistente de ajuda tirado pelo Super Admin'], { for: ['CE-02'] });
    },
  },
];
