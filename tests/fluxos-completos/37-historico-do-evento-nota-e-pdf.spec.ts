import { readFileSync } from 'fs';
import type { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateClient } from '../../helpers/api-entities';
import { apiCurrentUserName } from '../../helpers/client-messages';
import {
  apiCancelEvent,
  apiGetEventHistory,
  brDate,
  expectHistoryLine,
  getEventHistoryPdf,
  historyEntry,
  historyOfType,
  openEventHistoryTab,
  postEventNote,
  timeInZone,
} from '../../helpers/event-history';
import { displayCode } from '../../helpers/display-code';
import { compactText, pdfText } from '../../helpers/pdf-text';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { loginAsRole, openSessionPage, setupAcceptedEvent, setupPaidEvent } from '../../helpers/setup-flows';

/**
 * Fluxo: fluxos-completos/37 — Histórico do evento: nota manual, detalhe técnico e PDF
 * Diagrama: docs/fluxos/negocio-6.17-nota-manual-e-pdf-do-historico.mmd e
 * docs/fluxos/negocio-14.1-auditoria.mmd (o plano é a fonte:
 * PLANO-HISTORICO-DO-EVENTO §7 HE-E)
 *
 * E23: o gestor escreve a nota numa festa (e numa cancelada) e ela aparece no
 * topo da aba com o nome dele e a hora no fuso da festa, sem editar nem apagar;
 * o PDF traz título, data e cliente, a nota e os registros em ordem cronológica e
 * "Gerado por <nome> em <data>", sem nenhum `CorrelationId` (§7 itens 1, 3, 4 e
 * 6, decisões 11, 14 e 16; 6.17 CF-50 e CF-51).
 * E24: "Ver detalhe técnico" leva à Auditoria com "Correlação" preenchida e só os
 * registros daquela ação; "Limpar" tira o filtro, e o `correlationId` que não é
 * GUID no endereço lista sem o filtro (§7 itens 2 e 5; 6.17 CF-52, 14.1 CF-05 e
 * CE-06).
 * E25: permissão e isolamento com o usuário de verdade: o Financeiro não vê
 * "Adicionar nota" e o POST dele é 403; o Gestor não vê "Ver detalhe técnico";
 * nota e PDF de festa de outra empresa são 404 `Event.NotFound`, e a correlação
 * de uma ação dela não lista nada na Auditoria da outra (§7 itens 1 a 3; 6.17
 * CE-31, CE-33 e CE-35).
 */

const NOTE = 'Cliente pediu o bolo às 16h, combinado por telefone';
const EVENT_TZ = 'America/Manaus';

interface AuditRow {
  id: string;
  correlationId: string | null;
}

async function auditLogsByCorrelation(api: APIRequestContext, correlationId: string): Promise<AuditRow[]> {
  const res = await api.get(`/api/audit-logs?correlationId=${correlationId}&page=1&pageSize=100`);
  await assertOk(res, 'GET /api/audit-logs?correlationId=');
  return unwrapList<AuditRow>(res);
}

test.describe('Fluxo completo 37 — Histórico do evento: nota manual, detalhe técnico e PDF', () => {
  // Pré-condição por API + tela: o padrão de 60 s não cabia no modo leve.
  test.describe.configure({ timeout: 180_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E23: the manager writes the note (also on a canceled party), it shows on top with his name and the time in the party timezone, without edit nor delete; the PDF has the header, the note, the records in chronological order and "Gerado por", without any CorrelationId', async ({
    authApi,
    authPage,
  }) => {
    const clientName = `Cliente Pdf ${uniqueSuffix()}`;
    const client = await apiCreateClient(authApi, { name: clientName });
    const eventDate = tenantDayPlus(15);
    const { eventId } = await setupAcceptedEvent(authApi, { clientId: client.id, budget: { eventDate } });
    // Fuso da festa diferente do da empresa: a hora da linha é a do lugar da festa (decisão 16).
    await assertOk(
      await authApi.put(`/api/events/${eventId}/timezone`, { data: { timezone: EVENT_TZ } }),
      'PUT /api/events/{id}/timezone',
    );
    const owner = await apiCurrentUserName(authApi);

    await openEventHistoryTab(authPage, eventId);
    const input = authPage.getByTestId('history-tab-note-input');
    await input.fill(`  ${NOTE}  `);
    await expect(authPage.getByTestId('history-tab-note-counter')).toContainText('/1000');
    await expect(authPage.getByTestId('history-tab-note')).toContainText(
      'A nota não pode ser editada nem apagada; para corrigir, escreva outra.',
    );
    const saved = authPage.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes(`/api/events/${eventId}/history/notes`),
    );
    await authPage.getByTestId('history-tab-note-save').click();
    expect((await saved).status(), 'nota gravada').toBe(201);
    await expect(input).toHaveValue('');

    const [note] = await historyOfType(authApi, eventId, 'event.note.added');
    expect(note?.noteText, 'o texto aparado').toBe(NOTE);
    expect(note?.actorKind).toBe('User');
    await expect(authPage.getByTestId('history-tab-entry-phrase').first(), 'a nota no topo').toHaveText('Nota adicionada');
    const entry = await expectHistoryLine(authPage, { phrase: 'Nota adicionada', actor: owner, badge: null });
    await expect(entry.getByTestId('history-tab-entry-note-text')).toHaveText(`“${NOTE}”`);
    await expect(entry.getByTestId('history-tab-entry-time')).toHaveText(timeInZone(note!.occurredAt, EVENT_TZ));
    await expect(entry.locator('button'), 'sem editar nem apagar').toHaveCount(0);

    // Festa cancelada também aceita a nota.
    const canceled = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(16) } });
    await apiCancelEvent(authApi, canceled.eventId, 'Cliente desistiu');
    const onCanceled = await postEventNote(authApi, canceled.eventId, 'Conferido após o cancelamento');
    expect(onCanceled.status(), 'nota em festa cancelada').toBe(201);
    expect((await historyOfType(authApi, canceled.eventId, 'event.note.added'))[0]?.noteText).toBe(
      'Conferido após o cancelamento',
    );

    // PDF pelo botão da aba.
    const downloading = authPage.waitForEvent('download');
    await authPage.getByTestId('history-tab-download-pdf').click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(new RegExp(`^historico-${displayCode(eventId)}-\\d{4}-\\d{2}-\\d{2}\\.pdf$`));
    const pdf = readFileSync((await download.path())!);
    const text = compactText(pdfText(pdf));
    const has = (excerpt: string) => text.includes(compactText(excerpt));
    expect(has(clientName), 'título (sem título, o nome do cliente) e o cliente').toBe(true);
    expect(has('Cliente:')).toBe(true);
    expect(has(brDate(eventDate)), 'a data da festa').toBe(true);
    expect(has('Orçamento criado em')).toBe(true);
    expect(has(NOTE), 'a nota com o texto').toBe(true);
    expect(has(`Gerado por ${owner} em`)).toBe(true);
    const createdAt = text.indexOf(compactText('Evento criado pelo aceite do orçamento'));
    const noteAt = text.indexOf(compactText(NOTE));
    expect(createdAt, 'a criação no PDF').toBeGreaterThanOrEqual(0);
    expect(createdAt, 'ordem cronológica: a criação antes da nota').toBeLessThan(noteAt);

    // O Dono tem auditlogs.read: a tela recebe as correlações; o PDF, nenhuma.
    const correlations = (await apiGetEventHistory(authApi, eventId)).items
      .map((i) => i.correlationId)
      .filter((c): c is string => !!c);
    expect(correlations.length, 'o Dono recebe CorrelationId na aba').toBeGreaterThan(0);
    for (const c of correlations) {
      expect(text, 'nenhum CorrelationId no PDF').not.toContain(compactText(c));
    }
  });

  test('@flow E24: "Ver detalhe técnico" opens the Audit with "Correlação" filled and only the records of that action; "Limpar" removes the filter; a correlationId that is not a GUID in the address lists without the filter', async ({
    authApi,
    authPage,
  }) => {
    const { eventId } = await setupPaidEvent(authApi);
    const plan = (await historyOfType(authApi, eventId, 'payments.plan.created')).find((i) => i.actorKind === 'User');
    expect(plan?.correlationId, 'o plano criado pelo Dono tem correlação').toBeTruthy();
    const correlationId = plan!.correlationId!;
    const sameAction = await auditLogsByCorrelation(authApi, correlationId);
    expect(sameAction.length, 'registros da auditoria da criação do plano').toBeGreaterThan(0);
    expect(sameAction.every((r) => r.correlationId === correlationId), 'só os da mesma ação').toBe(true);

    await openEventHistoryTab(authPage, eventId);
    const entry = historyEntry(authPage, /^\s*Plano de pagamento (criado|refeito)/).first();
    await expect(entry).toBeVisible({ timeout: 20_000 });
    // O link da linha leva a correlação dela na query (`?correlationId=`).
    await authPage
      .locator(`[data-testid="history-tab-entry-technical-detail"][href*="${correlationId}"]`)
      .click();
    await expect(authPage).toHaveURL(new RegExp(`/app/settings/audit\\?correlationId=${correlationId}`), {
      timeout: 20_000,
    });
    await expect(authPage.getByTestId('audit-page')).toBeVisible();
    await expect(authPage.getByTestId('audit-filter-correlationId')).toHaveValue(correlationId);
    const rows = authPage.locator('[data-testid^="audit-row-"]');
    await expect(rows).toHaveCount(sameAction.length, { timeout: 20_000 });

    await authPage.getByTestId('audit-clear-filters').click();
    await expect(authPage.getByTestId('audit-filter-correlationId')).toHaveValue('');
    await expect.poll(async () => rows.count(), { message: 'sem o filtro, a lista volta inteira' }).toBeGreaterThan(
      sameAction.length,
    );

    await authPage.goto('/app/settings/audit?correlationId=abc');
    await expect(authPage.getByTestId('audit-page')).toBeVisible({ timeout: 20_000 });
    await expect(authPage.getByTestId('audit-filter-correlationId')).toHaveValue('');
    await expect(authPage.getByTestId('audit-filter-correlationId-invalid')).toHaveCount(0);
    await expect.poll(async () => rows.count(), { message: 'o código inválido é ignorado' }).toBeGreaterThan(
      sameAction.length,
    );
  });

  test('@flow E25: the Financial does not see "Adicionar nota" and its POST is 403; the Manager does not see "Ver detalhe técnico"; note and PDF of a party of another company are 404 Event.NotFound, and the correlation of its action lists nothing in the Audit of the other', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(240_000);
    const { eventId } = await setupPaidEvent(authApi);
    const plan = (await historyOfType(authApi, eventId, 'payments.plan.created')).find((i) => i.actorKind === 'User');
    const correlationId = plan?.correlationId ?? '';
    expect(correlationId, 'a ação da empresa A tem correlação').toBeTruthy();

    // Financeiro: sem events.update.
    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    try {
      const res = await postEventNote(financial.api, eventId, 'Nota do financeiro');
      expect(res.status(), 'nota sem events.update').toBe(403);
      expect(await historyOfType(authApi, eventId, 'event.note.added'), 'nenhuma nota gravada').toHaveLength(0);
      const session = await openSessionPage(browser, financial.tokens);
      try {
        await openEventHistoryTab(session.page, eventId);
        await expect(session.page.getByTestId('history-tab-timeline')).toBeVisible();
        await expect(session.page.getByTestId('history-tab-note')).toHaveCount(0);
        await expect(session.page.getByTestId('history-tab-download-pdf'), '"Baixar PDF" continua').toBeVisible();
      } finally {
        await session.context.close();
      }
    } finally {
      await financial.api.dispose();
    }

    // Gestor: sem auditlogs.read.
    const manager = await loginAsRole(tenant.tenantId, 'Manager');
    try {
      const history = await apiGetEventHistory(manager.api, eventId);
      expect(history.items.every((i) => i.correlationId === null), 'sem CorrelationId para o Gestor').toBe(true);
      const session = await openSessionPage(browser, manager.tokens);
      try {
        await openEventHistoryTab(session.page, eventId);
        await expect(session.page.getByTestId('history-tab-timeline')).toBeVisible();
        await expect(session.page.getByTestId('history-tab-entry-technical-detail')).toHaveCount(0);
        await expect(session.page.getByTestId('history-tab-burst-item-technical-detail')).toHaveCount(0);
      } finally {
        await session.context.close();
      }
    } finally {
      await manager.api.dispose();
    }

    // Outra empresa: nota e PDF 404, e a correlação da A não lista nada na B.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const note = await postEventNote(otherApi, eventId, 'Nota de outra empresa');
      expect(note.status()).toBe(404);
      expect(await apiErrorCodes(note)).toContain('Event.NotFound');
      const pdf = await getEventHistoryPdf(otherApi, eventId);
      expect(pdf.status()).toBe(404);
      const pdfBody = await readJson<unknown>(pdf).catch(() => null);
      expect(JSON.stringify(pdfBody ?? {}), 'o 404 do PDF é Event.NotFound').toContain('Event.NotFound');
      expect(await historyOfType(authApi, eventId, 'event.note.added'), 'nenhuma linha nova na A').toHaveLength(0);
      expect(await auditLogsByCorrelation(otherApi, correlationId), 'a correlação da A na Auditoria da B').toHaveLength(0);
      expect((await auditLogsByCorrelation(authApi, correlationId)).length, 'na A ela lista').toBeGreaterThan(0);
    } finally {
      await otherApi.dispose();
    }
  });
});
