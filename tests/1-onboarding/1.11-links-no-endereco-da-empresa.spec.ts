import type { APIRequestContext, Browser, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  addendumTokenFromUrl,
  apiCreateAddendumPublicLink,
  apiCreateContractAddendum,
  freeTextClause,
  setupManuallyFormalizedContract,
} from '../../helpers/addendums';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding, apiCreateActivity, apiCreateClient } from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiCreatePublicEvent,
  apiCreateTicketOrderStatusLink,
  apiCreateTicketSaleLink,
  apiCreateTicketType,
  apiGetBudget,
  apiGetPublicBudget,
  apiIssueEventFormLink,
  apiListTicketParticipants,
  apiRegisterDeferredTicketSale,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
} from '../../helpers/api-event-flow';
import {
  apiGetCompanyAddress,
  apiSetCompanySubdomain,
  companySiteUrl,
  systemUrl,
  uniqueCompanyAddress,
} from '../../helpers/company-address';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { passAcceptEventDateStep } from '../../helpers/event-date-check';
import { tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import { RentalHandoverTerm, apiIssueRentalHandoverTerm, apiPutRentalTermTemplate } from '../../helpers/rental-handover-term';
import {
  apiCreateEquipmentType,
  apiCreateEquipmentUnit,
  apiCreateRental,
  apiTransitionRental,
} from '../../helpers/rental-preparation';
import { openSessionPage, setupAcceptedEvent } from '../../helpers/setup-flows';
import { fakeCpf, formatCpf } from '../../helpers/test-data';
import { snack } from '../../helpers/ui';

/**
 * Fluxo: 1.11 — Links ao cliente no endereço da empresa
 * Diagrama: docs/fluxos/negocio-1.11-links-no-endereco-da-empresa.mmd
 * Cenário: docs/cenarios-de-teste/1-onboarding/1.11-links-no-endereco-da-empresa.md
 * (CF-01 a CF-04, CE-01)
 *
 * PLANO-SUBDOMINIO-POR-EMPRESA §5 (SD-C; registro e2e E6, E7, E21 e E22):
 * - regra 1: todo link ao cliente sai na `LinkBaseUrl` da empresa dona do
 *   registro (`http://<endereço>.localhost:<porta do front>` no e2e): orçamento,
 *   formulário do evento, venda e situação do ingresso (com o `?order=`), aceite
 *   do aditivo e termo de entrega;
 * - regra 3: empresa sem endereço continua na base padrão (`Budget:PublicLinkBaseUrl`),
 *   e a tela a mostra na origem do navegador (`shareableLink`, regra 6, D14);
 * - regra 5 e D9: qualquer host aceita qualquer token. O link de antes do endereço
 *   continua abrindo, e o link de A aberto no endereço de B mostra só A.
 */

const TERM_TEMPLATE = {
  title: 'Termo de entrega dos brinquedos',
  body: 'Locação {locacao.numero}\n\nEu, {cliente.nome}, recebo da {empresa.nome} os brinquedos abaixo:\n{itens}',
};

/** Empresa nova fora da fixture, com o onboarding concluído; quem chama dá `dispose` no `api`. */
async function otherCompany(): Promise<{ api: APIRequestContext; tokens: { accessToken: string; refreshToken: string } }> {
  const signup = await signupNewTenant();
  const api = await createBearerApiContext(signup.accessToken);
  await apiCompleteOnboarding(api);
  return { api, tokens: signup };
}

/** O navegador do cliente: contexto novo, sem sessão. Quem chama fecha o contexto. */
async function openClientPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  return context.newPage();
}

/** Orçamento em rascunho de um cliente com CPF (o aceite pela tela pede o documento). */
async function draftBudget(api: APIRequestContext) {
  const cpf = fakeCpf();
  const clientName = `Cliente Link ${uniqueSuffix()}`;
  const client = await apiCreateClient(api, { name: clientName, document: cpf });
  const activity = await apiCreateActivity(api);
  const eventDate = tenantDayPlus(30);
  const budget = await apiCreateBudget(api, { clientId: client.id, activityIds: [activity.id], eventDate });
  return { budgetId: budget.id, cpf, eventDate, clientName };
}

/**
 * "Enviar" na tela do orçamento e confirmar; devolve o "Link público" da janela
 * "Orçamento enviado" e a `publicUrl` que o back devolveu no envio.
 */
async function sendOnTheBudgetScreen(page: Page, budgetId: string): Promise<{ shown: string; backUrl: string }> {
  await page.goto(`/app/budgets/${budgetId}`);
  await page.getByTestId('budget-form-send').click({ timeout: 45_000 });
  const send = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith(`/api/budgets/${budgetId}/send`),
  );
  await page.getByTestId('confirm-ok').click();
  const response = await send;
  expect(response.status(), 'POST /api/budgets/{id}/send').toBe(200);
  const backUrl = ((await response.json()) as { data: { publicUrl: string } }).data.publicUrl;
  const link = page.getByTestId('send-budget-link');
  await expect(link).toBeVisible({ timeout: 30_000 });
  return { shown: await link.inputValue(), backUrl };
}

/** O aceite pela página pública já aberta (molde do 5.3 E6). */
async function acceptOnThePublicPage(page: Page, cpf: string, eventDate: string): Promise<void> {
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

test.describe('Fluxo 1.11 — Links ao cliente no endereço da empresa', () => {
  test.describe.configure({ timeout: 300_000 });

  test('E6 @crud the sent budget leaves on the company address and the client accepts through it; the link of a company without address stays on the default (1.11 CF-01, CF-03)', async ({
    authApi,
    authPage,
    browser,
  }) => {
    await apiCompleteOnboarding(authApi);
    const address = uniqueCompanyAddress('links');
    const company = await apiSetCompanySubdomain(authApi, address);
    const site = companySiteUrl(address, '');
    const budget = await draftBudget(authApi);

    // CF-01 passos 1 e 2 — "Enviar" na tela do orçamento: o "Link público" está no endereço da empresa.
    const { shown, backUrl } = await sendOnTheBudgetScreen(authPage, budget.budgetId);
    expect(backUrl.startsWith(`${site}/budgets/`), `publicUrl no endereço da empresa: ${backUrl}`).toBe(true);
    expect(shown, 'a janela mostra o link como o back o montou').toBe(backUrl);
    await authPage.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(systemUrl('/')).origin,
    });
    await authPage.getByTestId('send-budget-copy-link').click();
    await expect(snack(authPage, 'Link copiado')).toBeVisible();
    expect(await authPage.evaluate(() => navigator.clipboard.readText()), 'o link copiado é o da janela').toBe(shown);

    // CF-01 passo 3 — o cliente abre o link no endereço da empresa e aceita.
    const client = await openClientPage(browser);
    try {
      await client.goto(shown);
      expect(new URL(client.url()).host, 'a proposta abre no endereço da empresa').toBe(new URL(site).host);
      await expect(client.getByTestId('public-budget-tenant')).toHaveText(company.name, { timeout: 30_000 });
      await expect(client.getByTestId('public-budget-client')).toHaveText(budget.clientName);
      await acceptOnThePublicPage(client, budget.cpf, budget.eventDate);
    } finally {
      await client.context().close();
    }
    const accepted = (await apiGetBudget(authApi, budget.budgetId)) as unknown as { status: string };
    expect(accepted.status).toBe('Accepted');

    // CF-03 — a empresa sem endereço continua no padrão: o back na base padrão, a tela
    // na origem do navegador, e o cliente abre a proposta normalmente.
    const other = await otherCompany();
    const otherSession = await openSessionPage(browser, other.tokens);
    try {
      expect((await apiGetCompanyAddress(other.api)).subdomain, 'a outra empresa não tem endereço').toBeNull();
      const otherBudget = await draftBudget(other.api);
      const sent = await sendOnTheBudgetScreen(otherSession.page, otherBudget.budgetId);
      const token = extractTokenFromPublicUrl(sent.backUrl);
      const publicDomain = new URL(systemUrl('/')).host;
      expect(new URL(sent.backUrl).host.endsWith(`.${publicDomain}`), `o back não usa um endereço de empresa: ${sent.backUrl}`).toBe(
        false,
      );
      expect(sent.shown, 'a janela mostra o link na origem do navegador').toBe(systemUrl(`/budgets/${token}`));

      const otherClient = await openClientPage(browser);
      try {
        await otherClient.goto(sent.shown);
        await expect(otherClient.getByTestId('public-budget-accept')).toBeVisible({ timeout: 30_000 });
      } finally {
        await otherClient.context().close();
      }
    } finally {
      await otherSession.context.close();
      await other.api.dispose();
    }
  });

  test('E7 @flow the link of company A opened on the address of company B shows only A (1.11 CE-01)', async ({
    authApi,
    browser,
  }) => {
    const address = uniqueCompanyAddress('dona');
    const company = await apiSetCompanySubdomain(authApi, address);
    const budget = await draftBudget(authApi);
    const sent = await apiSendBudget(authApi, budget.budgetId);
    expect(sent.publicUrl.startsWith(`${companySiteUrl(address, '')}/budgets/`), sent.publicUrl).toBe(true);

    const other = await otherCompany();
    const client = await openClientPage(browser);
    try {
      const otherAddress = uniqueCompanyAddress('alheia');
      const otherCompanyName = (await apiSetCompanySubdomain(other.api, otherAddress)).name;

      // CE-01 — o mesmo link, com o endereço trocado à mão pelo da outra empresa.
      const edited = new URL(sent.publicUrl);
      edited.host = new URL(companySiteUrl(otherAddress, '')).host;
      await client.goto(edited.toString());
      await expect(client.getByTestId('public-budget-tenant')).toHaveText(company.name, { timeout: 30_000 });
      await expect(client.getByTestId('public-budget-client')).toHaveText(budget.clientName);
      await expect(client.getByTestId('public-budget-accept')).toBeVisible();
      await expect(client.locator('body'), 'nada da outra empresa na página da proposta').not.toContainText(
        otherCompanyName,
      );
    } finally {
      await client.context().close();
      await other.api.dispose();
    }
  });

  test('E21 @flow the event form, the ticket sale and order status, the addendum acceptance and the handover term leave on the company address and open through it (1.11 CF-02)', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    // Os add-ons antes de qualquer leitura da empresa (cache de entitlements de 60 s, `tests/CLAUDE.md`).
    enableFeatureFlagDirect(tenant.tenantId, 'feature_ticketing');
    enableFeatureFlagDirect(tenant.tenantId, 'feature_equipment_rental');
    enableFeatureFlagDirect(tenant.tenantId, 'feature_digital_signature');
    await apiCompleteOnboarding(authApi);
    const address = uniqueCompanyAddress('outros');
    const company = await apiSetCompanySubdomain(authApi, address);
    const site = companySiteUrl(address, '');

    const client = await openClientPage(browser);
    try {
      // Formulário do evento.
      const { eventId } = await setupAcceptedEvent(authApi);
      const form = await apiIssueEventFormLink(authApi, eventId);
      expect(form.url, 'link do formulário do evento').toBe(`${site}/event-form/${form.token}`);
      await client.goto(form.url);
      await expect(client.getByTestId('public-form-clientCpf')).toBeVisible({ timeout: 30_000 });
      await expect(client.getByTestId('public-form-invalid-link')).toHaveCount(0);

      // Venda de ingressos e a situação do pedido (com o `?order=`).
      const publicEvent = await apiCreatePublicEvent(authApi, { title: `Evento publico endereco ${uniqueSuffix()}` });
      const type = await apiCreateTicketType(authApi, publicEvent.id);
      const sale = await apiCreateTicketSaleLink(authApi, publicEvent.id);
      expect(sale.url, 'link de venda dos ingressos').toBe(`${site}/tickets/${sale.token}`);
      await client.goto(sale.url);
      await expect(client.getByTestId(`ticket-plus-${type.id}`)).toBeVisible({ timeout: 30_000 });
      await expect(client.getByTestId('ticket-invalid-link')).toHaveCount(0);

      const buyer = `Fiado Endereco ${uniqueSuffix()}`;
      await apiRegisterDeferredTicketSale(authApi, publicEvent.id, type.id, buyer);
      const order = (await apiListTicketParticipants(authApi, publicEvent.id)).find((p) => p.responsibleName === buyer);
      expect(order, 'o pedido fiado existe').toBeTruthy();
      const status = await apiCreateTicketOrderStatusLink(authApi, publicEvent.id, order!.orderId);
      expect(status.url, 'link da situação do pedido').toBe(`${site}/tickets/${sale.token}?order=${status.statusToken}`);
      await client.goto(status.url);
      await expect(client.getByTestId('ticket-short-code')).toHaveText(order!.shortCode, { timeout: 30_000 });

      // Aceite do aditivo: o back e a aba "Contrato" da festa mostram o link no endereço.
      const contract = await setupManuallyFormalizedContract(authApi, tenant.tenantId);
      const addendum = await apiCreateContractAddendum(authApi, contract.contractId, {
        reason: 'Inclui uma clausula pelo link no endereco da empresa',
        clauses: [freeTextClause('endereco da empresa').op],
      });
      const addendumLink = await apiCreateAddendumPublicLink(authApi, addendum.id);
      expect(addendumLink.url, 'link de aceite do aditivo').toBe(`${site}/addendums/${addendumTokenFromUrl(addendumLink.url)}`);
      await authPage.goto(`/app/events/${contract.eventId}`);
      await authPage.getByRole('tab', { name: 'Contrato', exact: true }).click({ timeout: 45_000 });
      await expect(authPage.getByTestId(`addendum-public-link-url-${addendum.id}`)).toHaveText(addendumLink.url, {
        timeout: 30_000,
      });
      await client.goto(addendumLink.url);
      await expect(client.getByTestId('public-addendum-company')).toHaveText(company.name, { timeout: 30_000 });

      // Termo de entrega da locação.
      await apiPutRentalTermTemplate(authApi, TERM_TEMPLATE);
      const equipment = await apiCreateEquipmentType(authApi, { name: `Castelo endereco ${uniqueSuffix()}`, depositAmount: 0 });
      const unit = await apiCreateEquipmentUnit(authApi, equipment.id);
      const renter = await apiCreateClient(authApi);
      const rental = await apiCreateRental(authApi, { clientId: renter.id, deliveryDate: tenantDayPlus(5), unitIds: [unit.id] });
      await apiTransitionRental(authApi, rental.id, 'Reserved');
      await apiTransitionRental(authApi, rental.id, 'Confirmed');
      const term = (await apiIssueRentalHandoverTerm(authApi, rental.id)) as RentalHandoverTerm & { publicUrl: string | null };
      expect(term.publicUrl, 'link do termo de entrega').toBe(`${site}/rental-terms/${term.publicToken}`);
      await client.goto(term.publicUrl!);
      await expect(client.getByTestId('public-rental-term-company')).toHaveText(company.name, { timeout: 30_000 });
      await expect(client.getByTestId('public-rental-term-invalid')).toHaveCount(0);
    } finally {
      await client.context().close();
    }
  });

  test('E22 @flow the link sent before the company chose its address keeps opening on the default address (1.11 CF-04)', async ({
    authApi,
    browser,
  }) => {
    // Enviado antes do endereço: o link sai na base padrão.
    const budget = await draftBudget(authApi);
    const sent = await apiSendBudget(authApi, budget.budgetId);
    const token = extractTokenFromPublicUrl(sent.publicUrl);
    const address = uniqueCompanyAddress('depois');
    expect(new URL(sent.publicUrl).host, 'o link antigo não está no endereço da empresa').not.toBe(
      new URL(companySiteUrl(address, '')).host,
    );

    // A empresa escolhe o endereço depois.
    const company = await apiSetCompanySubdomain(authApi, address);
    expect(company.subdomain).toBe(address);

    const client = await openClientPage(browser);
    try {
      // CF-04 — o link antigo, no endereço padrão, abre a proposta com o nome da empresa.
      await client.goto(systemUrl(`/budgets/${token}`));
      await expect(client.getByTestId('public-budget-tenant')).toHaveText(company.name, { timeout: 30_000 });
      await expect(client.getByTestId('public-budget-accept')).toBeVisible();
    } finally {
      await client.context().close();
    }

    // O orçamento segue "Enviado", e o cliente aceita por esse link.
    const publicApi = await createPublicApiContext();
    try {
      expect((await apiGetPublicBudget(publicApi, token)).status).toBe('Sent');
      expect((await apiAcceptPublicBudget(publicApi, token)).status).toBe('Accepted');
    } finally {
      await publicApi.dispose();
    }
  });
});
