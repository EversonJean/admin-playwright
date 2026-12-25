import { blockedUsers, companyAccounts, invitations } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { seedUserWithRoleDirect } from '../../helpers/db-helper';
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

const ROLES = ['Administrador', 'Gestor', 'Financeiro'];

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
    summary: '3 usuários com login e senha conhecidos (Administrador, Gestor, Financeiro), além do dono, 2 contas de outra empresa que ainda não confirmaram o e-mail (o link está no simulador de e-mail), 3 contas com e-mail confirmado para recuperar a senha e 3 acessos ao Portal de colaborador.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      noteAccounts(lot, 'Conta sem e-mail confirmado', await companyAccounts(lot, 'naoconf15', 2, { confirmed: false }), { for: [['CF-01'], ['CE-01']] });
      noteAccounts(lot, 'Conta com e-mail confirmado', await companyAccounts(lot, 'senha15', 3, { confirmed: true, onboarded: true }), {
        for: [['CF-02'], ['CE-03'], ['CE-05']],
      });
      await notePortalUsers(lot, { for: [['CF-03'], ['CE-06'], []] });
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
    summary: '3 usuários ativos com login (Administrador, Gestor, Financeiro) para bloquear e desbloquear, além do dono que faz o bloqueio, 3 Gestores já bloqueados, com login e senha, e uma outra empresa com dados.',
    run: async (lot) => {
      noteCompany(lot, { for: ['CE-02'] });
      await noteRoleUsers(lot, { for: [[], ['CF-01', 'CF-02', 'CE-01'], ['CE-04']] });
      (await blockedUsers(lot)).forEach((u, i) =>
        lot.note(`Gestor bloqueado ${i + 1}`, `Login: ${u.email} · Senha: ${u.password}`, { for: [['CE-03'], ['CE-05'], ['CF-03']][i] }),
      );
      await noteOtherCompany(lot, undefined, { for: ['CE-06'] });
    },
  },
];
