import { createApiContext, signupAndConfirm } from '../../helpers/api-client';
import { seedSuperAdminDirect, setTrialEndDirect } from '../../helpers/db-helper';
import { acceptedEvents, extraCompanies, noteEvents, superAdminLogin, whatsappChannel } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, LOT_PASSWORD } from '../lib/lot';
import { noteCompany, notePeopleSheets, noteRoleUsers } from '../lib/notes';
import { randomCompanyName, randomPeople } from '../lib/random';

/** O acesso do Super Admin e três empresas no banco: a do lote e mais duas. */
async function notePlatform(lot: Lot): Promise<void> {
  superAdminLogin(lot);
  lot.note('Super Admin', 'login na tabela "Como entrar" do lote');
  noteCompany(lot);
  (await extraCompanies(lot)).forEach((c, i) => lot.note(`Outra empresa ${i + 1}: ${c.name}`, `Login do dono: ${c.email} · Senha: ${c.password}`));
}

export const superAdminSeeds: FlowSeed[] = [
  {
    flow: '16.1',
    summary: 'O acesso do Super Admin e 3 empresas em período de teste (a do lote e mais duas), para listar, abrir, suspender e reativar.',
    run: notePlatform,
  },
  {
    flow: '16.2',
    summary: 'O acesso do Super Admin e 3 empresas em período de teste (a do lote e mais duas), para trocar de plano e ligar add-ons.',
    run: notePlatform,
  },
  {
    flow: '16.3',
    summary: 'O acesso do Super Admin e 3 empresas em período de teste, para gerar e acompanhar a cobrança (na stack de e2e a cobrança vai para o simulador do Asaas).',
    run: notePlatform,
  },
  {
    flow: '16.4',
    summary: 'O acesso do Super Admin e 3 empresas com dono logável, para abrir chamado de suporte ou relato de erro numa empresa e tratar no painel.',
    run: notePlatform,
  },
  {
    flow: '16.5',
    summary: 'O acesso do Super Admin e 3 empresas (a do lote e mais duas), para personalizar uma e conferir que as outras não mudam.',
    run: notePlatform,
  },
  {
    flow: '16.6',
    summary: 'O acesso do Super Admin e a empresa do lote com o canal de WhatsApp conectado (número de teste), para cadastrar e aprovar modelos de mensagem.',
    run: async (lot) => {
      await notePlatform(lot);
      lot.note('Canal de WhatsApp da empresa do lote', `conectado · identificador do número: ${await whatsappChannel(lot)}`);
    },
  },
  {
    flow: '16.7',
    summary: 'O acesso do Super Admin e 3 empresas com movimento recente da carga, para as telas de observabilidade terem o que mostrar.',
    run: notePlatform,
  },
  {
    flow: '16.8',
    summary: 'O acesso do Super Admin, 3 empresas (a do lote e mais duas) e 3 usuários internos na do lote, para consultar o histórico de e-mails e encerrar uma empresa.',
    run: async (lot) => {
      await notePlatform(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '16.13',
    summary: 'O acesso do Super Admin (com o código do app autenticador) e 3 empresas (a do lote e mais duas), para suspender, ativar add-on com motivo e conferir cada ação na "Trilha do painel".',
    run: async (lot) => {
      await notePlatform(lot);
      lot.note('Trilha do painel', 'começa vazia para este lote: cada ação e cada consulta do Super Admin no painel entra nela');
    },
  },
  {
    flow: '16.14',
    summary: 'O acesso do Super Admin, 3 empresas (a do lote e mais duas) e, na do lote, 3 clientes com festa aceita, para entrar na conta só para olhar e baixar o histórico de uma festa.',
    run: async (lot) => {
      await notePlatform(lot);
      noteEvents(lot, 'aceita', await acceptedEvents(lot));
    },
  },
  {
    flow: '16.15',
    summary: 'O acesso do Super Admin (com o código do app autenticador), 3 operadores "Aguardando inscrição", 3 fichas para digitar no convite e a empresa do lote, cujo dono não pode ser convidado.',
    run: async (lot) => {
      superAdminLogin(lot);
      lot.note('Super Admin', 'login na tabela "Como entrar" do lote');
      for (let i = 1; i <= 3; i++) {
        const operator = seedSuperAdminDirect(`operador.${lot.id}-${i}`);
        lot.note(`Operador aguardando inscrição ${i}`, `Login: ${operator.email} · Senha: ${operator.password} · sem app autenticador: não entra no painel`);
      }
      notePeopleSheets(lot, 'operador novo', 'operador');
      noteCompany(lot);
    },
  },
  {
    flow: '16.18',
    summary: 'O acesso do Super Admin e 3 empresas próprias com o período de teste vencido ontem, para "Expirar testes vencidos" encerrar as três; nenhuma tem fatura atrasada.',
    run: async (lot) => {
      superAdminLogin(lot);
      lot.note('Super Admin', 'login na tabela "Como entrar" do lote');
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
        lot.note(`Empresa com teste vencido ${i}: ${name}`, `teste gratuito terminou ontem · Login do dono: ${owner!.email} · Senha: ${LOT_PASSWORD}`);
      }
    },
  },
];
