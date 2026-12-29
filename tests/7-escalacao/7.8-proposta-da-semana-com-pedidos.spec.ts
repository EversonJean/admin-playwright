import { APIRequestContext, Page } from '@playwright/test';

import { authTest as test, expect } from '../../fixtures/auth.fixture';
import {
  apiAddCollaboratorSkill,
  apiCompleteOnboarding,
  apiCreateCollaborator,
  apiFindOrCreateSkill,
  apiSetAiFeature,
} from '../../helpers/api-entities';
import { apiAddEventRequest } from '../../helpers/client-requests';
import { enableFeatureFlagDirect } from '../../helpers/db-helper';
import { shiftIso } from '../../helpers/event-date-check';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { uniqueSuffix } from '../../helpers/rain-plan';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import { WEEK_STAFFING_ROUTE, nextSaturday } from '../../helpers/week-staffing';

/**
 * Fluxo: 7.8 — Proposta da semana com os pedidos do cliente
 * Diagrama: docs/fluxos/negocio-7.8-proposta-da-semana-com-pedidos.mmd
 * Plano: docs/implementados/PLANO-PEDIDOS-DO-CLIENTE.md §9 (PC-G), registro e2e E10 e E49.
 *
 * Gate: `feature_ai` + o card `ai_optimal_staffing` (o do 7.6).
 */

interface Week {
  suffix: string;
  /** Mulheres livres; a Bia é a que o cliente não quer na festa `womenOnly`. */
  ana: string;
  bia: string;
  clara: string;
  /** O único homem da empresa. */
  carlos: string;
  /** Sábado de manhã, 2 vagas: "Só mulheres" e não quer a Bia. */
  womenOnly: string;
  /** Sábado à tarde, 1 vaga: pede o Carlos e quem saiba Libras (a Clara). */
  requested: string;
  /** Domingo, 1 vaga: "Só homens" e não quer o Carlos, então ninguém atende. */
  uncovered: string;
}

/** Os três nomes dos pedidos saem daqui; o sobrenome comum nunca sobe para o prompt. */
async function setupWeek(api: APIRequestContext, tenantId: string): Promise<Week> {
  enableFeatureFlagDirect(tenantId, 'feature_ai');
  await apiCompleteOnboarding(api);
  await apiSetAiFeature(api, 'ai_optimal_staffing', true);
  const suffix = uniqueSuffix();
  const person = async (first: string, gender: 'Female' | 'Male') =>
    (await apiCreateCollaborator(api, { name: `${first} ${suffix}`, gender })).id;
  const [ana, bia, clara, carlos] = [
    await person('Ana', 'Female'),
    await person('Bia', 'Female'),
    await person('Clara', 'Female'),
    await person('Carlos', 'Male'),
  ];
  const skill = await apiFindOrCreateSkill(api, 'Libras');
  await apiAddCollaboratorSkill(api, clara, skill.id);

  const saturday = nextSaturday();
  const party = async (eventDate: string, startTime: string, endTime: string, teamSize: number) =>
    (await setupAcceptedEvent(api, { budget: { eventDate, startTime, endTime, teamSize } })).eventId;
  const womenOnly = await party(saturday, '09:00', '12:00', 2);
  const requested = await party(saturday, '15:00', '18:00', 1);
  const uncovered = await party(shiftIso(saturday, 1), '14:00', '18:00', 1);

  await apiAddEventRequest(api, womenOnly, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  await apiAddEventRequest(api, womenOnly, 'Recreador que o cliente não quer', { targetCollaboratorId: bia });
  await apiAddEventRequest(api, requested, 'Recreador pedido', { targetCollaboratorId: carlos });
  await apiAddEventRequest(api, requested, 'Habilidade na equipe', { targetSkillId: skill.id });
  await apiAddEventRequest(api, uncovered, 'Gênero da equipe', { selectedOptions: ['Só homens'] });
  await apiAddEventRequest(api, uncovered, 'Recreador que o cliente não quer', { targetCollaboratorId: carlos });
  return { suffix, ana, bia, clara, carlos, womenOnly, requested, uncovered };
}

/** Abre o quadro, clica em "Propor escala da semana (IA)" e espera o rascunho. */
async function propose(page: Page, week: Week): Promise<void> {
  await page.goto(WEEK_STAFFING_ROUTE);
  await expect(page.getByTestId(`week-staffing-row-${week.womenOnly}`)).toBeVisible({ timeout: 20_000 });
  const generated = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/events/staffing/week/generate',
  );
  await page.getByTestId('week-staffing-propose').click();
  expect((await generated).status(), 'POST generate').toBe(200);
  await expect(page.getByTestId('week-staffing-draft-header')).toBeVisible();
}

/** Os chips do rascunho de uma festa; com `collaboratorId`, só o da pessoa. */
function draftChips(page: Page, eventId: string, collaboratorId?: string) {
  const person = collaboratorId ? `[data-collaborator-id="${collaboratorId}"]` : '[data-collaborator-id]';
  return page.locator(`[data-testid^="week-staffing-draft-entry-"]${person}[data-event-id="${eventId}"]`);
}

test.describe('Fluxo 7.8 — Proposta da semana com os pedidos do cliente', () => {
  test('@flow E10: the proposal leaves out whom the client does not want, says which request each person meets and which request stays unmet', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(180_000);
    const week = await setupWeek(authApi, tenant.tenantId);
    await propose(authPage, week);

    // "Só mulheres" sem a Bia: sobram exatamente a Ana e a Clara.
    await expect(draftChips(authPage, week.womenOnly)).toHaveCount(2);
    for (const id of [week.ana, week.clara]) {
      await expect(draftChips(authPage, week.womenOnly, id)).toContainText(
        'Atende o pedido do cliente: equipe só de mulheres',
      );
    }
    await expect(authPage.getByTestId(`week-staffing-draft-unmet-requests-${week.womenOnly}`)).toHaveCount(0);

    // A pessoa pedida vem na proposta, com a explicação.
    await expect(draftChips(authPage, week.requested, week.carlos)).toContainText(
      'Atende o pedido do cliente: recreador pedido',
    );

    // Só o vetado serviria: a vaga fica descoberta, e a festa diz qual pedido ficou sem atender.
    await expect(draftChips(authPage, week.uncovered)).toHaveCount(0);
    await expect(authPage.getByTestId(`week-staffing-draft-unmet-requests-${week.uncovered}`)).toContainText(
      'Pedido de equipe sem atender: equipe só de homens',
    );
    await expect(authPage.getByTestId(`week-staffing-draft-uncovered-${week.uncovered}`)).toBeVisible();
  });

  test('@flow E49: the prompt carries the requested person, the vetoed one and the skill, by first name, and never the gender request nor the gender of anyone', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(180_000);
    const week = await setupWeek(authApi, tenant.tenantId);
    const since = new Date().toISOString();
    await propose(authPage, week);

    const prompts = (await fakeOpenAi.inbox({ path: '/chat/completions', since }))
      .map((e) => (e.body as { messages: Array<{ content: string }> }).messages.map((m) => m.content).join('\n'))
      .filter((prompt) => prompt.includes(week.womenOnly));
    expect(prompts.length, 'a proposta chamou a IA').toBeGreaterThan(0);
    for (const prompt of prompts) {
      expect(prompt).toContain('recreador pedido (Carlos)');
      expect(prompt).toContain('recreador que o cliente não quer (Bia)');
      expect(prompt, 'a habilidade pedida').toContain('Libras');
      expect(prompt, 'o sobrenome nunca sobe').not.toContain(week.suffix);
      expect(prompt, 'nem o pedido de gênero nem o gênero de ninguém').not.toMatch(
        /mulher|homem|homens|g[êe]nero|feminin|masculin|female|\bmale\b/i,
      );
    }
  });
});
