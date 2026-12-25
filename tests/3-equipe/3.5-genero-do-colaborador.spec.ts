import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { apiCompleteOnboarding, apiCreateCollaborator } from '../../helpers/api-entities';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { loginAsRole, openSessionPage } from '../../helpers/setup-flows';

/**
 * Fluxo: 3.5 — Gênero do colaborador
 * Diagrama: docs/fluxos/negocio-3.5-genero-do-colaborador.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §7 (PC-E), registro e2e E7.
 */

test.describe('Fluxo 3.5 — Gênero do colaborador', () => {
  test('@flow E7: the manager sees the gender of the collaborator; the Financial role opens the same record without the field, and the API sends it null', async ({
    authApi,
    authPage,
    browser,
    tenant,
  }) => {
    await apiCompleteOnboarding(authApi);
    const name = `Ana ${uniqueSuffix()}`;
    const collaborator = await apiCreateCollaborator(authApi, { name, gender: 'Female' });
    const route = `/app/collaborators/${collaborator.id}`;

    await authPage.goto(route);
    await expect(authPage.getByTestId('collaborator-form-name')).toHaveValue(name, { timeout: 20_000 });
    await expect(authPage.getByTestId('collaborator-form-gender')).toContainText('Feminino');

    const financial = await loginAsRole(tenant.tenantId, 'Financial');
    const { page, context } = await openSessionPage(browser, financial.tokens);
    try {
      await page.goto(route);
      // O campo de nome preenchido prova que a ficha carregou antes de procurar o gênero.
      await expect(page.getByTestId('collaborator-form-name')).toHaveValue(name, { timeout: 20_000 });
      await expect(page.getByTestId('collaborator-form-gender')).toHaveCount(0);
      await expect(page.getByTestId('collaborator-form-gender-hint')).toHaveCount(0);

      const detail = await financial.api.get(`/api/collaborators/${collaborator.id}`);
      await assertOk(detail, 'GET colaborador como Financeiro');
      expect((await readJson<{ gender: string | null }>(detail)).gender, 'gênero para o Financeiro').toBeNull();
      const list = await financial.api.get('/api/collaborators');
      await assertOk(list, 'GET lista de colaboradores como Financeiro');
      expect(await list.text(), 'a lista também não traz o gênero').not.toContain('Female');
    } finally {
      await context.close();
      await financial.api.dispose();
    }
  });
});
