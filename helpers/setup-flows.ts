import { APIRequestContext, Browser, BrowserContext, Page, request as playwrightRequest } from '@playwright/test';
import { apiCreateActivity, apiCreateClient, apiCreateCollaborator } from './api-entities';
import {
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiCreatePaymentPlan,
  apiGetPaymentSummary,
  apiIssueEventFormLink,
  apiPatchEvent,
  apiRegisterPayment,
  apiSendBudget,
  CreateBudgetInput,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  publicAcceptBody,
} from './api-event-flow';
import {
  completeEventInThePastDirect,
  createRoleWithoutPermissionsDirect,
  enableFeatureFlagDirect,
  seedBirthdayCampaignDirect,
  seedCollaboratorPortalUserDirect,
  seedUserWithRoleDirect,
} from './db-helper';
import { fakeClicksign } from './fake-providers';
import { addSessionToContext, loginViaApi } from './api-client';
import { assertOk, readJson } from './response';

const BACK_URL = process.env.BACK_URL ?? 'https://localhost:1501';
const FRONT_URL = process.env.FRONT_URL ?? 'http://localhost:4200';
const DAY_MS = 86_400_000;

/** `iso` (YYYY-MM-DD) deslocada de `days` dias. */
function shiftIsoDate(iso: string, days: number): string {
  return new Date(new Date(`${iso}T00:00:00Z`).getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Data em que o orçamento de uma festa em `eventDate` pode nascer, e quantos
 * dias ela foi adiantada. A validade do orçamento fica entre hoje e a véspera
 * da festa; o "hoje" do back é a data UTC ou a do tenant (Brasília), que nunca
 * passa da UTC. Véspera antes da data UTC de hoje não tem validade possível:
 * a festa de hoje (domingo do card da Home) e a de amanhã de sexta das 21:00
 * à meia-noite de Brasília, quando o UTC já virou sábado. Essas nascem em hoje
 * UTC + 2 e voltam para a data pedida depois do aceite.
 */
function budgetDateFor(eventDate: string): { date: string; shiftDays: number } {
  const utcToday = new Date().toISOString().slice(0, 10);
  if (shiftIsoDate(eventDate, -1) >= utcToday) return { date: eventDate, shiftDays: 0 };
  const safe = shiftIsoDate(utcToday, 2);
  const shiftDays = Math.round((Date.parse(`${safe}T00:00:00Z`) - Date.parse(`${eventDate}T00:00:00Z`)) / DAY_MS);
  return { date: safe, shiftDays };
}

/**
 * Cria a cadeia completa cliente -> atividade -> orcamento -> envio ->
 * aceite publico (sem fixture) e devolve o eventId resultante + ids
 * intermediarios. Elimina ~17 linhas de duplicacao em 6.x, 7.x, 9.x, 10.x.
 *
 * Uso:
 *   const { eventId, clienteId, orcamentoId } = await setupAcceptedEvent(authApi);
 *
 * `opts.clientId` reaproveita um cliente existente (duas festas do mesmo
 * cliente); `opts.budget` troca data, horário e crianças do orçamento.
 * `opts.activityIds` usa atividades já criadas (com requisito de habilidade ou
 * insumo) no lugar de uma nova. Com `opts.budget.address`, o aceite manda
 * `address: null` e o evento herda o endereço estruturado do orçamento (com a
 * coordenada); sem ele, o corpo padrão do aceite.
 *
 * Festa cuja véspera já passou na data UTC (hoje; amanhã de sexta à noite em
 * Brasília) não nasce por orçamento: o orçamento sai numa data segura e o
 * evento volta para `opts.budget.eventDate` por `PATCH /api/events/{id}` depois
 * do aceite (`budgetDateFor`). Vale com o back validando pela data UTC ou pela
 * do tenant.
 */
export async function setupAcceptedEvent(
  api: APIRequestContext,
  opts: {
    clientId?: string;
    activityIds?: string[];
    budget?: Partial<Omit<CreateBudgetInput, 'clientId' | 'activityIds'>>;
  } = {},
): Promise<{
  eventId: string;
  clienteId: string;
  atividadeId: string;
  orcamentoId: string;
  budgetTotal: number;
  /** Token cru do link público do orçamento (o cliente reabre o link aceito: 5.3 CF-04). */
  publicToken: string;
}> {
  const clienteId = opts.clientId ?? (await apiCreateClient(api)).id;
  const activityIds = opts.activityIds ?? [(await apiCreateActivity(api)).id];
  const wantedDate = opts.budget?.eventDate;
  const relocation = wantedDate ? budgetDateFor(wantedDate) : { date: undefined, shiftDays: 0 };
  const endDate = opts.budget?.eventEndDate;
  const orcamento = await apiCreateBudget(api, {
    ...opts.budget,
    ...(relocation.shiftDays > 0
      ? {
          eventDate: relocation.date,
          eventEndDate: endDate ? shiftIsoDate(endDate, relocation.shiftDays) : undefined,
        }
      : {}),
    clientId: clienteId,
    activityIds,
  });
  const sent = await apiSendBudget(api, orcamento.id);
  const token = extractTokenFromPublicUrl(sent.publicUrl);

  const acceptBody = opts.budget?.address
    ? { ...publicAcceptBody(), address: null }
    : publicAcceptBody();

  const publicApi = await createPublicApiContext();
  try {
    const aceito = await apiAcceptPublicBudget(publicApi, token, acceptBody);
    // Só a data: o domínio desloca o fim mantendo a diferença de dias.
    if (relocation.shiftDays > 0 && wantedDate) {
      await apiPatchEvent(api, aceito.eventId, { eventDate: wantedDate });
    }
    return {
      eventId: aceito.eventId,
      clienteId,
      atividadeId: activityIds[0]!,
      orcamentoId: orcamento.id,
      budgetTotal: (orcamento as unknown as { total?: number }).total ?? 0,
      publicToken: token,
    };
  } finally {
    await publicApi.dispose();
  }
}

/**
 * Festa aceita e QUITADA numa parcela única: plano com uma parcela do total
 * do evento e um Pix do mesmo valor nela. É a pré-condição do crédito ao
 * cliente (Etapa 198), que só devolve o que já foi pago na parcela.
 */
export async function setupPaidEvent(
  api: APIRequestContext,
  opts: Parameters<typeof setupAcceptedEvent>[1] = {},
): Promise<{
  eventId: string;
  clienteId: string;
  installmentId: string;
  total: number;
  orcamentoId: string;
  publicToken: string;
}> {
  const { eventId, clienteId, orcamentoId, publicToken } = await setupAcceptedEvent(api, opts);
  const { eventTotal } = await apiGetPaymentSummary(api, eventId);
  const due = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const plan = await apiCreatePaymentPlan(api, eventId, [
    { order: 1, label: 'Parcela única', expectedAmount: eventTotal, dueDate: due },
  ]);
  const installmentId = plan.installments[0]!.id;
  await apiRegisterPayment(api, eventId, { amount: eventTotal, method: 'Pix', installmentId });
  return { eventId, clienteId, installmentId, total: eventTotal, orcamentoId, publicToken };
}

/**
 * Contrato em rascunho de um evento aceito: aceite -> template + cláusula
 * ativos -> create contract. Ainda não enviado para assinatura. Liga
 * `feature_digital_signature` para o envio que o chamador fizer depois.
 *
 * [ALERTA] A ligação é por SQL e só vale se a empresa ainda não leu
 * entitlements no teste (cache de 60 s, ver `enableFeatureFlagDirect`). Spec que
 * envia para assinatura digital e chama antes algo que lê (orçamento, festa,
 * agenda) liga `feature_digital_signature` ele mesmo, na primeira linha.
 */
export async function setupDraftContract(
  api: APIRequestContext,
  tenantId: string,
  templateName?: string,
): Promise<{ contractId: string; eventId: string; templateId: string; clienteId: string }> {
  enableFeatureFlagDirect(tenantId, 'feature_digital_signature');
  const { eventId, clienteId } = await setupAcceptedEvent(api);
  const templateId = await apiCreateActiveContractTemplate(api, { name: templateName });

  // Contract
  const contractRes = await api.post('/api/contracts', {
    data: { eventId, templateId },
  });
  await assertOk(contractRes, 'POST /api/contracts');
  const contract = await readJson<{ id: string }>(contractRes);
  return { contractId: contract.id, eventId, templateId, clienteId };
}

/**
 * Modelo de contrato ATIVO com uma cláusula ativa (layout do catálogo). O
 * corpo da cláusula pode levar variáveis do catálogo (`{locacao.itens}`,
 * Etapa 325). `name`: o nome do modelo na tela (a massa passa um legível, com
 * o id do lote); sem ele, "Template E2E <hora>". Devolve o id do modelo.
 */
export async function apiCreateActiveContractTemplate(
  api: APIRequestContext,
  clause: { bodyHtml?: string; bodyPlain?: string; name?: string } = {},
): Promise<string> {
  const bodyHtml = clause.bodyHtml ?? '<p>Clausula de teste.</p>';
  const bodyPlain = clause.bodyPlain ?? 'Clausula de teste.';

  // Layout pra usar como base do template
  const layoutsRes = await api.get('/api/contract-layouts');
  await assertOk(layoutsRes, 'GET /api/contract-layouts');
  const layoutsBody = (await layoutsRes.json()) as
    | { data?: Array<{ key: string }> | { items: Array<{ key: string }> } }
    | Array<{ key: string }>;
  const layoutsArr = Array.isArray(layoutsBody)
    ? layoutsBody
    : Array.isArray(layoutsBody.data)
      ? layoutsBody.data
      : (layoutsBody.data as { items: Array<{ key: string }> })?.items ?? [];
  const layoutKey = layoutsArr[0]?.key;
  if (!layoutKey) {
    throw new Error('Catalogo de layouts vazio — back nao seedou ContractLayouts');
  }

  // Template
  const tplRes = await api.post('/api/contract-templates', {
    data: {
      name: clause.name ?? `Template E2E ${Date.now()}`,
      description: 'Template setupFormalizedContract',
      type: 'ClientIndividual',
      layoutKey,
      header: 'Cabecalho',
      footer: 'Rodape',
      showLogo: true,
    },
  });
  await assertOk(tplRes, 'POST /api/contract-templates');
  const template = await readJson<{ id: string }>(tplRes);

  // Clausula minima ativa
  const clauseRes = await api.post('/api/clauses', {
    data: {
      title: `Clausula E2E ${Date.now()}`,
      category: 'Geral',
      // `ClauseApplicability` é flags e o DTO recebe o número (1 = pessoa física).
      applicableTo: 1,
      isRequired: false,
      suggestedOrder: 1,
      bodyHtml,
      bodyPlain,
    },
  });
  await assertOk(clauseRes, 'POST /api/clauses');
  const created = await readJson<{ id: string }>(clauseRes);

  const issueRes = await api.post(`/api/clauses/${created.id}/versions`, {
    data: { bodyHtml, bodyPlain },
  });
  await assertOk(issueRes, 'POST clause version');
  const issued = await readJson<{ id?: string; versionId?: string }>(issueRes);
  const versionId = issued.id ?? issued.versionId;
  if (!versionId) throw new Error('Issue version nao devolveu id');

  await assertOk(
    await api.post(`/api/clauses/${created.id}/versions/${versionId}/activate`),
    'activate clause version',
  );
  await assertOk(
    await api.put(`/api/contract-templates/${template.id}/clauses`, {
      data: { clauses: [{ clauseId: created.id, order: 1 }] },
    }),
    'PUT template clauses',
  );
  await assertOk(
    await api.post(`/api/contract-templates/${template.id}/activate`),
    'activate template',
  );
  return template.id;
}

/**
 * Setup completo de contrato Formalized: `setupDraftContract` -> send digital
 * signature -> webhook 'sign' via fake ClickSign HMAC real. Devolve
 * contractId + envelope + eventId.
 *
 * Substitui ~80 linhas duplicadas em 9.3, 9.4 e futuros specs que
 * precisam de contrato assinado.
 *
 * Requer: `feature_digital_signature` ativo (helper ativa automaticamente).
 */
export async function setupFormalizedContract(
  api: APIRequestContext,
  tenantId: string,
  templateName?: string,
): Promise<{
  contractId: string;
  eventId: string;
  templateId: string;
  envelope: { providerDocumentKey: string; providerSignerKey?: string };
}> {
  const { contractId, eventId, templateId } = await setupDraftContract(api, tenantId, templateName);
  const contract = { id: contractId };

  // Envia pra assinatura digital
  await assertOk(
    await api.post(`/api/contracts/${contract.id}/digital-signature/send`, {
      data: {
        signerName: 'Cliente E2E',
        signerEmail: 'cliente@e2e.test',
        deliveryChannel: 'Email',
        message: 'Por favor, assine.',
      },
    }),
    'POST send digital-signature',
  );

  // Le envelope pra pegar providerDocumentKey
  const envRes = await api.get(`/api/contracts/${contract.id}/digital-signature`);
  await assertOk(envRes, 'GET digital-signature envelope');
  const envelope = await readJson<{
    providerDocumentKey: string;
    providerSignerKey?: string;
  }>(envRes);

  // Webhook sign via fake ClickSign HMAC -> back formaliza contrato
  const trigger = await fakeClicksign.triggerWebhook({
    event: 'sign',
    providerDocumentKey: envelope.providerDocumentKey,
    providerSignerKey: envelope.providerSignerKey,
  });
  if (trigger.backStatus !== 200) {
    throw new Error(`webhook sign retornou ${trigger.backStatus}: ${trigger.backBody}`);
  }

  return {
    contractId: contract.id,
    eventId,
    templateId,
    envelope,
  };
}

/** Sessão de um usuário logado pela API (papel do tenant ou Portal). */
export interface RoleSession {
  /** API autenticada como o usuário; o chamador faz `dispose()`. */
  api: APIRequestContext;
  tokens: { accessToken: string; refreshToken: string };
  email: string;
}

async function loginAndContext(email: string, password: string): Promise<RoleSession> {
  const anon = await playwrightRequest.newContext({
    baseURL: BACK_URL,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { 'Content-Type': 'application/json' },
  });
  const tokens = await loginViaApi(anon, email, password).finally(() => anon.dispose());
  const api = await playwrightRequest.newContext({
    baseURL: BACK_URL,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.accessToken}` },
  });
  return { api, tokens, email };
}

/** Página num contexto de navegador próprio, já logada com os tokens dados. */
export interface SessionPage {
  page: Page;
  context: BrowserContext;
}

/**
 * Abre um contexto de navegador NOVO com a sessão destes tokens (molde do
 * `13.4` e do `1.3`): o jar dele não tem o cookie do `authPage`, então a
 * sessão não se mistura com a do admin. Etapa 232: a sessão entra pelo cookie
 * de refresh (`addSessionToContext`), e o boot do front renova. O chamador
 * fecha com `context.close()`.
 */
export async function openSessionPage(
  browser: Browser,
  tokens: { accessToken: string; refreshToken: string },
): Promise<SessionPage> {
  const context = await browser.newContext({ baseURL: FRONT_URL, ignoreHTTPSErrors: true });
  await addSessionToContext(context, tokens.refreshToken);
  return { page: await context.newPage(), context };
}

/**
 * Usuário de verdade com o papel dado no tenant (não stub de permissão):
 * `seedUserWithRoleDirect` + login pela API. Para navegar como ele, abra a
 * página com `openSessionPage(browser, session.tokens)`.
 */
export async function loginAsRole(
  tenantId: string,
  role: 'Owner' | 'Admin' | 'Manager' | 'Financial',
): Promise<RoleSession> {
  const user = seedUserWithRoleDirect({ tenantId, role, emailPrefix: role.toLowerCase() });
  return loginAndContext(user.email, user.password);
}

/** Usuário com tudo o que o Dono pode, menos as permissions dadas (`pricing.viewmargin`, `events.read`…). */
export async function loginWithoutPermissions(tenantId: string, permissions: string[]): Promise<RoleSession> {
  const role = createRoleWithoutPermissionsDirect(permissions);
  const user = seedUserWithRoleDirect({ tenantId, role, emailPrefix: 'restrito' });
  return loginAndContext(user.email, user.password);
}

/** Roda `run` com uma página logada com a sessão dada, e fecha a página e a API no fim. */
export async function withSessionPage(
  browser: Browser,
  session: RoleSession,
  run: (page: Page) => Promise<void>,
): Promise<void> {
  const view = await openSessionPage(browser, session.tokens);
  try {
    await run(view.page);
  } finally {
    await view.context.close();
    await session.api.dispose();
  }
}

/**
 * Login no Portal de um colaborador JÁ existente (o `setupPortalUser` cria um
 * novo): usuário `CollaboratorPortal` semeado por SQL + login pela API.
 */
export async function loginPortalCollaborator(tenantId: string, collaboratorId: string): Promise<RoleSession> {
  const user = seedCollaboratorPortalUserDirect({ tenantId, collaboratorId });
  return loginAndContext(user.email, user.password);
}

/** POST /api/portal/availability/overrides — o colaborador declara que NÃO está disponível no dia. */
export async function portalDeclareUnavailable(
  portalApi: APIRequestContext,
  date: string,
  reason = 'Indisponível (E2E)',
): Promise<void> {
  const res = await portalApi.post('/api/portal/availability/overrides', {
    data: { date, isAvailable: false, reason },
  });
  await assertOk(res, 'POST /api/portal/availability/overrides');
}

/** POST /api/portal/my-events/{id}/decline — o colaborador recusa a escalação. */
export async function portalDeclineEvent(
  portalApi: APIRequestContext,
  eventId: string,
  reason = 'Não vou conseguir (E2E)',
): Promise<void> {
  const res = await portalApi.post(`/api/portal/my-events/${eventId}/decline`, { data: { reason } });
  await assertOk(res, 'POST /api/portal/my-events/{id}/decline');
}

/**
 * Cria Collaborator (via admin) + User CollaboratorPortal (via SQL com
 * hash reusado do superadmin) e faz login (`loginAndContext`). Devolve um
 * APIRequestContext ja autenticado como portal user + o collaboratorId.
 *
 * IMPORTANTE: o caller eh responsavel por chamar `.dispose()` no
 * `portalApi` retornado pra evitar leak.
 *
 * Substitui ~30 linhas duplicadas em 13.spec.
 */
export async function setupPortalUser(
  authApi: APIRequestContext,
  tenantId: string,
): Promise<{
  portalApi: APIRequestContext;
  collaboratorId: string;
  email: string;
  /** Tokens do usuário de portal; `refreshToken` é o do cookie, para `addSessionToContext` (UI do Portal). */
  tokens: { accessToken: string; refreshToken: string };
  /**
   * Mantido para os chamadores antigos: o contexto anônimo do login já é
   * descartado pelo `loginAndContext`, então não há nada a liberar.
   */
  publicApiDispose: () => Promise<void>;
}> {
  const colab = await apiCreateCollaborator(authApi);
  const portalUser = seedCollaboratorPortalUserDirect({
    tenantId,
    collaboratorId: colab.id,
  });
  const session = await loginAndContext(portalUser.email, portalUser.password);

  return {
    portalApi: session.api,
    collaboratorId: colab.id,
    email: portalUser.email,
    tokens: session.tokens,
    publicApiDispose: async () => {},
  };
}

/**
 * Campanha "Festa de novo" sugerida, com a festa concluída e o consentimento no
 * formulário: aprovar e regerar reconferem os dois e, sem eles, o back responde
 * 409 `BirthdayCampaign.ContactNotAllowed`. A criança faz `ageTurning`
 * anos (omitida: 6) daqui a 70 dias. A festa fica concluída ontem.
 */
export async function suggestedBirthdayCampaign(
  api: APIRequestContext,
  input: { tenantId: string; clientId: string; child: string; ageTurning?: number; messageText: string },
): Promise<{ campaignId: string; eventId: string }> {
  const ageTurning = input.ageTurning ?? 6;
  const birth = new Date(Date.now() + 70 * 86_400_000);
  birth.setUTCFullYear(birth.getUTCFullYear() - ageTurning);
  const honoreeBirthDate = birth.toISOString().slice(0, 10);
  const { eventId } = await setupAcceptedEvent(api, { clientId: input.clientId });
  const { token } = await apiIssueEventFormLink(api, eventId);
  const publicApi = await createPublicApiContext();
  try {
    await assertOk(
      await publicApi.put(`/api/public/events/${token}/form`, {
        data: { birthdayChildName: input.child, birthdayChildBirthDate: honoreeBirthDate, reengagementConsent: true, isConfirmed: true },
      }),
      'formulário com o consentimento (massa da campanha de aniversário)',
    );
  } finally {
    await publicApi.dispose();
  }
  completeEventInThePastDirect(eventId, 24);
  const campaignId = seedBirthdayCampaignDirect({
    tenantId: input.tenantId,
    clientId: input.clientId,
    sourceEventId: eventId,
    honoreeFirstName: input.child,
    honoreeBirthDate,
    ageTurning,
    messageText: input.messageText,
  });
  return { campaignId, eventId };
}
