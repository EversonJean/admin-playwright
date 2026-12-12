import { APIRequestContext, Locator, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiListNotifications,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiCreateBudget,
  apiGetBudget,
  apiGetEvent,
  apiGetPublicBudget,
  apiPatchEvent,
  apiSendBudget,
  apiTryAcceptPublicBudget,
  budgetRequestBody,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  publicAcceptBody,
} from '../../helpers/api-event-flow';
import {
  apiCurrentUserName,
  apiGetClientMessage,
  approveClientMessage,
  seedBudgetAcceptedWhatsApp,
  waitForPendingMessage,
  whatsAppTemplateText,
} from '../../helpers/client-messages';
import { enableFeatureFlagDirect, seedWhatsappChannelDirect } from '../../helpers/db-helper';
import {
  EVENT_DATE_WARNING_LABELS,
  EventDateConfirmationBody,
  HOME_EVENT_DATE_REVIEW_KEY,
  apiGetHomeEventDateReview,
  apiPendingDateReviewsCount,
  dayOfWeekOf,
  errorData,
  longEventDate,
  nextWeekday,
  numericEventDate,
  passAcceptEventDateStep,
  postEventDateReview,
  shiftIso,
  weekdayNumericEventDate,
} from '../../helpers/event-date-check';
import { expectHistoryLine, openEventHistoryTab } from '../../helpers/event-history';
import { fakeEmail, fakeOpenAi } from '../../helpers/fake-providers';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { apiCreateActiveContractTemplate, loginAsRole, openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';
import { fakeCnpj, fakeCpf, formatCpf, uniqueMobilePhone } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';
import {
  apiConversationIdByPhone,
  enableWhatsAppFeaturesDirect,
  fakeMessagesTo,
  receiveInbound,
  toE164Br,
  uid,
  uniquePhoneE164,
} from '../../helpers/whatsapp-flow';

/**
 * Fluxo completo: 40 — Conferência da data do evento, do orçamento ao Início
 * Diagrama: docs/fluxos/completo-40-conferencia-da-data.mmd
 *
 * Fonte do comportamento: docs/implementar/PLANO-CONFERENCIA-DA-DATA-DO-EVENTO.md
 * §4 (CD-B), §5 (CD-C), §6 (CD-D), §7 (CD-E), §8 (CD-F) e §10 (CD-H), com os
 * "Ajustes da revisão (2026-11-30)" de cada fatia; registro e2e E1 a E5, E16 e
 * E18. As regras uma a uma estão nos fluxos 5.9, 5.10, 5.11 e 12.5; aqui se
 * prova o encadeamento entre os módulos.
 *
 * E1: data muito além do padrão (300 dias na empresa nova) só grava depois de
 * confirmar o ano, na edição e no "Salvar e criar evento agora" do parceiro.
 * E2: o cliente só aceita marcando a data por extenso; a data confirmada vai à
 * evidência do contrato; sem a data ou com outra data o aceite é recusado.
 * E3: "A data está errada" vira pedido de alteração e avisa o gestor.
 * E4: o aceite gera o resumo "Evento confirmado" na fila de mensagens; aprovado,
 * sai pelos fakes com a data por extenso e sem contagem de dias.
 * E5: "Datas para conferir" no Início e no Painel, "Conferido" no detalhe, a
 * mudança de data, o Financeiro e a outra empresa.
 * E16: a data pedida pelo cliente (lead e conversa) e os avisos de diferença.
 * E18: o dia da semana atípico numa empresa com 30 festas ou mais.
 *
 * A empresa de cada teste é nova: amostra abaixo de 30 festas, a régua de
 * antecedência é o parâmetro de 300 dias, e a festa de 330 dias pede o ano.
 */

/** Festa longe: acima dos 300 dias do parâmetro e abaixo do teto da validade (365 dias). */
const FAR_DAYS = 330;
const SLOW_UI = { timeout: 60_000 };
/** A contagem que o resumo ao cliente NÃO leva (§6): "daqui a N dias", "em 30 dias". */
const DAY_COUNT = /daqui a|\d+\s+dias?\b/;

function farWarningMessage(eventDate: string, days: number): string {
  const year = eventDate.slice(0, 4);
  return `Este evento é daqui a ${days} dias (${year}). Seus eventos costumam ser fechados com até 300 dias de antecedência. Confirma o ano ${year}?`;
}

/**
 * O diálogo "Confirme a data do evento" (o `ConfirmDialog` do form), separado de
 * outro diálogo que esteja saindo. Pelo `mat-dialog-container` e pelo título: o
 * contêiner não aparece como `role=dialog` na árvore de acessibilidade.
 */
function dateDialog(page: Page): Locator {
  return page
    .locator('mat-dialog-container')
    .filter({ has: page.getByTestId('confirm-title').filter({ hasText: 'Confirme a data do evento' }) });
}

/** Uma linha de alerta sob o campo da data (o hint pode ter várias, uma por aviso). */
function dateHintWarning(page: Page, message: string): Locator {
  return page.getByTestId('budget-form-eventDate-hint').getByTestId('event-date-hint-warning').filter({ hasText: message });
}

/** Abre um orçamento existente no form e espera o form carregado com a data dele. */
async function openBudgetForm(page: Page, budgetId: string, currentDate: string): Promise<void> {
  await page.goto(`/app/budgets/${budgetId}`);
  await expect(page.getByTestId('budget-form-page')).toBeVisible(SLOW_UI);
  await expect(page.getByTestId('budget-form-eventDate')).toHaveValue(currentDate, SLOW_UI);
  await expect(page.getByTestId('budget-form-save')).toBeEnabled(SLOW_UI);
}

/** Digita a data e sai do campo (o blur dispara a conferência). */
async function typeEventDate(page: Page, iso: string): Promise<void> {
  const input = page.getByTestId('budget-form-eventDate');
  await input.fill(iso);
  await input.blur();
}

async function budgetDate(api: APIRequestContext, budgetId: string): Promise<string> {
  return ((await apiGetBudget(api, budgetId)) as unknown as { eventDate: string }).eventDate;
}

async function eventDateWarnings(api: APIRequestContext, eventId: string): Promise<{ warnings: string[]; reviewedAt: string | null }> {
  const ev = (await apiGetEvent(api, eventId)) as unknown as { dateCheckWarnings?: string[]; dateReviewedAt?: string | null };
  return { warnings: ev.dateCheckWarnings ?? [], reviewedAt: ev.dateReviewedAt ?? null };
}

async function setupBudgetBasics(api: APIRequestContext, name = 'Cliente Data'): Promise<{ clientId: string; activityId: string }> {
  const client = await apiCreateClient(api, { name: `${name} ${uniqueSuffix()}` });
  const activity = await apiCreateActivity(api);
  return { clientId: client.id, activityId: activity.id };
}

test.describe('Fluxo completo 40 — Conferência da data do evento', () => {
  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  // ─── E1 — antecedência fora do padrão (§4 CD-B) ───────────────────────────
  test('@crud E1: a date far beyond the company usual only saves after confirming the year, on the budget edit and on the partner "create the event now"', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(300_000);
    const { clientId, activityId } = await setupBudgetBasics(authApi);
    const far = tenantDayPlus(FAR_DAYS);

    // API: sem a ciência, 409 com o aviso e a data por extenso; com ela, grava.
    const refused = await authApi.post('/api/budgets', {
      data: budgetRequestBody({ clientId, activityIds: [activityId], eventDate: far, acknowledgedEventDateWarnings: null }),
    });
    expect(refused.status(), 'sem a ciência do ano').toBe(409);
    expect(await apiErrorCodes(refused)).toContain('Budget.EventDateNeedsConfirmation');
    const confirmation = await errorData<EventDateConfirmationBody>(refused);
    expect(confirmation.warnings.map((w) => w.code)).toEqual(['FarFromUsual']);
    expect(confirmation.warnings[0]!.message).toBe(farWarningMessage(far, FAR_DAYS));
    expect(confirmation.eventDate).toBe(far);
    expect(confirmation.eventDateText).toBe(longEventDate(far));
    const budgetsAfterRefusal = await unwrapList<{ id: string }>(await authApi.get(`/api/budgets?clientId=${clientId}`));
    expect(budgetsAfterRefusal, 'a recusa não grava orçamento').toHaveLength(0);

    const acknowledged = await apiCreateBudget(authApi, {
      clientId,
      activityIds: [activityId],
      eventDate: far,
      acknowledgedEventDateWarnings: ['FarFromUsual'],
    });
    expect(await budgetDate(authApi, acknowledged.id), 'com a ciência, grava').toBe(far);

    // Tela, edição: rascunho a 30 dias levado para 330.
    const near = tenantDayPlus(30);
    const draft = await apiCreateBudget(authApi, { clientId, activityIds: [activityId], eventDate: near });
    await openBudgetForm(authPage, draft.id, near);
    await typeEventDate(authPage, far);
    await expect(dateHintWarning(authPage, farWarningMessage(far, FAR_DAYS)), 'o alerta aparece ao sair do campo').toBeVisible();

    await authPage.getByTestId('budget-form-save').click();
    let dialog = dateDialog(authPage);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('confirm-message')).toContainText(farWarningMessage(far, FAR_DAYS));
    await expect(dialog.getByTestId('confirm-ok')).toHaveText(`Confirmo: ${longEventDate(far)}`);
    await dialog.getByTestId('confirm-cancel').click();
    await expect(dialog).toHaveCount(0);
    await expect(authPage.getByTestId('budget-form-eventDate'), 'cancelar devolve o foco à data').toBeFocused();
    expect(await budgetDate(authApi, draft.id), 'cancelar não grava').toBe(near);

    await authPage.getByTestId('budget-form-save').click();
    dialog = dateDialog(authPage);
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('confirm-ok').click();
    await authPage.waitForURL(/\/app\/budgets\/list/, SLOW_UI);
    expect(await budgetDate(authApi, draft.id), 'confirmado, grava').toBe(far);

    // Tela, "Salvar e criar evento agora" do parceiro: o mesmo aviso, depois do "Criar o evento agora".
    const partnerName = `Buffet Data ${uniqueSuffix()}`;
    const partnerRes = await authApi.post('/api/clients', {
      data: {
        type: 'PJ',
        name: partnerName,
        document: fakeCnpj(),
        phone: uniqueMobilePhone(),
        isPartner: true,
        partnerCategory: 'Buffet',
      },
    });
    await assertOk(partnerRes, 'POST /api/clients (parceiro)');
    const partnerId = (await readJson<{ id: string }>(partnerRes)).id;

    await authPage.goto(`/app/budgets/quick?partnerId=${partnerId}`);
    await expect(authPage.getByTestId('budget-form-partner-sale')).toBeVisible(SLOW_UI);
    await typeEventDate(authPage, far);
    await authPage.getByTestId('budget-form-eventStartTime').fill('14:00');
    await authPage.getByTestId('budget-form-eventEndTime').fill('17:00');
    await authPage.getByTestId('budget-form-childrenCount').fill('20');
    await authPage.getByTestId('budget-form-endCustomerName').fill('Família Data');
    const saveAndCreate = authPage.getByTestId('budget-form-save-and-create-event');
    await expect(saveAndCreate).toBeEnabled({ timeout: 15_000 });
    await expect(authPage.getByTestId('budget-form-eventLocation')).toHaveValue(partnerName);

    const createNow = () =>
      authPage
        .locator('mat-dialog-container')
        .filter({ hasNot: authPage.getByTestId('confirm-title').filter({ hasText: 'Confirme a data do evento' }) });
    await saveAndCreate.click();
    await createNow().getByTestId('confirm-ok').click();
    dialog = dateDialog(authPage);
    await expect(dialog, 'o aviso da data vem antes de criar').toBeVisible();
    await expect(dialog.getByTestId('confirm-message')).toContainText(farWarningMessage(far, FAR_DAYS));
    await dialog.getByTestId('confirm-cancel').click();
    await expect(dialog).toHaveCount(0);
    expect(
      await unwrapList<{ id: string }>(await authApi.get(`/api/budgets?clientId=${partnerId}`)),
      'cancelar não cria o orçamento',
    ).toHaveLength(0);
    expect(
      await unwrapList<{ id: string }>(await authApi.get(`/api/events?isPartnerSale=true&clientId=${partnerId}`)),
      'nem o evento',
    ).toHaveLength(0);

    await saveAndCreate.click();
    await createNow().getByTestId('confirm-ok').click();
    dialog = dateDialog(authPage);
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('confirm-ok').click();
    await authPage.waitForURL(/\/app\/events\/[0-9a-f-]+(\?|$)/i, SLOW_UI);
    const eventId = /\/app\/events\/([0-9a-f-]+)/i.exec(authPage.url())![1]!;
    const created = await eventDateWarnings(authApi, eventId);
    expect(created.warnings, 'a festa nasce com o aviso reconhecido').toEqual(['FarFromUsual']);
  });

  // ─── E2 — o cliente confirma a data no aceite (§5 CD-C) ──────────────────
  test('@crud E2: the client only accepts after ticking the date written out, the confirmed date goes to the contract evidence, and an accept without the date or with another date is refused with no event', async ({
    authApi,
    page,
  }) => {
    test.setTimeout(240_000);
    const eventDate = tenantDayPlus(30);

    // Recusas pela API, num orçamento sem contrato no aceite.
    const plain = await setupBudgetBasics(authApi, 'Cliente Recusa');
    const plainBudget = await apiCreateBudget(authApi, { clientId: plain.clientId, activityIds: [plain.activityId], eventDate });
    const plainToken = extractTokenFromPublicUrl((await apiSendBudget(authApi, plainBudget.id)).publicUrl);
    const publicApi = await createPublicApiContext();
    try {
      const missing = await apiTryAcceptPublicBudget(publicApi, plainToken, publicAcceptBody());
      expect(missing.status, 'sem a data confirmada').toBe(400);
      expect(await apiErrorCodes({ json: async () => missing.body })).toContain('PublicBudget.EventDateNotConfirmed');

      const nulled = await apiTryAcceptPublicBudget(publicApi, plainToken, { ...publicAcceptBody(), confirmedEventDate: null });
      expect(nulled.status, 'data nula').toBe(400);
      expect(await apiErrorCodes({ json: async () => nulled.body })).toContain('PublicBudget.EventDateNotConfirmed');

      const other = await apiTryAcceptPublicBudget(publicApi, plainToken, {
        ...publicAcceptBody(),
        confirmedEventDate: shiftIso(eventDate, 1),
      });
      expect(other.status, 'outra data').toBe(409);
      expect(await apiErrorCodes({ json: async () => other.body })).toContain('PublicBudget.EventDateChanged');
    } finally {
      await publicApi.dispose();
    }
    expect(((await apiGetBudget(authApi, plainBudget.id)) as unknown as { status: string }).status, 'segue enviado').toBe('Sent');
    expect(
      await unwrapList<{ id: string }>(await authApi.get(`/api/events?clientId=${plain.clientId}`)),
      'nenhum evento criado',
    ).toHaveLength(0);

    // Aceite pela tela, com o contrato no aceite (molde do 17.9 E107).
    await apiSetSettingParameter(authApi, 'CONTRACT_AT_ACCEPTANCE', 'true');
    const templateId = await apiCreateActiveContractTemplate(authApi);
    const categoryRes = await authApi.post('/api/event-categories', {
      data: { name: `Categoria data ${uniqueSuffix()}`, group: 'Festa' },
    });
    await assertOk(categoryRes, 'POST /api/event-categories');
    const categoryId = (await readJson<{ id: string }>(categoryRes)).id;
    await assertOk(
      await authApi.put(`/api/contract-templates/${templateId}/default-categories`, { data: { categoryIds: [categoryId] } }),
      'PUT default-categories',
    );
    const cpf = fakeCpf();
    const client = await apiCreateClient(authApi, { name: `Cliente Aceite ${uniqueSuffix()}`, document: cpf });
    const activity = await apiCreateActivity(authApi);
    const budget = await apiCreateBudget(authApi, {
      clientId: client.id,
      activityIds: [activity.id],
      eventCategoryId: categoryId,
      eventDate,
    });
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);

    await page.goto(`/budgets/${token}`);
    await page.getByTestId('public-budget-accept').click();
    await expect(page.getByTestId('accept-dialog-event-date-relative')).toContainText('daqui a 30 dias');
    await passAcceptEventDateStep(page, eventDate);
    await page.getByTestId('accept-dialog-cpf').fill(formatCpf(cpf));
    await page.getByTestId('accept-dialog-next').click();
    await page.getByTestId('accept-dialog-event-address-same-as-residence').click();
    await page.getByTestId('accept-dialog-to-contract').click();
    await expect(page.getByTestId('accept-dialog-contract-frame'), 'a minuta').toBeVisible({ timeout: 30_000 });
    await page.getByTestId('accept-dialog-contract-accepted').locator('input[type="checkbox"]').check();

    const acceptRequest = page.waitForRequest(
      (r) => r.method() === 'POST' && /\/api\/public\/budgets\/[^/]+\/accept$/.test(r.url()),
    );
    await page.getByTestId('accept-dialog-confirm').click();
    const request = await acceptRequest;
    expect((request.postDataJSON() as { confirmedEventDate?: string | null }).confirmedEventDate).toBe(eventDate);
    expect((await request.response())?.status(), 'o aceite passa').toBe(200);

    await expect(page.getByTestId('public-budget-accepted-title')).toBeVisible();
    const acceptedDate = page.getByTestId('public-budget-accepted-date');
    await expect(acceptedDate).toContainText(longEventDate(eventDate));
    await expect(acceptedDate).toContainText('daqui a 30 dias');

    const publicAfter = await createPublicApiContext();
    let eventId: string;
    try {
      const accepted = await apiGetPublicBudget(publicAfter, token);
      expect(accepted.status).toBe('Accepted');
      eventId = accepted.eventId!;
      expect(eventId, 'o evento nasceu').toBeTruthy();
    } finally {
      await publicAfter.dispose();
    }

    const evidence = `dataEvento=${eventDate} (${longEventDate(eventDate)}) confirmada pelo cliente`;
    await expect
      .poll(
        async () => {
          const res = await authApi.get(`/api/contracts/by-event/${eventId}`);
          if (!res.ok()) return '';
          const data = await readJson<
            { formalization?: { evidenceText?: string | null } | null } | Array<{ formalization?: { evidenceText?: string | null } | null }>
          >(res);
          const contract = Array.isArray(data) ? data[0] : data;
          return contract?.formalization?.evidenceText ?? '';
        },
        { message: 'a evidência do contrato leva a data confirmada', timeout: 30_000 },
      )
      .toContain(evidence);
  });

  // ─── E3 — "A data está errada" (§5 CD-C) ─────────────────────────────────
  test('@crud E3: "A data está errada" opens a change request about the date, the budget stays sent and the manager bell shows its own title', async ({
    authApi,
    page,
  }) => {
    test.setTimeout(180_000);
    const { clientId, activityId } = await setupBudgetBasics(authApi, 'Cliente Data Errada');
    const eventDate = tenantDayPlus(30);
    const budget = await apiCreateBudget(authApi, { clientId, activityIds: [activityId], eventDate });
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);

    await page.goto(`/budgets/${token}`);
    await page.getByTestId('public-budget-accept').click();
    await expect(page.getByTestId('accept-dialog-event-date-text')).toHaveText(longEventDate(eventDate));
    await page.getByTestId('accept-dialog-event-date-wrong').click();

    await expect(page.getByTestId('suggest-subject-event-date')).toBeVisible();
    const message = page.getByTestId('suggest-message');
    await expect(message).toHaveValue('A data correta do evento é: ');
    await page.getByTestId('suggest-confirm').click();
    await expect(page.getByTestId('suggest-message-unchanged'), 'a mensagem precisa ser completada').toBeVisible();
    const wanted = numericEventDate(shiftIso(eventDate, 7));
    await message.fill(`A data correta do evento é: ${wanted}`);
    await page.getByTestId('suggest-confirm').click();
    await expect(snack(page, 'Pedido enviado. A empresa vai responder por aqui.')).toBeVisible();

    expect(((await apiGetBudget(authApi, budget.id)) as unknown as { status: string }).status, 'segue enviado').toBe('Sent');
    const requestsRes = await authApi.get(`/api/budgets/${budget.id}/change-requests`);
    await assertOk(requestsRes, 'GET /api/budgets/{id}/change-requests');
    const requests = await unwrapList<{ message: string }>(requestsRes);
    expect(requests.map((r) => r.message)).toEqual([`A data correta do evento é: ${wanted}`]);

    await expect
      .poll(
        async () =>
          (await apiListNotifications(authApi))
            .filter((n) => n.type === 'ClientChangeRequested' && n.contextEntityId === budget.id)
            .map((n) => n.title),
        { message: 'aviso ao gestor', timeout: 30_000 },
      )
      .toEqual(['O cliente diz que a data do evento está errada']);
  });

  // ─── E4 — resumo "Evento confirmado" (§6 CD-D) ───────────────────────────
  test('@flow E4: the acceptance leaves the "Evento confirmado" summary waiting for the ok; approved, the WhatsApp and e-mail fakes get the date written out and no day count', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const template = seedBudgetAcceptedWhatsApp(tenant.tenantId);
    const suffix = uniqueSuffix();
    const clientEmail = `cliente-resumo-${suffix}@e2e.test`;
    const clientPhone = uniqueMobilePhone();
    const client = await apiCreateClient(authApi, { name: `Cliente Resumo ${suffix}`, email: clientEmail, phone: clientPhone });
    const eventDate = tenantDayPlus(30);
    const since = new Date(Date.now() - 1_000).toISOString();
    const { eventId } = await setupAcceptedEvent(authApi, {
      clientId: client.id,
      budget: { eventDate, startTime: '14:00', endTime: '18:00' },
    });

    const message = await waitForPendingMessage(authApi, eventId, 'BudgetAccepted');
    expect(message.deliveries.map((d) => d.channel).sort(), 'os dois canais').toEqual(['Email', 'WhatsApp']);
    const whatsApp = message.deliveries.find((d) => d.channel === 'WhatsApp')!;
    expect(whatsApp.previewBody, 'a prévia traz a data por extenso').toContain(longEventDate(eventDate));
    expect(whatsApp.previewBody, 'sem contagem de dias').not.toMatch(DAY_COUNT);
    const email = message.deliveries.find((d) => d.channel === 'Email')!;
    expect(await fakeMessagesTo(toE164Br(clientPhone), since), 'nada sai antes do ok').toHaveLength(0);

    await assertOk(await approveClientMessage(authApi, message.id, ['Email', 'WhatsApp']), 'POST approve');
    await expect
      .poll(
        async () => {
          const m = await apiGetClientMessage(authApi, message.id);
          return m.deliveries.map((d) => `${d.channel}:${d.status}`).sort().join('|');
        },
        { message: 'entregue nos dois canais', timeout: 90_000 },
      )
      .toBe('Email:Sent|WhatsApp:Sent');

    const sent = await fakeMessagesTo(toE164Br(clientPhone), since);
    expect(sent, 'um WhatsApp ao cliente').toHaveLength(1);
    const text = whatsAppTemplateText(sent[0]!, template.body);
    expect(text).toContain(`Seu evento está confirmado: ${longEventDate(eventDate)}, das 14h às 18h, em `);
    expect(text, 'sem contagem de dias').not.toMatch(DAY_COUNT);

    const mails = (await fakeEmail.emails({ to: clientEmail })).filter((m) => m.subject === email.previewSubject);
    expect(mails, 'um e-mail do resumo').toHaveLength(1);
    expect(mails[0]!.bodyHtml).toContain(longEventDate(eventDate));
    expect(mails[0]!.bodyHtml, 'sem contagem de dias').not.toMatch(DAY_COUNT);
  });

  // ─── E5 — "Datas para conferir" (§10 CD-H) ───────────────────────────────
  test('@crud E5: parties accepted with a date warning show in "Datas para conferir" and in the dashboard count; "Conferido" and a date change remove them; Financial sees neither card, chip nor count and gets the banner without the button; company B never sees them', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    test.setTimeout(480_000);
    const activity = await apiCreateActivity(authApi);
    const party = async (label: string, days: number) => {
      const clientName = `${label} ${uniqueSuffix()}`;
      const client = await apiCreateClient(authApi, { name: clientName });
      const { eventId } = await setupAcceptedEvent(authApi, {
        clientId: client.id,
        activityIds: [activity.id],
        budget: { eventDate: tenantDayPlus(days) },
      });
      return { eventId, clientName, eventDate: tenantDayPlus(days) };
    };
    const a = await party('Cliente Conferir A', FAR_DAYS);
    const b = await party('Cliente Conferir B', FAR_DAYS + 5);
    const near = await party('Cliente Sem Aviso', 20);

    expect((await eventDateWarnings(authApi, a.eventId)).warnings, 'o aceite copia o aviso').toEqual(['FarFromUsual']);
    expect((await eventDateWarnings(authApi, near.eventId)).warnings, 'festa sem aviso').toEqual([]);

    const home = await apiGetHomeEventDateReview(authApi);
    expect(home.section?.count).toBe(2);
    expect(home.section?.items.map((i) => i.eventId)).toEqual([a.eventId, b.eventId]);
    expect(home.section?.items[0]!.warnings).toEqual(['FarFromUsual']);
    expect(home.allClear).toBe(false);
    expect(await apiPendingDateReviewsCount(authApi), 'Painel do dono').toBe(2);

    // Painel: a linha "2 datas para conferir" leva ao Início.
    await authPage.goto('/app/dashboard');
    await expect(authPage.getByTestId('kpi-pending-date-reviews')).toHaveText('2', SLOW_UI);
    await expect(authPage.getByTestId('kpi-pending-date-reviews-link')).toContainText('datas para conferir');
    await authPage.getByTestId('kpi-pending-date-reviews-link').click();
    await expect(authPage.getByTestId('home-headline')).toBeVisible(SLOW_UI);

    // Início: o card com as duas festas e o aviso; o clique abre a festa.
    await expect(authPage.getByTestId(`home-card-count-${HOME_EVENT_DATE_REVIEW_KEY}`)).toHaveText('2', SLOW_UI);
    const itemA = authPage.getByTestId(`home-event-date-review-item-${a.eventId}`);
    await expect(itemA.getByTestId('home-event-date-review-event')).toHaveText(a.clientName);
    await expect(itemA.getByTestId('home-event-date-review-date')).toContainText(longEventDate(a.eventDate));
    await expect(itemA.getByTestId('home-event-date-review-warning')).toHaveText(EVENT_DATE_WARNING_LABELS.FarFromUsual);
    await expect(authPage.getByTestId(`home-event-date-review-item-${near.eventId}`)).toHaveCount(0);

    // Financeiro: só consulta.
    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    try {
      const fHome = await apiGetHomeEventDateReview(financial.api);
      expect(fHome.section, 'Financeiro: sem a seção').toBeNull();
      expect(fHome.allClear, 'Financeiro: sem o chip').toBe(false);
      expect(await apiPendingDateReviewsCount(financial.api), 'Financeiro: contagem nula').toBeNull();
      const refused = await postEventDateReview(financial.api, a.eventId);
      expect(refused.status(), 'Financeiro conferindo').toBe(403);
      expect(await apiErrorCodes(refused)).toContain('Auth.PermissionDenied');

      const view = await openSessionPage(browser, financial.tokens);
      try {
        const fPage = view.page;
        await fPage.goto('/app');
        await expect(fPage.getByTestId('home-headline')).toBeVisible(SLOW_UI);
        await expect(fPage.getByTestId(`home-card-${HOME_EVENT_DATE_REVIEW_KEY}`), 'sem o card').toHaveCount(0);
        await expect(fPage.getByTestId(`home-chip-ok-${HOME_EVENT_DATE_REVIEW_KEY}`), 'sem o chip').toHaveCount(0);
        await fPage.goto('/app/dashboard');
        await expect(fPage.getByTestId('dashboard-kpi-cards')).toBeVisible(SLOW_UI);
        await expect(fPage.getByTestId('kpi-pending-date-reviews'), 'sem a linha do Painel').toHaveCount(0);
        await fPage.goto(`/app/events/${a.eventId}`);
        await expect(fPage.getByTestId('event-detail-date-review')).toBeVisible(SLOW_UI);
        await expect(fPage.getByTestId('event-detail-date-review-confirm'), 'sem "Conferido"').toHaveCount(0);
      } finally {
        await view.context.close();
      }
    } finally {
      await financial.api.dispose();
    }

    // Outra empresa: nunca vê, e conferir a festa de A é 404.
    const other = await signupNewTenant();
    const apiB = await createBearerApiContext(other.accessToken);
    try {
      await apiCompleteOnboarding(apiB);
      const homeB = await apiGetHomeEventDateReview(apiB);
      expect(homeB.section, 'B: sem a festa de A').toBeNull();
      expect(homeB.allClear, 'B: em dia').toBe(true);
      expect(await apiPendingDateReviewsCount(apiB)).toBe(0);
      const refusedB = await postEventDateReview(apiB, a.eventId);
      expect(refusedB.status(), 'B conferindo a festa de A').toBe(404);
      expect(await apiErrorCodes(refusedB)).toContain('Event.NotFound');

      const viewB = await openSessionPage(browser, { accessToken: other.accessToken, refreshToken: other.refreshToken });
      try {
        await viewB.page.goto('/app');
        await expect(viewB.page.getByTestId('home-headline')).toBeVisible(SLOW_UI);
        await expect(viewB.page.getByTestId(`home-card-${HOME_EVENT_DATE_REVIEW_KEY}`)).toHaveCount(0);
        await expect(viewB.page.getByTestId(`home-chip-ok-${HOME_EVENT_DATE_REVIEW_KEY}`)).toBeVisible();
      } finally {
        await viewB.context.close();
      }
    } finally {
      await apiB.dispose();
    }
    expect((await eventDateWarnings(authApi, a.eventId)).reviewedAt, 'nada mudou em A').toBeNull();

    // "Conferido" no detalhe: a faixa some, a festa sai do Início e o Histórico registra.
    await itemA.getByTestId('home-event-date-review-link').click();
    await authPage.waitForURL(new RegExp(`/app/events/${a.eventId}`), SLOW_UI);
    const banner = authPage.getByTestId('event-detail-date-review');
    await expect(banner).toBeVisible(SLOW_UI);
    await expect(authPage.getByTestId('event-detail-date-review-title')).toHaveText('Confira a data da festa');
    await expect(authPage.getByTestId('event-detail-date-review-date')).toContainText(EVENT_DATE_WARNING_LABELS.FarFromUsual);
    await authPage.getByTestId('event-detail-date-review-confirm').click();
    await expect(snack(authPage, 'Data da festa conferida.')).toBeVisible();
    await expect(banner).toHaveCount(0);

    expect((await eventDateWarnings(authApi, a.eventId)).reviewedAt, 'conferida').toBeTruthy();
    const repeated = await postEventDateReview(authApi, a.eventId);
    expect(repeated.status(), 'conferir de novo').toBe(409);
    expect(await apiErrorCodes(repeated)).toContain('Event.DateReviewNotPending');
    const afterReview = await apiGetHomeEventDateReview(authApi);
    expect(afterReview.section?.items.map((i) => i.eventId)).toEqual([b.eventId]);
    expect(await apiPendingDateReviewsCount(authApi)).toBe(1);

    await openEventHistoryTab(authPage, a.eventId);
    await expectHistoryLine(authPage, {
      phrase: `Data da festa conferida. Avisos: ${EVENT_DATE_WARNING_LABELS.FarFromUsual}`,
      actor: await apiCurrentUserName(authApi),
      badge: null,
    });

    // Mudar a data da festa B também a tira da lista.
    await apiPatchEvent(authApi, b.eventId, { eventDate: tenantDayPlus(FAR_DAYS + 4) });
    expect((await eventDateWarnings(authApi, b.eventId)).warnings, 'a data nova não carrega o aviso velho').toEqual([]);
    const cleared = await apiGetHomeEventDateReview(authApi);
    expect(cleared.section, 'nenhuma data para conferir').toBeNull();
    expect(cleared.allClear).toBe(true);
    expect(await apiPendingDateReviewsCount(authApi)).toBe(0);
    await authPage.goto('/app');
    await expect(authPage.getByTestId('home-headline')).toBeVisible(SLOW_UI);
    await expect(authPage.getByTestId(`home-chip-ok-${HOME_EVENT_DATE_REVIEW_KEY}`)).toBeVisible(SLOW_UI);
  });

  // ─── E16 — a data pedida pelo cliente (§7 CD-E) ──────────────────────────
  test('@crud E16: the date the client asked for (lead and conversation) shows on the budget, a year shift asks "O cliente pediu" before saving, another date warns "Data diferente", and a lead of another company brings nothing', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(600_000);
    // Todos os add-ons do teste antes de qualquer outra chamada da empresa,
    // inclusive os da conversa do fim: ligados por SQL, só valem se o cache de
    // entitlements (PLANO-PERFORMANCE §3) ainda não a leu.
    enableFeatureFlagDirect(tenant.tenantId, 'feature_leads');
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    enableFeatureFlagDirect(tenant.tenantId, 'feature_ai');
    enableFeatureFlagDirect(tenant.tenantId, 'feature_ai_conversations');

    // Lead com data desejada, convertido em orçamento.
    const desired = tenantDayPlus(20);
    const leadRes = await authApi.post('/api/leads', {
      data: {
        name: `Lead Data ${uniqueSuffix()}`,
        whatsAppPhone: uniqueMobilePhone(),
        email: `lead-data-${uniqueSuffix()}@e2e.test`,
        source: 'WhatsApp',
        isRecurring: false,
        desiredDate: desired,
        estimatedChildrenCount: 12,
        eventLocation: 'Salão de festas E2E, Curitiba',
      },
    });
    await assertOk(leadRes, 'POST /api/leads');
    const lead = await readJson<{ id: string }>(leadRes);
    const convertRes = await authApi.post(`/api/leads/${lead.id}/convert-to-budget`);
    await assertOk(convertRes, 'POST /api/leads/{id}/convert-to-budget');
    const { budgetId } = await readJson<{ budgetId: string }>(convertRes);
    const converted = (await apiGetBudget(authApi, budgetId)) as unknown as {
      eventDate: string;
      requestedEventDate: string | null;
      requestedEventDateSource: string | null;
    };
    expect(converted.eventDate, 'o orçamento nasce na data pedida').toBe(desired);
    expect(converted.requestedEventDate).toBe(desired);
    expect(converted.requestedEventDateSource).toBe('Lead');

    await openBudgetForm(authPage, budgetId, desired);
    const requestedLine = authPage.getByTestId('budget-form-requested-event-date');
    await expect(requestedLine).toHaveText(`Pedido pelo cliente: ${weekdayNumericEventDate(desired)} (lead)`);

    // Outra data: "Data diferente da pedida pelo cliente".
    const otherDate = shiftIso(desired, 3);
    await typeEventDate(authPage, otherDate);
    await expect(
      dateHintWarning(authPage, `Data diferente da pedida pelo cliente: ${weekdayNumericEventDate(desired)} (no lead).`),
    ).toBeVisible();

    // Só o ano trocado: "O cliente pediu …" e a confirmação antes de gravar.
    const yearShift = `${Number(desired.slice(0, 4)) + 1}${desired.slice(4)}`;
    const yearShiftMessage = `O cliente pediu ${weekdayNumericEventDate(desired)} (no lead); o orçamento está em ${numericEventDate(yearShift)}.`;
    await typeEventDate(authPage, yearShift);
    await expect(dateHintWarning(authPage, yearShiftMessage)).toBeVisible();
    await authPage.getByTestId('budget-form-save').click();
    let dialog = dateDialog(authPage);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('confirm-message')).toContainText(yearShiftMessage);
    await dialog.getByTestId('confirm-cancel').click();
    await expect(dialog).toHaveCount(0);
    expect(await budgetDate(authApi, budgetId), 'cancelar não grava').toBe(desired);
    await authPage.getByTestId('budget-form-save').click();
    dialog = dateDialog(authPage);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('confirm-ok')).toHaveText(`Confirmo: ${longEventDate(yearShift)}`);
    await dialog.getByTestId('confirm-ok').click();
    await authPage.waitForURL(/\/app\/budgets\/list/, SLOW_UI);
    expect(await budgetDate(authApi, budgetId), 'confirmado, grava').toBe(yearShift);

    // Lead de outra empresa: o id é ignorado, sem pedido, e o orçamento grava.
    const other = await signupNewTenant();
    const apiB = await createBearerApiContext(other.accessToken);
    let foreignLeadId = '';
    try {
      enableFeatureFlagDirect(other.tenantId, 'feature_leads');
      const foreign = await apiB.post('/api/leads', {
        data: {
          name: `Lead Outra ${uniqueSuffix()}`,
          whatsAppPhone: uniqueMobilePhone(),
          email: null,
          source: 'WhatsApp',
          isRecurring: false,
          desiredDate: tenantDayPlus(25),
        },
      });
      await assertOk(foreign, 'POST /api/leads (empresa B)');
      foreignLeadId = (await readJson<{ id: string }>(foreign)).id;
    } finally {
      await apiB.dispose();
    }
    const checkDate = tenantDayPlus(40);
    const checkRes = await authApi.get(`/api/budgets/event-date-check?eventDate=${checkDate}&sourceLeadId=${foreignLeadId}`);
    await assertOk(checkRes, 'GET /api/budgets/event-date-check');
    const check = await readJson<{ requestedEventDate: string | null; warnings: Array<{ code: string }> }>(checkRes);
    expect(check.requestedEventDate, 'sem o pedido do lead de B').toBeNull();
    expect(check.warnings.map((w) => w.code)).not.toContain('DiffersFromRequest');

    const basics = await setupBudgetBasics(authApi, 'Cliente Lead Alheio');
    const foreignBudgetRes = await authApi.post('/api/budgets', {
      data: {
        ...budgetRequestBody({ clientId: basics.clientId, activityIds: [basics.activityId], eventDate: checkDate }),
        sourceLeadId: foreignLeadId,
      },
    });
    await assertOk(foreignBudgetRes, 'POST /api/budgets com o lead de B');
    const foreignBudget = (await apiGetBudget(authApi, (await readJson<{ id: string }>(foreignBudgetRes)).id)) as unknown as {
      requestedEventDate: string | null;
    };
    expect(foreignBudget.requestedEventDate, 'o orçamento grava sem pedido').toBeNull();

    await authPage.goto(`/app/budgets/quick?leadId=${foreignLeadId}`);
    await expect(authPage.getByTestId('budget-form-page')).toBeVisible(SLOW_UI);
    const checked = authPage.waitForResponse(
      (r) => r.request().method() === 'GET' && r.url().includes('/api/budgets/event-date-check'),
    );
    await typeEventDate(authPage, checkDate);
    const checkResponse = await checked;
    expect(checkResponse.url(), 'a tela manda a origem').toContain(`sourceLeadId=${foreignLeadId}`);
    expect(checkResponse.status()).toBe(200);
    await expect(authPage.getByTestId('budget-form-eventDate-hint').getByTestId('event-date-hint-date')).toHaveText(
      longEventDate(checkDate),
    );
    await expect(requestedLine, 'a tela não traz o pedido de outra empresa').toHaveCount(0);

    // Conversa: a sugestão "Intenção de orçamento" abre o orçamento com o pedido.
    const phoneNumberId = seedWhatsappChannelDirect(tenant.tenantId);
    await assertOk(
      await authApi.put('/api/conversation-intelligence/config', {
        data: {
          enabled: true,
          extractLeads: false,
          extractBudgets: true,
          extractPayments: false,
          summarize: false,
          autoApplyLeads: false,
          autoApplyBudgets: false,
          autoApplySummaries: false,
          autoApplyMinConfidence: 0.8,
          contextWindowMessages: 20,
        },
      }),
      'PUT /api/conversation-intelligence/config',
    );
    const conversationDesired = tenantDayPlus(45);
    const marker = `datafesta${uid()}`;
    await fakeOpenAi.scriptNext(
      marker,
      JSON.stringify({
        extractions: [
          {
            type: 'BudgetIntent',
            confidence: 0.9,
            data: {
              desiredDate: conversationDesired,
              eventLocation: 'Salão de festas E2E, Curitiba',
              estimatedChildrenCount: 15,
              summary: `Cliente quer orçar a festa ${marker}`,
            },
          },
        ],
      }),
    );
    const phone = uniquePhoneE164();
    await receiveInbound(phoneNumberId, phone, `Oi! Quero orçar uma festa no dia ${numericEventDate(conversationDesired)} ${marker}`);
    const conversationId = await apiConversationIdByPhone(authApi, phone);
    await expect
      .poll(
        async () => {
          const res = await authApi.get(`/api/conversation-intelligence/conversations/${conversationId}/extractions`);
          if (!res.ok()) return [];
          return (await readJson<Array<{ type: string; status: string }>>(res)).map((e) => `${e.type}:${e.status}`);
        },
        { message: 'a intenção de orçamento da conversa', timeout: 300_000, intervals: [5_000] },
      )
      .toContain('BudgetIntent:Pending');

    await authPage.goto('/app/conversation-intelligence');
    await expect(authPage.getByTestId('ci-list')).toBeVisible(SLOW_UI);
    const card = authPage.getByTestId('ci-card').filter({ hasText: 'Intenção de orçamento' });
    await expect(card).toHaveCount(1);
    await card.getByTestId('ci-accept').click();
    await authPage.waitForURL(new RegExp(`/app/budgets/quick\\?.*conversationId=${conversationId}`), SLOW_UI);
    await expect(requestedLine).toHaveText(
      `Pedido pelo cliente: ${weekdayNumericEventDate(conversationDesired)} (conversa)`,
      SLOW_UI,
    );
  });

  // ─── E18 — dia da semana atípico (§8 CD-F) ───────────────────────────────
  test('@crud E18: with 30+ parties concentrated from Friday to Sunday, a Wednesday budget shows "Esta data cai numa quarta-feira" and only saves after "Confirmo"; Saturday saves straight; a recurring Wednesday budget does not ask; another company without that history is not warned', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(900_000);
    const { clientId, activityId } = await setupBudgetBasics(authApi, 'Cliente Semana');

    // 31 festas aceitas: 1 numa quarta (primeiro, com a amostra ainda abaixo de 30) e 30 de sexta a domingo.
    const firstWednesday = nextWeekday(tenantDayPlus(7), 3);
    const firstFriday = nextWeekday(tenantDayPlus(7), 5);
    const history = [firstWednesday, ...Array.from({ length: 30 }, (_, i) => shiftIso(firstFriday, Math.floor(i / 3) * 7 + (i % 3)))];
    for (const eventDate of history) {
      await setupAcceptedEvent(authApi, { clientId, activityIds: [activityId], budget: { eventDate } });
    }

    const wednesday = shiftIso(firstWednesday, 14);
    const saturday = shiftIso(firstFriday, 15);
    expect(dayOfWeekOf(wednesday)).toBe('Wednesday');
    expect(dayOfWeekOf(saturday)).toBe('Saturday');
    const weekdayMessage = 'Esta data cai numa quarta-feira. Só 3% dos seus eventos são nesse dia.';

    // API: a quarta pede a confirmação do dia; o sábado grava direto; a série às quartas não pede.
    const refused = await authApi.post('/api/budgets', {
      data: budgetRequestBody({ clientId, activityIds: [activityId], eventDate: wednesday, acknowledgedEventDateWarnings: null }),
    });
    expect(refused.status(), 'quarta sem a ciência').toBe(409);
    const confirmation = await errorData<EventDateConfirmationBody>(refused);
    expect(confirmation.warnings).toEqual([{ code: 'UnusualWeekday', message: weekdayMessage }]);

    const saturdayBudget = await apiCreateBudget(authApi, {
      clientId,
      activityIds: [activityId],
      eventDate: saturday,
      acknowledgedEventDateWarnings: null,
    });
    expect(await budgetDate(authApi, saturdayBudget.id), 'o sábado grava direto').toBe(saturday);

    const recurring = await apiCreateBudget(authApi, {
      clientId,
      activityIds: [activityId],
      eventDate: wednesday,
      recurrence: { daysOfWeek: ['Wednesday'], occurrenceCount: 3 },
      acknowledgedEventDateWarnings: null,
    });
    expect(await budgetDate(authApi, recurring.id), 'a série às quartas não pede').toBe(wednesday);

    // Tela: o rascunho do sábado levado para a quarta.
    await openBudgetForm(authPage, saturdayBudget.id, saturday);
    await typeEventDate(authPage, wednesday);
    await expect(dateHintWarning(authPage, weekdayMessage)).toBeVisible();
    await authPage.getByTestId('budget-form-save').click();
    const dialog = dateDialog(authPage);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('confirm-message')).toContainText(weekdayMessage);
    await expect(dialog.getByTestId('confirm-ok')).toHaveText(`Confirmo: ${longEventDate(wednesday)}`);
    expect(await budgetDate(authApi, saturdayBudget.id), 'antes de confirmar, nada gravado').toBe(saturday);
    await dialog.getByTestId('confirm-ok').click();
    await authPage.waitForURL(/\/app\/budgets\/list/, SLOW_UI);
    expect(await budgetDate(authApi, saturdayBudget.id), 'confirmado, grava').toBe(wednesday);

    // Outra empresa, sem esse histórico: a mesma quarta grava sem aviso.
    const other = await signupNewTenant();
    const apiB = await createBearerApiContext(other.accessToken);
    try {
      await apiCompleteOnboarding(apiB);
      const basicsB = await setupBudgetBasics(apiB, 'Cliente Outra Semana');
      const checkRes = await apiB.get(`/api/budgets/event-date-check?eventDate=${wednesday}`);
      await assertOk(checkRes, 'GET /api/budgets/event-date-check (B)');
      expect((await readJson<{ warnings: unknown[] }>(checkRes)).warnings, 'B: sem aviso').toEqual([]);
      const budgetB = await apiCreateBudget(apiB, {
        clientId: basicsB.clientId,
        activityIds: [basicsB.activityId],
        eventDate: wednesday,
        acknowledgedEventDateWarnings: null,
      });
      expect(await budgetDate(apiB, budgetB.id), 'B grava a quarta direto').toBe(wednesday);
    } finally {
      await apiB.dispose();
    }
  });
});
