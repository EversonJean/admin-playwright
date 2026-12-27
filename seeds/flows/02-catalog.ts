import { apiCreateActivity, apiCreateCollaboratorLevel, apiSetAiFeature } from '../../helpers/api-entities';
import { apiCreateBudget, apiSendBudget } from '../../helpers/api-event-flow';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { acceptedEvents, activities, clients, eventCategories, feature, Named, noteBudgets, noteEvents, partners, products, SeededBudget, SentBudget } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteActivities, noteClients, noteNamed, notePackages, notePartners, notePeopleSheets, notePortalUsers, noteProducts, noteRoleUsers } from '../lib/notes';
import { ACTIVITY_NAMES, dayPlus, randomAddress, VENUES } from '../lib/random';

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
 * texto livre. Cadastro (`lot.once`): o 2.9 e o 6.22 (Etapa 300) dividem as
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
 * Etapa 300 (fluxos 2.3 e 6.22) — o bloco de tempo do repertório: uma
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

/**
 * Etapa 368 (fluxos 2.10 e 2.18) — produto pelo `POST /api/products`, com os
 * campos do custo que o `apiCreateProduct` do e2e não leva (unidade, perda,
 * vida útil, compra de referência e vínculo por rendimento). Cadastro, uma vez
 * por lote e chave: o nome é único na empresa.
 */
function costProduct(lot: Lot, key: string, data: Record<string, unknown> & { name: string }): Promise<Named> {
  return lot.once(`costProduct:${key}`, async () => {
    const res = await lot.api.post('/api/products', {
      data: { category: 'Materiais', unit: 'un', unitCost: 0, wastePercent: 0, isReusable: false, activityProducts: [], ...data },
    });
    await assertOk(res, `criar produto (${key})`);
    const created = await readJson<{ id: string }>(res);
    return { id: created.id, name: data.name };
  });
}

/**
 * Etapa 370 (fluxo 2.11) — atividade ativa pelo `POST /api/activities`, com as
 * "pessoas dedicadas" que o `apiCreateActivity` do e2e não leva. Cadastro, uma
 * vez por lote e chave: o nome é único na empresa.
 */
function partyActivity(
  lot: Lot,
  key: string,
  // Etapa 374 — `priceMode` ausente: o back grava por criança.
  data: { name: string; price: number; priceMode?: 'PerChild' | 'PerParty'; dedicatedPeople: number | null; activityProducts: Array<{ productId: string; qtyPerChild: number; isChecklistOnly: boolean }> },
): Promise<Named> {
  return lot.once(`partyActivity:${key}`, async () => {
    const res = await lot.api.post('/api/activities', {
      data: {
        category: 'Recreação', description: `${data.name} para festas infantis`, durationMinutes: 60,
        minChildren: 5, maxChildren: 40, minAge: 3, maxAge: 12, status: 'Active',
        indoorSuitability: 'NotInformed', minSquareMetersPerChild: null, rainSubstituteActivityIds: [], filledByRepertoire: false,
        ...data,
      },
    });
    await assertOk(res, `criar atividade (${key})`);
    return { id: (await readJson<{ id: string }>(res)).id, name: data.name };
  });
}

/**
 * Etapa 372 (fluxo 2.13) — pacote ativo pelo `POST /api/packages`, com a
 * estratégia e os campos de preço que o `apiCreatePackage` do e2e não leva
 * (ele cria só o calculado). Sem colaboradores incluídos: a sobra na festa
 * padrão não depende dos níveis da equipe. Cadastro, uma vez por lote e chave.
 */
function pricedPackage(lot: Lot, key: string, data: Record<string, unknown> & { name: string; activityIds: string[] }): Promise<Named> {
  return lot.once(`pricedPackage:${key}`, async () => {
    const { activityIds, ...rest } = data;
    const res = await lot.api.post('/api/packages', {
      data: {
        minChildren: 10, maxChildren: 30, includedCollaborators: 0, status: 'Active',
        activities: activityIds.map((activityId) => ({ activityId, quantity: 1 })),
        ...rest,
      },
    });
    await assertOk(res, `criar pacote (${key})`);
    return { id: (await readJson<{ id: string }>(res)).id, name: data.name };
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
    summary: '3 produtos (materiais) cadastrados, as 3 atividades do cadastro, para vincular material à atividade, e um usuário de cada perfil (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteProducts(lot);
      await noteActivities(lot);
      await noteRoleUsers(lot);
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
  {
    flow: '2.10',
    summary: '3 produtos com o custo digitado, 1 produto com custo pela compra (500 folhas por R$ 25,90), 1 produto com uma compra no estoque (custo médio R$ 2,00), 1 reutilizável de R$ 300,00 sem vida útil, 3 fichas de compra para digitar e um usuário de cada perfil.',
    run: async (lot) => {
      await noteProducts(lot);
      const paper = await costProduct(lot, 'paper', { name: `Papel sulfite ${lot.id}`, unit: 'folha', referencePurchasePrice: 25.9, referencePurchaseQuantity: 500 });
      lot.note(`Produto com custo pela compra: ${paper.name}`, 'comprei 500 folhas por R$ 25,90 · custo por unidade R$ 0,0518');
      const balloon = await costProduct(lot, 'stocked', { name: `Bexiga nº 9 ${lot.id}`, unit: 'pacote', unitCost: 5 });
      await assertOk(await lot.api.post('/api/stock/movements', {
        data: { productId: balloon.id, type: 'Purchase', quantity: 10, unitCost: 2, supplierName: 'Fornecedor da massa' },
      }), 'compra no estoque');
      lot.note(`Produto com compra no estoque: ${balloon.name}`, 'custo digitado R$ 5,00 · 10 pacotes comprados a R$ 2,00 (custo médio R$ 2,00)');
      const trampoline = await costProduct(lot, 'reusable', { name: `Cama elástica ${lot.id}`, unitCost: 300, isReusable: true });
      lot.note(`Reutilizável sem vida útil: ${trampoline.name}`, 'custo R$ 300,00 · vida útil em branco');
      [['Cola branca', 'frasco', 12, '47,40'], ['Glitter', 'pote', 20, '35,00'], ['Fita crepe', 'rolo', 6, '27,90']].forEach(([name, unit, qty, price], i) =>
        lot.note(`Ficha ${i + 1} para digitar (produto pela compra)`, `Nome: ${name} ${lot.id}-n${i + 1} · Categoria: Materiais · Unidade: ${unit} · Quantidade comprada: ${qty} · Valor pago: R$ ${price}`),
      );
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '2.11',
    summary: '3 atividades ativas com preço por criança, a segunda com "Massa de modelar" (R$ 8,00, 1 por criança) e a terceira com "Kit de pintura" (R$ 5,00, 1 por criança), "Pincel especial" sem custo cadastrado e a "Piscina de bolinhas" (reutilizável de R$ 300,00 sem vida útil, marcada "Só checklist"); a "Oficina de slime" (R$ 35,00 por criança, "Massa de modelar" e a "Mesa infantil", reutilizável de R$ 200,00 com vida útil de 50 festas, 0,1 por criança, marcada "Só checklist", 1 pessoa dedicada); o "Personagem vivo" (R$ 40,00 por criança, sem material, 1 pessoa dedicada); o nível de equipe "Animador" (R$ 100,00 por evento) e um usuário de cada perfil.',
    run: async (lot) => {
      // Etapa 369 — a segunda atividade tem material completo; a terceira, parcial.
      await noteActivities(lot);
      const [, complete, partial] = await activities(lot);
      const dough = await costProduct(lot, 'priceDough', {
        name: `Massa de modelar ${lot.id}`, unit: 'pote', unitCost: 8,
        activityProducts: [{ activityId: complete!.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Material completo: ${dough.name}`, `R$ 8,00 o pote · 1 por criança em ${complete!.name}`);
      const kit = await costProduct(lot, 'priceKit', {
        name: `Kit de pintura ${lot.id}`, unit: 'kit', unitCost: 5,
        activityProducts: [{ activityId: partial!.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Material com custo: ${kit.name}`, `R$ 5,00 o kit · 1 por criança em ${partial!.name}`);
      const brush = await costProduct(lot, 'priceBrush', {
        name: `Pincel especial ${lot.id}`, unit: 'un',
        activityProducts: [{ activityId: partial!.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Material sem custo: ${brush.name}`, `custo não cadastrado · 1 por criança em ${partial!.name}`);
      // Etapa 370 — festa padrão: desgaste sem vida útil (CE-10), oficina com
      // material e desgaste (CF-04), personagem sem material (CF-05) e o nível
      // que dá valor à pessoa dedicada (CE-09 o inativa).
      const pool = await costProduct(lot, 'priceBallPool', {
        name: `Piscina de bolinhas ${lot.id}`, unitCost: 300, isReusable: true,
        activityProducts: [{ activityId: partial!.id, qtyPerChild: 0.05, isChecklistOnly: true }],
      });
      lot.note(`Reutilizável sem vida útil: ${pool.name}`, `R$ 300,00 · vida útil em branco · 0,05 por criança, marcada "Só checklist", em ${partial!.name}`);
      const table = await costProduct(lot, 'priceTable', { name: `Mesa infantil ${lot.id}`, unitCost: 200, isReusable: true, lifeExpectancyEvents: 50 });
      lot.note(`Reutilizável com vida útil: ${table.name}`, 'R$ 200,00 · vida útil de 50 festas (R$ 4,00 por festa)');
      const workshop = await partyActivity(lot, 'workshop', {
        name: `Oficina de slime ${lot.id}`, price: 35, dedicatedPeople: 1,
        activityProducts: [
          { productId: dough.id, qtyPerChild: 1, isChecklistOnly: false },
          { productId: table.id, qtyPerChild: 0.1, isChecklistOnly: true },
        ],
      });
      lot.note(`Oficina com material e desgaste: ${workshop.name}`, `R$ 35,00 por criança · ${dough.name} 1 por criança · ${table.name} 0,1 por criança, marcada "Só checklist" · 1 pessoa dedicada`);
      const character = await partyActivity(lot, 'character', {
        name: `Personagem vivo ${lot.id}`, price: 40, dedicatedPeople: 1, activityProducts: [],
      });
      lot.note(`Atividade sem material: ${character.name}`, 'R$ 40,00 por criança · sem material · 1 pessoa dedicada');
      await lot.once('priceSupportLevel', () =>
        apiCreateCollaboratorLevel(lot.api, { baseValue: 100, canLead: false, order: 2, name: `Animador ${lot.id}` }));
      lot.note(`Nível da equipe: Animador ${lot.id}`, 'ativo · não lidera · R$ 100,00 por evento');
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '2.12',
    summary: '3 atividades ativas de 60 min para montar o pacote: "Pintura de rosto" (R$ 30,00 por criança, "Kit de maquiagem" de R$ 3,00, 1 por criança), "Slime colorido" (R$ 35,00 por criança, "Pote de slime" de R$ 6,00, 1 por criança, e o "Tapete de atividades", reutilizável de R$ 500,00 com vida útil de 100 festas, 0,1 por criança, marcado "Só checklist") e "Show de mágica" (R$ 40,00 por criança, sem material); os níveis de equipe "Recreador" (lidera, R$ 120,00 por evento, criado com os acessos ao Portal) e "Animador" (não lidera, R$ 100,00 por evento), a festa padrão em 20 crianças (o valor de fábrica) e os acessos ao Portal de 3 recreadores.',
    run: async (lot) => {
      // Etapa 371 — preços e custos fixos para o painel do pacote dar números
      // conferíveis; o reutilizável é "Só checklist" para entrar só no desgaste.
      const makeup = await costProduct(lot, 'packageMakeup', { name: `Kit de maquiagem ${lot.id}`, unit: 'kit', unitCost: 3 });
      const slime = await costProduct(lot, 'packageSlime', { name: `Pote de slime ${lot.id}`, unit: 'pote', unitCost: 6 });
      const mat = await costProduct(lot, 'packageMat', { name: `Tapete de atividades ${lot.id}`, unitCost: 500, isReusable: true, lifeExpectancyEvents: 100 });
      const face = await partyActivity(lot, 'packageFace', {
        name: `Pintura de rosto ${lot.id}`, price: 30, dedicatedPeople: null,
        activityProducts: [{ productId: makeup.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade com material: ${face.name}`, `R$ 30,00 por criança · 60 min · ${makeup.name} (R$ 3,00) 1 por criança`);
      const slimeActivity = await partyActivity(lot, 'packageSlimeActivity', {
        name: `Slime colorido ${lot.id}`, price: 35, dedicatedPeople: null,
        activityProducts: [
          { productId: slime.id, qtyPerChild: 1, isChecklistOnly: false },
          { productId: mat.id, qtyPerChild: 0.1, isChecklistOnly: true },
        ],
      });
      lot.note(`Atividade com material e desgaste: ${slimeActivity.name}`, `R$ 35,00 por criança · 60 min · ${slime.name} (R$ 6,00) 1 por criança · ${mat.name} (R$ 500,00, vida útil de 100 festas, R$ 5,00 por festa) 0,1 por criança, marcado "Só checklist"`);
      const magic = await partyActivity(lot, 'packageMagic', {
        name: `Show de mágica ${lot.id}`, price: 40, dedicatedPeople: null, activityProducts: [],
      });
      lot.note(`Atividade sem material: ${magic.name}`, 'R$ 40,00 por criança · 60 min · sem material');
      await lot.once('priceSupportLevel', () =>
        apiCreateCollaboratorLevel(lot.api, { baseValue: 100, canLead: false, order: 2, name: `Animador ${lot.id}` }));
      lot.note(`Nível da equipe: Animador ${lot.id}`, 'ativo · não lidera · R$ 100,00 por evento');
      // O líder é o "Recreador" (R$ 120,00, lidera) que o collaborators() do
      // notePortalUsers cria; um segundo nível que lidera empataria na ordem e
      // deixaria o líder do custo de equipe na ordem física das linhas.
      await notePortalUsers(lot);
      lot.note(`Nível da equipe: Recreador ${lot.id}`, 'ativo · lidera · R$ 120,00 por evento');
    },
  },
  {
    flow: '2.13',
    summary: '5 atividades ativas de 60 min, sem pessoa dedicada: "Bolhas de sabão" (R$ 25,00 por criança, "Refil de bolha" de R$ 4,00, 1 por criança), "Pintura em tela" (R$ 5,00 por criança, abaixo do piso: "Kit de pintura em tela" de R$ 8,00, 1 por criança) e, sem preço e sem material, "Caça ao tesouro", "Contação de histórias" e "Escultura de balões"; 3 pacotes ativos de 10 a 30 crianças, sem colaboradores incluídos: "Combo bolhas" (fixo, R$ 30,00 por criança, com as bolhas), "Festa fechada" (R$ 900,00 até 20 crianças, R$ 40,00 por criança extra, com as bolhas e a pintura) e "Combo calculado" (10% sobre as bolhas e a pintura); um usuário de cada perfil e os acessos ao Portal de 3 recreadores.',
    run: async (lot) => {
      // Etapa 372 — uma linha por fila da Tabela de preços, com números fixos
      // para o material, a sobra e o piso darem conferíveis; pessoas dedicadas
      // em 0 deixam a sobra na festa padrão completa (sem "parcial").
      const refill = await costProduct(lot, 'tableRefill', { name: `Refil de bolha ${lot.id}`, unit: 'frasco', unitCost: 4 });
      const canvasKit = await costProduct(lot, 'tableCanvasKit', { name: `Kit de pintura em tela ${lot.id}`, unit: 'kit', unitCost: 8 });
      const bubbles = await partyActivity(lot, 'tableBubbles', {
        name: `Bolhas de sabão ${lot.id}`, price: 25, dedicatedPeople: 0,
        activityProducts: [{ productId: refill.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade com preço: ${bubbles.name}`, `R$ 25,00 por criança · ${refill.name} (R$ 4,00) 1 por criança · material R$ 4,00 e sobra R$ 21,00 por criança`);
      const painting = await partyActivity(lot, 'tablePainting', {
        name: `Pintura em tela ${lot.id}`, price: 5, dedicatedPeople: 0,
        activityProducts: [{ productId: canvasKit.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade abaixo do piso: ${painting.name}`, `R$ 5,00 por criança · ${canvasKit.name} (R$ 8,00) 1 por criança · sobra -R$ 3,00 por criança`);
      for (const [key, name] of [['tableHunt', 'Caça ao tesouro'], ['tableStory', 'Contação de histórias'], ['tableBalloon', 'Escultura de balões']] as const) {
        const free = await partyActivity(lot, key, { name: `${name} ${lot.id}`, price: 0, dedicatedPeople: 0, activityProducts: [] });
        lot.note(`Atividade sem preço: ${free.name}`, 'R$ 0,00 por criança · sem material');
      }
      const combo = await pricedPackage(lot, 'tableFixed', {
        name: `Combo bolhas ${lot.id}`, pricingStrategy: 'FixedPerChild', fixedPricePerChild: 30, activityIds: [bubbles.id],
      });
      lot.note(`Pacote fixo por criança: ${combo.name}`, `R$ 30,00 por criança · ${bubbles.name} · 10 a 30 crianças`);
      const flat = await pricedPackage(lot, 'tableFlat', {
        name: `Festa fechada ${lot.id}`, pricingStrategy: 'FixedFlat', flatPrice: 900, flatMaxChildren: 20, extraPerChildAfterFlat: 40,
        activityIds: [bubbles.id, painting.id],
      });
      lot.note(`Pacote de preço fechado: ${flat.name}`, `R$ 900,00 até 20 crianças (vitrine R$ 45,00 por criança) · R$ 40,00 por criança extra · ${bubbles.name} e ${painting.name}`);
      const calculated = await pricedPackage(lot, 'tableCalculated', {
        name: `Combo calculado ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [bubbles.id, painting.id],
      });
      lot.note(`Pacote calculado: ${calculated.name}`, `10% de desconto sobre ${bubbles.name} e ${painting.name} (vitrine R$ 27,00 por criança)`);
      await noteRoleUsers(lot);
      // O recreador do Portal não abre a tabela (CE-01, CE-07).
      await notePortalUsers(lot);
    },
  },
  {
    flow: '2.14',
    summary: '5 atividades ativas de 60 min, sem material: "Ateliê de slime" (R$ 30,00 por criança, com acordo de parceiro a R$ 25,00 por criança), "Maquiagem infantil" (R$ 20,00), "Show de espuma" (R$ 27,00), "Mini olimpíada" (sem preço) e "Show de gala" (R$ 95.000.000,00, para o limite do reajuste); 2 pacotes ativos de 10 a 30 crianças: "Combo festa" (10% sobre o slime e a maquiagem) e "Pacote espuma" (fixo, R$ 36,00 por criança); 1 parceiro com o acordo; 3 orçamentos só com pacote: um rascunho com o "Combo festa" e 10 crianças, um enviado com o "Combo festa" e 12 crianças e um enviado com o "Pacote espuma" e 13 crianças (com o link do cliente); um usuário de cada perfil e os acessos ao Portal de 3 recreadores.',
    run: async (lot) => {
      // Etapa 373 — preços fixos para a prévia do reajuste dar números
      // conferíveis (+10% ao R$ 0,50: 30 -> 33, 20 -> 22, 27 -> 29,50). Os
      // orçamentos levam só o pacote (`activityIds: []`): a linha avulsa congela
      // o preço na gravação. Os enviados nascem depois da etapa, com o total do
      // pacote congelado; o rascunho segue o catálogo.
      const slime = await partyActivity(lot, 'adjustSlime', { name: `Ateliê de slime ${lot.id}`, price: 30, dedicatedPeople: 0, activityProducts: [] });
      const face = await partyActivity(lot, 'adjustFace', { name: `Maquiagem infantil ${lot.id}`, price: 20, dedicatedPeople: 0, activityProducts: [] });
      const bubbles = await partyActivity(lot, 'adjustBubbles', { name: `Show de espuma ${lot.id}`, price: 27, dedicatedPeople: 0, activityProducts: [] });
      const free = await partyActivity(lot, 'adjustFree', { name: `Mini olimpíada ${lot.id}`, price: 0, dedicatedPeople: 0, activityProducts: [] });
      const gala = await partyActivity(lot, 'adjustGala', { name: `Show de gala ${lot.id}`, price: 95_000_000, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade com acordo de parceiro: ${slime.name}`, 'R$ 30,00 por criança · sem material · no "Combo festa"');
      lot.note(`Atividade: ${face.name}`, 'R$ 20,00 por criança · sem material · no "Combo festa"');
      lot.note(`Atividade: ${bubbles.name}`, 'R$ 27,00 por criança · sem material · no "Pacote espuma"');
      lot.note(`Atividade sem preço: ${free.name}`, 'R$ 0,00 por criança · sem material');
      lot.note(`Atividade perto do limite: ${gala.name}`, 'R$ 95.000.000,00 por criança · +10% passaria de R$ 99.999.999,99');
      const calculated = await pricedPackage(lot, 'adjustCalculated', {
        name: `Combo festa ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [slime.id, face.id],
      });
      lot.note(`Pacote calculado: ${calculated.name}`, `10% de desconto sobre ${slime.name} e ${face.name} (R$ 45,00 por criança)`);
      const fixed = await pricedPackage(lot, 'adjustFixed', {
        name: `Pacote espuma ${lot.id}`, pricingStrategy: 'FixedPerChild', fixedPricePerChild: 36, activityIds: [bubbles.id],
      });
      lot.note(`Pacote fixo por criança: ${fixed.name}`, `R$ 36,00 por criança · ${bubbles.name}`);
      const [partner] = await partners(lot);
      const agreement = await lot.api.post(`/api/partners/${partner!.id}/price-agreements`, {
        data: { targetKind: 'Activity', targetId: slime.id, mode: 'PerChild', price: 25, isActive: true },
      });
      await assertOk(agreement, 'criar acordo de parceiro');
      lot.note(`Parceiro com acordo: ${partner!.name}`, `${slime.name} a R$ 25,00 por criança (ativo)`);
      const cs = await clients(lot);
      const venues = lot.rng.take(VENUES, 3);
      const plan = [
        { pkg: calculated, children: 10, send: false },
        { pkg: calculated, children: 12, send: true },
        { pkg: fixed, children: 13, send: true },
      ];
      const drafts: SeededBudget[] = [];
      const sent: SentBudget[] = [];
      for (let i = 0; i < plan.length; i++) {
        const { pkg, children, send } = plan[i]!;
        const eventDate = dayPlus(30 + i * 7);
        const created = await apiCreateBudget(lot.api, {
          clientId: cs[i]!.id, activityIds: [], packageId: pkg.id, eventDate, childrenCount: children, eventLocation: venues[i]!,
        });
        const base = { id: created.id, clientName: cs[i]!.name, eventDate, venue: venues[i]!, activityName: `pacote ${pkg.name}, ${children} crianças` };
        if (send) sent.push({ ...base, publicUrl: (await apiSendBudget(lot.api, created.id)).publicUrl });
        else drafts.push(base);
      }
      noteBudgets(lot, 'rascunho', drafts);
      noteBudgets(lot, 'enviado', sent);
      await noteRoleUsers(lot);
      // O recreador do Portal não abre "Reajustes feitos" (CE-09).
      await notePortalUsers(lot);
    },
  },
  {
    flow: '2.15',
    summary: '3 atividades ativas de 60 min, sem pessoa dedicada: "Mágico de palco" (por festa, R$ 390,00, sem material), "Oficina de pulseiras" (R$ 20,00 por criança, "Contas coloridas" de R$ 2,00, 1 por criança) e "Pintura artística" (R$ 30,00 por criança, sem material, dentro do pacote calculado "Combo pintura", 10% de desconto); 3 festas aceitas de 20 crianças com o mágico e a oficina; 1 ficha de atividade por festa para digitar; os 3 clientes do cadastro e um usuário de cada perfil.',
    run: async (lot) => {
      // Etapa 374 — valores fixos para a conta dar conferível: 20 crianças =
      // R$ 390,00 + R$ 400,00; 40 crianças = R$ 390,00 + R$ 800,00.
      const beads = await costProduct(lot, 'perPartyBeads', { name: `Contas coloridas ${lot.id}`, unit: 'pacote', unitCost: 2 });
      const magician = await partyActivity(lot, 'perPartyMagician', {
        name: `Mágico de palco ${lot.id}`, price: 390, priceMode: 'PerParty', dedicatedPeople: 0, activityProducts: [],
      });
      lot.note(`Atividade por festa: ${magician.name}`, 'Por festa (valor fixo) · R$ 390,00 · sem material');
      const bracelets = await partyActivity(lot, 'perPartyBracelets', {
        name: `Oficina de pulseiras ${lot.id}`, price: 20, dedicatedPeople: 0,
        activityProducts: [{ productId: beads.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade por criança: ${bracelets.name}`, `Por criança · R$ 20,00 · ${beads.name} (R$ 2,00) 1 por criança`);
      const painting = await partyActivity(lot, 'perPartyPainting', {
        name: `Pintura artística ${lot.id}`, price: 30, dedicatedPeople: 0, activityProducts: [],
      });
      lot.note(`Atividade em pacote calculado: ${painting.name}`, 'Por criança · R$ 30,00 · sem material');
      const combo = await pricedPackage(lot, 'perPartyCombo', {
        name: `Combo pintura ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [painting.id],
      });
      lot.note(`Pacote calculado: ${combo.name}`, `10% de desconto sobre ${painting.name}`);
      lot.note('Ficha para digitar (atividade por festa)', `Nome: Princesa encantada ${lot.id} · Como cobrar: Por festa (valor fixo) · Preço da festa: R$ 390,00 · Duração: 60 min · Idade: 3 a 12 anos · Crianças: 5 a 40`);
      const cs = await clients(lot);
      const venues = lot.rng.take(VENUES, 3);
      for (let i = 0; i < 3; i++) {
        const eventDate = lot.freeDay(dayPlus(30 + i * 7));
        const accepted = await setupAcceptedEvent(lot.api, {
          clientId: cs[i]!.id,
          activityIds: [magician.id, bracelets.id],
          budget: { eventDate, childrenCount: 20, eventLocation: venues[i]! },
        });
        lot.note(`Festa ${i + 1} (aceita)`, `${cs[i]!.name} · ${eventDate} · ${venues[i]!} · 20 crianças · ${magician.name} e ${bracelets.name} · /app/events/${accepted.eventId}`);
      }
      await noteClients(lot);
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '2.16',
    summary: 'O add-on de IA e o recurso "Ler a tabela de preços com IA" ligados na Central de IA; 3 atividades ativas de 60 min, sem material: "Pula-pula gigante" (R$ 25,00 por criança), "Show de bolhas" (por festa, R$ 350,00) e "Oficina de cupcake" (R$ 30,00 por criança); 2 pacotes ativos de 10 a 30 crianças: "Oficina de cupcake" (fixo, R$ 45,00 por criança, o mesmo nome da atividade) e "Combo alegria" (calculado, 10% sobre o pula-pula e a oficina); a tabela de exemplo para colar, com os nomes do lote; um usuário de cada perfil.',
    run: async (lot) => {
      // Etapa 375 — uma linha por caso da prévia: casa por criança, casa por
      // festa, nome ambíguo (atividade e pacote com o mesmo nome), pacote
      // calculado (não aplicável) e um nome que não existe. Os preços de hoje
      // (25, 350, 30, 45) e os da tabela (28/30, 380/400, 33) nunca coincidem.
      await feature(lot, 'feature_ai');
      await lot.once('aiPriceTableCard', () => apiSetAiFeature(lot.api, 'ai_price_table', true));
      lot.note('Ler a tabela de preços com IA', 'add-on de IA ligado e o recurso "Ler a tabela de preços com IA" ligado na Central de IA');
      const jump = await partyActivity(lot, 'readingJump', { name: `Pula-pula gigante ${lot.id}`, price: 25, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade por criança: ${jump.name}`, 'R$ 25,00 por criança · sem material');
      const bubbles = await partyActivity(lot, 'readingBubbles', {
        name: `Show de bolhas ${lot.id}`, price: 350, priceMode: 'PerParty', dedicatedPeople: 0, activityProducts: [],
      });
      lot.note(`Atividade por festa: ${bubbles.name}`, 'Por festa (valor fixo) · R$ 350,00 · sem material');
      const cupcake = await partyActivity(lot, 'readingCupcake', { name: `Oficina de cupcake ${lot.id}`, price: 30, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade com nome ambíguo: ${cupcake.name}`, 'R$ 30,00 por criança · sem material · existe também um pacote com o mesmo nome');
      const cupcakePackage = await pricedPackage(lot, 'readingCupcakePackage', {
        name: `Oficina de cupcake ${lot.id}`, pricingStrategy: 'FixedPerChild', fixedPricePerChild: 45, activityIds: [cupcake.id],
      });
      lot.note(`Pacote com nome ambíguo: ${cupcakePackage.name}`, `fixo, R$ 45,00 por criança · ${cupcake.name} · o mesmo nome da atividade`);
      const combo = await pricedPackage(lot, 'readingCombo', {
        name: `Combo alegria ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [jump.id, cupcake.id],
      });
      lot.note(`Pacote calculado: ${combo.name}`, `10% de desconto sobre ${jump.name} e ${cupcake.name}`);
      lot.note('Tabela para colar (CF-02)', [
        `${jump.name} - R$ 30,00 por criança`,
        `${bubbles.name} - R$ 400,00 por festa`,
        `${cupcake.name} - R$ 33,00 por criança`,
        `${combo.name} - R$ 40,00 por criança`,
        'Algodão-doce - R$ 12,00 por criança',
      ].join(' / '));
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '2.17',
    summary: 'O add-on de IA e o recurso "Montar a lista de materiais com IA" ligados na Central de IA; 3 atividades ativas de 60 min, sem material: "Oficina de slime", "Pintura de camisetas" e "Oficina de massinha"; 4 produtos ativos, sem custo informado: "Ativador de slime" e "Corante alimentício" (consumíveis, frasco), "Bacia plástica" (reutilizável) e "Bacia descartável" (consumível), os dois últimos de nome parecido; um usuário de cada perfil.',
    run: async (lot) => {
      // Etapa 376 — o casamento da sugestão é pelo nome exato normalizado: os
      // produtos ficam sem o código do lote (a empresa é nova a cada lote) e
      // fora do `PRODUCT_NAMES` do `products(lot)`, para não dar 409 quando a
      // carga junta outro fluxo. As duas bacias dão o caminho "parecidos" com
      // um reutilizável e um consumível.
      await feature(lot, 'feature_ai');
      await lot.once('aiMaterialListCard', () => apiSetAiFeature(lot.api, 'ai_material_list', true));
      lot.note('Montar a lista de materiais com IA', 'add-on de IA ligado e o recurso "Montar a lista de materiais com IA" ligado na Central de IA');
      for (const [key, name] of [['slime', 'Oficina de slime'], ['shirts', 'Pintura de camisetas'], ['clay', 'Oficina de massinha']] as const) {
        const activity = await partyActivity(lot, `aiMaterials:${key}`, { name: `${name} ${lot.id}`, price: 30, dedicatedPeople: null, activityProducts: [] });
        lot.note(`Atividade sem material: ${activity.name}`, 'R$ 30,00 por criança · 60 min · "Produtos utilizados" vazio');
      }
      const activator = await costProduct(lot, 'aiMaterialsActivator', { name: 'Ativador de slime', unit: 'frasco' });
      lot.note(`Produto consumível: ${activator.name}`, 'frasco · custo não informado');
      const dye = await costProduct(lot, 'aiMaterialsDye', { name: 'Corante alimentício', unit: 'frasco' });
      lot.note(`Produto consumível: ${dye.name}`, 'frasco · custo não informado');
      const bowl = await costProduct(lot, 'aiMaterialsBowl', { name: 'Bacia plástica', isReusable: true });
      lot.note(`Produto reutilizável: ${bowl.name}`, 'un · nome parecido com a bacia descartável');
      const cup = await costProduct(lot, 'aiMaterialsDisposableBowl', { name: 'Bacia descartável' });
      lot.note(`Produto consumível: ${cup.name}`, 'un · custo não informado · nome parecido com a bacia plástica');
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '2.18',
    summary: '3 atividades ativas, 1 pote de tinta de R$ 30,00 sem perda já vinculado a uma delas como "1 pote rende 60 crianças", 1 pote de tinta de R$ 30,00 com perda de 15% e 1 pote de glitter de R$ 18,00 sem vínculo, e um usuário de cada perfil.',
    run: async (lot) => {
      await noteActivities(lot);
      const [linked] = await activities(lot);
      const paint = await costProduct(lot, 'yieldPaint', {
        name: `Tinta facial ${lot.id}`, unit: 'pote', unitCost: 30,
        activityProducts: [{ activityId: linked!.id, qtyPerChild: 0, isChecklistOnly: false, childrenPerUnit: 60 }],
      });
      lot.note(`Material que rende: ${paint.name}`, `R$ 30,00 o pote · sem perda · vinculado a ${linked!.name} como "1 pote rende 60 crianças"`);
      const lossy = await costProduct(lot, 'yieldLossy', { name: `Tinta guache ${lot.id}`, unit: 'pote', unitCost: 30, wastePercent: 15 });
      lot.note(`Material com perda: ${lossy.name}`, 'R$ 30,00 o pote · perda esperada 15% · sem vínculo');
      const glitter = await costProduct(lot, 'yieldGlitter', { name: `Glitter ${lot.id}`, unit: 'pote', unitCost: 18 });
      lot.note(`Material sem vínculo: ${glitter.name}`, 'R$ 18,00 o pote · sem perda · sem vínculo');
      await noteRoleUsers(lot);
    },
  },
  {
    flow: '2.19',
    summary: 'A empresa do lote com os 12 tipos de pedido do sistema, todos ativos e sem alteração; 3 fichas de tipo novo para digitar (nome, categoria e opções); 3 atividades ativas e 3 categorias de evento para ligar a um tipo; um usuário de cada perfil.',
    run: async (lot) => {
      // Etapa 532 — os 12 tipos nascem com a empresa: a carga só os anota.
      const res = await lot.api.get('/api/client-request-types');
      await assertOk(res, 'GET tipos de pedido (massa 2.19)');
      const types = await readJson<{ name: string; options: string[] }[]>(res);
      types.forEach((t, i) => lot.note(`Tipo do sistema ${i + 1}: ${t.name}`, t.options.length > 0 ? `ativo · ${t.options.join(' · ')}` : 'ativo · sem opções'));
      lot.note('Ficha 1 para digitar (tipo novo)', 'Categoria: Outro · Nome: Música · Opções: Infantil, Pop');
      lot.note('Ficha 2 para digitar (tipo novo)', 'Categoria: Conduta · Nome: Volume do som · Opções: Baixo, Normal');
      lot.note('Ficha 3 para digitar (tipo novo)', 'Categoria: Vestimenta · Nome: Acessório da equipe · sem opções');
      // Etapa 540 — a "Atividade relacionada" do tipo (CF-05, CE-10).
      await noteActivities(lot);
      // Etapa 541 — "Sugerir nas categorias" (CF-06, CE-11).
      noteNamed(lot, 'Categoria de evento', await eventCategories(lot), () => 'ativa, sem tipo de pedido ligado');
      await noteRoleUsers(lot);
    },
  },
];
