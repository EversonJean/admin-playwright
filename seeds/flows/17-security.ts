import { apiSetCompanyLogo } from '../../helpers/api-entities';
import { pngBytes } from '../../helpers/binary-files';
import { seedSuperAdminDirect } from '../../helpers/db-helper';
import {
  acceptedEvents,
  extraCompanies,
  feature,
  formLinks,
  noteBudgets,
  noteEvents,
  publicEvents,
  sentBudgets,
  superAdminLogin,
  whatsappChannel,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteClients, noteCompany, notePeopleSheets, noteRoleUsers } from '../lib/notes';
import { brDate } from '../lib/random';

/** O dono e três usuários internos, todos com login e senha conhecidos e sem verificação em duas etapas. */
async function noteLogins(lot: Lot): Promise<void> {
  noteCompany(lot);
  await noteRoleUsers(lot);
}

/**
 * Etapa 339 (ISO-B): o acesso do Super Admin (com o código do app), três Super
 * Admins ainda sem código (não entram: Etapa 342) e as contas da
 * empresa do lote, para tentar no login do painel e ver a recusa.
 */
async function notePanelAccess(lot: Lot): Promise<void> {
  superAdminLogin(lot);
  lot.note('Super Admin com código', 'login na tabela "Como entrar" do lote');
  for (let i = 1; i <= 3; i++) {
    const sa = seedSuperAdminDirect(`sa-sem-codigo.${lot.id}-${i}`);
    lot.note(`Super Admin sem código ${i}`, `Login: ${sa.email} · Senha: ${sa.password} · sem app autenticador: a entrada é recusada`);
  }
  await noteLogins(lot);
}

async function noteWhatsapp(lot: Lot): Promise<void> {
  lot.note('Canal de WhatsApp da empresa', `conectado · identificador do número: ${await whatsappChannel(lot)}`);
  await noteClients(lot);
}

export const securitySeeds: FlowSeed[] = [
  {
    flow: '17.1',
    summary: 'O dono e 3 usuários internos com login e senha conhecidos, todos ainda sem verificação em duas etapas, para ativar, usar e desativar.',
    run: noteLogins,
  },
  {
    flow: '17.2',
    summary: 'O dono e 3 usuários internos com login e senha conhecidos, para entrar por navegadores diferentes e marcar ou revogar dispositivo confiável.',
    run: noteLogins,
  },
  {
    flow: '17.3',
    summary: 'O dono e 3 usuários internos com senha conhecida, para as ações que pedem a senha de novo (confirmação extra), e 3 orçamentos enviados, para abrir o PDF várias vezes e passar do limite de downloads da hora.',
    run: async (lot) => {
      await noteLogins(lot);
      noteBudgets(lot, 'enviado', await sentBudgets(lot));
    },
  },
  {
    flow: '17.4',
    summary: 'O dono e 3 usuários internos com login e senha conhecidos, para provocar tentativas de acesso suspeitas (senha errada repetida, outro navegador).',
    run: noteLogins,
  },
  {
    flow: '17.5',
    summary: 'O dono e 3 usuários internos com login e senha conhecidos, para abrir, expirar e encerrar sessões, e o acesso do Super Admin, para ver a recusa dele no login das empresas.',
    run: async (lot) => {
      await noteLogins(lot);
      superAdminLogin(lot);
      lot.note('Super Admin', 'login na tabela "Como entrar" do lote; no app das empresas recebe "Email ou senha inválidos." (CE-01)');
    },
  },
  {
    flow: '17.6',
    summary: '3 links públicos de orçamento, 3 links de formulário pós-aceite e 3 links de venda de ingresso, todos válidos, para abrir sem login e alterar o endereço.',
    run: async (lot) => {
      noteBudgets(lot, 'enviado', await sentBudgets(lot));
      const events = await acceptedEvents(lot, 50);
      const links = await formLinks(lot, events);
      noteEvents(lot, 'aceita', events, (_, i) => `link do formulário: ${links[i]}`);
      (await publicEvents(lot)).forEach((e, i) => lot.note(`Evento público ${i + 1}: ${e.title}`, `${brDate(e.eventDate)} · link de venda: ${e.saleUrl}`));
    },
  },
  {
    flow: '17.7',
    summary: '3 clientes pessoa física com CPF, e-mail e celular gravados, para conferir que o dado aparece certo na tela e protegido fora dela.',
    run: noteClients,
  },
  {
    flow: '17.8',
    summary: '3 clientes cadastrados e 3 fichas de cliente para digitar, usadas para testar textos longos demais e campos acima do limite.',
    run: async (lot) => {
      await noteClients(lot);
      notePeopleSheets(lot, 'cliente novo', 'limite');
    },
  },
  {
    flow: '17.9',
    summary: '3 clientes cadastrados e 3 fichas de cliente para digitar com caracteres especiais no nome, para conferir que a tela mostra o texto sem executá-lo.',
    run: async (lot) => {
      await noteClients(lot);
      notePeopleSheets(lot, 'cliente novo', 'especial', () => 'acrescente ao nome: <b>teste</b> & "aspas"');
    },
  },
  {
    flow: '17.10',
    summary: '3 clientes com celular e o canal de WhatsApp da empresa conectado (número de teste), para conferir a posse do número e o limite diário de envios.',
    run: noteWhatsapp,
  },
  {
    flow: '17.11',
    summary: '3 clientes com celular, o canal de WhatsApp da empresa do lote conectado e 2 outras empresas sem canal, para conferir que cada empresa só usa o próprio número.',
    run: async (lot) => {
      await noteWhatsapp(lot);
      (await extraCompanies(lot)).forEach((c, i) => lot.note(`Outra empresa ${i + 1}: ${c.name}`, `Login do dono: ${c.email} · Senha: ${c.password}`));
    },
  },
  {
    flow: '17.12',
    summary: 'A empresa do lote com o add-on de IA ligado e 3 clientes cadastrados, para usar as funções de IA e conferir provedor e custo (na stack de e2e a resposta vem do simulador de IA).',
    run: async (lot) => {
      await feature(lot, 'feature_ai');
      noteCompany(lot);
      await noteClients(lot);
    },
  },
  {
    flow: '17.13',
    summary: '3 clientes pessoa física com CPF, e-mail e celular (os titulares) e 3 festas aceitas em nome deles, para atender pedidos de dados pessoais por titular.',
    run: async (lot) => {
      await noteClients(lot);
      noteEvents(lot, 'aceita', await acceptedEvents(lot));
    },
  },
  {
    flow: '17.16',
    summary: 'O acesso do Super Admin com o código do app, 3 Super Admins ainda sem o código cadastrado e o dono e 3 usuários internos da empresa do lote, para entrar no painel e ver a recusa de quem não concluiu a inscrição e de cada conta na porta errada.',
    run: notePanelAccess,
  },
  {
    flow: '17.17',
    summary: 'O acesso do Super Admin com o código do app, o dono e 3 usuários internos da empresa do lote e 2 outras empresas com login do dono, para encerrar as sessões de uma empresa e ver as outras seguirem conectadas.',
    run: async (lot) => {
      superAdminLogin(lot);
      lot.note('Super Admin com código', 'login na tabela "Como entrar" do lote; abre o painel em "Eventos de segurança" e na ficha das empresas');
      await noteLogins(lot);
      (await extraCompanies(lot)).forEach((c, i) => lot.note(`Outra empresa ${i + 1}: ${c.name}`, `Login do dono: ${c.email} · Senha: ${c.password} · deve continuar conectada quando só a empresa do lote tiver as sessões encerradas`));
    },
  },
  {
    flow: '17.18',
    summary: 'A empresa do lote com um logo carregado e 2 outras empresas sem logo, com login do dono, para ver o logo na barra lateral e conferir que outra empresa nunca o recebe.',
    // Etapa 360 (PF-N1) — o logo vem pela rota própria (CF-01, CE-01, CE-02).
    run: async (lot) => {
      await apiSetCompanyLogo(lot.api, pngBytes({ width: 32, height: 16 }));
      noteCompany(lot);
      lot.note('Logo da empresa do lote', 'imagem pequena (32 x 16) carregada em Configurações → Empresa; aparece no topo da barra lateral');
      (await extraCompanies(lot)).forEach((c, i) => lot.note(`Outra empresa ${i + 1}: ${c.name}`, `Login do dono: ${c.email} · Senha: ${c.password} · sem logo: a barra lateral mostra o ícone padrão`));
    },
  },
];
