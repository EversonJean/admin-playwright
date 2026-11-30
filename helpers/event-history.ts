import { APIRequestContext, APIResponse, Locator, Page, expect } from '@playwright/test';
import { assertOk, readJson } from './response';

/**
 * Pré-condições e leituras dos specs do histórico do evento
 * (`docs/implementar/PLANO-HISTORICO-DO-EVENTO.md`, HE-A a HE-F):
 * `tests/fluxos-completos/37-historico-do-evento-*`, `tests/12-dashboard/12.4`
 * e os casos do resumo ao cliente no `tests/5-orcamento/5.3`.
 *
 * A trilha se lê pela API (`GET /api/events/{id}/history`, o mesmo contrato da
 * aba) e pela tela (`/app/events/{id}?tab=history`). A frase da tela é a do
 * `ACTIVITY_LABELS` do front; o spec a compara pelo texto exato.
 */

// ─────────────────────────── contratos (o que o spec lê) ───────────────────────────

export type ActivityActorKind = 'User' | 'Client' | 'Collaborator' | 'System' | 'Ai';

/** `EventActivityDto`. */
export interface EventActivity {
  id: string;
  occurredAt: string;
  type: string;
  category: string;
  actorKind: ActivityActorKind;
  actorName: string;
  actorId?: string | null;
  params: Record<string, unknown> | null;
  paramsHidden: boolean;
  noteText: string | null;
  isReconstructed: boolean;
  correlationId: string | null;
}

/** `EventHistoryDto`: uma página da trilha, mais recente primeiro. */
export interface EventHistory {
  budgetCreatedAt: string | null;
  items: EventActivity[];
  nextCursor: string | null;
  hiddenCategories?: string[];
}

/** Item do resumo ao cliente (`PublicBudgetActivityDto.Items`). */
export interface PublicActivityItem {
  occurredAt: string;
  type: string;
  params: Record<string, unknown> | null;
}

// ─────────────────────────── API ───────────────────────────

/** GET /api/events/{id}/history — cru, para o teste afirmar 403/404. */
export function getEventHistory(
  api: APIRequestContext,
  eventId: string,
  query: { category?: string; actorKind?: string; pageSize?: number } = {},
): Promise<APIResponse> {
  const params = new URLSearchParams();
  if (query.category) params.set('category', query.category);
  if (query.actorKind) params.set('actorKind', query.actorKind);
  params.set('pageSize', String(query.pageSize ?? 100));
  return api.get(`/api/events/${eventId}/history?${params.toString()}`);
}

export async function apiGetEventHistory(
  api: APIRequestContext,
  eventId: string,
  query: { category?: string; actorKind?: string } = {},
): Promise<EventHistory> {
  const res = await getEventHistory(api, eventId, query);
  await assertOk(res, 'GET /api/events/{id}/history');
  return readJson<EventHistory>(res);
}

/** Os registros de um tipo, na ordem da trilha (mais recente primeiro). */
export async function historyOfType(api: APIRequestContext, eventId: string, type: string): Promise<EventActivity[]> {
  return (await apiGetEventHistory(api, eventId)).items.filter((i) => i.type === type);
}

/** Espera o registro de um tipo aparecer (gravação por webhook ou worker) e o devolve. */
export async function waitForHistoryType(
  api: APIRequestContext,
  eventId: string,
  type: string,
  timeout = 30_000,
): Promise<EventActivity> {
  let found: EventActivity | undefined;
  await expect
    .poll(
      async () => {
        found = (await historyOfType(api, eventId, type))[0];
        return found ? found.type : null;
      },
      { timeout, message: `registro ${type} no histórico do evento ${eventId}` },
    )
    .toBe(type);
  return found!;
}

/** POST /api/events/{id}/history/notes — cru. */
export function postEventNote(api: APIRequestContext, eventId: string, text: string): Promise<APIResponse> {
  return api.post(`/api/events/${eventId}/history/notes`, { data: { text } });
}

/** GET /api/events/{id}/history/pdf — cru. */
export function getEventHistoryPdf(api: APIRequestContext, eventId: string): Promise<APIResponse> {
  return api.get(`/api/events/${eventId}/history/pdf`);
}

/** GET /api/public/budgets/{token}/activity — cru, pelo contexto dado (anônimo ou com Bearer). */
export function getPublicBudgetActivity(api: APIRequestContext, token: string): Promise<APIResponse> {
  return api.get(`/api/public/budgets/${token}/activity`);
}

export async function apiGetPublicBudgetActivity(api: APIRequestContext, token: string): Promise<PublicActivityItem[]> {
  const res = await getPublicBudgetActivity(api, token);
  await assertOk(res, 'GET /api/public/budgets/{token}/activity');
  return (await readJson<{ items: PublicActivityItem[] }>(res)).items;
}

/** POST /api/events/{id}/checklist/items — tarefa que a equipe pode marcar pelo Portal. */
export async function apiAddChecklistTask(
  api: APIRequestContext,
  eventId: string,
  title: string,
  teamCanCheck = true,
): Promise<{ id: string; title: string }> {
  const res = await api.post(`/api/events/${eventId}/checklist/items`, {
    data: { title, description: null, teamCanCheck },
  });
  await assertOk(res, 'POST /api/events/{id}/checklist/items');
  return readJson<{ id: string; title: string }>(res);
}

/** POST /api/events/{id}/cancel com motivo. */
export async function apiCancelEvent(api: APIRequestContext, eventId: string, reason: string): Promise<void> {
  await assertOk(await api.post(`/api/events/${eventId}/cancel`, { data: { reason } }), 'POST /api/events/{id}/cancel');
}

/** Ids das festas do cliente (as ocorrências de uma série nascem todas dele). */
export async function apiEventIdsOfClient(api: APIRequestContext, clientId: string): Promise<Array<{ id: string; eventDate: string }>> {
  const res = await api.get(`/api/events?clientId=${clientId}&page=1&pageSize=50`);
  await assertOk(res, 'GET /api/events?clientId=');
  const body = await readJson<{ items?: Array<{ id: string; eventDate: string }> } | Array<{ id: string; eventDate: string }>>(res);
  const items = Array.isArray(body) ? body : body.items ?? [];
  return items.map((e) => ({ id: e.id, eventDate: e.eventDate })).sort((a, b) => a.eventDate.localeCompare(b.eventDate));
}

/** Liga o assistente do colaborador pelo WhatsApp sem a verificação do telefone (molde do `fluxos-completos/15`). */
export async function apiEnableCollaboratorAssistant(api: APIRequestContext): Promise<void> {
  await assertOk(
    await api.put('/api/collaborator-assistant/whatsapp-config', {
      data: {
        enabled: true,
        requirePhoneVerification: false,
        whatsappCommissionsEnabled: true,
        whatsappLeaderPhoneEnabled: true,
      },
    }),
    'PUT /api/collaborator-assistant/whatsapp-config',
  );
}

// ─────────────────────────── formatos ───────────────────────────

const BRL_FORMAT = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Valor em reais como a tela mostra (`formatBRL`, com o espaço não separável do Intl). */
export function brl(value: number): string {
  return BRL_FORMAT.format(value);
}

/** "2026-11-08" -> "08/11/2026". */
export function brDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

/** Hora (HH:mm) de um instante UTC no fuso dado: a hora da linha na aba. */
export function timeInZone(isoUtc: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    new Date(isoUtc),
  );
}

/** Data (dd/MM/yyyy) de um instante UTC no fuso dado. */
export function dateInZone(isoUtc: string, timeZone: string): string {
  return new Intl.DateTimeFormat('pt-BR', { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' }).format(
    new Date(isoUtc),
  );
}

/**
 * Horário de hoje que contém o "agora" no fuso do tenant novo
 * (`America/Sao_Paulo`): iniciar, finalizar, check-in e check-out pelo Portal e
 * pelo WhatsApp só valem numa janela em torno do horário previsto
 * (`CollaboratorAssistant.OutsideEventWindow`). Molde do `17.12`.
 */
export function timesAroundNow(): { startTime: string; endTime: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const minutes = Number(parts.find((p) => p.type === 'hour')!.value) * 60 + Number(parts.find((p) => p.type === 'minute')!.value);
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { startTime: hhmm(Math.max(0, minutes - 60)), endTime: hhmm(Math.min(23 * 60 + 59, minutes + 60)) };
}

/** Escapa um texto para usar dentro de `RegExp`. */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─────────────────────────── tela ───────────────────────────

/**
 * Abre a festa direto na aba Histórico (`?tab=history`, Etapa 319) e espera a
 * aba sair do carregando. O chamador já fez `apiCompleteOnboarding`.
 */
export async function openEventHistoryTab(page: Page, eventId: string): Promise<void> {
  // Prazo largo: o primeiro teste da rodada abre a tela com o front ainda frio
  // (modo leve, back e front na mesma máquina), e 30 s estourava no E1 e no E2.
  await page.goto(`/app/events/${eventId}?tab=history`);
  await expect(page.getByTestId('history-tab')).toBeVisible({ timeout: 90_000 });
  await expect(
    page
      .getByTestId('history-tab-timeline')
      .or(page.getByTestId('history-tab-empty'))
      .or(page.getByTestId('history-tab-error')),
  ).toBeVisible({ timeout: 60_000 });
}

/**
 * A linha da aba cuja frase é `phrase` (texto exato, ou `RegExp`): o `<li>` da
 * entrada que contém a frase, com o ator, o selo e o cadeado dela.
 */
export function historyEntry(page: Page, phrase: string | RegExp): Locator {
  const matcher = typeof phrase === 'string' ? new RegExp(`^\\s*${escapeRegex(phrase)}\\s*$`) : phrase;
  return page.getByTestId('history-tab-entry-phrase').filter({ hasText: matcher }).locator('xpath=ancestor::li[1]');
}

/**
 * Afirma a linha: visível, com o nome de quem fez e o selo (`null` = sem selo,
 * o usuário interno), e o cadeado quando `hidden`.
 */
export async function expectHistoryLine(
  page: Page,
  line: { phrase: string | RegExp; actor: string; badge: string | null; hidden?: boolean },
): Promise<Locator> {
  const entry = historyEntry(page, line.phrase).first();
  await expect(entry, `linha "${line.phrase}" na aba Histórico`).toBeVisible({ timeout: 20_000 });
  await expect(entry.getByTestId('history-tab-entry-actor')).toHaveText(line.actor);
  if (line.badge === null) {
    await expect(entry.getByTestId('history-tab-entry-badge'), `"${line.phrase}" sem selo`).toHaveCount(0);
  } else {
    await expect(entry.getByTestId('history-tab-entry-badge')).toHaveText(line.badge);
  }
  if (line.hidden !== undefined) {
    await expect(entry.getByTestId('history-tab-entry-hidden'), `cadeado em "${line.phrase}"`).toHaveCount(
      line.hidden ? 1 : 0,
    );
  }
  return entry;
}
