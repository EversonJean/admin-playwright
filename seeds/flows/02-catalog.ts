import { apiCreateActivity, apiCreateClient, apiCreateCollaboratorLevel, apiCreateEventCategory, apiCreatePackage, apiCreateProduct, apiSetAiFeature } from '../../helpers/api-entities';
import { apiCreateBudget, apiSendBudget } from '../../helpers/api-event-flow';
import { disableFeatureFlagDirect } from '../../helpers/db-helper';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { assertOk, readJson } from '../../helpers/response';
import { apiCreateActiveContractTemplate, setupAcceptedEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  activities,
  clients,
  companyAccounts,
  contractTemplateName,
  eventCategories,
  extraCompanyApi,
  feature,
  Named,
  noteBudgets,
  noteEvents,
  ownClient,
  packages,
  partners,
  personSheet,
  products,
  SeededBudget,
  SentBudget,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, noter, NotesFor } from '../lib/lot';
import {
  noteAccounts,
  noteActivities,
  noteClients,
  noteNamed,
  noteOtherCompany,
  notePackages,
  notePartners,
  notePeopleSheets,
  notePortalUsers,
  noteProducts,
  noteRoleUsers,
} from '../lib/notes';
import { ACTIVITY_NAMES, dayPlus, Person, randomAddress, randomCnpj, randomMobile, randomPeople, VENUES } from '../lib/random';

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
type GameMaterial = { productId: string | null; title: string; quantityMode: 'PerChild' | 'Reusable'; quantity: number | null; unit: string | null };

/** `POST /api/repertoire/games` com a ficha dada (nome único na empresa). */
async function createGame(lot: Lot, sheet: (typeof GAME_SHEETS)[number], name: string, materials: GameMaterial[]): Promise<{ id: string; name: string }> {
  const res = await lot.api.post('/api/repertoire/games', {
    data: {
      name,
      rules: sheet.rules,
      minAge: sheet.minAge,
      maxAge: sheet.maxAge,
      minChildren: 4,
      maxChildren: 20,
      durationMinutes: sheet.durationMinutes,
      indoorSuitability: sheet.indoorSuitability,
      energy: sheet.energy,
      materials,
    },
  });
  await assertOk(res, 'criar brincadeira');
  return readJson<{ id: string; name: string }>(res);
}

export function games(lot: Lot): Promise<SeededGame[]> {
  return lot.once('games', async () => {
    const catalog = await products(lot);
    const sheets = lot.rng.take(GAME_SHEETS, 3);
    const out: SeededGame[] = [];
    for (let i = 0; i < sheets.length; i++) {
      const sheet = sheets[i]!;
      const product = catalog[i % catalog.length]!;
      const game = await createGame(lot, sheet, sheet.name, [
        { productId: product.id, title: product.name, quantityMode: 'PerChild', quantity: 1, unit: 'un' },
        { productId: null, title: sheet.freeText, quantityMode: 'Reusable', quantity: null, unit: null },
      ]);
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

export async function noteGames(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  (await games(lot)).forEach((g, i) => note(`Brincadeira ${i + 1}: ${g.name}`, g.detail));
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
export function partyActivity(
  lot: Lot,
  key: string,
  // Etapa 374 — `priceMode` ausente: o back grava por criança.
  data: {
    name: string;
    price: number;
    priceMode?: 'PerChild' | 'PerParty';
    dedicatedPeople: number | null;
    activityProducts: Array<{ productId: string; qtyPerChild: number; isChecklistOnly: boolean }>;
    // Etapa 566 — dias de chuva (2.1, CF-04 e CE-04).
    indoorSuitability?: 'NotInformed' | 'Indoor' | 'IndoorAdapted' | 'OutdoorOnly';
    rainSubstituteActivityIds?: string[];
    // Etapa 566 — preço pelo acréscimo sobre o material (2.15, CE-07).
    targetMarkupPercent?: number;
  },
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
export function pricedPackage(lot: Lot, key: string, data: Record<string, unknown> & { name: string; activityIds: string[] }): Promise<Named> {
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

/** Etapa 374 — o "Mágico de palco" cobrado por festa: o 2.15 o usa, e o 2.2 o divide para a exceção do pacote calculado (CE-07). */
function magicianActivity(lot: Lot): Promise<Named> {
  return partyActivity(lot, 'perPartyMagician', {
    name: `Mágico de palco ${lot.id}`, price: 390, priceMode: 'PerParty', dedicatedPeople: 0, activityProducts: [],
  });
}

/** Etapa 566 (2.1, CF-03) — catálogo de 150 produtos numerados, para a busca passar das primeiras 100 linhas. Cadastro, uma vez por lote. */
function manyProducts(lot: Lot): Promise<string> {
  return lot.once('manyProducts', async () => {
    let last = '';
    for (let n = 1; n <= 150; n++) {
      last = `Material ${lot.id} nº ${String(n).padStart(3, '0')}`;
      await apiCreateProduct(lot.api, { name: last, unitCost: 1 });
    }
    return last;
  });
}

/** Um parceiro próprio do fluxo (cliente PJ da categoria Buffet), sem orçamentos. */
async function ownPartner(lot: Lot, name: string): Promise<Named & { cnpj: string }> {
  const cnpj = randomCnpj(lot.rng);
  const res = await lot.api.post('/api/clients', {
    data: { type: 'PJ', name, document: cnpj, phone: randomMobile(lot.rng), isPartner: true, partnerCategory: 'Buffet' },
  });
  await assertOk(res, 'criar parceiro');
  return { id: (await readJson<{ id: string }>(res)).id, name, cnpj };
}

/** Um rascunho num dia livre do lote, só com o pacote (`activityIds: []`) ou só com a atividade. */
async function draftWith(lot: Lot, clientId: string, item: { packageId?: string; activityId?: string; eventCategoryId?: string }, day: number): Promise<string> {
  const created = await apiCreateBudget(lot.api, {
    clientId,
    activityIds: item.activityId ? [item.activityId] : [],
    ...(item.packageId ? { packageId: item.packageId } : {}),
    ...(item.eventCategoryId ? { eventCategoryId: item.eventCategoryId } : {}),
    eventDate: lot.freeDay(dayPlus(day + lot.rng.int(0, 3))),
    childrenCount: 12,
    eventLocation: lot.rng.pick(VENUES),
  });
  return created.id;
}

export const catalogSeeds: FlowSeed[] = [
  {
    flow: '2.1',
    summary: '3 atividades cadastradas e ativas, com preço por criança (a primeira dentro de um pacote), 3 nomes de atividade livres para cadastrar, uma atividade ativa sem nenhum vínculo, uma atividade ainda não marcada como bloco do repertório, a "Caça ao tesouro" só ao ar livre com a "Mímica" de substituta, a "Massinha" (local fechado com adaptação) e o "Futebol" (só ao ar livre), 150 produtos numerados, o usuário Financeiro do lote e um modelo de contrato ativo, com uma cláusula; uma outra empresa com atividade própria.',
    run: async (lot) => {
      await packages(lot); // a primeira atividade entra num pacote (CE-03)
      await noteActivities(lot, { for: [['CE-03'], ['CE-05'], []] });
      lot.rng.take(ACTIVITY_NAMES, 3).forEach((name, i) =>
        lot.note(`Ficha ${i + 1} para digitar (atividade nova)`, `Nome: ${name} ${lot.id}-n${i + 1} · Preço por criança: R$ ${lot.rng.int(3, 9) * 10},00 · Duração: 60 min · Idade: 3 a 12 anos`, {
          for: [['CF-01'], ['CE-01', 'CE-02'], []][i],
        }),
      );
      const free = await partyActivity(lot, 'unlinkedActivity', { name: `Atividade sem vínculo ${lot.id}`, price: 30, dedicatedPeople: null, activityProducts: [] });
      lot.note(`Atividade sem vínculo: ${free.name}`, 'ativa · fora de pacote e de orçamento, para editar, inativar e excluir', { for: ['CF-02'] });
      const block = await partyActivity(lot, 'repertoireCandidate', { name: `Brincadeiras livres ${lot.id}`, price: 25, dedicatedPeople: null, activityProducts: [] });
      lot.note(`Atividade para virar bloco do repertório: ${block.name}`, 'ativa · ainda não marcada "Preenchida pelo repertório da equipe"', { for: ['CF-05'] });
      const mime = await partyActivity(lot, 'rainMime', { name: `Mímica ${lot.id}`, price: 25, dedicatedPeople: null, activityProducts: [], indoorSuitability: 'Indoor' });
      const hunt = await partyActivity(lot, 'rainHunt', {
        name: `Caça ao tesouro ao ar livre ${lot.id}`, price: 30, dedicatedPeople: null, activityProducts: [], indoorSuitability: 'OutdoorOnly', rainSubstituteActivityIds: [mime.id],
      });
      const clay = await partyActivity(lot, 'rainClay', { name: `Massinha ${lot.id}`, price: 20, dedicatedPeople: null, activityProducts: [], indoorSuitability: 'IndoorAdapted' });
      const soccer = await partyActivity(lot, 'rainSoccer', { name: `Futebol ${lot.id}`, price: 20, dedicatedPeople: null, activityProducts: [], indoorSuitability: 'OutdoorOnly' });
      lot.note(`Só ao ar livre, com substituta: ${hunt.name}`, `substituta para chuva: ${mime.name}`, { for: ['CF-04', 'CE-04'] });
      lot.note(`Substituta para chuva: ${mime.name}`, 'local fechado');
      lot.note(`Local fechado com adaptação: ${clay.name}`, 'sem substituta', { for: ['CF-04'] });
      lot.note(`Só ao ar livre: ${soccer.name}`, 'não pode ser substituta', { for: ['CE-04'] });
      lot.note('Catálogo com 150 produtos', `numerados de "Material ${lot.id} nº 001" a "${await manyProducts(lot)}"`, { for: ['CF-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
      await noteOtherCompany(lot, 'activity', { for: ['CE-07'] });
    },
  },
  {
    flow: '2.2',
    summary: '3 pacotes ativos, cada um com duas atividades (o primeiro já usado num orçamento em rascunho), as 3 atividades do cadastro para montar pacote novo, um pacote sem uso, o "Mágico de palco" cobrado por festa, o usuário Financeiro do lote e uma outra empresa com pacote próprio.',
    run: async (lot) => {
      const [used] = await packages(lot);
      const cs = await clients(lot);
      await draftWith(lot, cs[0]!.id, { packageId: used!.id }, 70);
      await notePackages(lot, { for: [['CE-04'], [], []] });
      await noteActivities(lot, { for: [['CF-01', 'CF-02', 'CE-02'], [], []] });
      const acts = await activities(lot);
      const unused = await apiCreatePackage(lot.api, { name: `Pacote sem uso ${lot.id}`, activityIds: [acts[1]!.id] });
      lot.note(`Pacote sem uso: ${unused.name}`, 'ativo · nunca entrou em orçamento, para editar e excluir', { for: ['CF-03'] });
      const magician = await magicianActivity(lot);
      lot.note(`Atividade por festa: ${magician.name}`, 'Por festa (valor fixo) · R$ 390,00', { for: ['CE-07'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      await noteOtherCompany(lot, 'package', { for: ['CE-06'] });
    },
  },
  {
    flow: '2.3',
    summary: '3 tipos de evento cadastrados no grupo Festa, além dos que a empresa nova já traz, uma categoria sem uso, uma categoria usada num orçamento em rascunho, uma categoria para o modelo de repertório, uma modalidade sem uso e uma usada por uma categoria; para o modelo de repertório, 3 brincadeiras ativas no banco, uma quarta para inativar e a atividade "Brincadeiras dirigidas" (40 min) marcada como bloco do repertório; o usuário Gestor do lote e uma outra empresa com dados.',
    run: async (lot) => {
      noteNamed(lot, 'Tipo de evento', await eventCategories(lot), () => 'grupo Festa');
      const free = await apiCreateEventCategory(lot.api, { group: 'Festa', name: `Categoria sem uso ${lot.id}` });
      lot.note(`Categoria sem uso: Categoria sem uso ${lot.id}`, 'ativa · nenhum orçamento nem evento', { for: ['CF-03'] });
      const usedName = `Categoria com orçamento ${lot.id}`;
      const used = await apiCreateEventCategory(lot.api, { group: 'Festa', name: usedName });
      await draftWith(lot, (await clients(lot))[1]!.id, { activityId: (await activities(lot))[0]!.id, eventCategoryId: used.id }, 72);
      lot.note(`Categoria usada: ${usedName}`, 'um orçamento em rascunho nela', { for: ['CE-02'] });
      // Etapa 566 — o CE-07 exclui a categoria em que o CF-04 montou o modelo (encadeados).
      await apiCreateEventCategory(lot.api, { group: 'Festa', name: `Aniversário com repertório ${lot.id}` });
      lot.note(`Categoria para o modelo de repertório: Aniversário com repertório ${lot.id}`, 'ativa · sem modelo de repertório ainda', { for: ['CF-04', 'CE-07'] });
      const modality = async (name: string) => {
        const res = await lot.api.post('/api/service-modalities', { data: { name, averageValuePerCollaborator: 150 } });
        await assertOk(res, 'criar modalidade');
        return (await readJson<{ id: string }>(res)).id;
      };
      await modality(`Modalidade sem uso ${lot.id}`);
      lot.note(`Modalidade sem uso: Modalidade sem uso ${lot.id}`, 'ativa · R$ 150,00 por colaborador · nenhuma categoria a usa', { for: ['CF-02'] });
      const usedModality = await modality(`Modalidade em uso ${lot.id}`);
      await assertOk(
        await lot.api.post('/api/event-categories', { data: { group: 'Festa', name: `Categoria da modalidade ${lot.id}`, defaultServiceModalityId: usedModality } }),
        'criar categoria com modalidade',
      );
      lot.note(`Modalidade em uso: Modalidade em uso ${lot.id}`, `padrão da categoria "Categoria da modalidade ${lot.id}"`, { for: ['CE-03'] });
      await noteGames(lot, { for: [['CF-04'], ['CF-04'], []] });
      const sheet = GAME_SHEETS[3];
      const doomed = await createGame(lot, sheet, `${sheet.name} ${lot.id}`, [{ productId: null, title: sheet.freeText, quantityMode: 'Reusable', quantity: null, unit: null }]);
      lot.note(`Brincadeira para inativar: ${doomed.name}`, 'ativa · ponha no modelo e depois inative no banco', { for: ['CE-06'] });
      const slot = await repertoireSlot(lot);
      lot.note(`Bloco do repertório: ${slot.name}`, 'atividade ativa de 40 min marcada "Preenchida pelo repertório da equipe"', { for: ['CF-04'] });
      await noteRoleUsers(lot, { for: [[], ['CE-04'], []] });
      await noteOtherCompany(lot, undefined, { for: ['CE-08'] });
    },
  },
  {
    flow: '2.4',
    summary: '3 produtos (materiais) cadastrados, as 3 atividades do cadastro, um produto para vincular a uma atividade e um sem nenhum vínculo, o usuário Financeiro do lote, uma outra empresa no plano gratuito, sem o complemento de estoque, e uma outra empresa com produto próprio.',
    run: async (lot) => {
      await noteProducts(lot);
      await noteActivities(lot, { for: [['CF-02', 'CE-03'], [], []] });
      const toLink = await apiCreateProduct(lot.api, { name: `Fita colorida ${lot.id}`, unitCost: 3 });
      lot.note(`Produto para vincular: ${toLink.name}`, 'ativo · sem atividade vinculada', { for: ['CF-02'] });
      const loose = await apiCreateProduct(lot.api, { name: `Papel crepom ${lot.id}`, unitCost: 2 });
      lot.note(`Produto sem vínculo: ${loose.name}`, 'ativo · para marcar como reutilizável, inativar e excluir', { for: ['CF-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      // Etapa 566 — o signup já traz o estoque: a conta própria o perde e volta ao plano gratuito.
      const [noStock] = await companyAccounts(lot, 'semestoque24', 1, { confirmed: true, onboarded: true });
      const noStockApi = await extraCompanyApi(noStock!);
      let noStockProduct: { name: string };
      try {
        noStockProduct = await apiCreateProduct(noStockApi, { name: `Balão metalizado ${lot.id}`, unitCost: 4 });
      } finally {
        await noStockApi.dispose();
      }
      disableFeatureFlagDirect(noStock!.tenantId, 'feature_stock');
      await apiChangeTenantPlanBySuperAdmin(noStock!.tenantId, 'plan_free');
      lot.note(`Empresa sem o complemento de estoque: ${noStock!.name}`, `Login: ${noStock!.email} · Senha: ${noStock!.password} · plano gratuito, sem estoque · produto para abrir: ${noStockProduct.name}`, { for: ['CE-04'] });
      await noteOtherCompany(lot, 'product', { for: ['CE-06'] });
    },
  },
  {
    flow: '2.5',
    summary: '3 clientes pessoa física cadastrados (nome, e-mail, celular e CPF; o segundo com um orçamento em rascunho), 3 fichas de cliente novo para digitar, 2 clientes sem orçamento (um para editar e excluir, outro para o endereço localizado), o usuário Financeiro do lote e uma outra empresa com cliente próprio.',
    run: async (lot) => {
      const cs = await clients(lot);
      await draftWith(lot, cs[1]!.id, { activityId: (await activities(lot))[0]!.id }, 74);
      await noteClients(lot, { for: [['CE-03'], ['CE-04'], ['CE-05']] });
      notePeopleSheets(lot, 'cliente novo', 'novo', undefined, { for: [['CF-01'], ['CE-01', 'CE-02'], []] });
      const loose = await ownClient(lot, 'semvinculo25');
      lot.note(`Cliente sem vínculo: ${loose.name}`, `${personSheet(loose)} · sem orçamento nem evento`, { for: ['CF-03'] });
      const located = await ownClient(lot, 'localizar25');
      lot.note(`Cliente para o endereço localizado: ${located.name}`, `${personSheet(located)} · confirme o endereço com "Localizar" antes do cenário`, { for: ['CE-08'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
      await noteOtherCompany(lot, 'client', { for: ['CE-07'] });
    },
  },
  {
    flow: '2.6',
    summary: '3 clientes cadastrados com endereço em Curitiba, 3 endereços diferentes para digitar, 2 outras empresas com a configuração inicial concluída e sem endereço de sede, e o usuário Gestor do lote.',
    run: async (lot) => {
      await noteClients(lot);
      for (let i = 1; i <= 3; i++) {
        const a = randomAddress(lot.rng);
        lot.note(`Ficha ${i} para digitar (endereço)`, `${a.street}, ${a.number} · ${a.neighborhood} · Curitiba/PR · CEP 80010-100`, { for: [['CF-01'], [], []][i - 1] });
      }
      noteAccounts(lot, 'Empresa sem sede', await companyAccounts(lot, 'sede26', 2, { confirmed: true, onboarded: true }), { for: [['CF-01'], ['CE-05']] });
      await noteRoleUsers(lot, { for: [[], ['CE-03'], []] });
    },
  },
  {
    flow: '2.7',
    summary: '3 tipos de evento cadastrados, 3 festas aceitas, 3 campos do formulário na empresa do lote (um de texto obrigatório, um de sim ou não e um com a chave `tema_da_festa`), uma outra empresa sem nenhum campo, o usuário Gestor do lote e uma outra empresa com dados.',
    run: async (lot) => {
      noteNamed(lot, 'Tipo de evento', await eventCategories(lot), () => 'grupo Festa');
      noteEvents(lot, 'aceita', await acceptedEvents(lot));
      const fields = await lot.once('formFields', async () => {
        const out: Array<{ key: string; label: string; kind: string }> = [];
        const specs = [
          { key: `observacoes_${lot.id}`, label: 'Observações para a equipe', fieldType: 'Text', isRequired: true, kind: 'texto, obrigatório' },
          { key: `tem_bolo_${lot.id}`, label: 'Vai ter bolo?', fieldType: 'YesNo', isRequired: false, kind: 'sim ou não' },
          { key: 'tema_da_festa', label: 'Tema da festa', fieldType: 'Text', isRequired: false, kind: 'texto' },
        ];
        for (let i = 0; i < specs.length; i++) {
          const { kind, ...data } = specs[i]!;
          const res = await lot.api.post('/api/event-form-fields', { data: { ...data, eventCategoryId: null, displayOrder: i + 1, optionsJson: null, placeholder: null } });
          await assertOk(res, 'criar campo do formulário');
          out.push({ key: data.key, label: data.label, kind });
        }
        return out;
      });
      fields.forEach((f, i) => lot.note(`Campo do formulário ${i + 1}: ${f.label}`, `chave ${f.key} · ${f.kind}`, { for: [['CF-02'], ['CF-03'], ['CE-02', 'CE-03']][i] }));
      noteAccounts(lot, 'Empresa sem campos', await companyAccounts(lot, 'campos27', 1, { confirmed: true, onboarded: true }), { for: [['CF-01']] });
      await noteRoleUsers(lot, { for: [[], ['CE-04'], []] });
      await noteOtherCompany(lot, undefined, { for: ['CE-05'] });
    },
  },
  {
    flow: '2.8',
    summary: '3 parceiros cadastrados (pessoa jurídica com CNPJ válido, categoria Buffet), 3 clientes comuns, um cliente comum para virar parceiro, 2 parceiros sem orçamentos, um parceiro com 25 orçamentos em rascunho, cada um num local diferente, e uma outra empresa com dados.',
    run: async (lot) => {
      await notePartners(lot, { for: [[], [], ['CE-08']] });
      await noteClients(lot, { for: [['CE-01'], [], []] });
      const common = await ownClient(lot, 'virarparceiro28');
      lot.note(`Cliente comum para virar parceiro: ${common.name}`, personSheet(common), { for: ['CF-02'] });
      const sale = await ownPartner(lot, `Buffet Sabor ${lot.id}`);
      lot.note(`Parceiro sem orçamentos: ${sale.name}`, `CNPJ ${sale.cnpj} · categoria Buffet`, { for: ['CF-03'] });
      const early = await ownPartner(lot, `Buffet Alegria ${lot.id}`);
      lot.note(`Parceiro sem orçamentos: ${early.name}`, `CNPJ ${early.cnpj} · categoria Buffet`, { for: ['CE-06'] });
      const busy = await ownPartner(lot, `Salão Estrela ${lot.id}`);
      const act = (await activities(lot))[0]!;
      for (let i = 0; i < 25; i++) {
        await apiCreateBudget(lot.api, {
          clientId: busy.id,
          activityIds: [act.id],
          eventDate: lot.freeDay(dayPlus(90 + i)),
          childrenCount: 10,
          eventLocation: `${lot.rng.pick(VENUES)} (unidade ${i + 1})`,
        });
      }
      lot.note(`Parceiro com 25 orçamentos: ${busy.name}`, `CNPJ ${busy.cnpj} · 25 rascunhos, cada um num local diferente`, { for: ['CF-04'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-07'] });
    },
  },
  {
    flow: '2.9',
    summary: '3 brincadeiras ativas no banco, cada uma com um produto e um material em texto livre, uma quarta para inativar e excluir, uma quinta com 15 materiais, os 3 produtos do cadastro, 3 atividades ativas e uma quarta, todas sem a marca de bloco do repertório, um usuário de cada perfil (Administrador, Gestor, Financeiro) e uma outra empresa com brincadeira própria.',
    run: async (lot) => {
      await noteGames(lot, { for: [['CE-01'], [], []] });
      const sheet = GAME_SHEETS[4];
      const loose = await createGame(lot, sheet, `${sheet.name} ${lot.id}`, [{ productId: null, title: sheet.freeText, quantityMode: 'Reusable', quantity: null, unit: null }]);
      lot.note(`Brincadeira para inativar e excluir: ${loose.name}`, 'ativa · fora de qualquer modelo', { for: ['CF-02'] });
      const full = await createGame(
        lot,
        GAME_SHEETS[0],
        `Gincana completa ${lot.id}`,
        Array.from({ length: 15 }, (_, i) => ({ productId: null, title: `Material ${i + 1} da gincana`, quantityMode: 'Reusable' as const, quantity: null, unit: null })),
      );
      lot.note(`Brincadeira com 15 materiais: ${full.name}`, 'ativa · já no limite de materiais', { for: ['CE-04'] });
      await noteProducts(lot, { for: [['CF-01'], [], []] });
      await noteActivities(lot);
      const block = await partyActivity(lot, 'repertoireCandidate29', { name: `Hora da brincadeira ${lot.id}`, price: 25, dedicatedPeople: null, activityProducts: [] });
      lot.note(`Atividade para virar bloco: ${block.name}`, 'ativa · sem a marca de bloco do repertório', { for: ['CF-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-07']] });
      lot.note('Ficha para digitar (brincadeira nova)', `Nome: Dança das cadeiras ${lot.id} · Idade: 4 a 10 anos · Duração: 15 min · Local fechado · Energia: Agitada · Materiais: um produto do lote (por criança, 1 un) e "Cadeiras" (reutilizável)`, { for: ['CF-01'] });
      await noteOtherCompany(lot, 'game', { for: ['CE-08'] });
    },
  },
  {
    flow: '2.10',
    summary: '3 produtos com o custo digitado, 1 produto com custo pela compra (500 folhas por R$ 25,90), 1 produto com uma compra no estoque (custo médio R$ 2,00), 1 reutilizável de R$ 300,00 sem vida útil, 3 fichas de compra para digitar, um usuário de cada perfil e uma outra empresa com produto próprio.',
    run: async (lot) => {
      await noteProducts(lot);
      const paper = await costProduct(lot, 'paper', { name: `Papel sulfite ${lot.id}`, unit: 'folha', referencePurchasePrice: 25.9, referencePurchaseQuantity: 500 });
      lot.note(`Produto com custo pela compra: ${paper.name}`, 'comprei 500 folhas por R$ 25,90 · custo por unidade R$ 0,0518');
      const balloon = await costProduct(lot, 'stocked', { name: `Bexiga nº 9 ${lot.id}`, unit: 'pacote', unitCost: 5 });
      await assertOk(await lot.api.post('/api/stock/movements', {
        data: { productId: balloon.id, type: 'Purchase', quantity: 10, unitCost: 2, supplierName: 'Fornecedor da massa' },
      }), 'compra no estoque');
      lot.note(`Produto com compra no estoque: ${balloon.name}`, 'custo digitado R$ 5,00 · 10 pacotes comprados a R$ 2,00 (custo médio R$ 2,00)', { for: ['CF-03'] });
      const trampoline = await costProduct(lot, 'reusable', { name: `Cama elástica ${lot.id}`, unitCost: 300, isReusable: true });
      lot.note(`Reutilizável sem vida útil: ${trampoline.name}`, 'custo R$ 300,00 · vida útil em branco', { for: ['CF-02', 'CE-05'] });
      [['Cola branca', 'frasco', 12, '47,40'], ['Glitter', 'pote', 20, '35,00'], ['Fita crepe', 'rolo', 6, '27,90']].forEach(([name, unit, qty, price], i) =>
        lot.note(`Ficha ${i + 1} para digitar (produto pela compra)`, `Nome: ${name} ${lot.id}-n${i + 1} · Categoria: Materiais · Unidade: ${unit} · Quantidade comprada: ${qty} · Valor pago: R$ ${price}`, {
          for: [['CF-01'], ['CE-01', 'CE-02', 'CE-08'], ['CE-03', 'CE-04', 'CE-09']][i],
        }),
      );
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
      await noteOtherCompany(lot, 'product', { for: ['CE-07'] });
    },
  },
  {
    flow: '2.11',
    summary: '3 atividades ativas com preço por criança, a segunda com "Massa de modelar" (R$ 8,00, 1 por criança) e a terceira com "Kit de pintura" (R$ 5,00, 1 por criança), "Pincel especial" sem custo cadastrado e a "Piscina de bolinhas" (reutilizável de R$ 300,00 sem vida útil, marcada "Só checklist"); a "Oficina de slime" (R$ 35,00 por criança, "Massa de modelar" e a "Mesa infantil", reutilizável de R$ 200,00 com vida útil de 50 festas, 0,1 por criança, marcada "Só checklist", 1 pessoa dedicada); o "Personagem vivo" (R$ 40,00 por criança, sem material, 1 pessoa dedicada); o nível de equipe "Animador" (R$ 100,00 por evento) e um usuário de cada perfil; uma quarta atividade, "Modelagem com massinha" (R$ 30,00 por criança, com a "Massa de modelar"), uma outra empresa sem níveis da equipe com o "Personagem vivo" (1 pessoa dedicada) e uma outra empresa com dados.',
    run: async (lot) => {
      // Etapa 369 — a segunda atividade tem material completo; a terceira, parcial.
      // Etapa 566 — o CF-03 muda o custo do material depois do preço que o CF-01 salvou (encadeados na segunda atividade); o CF-02 tem atividade própria.
      await noteActivities(lot, { for: [['CE-03', 'CE-07'], ['CF-01', 'CF-03', 'CE-02', 'CE-06'], ['CE-01', 'CE-10']] });
      const [, complete, partial] = await activities(lot);
      const dough = await costProduct(lot, 'priceDough', {
        name: `Massa de modelar ${lot.id}`, unit: 'pote', unitCost: 8,
        activityProducts: [{ activityId: complete!.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Material completo: ${dough.name}`, `R$ 8,00 o pote · 1 por criança em ${complete!.name}`);
      const markup = await partyActivity(lot, 'priceMarkup', {
        name: `Modelagem com massinha ${lot.id}`, price: 30, dedicatedPeople: null,
        activityProducts: [{ productId: dough.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade com a massa de modelar: ${markup.name}`, `R$ 30,00 por criança · ${dough.name} 1 por criança`, { for: ['CF-02'] });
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
      lot.note(`Oficina com material e desgaste: ${workshop.name}`, `R$ 35,00 por criança · ${dough.name} 1 por criança · ${table.name} 0,1 por criança, marcada "Só checklist" · 1 pessoa dedicada`, { for: ['CF-04'] });
      const character = await partyActivity(lot, 'character', {
        name: `Personagem vivo ${lot.id}`, price: 40, dedicatedPeople: 1, activityProducts: [],
      });
      // Etapa 566 — o CF-06 muda a festa padrão depois do CF-05 (encadeados).
      lot.note(`Atividade sem material: ${character.name}`, 'R$ 40,00 por criança · sem material · 1 pessoa dedicada', { for: ['CF-05', 'CF-06'] });
      await lot.once('priceSupportLevel', () =>
        apiCreateCollaboratorLevel(lot.api, { baseValue: 100, canLead: false, order: 2, name: `Animador ${lot.id}` }));
      lot.note(`Nível da equipe: Animador ${lot.id}`, 'ativo · não lidera · R$ 100,00 por evento');
      const [bare] = await companyAccounts(lot, 'semnivel211', 1, { confirmed: true, onboarded: true });
      const bareApi = await extraCompanyApi(bare!);
      try {
        await assertOk(
          await bareApi.post('/api/activities', {
            data: {
              name: `Personagem vivo ${lot.id}`, price: 40, dedicatedPeople: 1, activityProducts: [], category: 'Recreação', description: 'Personagem para festas infantis',
              durationMinutes: 60, minChildren: 5, maxChildren: 40, minAge: 3, maxAge: 12, status: 'Active', indoorSuitability: 'NotInformed', minSquareMetersPerChild: null,
              rainSubstituteActivityIds: [], filledByRepertoire: false,
            },
          }),
          'criar atividade na empresa sem níveis',
        );
      } finally {
        await bareApi.dispose();
      }
      lot.note(`Empresa sem níveis da equipe: ${bare!.name}`, `Login: ${bare!.email} · Senha: ${bare!.password} · "Personagem vivo ${lot.id}" com 1 pessoa dedicada`, { for: ['CE-09'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-11']] });
      await noteOtherCompany(lot, 'product', { for: ['CE-05'] });
    },
  },
  {
    flow: '2.12',
    summary: '3 atividades ativas de 60 min para montar o pacote: "Pintura de rosto" (R$ 30,00 por criança, "Kit de maquiagem" de R$ 3,00, 1 por criança), "Slime colorido" (R$ 35,00 por criança, "Pote de slime" de R$ 6,00, 1 por criança, e o "Tapete de atividades", reutilizável de R$ 500,00 com vida útil de 100 festas, 0,1 por criança, marcado "Só checklist") e "Show de mágica" (R$ 40,00 por criança, sem material); os níveis de equipe "Recreador" (lidera, R$ 120,00 por evento, criado com os acessos ao Portal) e "Animador" (não lidera, R$ 100,00 por evento), a festa padrão em 20 crianças (o valor de fábrica) e os acessos ao Portal de 3 recreadores; uma outra empresa com atividade própria.',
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
      // Etapa 566 — o CF-02 lê o pacote que o CF-01 montou (encadeados).
      lot.note(`Atividade com material: ${face.name}`, `R$ 30,00 por criança · 60 min · ${makeup.name} (R$ 3,00) 1 por criança`, { for: ['CF-01', 'CF-02', 'CE-01', 'CE-03', 'CE-04', 'CE-05'] });
      const slimeActivity = await partyActivity(lot, 'packageSlimeActivity', {
        name: `Slime colorido ${lot.id}`, price: 35, dedicatedPeople: null,
        activityProducts: [
          { productId: slime.id, qtyPerChild: 1, isChecklistOnly: false },
          { productId: mat.id, qtyPerChild: 0.1, isChecklistOnly: true },
        ],
      });
      lot.note(`Atividade com material e desgaste: ${slimeActivity.name}`, `R$ 35,00 por criança · 60 min · ${slime.name} (R$ 6,00) 1 por criança · ${mat.name} (R$ 500,00, vida útil de 100 festas, R$ 5,00 por festa) 0,1 por criança, marcado "Só checklist"`, { for: ['CF-01', 'CF-02'] });
      const magic = await partyActivity(lot, 'packageMagic', {
        name: `Show de mágica ${lot.id}`, price: 40, dedicatedPeople: null, activityProducts: [],
      });
      lot.note(`Atividade sem material: ${magic.name}`, 'R$ 40,00 por criança · 60 min · sem material', { for: ['CF-01', 'CF-02'] });
      await lot.once('priceSupportLevel', () =>
        apiCreateCollaboratorLevel(lot.api, { baseValue: 100, canLead: false, order: 2, name: `Animador ${lot.id}` }));
      lot.note(`Nível da equipe: Animador ${lot.id}`, 'ativo · não lidera · R$ 100,00 por evento');
      // O líder é o "Recreador" (R$ 120,00, lidera) que o collaborators() do
      // notePortalUsers cria; um segundo nível que lidera empataria na ordem e
      // deixaria o líder do custo de equipe na ordem física das linhas.
      await notePortalUsers(lot, { for: [['CE-06'], [], []] });
      lot.note(`Nível da equipe: Recreador ${lot.id}`, 'ativo · lidera · R$ 120,00 por evento');
      await noteOtherCompany(lot, 'activity', { for: ['CE-02'] });
    },
  },
  {
    flow: '2.13',
    summary: '5 atividades ativas de 60 min, sem pessoa dedicada: "Bolhas de sabão" (R$ 25,00 por criança, "Refil de bolha" de R$ 4,00, 1 por criança), "Pintura em tela" (R$ 5,00 por criança, abaixo do piso: "Kit de pintura em tela" de R$ 8,00, 1 por criança) e, sem preço e sem material, "Caça ao tesouro", "Contação de histórias" e "Escultura de balões"; 3 pacotes ativos de 10 a 30 crianças, sem colaboradores incluídos: "Combo bolhas" (fixo, R$ 30,00 por criança, com as bolhas), "Festa fechada" (R$ 900,00 até 20 crianças, R$ 40,00 por criança extra, com as bolhas e a pintura) e "Combo calculado" (10% sobre as bolhas e a pintura); um usuário de cada perfil e os acessos ao Portal de 3 recreadores; uma sexta atividade, "Oficina de pipas" (R$ 25,00 por criança, sem material), para excluir com o painel aberto.',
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
      lot.note(`Atividade com preço: ${bubbles.name}`, `R$ 25,00 por criança · ${refill.name} (R$ 4,00) 1 por criança · material R$ 4,00 e sobra R$ 21,00 por criança`, { for: ['CF-01', 'CE-04'] });
      const painting = await partyActivity(lot, 'tablePainting', {
        name: `Pintura em tela ${lot.id}`, price: 5, dedicatedPeople: 0,
        activityProducts: [{ productId: canvasKit.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade abaixo do piso: ${painting.name}`, `R$ 5,00 por criança · ${canvasKit.name} (R$ 8,00) 1 por criança · sobra -R$ 3,00 por criança`, { for: ['CF-01'] });
      for (const [key, name] of [['tableHunt', 'Caça ao tesouro'], ['tableStory', 'Contação de histórias'], ['tableBalloon', 'Escultura de balões']] as const) {
        const free = await partyActivity(lot, key, { name: `${name} ${lot.id}`, price: 0, dedicatedPeople: 0, activityProducts: [] });
        lot.note(`Atividade sem preço: ${free.name}`, 'R$ 0,00 por criança · sem material', { for: ['CF-01', 'CF-02', 'CE-10'] });
      }
      const combo = await pricedPackage(lot, 'tableFixed', {
        name: `Combo bolhas ${lot.id}`, pricingStrategy: 'FixedPerChild', fixedPricePerChild: 30, activityIds: [bubbles.id],
      });
      lot.note(`Pacote fixo por criança: ${combo.name}`, `R$ 30,00 por criança · ${bubbles.name} · 10 a 30 crianças`, { for: ['CE-06'] });
      const flat = await pricedPackage(lot, 'tableFlat', {
        name: `Festa fechada ${lot.id}`, pricingStrategy: 'FixedFlat', flatPrice: 900, flatMaxChildren: 20, extraPerChildAfterFlat: 40,
        activityIds: [bubbles.id, painting.id],
      });
      lot.note(`Pacote de preço fechado: ${flat.name}`, `R$ 900,00 até 20 crianças (vitrine R$ 45,00 por criança) · R$ 40,00 por criança extra · ${bubbles.name} e ${painting.name}`, { for: ['CF-03', 'CE-11'] });
      const calculated = await pricedPackage(lot, 'tableCalculated', {
        name: `Combo calculado ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [bubbles.id, painting.id],
      });
      lot.note(`Pacote calculado: ${calculated.name}`, `10% de desconto sobre ${bubbles.name} e ${painting.name} (vitrine R$ 27,00 por criança)`, { for: ['CF-01'] });
      const doomed = await partyActivity(lot, 'tableDoomed', { name: `Oficina de pipas ${lot.id}`, price: 25, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade para excluir com o painel aberto: ${doomed.name}`, 'R$ 25,00 por criança · sem material', { for: ['CE-05'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-01', 'CE-07']] });
      // O recreador do Portal não abre a tabela (CE-01, CE-07).
      await notePortalUsers(lot, { for: [['CE-07'], [], []] });
    },
  },
  {
    flow: '2.14',
    summary: '5 atividades ativas de 60 min, sem material: "Ateliê de slime" (R$ 30,00 por criança, com acordo de parceiro a R$ 25,00 por criança), "Maquiagem infantil" (R$ 20,00), "Show de espuma" (R$ 27,00), "Mini olimpíada" (sem preço) e "Show de gala" (R$ 95.000.000,00, para o limite do reajuste); 2 pacotes ativos de 10 a 30 crianças: "Combo festa" (10% sobre o slime e a maquiagem) e "Pacote espuma" (fixo, R$ 36,00 por criança); 1 parceiro com o acordo; 3 orçamentos só com pacote: um rascunho com o "Combo festa" e 10 crianças, um enviado com o "Combo festa" e 12 crianças e um enviado com o "Pacote espuma" e 13 crianças (com o link do cliente); um usuário de cada perfil e os acessos ao Portal de 3 recreadores; um segundo "Show de espuma" (R$ 27,00 por criança) para o preço que muda depois da prévia, um terceiro "Show de espuma" e uma segunda "Maquiagem infantil" para o arredondamento e uma outra empresa com atividade própria.',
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
      lot.note(`Atividade com acordo de parceiro: ${slime.name}`, 'R$ 30,00 por criança · sem material · no "Combo festa"', { for: ['CF-01', 'CF-03'] });
      lot.note(`Atividade: ${face.name}`, 'R$ 20,00 por criança · sem material · no "Combo festa"', { for: ['CF-01', 'CE-03', 'CE-04', 'CE-06'] });
      lot.note(`Atividade: ${bubbles.name}`, 'R$ 27,00 por criança · sem material · no "Pacote espuma"', { for: ['CF-01'] });
      lot.note(`Atividade sem preço: ${free.name}`, 'R$ 0,00 por criança · sem material', { for: ['CE-07'] });
      lot.note(`Atividade perto do limite: ${gala.name}`, 'R$ 95.000.000,00 por criança · +10% passaria de R$ 99.999.999,99', { for: ['CE-12'] });
      const calculated = await pricedPackage(lot, 'adjustCalculated', {
        name: `Combo festa ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [slime.id, face.id],
      });
      lot.note(`Pacote calculado: ${calculated.name}`, `10% de desconto sobre ${slime.name} e ${face.name} (R$ 45,00 por criança)`, { for: ['CF-02', 'CE-07'] });
      const fixed = await pricedPackage(lot, 'adjustFixed', {
        name: `Pacote espuma ${lot.id}`, pricingStrategy: 'FixedPerChild', fixedPricePerChild: 36, activityIds: [bubbles.id],
      });
      lot.note(`Pacote fixo por criança: ${fixed.name}`, `R$ 36,00 por criança · ${bubbles.name}`);
      // Etapa 566 — o CE-08 muda o preço de um "Show de espuma" próprio, para não gastar o do CF-01.
      const race = await partyActivity(lot, 'adjustBubblesRace', { name: `Show de espuma (para o CE-08) ${lot.id}`, price: 27, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade cujo preço muda depois da prévia: ${race.name}`, 'R$ 27,00 por criança · sem material', { for: ['CE-08'] });
      // Etapa 566 — o CE-13 regrava os preços: duas atividades próprias, para não gastar as do CF-01.
      const roundFoam = await partyActivity(lot, 'adjustRoundFoam', { name: `Show de espuma (para o CE-13) ${lot.id}`, price: 27, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade para o arredondamento: ${roundFoam.name}`, 'R$ 27,00 por criança · sem material', { for: ['CE-13'] });
      const roundFace = await partyActivity(lot, 'adjustRoundFace', { name: `Maquiagem infantil (para o CE-13) ${lot.id}`, price: 20, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade para o arredondamento: ${roundFace.name}`, 'R$ 20,00 por criança · sem material', { for: ['CE-13'] });
      const [partner] = await partners(lot);
      const agreement = await lot.api.post(`/api/partners/${partner!.id}/price-agreements`, {
        data: { targetKind: 'Activity', targetId: slime.id, mode: 'PerChild', price: 25, isActive: true },
      });
      await assertOk(agreement, 'criar acordo de parceiro');
      lot.note(`Parceiro com acordo: ${partner!.name}`, `${slime.name} a R$ 25,00 por criança (ativo)`, { for: ['CF-03'] });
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
      noteBudgets(lot, 'rascunho', drafts, { for: [['CF-05']] });
      noteBudgets(lot, 'enviado', sent, { for: [['CF-04', 'CF-05'], ['CF-05']] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-09']] });
      // O recreador do Portal não abre "Reajustes feitos" (CE-09).
      await notePortalUsers(lot, { for: [['CE-09'], [], []] });
      await noteOtherCompany(lot, 'activity', { for: ['CE-10'] });
    },
  },
  {
    flow: '2.15',
    summary: '3 atividades ativas de 60 min, sem pessoa dedicada: "Mágico de palco" (por festa, R$ 390,00, sem material), "Oficina de pulseiras" (R$ 20,00 por criança, "Contas coloridas" de R$ 2,00, 1 por criança) e "Pintura artística" (R$ 30,00 por criança, sem material, dentro do pacote calculado "Combo pintura", 10% de desconto); uma quarta, "Oficina de cartões" (R$ 15,00 por criança, preço pelo acréscimo de 50% sobre a "Cola glitter" de R$ 10,00, 1 por criança); 3 festas aceitas de 20 crianças com o mágico e a oficina; 1 ficha de atividade por festa para digitar; os 3 clientes do cadastro e um usuário de cada perfil; uma outra empresa com atividade própria.',
    run: async (lot) => {
      // Etapa 374 — valores fixos para a conta dar conferível: 20 crianças =
      // R$ 390,00 + R$ 400,00; 40 crianças = R$ 390,00 + R$ 800,00.
      const beads = await costProduct(lot, 'perPartyBeads', { name: `Contas coloridas ${lot.id}`, unit: 'pacote', unitCost: 2 });
      const magician = await partyActivity(lot, 'perPartyMagician', {
        name: `Mágico de palco ${lot.id}`, price: 390, priceMode: 'PerParty', dedicatedPeople: 0, activityProducts: [],
      });
      lot.note(`Atividade por festa: ${magician.name}`, 'Por festa (valor fixo) · R$ 390,00 · sem material', { for: ['CF-02', 'CF-03', 'CE-04'] });
      const bracelets = await partyActivity(lot, 'perPartyBracelets', {
        name: `Oficina de pulseiras ${lot.id}`, price: 20, dedicatedPeople: 0,
        activityProducts: [{ productId: beads.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade por criança: ${bracelets.name}`, `Por criança · R$ 20,00 · ${beads.name} (R$ 2,00) 1 por criança`, { for: ['CF-02'] });
      const painting = await partyActivity(lot, 'perPartyPainting', {
        name: `Pintura artística ${lot.id}`, price: 30, dedicatedPeople: 0, activityProducts: [],
      });
      lot.note(`Atividade em pacote calculado: ${painting.name}`, 'Por criança · R$ 30,00 · sem material', { for: ['CE-03'] });
      const combo = await pricedPackage(lot, 'perPartyCombo', {
        name: `Combo pintura ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [painting.id],
      });
      lot.note(`Pacote calculado: ${combo.name}`, `10% de desconto sobre ${painting.name}`);
      const glue = await costProduct(lot, 'perPartyGlue', { name: `Cola glitter ${lot.id}`, unit: 'tubo', unitCost: 10 });
      const marked = await partyActivity(lot, 'perPartyMarkup', {
        name: `Oficina de cartões ${lot.id}`, price: 15, targetMarkupPercent: 50, dedicatedPeople: 0,
        activityProducts: [{ productId: glue.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      lot.note(`Atividade com acréscimo sobre o material: ${marked.name}`, `Por criança · R$ 15,00 · ${glue.name} (R$ 10,00) 1 por criança · acréscimo de 50% sobre o material`, { for: ['CE-07'] });
      lot.note('Ficha para digitar (atividade por festa)', `Nome: Princesa encantada ${lot.id} · Como cobrar: Por festa (valor fixo) · Preço da festa: R$ 390,00 · Duração: 60 min · Idade: 3 a 12 anos · Crianças: 5 a 40`, { for: ['CF-01', 'CE-01', 'CE-06'] });
      const cs = await clients(lot);
      const venues = lot.rng.take(VENUES, 3);
      for (let i = 0; i < 3; i++) {
        const eventDate = lot.freeDay(dayPlus(30 + i * 7));
        const accepted = await setupAcceptedEvent(lot.api, {
          clientId: cs[i]!.id,
          activityIds: [magician.id, bracelets.id],
          budget: { eventDate, childrenCount: 20, eventLocation: venues[i]! },
        });
        lot.note(`Festa ${i + 1} (aceita)`, `${cs[i]!.name} · ${eventDate} · ${venues[i]!} · 20 crianças · ${magician.name} e ${bracelets.name} · /app/events/${accepted.eventId}`, { for: [['CF-04'], [], []][i] });
      }
      // Etapa 567 — o CF-04 gera e formaliza o contrato da festa: a empresa nasce sem modelo ativo,
      // e sem ele o "Gerar contrato" para em "Nenhum template ativo encontrado." (molde do FC-42).
      const templateId = await apiCreateActiveContractTemplate(lot.api, { name: contractTemplateName(lot.id) });
      const templateRes = await lot.api.get(`/api/contract-templates/${templateId}`);
      await assertOk(templateRes, 'GET modelo de contrato (massa 2.15)');
      const { name: templateName } = await readJson<{ name: string }>(templateRes);
      lot.note(`Modelo de contrato ativo: ${templateName}`, 'ativo, com uma cláusula · escolha-o no "Template" do "Gerar contrato" da Festa 1', { for: ['CF-04'] });
      await noteClients(lot);
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      await noteOtherCompany(lot, 'activity', { for: ['CE-08'] });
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
      lot.note('Ler a tabela de preços com IA', 'add-on de IA ligado e o recurso "Ler a tabela de preços com IA" ligado na Central de IA', { for: ['CE-10'] });
      const jump = await partyActivity(lot, 'readingJump', { name: `Pula-pula gigante ${lot.id}`, price: 25, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade por criança: ${jump.name}`, 'R$ 25,00 por criança · sem material', { for: ['CF-01', 'CF-02', 'CE-23'] });
      const bubbles = await partyActivity(lot, 'readingBubbles', {
        name: `Show de bolhas ${lot.id}`, price: 350, priceMode: 'PerParty', dedicatedPeople: 0, activityProducts: [],
      });
      lot.note(`Atividade por festa: ${bubbles.name}`, 'Por festa (valor fixo) · R$ 350,00 · sem material', { for: ['CF-01', 'CF-02', 'CE-08', 'CE-23'] });
      const cupcake = await partyActivity(lot, 'readingCupcake', { name: `Oficina de cupcake ${lot.id}`, price: 30, dedicatedPeople: 0, activityProducts: [] });
      lot.note(`Atividade com nome ambíguo: ${cupcake.name}`, 'R$ 30,00 por criança · sem material · existe também um pacote com o mesmo nome', { for: ['CF-02', 'CE-24'] });
      const cupcakePackage = await pricedPackage(lot, 'readingCupcakePackage', {
        name: `Oficina de cupcake ${lot.id}`, pricingStrategy: 'FixedPerChild', fixedPricePerChild: 45, activityIds: [cupcake.id],
      });
      lot.note(`Pacote com nome ambíguo: ${cupcakePackage.name}`, `fixo, R$ 45,00 por criança · ${cupcake.name} · o mesmo nome da atividade`, { for: ['CF-02'] });
      const combo = await pricedPackage(lot, 'readingCombo', {
        name: `Combo alegria ${lot.id}`, pricingStrategy: 'Calculated', discountPercentage: 10, activityIds: [jump.id, cupcake.id],
      });
      lot.note(`Pacote calculado: ${combo.name}`, `10% de desconto sobre ${jump.name} e ${cupcake.name}`, { for: ['CF-02'] });
      lot.note('Tabela para colar (CF-02)', [
        `${jump.name} - R$ 30,00 por criança`,
        `${bubbles.name} - R$ 400,00 por festa`,
        `${cupcake.name} - R$ 33,00 por criança`,
        `${combo.name} - R$ 40,00 por criança`,
        'Algodão-doce - R$ 12,00 por criança',
      ].join(' / '), { for: ['CF-02'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-14']] });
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
      lot.note('Montar a lista de materiais com IA', 'add-on de IA ligado e o recurso "Montar a lista de materiais com IA" ligado na Central de IA', { for: ['CE-04'] });
      for (const [key, name] of [['slime', 'Oficina de slime'], ['shirts', 'Pintura de camisetas'], ['clay', 'Oficina de massinha']] as const) {
        const activity = await partyActivity(lot, `aiMaterials:${key}`, { name: `${name} ${lot.id}`, price: 30, dedicatedPeople: null, activityProducts: [] });
        lot.note(`Atividade sem material: ${activity.name}`, 'R$ 30,00 por criança · 60 min · "Produtos utilizados" vazio', {
          for: [['CF-01', 'CE-09', 'CE-10'], ['CF-02'], ['CF-04']][['slime', 'shirts', 'clay'].indexOf(key)],
        });
      }
      const activator = await costProduct(lot, 'aiMaterialsActivator', { name: 'Ativador de slime', unit: 'frasco' });
      lot.note(`Produto consumível: ${activator.name}`, 'frasco · custo não informado');
      const dye = await costProduct(lot, 'aiMaterialsDye', { name: 'Corante alimentício', unit: 'frasco' });
      lot.note(`Produto consumível: ${dye.name}`, 'frasco · custo não informado');
      const bowl = await costProduct(lot, 'aiMaterialsBowl', { name: 'Bacia plástica', isReusable: true });
      lot.note(`Produto reutilizável: ${bowl.name}`, 'un · nome parecido com a bacia descartável', { for: ['CF-04', 'CF-05'] });
      const cup = await costProduct(lot, 'aiMaterialsDisposableBowl', { name: 'Bacia descartável' });
      lot.note(`Produto consumível: ${cup.name}`, 'un · custo não informado · nome parecido com a bacia plástica', { for: ['CF-05'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
    },
  },
  {
    flow: '2.18',
    summary: '3 atividades ativas, uma quarta, "Pintura de rosto que rende", sem material, 1 pote de tinta de R$ 30,00 sem perda já vinculado a uma delas como "1 pote rende 60 crianças", 1 pote de tinta de R$ 30,00 com perda de 15% e 1 pote de glitter de R$ 18,00 sem vínculo, e um usuário de cada perfil; uma outra empresa com produto próprio.',
    run: async (lot) => {
      await noteActivities(lot, { for: [['CF-02'], [], []] });
      const [linked] = await activities(lot);
      // Etapa 566 — o CF-01 vincula a tinta numa atividade própria: a segunda do cadastro é do 2.11.
      const target = await partyActivity(lot, 'yieldTarget', { name: `Pintura de rosto que rende ${lot.id}`, price: 30, dedicatedPeople: null, activityProducts: [] });
      lot.note(`Atividade para vincular a tinta: ${target.name}`, 'R$ 30,00 por criança · sem material', { for: ['CF-01'] });
      const paint = await costProduct(lot, 'yieldPaint', {
        name: `Tinta facial ${lot.id}`, unit: 'pote', unitCost: 30,
        activityProducts: [{ activityId: linked!.id, qtyPerChild: 0, isChecklistOnly: false, childrenPerUnit: 60 }],
      });
      lot.note(`Material que rende: ${paint.name}`, `R$ 30,00 o pote · sem perda · vinculado a ${linked!.name} como "1 pote rende 60 crianças"`, { for: ['CF-01', 'CF-02'] });
      const lossy = await costProduct(lot, 'yieldLossy', { name: `Tinta guache ${lot.id}`, unit: 'pote', unitCost: 30, wastePercent: 15 });
      lot.note(`Material com perda: ${lossy.name}`, 'R$ 30,00 o pote · perda esperada 15% · sem vínculo', { for: ['CE-04'] });
      const glitter = await costProduct(lot, 'yieldGlitter', { name: `Glitter ${lot.id}`, unit: 'pote', unitCost: 18 });
      lot.note(`Material sem vínculo: ${glitter.name}`, 'R$ 18,00 o pote · sem perda · sem vínculo', { for: ['CE-01', 'CE-02', 'CE-03'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      await noteOtherCompany(lot, 'product', { for: ['CE-06'] });
    },
  },
];
