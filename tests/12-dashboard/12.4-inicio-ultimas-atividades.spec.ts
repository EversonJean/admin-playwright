import type { APIRequestContext } from '@playwright/test';
import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import { apiCompleteOnboarding } from '../../helpers/api-entities';
import { apiCurrentUserName } from '../../helpers/client-messages';
import { brl, escapeRegex, postEventNote } from '../../helpers/event-history';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk, readJson } from '../../helpers/response';
import { loginAsRole, openSessionPage, setupPaidEvent, setupPortalUser } from '../../helpers/setup-flows';

/**
 * Fluxo: 12.4 — Início, últimas atividades
 * Diagrama: docs/fluxos/negocio-12.4-inicio-ultimas-atividades.mmd (o plano é a
 * fonte: PLANO-HISTORICO-DO-EVENTO §8 HE-F, itens 1 e 3, decisão 17)
 *
 * E27: o Dono aceita e cobra festas na empresa A e o perfil Gestor de A abre o
 * Início: "Últimas atividades" em "Sua semana" com até 3 festas, uma linha por
 * festa com a última ação do Dono, e "Ver festas (N)" com todas; a linha abre a
 * festa na aba Histórico; o que o próprio Gestor fez não aparece para ele; o
 * movimento da empresa B nunca aparece no Início de A (12.4 CF-01, CF-02, CE-04).
 * E28: o usuário do Portal (sem `events.read`) recebe o `GET /api/home` sem a
 * seção e sem o chip "em dia" dela; sem movimento de outra pessoa nas últimas
 * 24 h, nem card nem chip (12.4 CE-01 e CE-02).
 */

const SECTION = 'recent-activity';

interface HomeRecentActivityItem {
  eventId: string;
  type: string;
  actorName: string;
  route: string;
}

interface HomeDto {
  recentActivity?: { count: number; items: HomeRecentActivityItem[] } | null;
  allClear: string[];
  unavailable: string[];
}

async function apiGetHome(api: APIRequestContext): Promise<HomeDto> {
  const res = await api.get('/api/home');
  await assertOk(res, 'GET /api/home');
  return readJson<HomeDto>(res);
}

test.describe('Fluxo 12.4 — Início, últimas atividades', () => {
  // Pré-condição por API + tela: o padrão de 60 s não cabia no modo leve.
  test.describe.configure({ timeout: 180_000 });

  test.beforeEach(async ({ authApi }) => {
    await apiCompleteOnboarding(authApi);
  });

  test('@flow E27: the Manager of A sees "Últimas atividades" in "Sua semana" with up to 3 parties and the last action of the Owner, "Ver festas (N)" with all; the line opens the party on the history tab; the own action does not appear; company B never appears', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(300_000);
    // Quatro festas aceitas pelo cliente e cobradas pelo Dono, uma depois da outra.
    const parties: Array<{ eventId: string; total: number }> = [];
    for (let i = 0; i < 4; i++) {
      const p = await setupPaidEvent(authApi, { budget: { eventDate: tenantDayPlus(20 + i) } });
      parties.push({ eventId: p.eventId, total: p.total });
    }
    const owner = await apiCurrentUserName(authApi);

    // Movimento da empresa B nas mesmas 24 h.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    let otherEventId: string;
    try {
      otherEventId = (await setupPaidEvent(otherApi)).eventId;
    } finally {
      await otherApi.dispose();
    }

    const manager = await loginAsRole(tenant.tenantId, 'Manager');
    try {
      const managerName = await apiCurrentUserName(manager.api);
      // O Gestor escreve uma nota na festa mais antiga: a ação dele não aparece para ele.
      await assertOk(await postEventNote(manager.api, parties[0]!.eventId, 'Nota do gestor (E2E)'), 'POST nota do gestor');

      const home = await apiGetHome(manager.api);
      const section = home.recentActivity;
      expect(section, 'a seção para o Gestor').toBeTruthy();
      expect(section!.count, 'as 4 festas com movimento de outra pessoa').toBe(4);
      expect(section!.items.map((i) => i.eventId), 'as 3 mais recentes, uma por festa').toEqual([
        parties[3]!.eventId,
        parties[2]!.eventId,
        parties[1]!.eventId,
      ]);
      for (const item of section!.items) {
        expect(item.type, 'a última ação do Dono é o pagamento').toBe('payments.entry.registered');
        expect(item.actorName).toBe(owner);
        expect(item.route).toBe(`/app/events/${item.eventId}?tab=history`);
      }
      expect(section!.items.some((i) => i.actorName === managerName), 'nada do próprio Gestor').toBe(false);
      expect(section!.items.some((i) => i.eventId === otherEventId!), 'nada da empresa B').toBe(false);

      // Para o Dono, a nota do Gestor é a ação mais recente de outra pessoa.
      const ownerHome = await apiGetHome(authApi);
      expect(ownerHome.recentActivity?.items[0]?.eventId).toBe(parties[0]!.eventId);
      expect(ownerHome.recentActivity?.items[0]?.type).toBe('event.note.added');
      expect(ownerHome.recentActivity?.items[0]?.actorName).toBe(managerName);

      const session = await openSessionPage(browser, manager.tokens);
      try {
        const page = session.page;
        await page.goto('/app');
        const card = page.getByTestId('home-band-week').getByTestId(`home-card-${SECTION}`);
        await expect(card, '"Últimas atividades" em "Sua semana"').toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId(`home-card-title-${SECTION}`)).toHaveText(/Últimas atividades/);
        await expect(page.getByTestId(`home-card-count-${SECTION}`)).toHaveText(/\b4\b/);
        await expect(page.getByTestId(`home-card-see-all-${SECTION}`)).toHaveText(/Ver festas\s*\(4\)/);
        const items = card.getByTestId('home-recent-activity-item');
        await expect(items).toHaveCount(3);
        const first = items.first();
        await expect(first.getByTestId('home-recent-activity-phrase')).toHaveText(
          `Pagamento de ${brl(parties[3]!.total)} registrado (PIX)`,
        );
        await expect(first.getByTestId('home-recent-activity-actor')).toHaveText(owner);
        await expect(first.getByTestId('home-recent-activity-elapsed')).toContainText('há');

        await first.getByTestId('home-recent-activity-link').click();
        await expect(page).toHaveURL(
          new RegExp(`/app/events/${escapeRegex(parties[3]!.eventId)}\\?tab=history`),
          { timeout: 20_000 },
        );
        await expect(page.getByTestId('history-tab-timeline')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId('history-tab-entry-phrase').first(), 'a mesma ação no topo').toHaveText(
          `Pagamento de ${brl(parties[3]!.total)} registrado (PIX)`,
        );
      } finally {
        await session.context.close();
      }
    } finally {
      await manager.api.dispose();
    }
  });

  test('@flow E28: the Portal user (without events.read) gets GET /api/home without the section and without its "em dia" chip; without movement of another person, neither card nor chip', async ({
    authApi,
    tenant,
    browser,
  }) => {
    test.setTimeout(180_000);
    // Há movimento do cliente e do Dono na empresa: o Portal ainda assim não vê a seção.
    await setupPaidEvent(authApi);
    const portal = await setupPortalUser(authApi, tenant.tenantId);
    try {
      const home = await apiGetHome(portal.portalApi);
      expect(home.recentActivity ?? null, 'sem events.read, a seção não existe').toBeNull();
      expect(home.allClear).not.toContain(SECTION);
      expect(home.unavailable).not.toContain(SECTION);
    } finally {
      await portal.portalApi.dispose();
    }

    // Empresa em que só o próprio Dono mexeu: nem card nem chip "em dia".
    const fresh = await signupNewTenant();
    const freshApi = await createBearerApiContext(fresh.accessToken);
    try {
      await apiCompleteOnboarding(freshApi);
      await assertOk(
        await freshApi.post('/api/events/operational', {
          data: {
            kind: 'ScheduleBlock',
            eventDate: tenantDayPlus(40),
            startTime: '08:00',
            endTime: '17:00',
            location: 'Manutencao E2E',
            childrenCount: 0,
          },
        }),
        'POST /api/events/operational',
      );
      const home = await apiGetHome(freshApi);
      expect(home.recentActivity ?? null, 'só ações próprias: sem a seção').toBeNull();
      expect(home.allClear, 'a seção não vira chip "em dia"').not.toContain(SECTION);

      const session = await openSessionPage(browser, fresh);
      try {
        await session.page.goto('/app');
        // O rodapé do Início carregado (o link do Dono para os indicadores).
        await expect(session.page.getByTestId('home-dashboard-link')).toBeVisible({ timeout: 30_000 });
        await expect(session.page.getByTestId(`home-card-${SECTION}`)).toHaveCount(0);
        await expect(session.page.getByTestId(`home-chip-ok-${SECTION}`)).toHaveCount(0);
      } finally {
        await session.context.close();
      }
    } finally {
      await freshApi.dispose();
    }
  });
});
