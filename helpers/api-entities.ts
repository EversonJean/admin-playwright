import { APIRequestContext } from '@playwright/test';
import {
  fakeActivity,
  fakeClient,
  fakeCollaborator,
  fakeAddress,
} from './test-data';

/**
 * Helpers pra criar entidades via API autenticada — usados em testes de fluxos
 * que precisam dados precondicionais (ex: orçamento exige cliente + atividades).
 *
 * Lançam erro descritivo se a request falhar — ajuda a diagnosticar quando a
 * rota muda ou validators ficam mais estritos.
 */

async function expectOk(res: { ok: () => boolean; status: () => number; text: () => Promise<string> }, op: string) {
  if (!res.ok()) {
    throw new Error(`${op} falhou (${res.status()}): ${await res.text()}`);
  }
}

export interface CreatedEntity {
  id: string;
  [key: string]: unknown;
}

/**
 * Cria `count` entidades em lotes paralelos de `batchSize`, na ordem do
 * índice (1-based) — para pré-condição de "catálogo maior que uma página"
 * sem 150 requests em série nem 150 de uma vez contra o rate limit.
 */
export async function createInBatches<T>(
  count: number,
  create: (index: number) => Promise<T>,
  batchSize = 10,
): Promise<T[]> {
  const created: T[] = [];
  for (let start = 1; start <= count; start += batchSize) {
    const end = Math.min(count, start + batchSize - 1);
    const batch = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, k) => create(start + k)),
    );
    created.push(...batch);
  }
  return created;
}

/** POST /api/clients */
export async function apiCreateClient(
  api: APIRequestContext,
  overrides: Partial<ReturnType<typeof fakeClient>> & { type?: 'PF' | 'PJ'; birthDate?: string } = {},
): Promise<CreatedEntity> {
  const fake = { ...fakeClient(), ...overrides };
  const res = await api.post('/api/clients', {
    data: {
      type: overrides.type ?? 'PF',
      name: fake.name,
      email: fake.email,
      phone: fake.phone,
      document: fake.document,
      address: fakeAddress(),
      ...(overrides.birthDate ? { birthDate: overrides.birthDate } : {}),
    },
  });
  await expectOk(res, 'apiCreateClient');
  const body = await res.json();
  return body.data ?? body;
}

/** Insumo vinculado à atividade (`ActivityProductInputDto`). */
export interface ActivityProductInput {
  productId: string;
  qtyPerChild: number;
  isChecklistOnly: boolean;
  /** Etapa 368: "1 unidade rende X crianças"; com ele o back deriva a quantidade (mande `qtyPerChild: 0`). */
  childrenPerUnit?: number;
}

/** Adequação a local fechado (Etapa 222, `ActivityIndoorSuitability`). */
export type ActivityIndoorSuitability = 'NotInformed' | 'Indoor' | 'IndoorAdapted' | 'OutdoorOnly';

/** Os dados de "Dias de chuva" da atividade (Etapa 222, PLANO-PLANO-B-DE-CHUVA §2.1). */
export interface ActivityRainInput {
  indoorSuitability?: ActivityIndoorSuitability;
  minSquareMetersPerChild?: number | null;
  /** Substitutas para chuva, na ordem; o back exige a lista (vazia = nenhuma). */
  rainSubstituteActivityIds?: string[];
  category?: string;
  status?: 'Draft' | 'Active' | 'Inactive';
}

/**
 * POST /api/activities. `activityProducts` vincula insumos: com
 * `feature_stock`, o aceite do orçamento reserva os consumíveis para o evento.
 *
 * Etapa 222 — `rainSubstituteActivityIds` é obrigatório no POST (pode ir vazio,
 * como `activityProducts`); sem ele o validator recusa com 400.
 */
export async function apiCreateActivity(
  api: APIRequestContext,
  overrides: Partial<ReturnType<typeof fakeActivity>> & {
    activityProducts?: ActivityProductInput[];
    filledByRepertoire?: boolean;
    /** Etapa 370: pessoas dedicadas, só para a simulação do catálogo; omitido = não informado. */
    dedicatedPeople?: number;
  } & ActivityRainInput = {},
): Promise<CreatedEntity & { name: string }> {
  const fake = { ...fakeActivity(), ...overrides };
  const res = await api.post('/api/activities', {
    data: {
      name: fake.name,
      category: overrides.category ?? 'Recreação',
      description: fake.description,
      durationMinutes: fake.durationMinutes,
      price: fake.price,
      priceMode: fake.priceMode,
      minChildren: fake.minChildren,
      maxChildren: fake.maxChildren,
      minAge: fake.minAgeYears,
      maxAge: fake.maxAgeYears,
      ...(overrides.status ? { status: overrides.status } : {}),
      // DTO atual exige a lista (vazia = atividade sem insumos vinculados).
      activityProducts: overrides.activityProducts ?? [],
      indoorSuitability: overrides.indoorSuitability ?? 'NotInformed',
      minSquareMetersPerChild: overrides.minSquareMetersPerChild ?? null,
      rainSubstituteActivityIds: overrides.rainSubstituteActivityIds ?? [],
      // Etapa 299: obrigatório no POST (NotNull no validator); sem ele, 400.
      filledByRepertoire: overrides.filledByRepertoire ?? false,
      dedicatedPeople: overrides.dedicatedPeople ?? null,
    },
  });
  await expectOk(res, 'apiCreateActivity');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * Passo de preparação do cadastro (Etapa 251, `ProductPreparationStepInputDto`
 * e `EquipmentPreparationStepInputDto`, a mesma forma nos dois donos).
 */
export interface PreparationStepInput {
  title: string;
  category: 'Cleaning' | 'FunctionalTest' | 'Safety' | 'Accessories' | 'Packing' | 'Other';
  isMandatory: boolean;
  instructions?: string | null;
  /** Etapa 328 (CB-E): o passo só fica feito com foto. */
  requiresPhoto?: boolean;
  /**
   * Etapa 329 (CB-F): `OnSite` = passo da montagem no local. O produto
   * (`ProductPreparationStepInputDto`) ignora `stage`; só o tipo de equipamento o usa.
   */
  stage?: 'BeforeDispatch' | 'OnSite';
}

/** Vínculo do produto a uma atividade, visto do produto (`ActivityProducts` do `CreateProductDto`). */
export interface ProductActivityLinkInput {
  activityId: string;
  qtyPerChild: number;
  isChecklistOnly: boolean;
}

/**
 * POST /api/products — produto consumível ativo, sem vínculo com atividade.
 * Nome único por `Date.now()` quando o teste não passa um. `activityProducts`
 * vincula o produto às atividades (o checklist de material da festa nasce do
 * vínculo) e `preparationSteps` dá ao reutilizável os passos de preparação
 * (PLANO-PREPARACAO-DE-EQUIPAMENTOS §9, Etapa 257).
 */
export async function apiCreateProduct(
  api: APIRequestContext,
  overrides: {
    name?: string;
    unit?: string;
    unitCost?: number;
    /** Perda esperada, em %. */
    wastePercent?: number;
    isReusable?: boolean;
    /** Vida útil do reutilizável, em festas. */
    lifeExpectancyEvents?: number;
    activityProducts?: ProductActivityLinkInput[];
    preparationSteps?: PreparationStepInput[];
  } = {},
): Promise<CreatedEntity & { name: string }> {
  const res = await api.post('/api/products', {
    data: {
      name: overrides.name ?? `Produto E2E ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      category: 'Materiais',
      unit: overrides.unit ?? 'un',
      unitCost: overrides.unitCost ?? 1.5,
      wastePercent: overrides.wastePercent ?? 0,
      isReusable: overrides.isReusable ?? false,
      lifeExpectancyEvents: overrides.lifeExpectancyEvents ?? null,
      activityProducts: overrides.activityProducts ?? [],
      ...(overrides.preparationSteps
        ? {
            preparationSteps: overrides.preparationSteps.map((s) => ({
              title: s.title,
              category: s.category,
              isMandatory: s.isMandatory,
              instructions: s.instructions ?? null,
            })),
          }
        : {}),
    },
  });
  await expectOk(res, 'apiCreateProduct');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * POST /api/collaborators. `address` troca o endereço padrão (sem
 * coordenada) — por exemplo, por um com `latitude`/`longitude` para o
 * deslocamento medido pelo fake do Google. `gender` só vai no corpo quando dado
 * (sem ele o back grava `NotInformed`).
 */
export async function apiCreateCollaborator(
  api: APIRequestContext,
  overrides: Partial<ReturnType<typeof fakeCollaborator>> & {
    address?: Record<string, unknown>;
    levelId?: string;
    /** "Valor padrão por evento (R$)": vale no lugar do valor do nível. */
    defaultPaymentPerEvent?: number;
    gender?: 'NotInformed' | 'Female' | 'Male';
  } = {},
): Promise<CreatedEntity> {
  const fake = { ...fakeCollaborator(), ...overrides };
  const res = await api.post('/api/collaborators', {
    data: {
      name: fake.name,
      role: 'Recreador',
      email: fake.email,
      phone: fake.phone,
      address: overrides.address ?? fakeAddress(),
      levelId: overrides.levelId ?? null,
      defaultPaymentPerEvent: overrides.defaultPaymentPerEvent ?? null,
      ...(overrides.gender ? { gender: overrides.gender } : {}),
    },
  });
  await expectOk(res, 'apiCreateCollaborator');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * PUT /api/collaborators/{id} com o mesmo cadastro e só o status trocado (o PUT
 * é estado completo). Mesma forma do helper local do `13.5`.
 */
export async function apiSetCollaboratorStatus(
  api: APIRequestContext,
  id: string,
  status: 'Active' | 'Inactive',
): Promise<void> {
  const get = await api.get(`/api/collaborators/${id}`);
  await expectOk(get, 'GET /api/collaborators/{id}');
  const raw = await get.json();
  const c = (raw.data ?? raw) as Record<string, unknown>;
  const res = await api.put(`/api/collaborators/${id}`, {
    data: {
      name: c.name,
      role: c.role,
      email: c.email,
      phone: c.phone,
      defaultPaymentPerEvent: c.defaultPaymentPerEvent,
      address: c.address,
      notes: c.notes,
      status,
      levelId: c.levelId ?? null,
    },
  });
  await expectOk(res, `apiSetCollaboratorStatus(${status})`);
}

/** Preço do pacote (`PackagePricingStrategy`), só com os campos da estratégia escolhida. */
export type PackagePricingInput =
  | { pricingStrategy: 'Calculated'; discountPercentage: number }
  | { pricingStrategy: 'FixedPerChild'; fixedPricePerChild: number }
  | { pricingStrategy: 'FixedFlat'; flatPrice: number; flatMaxChildren: number; extraPerChildAfterFlat: number };

/**
 * POST /api/packages — pacote ATIVO com as atividades dadas (estratégia
 * `Calculated` sem desconto, 1 a 50 crianças), para o orçamento referenciar pelo `packageId`.
 * Nome único por `Date.now()`. `pricing` troca a estratégia e o preço.
 */
export async function apiCreatePackage(
  api: APIRequestContext,
  input: { activityIds: string[]; name?: string; pricing?: PackagePricingInput; includedCollaborators?: number },
): Promise<CreatedEntity & { name: string }> {
  const res = await api.post('/api/packages', {
    data: {
      name: input.name ?? `Pacote E2E ${Date.now()}`,
      minChildren: 1,
      maxChildren: 50,
      includedCollaborators: input.includedCollaborators ?? 2,
      // `Calculated` exige o desconto (0 = soma das atividades sem abatimento).
      ...(input.pricing ?? { pricingStrategy: 'Calculated', discountPercentage: 0 }),
      activities: input.activityIds.map((activityId) => ({ activityId, quantity: 1 })),
      status: 'Active',
    },
  });
  await expectOk(res, 'apiCreatePackage');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * POST /api/company/complete-onboarding — marca a configuração inicial como
 * concluída. Sem isto, o `onboardingGuard` do front (Etapa 109) manda o tenant
 * recém-criado para `/app/onboarding` a cada `page.goto` (o "uma vez por
 * sessão" dele reinicia a cada carga de página) e o spec de UI nunca vê a tela
 * que pediu. Tenant novo está em período de teste: não exige documento.
 */
export async function apiCompleteOnboarding(api: APIRequestContext): Promise<void> {
  const res = await api.post('/api/company/complete-onboarding');
  await expectOk(res, 'apiCompleteOnboarding');
}

/** CPF de teste válido: a emissão de cobrança do painel exige documento (`Tenant.DocumentRequired`). */
export const VALID_TEST_CPF = '12345678909';

/**
 * PUT /api/company com o CPF/CNPJ da empresa. O PUT é submissão completa (o que
 * não vier é apagado), então relê o GET e reenvia tudo, trocando só o documento;
 * `logoBase64: null` mantém o logo e `businessSegments: null` preserva a resposta.
 */
export async function apiSetCompanyDocument(api: APIRequestContext, document = VALID_TEST_CPF): Promise<void> {
  const current = await api.get('/api/company');
  await expectOk(current, 'GET /api/company');
  const body = (await current.json()) as { data?: Record<string, unknown> } & Record<string, unknown>;
  const company = (body.data ?? body) as Record<string, unknown>;
  const res = await api.put('/api/company', {
    data: {
      name: company.name,
      legalName: company.legalName ?? null,
      document,
      timezone: company.timezone,
      logoBase64: null,
      contactEmail: company.contactEmail ?? null,
      contactPhone: company.contactPhone ?? null,
      address: company.address ?? null,
      billingEmail: company.billingEmail ?? null,
      businessSegments: null,
    },
  });
  await expectOk(res, 'PUT /api/company (documento)');
}

/**
 * PUT /api/company com o logo da empresa (data-URL, como a tela manda). Mesma
 * submissão completa do `apiSetCompanyDocument`: relê o GET e troca só o logo.
 */
export async function apiSetCompanyLogo(api: APIRequestContext, image: Buffer, mimeType = 'image/png'): Promise<void> {
  const current = await api.get('/api/company');
  await expectOk(current, 'GET /api/company');
  const body = (await current.json()) as { data?: Record<string, unknown> } & Record<string, unknown>;
  const company = (body.data ?? body) as Record<string, unknown>;
  const res = await api.put('/api/company', {
    data: {
      name: company.name,
      legalName: company.legalName ?? null,
      document: company.document ?? null,
      timezone: company.timezone,
      logoBase64: `data:${mimeType};base64,${image.toString('base64')}`,
      contactEmail: company.contactEmail ?? null,
      contactPhone: company.contactPhone ?? null,
      address: company.address ?? null,
      billingEmail: company.billingEmail ?? null,
      businessSegments: null,
    },
  });
  await expectOk(res, 'PUT /api/company (logo)');
}

/** PUT /api/company trocando só o endereço (a sede). Mesma submissão completa do `apiSetCompanyDocument`. */
export async function apiSetCompanyAddress(api: APIRequestContext, address: Record<string, unknown>): Promise<void> {
  const current = await api.get('/api/company');
  await expectOk(current, 'GET /api/company');
  const body = (await current.json()) as { data?: Record<string, unknown> } & Record<string, unknown>;
  const company = (body.data ?? body) as Record<string, unknown>;
  const res = await api.put('/api/company', {
    data: {
      name: company.name,
      legalName: company.legalName ?? null,
      document: company.document ?? null,
      timezone: company.timezone,
      logoBase64: null,
      contactEmail: company.contactEmail ?? null,
      contactPhone: company.contactPhone ?? null,
      address,
      billingEmail: company.billingEmail ?? null,
      businessSegments: null,
    },
  });
  await expectOk(res, 'PUT /api/company (endereço)');
}

/**
 * PUT /api/settings/parameters/{key} — grava o parâmetro do tenant (tela
 * Configurações → Parâmetros). O valor vai como texto, igual à tela; o back
 * converte pelo tipo do catálogo (`SettingDefinitions`).
 */
export async function apiSetSettingParameter(
  api: APIRequestContext,
  key: string,
  value: string | number,
): Promise<void> {
  const res = await api.put(`/api/settings/parameters/${key}`, { data: { value: String(value) } });
  await expectOk(res, `apiSetSettingParameter(${key})`);
}

/**
 * POST /api/collaborator-levels — nível ativo com valor base. É o que dá custo
 * de equipe ao orçamento: sem nenhum nível o termo "Equipe" do custo estimado
 * fica indisponível, a estimativa sai incompleta e a trava de margem não age
 * (Etapa 120). Com um nível só, o custo da equipe é `teamSize × baseValue`.
 */
export async function apiCreateCollaboratorLevel(
  api: APIRequestContext,
  input: { baseValue: number; canLead?: boolean; order?: number; name?: string },
): Promise<CreatedEntity> {
  const res = await api.post('/api/collaborator-levels', {
    data: {
      name: input.name ?? `Nível E2E ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      order: input.order ?? 1,
      baseValue: input.baseValue,
      description: null,
      canLead: input.canLead ?? true,
      status: 'Active',
    },
  });
  await expectOk(res, 'apiCreateCollaboratorLevel');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * POST /api/event-categories — categoria do tipo de evento no grupo dado
 * (`Festa`, `Comunitario`…). Nome único por sufixo aleatório.
 */
export async function apiCreateEventCategory(
  api: APIRequestContext,
  input: { group: string; name?: string },
): Promise<CreatedEntity & { name: string }> {
  const res = await api.post('/api/event-categories', {
    data: {
      name: input.name ?? `Categoria E2E ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      group: input.group,
    },
  });
  await expectOk(res, 'apiCreateEventCategory');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * POST /api/skills — habilidade do catálogo do tenant (Etapa 192). Nome único
 * por `Date.now()`: o back recusa duplicata ignorando maiúsculas, acentos e
 * espaços, então dois testes com o mesmo prefixo fixo colidiriam.
 */
export async function apiCreateSkill(
  api: APIRequestContext,
  overrides: { name?: string; description?: string | null } = {},
): Promise<CreatedEntity & { name: string }> {
  const res = await api.post('/api/skills', {
    data: {
      name: overrides.name ?? `Habilidade E2E ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      description: overrides.description ?? null,
    },
  });
  await expectOk(res, 'apiCreateSkill');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * A habilidade do catálogo do tenant com este nome; cria se não existe. O
 * catálogo do tenant novo já nasce com as habilidades padrão (ex.: "Pintura
 * facial"), e o POST de uma delas é 409 `Skill.AlreadyExists`.
 */
export async function apiFindOrCreateSkill(
  api: APIRequestContext,
  name: string,
): Promise<CreatedEntity & { name: string }> {
  const res = await api.get('/api/skills');
  await expectOk(res, 'GET /api/skills');
  const body = await res.json();
  const data = body.data ?? body;
  const items = (Array.isArray(data) ? data : (data.items ?? [])) as Array<CreatedEntity & { name: string }>;
  const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, '').toLowerCase();
  const found = items.find((s) => norm(s.name) === norm(name));
  return found ?? (await apiCreateSkill(api, { name }));
}

/** POST /api/collaborators/:id/skills — vincula uma habilidade do catálogo ao colaborador. */
export async function apiAddCollaboratorSkill(
  api: APIRequestContext,
  collaboratorId: string,
  skillId: string,
): Promise<CreatedEntity & { skillId: string }> {
  const res = await api.post(`/api/collaborators/${collaboratorId}/skills`, { data: { skillId } });
  await expectOk(res, 'apiAddCollaboratorSkill');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * POST /api/contact-identities — identidade de contato com um ou mais
 * WhatsApps (Etapa 68). Exige `feature_leads` ou `feature_whatsapp` no tenant.
 * O primeiro telefone da lista é o primário.
 */
export async function apiCreateContactIdentity(
  api: APIRequestContext,
  input: {
    displayName?: string;
    whatsappPhones: string[];
    /** Consentimento de todos os pontos (`ContactConsentStatus`); omitido = o default do back. */
    consentStatus?: 'Unknown' | 'OptIn' | 'OptOut';
    /** Cliente vinculado (a tela não vincula; só a API e a conversão de lead). */
    clientId?: string;
  },
): Promise<CreatedEntity & { displayName: string }> {
  const res = await api.post('/api/contact-identities', {
    data: {
      displayName: input.displayName ?? `Contato E2E ${Date.now()}`,
      source: 'Manual',
      isKnown: true,
      clientId: input.clientId ?? null,
      tags: null,
      notes: null,
      points: input.whatsappPhones.map((value, i) => ({
        type: 'Whatsapp',
        value,
        isPrimary: i === 0,
        consentStatus: input.consentStatus ?? null,
        isVerified: null,
      })),
    },
  });
  await expectOk(res, 'apiCreateContactIdentity');
  const body = await res.json();
  return body.data ?? body;
}

/**
 * PUT /api/ai/features/{code} — liga/desliga um card de IA do tenant (Central
 * de IA). Exige `feature_ai` no tenant (`enableFeatureFlagDirect`).
 */
export async function apiSetAiFeature(
  api: APIRequestContext,
  code: string,
  enabled: boolean,
  configJson: string | null = null,
): Promise<void> {
  const res = await api.put(`/api/ai/features/${code}`, { data: { enabled, configJson } });
  await expectOk(res, `apiSetAiFeature(${code})`);
}

/**
 * PUT /api/stock/locations/{id} trocando só o que o teste passa (endereço,
 * nome): lê o detalhe e regrava os demais campos como estão. Exige
 * `feature_stock`. O Local Principal ignora tipo e responsável na mutação.
 */
export async function apiUpdateStockLocation(
  api: APIRequestContext,
  locationId: string,
  changes: { name?: string; address?: Record<string, unknown> | null },
): Promise<void> {
  const getRes = await api.get(`/api/stock/locations/${locationId}`);
  await expectOk(getRes, 'GET /api/stock/locations/{id}');
  const body = await getRes.json();
  const current = (body.data ?? body) as {
    name: string;
    type: string;
    collaboratorId: string | null;
    address: Record<string, unknown> | null;
    notes: string | null;
    status: string;
  };
  const res = await api.put(`/api/stock/locations/${locationId}`, {
    data: {
      name: changes.name ?? current.name,
      type: current.type,
      collaboratorId: current.collaboratorId,
      address: changes.address !== undefined ? changes.address : current.address,
      notes: current.notes,
      status: current.status,
    },
  });
  await expectOk(res, 'apiUpdateStockLocation');
}

/**
 * PUT /api/events/{eventId}/departure-location — de onde sai o material da
 * festa (Etapa 219); `null` volta ao local da reserva. Exige `feature_stock`.
 */
export async function apiSetEventDepartureLocation(
  api: APIRequestContext,
  eventId: string,
  stockLocationId: string | null,
): Promise<void> {
  const res = await api.put(`/api/events/${eventId}/departure-location`, { data: { stockLocationId } });
  await expectOk(res, 'apiSetEventDepartureLocation');
}

/** POST /api/displacement-rules — regra ativa com uma faixa só, por km. `Cost` = o que a empresa gasta; `Charge` = o que o cliente paga. */
export async function apiCreateDisplacementRule(
  api: APIRequestContext,
  input: { name: string; purpose: 'Cost' | 'Charge'; amountPerKm: number },
): Promise<CreatedEntity> {
  const res = await api.post('/api/displacement-rules', {
    data: {
      name: input.name,
      roundTrip: true,
      perCollaborator: false,
      minimumCharge: 0,
      bands: [{ fromKm: 0, toKm: null, mode: 'PerKm', amount: input.amountPerKm }],
      purpose: input.purpose,
      status: 'Active',
    },
  });
  await expectOk(res, 'apiCreateDisplacementRule');
  const body = await res.json();
  return body.data ?? body;
}

/** POST /api/additional-cost-templates — custo adicional de valor fixo do cadastro. */
export async function apiCreateAdditionalCost(
  api: APIRequestContext,
  input: { name: string; amount: number; passThroughToClient?: boolean },
): Promise<CreatedEntity> {
  const res = await api.post('/api/additional-cost-templates', {
    data: { name: input.name, kind: 'Fixed', defaultAmount: input.amount, displacementRuleId: null, passThroughToClient: input.passThroughToClient ?? false },
  });
  await expectOk(res, 'apiCreateAdditionalCost');
  const body = await res.json();
  return body.data ?? body;
}

/** POST /api/budget-templates — modelo do "Resumo WhatsApp"; o padrão é um só por empresa. */
export async function apiCreateBudgetTemplate(
  api: APIRequestContext,
  input: { name: string; body: string; isDefault?: boolean },
): Promise<CreatedEntity> {
  const res = await api.post('/api/budget-templates', { data: { name: input.name, body: input.body, isDefault: input.isDefault ?? false } });
  await expectOk(res, 'apiCreateBudgetTemplate');
  const body = await res.json();
  return body.data ?? body;
}

/** POST /api/stock/locations — escritório ou depósito, sem responsável. Exige `feature_stock`. */
export async function apiCreateStockLocation(api: APIRequestContext, name: string): Promise<CreatedEntity> {
  const res = await api.post('/api/stock/locations', { data: { name, type: 'Office', collaboratorId: null, address: null, notes: null } });
  await expectOk(res, 'apiCreateStockLocation');
  const body = await res.json();
  return body.data ?? body;
}

/** O Local Principal da empresa: nasce sozinho na primeira entrada de estoque. */
export async function apiPrimaryStockLocationId(api: APIRequestContext): Promise<string> {
  const res = await api.get('/api/stock/locations');
  await expectOk(res, 'GET /api/stock/locations');
  const body = await res.json();
  const data = body.data ?? body;
  const items = (Array.isArray(data) ? data : data.items) as Array<{ id: string; isPrimary: boolean }>;
  const primary = items.find((l) => l.isPrimary);
  if (!primary) throw new Error('a empresa não tem Local Principal (dê uma entrada de estoque antes)');
  return primary.id;
}

/** POST /api/stock/reservations — reserva manual, sem validade. */
export async function apiCreateStockReservation(
  api: APIRequestContext,
  input: { productId: string; locationId: string; quantity: number; reason: string },
): Promise<void> {
  const res = await api.post('/api/stock/reservations', { data: { ...input, expiresAt: null } });
  await expectOk(res, 'apiCreateStockReservation');
}

/** O rascunho de entrada de compra, com o que o `apply` exige de volta. */
export interface PurchaseEntryDraft {
  id: string;
  rowVersion: number;
  selectedLineCount: number;
  selectedLinesTotal: number;
}

/** POST /api/stock/purchase-entries — rascunho digitado; linha com `productId` nasce marcada. */
export async function apiCreatePurchaseEntry(
  api: APIRequestContext,
  input: {
    supplierName: string;
    issuedAt: string;
    supplierDocument?: string;
    invoiceNumber?: string;
    lines: Array<{ quantity: number; unitPrice: number; productId?: string; rawDescription?: string }>;
  },
): Promise<PurchaseEntryDraft> {
  const res = await api.post('/api/stock/purchase-entries', {
    data: { ...input, lines: input.lines.map((l) => ({ ...l, selected: l.productId !== undefined })) },
  });
  await expectOk(res, 'apiCreatePurchaseEntry');
  const body = await res.json();
  return body.data ?? body;
}

/** POST /api/stock/purchase-entries/{id}/apply — ecoa o que o rascunho devolveu; lança a despesa em "Material". */
export async function apiApplyPurchaseEntry(api: APIRequestContext, entry: PurchaseEntryDraft): Promise<void> {
  const res = await api.post(`/api/stock/purchase-entries/${entry.id}/apply`, {
    data: {
      rowVersion: entry.rowVersion,
      expectedLineCount: entry.selectedLineCount,
      expectedLinesTotal: entry.selectedLinesTotal,
      expenseCategory: 'Material',
    },
  });
  await expectOk(res, 'apiApplyPurchaseEntry');
}

/** GET /api/clients — útil pra validar listagem após criar */
export async function apiListClients(api: APIRequestContext): Promise<{ items: CreatedEntity[] }> {
  const res = await api.get('/api/clients');
  await expectOk(res, 'apiListClients');
  const body = await res.json();
  return body.data ?? body;
}

/** GET /api/activities */
export async function apiListActivities(api: APIRequestContext): Promise<{ items: CreatedEntity[] }> {
  const res = await api.get('/api/activities');
  await expectOk(res, 'apiListActivities');
  const body = await res.json();
  return body.data ?? body;
}

/** GET /api/collaborators */
export async function apiListCollaborators(api: APIRequestContext): Promise<{ items: CreatedEntity[] }> {
  const res = await api.get('/api/collaborators');
  await expectOk(res, 'apiListCollaborators');
  const body = await res.json();
  return body.data ?? body;
}

export interface NotificationItem {
  id: string;
  type: string;
  title: string;
  message: string;
  contextEntityType: string | null;
  contextEntityId: string | null;
  createdAt: string;
  /** PE-C (Etapa 253) — aviso com ciência; `acknowledgedAt` nulo = ciência pendente. */
  requiresAcknowledgement?: boolean;
  acknowledgedAt?: string | null;
  /** Tipo do aviso de origem, nos avisos encaminhados (33/34). */
  forwardedType?: string | null;
  readAt?: string | null;
}

/** GET /api/notifications — as do usuário do contexto (o sino), as 50 mais recentes. */
export async function apiListNotifications(api: APIRequestContext): Promise<NotificationItem[]> {
  const res = await api.get('/api/notifications?pageSize=50');
  await expectOk(res, 'apiListNotifications');
  const body = await res.json();
  const data = body.data ?? body;
  return (Array.isArray(data) ? data : data.items) as NotificationItem[];
}
