import { APIRequestContext, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateClient,
  apiCreateCollaborator,
} from '../../helpers/api-entities';
import {
  CreateBudgetInput,
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiGetBudget,
  apiIssueEventFormLink,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  publicAcceptBody,
} from '../../helpers/api-event-flow';
import {
  addRequestByDialog,
  apiAddEventRequest,
  apiCreateRequestType,
  apiEventRequest,
  apiListBudgetRequests,
  apiListEventRequests,
  apiRequestTypeId,
  apiSetBudgetRequests,
  budgetRequestsUrl,
  openClientRequestsTab,
  putBudgetRequests,
} from '../../helpers/client-requests';
import { seedWhatsappChannelDirect } from '../../helpers/db-helper';
import { numericEventDate } from '../../helpers/event-date-check';
import { withoutPermissions } from '../../helpers/monthly-expenses';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { loginAsRole, setupAcceptedEvent } from '../../helpers/setup-flows';
import { fakeCnpj, uniqueMobilePhone } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';
import { enableWhatsAppFeaturesDirect, receiveInbound, toE164Br } from '../../helpers/whatsapp-flow';

/**
 * Fluxo: 5.13 — Pedidos do cliente no orçamento
 * Diagrama: docs/fluxos/negocio-5.13-pedidos-no-orcamento.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §11 (PC-I) e §12 (PC-J),
 * registro e2e E14, E16, E56, E57, E58 e E59.
 *
 * [DECISAO] E59: nenhum papel edita orçamento sem `budgets.community` (o mesmo
 * caso do E3 do `5.8`). A TELA recebe a lista de permissions sem o código; a API
 * é chamada pelo Financeiro de verdade, que não tem `budgets.community`.
 */

const VETO = 'Recreador que o cliente não quer';
const COLOR = 'Cor da roupa da equipe';
const UNSAVED = 'Há pedidos do cliente não salvos. Salve o orçamento antes de continuar.';

async function createDraft(api: APIRequestContext, overrides: Partial<CreateBudgetInput> = {}): Promise<string> {
  const clientId = overrides.clientId ?? (await apiCreateClient(api)).id;
  const activity = await apiCreateActivity(api);
  return (await apiCreateBudget(api, { ...overrides, clientId, activityIds: [activity.id] })).id;
}

async function sendAndGetToken(api: APIRequestContext, budgetId: string): Promise<string> {
  return extractTokenFromPublicUrl((await apiSendBudget(api, budgetId)).publicUrl);
}

/** O cliente aceita pelo link (sem contrato no aceite); devolve a festa. */
async function acceptByLink(token: string): Promise<string> {
  const publicApi = await createPublicApiContext();
  try {
    return (await apiAcceptPublicBudget(publicApi, token, publicAcceptBody())).eventId;
  } finally {
    await publicApi.dispose();
  }
}

async function budgetStatus(api: APIRequestContext, budgetId: string): Promise<string> {
  return ((await apiGetBudget(api, budgetId)) as unknown as { status: string }).status;
}

/** Abre o orçamento salvo e espera a seção de pedidos carregar. */
async function openBudget(page: Page, budgetId: string): Promise<void> {
  await page.goto(`/app/budgets/${budgetId}`);
  await expect(page.getByTestId('budget-form-page')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('client-requests-add')).toBeVisible({ timeout: 20_000 });
}

test.describe('Fluxo 5.13 — Pedidos do cliente no orçamento', () => {
  test('@flow E14: the requests of the budget become requests of the party when the client accepts by the link, and the public page shows "O que combinamos" without the team request', async ({
    authApi,
    authPage,
    page,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const vetoedName = `Pedro ${uniqueSuffix()}`;
    const vetoed = await apiCreateCollaborator(authApi, { name: vetoedName });
    const budgetId = await createDraft(authApi);
    await apiSetBudgetRequests(authApi, budgetId, [
      { typeName: 'Idioma da festa', selectedOptions: ['Inglês'], visibleToTeam: true },
      { typeName: VETO, targetCollaboratorId: vetoed.id },
    ]);
    const token = await sendAndGetToken(authApi, budgetId);

    await page.goto(`/budgets/${token}`);
    const agreed = page.getByTestId('agreed-requests');
    await expect(agreed).toContainText('O que combinamos', { timeout: 20_000 });
    await expect(agreed.locator('li')).toHaveCount(1);
    await expect(page.getByTestId('agreed-request-0')).toContainText('Idioma da festa');
    await expect(page.getByTestId('agreed-request-0')).toContainText('Inglês');

    const publicApi = await createPublicApiContext();
    try {
      const response = await publicApi.get(`/api/public/budgets/${token}`);
      await assertOk(response, 'GET proposta pública');
      const text = await response.text();
      expect(text, 'o nome do vetado não sai na resposta pública').not.toContain(vetoedName);
      expect(text).not.toContain(VETO);
    } finally {
      await publicApi.dispose();
    }

    const eventId = await acceptByLink(token);
    const requests = await apiListEventRequests(authApi, eventId);
    expect(requests.map((r) => r.typeName).sort()).toEqual(['Idioma da festa', VETO].sort());
    await openClientRequestsTab(authPage, eventId);
    await expect(authPage.getByTestId('client-requests-tab')).toContainText('Inglês');
    await expect(authPage.getByTestId('client-requests-group-Team')).toContainText(vetoedName);
  });

  test('@flow E57: "O que combinamos" lists, in the proposal and in the post-acceptance form, only the mandatory requests the team sees', async ({
    authApi,
    page,
  }) => {
    test.setTimeout(180_000);
    const note = `Anotação ${uniqueSuffix()}`;
    await apiCreateRequestType(authApi, note);
    const budgetId = await createDraft(authApi);
    await apiSetBudgetRequests(authApi, budgetId, [
      { typeName: 'Idioma da festa', selectedOptions: ['Inglês'], visibleToTeam: true },
      { typeName: 'Pintura facial', selectedOptions: ['Sem glitter'], visibleToTeam: true },
      { typeName: 'Gênero da equipe', selectedOptions: ['Só mulheres'] },
      { typeName: COLOR, selectedOptions: ['Azul'], strength: 'Preference', visibleToTeam: true },
      { typeName: note, description: 'Confirmar o som com antecedência' },
    ]);
    const token = await sendAndGetToken(authApi, budgetId);

    const expectAgreed = async () => {
      const agreed = page.getByTestId('agreed-requests');
      await expect(agreed).toContainText('O que combinamos', { timeout: 20_000 });
      await expect(agreed.locator('li')).toHaveCount(2);
      await expect(agreed).toContainText('Inglês');
      await expect(agreed).toContainText('Sem glitter');
      for (const hidden of ['Só mulheres', COLOR, note, 'Confirmar o som']) {
        await expect(page.locator('body'), `"${hidden}" não vai ao cliente`).not.toContainText(hidden);
      }
    };
    await page.goto(`/budgets/${token}`);
    await expectAgreed();

    const eventId = await acceptByLink(token);
    const form = await apiIssueEventFormLink(authApi, eventId);
    await page.goto(`/event-form/${form.token}`);
    await expectAgreed();
  });

  test('@flow E56: whom the client does not want enters the party by the hold made before the acceptance; the request warns in the party tab and the warning goes away when the person leaves the team', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const vetoedName = `Pedro ${uniqueSuffix()}`;
    const vetoed = await apiCreateCollaborator(authApi, { name: vetoedName });
    const budgetId = await createDraft(authApi);
    await apiSetBudgetRequests(authApi, budgetId, [{ typeName: VETO, targetCollaboratorId: vetoed.id }]);
    await assertOk(
      await authApi.post(`/api/budgets/${budgetId}/holds`, { data: { collaboratorIds: [vetoed.id] } }),
      'reservar a agenda do vetado',
    );
    const eventId = await acceptByLink(await sendAndGetToken(authApi, budgetId));
    const { id: requestId } = await apiEventRequest(authApi, eventId, VETO);

    await openClientRequestsTab(authPage, eventId);
    const warning = authPage.getByTestId(`client-request-staffing-warning-${requestId}`);
    await expect(warning).toHaveText(
      `${vetoedName} está na escala sem motivo registrado, e o cliente pediu para não escalar. Confira a escala.`,
    );

    await authPage.getByRole('tab', { name: 'Equipe', exact: true }).click();
    const remove = authPage.getByTestId(`event-detail-team-remove-${vetoed.id}`);
    await remove.click();
    await authPage.getByTestId('confirm-ok').click();
    await expect(remove).toHaveCount(0);
    await authPage.getByRole('tab', { name: 'Pedidos do cliente', exact: true }).click();
    await expect(authPage.getByTestId(`client-request-${requestId}`)).toBeVisible();
    await expect(warning).toHaveCount(0);
  });

  test('@crud E16: for a client who already had a party the new budget suggests its request, and the added one stays in the saved budget', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const clientName = `Cliente Volta ${uniqueSuffix()}`;
    const client = await apiCreateClient(authApi, { name: clientName });
    const activity = await apiCreateActivity(authApi, { status: 'Active' });
    const lastParty = tenantDayPlus(20);
    const { eventId } = await setupAcceptedEvent(authApi, {
      clientId: client.id,
      activityIds: [activity.id],
      budget: { eventDate: lastParty },
    });
    await apiAddEventRequest(authApi, eventId, COLOR, { selectedOptions: ['Azul'], visibleToTeam: true });
    const colorTypeId = await apiRequestTypeId(authApi, COLOR);

    await authPage.goto('/app/budgets/quick');
    await expect(authPage.getByTestId('budget-form-page')).toBeVisible({ timeout: 30_000 });
    await authPage.getByTestId('budget-form-clientId').fill(clientName);
    await authPage.getByTestId(`budget-form-clientId-option-${client.id}`).click();
    await expect(authPage.getByTestId(`client-request-suggestions-item-${colorTypeId}`)).toHaveText(
      new RegExp(`${COLOR}: Azul\\s+\\(festa de ${numericEventDate(lastParty)}\\)`),
    );
    await authPage.getByTestId(`client-request-suggestions-add-${colorTypeId}`).click();
    await expect(authPage.getByTestId('client-requests-group-Clothing')).toContainText('Azul');
    await expect(authPage.getByTestId('client-request-suggestions'), 'a sugestão usada some').toHaveCount(0);

    await authPage.getByTestId('budget-form-eventDate').fill(tenantDayPlus(40));
    await authPage.getByTestId('budget-form-eventStartTime').fill('14:00');
    await authPage.getByTestId('budget-form-eventEndTime').fill('17:00');
    await authPage.getByTestId('budget-form-childrenCount').fill('20');
    await authPage.getByTestId('budget-form-eventLocation').fill('Salão E2E');
    await authPage.getByTestId('budget-form-add-item').click();
    await authPage.getByTestId('budget-form-item-activity-0').click();
    await authPage.getByRole('option', { name: activity.name as string }).click();
    await authPage.getByTestId('budget-form-save').click();
    await authPage.waitForURL(/\/app\/budgets\/list(\?|$)/);

    const drafts = await unwrapList<{ id: string }>(
      await authApi.get(`/api/budgets?clientId=${client.id}&status=Draft`),
    );
    expect(drafts, 'um orçamento novo só').toHaveLength(1);
    const saved = await apiListBudgetRequests(authApi, drafts[0]!.id);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ typeName: COLOR, selectedOptions: ['Azul'], visibleToTeam: true });
  });

  test('@crud E16: in a partner sale, "Salvar e criar evento agora" with a request in the list creates the party already with it', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const partnerName = `Buffet ${uniqueSuffix()}`;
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
    await assertOk(partnerRes, 'criar parceiro');
    const partner = await readJson<{ id: string }>(partnerRes);

    await authPage.goto(`/app/budgets/quick?partnerId=${partner.id}`);
    await expect(authPage.getByTestId('budget-form-endCustomerName')).toBeVisible({ timeout: 30_000 });
    await authPage.getByTestId('budget-form-eventDate').fill(tenantDayPlus(30));
    await authPage.getByTestId('budget-form-eventStartTime').fill('14:00');
    await authPage.getByTestId('budget-form-eventEndTime').fill('17:00');
    await authPage.getByTestId('budget-form-childrenCount').fill('20');
    await authPage.getByTestId('budget-form-endCustomerName').fill('Família Souza');
    await addRequestByDialog(authPage, COLOR, { option: 'Azul' });

    // O botão espera a ficha do parceiro (que preenche o local) e a prévia de preço (2.8).
    const saveAndCreate = authPage.getByTestId('budget-form-save-and-create-event');
    await expect(authPage.getByTestId('budget-form-eventLocation')).toHaveValue(partnerName);
    await expect(saveAndCreate).toBeEnabled({ timeout: 15_000 });
    await saveAndCreate.click();
    await authPage.getByTestId('confirm-ok').click();
    await authPage.waitForURL(/\/app\/events\/[0-9a-f-]{36}(\?|$)/i, { timeout: 20_000 });
    const eventId = new URL(authPage.url()).pathname.split('/').pop()!;
    const request = await apiEventRequest(authApi, eventId, COLOR);
    expect(request.selectedOptions).toEqual(['Azul']);
  });

  test('@flow E58: with an unsaved request, "Enviar", "Enviar por WhatsApp", "Fechar orçamento" and "Duplicar" stop with the warning; after saving they go on, and the copy starts without requests', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(240_000);
    enableWhatsAppFeaturesDirect(tenant.tenantId);
    await apiCompleteOnboarding(authApi);
    const phoneNumberId = seedWhatsappChannelDirect(tenant.tenantId);
    const phone = uniqueMobilePhone();
    const client = await apiCreateClient(authApi, { name: `Cliente ${uniqueSuffix()}`, phone });
    const budgetId = await createDraft(authApi, { clientId: client.id });
    // O cliente escreveu hoje: a janela de 24 h aberta dispensa o modelo aprovado.
    await receiveInbound(phoneNumberId, toE164Br(phone), 'Oi, quero o orçamento');

    await openBudget(authPage, budgetId);
    await addRequestByDialog(authPage, 'Fotos das crianças', { option: 'Não fotografar' });
    for (const button of ['send', 'send-whatsapp', 'accept', 'duplicate']) {
      await authPage.getByTestId(`budget-form-${button}`).click();
      const warning = snack(authPage, UNSAVED);
      await expect(warning, `"${button}" avisa`).toBeVisible();
      await expect(authPage.getByTestId('confirm-ok'), `"${button}" não abre a confirmação`).toHaveCount(0);
      await warning.getByRole('button').click();
      await expect(authPage.locator('mat-snack-bar-container')).toHaveCount(0);
    }
    await expect(authPage).toHaveURL(new RegExp(`/app/budgets/${budgetId}`));
    expect(await budgetStatus(authApi, budgetId), 'nada foi enviado').toBe('Draft');
    expect(await apiListBudgetRequests(authApi, budgetId), 'nada foi gravado').toHaveLength(0);
    const all = await unwrapList<{ id: string }>(await authApi.get(`/api/budgets?clientId=${client.id}`));
    expect(all, 'nenhuma cópia').toHaveLength(1);

    await authPage.getByTestId('budget-form-save').click();
    await authPage.waitForURL(/\/app\/budgets\/list(\?|$)/);
    expect(await apiListBudgetRequests(authApi, budgetId), 'o pedido salvo').toHaveLength(1);

    // Duplicar: a cópia abre sem pedidos.
    await openBudget(authPage, budgetId);
    await authPage.getByTestId('budget-form-duplicate').click();
    await expect(snack(authPage, 'Orçamento duplicado')).toBeVisible();
    await expect(authPage).not.toHaveURL(new RegExp(budgetId));
    await expect(authPage.getByTestId('client-requests-empty')).toHaveText('Nenhum pedido do cliente neste orçamento.');

    // Enviar.
    await openBudget(authPage, budgetId);
    await authPage.getByTestId('budget-form-send').click();
    await authPage.getByTestId('confirm-ok').click();
    await expect(authPage.getByTestId('send-budget-link')).toBeVisible();
    await authPage.getByTestId('send-budget-close').click();
    await authPage.waitForURL(/\/app\/budgets\/list(\?|$)/);
    expect(await budgetStatus(authApi, budgetId)).toBe('Sent');

    // Enviar por WhatsApp e fechar, do orçamento enviado.
    await openBudget(authPage, budgetId);
    await authPage.getByTestId('budget-form-send-whatsapp').click();
    await expect(snack(authPage, 'Orçamento enviado pelo WhatsApp.')).toBeVisible({ timeout: 20_000 });
    await authPage.getByTestId('budget-form-accept').click();
    await authPage.getByTestId('confirm-ok').click();
    await expect(snack(authPage, 'Orçamento fechado')).toBeVisible({ timeout: 20_000 });
    expect(await budgetStatus(authApi, budgetId)).toBe('Accepted');
  });

  test('@flow E59: without the community permission the requests of a community budget are read-only (403 by the API); from another company, 404', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(180_000);
    await apiCompleteOnboarding(authApi);
    const budgetId = await createDraft(authApi, { chargeMode: 'Community' });
    await apiSetBudgetRequests(authApi, budgetId, [
      { typeName: COLOR, selectedOptions: ['Azul'], strength: 'Preference', visibleToTeam: true },
    ]);
    const saved = await apiListBudgetRequests(authApi, budgetId);

    await withoutPermissions(authPage, ['budgets.community']);
    await authPage.goto(`/app/budgets/${budgetId}`);
    await expect(authPage.getByTestId('budget-form-locked')).toContainText(
      'Só quem tem a permissão de ação comunitária edita este orçamento.',
      { timeout: 30_000 },
    );
    await expect(authPage.getByTestId(`client-request-${saved[0]!.id}`)).toContainText('Azul');
    await expect(authPage.getByTestId('client-requests-add')).toHaveCount(0);
    await expect(authPage.getByTestId(`client-request-edit-${saved[0]!.id}`)).toHaveCount(0);
    await expect(authPage.getByTestId(`client-request-delete-${saved[0]!.id}`)).toHaveCount(0);

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    try {
      const typeId = await apiRequestTypeId(authApi, COLOR);
      const read = await financial.api.get(budgetRequestsUrl(budgetId));
      await assertOk(read, 'GET pedidos do comunitário como Financeiro');
      expect((await readJson<{ editable: boolean }>(read)).editable).toBe(false);
      const denied = await putBudgetRequests(financial.api, budgetId, [{ typeId, selectedOptions: ['Preta'] }]);
      expect(denied.status(), 'PUT sem a permissão').toBe(403);
    } finally {
      await financial.api.dispose();
    }

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      const typeId = await apiRequestTypeId(otherApi, COLOR);
      expect((await otherApi.get(budgetRequestsUrl(budgetId))).status(), 'GET de outra empresa').toBe(404);
      const write = await putBudgetRequests(otherApi, budgetId, [{ typeId, selectedOptions: ['Preta'] }]);
      expect(write.status(), 'PUT de outra empresa').toBe(404);
    } finally {
      await otherApi.dispose();
    }
    expect(await apiListBudgetRequests(authApi, budgetId), 'nada mudou').toEqual(saved);
  });
});
