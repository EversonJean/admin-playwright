import { authTest as test, expect } from '../../fixtures/auth.fixture';
import { createBearerApiContext, signupNewTenant } from '../../helpers/api-client';
import {
  apiCompleteOnboarding,
  apiCreateActivity,
  apiCreateCollaborator,
  apiCreateProduct,
  apiListNotifications,
  apiSetAiFeature,
} from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator, apiPatchEvent } from '../../helpers/api-event-flow';
import { disableFeatureFlagDirect, enableFeatureFlagDirect } from '../../helpers/db-helper';
import {
  adminChecklistUrl,
  apiStockBalance,
  openChecklistTab,
  portalChecklistUrl,
  putMaterialMargin,
} from '../../helpers/material-margin';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { apiGetReadiness, tenantDayPlus, uniqueSuffix } from '../../helpers/rain-plan';
import {
  addItemBody,
  addPortalTeamMember,
  adminRepertoireUrl,
  apiAddItem,
  apiCreateGame,
  apiCreateHomeLocation,
  apiCreateRepertoireSlot,
  apiGetChecklist,
  apiGetRepertoire,
  apiStockIn,
  checklistLines,
  expectRefused,
  itemByTitle,
  itemWithMaterialsBody,
  materialOf,
  openPortalRepertoire,
  openRepertoireTab,
  portalRepertoireUrl,
  repertoireChangedOutboxDirect,
  setupRepertoireParty,
  stockLine,
  updateItemBody,
  updateItemMaterialsBody,
  type EventRepertoire,
  type RepertoireChecklist,
  type RepertoireChecklistItem,
} from '../../helpers/repertoire';
import { apiErrorCodes, assertOk, readJson, unwrapList } from '../../helpers/response';
import { loginPortalCollaborator, openSessionPage, portalDeclineEvent, setupAcceptedEvent } from '../../helpers/setup-flows';
import { snack } from '../../helpers/ui';

/**
 * Fluxo completo 39 — Repertório da festa: material, estoque, prontidão e roteiro
 * Diagrama: docs/fluxos/negocio-6.23-avaliacao-do-repertorio.mmd (cartões 13 a 15)
 * e docs/fluxos/negocio-6.7-checklist-de-materiais.mmd (cartão 27)
 * Plano: docs/implementar/PLANO-REPERTORIO-DA-FESTA.md §5 (RP-C, cross-tenant),
 * §6 (RP-D) e §6.1. Registro e2e: E3, E25, E26, E27 e E28; cobre também o E4
 * (com o E26: o material da brincadeira definida na lista "o que levar" do
 * Portal, a reserva no grupo "Reserva") e o E7 (com o E25 e o E26: alerta de
 * falta no Portal e na avaliação, "Definir"/"Aprovar" liberados, "Com <nome>").
 */

/** Espera o Outbox: a lista "o que levar" só muda depois que o handler do repertório roda. */
const OUTBOX_TIMEOUT = 60_000;

async function pollChecklist(
  api: Parameters<typeof apiGetChecklist>[0],
  url: string,
  ready: (c: RepertoireChecklist) => boolean,
  what: string,
): Promise<RepertoireChecklist> {
  let last: RepertoireChecklist | null = null;
  await expect
    .poll(
      async () => {
        last = await apiGetChecklist(api, url);
        return ready(last);
      },
      { message: what, timeout: OUTBOX_TIMEOUT },
    )
    .toBe(true);
  return last!;
}

const byProduct = (lines: RepertoireChecklistItem[], productId: string) =>
  lines.find((l) => l.productId === productId);

test.describe('Fluxo completo 39 — Repertório da festa', () => {
  test.beforeEach(async ({ authApi, tenant }) => {
    await apiCompleteOnboarding(authApi);
    // O signup já traz o estoque avançado; o INSERT a mais não muda nada.
    enableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
  });

  // E25 — §6 itens 2, 3a e 8; §6.1 regras 1 a 4.
  test('@flow E25: repertoire -> "o que levar" -> stock in the panel: two defined games of the same slot with the same product are one "Repertório" line with the sum (PerChild x children, margin only in the main list); the reserve goes to "Reserva", out of the top and of "Materiais separados"; more children reopen the checked line; a removed game leaves "não precisa mais"; removing the line is 409 RepertoireManaged and "Não levar" works; the "Repertório" tab shows each stock state against real balance and reservations, the MaterialShortage point, and "Definir"/"Aprovar" still work', async ({
    authApi,
    authPage,
  }) => {
    test.setTimeout(360_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const balloon = await apiCreateProduct(authApi, { name: `Bexiga ${s}` });
    const chalk = await apiCreateProduct(authApi, { name: `Giz ${s}` });
    const ribbon = await apiCreateProduct(authApi, { name: `Fita ${s}` });
    const whistle = await apiCreateProduct(authApi, { name: `Apito ${s}` });
    const cone = await apiCreateProduct(authApi, { name: `Cone ${s}` });

    // Estoque de verdade: Principal, a casa do Bruno (escalado) e a reserva de outra festa.
    await apiStockIn(authApi, balloon.id, 100);
    await apiStockIn(authApi, chalk.id, 4);
    await apiStockIn(authApi, ribbon.id, 4);
    await apiStockIn(authApi, cone.id, 10);
    const otherActivity = await apiCreateActivity(authApi, {
      name: `Circuito de cones ${s}`,
      status: 'Active',
      activityProducts: [{ productId: cone.id, qtyPerChild: 1, isChecklistOnly: false }],
    });
    await setupAcceptedEvent(authApi, {
      activityIds: [otherActivity.id],
      budget: { eventDate: tenantDayPlus(9), childrenCount: 10 },
    });
    await expect
      .poll(async () => (await apiStockBalance(authApi, cone.id)).available, {
        message: 'a outra festa reserva os 10 cones',
        timeout: OUTBOX_TIMEOUT,
      })
      .toBe(0);
    expect((await apiStockBalance(authApi, cone.id)).current, 'o saldo segue 10').toBe(10);

    const eventId = await setupRepertoireParty(authApi, {
      slotIds: [slot.id],
      eventDate: tenantDayPlus(10),
      childrenCount: 20,
    });
    const bruno = await apiCreateCollaborator(authApi, { name: `Bruno E2E ${s}` });
    await apiAssignCollaborator(authApi, eventId, bruno.id, { isLeader: false });
    const brunoHome = await apiCreateHomeLocation(authApi, bruno.id, `Casa do Bruno ${s}`);
    await apiStockIn(authApi, chalk.id, 2, brunoHome);
    // 2 crianças a mais na margem desta festa: só a lista principal as leva.
    await assertOk(await putMaterialMargin(authApi, eventId, 2), 'PUT material-margin');

    const url = adminRepertoireUrl(eventId);
    const checklistUrl = adminChecklistUrl(eventId);
    const perChildBalloon = { productId: balloon.id, title: balloon.name, quantityMode: 'PerChild' as const, quantity: 1 };
    const popTitle = `Estoura bexiga ${s}`;
    const footTitle = `Bexiga no pé ${s}`;
    const drawTitle = `Desenho coletivo ${s}`;
    const reserveTitle = `Corrida com bexiga ${s}`;
    await apiAddItem(authApi, url, itemWithMaterialsBody({ slotActivityId: slot.id, title: popTitle, materials: [perChildBalloon] }), popTitle);
    await apiAddItem(authApi, url, itemWithMaterialsBody({ slotActivityId: slot.id, title: footTitle, materials: [perChildBalloon] }), footTitle);
    await apiAddItem(
      authApi,
      url,
      itemWithMaterialsBody({
        slotActivityId: slot.id,
        title: drawTitle,
        materials: [
          { productId: chalk.id, title: chalk.name, quantityMode: 'Fixed', quantity: 6 },
          { productId: ribbon.id, title: ribbon.name, quantityMode: 'Fixed', quantity: 6 },
          { productId: whistle.id, title: whistle.name, quantityMode: 'Fixed', quantity: 2 },
          { productId: cone.id, title: cone.name, quantityMode: 'Fixed', quantity: 6 },
          { productId: null, title: `Papel crepom ${s}`, quantityMode: 'Fixed', quantity: 1 },
        ],
      }),
      drawTitle,
    );
    await apiAddItem(
      authApi,
      url,
      itemWithMaterialsBody({ slotActivityId: slot.id, title: reserveTitle, role: 'Reserve', materials: [perChildBalloon] }),
      reserveTitle,
    );

    // §6 item 3a: uma linha "Repertório" por produto, bloco e lista.
    let checklist = await pollChecklist(
      authApi,
      checklistUrl,
      (c) => checklistLines(c, slot.id, 'Main').length === 6 && checklistLines(c, slot.id, 'Reserve').length === 1,
      'as 6 linhas principais e a da reserva chegam pelo Outbox',
    );
    const main = checklistLines(checklist, slot.id, 'Main');
    for (const line of main) expect(line.source, line.title).toBe('Repertoire');
    const mainBalloon = byProduct(main, balloon.id)!;
    expect(mainBalloon.quantity, 'duas brincadeiras x (20 + 2 de margem) x 1 bexiga').toBe(44);
    expect(byProduct(main, chalk.id)!.quantity).toBe(6);
    const crepe = main.find((l) => l.productId === null)!;
    expect(crepe.title, 'material sem produto tem a linha dele').toBe(`Papel crepom ${s}`);
    const reserveBalloon = checklistLines(checklist, slot.id, 'Reserve')[0]!;
    expect(reserveBalloon.productId).toBe(balloon.id);
    expect(reserveBalloon.quantity, 'a reserva sem a margem').toBe(20);
    expect(reserveBalloon.source).toBe('Repertoire');
    expect(checklist.total, 'o topo conta só a lista principal').toBe(6);
    expect(checklist.scopes.find((sc) => sc.scope === 'Reserve')?.total, 'contador próprio da reserva').toBe(1);

    // §6.1: o estoque de cada material, contra o saldo e as reservas reais.
    const rep = await apiGetRepertoire(authApi, url);
    const pop = itemByTitle(rep, popTitle);
    const draw = itemByTitle(rep, drawTitle);
    const balloonStock = materialOf(pop, balloon.name);
    expect(balloonStock.material.stock?.state).toBe('Covered');
    expect(balloonStock.material.stock?.suggestedSource?.kind).toBe('Primary');
    const chalkStock = materialOf(draw, chalk.name);
    expect(chalkStock.material.stock?.state, '4 no Principal + 2 na casa do Bruno').toBe('CoveredCombined');
    expect(chalkStock.material.stock?.sources.map((src) => `${src.kind}:${Number(src.quantity)}`)).toEqual([
      'Primary:4',
      'Collaborator:2',
    ]);
    const ribbonStock = materialOf(draw, ribbon.name);
    expect(ribbonStock.material.stock?.state).toBe('Partial');
    expect(Number(ribbonStock.material.stock?.missing)).toBe(2);
    const whistleStock = materialOf(draw, whistle.name);
    expect(whistleStock.material.stock?.state).toBe('Missing');
    const coneStock = materialOf(draw, cone.name);
    expect(coneStock.material.stock?.state, 'o saldo cobre, o disponível não').toBe('Missing');
    expect(coneStock.material.stock?.reservedReason).toBe('ReservedElsewhere');
    const crepeStock = materialOf(draw, `Papel crepom ${s}`);
    expect(crepeStock.material.stock?.state).toBe('NotTracked');
    expect(crepeStock.material.stock?.showLinkHint).toBe(true);
    expect(draw.shortageCount, 'fita, apito e cone em falta').toBe(3);
    expect(rep.review.attentionPoints.map((p) => p.code)).toContain('MaterialShortage');

    await openRepertoireTab(authPage, eventId);
    await expect(stockLine(authPage, pop.id!, balloonStock.index)).toHaveText('Principal: 100');
    await expect(stockLine(authPage, draw.id!, chalkStock.index)).toHaveText('4 no Principal + 2 com Bruno');
    await expect(stockLine(authPage, draw.id!, ribbonStock.index)).toHaveText('Faltam 2 de 6');
    await expect(stockLine(authPage, draw.id!, whistleStock.index)).toHaveText('Sem estoque');
    await expect(stockLine(authPage, draw.id!, coneStock.index)).toHaveText('Sem estoque · reservado para outra festa');
    await expect(stockLine(authPage, draw.id!, crepeStock.index)).toHaveText(
      'vincule a um produto para conferir o estoque',
    );
    await expect(authPage.getByTestId(`repertoire-item-shortage-${draw.id}`)).toContainText('3 materiais em falta');

    // Regra 1: a falta nunca impede definir nem aprovar.
    await assertOk(await authApi.post(`${url}/define`), 'Definir com material em falta');
    const approved = await authApi.post(`${url}/approve`);
    await assertOk(approved, 'Aprovar com material em falta');
    expect((await readJson<EventRepertoire>(approved)).status).toBe('Approved');

    // Item 8: a linha do repertório não se remove; "Não levar" vale.
    const coneLine = byProduct(main, cone.id)!;
    const removed = await authApi.delete(`${checklistUrl}/items/${coneLine.id}`);
    expect(removed.status()).toBe(409);
    expect(await apiErrorCodes(removed)).toContain('MaterialChecklist.RepertoireManaged');
    await assertOk(
      await authApi.post(`${checklistUrl}/items/${coneLine.id}/skip`, { data: { reason: 'Usamos os da escola' } }),
      'Não levar',
    );
    for (const line of main.filter((l) => l.id !== coneLine.id)) {
      await assertOk(await authApi.post(`${checklistUrl}/items/${line.id}/check`, { data: {} }), `conferir ${line.title}`);
    }
    const separated = (await apiGetReadiness(authApi, eventId)).find((r) => r.key === 'material_checklist_done');
    expect(separated?.isMet, '"Materiais separados" com a reserva ainda pendente').toBe(true);
    checklist = await apiGetChecklist(authApi, checklistUrl);
    expect(checklist.scopes.find((sc) => sc.scope === 'Reserve')?.pending).toBe(1);

    await openChecklistTab(authPage, eventId, mainBalloon.id);
    await expect(authPage.getByTestId(`material-checklist-item-source-${mainBalloon.id}`)).toHaveText('Repertório');
    await authPage.getByTestId(`material-checklist-item-menu-${mainBalloon.id}`).click();
    await expect(authPage.getByTestId(`material-checklist-item-skip-${mainBalloon.id}`)).toBeVisible();
    await expect(authPage.getByTestId(`material-checklist-item-remove-${mainBalloon.id}`)).toHaveCount(0);
    await authPage.keyboard.press('Escape');
    await expect(authPage.getByTestId('material-checklist-reserve')).toContainText(
      'Material das brincadeiras de reserva: leve se for usar. Não conta na prontidão da festa.',
    );
    await expect(authPage.getByTestId('material-checklist-reserve-groups')).toHaveCount(0);
    await authPage.getByTestId('material-checklist-reserve-toggle').click();
    await expect(authPage.getByTestId(`material-checklist-item-${reserveBalloon.id}`)).toBeVisible();

    // Mais crianças: a linha conferida volta a pendente com a quantidade nova.
    await apiPatchEvent(authApi, eventId, { childrenCount: 25 });
    checklist = await pollChecklist(
      authApi,
      checklistUrl,
      (c) => byProduct(checklistLines(c, slot.id, 'Main'), balloon.id)?.quantity === 54,
      'a bexiga principal sobe para 2 x (25 + 2)',
    );
    const grown = byProduct(checklistLines(checklist, slot.id, 'Main'), balloon.id)!;
    expect(grown.status, 'reabre a conferida').toBe('Pending');
    expect(grown.previousQuantity).toBe(44);
    expect(checklistLines(checklist, slot.id, 'Reserve')[0]!.quantity).toBe(25);
    // Reabre a aba (o reload volta à "Visão geral").
    await openChecklistTab(authPage, eventId, grown.id);
    await expect(authPage.getByTestId(`material-checklist-item-requantify-${grown.id}`)).toContainText(
      'quantidade mudou: 44 → 54 — reconferir',
    );

    // Tirar as brincadeiras: a conferida fica "não precisa mais", a intocada some.
    const chalkLine = byProduct(main, chalk.id)!;
    await assertOk(await authApi.delete(`${url}/items/${draw.id}`), 'tirar o desenho coletivo');
    await assertOk(await authApi.delete(`${url}/items/${itemByTitle(rep, reserveTitle).id}`), 'tirar a reserva');
    checklist = await pollChecklist(
      authApi,
      checklistUrl,
      (c) =>
        checklistLines(c, slot.id, 'Reserve').length === 0 &&
        checklistLines(c, slot.id, 'Main').find((l) => l.id === chalkLine.id)?.isStale === true,
      'a reserva intocada some e o giz conferido fica velho',
    );
    await openChecklistTab(authPage, eventId, chalkLine.id);
    await expect(authPage.getByTestId(`material-checklist-item-stale-${chalkLine.id}`)).toHaveText(
      'não precisa mais — saiu do repertório desta festa',
    );
  });

  // E26 — §6 "Front" 3, §6.1 regra 6, decisão 16; e o E4 e o E7 no Portal.
  test('@flow E26: in the Portal, with real CollaboratorPortal users, the leader sees "Principal: N" and "Com <first name>: N" with no cost nor link hint; the home of the colleague who declined leaves the count; a shortage only warns and "Marcar definido" works; the checklist shows the "Reserva" group and says "Tudo separado" with the main list done and the reserve pending; the detail shows "· reserva x/y"', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(360_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const hoop = await apiCreateProduct(authApi, { name: `Bambolê ${s}` });
    const rope = await apiCreateProduct(authApi, { name: `Corda ${s}` });
    const bag = await apiCreateProduct(authApi, { name: `Saco de estopa ${s}` });
    const ball = await apiCreateProduct(authApi, { name: `Bola ${s}` });
    await apiStockIn(authApi, hoop.id, 12);
    await apiStockIn(authApi, ball.id, 5);

    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(12) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true, name: `Lia E2E ${s}` });
    await apiConfirmCollaborator(authApi, eventId, leader.collaboratorId);
    const ana = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { name: `Ana E2E ${s}` });
    const carla = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { name: `Carla E2E ${s}` });
    const anaHomeName = `Casa da Ana ${s}`;
    await apiStockIn(authApi, rope.id, 6, await apiCreateHomeLocation(authApi, ana.collaboratorId, anaHomeName));
    await apiStockIn(authApi, bag.id, 5, await apiCreateHomeLocation(authApi, carla.collaboratorId, `Casa da Carla ${s}`));
    const purl = portalRepertoireUrl(eventId);

    try {
      // O líder (responsável) inclui: entra definido.
      const circuitTitle = `Circuito ${s}`;
      const raceTitle = `Corrida do saco ${s}`;
      const reserveTitle = `Passa a bola ${s}`;
      const crepeTitle = `Papel crepom ${s}`;
      const circuit = await apiAddItem(
        leader.portal.api,
        purl,
        itemWithMaterialsBody({
          slotActivityId: slot.id,
          title: circuitTitle,
          materials: [
            { productId: hoop.id, title: hoop.name, quantityMode: 'Fixed', quantity: 6 },
            { productId: rope.id, title: rope.name, quantityMode: 'Fixed', quantity: 6 },
            { productId: null, title: crepeTitle, quantityMode: 'Fixed', quantity: 1 },
          ],
        }),
        circuitTitle,
      );
      expect(circuit.item.status).toBe('Defined');
      await apiAddItem(
        leader.portal.api,
        purl,
        itemWithMaterialsBody({
          slotActivityId: slot.id,
          title: raceTitle,
          materials: [{ productId: bag.id, title: bag.name, quantityMode: 'Fixed', quantity: 3 }],
        }),
        raceTitle,
      );
      await apiAddItem(
        leader.portal.api,
        purl,
        itemWithMaterialsBody({
          slotActivityId: slot.id,
          title: reserveTitle,
          role: 'Reserve',
          materials: [{ productId: ball.id, title: ball.name, quantityMode: 'Fixed', quantity: 1 }],
        }),
        reserveTitle,
      );

      // A casa da Carla conta enquanto ela está escalada.
      let rep = await apiGetRepertoire(leader.portal.api, purl);
      const bagBefore = materialOf(itemByTitle(rep, raceTitle), bag.name).material.stock!;
      expect(bagBefore.state).toBe('Covered');
      expect(bagBefore.suggestedSource?.collaboratorFirstName).toBe('Carla');

      // Carla recusa: a casa dela sai da conta.
      await portalDeclineEvent(carla.portal.api, eventId);
      rep = await apiGetRepertoire(leader.portal.api, purl);
      const circuitItem = itemByTitle(rep, circuitTitle);
      const race = itemByTitle(rep, raceTitle);
      const hoopStock = materialOf(circuitItem, hoop.name);
      const ropeStock = materialOf(circuitItem, rope.name);
      const crepeStock = materialOf(circuitItem, crepeTitle);
      const bagStock = materialOf(race, bag.name);
      expect(hoopStock.material.stock?.state).toBe('Covered');
      expect(hoopStock.material.stock?.suggestedSource?.kind).toBe('Primary');
      expect(ropeStock.material.stock?.state).toBe('Covered');
      expect(ropeStock.material.stock?.suggestedSource?.kind).toBe('Collaborator');
      expect(ropeStock.material.stock?.suggestedSource?.name, 'no Portal, o colega pelo primeiro nome').toBe('Ana');
      expect(crepeStock.material.stock?.showLinkHint, 'sem dica de vínculo no Portal').toBe(false);
      expect(bagStock.material.stock?.state, 'a casa de quem recusou não conta').toBe('Missing');
      expect(bagStock.material.stock?.sources).toHaveLength(0);
      expect(race.shortageCount).toBe(1);
      const raw = JSON.stringify(rep);
      expect(raw, 'sem custo no repertório do Portal').not.toMatch(/"[a-zA-Z]*(cost|price)[a-zA-Z]*"\s*:/i);
      expect(raw, 'nunca o nome do local de casa de um colega').not.toContain(anaHomeName);
      expect(raw, 'nem a casa de quem saiu da festa').not.toContain(`Casa da Carla ${s}`);

      const view = await openSessionPage(browser, leader.portal.tokens);
      try {
        const page = view.page;
        await openPortalRepertoire(page, eventId);
        await expect(stockLine(page, circuitItem.id!, hoopStock.index)).toHaveText('Principal: 12');
        await expect(stockLine(page, circuitItem.id!, ropeStock.index)).toHaveText('Com Ana: 6');
        await expect(stockLine(page, circuitItem.id!, crepeStock.index)).toHaveCount(0);
        await expect(stockLine(page, race.id!, bagStock.index)).toHaveText('Sem estoque');
        await expect(page.getByTestId(`repertoire-item-shortage-${race.id}`)).toContainText('1 material em falta');
        await expect(page.getByTestId('repertoire-board')).not.toContainText('R$');

        // A falta só alerta: "Marcar definido" funciona.
        await page.getByTestId('portal-repertoire-define').click();
        await page.getByTestId('confirm-ok').click();
        await expect(snack(page, 'Repertório marcado como definido')).toBeVisible();

        // E4: o material das brincadeiras definidas na lista "o que levar" do Portal.
        const pchecklistUrl = portalChecklistUrl(eventId);
        const checklist = await pollChecklist(
          leader.portal.api,
          pchecklistUrl,
          (c) => checklistLines(c, slot.id, 'Main').length === 4 && checklistLines(c, slot.id, 'Reserve').length === 1,
          'as linhas do repertório chegam à lista do Portal',
        );
        const reserveLine = checklistLines(checklist, slot.id, 'Reserve')[0]!;
        expect(reserveLine.productId).toBe(ball.id);
        for (const line of checklistLines(checklist, slot.id, 'Main')) {
          expect(line.source).toBe('Repertoire');
          await assertOk(
            await leader.portal.api.post(`${pchecklistUrl}/items/${line.id}/check`, { data: {} }),
            `separar ${line.title}`,
          );
        }

        await page.goto(`/portal/events/${eventId}/material-checklist`);
        await expect(page.getByTestId('portal-material-checklist-done')).toContainText('Tudo separado.', {
          timeout: 20_000,
        });
        await expect(page.getByTestId('portal-material-reserve')).toContainText(
          'Material das brincadeiras de reserva: leve se for usar.',
        );
        await expect(page.getByTestId('portal-material-reserve-groups'), 'a reserva vem recolhida').toHaveCount(0);
        await page.getByTestId('portal-material-reserve-toggle').click();
        await expect(page.getByTestId(`portal-material-item-${reserveLine.id}`)).toBeVisible();

        await page.goto(`/portal/events/${eventId}`);
        await expect(page.getByTestId('portal-event-detail-material-reserve-count')).toHaveText('· reserva 0/1', {
          timeout: 20_000,
        });
      } finally {
        await view.context.close();
      }
    } finally {
      for (const member of [leader, ana, carla]) await member.portal.api.dispose();
    }
  });

  // E27 — §6 itens 3, 4 e 6; §6.1 regra 8.
  test('@flow E27: Outbox links — "Repertório da festa definido" is pending in a draft party, met after "Definir" and absent in a party without slot; with the team playbook published, accepting a suggestion marks it stale with "Repertório alterado" while changing only a material quantity does not; the "Repertório para avaliar" notice ends with "N materiais em falta"', async ({
    authApi,
    tenant,
  }) => {
    test.setTimeout(360_000);
    await apiSetAiFeature(authApi, 'ai_collaborator_briefing', true);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const whistle = await apiCreateProduct(authApi, { name: `Apito ${s}` });
    const flag = await apiCreateProduct(authApi, { name: `Bandeirinha ${s}` });
    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(12) });
    const { eventId: noSlotParty } = await setupAcceptedEvent(authApi, { budget: { eventDate: tenantDayPlus(12) } });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);
    const checklistUrl = adminChecklistUrl(eventId);

    type Requirement = { key: string; isMet: boolean; level: string; label?: string; detail?: string | null };
    const repertoireRequirement = async (id: string) =>
      ((await apiGetReadiness(authApi, id)) as Requirement[]).find((r) => r.key === 'repertoire_defined');
    // Espera as `n` mensagens RepertoireChanged da festa saírem do Outbox (handler rodado).
    const outboxSettled = async (n: number) => {
      await expect
        .poll(
          () => {
            const msgs = repertoireChangedOutboxDirect(tenant.tenantId, eventId);
            return msgs.length >= n && msgs.every((m) => m.status === 'Published');
          },
          { message: `${n} mensagem(ns) RepertoireChanged publicada(s)`, timeout: OUTBOX_TIMEOUT },
        )
        .toBe(true);
      return repertoireChangedOutboxDirect(tenant.tenantId, eventId);
    };
    const playbook = async () =>
      readJson<{ status: string; isStale: boolean; staleReason: string | null }>(
        await authApi.get(`/api/events/${eventId}/playbook`),
      );

    try {
      // Prontidão em montagem: pendente, recomendado; sem bloco, ausente.
      const pending = await repertoireRequirement(eventId);
      expect(pending, 'requisito presente na festa com bloco').toBeDefined();
      expect(pending!.label).toBe('Repertório da festa definido');
      expect(pending!.level).toBe('Recommended');
      expect(pending!.isMet).toBe(false);
      expect(pending!.detail).toBe('A equipe ainda não definiu o repertório.');
      expect(await repertoireRequirement(noSlotParty), 'festa sem bloco não pede repertório').toBeUndefined();

      // O líder inclui uma brincadeira com dois materiais sem estoque.
      const gameTitle = `Pique-bandeira ${s}`;
      const added = await apiAddItem(
        leader.portal.api,
        purl,
        itemWithMaterialsBody({
          slotActivityId: slot.id,
          title: gameTitle,
          materials: [
            { productId: whistle.id, title: whistle.name, quantityMode: 'Fixed', quantity: 2 },
            { productId: flag.id, title: flag.name, quantityMode: 'Fixed', quantity: 1 },
          ],
        }),
        gameTitle,
      );
      await pollChecklist(
        authApi,
        checklistUrl,
        (c) => byProduct(checklistLines(c, slot.id, 'Main'), whistle.id)?.quantity === 2,
        'o apito chega à lista pelo Outbox',
      );
      // A lista pode ter sido sincronizada por outro caminho: o roteiro só se
      // publica depois que o handler do repertório consumiu a mensagem da inclusão.
      await outboxSettled(1);

      // Roteiro da equipe publicado depois disso.
      await assertOk(
        await authApi.post(`/api/events/${eventId}/playbook/generate`, { timeout: 120_000 }),
        'POST playbook/generate',
      );
      await assertOk(await authApi.post(`/api/events/${eventId}/playbook/publish`), 'POST playbook/publish');
      expect((await playbook()).status).toBe('Published');
      expect((await playbook()).isStale).toBe(false);

      // Só a quantidade de um material: a lista muda, o roteiro não.
      await assertOk(
        await leader.portal.api.put(`${purl}/items/${added.item.id}`, {
          data: updateItemMaterialsBody(added.item, [
            { productId: whistle.id, title: whistle.name, quantityMode: 'Fixed', quantity: 3 },
            { productId: flag.id, title: flag.name, quantityMode: 'Fixed', quantity: 1 },
          ]),
        }),
        'mudar só a quantidade do apito',
      );
      await pollChecklist(
        authApi,
        checklistUrl,
        (c) => byProduct(checklistLines(c, slot.id, 'Main'), whistle.id)?.quantity === 3,
        'a quantidade nova chega à lista',
      );
      const afterQuantity = await outboxSettled(2);
      expect(afterQuantity[1]!.definedItemsChanged, '§6 item 6: só material não muda o que o roteiro usa').toBe(false);
      expect((await playbook()).isStale, 'mudar só material não desatualiza o roteiro').toBe(false);

      // O apoio sugere; o líder define: o aviso ao gestor conta as faltas.
      const suggestionTitle = `Mímica ${s}`;
      const suggestion = await apiAddItem(
        helper.portal.api,
        purl,
        addItemBody({ slotActivityId: slot.id, title: suggestionTitle, durationMinutes: 10 }),
        suggestionTitle,
      );
      expect(suggestion.item.status).toBe('Suggested');
      await assertOk(await leader.portal.api.post(`${purl}/define`), 'o líder define');
      const notices = (await apiListNotifications(authApi)).filter(
        (n) => n.type === 'RepertoireReviewRequested' && n.contextEntityId === eventId,
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]!.title).toBe('Repertório para avaliar');
      expect(notices[0]!.message, '§6.1 regra 8').toMatch(/ 2 materiais em falta\.$/);

      const met = await repertoireRequirement(eventId);
      expect(met!.isMet, 'atendido depois de definir').toBe(true);
      expect(met!.detail ?? null).toBeNull();
      expect((await playbook()).isStale, 'definir não muda as brincadeiras').toBe(false);

      // Aceitar a sugestão muda o que está definido: o roteiro fica desatualizado.
      await assertOk(await authApi.post(`${url}/items/${suggestion.item.id}/accept`), 'o gestor aceita a sugestão');
      await expect
        .poll(async () => (await playbook()).isStale, { message: 'roteiro desatualizado pelo Outbox', timeout: OUTBOX_TIMEOUT })
        .toBe(true);
      expect((await playbook()).staleReason).toBe('Repertório alterado');
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
    }
  });

  // E28 — §6.1 regra 7 e cross-tenant do estoque.
  test('@flow E28: the balance and the locations of another company never enter the count; a company without the advanced stock sees no stock line, no link hint and no shortage count', async ({
    authApi,
    authPage,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi, `Brincadeiras dirigidas ${s}`);
    const hoop = await apiCreateProduct(authApi, { name: `Bambolê ${s}` });
    const cone = await apiCreateProduct(authApi, { name: `Cone ${s}` });
    await apiStockIn(authApi, hoop.id, 12);
    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(12) });
    const url = adminRepertoireUrl(eventId);
    const crepeTitle = `Papel crepom ${s}`;
    const title = `Circuito ${s}`;
    await apiAddItem(
      authApi,
      url,
      itemWithMaterialsBody({
        slotActivityId: slot.id,
        title,
        materials: [
          { productId: hoop.id, title: hoop.name, quantityMode: 'Fixed', quantity: 6 },
          { productId: cone.id, title: cone.name, quantityMode: 'Fixed', quantity: 4 },
          { productId: null, title: crepeTitle, quantityMode: 'Fixed', quantity: 1 },
        ],
      }),
      title,
    );

    const stocks = (rep: EventRepertoire) =>
      (itemByTitle(rep, title).materials ?? []).map((m) => ({ title: m.title, stock: m.stock }));
    const before = await apiGetRepertoire(authApi, url);
    const beforeItem = itemByTitle(before, title);
    expect(materialOf(beforeItem, hoop.name).material.stock?.state).toBe('Covered');
    expect(materialOf(beforeItem, cone.name).material.stock?.state).toBe('Missing');
    expect(materialOf(beforeItem, crepeTitle).material.stock?.showLinkHint).toBe(true);
    expect(beforeItem.shortageCount).toBe(1);

    // Empresa B: produto, saldo e casa de recreador próprios. Nada disso entra na conta de A.
    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    try {
      enableFeatureFlagDirect(other.tenantId, 'feature_stock');
      const otherCone = await apiCreateProduct(otherApi, { name: `Cone ${s}` });
      await apiStockIn(otherApi, otherCone.id, 50);
      const otherCollaborator = await apiCreateCollaborator(otherApi, { name: `Bruno E2E ${s}` });
      const otherHome = await apiCreateHomeLocation(otherApi, otherCollaborator.id, `Casa B ${s}`);
      await apiStockIn(otherApi, otherCone.id, 20, otherHome);

      const after = await apiGetRepertoire(authApi, url);
      expect(stocks(after), 'o estoque da empresa B não muda nada').toEqual(stocks(before));
      const locationsRes = await authApi.get('/api/stock/locations');
      await assertOk(locationsRes, 'GET /api/stock/locations');
      const ownLocations = new Set((await unwrapList<{ id: string }>(locationsRes)).map((l) => l.id));
      for (const m of itemByTitle(after, title).materials ?? []) {
        for (const src of m.stock?.sources ?? []) {
          expect(ownLocations.has(src.locationId), `${m.title}: só locais da empresa A`).toBe(true);
        }
      }
      expect(ownLocations.has(otherHome)).toBe(false);
    } finally {
      await otherApi.dispose();
    }

    // Sem o estoque avançado: nada de estoque, dica nem contagem de faltas.
    // A ativação sai por SQL e o plano pelo painel, nesta ordem: a empresa já foi
    // lida, e só a gravação do back invalida o cache de entitlements
    // (PLANO-PERFORMANCE §3), levando junto a ativação desligada.
    disableFeatureFlagDirect(tenant.tenantId, 'feature_stock');
    await apiChangeTenantPlanBySuperAdmin(tenant.tenantId, 'plan_free');
    const untracked = await apiGetRepertoire(authApi, url);
    const untrackedItem = itemByTitle(untracked, title);
    for (const m of untrackedItem.materials ?? []) {
      expect(m.stock?.state, `${m.title}: NotTracked`).toBe('NotTracked');
      expect(m.stock?.showLinkHint, `${m.title}: sem dica`).toBe(false);
    }
    expect(untrackedItem.shortageCount).toBe(0);
    expect(untracked.review.attentionPoints.map((p) => p.code)).not.toContain('MaterialShortage');

    await openRepertoireTab(authPage, eventId);
    await expect(authPage.getByTestId(`repertoire-item-materials-${untrackedItem.id}`)).toBeVisible();
    await expect(authPage.locator('[data-testid^="repertoire-item-material-stock-"]')).toHaveCount(0);
    await expect(authPage.getByTestId(`repertoire-item-shortage-${untrackedItem.id}`)).toHaveCount(0);
  });

  // E3 — §5 "Testes" (cross-tenant), admin e Portal.
  test('@flow E3: company B neither reads nor writes the party repertoire of company A, in the admin and in the Portal; nothing changes', async ({
    authApi,
    browser,
    tenant,
  }) => {
    test.setTimeout(300_000);
    const s = uniqueSuffix();
    const slot = await apiCreateRepertoireSlot(authApi);
    const game = await apiCreateGame(authApi, { name: `Batata quente ${s}` });
    const eventId = await setupRepertoireParty(authApi, { slotIds: [slot.id], eventDate: tenantDayPlus(12) });
    const leader = await addPortalTeamMember(authApi, tenant.tenantId, eventId, { isLeader: true });
    const helper = await addPortalTeamMember(authApi, tenant.tenantId, eventId);
    const url = adminRepertoireUrl(eventId);
    const purl = portalRepertoireUrl(eventId);

    const other = await signupNewTenant();
    const otherApi = await createBearerApiContext(other.accessToken);
    const otherCollaborator = await apiCreateCollaborator(otherApi);
    const { eventId: otherEvent } = await setupAcceptedEvent(otherApi, { budget: { eventDate: tenantDayPlus(12) } });
    await apiAssignCollaborator(otherApi, otherEvent, otherCollaborator.id, { isLeader: true });
    const otherPortal = await loginPortalCollaborator(other.tenantId, otherCollaborator.id);

    try {
      const defined = await apiAddItem(leader.portal.api, purl, addItemBody({ slotActivityId: slot.id, gameId: game.id }), game.name);
      const suggestionTitle = `Mímica ${s}`;
      const suggestion = await apiAddItem(
        helper.portal.api,
        purl,
        addItemBody({ slotActivityId: slot.id, title: suggestionTitle, durationMinutes: 10 }),
        suggestionTitle,
      );
      const before = await apiGetRepertoire(authApi, url);
      const snapshot = (rep: EventRepertoire) =>
        `${rep.status}|${rep.editMode}|` +
        rep.items
          .map((i) => `${i.id}|${i.title}|${i.durationMinutes}|${i.status}|${i.role}|${i.voteCount}|${i.isPinned}`)
          .sort()
          .join(';');

      // Admin da empresa B na festa da empresa A.
      const adminCalls = [
        ['GET', () => otherApi.get(url)],
        ['materialize', () => otherApi.post(`${url}/materialize`)],
        ['POST item', () => otherApi.post(`${url}/items`, { data: addItemBody({ slotActivityId: slot.id, title: `Intrusa ${s}`, durationMinutes: 10 }) })],
        ['PUT item', () => otherApi.put(`${url}/items/${defined.item.id}`, { data: updateItemBody(defined.item, { durationMinutes: 30 }) })],
        ['DELETE item', () => otherApi.delete(`${url}/items/${defined.item.id}`)],
        ['define', () => otherApi.post(`${url}/define`)],
        ['approve', () => otherApi.post(`${url}/approve`)],
        ['request-change', () => otherApi.post(`${url}/items/${defined.item.id}/request-change`, { data: { note: 'Troque' } })],
        ['accept', () => otherApi.post(`${url}/items/${suggestion.item.id}/accept`)],
        ['discard', () => otherApi.post(`${url}/items/${suggestion.item.id}/discard`, { data: { discardReason: 'Não' } })],
        [
          'settings',
          () =>
            otherApi.put(`${url}/settings`, {
              data: { editMode: 'Locked', acceptsSuggestions: false, responsibleCollaboratorId: null },
            }),
        ],
      ] as const;
      for (const [what, call] of adminCalls) {
        expect((await call()).status(), `admin da empresa B: ${what}`).toBe(404);
      }

      // Portal: o recreador da empresa B na festa da empresa A.
      await expectRefused(await otherPortal.api.get(purl), 404, 'Repertoire.NotFound', 'Portal B: GET');
      await expectRefused(
        await otherPortal.api.post(`${purl}/items`, { data: addItemBody({ slotActivityId: slot.id, gameId: game.id }) }),
        404,
        'Repertoire.NotFound',
        'Portal B: POST item',
      );
      const portalCalls = [
        ['GET games', () => otherPortal.api.get(`${purl}/games`)],
        ['materialize', () => otherPortal.api.post(`${purl}/materialize`)],
        ['PUT item', () => otherPortal.api.put(`${purl}/items/${defined.item.id}`, { data: updateItemBody(defined.item, { durationMinutes: 30 }) })],
        ['DELETE item', () => otherPortal.api.delete(`${purl}/items/${defined.item.id}`)],
        ['accept', () => otherPortal.api.post(`${purl}/items/${suggestion.item.id}/accept`)],
        ['discard', () => otherPortal.api.post(`${purl}/items/${suggestion.item.id}/discard`, { data: { discardReason: 'Não' } })],
        ['vote', () => otherPortal.api.post(`${purl}/items/${suggestion.item.id}/vote`)],
        ['define', () => otherPortal.api.post(`${purl}/define`)],
      ] as const;
      for (const [what, call] of portalCalls) {
        expect((await call()).status(), `Portal B: ${what}`).toBe(404);
      }

      // O contrário: o líder da empresa A na festa da empresa B.
      await expectRefused(
        await leader.portal.api.get(portalRepertoireUrl(otherEvent)),
        404,
        'Repertoire.NotFound',
        'Portal A na festa de B: GET',
      );
      expect((await authApi.get(adminRepertoireUrl(otherEvent))).status(), 'admin A na festa de B').toBe(404);

      expect(snapshot(await apiGetRepertoire(authApi, url)), 'nada mudou na festa da empresa A').toEqual(snapshot(before));

      const view = await openSessionPage(browser, otherPortal.tokens);
      try {
        await view.page.goto(`/portal/events/${eventId}/repertoire`);
        await expect(view.page.getByTestId('portal-repertoire-not-found')).toContainText(
          'Este repertório não está disponível para você',
          { timeout: 20_000 },
        );
        await expect(view.page.getByTestId('repertoire-board')).toHaveCount(0);
        await expect(view.page.locator('body')).not.toContainText(game.name);
      } finally {
        await view.context.close();
      }
    } finally {
      await leader.portal.api.dispose();
      await helper.portal.api.dispose();
      await otherPortal.api.dispose();
      await otherApi.dispose();
    }
  });
});
