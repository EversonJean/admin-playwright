import { APIRequestContext, Page, expect } from '@playwright/test';

import { assertOk, readJson } from './response';
import { formatCpf } from './test-data';

/**
 * Conferência da data do evento (`docs/implementar/PLANO-CONFERENCIA-DA-DATA-DO-EVENTO.md`):
 * a data por extenso que o back e o front escrevem (§3, `EventDateText`), o
 * passo "Data do evento" do aceite público (§5, CD-C) e o card "Datas para
 * conferir" do Início (§10, CD-H). Usado pelo `fluxos-completos/40`, pelo
 * `5-orcamento/5.3` e pelos `17-seguranca/17.7` e `17.9`, que passam pelo aceite.
 */

// ─────────────────────────── data por extenso ───────────────────────────

// Mesmas tabelas do `EventDateText` do back (pt-BR fixo, sem depender do ICU).
const WEEKDAYS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const MONTHS = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];
const DAY_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function partsOf(iso: string): { year: number; month: number; day: number; weekday: number } {
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** "sábado, 14 de março de 2026" (`EventDateText.Long`). */
export function longEventDate(iso: string): string {
  const { year, month, day, weekday } = partsOf(iso);
  return `${WEEKDAYS[weekday]}, ${day} de ${MONTHS[month - 1]} de ${year}`;
}

/** "14/03/2026". */
export function numericEventDate(iso: string): string {
  return iso.split('-').reverse().join('/');
}

/** "sábado, 14/03/2026" (`EventDateText.WeekdayAndNumeric`). */
export function weekdayNumericEventDate(iso: string): string {
  return `${WEEKDAYS[partsOf(iso).weekday]}, ${numericEventDate(iso)}`;
}

/** "sábado", minúsculo. */
export function weekdayOf(iso: string): string {
  return WEEKDAYS[partsOf(iso).weekday]!;
}

/** Nome do `DayOfWeek` do back (`'Wednesday'`), para a regra de recorrência. */
export function dayOfWeekOf(iso: string): string {
  return DAY_OF_WEEK[partsOf(iso).weekday]!;
}

/** "no" antes de sábado e domingo, "na" antes dos outros dias (checkbox do aceite). */
export function weekdayArticle(iso: string): 'no' | 'na' {
  const { weekday } = partsOf(iso);
  return weekday === 0 || weekday === 6 ? 'no' : 'na';
}

/** A data ISO `iso` deslocada de `days` dias (aritmética em UTC, sem virar o dia). */
export function shiftIso(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A primeira data em `from` ou depois dele que cai no dia da semana `weekday` (0 = domingo). */
export function nextWeekday(from: string, weekday: number): string {
  const delta = (weekday - partsOf(from).weekday + 7) % 7;
  return shiftIso(from, delta);
}

// ─────────────────────────── avisos ───────────────────────────

/** Rótulo de cada aviso na tela (`event-date-warning.model.ts` do front). */
export const EVENT_DATE_WARNING_LABELS = {
  FarFromUsual: 'Data bem mais distante que o normal da empresa',
  YearShiftFromRequest: 'Mesmo dia e mês que o cliente pediu, mas outro ano',
  DiffersFromRequest: 'Data diferente da que o cliente pediu',
  UnusualWeekday: 'Dia da semana pouco comum para a empresa',
} as const;

/** Corpo do 409 `Budget.EventDateNeedsConfirmation`. */
export interface EventDateConfirmationBody {
  warnings: Array<{ code: string; message: string }>;
  eventDate: string;
  eventDateText: string;
}

/** O `data` do envelope de uma resposta de erro (o 409 da data traz os avisos nele). */
export async function errorData<T>(res: { json: () => Promise<unknown> }): Promise<T> {
  const body = (await res.json()) as { data?: T };
  return body.data as T;
}

// ─────────────────────────── aceite público ───────────────────────────

/**
 * Passo 0 do diálogo de aceite (§5 CD-C): mostra a data por extenso, o
 * "Continuar" fica desabilitado até o cliente marcar "Confirmo que o evento é
 * no/na <data>", e só então avança para "Seus dados". O diálogo já está aberto.
 */
export async function passAcceptEventDateStep(page: Page, eventDate: string): Promise<void> {
  await expect(page.getByTestId('accept-dialog-event-date')).toBeVisible();
  await expect(page.getByTestId('accept-dialog-event-date-text')).toHaveText(longEventDate(eventDate));
  const next = page.getByTestId('accept-dialog-next');
  await expect(next, 'sem confirmar a data não se avança').toBeDisabled();
  const confirm = page.getByTestId('accept-dialog-event-date-confirm');
  await expect(confirm).toContainText(`Confirmo que o evento é ${weekdayArticle(eventDate)} ${longEventDate(eventDate)}`);
  await confirm.locator('input[type="checkbox"]').check();
  await expect(next).toBeEnabled();
  await next.click();
  await expect(page.getByTestId('accept-dialog-name')).toBeVisible();
}

/** O aceite pela página pública já aberta: data, CPF e o endereço do cliente como o da festa. O cliente já tem endereço. */
export async function acceptOnThePublicPage(page: Page, cpf: string, eventDate: string): Promise<void> {
  await page.getByTestId('public-budget-accept').click();
  await passAcceptEventDateStep(page, eventDate);
  await page.getByTestId('accept-dialog-cpf').fill(formatCpf(cpf));
  await page.getByTestId('accept-dialog-next').click();
  await page.getByTestId('accept-dialog-event-address-same-as-residence').click();
  const accept = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/api\/public\/budgets\/[^/]+\/accept$/.test(r.url()),
  );
  await page.getByTestId('accept-dialog-confirm').click();
  expect((await accept).status(), 'o aceite pela página').toBe(200);
  await expect(page.getByTestId('public-budget-accepted-title')).toBeVisible({ timeout: 30_000 });
}

// ─────────────────────────── Início ───────────────────────────

/** A chave do card "Datas para conferir" no Início (`HomeSectionKeys.EventDateReview`). */
export const HOME_EVENT_DATE_REVIEW_KEY = 'event-date-review';

export interface HomeEventDateReviewItem {
  eventId: string;
  eventLabel: string;
  eventDate: string;
  daysUntilEvent: number;
  warnings: string[];
  route: string;
}

/**
 * O card "Datas para conferir" do GET /api/home: `section` nula sem pendência
 * ou sem o card (quem não tem `events.update`); `allClear` diz se o card se
 * aplica e está em dia (o chip).
 */
export async function apiGetHomeEventDateReview(
  api: APIRequestContext,
): Promise<{ section: { count: number; items: HomeEventDateReviewItem[] } | null; allClear: boolean }> {
  const res = await api.get('/api/home');
  await assertOk(res, 'GET /api/home');
  const home = await readJson<{
    eventDateReview: { count: number; items: HomeEventDateReviewItem[] } | null;
    allClear: string[];
  }>(res);
  return { section: home.eventDateReview ?? null, allClear: home.allClear.includes(HOME_EVENT_DATE_REVIEW_KEY) };
}

/** `pendingDateReviewsCount` do GET /api/dashboard/metrics: nulo sem `events.update`. */
export async function apiPendingDateReviewsCount(api: APIRequestContext): Promise<number | null> {
  const res = await api.get('/api/dashboard/metrics');
  await assertOk(res, 'GET /api/dashboard/metrics');
  return (await readJson<{ pendingDateReviewsCount: number | null }>(res)).pendingDateReviewsCount ?? null;
}

/** POST /api/events/{id}/date-review, cru (o teste lê o status do negativo). */
export function postEventDateReview(api: APIRequestContext, eventId: string) {
  return api.post(`/api/events/${eventId}/date-review`);
}
