import { APIRequestContext, APIResponse, Locator, Page, expect } from '@playwright/test';

import type { Lot } from '../seeds/lib/lot';
import { createReturnCheckProduct } from '../seeds/lib/return-check';
import { apiCreateActivity, apiSetSettingParameter } from './api-entities';
import { tenantDayPlus, uniqueSuffix } from './rain-plan';
import { PhotoFile, photoFile, postMultipart } from './rental-preparation';
import { assertOk, readJson } from './response';
import { setupAcceptedEvent } from './setup-flows';

/**
 * Conferência da volta (PLANO-CONFERENCIA-AO-GUARDAR): o que os specs FC-43 a FC-45,
 * 13.15 e 15.4 dividem. As quatro portas (locação e festa, escritório e Portal) têm as
 * mesmas rotas depois do endereço da conferência, então as funções recebem esse endereço.
 * Os cadastros (tipo e produto com passo "Ao guardar") são os da massa, em
 * `seeds/lib/return-check.ts`, com o `returnCheckLot` no lugar do lote.
 */

/** O que os cadastros da massa usam do lote: a API e o sufixo dos códigos. */
export function returnCheckLot(api: APIRequestContext): Lot {
  return { api, id: uniqueSuffix() } as Lot;
}

export const returnCheckUrl = {
  rental: (rentalId: string) => `/api/rentals/${rentalId}/return-check`,
  event: (eventId: string) => `/api/events/${eventId}/return-check`,
  portalRental: (rentalId: string) => `/api/portal/rental-returns/${rentalId}`,
  portalEvent: (eventId: string) => `/api/portal/my-events/${eventId}/return-check`,
};

export type ReturnOutcome = 'MinorWear' | 'Damaged' | 'TotallyDamaged' | 'Lost' | 'MissingParts' | 'NeedsCleaning';
export type ReturnCheckStatus = 'Pending' | 'Done' | 'Canceled';

export interface RentalReturnItem {
  id: string;
  source: 'Step' | 'Requirement';
  title: string;
  requiresPhoto: boolean;
  expectedCount: number | null;
  status: 'Pending' | 'Done' | 'NotApplicable';
  confirmedUnits: number | null;
  countedQuantity: number | null;
  doneByName: string | null;
  /** Só no Portal. */
  canUndo?: boolean;
}

export interface RentalReturnGroup {
  id: string;
  typeName: string;
  unitCount: number;
  presentUnitCount: number;
  items: RentalReturnItem[];
  units: Array<{
    rentalItemId: string;
    equipmentUnitId: string;
    assetCode: string;
    outcome: { outcome: ReturnOutcome; missingQuantity: number | null; notes: string | null; damageReportId?: string | null } | null;
  }>;
}

export interface RentalReturnCheck {
  exists: boolean;
  wouldOpen: boolean;
  id: string | null;
  status: ReturnCheckStatus | null;
  openedBy: string | null;
  dueAt: string | null;
  completedByName: string | null;
  mandatoryPendingCount: number;
  groups: RentalReturnGroup[];
  affectedRentals: Array<{ rentalId: string; rentalNumber: string; assetCodes: string[] }>;
}

export interface EventReturnGroup {
  id: string;
  productId: string;
  productName: string;
  expectedQuantity: number | null;
  presentQuantity: number | null;
  items: Array<{
    id: string;
    title: string;
    status: 'Pending' | 'Done' | 'NotApplicable';
    confirmedQuantity: number | null;
    doneByName: string | null;
    canUndo?: boolean;
  }>;
  outcomes: Array<{ id: string; outcome: ReturnOutcome; quantity: number; notes: string | null }>;
}

export interface EventReturnCheck {
  exists: boolean;
  wouldOpen: boolean;
  unavailableMessage: string | null;
  id: string | null;
  status: ReturnCheckStatus | null;
  openedBy: string | null;
  completedByName: string | null;
  groups: EventReturnGroup[];
  stockLines: Array<{ productId: string; notReturnedQuantity: number; result: 'Recorded' | 'AlreadyRecorded' | 'NoStockRecord' }>;
}

export async function apiGetReturnCheck<T = RentalReturnCheck>(api: APIRequestContext, url: string): Promise<T> {
  const res = await api.get(url);
  await assertOk(res, `GET ${url}`);
  return readJson<T>(res);
}

/** POST .../start, exigindo sucesso. */
export async function apiStartReturnCheck<T = RentalReturnCheck>(api: APIRequestContext, url: string): Promise<T> {
  const res = await api.post(`${url}/start`);
  await assertOk(res, `POST ${url}/start`);
  return readJson<T>(res);
}

export function groupOf(check: RentalReturnCheck, typeName: string): RentalReturnGroup {
  return check.groups.find((g) => g.typeName === typeName)!;
}

export function eventGroupOf(check: EventReturnCheck, productId: string): EventReturnGroup {
  return check.groups.find((g) => g.productId === productId)!;
}

export function itemOf<T extends { title: string }>(group: { items: T[] }, title: string): T {
  return group.items.find((i) => i.title === title)!;
}

/** PUT .../units/{rentalItemId}/outcome — resposta crua. */
export function putUnitOutcome(
  api: APIRequestContext,
  url: string,
  rentalItemId: string,
  input: { outcome: ReturnOutcome; itemId?: string; missingQuantity?: number; notes?: string },
): Promise<APIResponse> {
  return api.put(`${url}/units/${rentalItemId}/outcome`, {
    data: {
      outcome: input.outcome,
      itemId: input.itemId ?? null,
      missingQuantity: input.missingQuantity ?? null,
      notes: input.notes ?? null,
    },
  });
}

/** POST /api/events/{id}/return-check/outcomes (ou a do Portal), exigindo sucesso. */
export async function apiAddEventOutcome(
  api: APIRequestContext,
  url: string,
  input: { groupId: string; outcome: ReturnOutcome; quantity: number; notes?: string },
): Promise<void> {
  await assertOk(
    await api.post(`${url}/outcomes`, { data: { ...input, itemId: null, notes: input.notes ?? null } }),
    `POST ${url}/outcomes`,
  );
}

/** Confere tudo o que está pendente na locação; `counted` = quantas peças voltaram, pelo nome (omitida = todas). */
export async function apiResolveRentalReturnItems(
  api: APIRequestContext,
  rentalId: string,
  counted: Record<string, number> = {},
): Promise<void> {
  const url = returnCheckUrl.rental(rentalId);
  for (const group of (await apiGetReturnCheck(api, url)).groups) {
    for (const item of group.items.filter((i) => i.status === 'Pending')) {
      if (item.requiresPhoto) await apiUploadReturnPhoto(api, rentalId, item.id);
      const isStep = item.source === 'Step';
      await assertOk(
        await api.post(`${url}/items/${item.id}/complete`, {
          data: {
            status: 'Done',
            confirmedUnits: isStep ? group.presentUnitCount : null,
            countedQuantity: isStep ? null : (counted[item.title] ?? item.expectedCount),
            notes: null,
          },
        }),
        `conferir "${item.title}"`,
      );
    }
  }
}

/** Confere tudo o que está pendente na festa. */
export async function apiResolveEventReturnItems(api: APIRequestContext, url: string): Promise<void> {
  for (const group of (await apiGetReturnCheck<EventReturnCheck>(api, url)).groups) {
    for (const item of group.items.filter((i) => i.status === 'Pending')) {
      await assertOk(
        await api.post(`${url}/items/${item.id}/complete`, {
          data: { status: 'Done', confirmedQuantity: group.presentQuantity, notes: null },
        }),
        `conferir "${item.title}"`,
      );
    }
  }
}

/** POST .../complete, exigindo sucesso; devolve a conferência concluída. */
export async function apiCompleteReturnCheck<T = RentalReturnCheck>(api: APIRequestContext, url: string): Promise<T> {
  const res = await api.post(`${url}/complete`);
  await assertOk(res, `POST ${url}/complete`);
  return readJson<T>(res);
}

/** Foto do item da conferência (contexto `ReturnCheck`), pelo escritório. */
export async function apiUploadReturnPhoto(
  api: APIRequestContext,
  rentalId: string,
  itemId: string,
  file: PhotoFile = photoFile(),
): Promise<{ id: string }> {
  const res = await postMultipart(api, `/api/rentals/${rentalId}/photos`, { Context: 'ReturnCheck', TargetId: itemId }, file);
  await assertOk(res, 'foto do item da conferência');
  return readJson<{ id: string }>(res);
}

// ─────────────────────────── festa ───────────────────────────

export const COSTUME_STEP = 'Costura e botões inteiros';
export const TUNNEL_STEP = 'Tecido sem rasgo';
export const MAT_STEP = 'Seco antes de enrolar';

export interface PartyMaterial {
  activityId: string;
  costume: { id: string; name: string };
  tunnel: { id: string; name: string };
  mat: { id: string; name: string };
}

/**
 * Os três reutilizáveis que a festa confere na volta: a fantasia (vínculo "só checklist"
 * e 12 na lista), o túnel (vínculo sem quantidade) e o tapete em metros (só na lista da
 * festa, sem lançamento no estoque). O atraso do parâmetro sobe para 12 h: a conferência
 * da festa de hoje só abre quando o spec manda, e não pelo horário.
 */
export async function setupPartyMaterial(api: APIRequestContext): Promise<PartyMaterial> {
  await apiSetSettingParameter(api, 'EVENT_RETURN_CHECK_LAG_MINUTES', 720);
  const lot = returnCheckLot(api);
  const product = async (name: string, unit: string, title: string, stock?: number) => ({
    name: `${name} ${lot.id}`,
    id: await createReturnCheckProduct(lot, {
      name: `${name} ${lot.id}`,
      unit,
      unitCost: 25,
      stock,
      steps: [{ title, category: 'Safety', isMandatory: true, requiresPhoto: false, failAction: 'OpenDamage' }],
    }),
  });
  const costume = await product('Fantasia de pirata', 'un', COSTUME_STEP, 40);
  const tunnel = await product('Túnel de tecido', 'un', TUNNEL_STEP, 10);
  const mat = await product('Tapete de EVA', 'm', MAT_STEP);
  const activity = await apiCreateActivity(api, {
    activityProducts: [costume, tunnel].map(({ id }) => ({ productId: id, qtyPerChild: 1, isChecklistOnly: true })),
  });
  return { activityId: activity.id, costume, tunnel, mat };
}

/** Festa aceita (hoje, das 10:00 às 12:00, salvo outra janela) com 12 fantasias, o túnel e 6 m de tapete. */
export async function setupReturnParty(
  api: APIRequestContext,
  material: PartyMaterial,
  window: { eventDate?: string; startTime?: string; endTime?: string } = {},
): Promise<string> {
  const { eventId } = await setupAcceptedEvent(api, {
    activityIds: [material.activityId],
    budget: { eventDate: tenantDayPlus(0), startTime: '10:00', endTime: '12:00', childrenCount: 12, ...window },
  });
  await apiAddPartyMaterial(api, eventId, material, material.costume, 12, 'un');
  await apiAddPartyMaterial(api, eventId, material, material.mat, 6, 'm');
  return eventId;
}

/** Item a mais na lista de materiais da festa, com a quantidade a levar. */
export async function apiAddPartyMaterial(
  api: APIRequestContext,
  eventId: string,
  material: PartyMaterial,
  product: { id: string; name: string },
  quantity: number,
  unit: string,
): Promise<void> {
  await assertOk(
    await api.post(`/api/events/${eventId}/material-checklist/items`, {
      data: { activityId: material.activityId, title: product.name, quantity, unit, productId: product.id },
    }),
    'item da lista de materiais',
  );
}

export interface PortalConsumptionRecord {
  id: string;
  productId: string;
  predictedQuantity: number;
}

/** GET do lançamento de consumo do Portal ("Conferir material"). */
export async function apiPortalConsumption(portalApi: APIRequestContext, eventId: string): Promise<PortalConsumptionRecord[]> {
  const res = await portalApi.get(`/api/portal/my-events/${eventId}/material-consumption`);
  await assertOk(res, 'GET material-consumption (portal)');
  return (await readJson<{ records: PortalConsumptionRecord[] }>(res)).records;
}

// ─────────────────────────── tela ───────────────────────────

/** A aba "Conferência da volta" da locação, pelo link que o painel e os avisos usam. */
export async function openRentalReturnTab(page: Page, rentalId: string): Promise<Locator> {
  await page.goto(`/app/rentals/${rentalId}?tab=return-check`);
  const tab = page.getByTestId('rental-return-check-tab');
  await expect(tab).toBeVisible({ timeout: 30_000 });
  return tab;
}

/** A aba "Volta do material" da festa. */
export async function openEventReturnTab(page: Page, eventId: string): Promise<Locator> {
  await page.goto(`/app/events/${eventId}?tab=return-check`);
  const tab = page.getByTestId('event-return-check-tab');
  await expect(tab).toBeVisible({ timeout: 30_000 });
  return tab;
}

/** Abre um `mat-select` e escolhe a opção pelo texto exato. */
export async function pickOption(page: Page, testId: string, option: string): Promise<void> {
  await page.getByTestId(testId).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

/** Preenche o diálogo do problema da unidade (o mesmo no escritório e no Portal), sem registrar. */
export async function fillUnitProblem(
  page: Page,
  input: { assetCode: string; outcome: string; notes?: string; missingQuantity?: number; photo?: boolean },
): Promise<void> {
  await expect(page.getByTestId('return-outcome-title')).toBeVisible();
  await pickOption(page, 'return-outcome-unit', input.assetCode);
  await pickOption(page, 'return-outcome-outcome', input.outcome);
  if (input.missingQuantity) {
    await page.getByTestId('return-outcome-missing-quantity').fill(String(input.missingQuantity));
  }
  if (input.notes) await page.getByTestId('return-outcome-notes').fill(input.notes);
  if (input.photo) await page.getByTestId('return-outcome-photos-input').setInputFiles(photoFile());
}

/** Registra o problema já preenchido e espera o diálogo fechar. */
export async function submitUnitProblem(page: Page): Promise<void> {
  await page.getByTestId('return-outcome-submit').click();
  await expect(page.getByTestId('return-outcome-title')).toBeHidden();
}
