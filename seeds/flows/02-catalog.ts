import { apiCreateActivity } from '../../helpers/api-entities';
import { assertOk, readJson } from '../../helpers/response';
import { acceptedEvents, eventCategories, Named, noteEvents, products } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteActivities, noteClients, noteNamed, notePackages, notePartners, notePeopleSheets, noteProducts, noteRoleUsers } from '../lib/notes';
import { ACTIVITY_NAMES, randomAddress } from '../lib/random';

/**
 * Etapa 299 (fluxo 2.9) — brincadeiras do banco, na forma do `SaveGameDto`.
 * O primeiro material de cada uma é um produto do lote; o segundo, texto livre.
 */
const GAME_SHEETS = [
  { name: 'Batata quente', rules: 'A bola passa de mão em mão enquanto a música toca; quem está com ela quando a música para sai da roda.', minAge: 3, maxAge: 8, durationMinutes: 10, indoorSuitability: 'Indoor', energy: 'Moderate', freeText: 'Caixinha de som' },
  { name: 'Estátua', rules: 'Todos dançam e, quando a música para, ficam imóveis; quem se mexe sai.', minAge: 3, maxAge: 10, durationMinutes: 10, indoorSuitability: 'Indoor', energy: 'Agitated', freeText: 'Lista de músicas' },
  { name: 'Caça ao tesouro', rules: 'As crianças seguem pistas escondidas pelo espaço até achar o baú.', minAge: 5, maxAge: 12, durationMinutes: 25, indoorSuitability: 'OutdoorOnly', energy: 'Agitated', freeText: 'Mapa desenhado' },
  { name: 'Telefone sem fio', rules: 'A frase passa de ouvido em ouvido; o último fala em voz alta.', minAge: 5, maxAge: 12, durationMinutes: 10, indoorSuitability: 'Indoor', energy: 'Calm', freeText: 'Cartões com frases' },
  { name: 'Corrida do saco', rules: 'Cada criança pula dentro de um saco até a linha de chegada.', minAge: 4, maxAge: 10, durationMinutes: 15, indoorSuitability: 'IndoorAdapted', energy: 'Agitated', freeText: 'Fita para a linha de chegada' },
] as const;

/** Uma brincadeira do banco criada pela massa, com o que o relatório do lote mostra. */
export interface SeededGame extends Named {
  durationMinutes: number;
  detail: string;
}

/**
 * Três brincadeiras ativas, cada uma com um produto do lote e um material em
 * texto livre. Cadastro (`lot.once`): o 2.9 e o 6.12 (Etapa 300) dividem as
 * mesmas, porque o nome é único na empresa e a segunda carga daria 409.
 */
export function games(lot: Lot): Promise<SeededGame[]> {
  return lot.once('games', async () => {
    const catalog = await products(lot);
    const sheets = lot.rng.take(GAME_SHEETS, 3);
    const out: SeededGame[] = [];
    for (let i = 0; i < sheets.length; i++) {
      const sheet = sheets[i]!;
      const product = catalog[i % catalog.length]!;
      const res = await lot.api.post('/api/repertoire/games', {
        data: {
          name: sheet.name,
          rules: sheet.rules,
          minAge: sheet.minAge,
          maxAge: sheet.maxAge,
          minChildren: 4,
          maxChildren: 20,
          durationMinutes: sheet.durationMinutes,
          indoorSuitability: sheet.indoorSuitability,
          energy: sheet.energy,
          materials: [
            { productId: product.id, title: product.name, quantityMode: 'PerChild', quantity: 1, unit: 'un' },
            { productId: null, title: sheet.freeText, quantityMode: 'Reusable', quantity: null, unit: null },
          ],
        },
      });
      await assertOk(res, 'criar brincadeira');
      const game = await readJson<{ id: string; name: string }>(res);
      out.push({
        id: game.id,
        name: game.name,
        durationMinutes: sheet.durationMinutes,
        detail: `ativa · ${sheet.minAge} a ${sheet.maxAge} anos · ${sheet.durationMinutes} min · materiais: ${product.name} (por criança) e ${sheet.freeText} (reutilizável)`,
      });
    }
    return out;
  });
}

export async function noteGames(lot: Lot): Promise<void> {
  (await games(lot)).forEach((g, i) => lot.note(`Brincadeira ${i + 1}: ${g.name}`, g.detail));
}

/**
 * Etapa 300 (fluxos 2.3 e 6.12) — o bloco de tempo do repertório: uma
 * atividade de 40 min marcada "Preenchida pelo repertório da equipe".
 * Cadastro, uma vez por lote. Nasce `Active`: o POST cria `Draft` por padrão,
 * e o bloco só conta (modelo, inclusão, Portal) quando é atividade ativa
 * marcada, como no `helpers/repertoire.ts` do e2e.
 */
export function repertoireSlot(lot: Lot): Promise<Named> {
  return lot.once('repertoireSlot', async () => {
    const name = `Brincadeiras dirigidas ${lot.id}`;
    const created = await apiCreateActivity(lot.api, {
      name,
      durationMinutes: 40,
      status: 'Active',
      filledByRepertoire: true,
      description: 'Bloco de tempo preenchido pelas brincadeiras do repertório da festa',
    });
    return { id: created.id, name };
  });
}

export const catalogSeeds: FlowSeed[] = [
  {
    flow: '2.1',
    summary: '3 atividades cadastradas e ativas, com preço por criança, e 3 nomes de atividade livres para cadastrar.',
    run: async (lot) => {
      await noteActivities(lot);
      lot.rng.take(ACTIVITY_NAMES, 3).forEach((name, i) =>
        lot.note(`Ficha ${i + 1} para digitar (atividade nova)`, `Nome: ${name} ${lot.id}-n${i + 1} · Preço por criança: R$ ${lot.rng.int(3, 9) * 10},00 · Duração: 60 min · Idade: 3 a 12 anos`),
      );
    },
  },
  {
    flow: '2.2',
    summary: '3 pacotes ativos, cada um com duas atividades, e as 3 atividades do cadastro para montar pacote novo.',
    run: async (lot) => {
      await notePackages(lot);
      await noteActivities(lot);
    },
  },
  {
    flow: '2.3',
    summary: '3 tipos de evento cadastrados no grupo Festa, além dos que a empresa nova já traz, e, para o modelo de repertório, 3 brincadeiras ativas no banco e a atividade "Brincadeiras dirigidas" (40 min) marcada como bloco do repertório.',
    run: async (lot) => {
      noteNamed(lot, 'Tipo de evento', await eventCategories(lot), () => 'grupo Festa');
      await noteGames(lot);
      const slot = await repertoireSlot(lot);
      lot.note(`Bloco do repertório: ${slot.name}`, 'atividade ativa de 40 min marcada "Preenchida pelo repertório da equipe"');
    },
  },
  {
    flow: '2.4',
    summary: '3 produtos (materiais) cadastrados e as 3 atividades do cadastro, para vincular material à atividade.',
    run: async (lot) => {
      await noteProducts(lot);
      await noteActivities(lot);
    },
  },
  {
    flow: '2.5',
    summary: '3 clientes pessoa física cadastrados (nome, e-mail, celular e CPF) e 3 fichas de cliente novo para digitar.',
    run: async (lot) => {
      await noteClients(lot);
      notePeopleSheets(lot, 'cliente novo', 'novo');
    },
  },
  {
    flow: '2.6',
    summary: '3 clientes cadastrados com endereço em Curitiba e 3 endereços diferentes para digitar.',
    run: async (lot) => {
      await noteClients(lot);
      for (let i = 1; i <= 3; i++) {
        const a = randomAddress(lot.rng);
        lot.note(`Ficha ${i} para digitar (endereço)`, `${a.street}, ${a.number} · ${a.neighborhood} · Curitiba/PR · CEP 80010-100`);
      }
    },
  },
  {
    flow: '2.7',
    summary: '3 tipos de evento cadastrados e 3 festas aceitas, para configurar os campos do formulário e ver o efeito na festa.',
    run: async (lot) => {
      noteNamed(lot, 'Tipo de evento', await eventCategories(lot), () => 'grupo Festa');
      noteEvents(lot, 'aceita', await acceptedEvents(lot));
    },
  },
  {
    flow: '2.8',
    summary: '3 parceiros cadastrados (pessoa jurídica com CNPJ válido, categoria Buffet) e 3 clientes comuns, para a venda em nome do parceiro.',
    run: async (lot) => {
      await notePartners(lot);
      await noteClients(lot);
    },
  },
  {
    flow: '2.9',
    summary: '3 brincadeiras ativas no banco, cada uma com um produto e um material em texto livre, os 3 produtos do cadastro, 3 atividades ativas sem a marca de bloco do repertório e um usuário de cada perfil (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteGames(lot);
      await noteProducts(lot);
      await noteActivities(lot);
      await noteRoleUsers(lot);
      lot.note('Ficha para digitar (brincadeira nova)', `Nome: Dança das cadeiras ${lot.id} · Idade: 4 a 10 anos · Duração: 15 min · Local fechado · Energia: Agitada · Materiais: um produto do lote (por criança, 1 un) e "Cadeiras" (reutilizável)`);
    },
  },
];
