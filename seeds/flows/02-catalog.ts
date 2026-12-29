import { APIRequestContext } from '@playwright/test';
import { createApiContext, createBearerMultipartContext, loginViaApi } from '../../helpers/api-client';
import {
  apiApplyPurchaseEntry,
  apiCreateActivity,
  apiCreateAdditionalCost,
  apiCreateClient,
  apiCreateCollaboratorLevel,
  apiCreateDisplacementRule,
  apiCreateEventCategory,
  apiCreatePackage,
  apiCreateProduct,
  apiCreatePurchaseEntry,
  apiCreateStockLocation,
  apiCreateStockReservation,
  apiPrimaryStockLocationId,
  apiSetAiFeature,
} from '../../helpers/api-entities';
import { apiCreateBudget, apiIssueEventFormLink, apiSendBudget, createPublicApiContext } from '../../helpers/api-event-flow';
import { pngBytes } from '../../helpers/binary-files';
import {
  disableFeatureFlagDirect,
  enableFeatureFlagDirect,
  seedAiUsageDirect,
  seedCommunityActivityDirect,
  seedUserWithRoleDirect,
  setClientProspectDirect,
  setNumberEntitlementDirect,
} from '../../helpers/db-helper';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { apiStockIn } from '../../helpers/repertoire';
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
  inOtherCompany,
  Named,
  noteBudgets,
  noteEvents,
  noteOwnCompany,
  ownClient,
  ownCompany,
  packages,
  partners,
  personSheet,
  products,
  roleUsers,
  SeededAccount,
  SeededBudget,
  SeededEvent,
  SentBudget,
  superAdminLogin,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { frontLink, Lot, lotFile, noter, NotesFor, openLot } from '../lib/lot';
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
import { ACTIVITY_NAMES, brDate, dayPlus, Person, randomAddress, randomCnpj, randomMobile, randomPeople, VENUES } from '../lib/random';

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

// ───────────── Etapa 568 — 2.20 a 2.25 (custos adicionais, biblioteca, estoque, reservas, compras, aniversariantes) ─────────────

/** Abre a empresa própria do cenário, roda a montagem com a API do dono e fecha a API. */
async function withOwnCompany(lot: Lot, tag: string, build: (account: SeededAccount, api: APIRequestContext) => Promise<void>): Promise<void> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    await build(account, api);
  } finally {
    await api.dispose();
  }
}

/** Produto próprio do cenário, com `quantity` no Local Principal (0 = nunca comprado) ou no local dado. */
async function stockProduct(lot: Lot, name: string, quantity: number, api: APIRequestContext = lot.api, locationId: string | null = null): Promise<Named> {
  const product = await apiCreateProduct(api, { name: `${name} ${lot.id}`, unitCost: 2 });
  if (quantity > 0) await apiStockIn(api, product.id, quantity, locationId);
  return { id: product.id, name: product.name };
}

const purchaseUrl = (lot: Lot, id: string) => `${lot.frontUrl}/app/stock/purchase-entries/${id}`;

/**
 * Foto de nota com bytes próprios do lote: o simulador da IA é um só para todas
 * as cargas e reconhece a foto pelo conteúdo. O texto depois do fim do PNG é
 * ignorado por quem abre a imagem e chega inteiro ao provedor.
 */
function invoicePhoto(lot: Lot, tag: string): Buffer {
  return Buffer.concat([pngBytes({ width: 64, height: 64 }), Buffer.from(`nota ${tag} do lote ${lot.id}`, 'ascii')]);
}

/** Arma o que a IA "lê" na foto: o pedido leva o arquivo inteiro em base64, e é ele que casa no simulador. */
function armInvoiceReading(photo: Buffer, invoice: Record<string, unknown>): Promise<void> {
  return fakeOpenAi.scriptNext(photo.toString('base64'), JSON.stringify(invoice), 3);
}

/** Envia a foto como o "Ler da nota" e espera o rascunho (a fila passa a cada 15 s). Devolve o id dele. */
async function readInvoice(account: SeededAccount, api: APIRequestContext, photo: Buffer): Promise<string> {
  const anon = await createApiContext();
  const { accessToken } = await loginViaApi(anon, account.email, account.password).finally(() => anon.dispose());
  const upload = await createBearerMultipartContext(accessToken);
  let jobId = '';
  try {
    const res = await upload.post('/api/stock/purchase-entries/from-invoice', { multipart: { files: { name: 'nota.png', mimeType: 'image/png', buffer: photo } } });
    await assertOk(res, 'POST /api/stock/purchase-entries/from-invoice (massa 2.24)');
    ({ jobId } = await readJson<{ jobId: string }>(res));
  } finally {
    await upload.dispose();
  }
  for (let i = 0; i < 60; i++) {
    const res = await api.get(`/api/media-jobs/${jobId}`);
    await assertOk(res, 'GET /api/media-jobs/{id} (massa 2.24)');
    const job = await readJson<{ status: string; resultEntityId: string | null; failureMessage: string | null }>(res);
    if (job.status === 'Completed') return job.resultEntityId!;
    if (job.status === 'Failed' || job.status === 'Expired') throw new Error(`massa 2.24: a leitura da nota falhou (${job.failureMessage})`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('massa 2.24: a leitura da nota não terminou em 120 s');
}

/**
 * Liga a leitura da nota na empresa recém-criada. O add-on vai por SQL antes de
 * qualquer leitura do plano (o back o guarda por 60 s). `imagesLimit`: a
 * franquia de imagens do mês, já toda usada.
 */
async function enableInvoiceReading(account: SeededAccount, api: APIRequestContext, imagesLimit?: number): Promise<void> {
  enableFeatureFlagDirect(account.tenantId, 'feature_ai_multimodal');
  if (imagesLimit !== undefined) {
    setNumberEntitlementDirect(account.tenantId, 'max_ai_images_per_month', imagesLimit);
    seedAiUsageDirect({ tenantId: account.tenantId, action: 'AnalyzeImage', tokens: 0, createdAt: new Date(), mediaUnits: imagesLimit });
  }
  await apiSetAiFeature(api, 'ai_purchase_invoice', true);
}

const MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const pad2 = (n: number) => String(n).padStart(2, '0');

/** 2.7 e 2.26 — uma empresa própria (outro lote, pelo `openLot`; `tag`: dois dígitos hex): os campos do formulário valem para a empresa inteira. */
async function inFormCompany(lot: Lot, tag: string, build: (own: Lot, login: string) => Promise<void>): Promise<void> {
  const own = await openLot(`${lot.id}${tag}`);
  try {
    await build(own, `Login do dono: ${own.company.email} · Senha: ${own.company.password}`);
    for (const login of own.logins) lot.addLogin({ ...login, role: `${login.role} (empresa ${own.company.name})` });
  } finally {
    await own.dispose();
  }
}

interface FormFieldSpec {
  key: string;
  label: string;
  fieldType: 'Text' | 'Textarea' | 'Number' | 'YesNo' | 'Date' | 'Select' | 'MultiSelect';
  isRequired?: boolean;
  placeholder?: string;
  options?: string[];
}

const FORM_FIELD_LABEL: Record<FormFieldSpec['fieldType'], string> = {
  Text: 'texto',
  Textarea: 'texto longo',
  Number: 'número',
  YesNo: 'sim ou não',
  Date: 'data',
  Select: 'seleção única',
  MultiSelect: 'seleção múltipla',
};

/** 2.7 e 2.26 — cria os campos na ordem dada e devolve a anotação deles. */
async function createFormFields(lot: Lot, specs: FormFieldSpec[]): Promise<string> {
  for (const [i, { options, ...field }] of specs.entries()) {
    const res = await lot.api.post('/api/event-form-fields', {
      data: { isRequired: false, placeholder: null, ...field, eventCategoryId: null, displayOrder: i + 1, optionsJson: options ? JSON.stringify(options) : null },
    });
    await assertOk(res, 'criar campo do formulário');
  }
  const lines = specs.map((f) => `"${f.label}" (chave ${f.key}, ${FORM_FIELD_LABEL[f.fieldType]}${f.isRequired ? ', obrigatório' : ''}${f.options ? `: ${f.options.join(', ')}` : ''})`);
  return `campos: ${lines.join('; ')}`;
}

/** 2.26 — a festa com o link do formulário do cliente; com `answers`, já confirmado com elas. */
async function formPartyLine(lot: Lot, event: SeededEvent, answers?: Record<string, unknown>): Promise<string> {
  const { url, token } = await apiIssueEventFormLink(lot.api, event.id);
  if (answers) {
    const publicApi = await createPublicApiContext();
    try {
      const res = await publicApi.put(`/api/public/events/${token}/form`, { data: { isConfirmed: true, extraFieldsJson: JSON.stringify(answers) } });
      await assertOk(res, 'responder o formulário do cliente (massa 2.26)');
    } finally {
      await publicApi.dispose();
    }
  }
  return `cliente ${event.clientName} · ${lot.frontUrl}/app/events/${event.id} · link do formulário: ${frontLink(lot, url)}${answers ? ' (já respondido e confirmado)' : ''}`;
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
    summary: '2 empresas próprias, uma com 4 campos do formulário e os usuários Gestor e Financeiro e outra sem nenhum campo, e a outra empresa da massa.',
    run: async (lot) => {
      // Os campos valem para a empresa inteira, e um obrigatório trava a confirmação de
      // toda festa dela: ficam fora da empresa do lote, que os outros fluxos usam (6.5, 6.13, FC-37).
      await inFormCompany(lot, '70', async (own, login) => {
        const fields = await createFormFields(own, [
          { key: 'observacoes', label: 'Observações para a equipe', fieldType: 'Text', isRequired: true },
          { key: 'tem_piscina', label: 'O local tem piscina?', fieldType: 'YesNo' },
          { key: 'tem_bolo', label: 'Vai ter bolo?', fieldType: 'YesNo' },
          { key: 'tema_da_festa', label: 'Tema da festa', fieldType: 'Text' },
        ]);
        lot.note(`Empresa dos campos: ${own.company.name}`, `${login} · ${fields}`, { for: ['CF-02', 'CF-03', 'CF-04', 'CE-02', 'CE-03', 'CE-06'] });
        (await roleUsers(own)).slice(1).forEach((u) => lot.note(`Usuário com perfil ${u.role} (empresa dos campos)`, `Login: ${u.email} · Senha: ${u.password}`, { for: ['CE-04'] }));
      });
      noteAccounts(lot, 'Empresa sem campos', await companyAccounts(lot, 'campos27', 1, { confirmed: true, onboarded: true }), { for: [['CF-01', 'CF-05', 'CE-07']] });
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
    summary: 'O recurso "Ler a tabela de preços com IA" ligado na Central de IA (a IA vem do plano da empresa); 3 atividades ativas de 60 min, sem material: "Pula-pula gigante" (R$ 25,00 por criança), "Show de bolhas" (por festa, R$ 350,00) e "Oficina de cupcake" (R$ 30,00 por criança); 2 pacotes ativos de 10 a 30 crianças: "Oficina de cupcake" (fixo, R$ 45,00 por criança, o mesmo nome da atividade) e "Combo alegria" (calculado, 10% sobre o pula-pula e a oficina); a tabela de exemplo para colar, com os nomes do lote; um usuário de cada perfil.',
    run: async (lot) => {
      // Etapa 375 — uma linha por caso da prévia: casa por criança, casa por
      // festa, nome ambíguo (atividade e pacote com o mesmo nome), pacote
      // calculado (não aplicável) e um nome que não existe. Os preços de hoje
      // (25, 350, 30, 45) e os da tabela (28/30, 380/400, 33) nunca coincidem.
      // Sem o `feature(lot, 'feature_ai')`, pelo motivo do 2.17 (CE-10).
      await lot.once('aiPriceTableCard', () => apiSetAiFeature(lot.api, 'ai_price_table', true));
      lot.note('Ler a tabela de preços com IA', 'recurso ligado na Central de IA', { for: ['CE-10'] });
      superAdminLogin(lot);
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
    summary: 'O recurso "Montar a lista de materiais com IA" ligado na Central de IA (a IA vem do plano da empresa); 3 atividades ativas de 60 min, sem material: "Oficina de slime", "Pintura de camisetas" e "Oficina de massinha"; 4 produtos ativos, sem custo informado: "Ativador de slime" e "Corante alimentício" (consumíveis, frasco), "Bacia plástica" (reutilizável) e "Bacia descartável" (consumível), os dois últimos de nome parecido; um usuário de cada perfil.',
    run: async (lot) => {
      // Etapa 376 — o casamento da sugestão é pelo nome exato normalizado: os
      // produtos ficam sem o código do lote (a empresa é nova a cada lote) e
      // fora do `PRODUCT_NAMES` do `products(lot)`, para não dar 409 quando a
      // carga junta outro fluxo. As duas bacias dão o caminho "parecidos" com
      // um reutilizável e um consumível.
      // Sem o `feature(lot, 'feature_ai')`: o plano do signup já tem IA, e o
      // add-on à parte sobreviveria à troca para o plano "Free" do CE-04.
      await lot.once('aiMaterialListCard', () => apiSetAiFeature(lot.api, 'ai_material_list', true));
      lot.note('Montar a lista de materiais com IA', 'recurso ligado na Central de IA', { for: ['CE-04'] });
      superAdminLogin(lot);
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
  {
    flow: '2.20',
    summary: 'Uma empresa própria com 3 custos adicionais ativos de valor fixo ("Presente surpresa" de R$ 50,00, repassado ao cliente, "Manutenção do brinquedo" de R$ 40,00 e "Lembrancinha" de R$ 15,00), uma regra de deslocamento de custo e uma de cobrança, um orçamento em rascunho e um usuário Financeiro; e a outra empresa da massa com um custo próprio.',
    run: async (lot) => {
      // Empresa própria: regra de deslocamento ativa mudaria a configuração que os outros fluxos do lote encontram.
      await withOwnCompany(lot, 'custos220', async (account, api) => {
        const financial = seedUserWithRoleDirect({ tenantId: account.tenantId, role: 'Financial', emailPrefix: `financeiro220.${lot.id}` });
        noteOwnCompany(lot, 'Empresa dos custos adicionais', account, [`tela: ${lot.frontUrl}/app/settings/additional-costs`], { for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-01', 'CE-02', 'CE-03', 'CE-04', 'CE-06'] });
        lot.note('Financeiro da Empresa dos custos adicionais', `Login: ${financial.email} · Senha: ${financial.password}`, { for: ['CE-05'] });
        const costs = [
          { name: 'Presente surpresa', amount: 50, passThroughToClient: true },
          { name: 'Manutenção do brinquedo', amount: 40 },
          { name: 'Lembrancinha', amount: 15 },
        ];
        for (const [i, cost] of costs.entries()) {
          await apiCreateAdditionalCost(api, cost);
          lot.note(`Custo adicional: ${cost.name}`, `valor fixo de R$ ${cost.amount},00 · ${cost.passThroughToClient ? 'repassado ao cliente' : 'por conta da empresa'} · ativo`, { for: [[], ['CF-03'], ['CF-04']][i] });
        }
        await apiCreateDisplacementRule(api, { name: 'Transporte de equipe', purpose: 'Cost', amountPerKm: 2 });
        lot.note('Regra de deslocamento de custo: Transporte de equipe', 'R$ 2,00 por km, ida e volta · aparece na lista de regras do custo', { for: ['CF-02', 'CE-02', 'CE-03'] });
        await apiCreateDisplacementRule(api, { name: 'Deslocamento cobrado', purpose: 'Charge', amountPerKm: 4 });
        lot.note('Regra de deslocamento de cobrança: Deslocamento cobrado', 'R$ 4,00 por km, ida e volta · não aparece na lista de regras do custo', { for: ['CE-03'] });
        const [person] = randomPeople(lot.rng, lot.id, 1, 'cliente220');
        const client = await apiCreateClient(api, { name: person!.name, email: person!.email, phone: person!.phone, document: person!.cpf });
        const activity = await apiCreateActivity(api, { name: `Oficina de máscaras ${lot.id}`, price: 60 });
        const eventDate = dayPlus(40);
        const budget = await apiCreateBudget(api, { clientId: client.id, activityIds: [activity.id], eventDate, eventLocation: VENUES[0]! });
        lot.note(`Orçamento em rascunho de ${person!.name}`, `festa em ${brDate(eventDate)} · atividade ${activity.name} · ${lot.frontUrl}/app/budgets/${budget.id}`, { for: ['CF-01', 'CF-03'] });
      });
      await inOtherCompany(lot, (api) => apiCreateAdditionalCost(api, { name: 'Brinde da outra empresa', amount: 25 }));
      await noteOtherCompany(lot, undefined, { for: ['CE-06'] });
    },
  },
  {
    flow: '2.21',
    summary: '5 atividades publicadas na Biblioteca de Atividades com o código do lote no nome (uma de 4 a 6 anos e 25 minutos, uma que a empresa do lote já importou, uma com 2 materiais, uma para o Super Admin tirar do acervo e uma importada só pela outra empresa da massa), um usuário de cada perfil e o acesso do Super Admin.',
    run: async (lot) => {
      // O acervo é um só para a plataforma: só a primeira cabe em "4 a 6 anos, até 30 minutos" entre as do lote.
      const hunt = `Caça às pistas dos bichos ${lot.id}`;
      seedCommunityActivityDirect({ name: hunt, category: 'Caça ao tesouro e gincana', description: 'As crianças seguem pegadas de bichos pelo salão até a toca.', minAge: 4, maxAge: 6, durationMinutes: 25 });
      lot.note(`Atividade da biblioteca: ${hunt}`, `4 a 6 anos · 25 minutos · ainda não importada · busque por "${lot.id}" se ela não estiver na primeira página`, { for: ['CF-01'] });

      const imported = `Corrida das cores ${lot.id}`;
      const importedId = seedCommunityActivityDirect({ name: imported, category: 'Circuito e movimento', description: 'Cada cor chamada manda o grupo correr para um canto.', minAge: 7, maxAge: 12, durationMinutes: 40 });
      await assertOk(await lot.api.post(`/api/community-library/${importedId}/import`), 'POST /api/community-library/{id}/import (massa 2.21)');
      lot.note(`Atividade já importada: ${imported}`, '7 a 12 anos · 40 minutos · a empresa do lote já a importou', { for: ['CF-02'] });

      const withMaterials = `Oficina de carimbos ${lot.id}`;
      seedCommunityActivityDirect({
        name: withMaterials, category: 'Oficinas criativas', description: 'Carimbos de esponja e tinta para decorar uma sacola.', minAge: 7, maxAge: 10, durationMinutes: 45,
        materialsText: '• Sacola de papel — 1 por criança\n• Carimbo de esponja — reutilizável (não consumido)',
      });
      lot.note(`Atividade com materiais: ${withMaterials}`, '7 a 10 anos · 45 minutos · materiais: Sacola de papel (1 por criança) e Carimbo de esponja (reutilizável)', { for: ['CF-03'] });

      const toArchive = `Teatro de sombras ${lot.id}`;
      seedCommunityActivityDirect({ name: toArchive, category: 'Teatro e faz de conta', description: 'Histórias contadas com as mãos atrás de um lençol.', minAge: 8, maxAge: 12, durationMinutes: 35 });
      lot.note(`Atividade para tirar do acervo: ${toArchive}`, `8 a 12 anos · 35 minutos · o Super Admin a arquiva em ${lot.superAdminUrl}/super-admin/community-library`, { for: ['CE-02'] });
      superAdminLogin(lot);
      lot.note('Super Admin', 'login e segredo do app autenticador na tabela "Como entrar" do lote', { for: ['CE-02'] });

      const elsewhere = `Estátua musical ${lot.id}`;
      const elsewhereId = seedCommunityActivityDirect({ name: elsewhere, category: 'Música e dança', description: 'Quando a música para, ninguém se mexe.', minAge: 7, maxAge: 11, durationMinutes: 50 });
      await inOtherCompany(lot, async (api) => assertOk(await api.post(`/api/community-library/${elsewhereId}/import`), 'POST /api/community-library/{id}/import (massa 2.21, outra empresa)'));
      lot.note(`Atividade importada só pela outra empresa: ${elsewhere}`, '7 a 11 anos · 50 minutos · a empresa do lote não a importou', { for: ['CE-04'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-03']] });
      lot.note('Busca sem resultado', 'na Biblioteca de Atividades da empresa do lote, busque por "xyzxyz"', { for: ['CE-01'] });
    },
  },
  {
    flow: '2.22',
    summary: '6 produtos próprios do fluxo (um sem nenhuma compra, um com 100, um com 5 e sem mínimo, um com 20 e um com 3 no Local Principal, e um com 5 no "Barracão"), os locais "Casa da Maria", vazio, e "Barracão", um usuário de cada perfil e a outra empresa da massa com um produto com saldo e um local próprios.',
    run: async (lot) => {
      const maria = `Casa da Maria ${lot.id}`;
      const shed = `Barracão ${lot.id}`;
      await apiCreateStockLocation(lot.api, maria);
      const shedId = (await apiCreateStockLocation(lot.api, shed)).id;
      const items: Array<[string, number]> = [['Copo de papel', 0], ['Balão perolado', 100], ['Tinta para rosto', 5], ['Cola bastão', 20], ['Corante em gel', 3]];
      for (const [i, [name, quantity]] of items.entries()) {
        const product = await stockProduct(lot, name, quantity);
        lot.note(`Produto: ${product.name}`, quantity === 0 ? 'nenhuma compra registrada' : `${quantity} un no Local Principal · sem mínimo`, { for: [['CF-01'], ['CF-02', 'CE-07'], ['CF-03'], ['CF-04'], ['CE-01', 'CE-02']][i] });
      }
      lot.note(`Local vazio: ${maria}`, 'ativo, sem nenhum saldo', { for: ['CF-02', 'CE-01', 'CE-07'] });
      const rope = await stockProduct(lot, 'Corda de sisal', 5, lot.api, shedId);
      lot.note(`Local com saldo: ${shed}`, `ativo · 5 un de ${rope.name}`, { for: ['CE-03', 'CE-04'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      const other = await inOtherCompany(lot, async (api) => {
        const location = `Depósito da outra empresa ${lot.id}`;
        await apiCreateStockLocation(api, location);
        return { location, product: await stockProduct(lot, 'Fita da outra empresa', 12, api) };
      });
      lot.note('Estoque da outra empresa', `produto ${other.product.name}, com 12 un · local ${other.location} · nenhum dos dois aparece na empresa do lote`, { for: ['CE-08'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-08'] });
    },
  },
  {
    flow: '2.23',
    summary: '2 produtos próprios do fluxo sem reserva (um com 20 e um com 10 no Local Principal), 3 reservas manuais ativas de 3 unidades, cada uma num produto próprio com 20, uma festa aceita com material reservado, um usuário de cada perfil e a outra empresa da massa com uma reserva própria.',
    run: async (lot) => {
      const kit = await stockProduct(lot, 'Kit de aventais', 20);
      lot.note(`Produto livre: ${kit.name}`, '20 un no Local Principal · nada reservado', { for: ['CF-01', 'CE-02', 'CE-03'] });
      const powder = await stockProduct(lot, 'Purpurina em pó', 10);
      lot.note(`Produto com pouco saldo: ${powder.name}`, '10 un no Local Principal · nada reservado', { for: ['CE-05'] });
      const primaryId = await apiPrimaryStockLocationId(lot.api);
      const reserved: Array<[string, string]> = [['Cone colorido', 'Pintura dos cones'], ['Bambolê dobrável', 'Conserto do encaixe'], ['Corda de pular longa', 'Separado para a mostra da escola']];
      for (const [i, [name, reason]] of reserved.entries()) {
        const product = await stockProduct(lot, name, 20);
        await apiCreateStockReservation(lot.api, { productId: product.id, locationId: primaryId, quantity: 3, reason });
        lot.note(`Reserva manual de 3 un de ${product.name}`, `ativa · motivo "${reason}" · saldo de 20 un no Local Principal, 17 disponíveis`, { for: [['CF-02'], ['CF-03'], ['CE-04']][i] });
      }
      const canvas = await stockProduct(lot, 'Tela de pintura', 60);
      const activity = await apiCreateActivity(lot.api, {
        name: `Oficina de telas ${lot.id}`, price: 45, status: 'Active',
        activityProducts: [{ productId: canvas.id, qtyPerChild: 1, isChecklistOnly: false }],
      });
      const client = await ownClient(lot, 'cliente223');
      const eventDate = lot.freeDay(dayPlus(24));
      const { eventId } = await setupAcceptedEvent(lot.api, { clientId: client.id, activityIds: [activity.id], budget: { eventDate, childrenCount: 15, eventLocation: VENUES[1]! } });
      lot.note(`Festa com material reservado: ${client.name}`, `${brDate(eventDate)} · 15 crianças · reserva de ${canvas.name} · ${lot.frontUrl}/app/events/${eventId}`, { for: ['CE-01'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-06']] });
      const otherProduct = await inOtherCompany(lot, async (api) => {
        const product = await stockProduct(lot, 'Tecido da outra empresa', 20, api);
        await apiCreateStockReservation(api, { productId: product.id, locationId: await apiPrimaryStockLocationId(api), quantity: 4, reason: 'Reserva da outra empresa' });
        return product;
      });
      lot.note('Reserva da outra empresa', `4 un de ${otherProduct.name} · não aparece na empresa do lote`, { for: ['CE-07'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-07'] });
    },
  },
  {
    flow: '2.24',
    summary: 'Na empresa do lote, 2 produtos sem saldo, 5 rascunhos de entrada de compra (para descartar, desmarcar o item, abrir em duas abas, repetir o produto e consultar como Financeiro) e um usuário de cada perfil; 4 empresas próprias: uma com a mesma nota aplicada e em rascunho, uma com a leitura da nota ligada, as fotos para enviar e um rascunho sem fornecedor, uma com a franquia de imagens do mês usada e uma com a leitura desligada e um rascunho de 200 itens; e a outra empresa da massa com um rascunho próprio.',
    run: async (lot) => {
      const issuedAt = tenantDayPlus(-1);
      const balloon = await stockProduct(lot, 'Balão estampado', 0);
      const paint = await stockProduct(lot, 'Tinta de tecido', 0);
      lot.note('Nota para digitar', `fornecedor "Atacado da Festa ${lot.id}" · nº 12345 · data ${brDate(issuedAt)} · 10 un de ${balloon.name} a R$ 3,50 · 4 un de ${paint.name} a R$ 12,25 · total R$ 84,00 · os dois produtos estão sem saldo`, { for: ['CF-01'] });
      lot.note('CNPJ com dígito errado para digitar', '11.222.333/0001-99', { for: ['CE-05'] });

      const drafts: Array<[string, string]> = [
        ['Fita de cetim', 'para descartar'],
        ['Cartolina dupla', 'desmarque o único item'],
        ['Lantejoula', 'abra em duas abas'],
        ['Palito de sorvete', 'acrescente este mesmo produto'],
        ['EVA colorido', 'abra com o Financeiro'],
      ];
      for (const [i, [name, hint]] of drafts.entries()) {
        const product = await stockProduct(lot, name, 0);
        const supplierName = `Papelaria ${name} ${lot.id}`;
        const draft = await apiCreatePurchaseEntry(lot.api, { supplierName, issuedAt, invoiceNumber: `20${i + 1}`, lines: [{ productId: product.id, quantity: 6, unitPrice: 2.5 }] });
        lot.note(`Rascunho de ${supplierName}`, `nota nº 20${i + 1} · 1 item marcado: 6 un de ${product.name} a R$ 2,50 · ${hint} · ${purchaseUrl(lot, draft.id)}`, { for: [['CF-03'], ['CE-01'], ['CE-03'], ['CE-04'], ['CE-07']][i] });
      }
      await noteRoleUsers(lot, { for: [[], [], ['CE-07']] });

      // Empresa própria: a nota aplicada lança uma despesa, que entraria nas contas dos outros fluxos do lote.
      await withOwnCompany(lot, 'repetida224', async (account, api) => {
        const product = await stockProduct(lot, 'Sacola de papel', 0, api);
        const invoice = { supplierName: 'Distribuidora Alegria', supplierDocument: randomCnpj(lot.rng), invoiceNumber: '98765', issuedAt, lines: [{ productId: product.id, quantity: 8, unitPrice: 5 }] };
        await apiApplyPurchaseEntry(api, await apiCreatePurchaseEntry(api, invoice));
        const again = await apiCreatePurchaseEntry(api, invoice);
        noteOwnCompany(lot, 'Empresa da nota repetida', account, [`nota nº 98765 da Distribuidora Alegria já aplicada: 8 un de ${product.name} e despesa de R$ 40,00`, `rascunho da mesma nota: ${purchaseUrl(lot, again.id)}`], { for: ['CE-02'] });
      });

      await withOwnCompany(lot, 'leitura224', async (account, api) => {
        await enableInvoiceReading(account, api);
        const known = await stockProduct(lot, 'Balão metalizado', 0, api);
        const photo = invoicePhoto(lot, 'legivel');
        await armInvoiceReading(photo, {
          supplierName: 'Casa das Festas', supplierDocument: randomCnpj(lot.rng), invoiceNumber: '45871', accessKey: null, issuedAt, totalAmount: 72.8,
          lines: [
            { rawDescription: known.name, rawUnit: 'un', rawCode: null, quantity: 10, unitPrice: 3.5, totalPrice: 35 },
            { rawDescription: 'CAFE TORRADO 500G', rawUnit: 'UN', rawCode: null, quantity: 2, unitPrice: 18.9, totalPrice: 37.8 },
          ],
        });
        // Rascunho sem fornecedor: a tela e a API recusam digitá-lo, só a leitura o cria.
        const noSupplier = invoicePhoto(lot, 'sem fornecedor');
        await armInvoiceReading(noSupplier, {
          supplierName: null, supplierDocument: null, invoiceNumber: null, accessKey: null, issuedAt, totalAmount: 21,
          lines: [{ rawDescription: known.name, rawUnit: 'un', rawCode: null, quantity: 6, unitPrice: 3.5, totalPrice: 21 }],
        });
        const incompleteId = await readInvoice(account, api, noSupplier);
        noteOwnCompany(lot, 'Empresa com a leitura da nota ligada', account, ['"Ler a nota da compra" ligada na Central de IA', `produto do catálogo: ${known.name}`], { for: ['CF-02', 'CE-06', 'CE-08', 'CE-09'] });
        lot.note('Foto da nota legível', `${lotFile(lot, '2-24-nota-legivel.png', photo)} · a leitura traz Casa das Festas, data ${brDate(issuedAt)}, 10 un de ${known.name} e "CAFE TORRADO 500G", que não está no catálogo · texto preparado no simulador da IA: teste sem reiniciar a aplicação`, { for: ['CF-02'] });
        // Sem nada armado, o simulador responde um texto sem itens: a leitura falha como na foto que não é nota.
        lot.note('Foto que não é nota', lotFile(lot, '2-24-foto-sem-nota.png', invoicePhoto(lot, 'sem itens')), { for: ['CE-06'] });
        lot.note('Rascunho sem fornecedor', `lido de uma foto · 1 item marcado · ${purchaseUrl(lot, incompleteId)}`, { for: ['CE-08'] });
        const four = [1, 2, 3, 4].map((n) => lotFile(lot, `2-24-foto-${n}-de-4.png`, invoicePhoto(lot, `parte ${n}`)));
        lot.note('4 fotos para escolher juntas', four.join(' · '), { for: ['CE-09'] });
        lot.note('Nota em PDF', lotFile(lot, '2-24-nota.pdf', '%PDF-1.4\n%%EOF\n'), { for: ['CE-09'] });
      });

      await withOwnCompany(lot, 'franquia224', async (account, api) => {
        await enableInvoiceReading(account, api, 5);
        noteOwnCompany(lot, 'Empresa sem saldo de imagens', account, ['leitura da nota ligada', '5 de 5 imagens do mês usadas (vale até o fim do mês da carga)', `foto para enviar: ${lotFile(lot, '2-24-foto-sem-saldo.png', invoicePhoto(lot, 'sem saldo'))}`], { for: ['CE-14'] });
      });

      await withOwnCompany(lot, 'desligada224', async (account, api) => {
        enableFeatureFlagDirect(account.tenantId, 'feature_ai_multimodal');
        await apiSetAiFeature(api, 'ai_purchase_invoice', false);
        // Aqui o catálogo está vazio: nenhum dos 200 itens casa com produto, e nenhum repete.
        const full = await apiCreatePurchaseEntry(api, {
          supplierName: 'Armarinho Mil Itens', issuedAt, invoiceNumber: '200200',
          lines: Array.from({ length: 200 }, (_, i) => ({ rawDescription: `Item ${String(i + 1).padStart(3, '0')} da nota`, quantity: 1, unitPrice: 1.5 })),
        });
        noteOwnCompany(lot, 'Empresa com a leitura da nota desligada', account, ['"Ler a nota da compra" desligada na Central de IA', `rascunho com 200 itens sem produto: ${purchaseUrl(lot, full.id)}`], { for: ['CE-10', 'CE-13'] });
      });

      const otherDraftId = await inOtherCompany(lot, async (api) => {
        const product = await stockProduct(lot, 'Papel da outra empresa', 0, api);
        return (await apiCreatePurchaseEntry(api, { supplierName: 'Fornecedor da outra empresa', issuedAt, invoiceNumber: '777', lines: [{ productId: product.id, quantity: 3, unitPrice: 4 }] })).id;
      });
      lot.note('Rascunho da outra empresa', `fornecedor "Fornecedor da outra empresa" · ${purchaseUrl(lot, otherDraftId)} · abra logado na empresa do lote`, { for: ['CE-11'] });
    },
  },
  {
    flow: '2.25',
    summary: 'Uma empresa própria com 4 clientes ativos que fazem aniversário (3 neste mês, um deles hoje, e 1 no mês que vem), 2 prospectos, 1 cliente inativo que faz aniversário neste mês e 1 cliente sem data de nascimento; e uma segunda empresa própria com um cliente que faz aniversário neste mês.',
    run: async (lot) => {
      const [, month, day] = tenantDayPlus(0).split('-').map(Number) as [number, number, number];
      const nextMonth = (month % 12) + 1;
      const emptyMonth = (nextMonth % 12) + 1;
      // Dias que existem em qualquer mês, nunca o de hoje; 1988 é bissexto, para a carga de 29 de fevereiro.
      const [first, second] = [6, 14, 22].filter((d) => d !== day) as [number, number];
      await withOwnCompany(lot, 'aniversarios225', async (account, api) => {
        const people = randomPeople(lot.rng, lot.id, 8, 'cliente225');
        const create = (p: Person, birthDate?: string) => apiCreateClient(api, { name: p.name, email: p.email, phone: p.phone, document: p.cpf, birthDate });
        noteOwnCompany(lot, 'Empresa dos aniversariantes', account, [`mês da carga: ${MONTHS[month - 1]}`, `mês sem aniversariante: ${MONTHS[emptyMonth - 1]}`], { for: ['CF-01', 'CF-02', 'CE-01', 'CE-02', 'CE-03', 'CE-04'] });
        const birthdays = [
          `1988-${pad2(month)}-${pad2(day)}`,
          `1990-${pad2(month)}-${pad2(first)}`,
          `1979-${pad2(month)}-${pad2(second)}`,
          `1985-${pad2(nextMonth)}-10`,
        ];
        for (const [i, birthDate] of birthdays.entries()) {
          await create(people[i]!, birthDate);
          lot.note(`Aniversariante: ${people[i]!.name}`, `cliente ativo · nascimento em ${brDate(birthDate)}${i === 0 ? ' · faz aniversário no dia da carga' : i === 3 ? ' · mês que vem' : ''}`, { for: ['CF-01'] });
        }
        for (const person of people.slice(4, 6)) {
          setClientProspectDirect((await create(person)).id);
          lot.note(`Prospecto: ${person.name}`, 'não é parceiro · sem data de nascimento', { for: ['CF-02'] });
        }
        const inactive = people[6]!;
        const inactiveBirth = `1982-${pad2(month)}-18`;
        const { id } = await create(inactive, inactiveBirth);
        await assertOk(
          await api.put(`/api/clients/${id}`, {
            data: { type: 'PF', name: inactive.name, document: inactive.cpf, email: inactive.email, phone: inactive.phone, address: null, notes: null, status: 'Inactive', birthDate: inactiveBirth },
          }),
          'PUT /api/clients/{id} (massa 2.25)',
        );
        lot.note(`Cliente inativo: ${inactive.name}`, `nascimento em ${brDate(inactiveBirth)}`, { for: ['CE-04'] });
        await create(people[7]!);
        lot.note(`Cliente sem data de nascimento: ${people[7]!.name}`, 'ativo', { for: ['CE-04'] });
      });
      await withOwnCompany(lot, 'vizinha225', async (account, api) => {
        const [person] = randomPeople(lot.rng, lot.id, 1, 'vizinho225');
        const birthDate = `1991-${pad2(month)}-${pad2(first)}`;
        await apiCreateClient(api, { name: `${person!.name} da Vizinha`, email: person!.email, phone: person!.phone, document: person!.cpf, birthDate });
        noteOwnCompany(lot, 'Segunda empresa', account, [`cliente ativo ${person!.name} da Vizinha, nascimento em ${brDate(birthDate)}`], { for: ['CE-02'] });
      });
    },
  },
  {
    flow: '2.26',
    summary: '3 empresas próprias com o link do formulário do cliente em cada festa: uma com um campo de cada tipo, 3 festas aceitas (uma já respondida) e o usuário Financeiro; uma com 5 campos que mudam depois de respondidos e 3 festas (duas já respondidas); e uma sem nenhum campo, com uma festa.',
    run: async (lot) => {
      await inFormCompany(lot, '71', async (own, login) => {
        const fields = await createFormFields(own, [
          { key: 'cor_da_decoracao', label: 'Cor da decoração', fieldType: 'Text', isRequired: true, placeholder: 'Ex.: azul e branco' },
          { key: 'recado', label: 'Recado para a equipe', fieldType: 'Textarea' },
          { key: 'mesas', label: 'Quantas mesas?', fieldType: 'Number' },
          { key: 'tem_bolo', label: 'Vai ter bolo?', fieldType: 'YesNo' },
          { key: 'dia_da_visita', label: 'Dia da visita ao local', fieldType: 'Date' },
          { key: 'espaco', label: 'Qual espaço?', fieldType: 'Select', options: ['Salão', 'Jardim'] },
          { key: 'doces', label: 'Quais doces?', fieldType: 'MultiSelect', options: ['Pipoca', 'Sorvete', 'Algodão-doce'] },
        ]);
        lot.note(`Empresa da página do cliente: ${own.company.name}`, `${login} · ${fields}`, { for: ['CF-01', 'CF-02', 'CE-01'] });
        const [open, required, answered] = await acceptedEvents(own);
        lot.note('Festa para o cliente responder', await formPartyLine(own, open!), { for: ['CF-01'] });
        lot.note('Festa do campo obrigatório', await formPartyLine(own, required!), { for: ['CE-01'] });
        lot.note(
          'Festa já respondida',
          await formPartyLine(own, answered!, { cor_da_decoracao: 'Azul e branco', recado: 'O salão fecha às 22h', mesas: 8, tem_bolo: false, espaco: 'Jardim', doces: ['Pipoca', 'Sorvete'] }),
          { for: ['CF-02', 'CE-06'] },
        );
        const financial = (await roleUsers(own))[2]!;
        lot.note('Usuário com perfil Financeiro (empresa da página do cliente)', `Login: ${financial.email} · Senha: ${financial.password}`, { for: ['CE-06'] });
      });
      await inFormCompany(lot, '72', async (own, login) => {
        const fields = await createFormFields(own, [
          { key: 'musica', label: 'Música preferida', fieldType: 'Text' },
          { key: 'convite', label: 'Frase do convite', fieldType: 'Text' },
          { key: 'espaco', label: 'Qual espaço?', fieldType: 'Select', options: ['Salão', 'Jardim', 'Varanda'] },
          { key: 'doces', label: 'Quais doces?', fieldType: 'MultiSelect', options: ['Pipoca', 'Sorvete', 'Algodão-doce'] },
          { key: 'entrada', label: 'Por onde a equipe entra?', fieldType: 'Select', options: ['Portão', 'Garagem', 'Recepção'] },
        ]);
        lot.note(`Empresa dos campos que mudam: ${own.company.name}`, `${login} · ${fields}`, { for: ['CE-03', 'CE-04', 'CE-05'] });
        const [open, retired, options] = await acceptedEvents(own);
        lot.note('Festa da opção retirada durante a resposta', await formPartyLine(own, open!), { for: ['CE-03'] });
        lot.note('Festa com resposta de campos que saem', await formPartyLine(own, retired!, { musica: 'Aquarela', convite: 'Venha brincar' }), { for: ['CE-04'] });
        lot.note('Festa com resposta de opções que saem', await formPartyLine(own, options!, { espaco: 'Varanda', doces: ['Pipoca', 'Sorvete'] }), { for: ['CE-05'] });
      });
      await inFormCompany(lot, '73', async (own, login) => {
        const [party] = await acceptedEvents(own, 15, 1);
        lot.note(`Empresa do campo criado na hora: ${own.company.name}`, `${login} · nenhum campo · festa aceita: ${await formPartyLine(own, party!)}`, { for: ['CE-02'] });
      });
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
