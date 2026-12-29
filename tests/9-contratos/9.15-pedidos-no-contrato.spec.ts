import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiCreateActivity,
  apiCreateClient,
  apiCreateCollaborator,
  apiCreateEventCategory,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiSendBudget,
  createPublicApiContext,
  extractTokenFromPublicUrl,
  publicAcceptBody,
} from '../../helpers/api-event-flow';
import { apiCreateRequestType, apiSetBudgetRequests } from '../../helpers/client-requests';
import { compactText, pdfText } from '../../helpers/pdf-text';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { apiCreateActiveContractTemplate } from '../../helpers/setup-flows';
import { fakeCpf } from '../../helpers/test-data';

/**
 * Fluxo: 9.15 — Pedidos obrigatórios no contrato
 * Diagrama: docs/fluxos/negocio-9.15-pedidos-no-contrato.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §13 (PC-K), registro e2e E17.
 */

test.describe('Fluxo 9.15 — Pedidos no contrato', () => {
  test('@flow E17: the draft shows only the mandatory requests the team sees, joined by "; "; the acceptance with contract goes through and the contract of the party carries the same text', async ({
    authApi,
  }) => {
    test.setTimeout(180_000);
    const clause = 'Pedidos combinados com o cliente: {pedidos.obrigatorios}. Fim dos pedidos.';
    const templateId = await apiCreateActiveContractTemplate(authApi, { bodyHtml: `<p>${clause}</p>`, bodyPlain: clause });
    const category = await apiCreateEventCategory(authApi, { group: 'Festa', name: `Contrato ${uniqueSuffix()}` });
    await assertOk(
      await authApi.put(`/api/contract-templates/${templateId}/default-categories`, {
        data: { categoryIds: [category.id] },
      }),
      'PUT default-categories',
    );
    await apiSetSettingParameter(authApi, 'CONTRACT_AT_ACCEPTANCE', 'true');

    const clientName = 'Marcia Souza';
    const cpf = fakeCpf();
    const phone = '41999998888';
    const client = await apiCreateClient(authApi, { name: clientName, document: cpf, phone });
    const activity = await apiCreateActivity(authApi);
    const vetoed = await apiCreateCollaborator(authApi, { name: 'Pedro Recusado' });
    const note = 'Observação do gestor';
    await apiCreateRequestType(authApi, note);
    const budget = await apiCreateBudget(authApi, {
      clientId: client.id,
      activityIds: [activity.id],
      eventCategoryId: category.id,
    });
    await apiSetBudgetRequests(authApi, budget.id, [
      { typeName: 'Idioma da festa', selectedOptions: ['Inglês'], visibleToTeam: true },
      { typeName: 'Pintura facial', selectedOptions: ['Sem glitter'], description: 'Só no rosto', visibleToTeam: true },
      { typeName: 'Recreador que o cliente não quer', targetCollaboratorId: vetoed.id },
      { typeName: 'Fotos das crianças', selectedOptions: ['Não fotografar'], strength: 'Preference', visibleToTeam: true },
      { typeName: note, description: 'Confirmar o som com antecedência' },
    ]);
    const token = extractTokenFromPublicUrl((await apiSendBudget(authApi, budget.id)).publicUrl);

    const publicApi = await createPublicApiContext();
    let previewText: string;
    let eventId: string;
    try {
      const preview = await publicApi.post(`/api/public/budgets/${token}/contract-preview`, {
        data: {
          clientName,
          clientDocument: cpf,
          clientEmail: null,
          clientPhone: phone,
          clientAddress: publicAcceptBody().clientAddress,
        },
      });
      await assertOk(preview, 'POST contract-preview');
      previewText = compactText(pdfText(await preview.body()));
      const hash = preview.headers()['x-contract-pdf-sha256'];
      expect(hash, 'a minuta devolve o hash').toBeTruthy();

      // O hash da minuta lida confere no aceite: sem 409 de contrato mudado.
      const accepted = await apiAcceptPublicBudget(publicApi, token, {
        ...publicAcceptBody(),
        formData: { clientFullName: clientName, clientCpf: cpf, clientPhone: phone, clientEmail: null, isConfirmed: true },
        acceptedContractPdfHash: hash,
      });
      eventId = accepted.eventId;
    } finally {
      await publicApi.dispose();
    }

    const byEvent = await authApi.get(`/api/contracts/by-event/${eventId}`);
    await assertOk(byEvent, 'GET contrato da festa');
    const data = await readJson<{ id: string } | Array<{ id: string }>>(byEvent);
    const contract = Array.isArray(data) ? data[0] : data;
    expect(contract?.id, 'o aceite formalizou o contrato').toBeTruthy();
    const pdf = await authApi.get(`/api/contracts/${contract!.id}/pdf`);
    await assertOk(pdf, 'GET PDF do contrato');
    const contractText = compactText(pdfText(await pdf.body()));

    // A frase fechada (do rótulo ao "Fim") prova que nenhum outro pedido entrou nela.
    const sentence = compactText(
      'Pedidos combinados com o cliente: Idioma da festa: Inglês; Pintura facial: Sem glitter — Só no rosto. Fim dos pedidos.',
    );
    for (const [label, text] of Object.entries({ minuta: previewText, contrato: contractText })) {
      expect(text, label).toContain(sentence);
      for (const hidden of ['Pedro Recusado', 'Não fotografar', 'Confirmar o som']) {
        expect(text, `${label} sem "${hidden}"`).not.toContain(compactText(hidden));
      }
    }
  });
});
