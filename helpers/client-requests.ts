import { APIRequestContext, APIResponse, Page, expect } from '@playwright/test';

import { assertOk, readJson } from './response';

/**
 * Pré-condições e leituras dos pedidos do cliente
 * (`docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md`): `tests/3-equipe/3.5`,
 * `tests/5-orcamento/5.13`, `tests/6-eventos/6.26` a `6.29`,
 * `tests/7-escalacao/7.7` e `7.8`, `tests/9-contratos/9.15` e
 * `tests/13-portal-colaborador/13.13` e `13.14`. Os tipos são os do catálogo que
 * toda empresa recebe, achados pelo nome.
 */

export interface ClientRequestType {
  id: string;
  name: string;
}

/** O conteúdo de um pedido; o que falta vai nulo, e a força é "Obrigatório". */
export interface ClientRequestInput {
  selectedOptions?: string[];
  description?: string;
  targetCollaboratorId?: string;
  targetSkillId?: string;
  targetGameId?: string;
  strength?: 'Mandatory' | 'Preference';
  visibleToTeam?: boolean;
}

/** Um pedido da festa ou do orçamento (o que os specs leem). */
export interface ClientRequest {
  id: string;
  typeName: string;
  category: string;
  selectedOptions: string[];
  description: string | null;
  strength: string;
  visibleToTeam: boolean;
  status: 'Open' | 'Met' | 'NotMet' | null;
  statusReason: string | null;
  staffingWarning: string | null;
}

export async function apiListRequestTypes(api: APIRequestContext): Promise<ClientRequestType[]> {
  const res = await api.get('/api/client-request-types');
  await assertOk(res, 'GET /api/client-request-types');
  return readJson<ClientRequestType[]>(res);
}

/** O id do tipo do catálogo pelo nome ("Cor da roupa da equipe"). */
export async function apiRequestTypeId(api: APIRequestContext, name: string): Promise<string> {
  const type = (await apiListRequestTypes(api)).find((t) => t.name === name);
  if (!type) throw new Error(`Tipo de pedido "${name}" fora do catálogo da empresa`);
  return type.id;
}

/** Tipo próprio da categoria "Outro", para a anotação que só o gestor lê. */
export async function apiCreateRequestType(api: APIRequestContext, name: string): Promise<void> {
  const res = await api.post('/api/client-request-types', {
    data: {
      category: 'Other',
      name,
      options: [],
      multipleOptions: false,
      defaultStrength: 'Mandatory',
      defaultVisibleToTeam: false,
    },
  });
  await assertOk(res, `POST /api/client-request-types (${name})`);
}

/** Corpo de um pedido, sem o tipo (o PUT da festa não o leva). */
export function clientRequestBody(input: ClientRequestInput): Record<string, unknown> {
  return {
    selectedOptions: input.selectedOptions ?? [],
    description: input.description ?? null,
    targetCollaboratorId: input.targetCollaboratorId ?? null,
    targetSkillId: input.targetSkillId ?? null,
    targetGameId: input.targetGameId ?? null,
    strength: input.strength ?? 'Mandatory',
    visibleToTeam: input.visibleToTeam ?? false,
  };
}

// ─────────────────────────── festa ───────────────────────────

export function eventRequestsUrl(eventId: string): string {
  return `/api/events/${eventId}/client-requests`;
}

export async function apiListEventRequests(api: APIRequestContext, eventId: string): Promise<ClientRequest[]> {
  const res = await api.get(eventRequestsUrl(eventId));
  await assertOk(res, 'GET client-requests da festa');
  return (await readJson<{ items: ClientRequest[] }>(res)).items;
}

/** O pedido do tipo dado na festa; falha se não houver. */
export async function apiEventRequest(api: APIRequestContext, eventId: string, typeName: string): Promise<ClientRequest> {
  const request = (await apiListEventRequests(api, eventId)).find((r) => r.typeName === typeName);
  expect(request, `pedido "${typeName}" na festa`).toBeDefined();
  return request!;
}

/** Registra o pedido na festa e devolve o id. */
export async function apiAddEventRequest(
  api: APIRequestContext,
  eventId: string,
  typeName: string,
  input: ClientRequestInput = {},
): Promise<string> {
  const typeId = await apiRequestTypeId(api, typeName);
  const res = await api.post(eventRequestsUrl(eventId), { data: { typeId, ...clientRequestBody(input) } });
  await assertOk(res, `POST client-requests (${typeName})`);
  return (await apiEventRequest(api, eventId, typeName)).id;
}

export async function apiUpdateEventRequest(
  api: APIRequestContext,
  eventId: string,
  requestId: string,
  input: ClientRequestInput,
): Promise<void> {
  const res = await api.put(`${eventRequestsUrl(eventId)}/${requestId}`, { data: clientRequestBody(input) });
  await assertOk(res, 'PUT client-requests da festa');
}

/** O gestor marca o pedido como não atendido. */
export async function apiMarkNotMet(
  api: APIRequestContext,
  eventId: string,
  requestId: string,
  reason: string,
): Promise<void> {
  const res = await api.post(`${eventRequestsUrl(eventId)}/${requestId}/outcome`, {
    data: { outcome: 'NotMet', reason },
  });
  await assertOk(res, 'POST outcome do pedido');
}

// ─────────────────────────── orçamento ───────────────────────────

export function budgetRequestsUrl(budgetId: string): string {
  return `/api/budgets/${budgetId}/client-requests`;
}

/** PUT do estado completo dos pedidos do orçamento, cru, para o teste ler a recusa. */
export async function putBudgetRequests(
  api: APIRequestContext,
  budgetId: string,
  items: Array<{ typeId: string } & ClientRequestInput>,
): Promise<APIResponse> {
  return api.put(budgetRequestsUrl(budgetId), {
    data: { items: items.map(({ typeId, ...input }) => ({ id: null, typeId, ...clientRequestBody(input) })) },
  });
}

/** Grava os pedidos do orçamento em rascunho, pelo nome do tipo. */
export async function apiSetBudgetRequests(
  api: APIRequestContext,
  budgetId: string,
  items: Array<{ typeName: string } & ClientRequestInput>,
): Promise<void> {
  const types = await apiListRequestTypes(api);
  const withIds = items.map(({ typeName, ...input }) => {
    const type = types.find((t) => t.name === typeName);
    if (!type) throw new Error(`Tipo de pedido "${typeName}" fora do catálogo da empresa`);
    return { typeId: type.id, ...input };
  });
  await assertOk(await putBudgetRequests(api, budgetId, withIds), 'PUT client-requests do orçamento');
}

export async function apiListBudgetRequests(api: APIRequestContext, budgetId: string): Promise<ClientRequest[]> {
  const res = await api.get(budgetRequestsUrl(budgetId));
  await assertOk(res, 'GET client-requests do orçamento');
  return (await readJson<{ items: ClientRequest[] }>(res)).items;
}

// ─────────────────────────── tela ───────────────────────────

/** Abre o detalhe da festa direto na aba "Pedidos do cliente" (`?tab=client-requests`). */
export async function openClientRequestsTab(page: Page, eventId: string): Promise<void> {
  await page.goto(`/app/events/${eventId}?tab=client-requests`);
  await expect(page.getByTestId('client-requests-tab')).toBeVisible({ timeout: 20_000 });
}

/**
 * Registra um pedido pelo diálogo do editor (o mesmo na festa e no orçamento),
 * com os padrões do tipo. A opção vale para o tipo de opção única.
 */
export async function addRequestByDialog(
  page: Page,
  typeName: string,
  input: { option?: string; collaborator?: { id: string; name: string } } = {},
): Promise<void> {
  await page.getByTestId('client-requests-add').click();
  await page.getByTestId('client-request-dialog-type').click();
  await page.getByRole('option', { name: typeName, exact: true }).click();
  if (input.collaborator) {
    await page.getByTestId('client-request-dialog-target').fill(input.collaborator.name);
    await page.getByTestId(`client-request-dialog-target-option-${input.collaborator.id}`).click();
  }
  if (input.option) {
    await page.getByTestId('client-request-dialog-option').click();
    await page.getByRole('option', { name: input.option, exact: true }).click();
  }
  await page.getByTestId('client-request-dialog-save').click();
  await expect(page.getByTestId('client-request-dialog-save')).toHaveCount(0);
}
