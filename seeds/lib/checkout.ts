import {
  apiCreateActivity,
  apiCreateCollaborator,
  apiCreateProduct,
  apiSetAiFeature,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator } from '../../helpers/api-event-flow';
import {
  CheckoutAiSuggestionSeed,
  fillCheckoutItemsDirect,
  seedCheckoutAiSuggestionsDirect,
  seedCollaboratorPortalUserDirect,
} from '../../helpers/db-helper';
import { tenantDayPlus } from '../../helpers/rain-plan';
import {
  apiCreateEquipmentType,
  apiCreateEquipmentUnit,
  apiCreateRental,
  apiTransitionRental,
} from '../../helpers/rental-preparation';
import { assertOk, readJson } from '../../helpers/response';
import { acceptedEventsAt, EventSlot, feature, Named, RECORDS_PER_FLOW, SeededEvent } from './builders';
import { Lot } from './lot';
import { dayPlus, randomPeople } from './random';

/**
 * Checkout da festa (PLANO-CHECKOUT-DA-FESTA): o que as massas dos fluxos
 * 6.12, 6.13, 6.14, 6.15, 12.3, 13.10 e FC-37 dividem. Mora aqui, e não num arquivo de
 * área, porque o 6.15 e o 12.3 precisam da festa de hoje do Portal (13.10) e das
 * festas do escritório (6.14): importar um arquivo de área do outro fecharia um
 * ciclo.
 */

/** Etapa 293 (6.12): os retornáveis das regras por material. */
export const CHECKOUT_REUSABLE_PRODUCTS = ['Pula-pula Castelo', 'Cama elástica', 'Piscina de bolinhas'] as const;

/** Etapa 294 (6.14): o item obrigatório do modelo (CE-14) e a regra do segundo retornável (CF-05). */
export const CHECKOUT_MANDATORY_ITEM = 'Recolher o lixo da festa';
export const CHECKOUT_RULE_TITLE = 'Dobrar a lona e conferir as molas';

/** Etapa 295 (13.10): a regra do checkout no tipo de equipamento locado para as festas. */
export const PORTAL_CHECKOUT_RULE_TITLE = 'Esvaziar o tobogã e enrolar a lona';

/** Os horários das três festas de hoje do 13.10, sem sobrepor. */
const PORTAL_CHECKOUT_TIMES: ReadonlyArray<readonly [string, string]> = [
  ['09:00', '12:00'],
  ['14:00', '17:00'],
  ['18:00', '21:00'],
];

/** Os retornáveis do checkout, um cadastro por lote (o 6.12, o 6.14 e o 13.10 dividem). */
export function checkoutReusableProducts(lot: Lot): Promise<Named[]> {
  return lot.once('checkoutReusableProducts', async () => {
    const out: Named[] = [];
    for (const name of CHECKOUT_REUSABLE_PRODUCTS) {
      const created = await apiCreateProduct(lot.api, { name, unitCost: lot.rng.int(200, 900), isReusable: true });
      out.push({ id: created.id, name });
    }
    return out;
  });
}

/**
 * Etapa 294 (6.14): checkout ligado, os seis itens sugeridos mais um obrigatório
 * e uma regra por material no segundo retornável, uma vez por lote (o 13.10
 * reusa). Pelos endpoints da tela "Checkout da festa", que não têm helper no
 * `api-entities`.
 */
export async function checkoutTemplate(lot: Lot): Promise<void> {
  const reusable = await checkoutReusableProducts(lot);
  await lot.once('checkoutTemplate', async () => {
    await apiSetSettingParameter(lot.api, 'EVENT_CHECKOUT_ENABLED', 'true');
    await assertOk(await lot.api.post('/api/checkout/template-items/starter'), 'POST /api/checkout/template-items/starter');
    await assertOk(
      await lot.api.post('/api/checkout/template-items', {
        data: { title: CHECKOUT_MANDATORY_ITEM, description: null, kind: 'Task', isMandatory: true, eventCategoryId: null, sortOrder: null },
      }),
      'POST /api/checkout/template-items',
    );
    await assertOk(
      await lot.api.post('/api/checkout/material-rules', {
        data: { targetType: 'Product', targetId: reusable[1]!.id, title: CHECKOUT_RULE_TITLE, description: null, kind: 'Task', isMandatory: false, sortOrder: null },
      }),
      'POST /api/checkout/material-rules',
    );
    return true;
  });
}

/**
 * Etapa 294 (6.14): o modelo acima e `count` festas aceitas, cada uma levando um
 * retornável na lista "o que levar" (atividade com o produto).
 */
export async function checkoutParties(
  lot: Lot,
  count: number = RECORDS_PER_FLOW,
  firstDay = 18,
  tag = '',
): Promise<Array<{ party: SeededEvent; product: Named }>> {
  const reusable = await checkoutReusableProducts(lot);
  await checkoutTemplate(lot);
  const slots: EventSlot[] = [];
  for (let i = 0; i < count; i++) {
    const product = reusable[i % reusable.length]!;
    const name = `Recreação com ${product.name} ${lot.id}${tag}-${i + 1}`;
    const activity = await apiCreateActivity(lot.api, {
      name,
      activityProducts: [{ productId: product.id, qtyPerChild: 1, isChecklistOnly: true }],
    });
    slots.push({ date: dayPlus(firstDay + i * 7), activity: { id: activity.id, name } });
  }
  const parties = await acceptedEventsAt(lot, slots);
  return parties.map((party, i) => ({ party, product: reusable[i % reusable.length]! }));
}

export interface CheckoutItemRow {
  id: string;
  title: string;
  kind: string;
}

/** GET do checkout da festa: gera a lista na primeira leitura (decisão 21) e devolve os itens. */
export async function openCheckout(lot: Lot, eventId: string): Promise<CheckoutItemRow[]> {
  const res = await lot.api.get(`/api/events/${eventId}/checkout`);
  await assertOk(res, 'GET /api/events/{id}/checkout');
  return (await readJson<{ items: CheckoutItemRow[] }>(res)).items;
}

export async function checkoutPost(lot: Lot, eventId: string, path: string, data?: unknown): Promise<void> {
  await assertOk(
    await lot.api.post(`/api/events/${eventId}/checkout/${path}`, data === undefined ? undefined : { data }),
    `POST /api/events/{id}/checkout/${path}`,
  );
}

/** Etapa 295 (13.10): o tipo de equipamento com a regra do checkout, uma vez por lote. */
export function portalCheckoutEquipmentType(lot: Lot): Promise<Named> {
  return lot.once('portalCheckoutEquipmentType', async () => {
    await feature(lot, 'feature_equipment_rental');
    const type = await apiCreateEquipmentType(lot.api, { name: `Tobogã inflável ${lot.id}` });
    await assertOk(
      await lot.api.post('/api/checkout/material-rules', {
        data: {
          targetType: 'EquipmentType',
          targetId: type.id,
          title: PORTAL_CHECKOUT_RULE_TITLE,
          description: null,
          kind: 'Task',
          isMandatory: false,
          sortOrder: null,
        },
      }),
      'POST /api/checkout/material-rules',
    );
    return type;
  });
}

/**
 * Etapa 295 (13.10): festas de HOJE com o checkout ligado (modelo do 6.14:
 * seis itens sugeridos e um obrigatório), cada uma levando um retornável na
 * lista "o que levar" e uma unidade locada do tipo com regra. Em cada festa,
 * quatro colaboradores novos com acesso ao Portal: líder e colega confirmados,
 * um escalado que não respondeu e um que recusou (quatro por festa porque as
 * festas são no mesmo dia). Devolve as festas e a linha de anotação de cada uma.
 * O 6.15 pede uma festa em outro horário (`times`), para não sobrepor as do 13.10
 * no mesmo lote.
 */
export async function todayCheckoutParties(
  lot: Lot,
  times: ReadonlyArray<readonly [string, string]> = PORTAL_CHECKOUT_TIMES,
  tag = '',
  partyLabel: (i: number) => string = (i) => `festa ${i + 1}`,
): Promise<{ parties: SeededEvent[]; lines: string[]; equipment: Named }> {
  await checkoutTemplate(lot);
  const [product] = await checkoutReusableProducts(lot);
  const equipment = await portalCheckoutEquipmentType(lot);
  const slots: EventSlot[] = [];
  for (let i = 0; i < times.length; i++) {
    const name = `Recreação com ${product!.name} ${lot.id}-portal${tag}-${i + 1}`;
    const activity = await apiCreateActivity(lot.api, {
      name,
      activityProducts: [{ productId: product!.id, qtyPerChild: 1, isChecklistOnly: true }],
    });
    const [startTime, endTime] = times[i]!;
    slots.push({ date: tenantDayPlus(0), startTime, endTime, activity: { id: activity.id, name }, fixedDate: true });
  }
  const parties = await acceptedEventsAt(lot, slots);
  const people = randomPeople(lot.rng, lot.id, times.length * 4, `checkout${tag}`);
  const roles = ['líder, confirmado', 'colega, confirmado', 'escalado, sem responder', 'recusou'] as const;
  const lines: string[] = [];
  for (let i = 0; i < parties.length; i++) {
    const party = parties[i]!;
    const unit = await apiCreateEquipmentUnit(lot.api, equipment.id);
    const rental = await apiCreateRental(lot.api, {
      clientId: party.clientId,
      eventId: party.id,
      deliveryDate: party.eventDate,
      unitIds: [unit.id],
    });
    await apiTransitionRental(lot.api, rental.id, 'Reserved');
    const team: string[] = [];
    for (let r = 0; r < roles.length; r++) {
      const person = people[i * roles.length + r]!;
      const collaborator = await apiCreateCollaborator(lot.api, { name: person.name, email: person.email, phone: person.phone });
      await apiAssignCollaborator(lot.api, party.id, collaborator.id, { isLeader: r === 0 });
      if (r < 2) await apiConfirmCollaborator(lot.api, party.id, collaborator.id);
      if (r === 3) {
        await assertOk(
          await lot.api.post(`/api/events/${party.id}/collaborators/${collaborator.id}/decline`, {
            data: { reason: 'Não vou conseguir ir (massa de teste)' },
          }),
          'POST /api/events/{id}/collaborators/{collaboratorId}/decline',
        );
      }
      const user = seedCollaboratorPortalUserDirect({
        tenantId: lot.company.tenantId,
        collaboratorId: collaborator.id,
        emailPrefix: `portal.${lot.id}`,
      });
      lot.addLogin({
        role: `Portal do colaborador: ${person.name} (${partyLabel(i)}, ${roles[r]})`,
        url: `${lot.frontUrl}/auth/login`,
        email: user.email,
        password: user.password,
        note: 'cai direto no Portal',
      });
      team.push(`${roles[r]}: ${person.name}`);
    }
    lines.push(`${times[i]![0]} às ${times[i]![1]} · leva ${product!.name} (retornável) e ${equipment.name} (${unit.assetCode}) · ${team.join(' · ')}`);
  }
  return { parties, lines, equipment };
}

// ───────────────────────────── 6.15: sugestões da IA ─────────────────────────────

/**
 * Etapa 297 (6.15): as três sugestões gravadas, uma por grupo da lista
 * ("Recolher", "Cliente" e "Tarefas"), com títulos que o modelo e o material
 * não geram (a IA nunca repete item da lista).
 */
export const CHECKOUT_AI_SUGGESTIONS: CheckoutAiSuggestionSeed[] = [
  {
    title: 'Devolver as extensões elétricas emprestadas pela casa',
    kind: 'ReturnMaterial',
    reason: 'O brinquedo inflável usa soprador elétrico, e extensão emprestada costuma ficar para trás.',
  },
  {
    title: 'Perguntar ao cliente se algum brinquedo apresentou defeito',
    kind: 'ClientTalk',
    reason: 'Avaria percebida pelo cliente na hora evita surpresa na próxima locação do mesmo brinquedo.',
  },
  {
    title: 'Conferir se sobrou balão preso no teto do salão',
    kind: 'Task',
    reason: 'Festa com decoração de balões costuma deixar alguns presos no alto depois da desmontagem.',
  },
];

/** Etapa 297 (6.15): horário da festa de hoje do Portal, fora dos três do 13.10. */
const AI_PORTAL_TIMES: ReadonlyArray<readonly [string, string]> = [['07:00', '08:30']];

/** O que cada festa preparada do escritório tem, para a anotação e para o seed. */
const AI_PREPARED_STATES = [
  { minutesAgo: 120, full: false, note: '3 sugestões da IA esperando avaliação · a última sugestão foi há 2 horas: "Sugerir de novo" liberado' },
  { minutesAgo: 10, full: false, note: '3 sugestões da IA esperando avaliação · a última sugestão foi há 10 minutos: "Sugerir de novo" recusa até completar 1 hora' },
  { minutesAgo: 120, full: true, note: '3 sugestões da IA e a lista cheia (60 itens) · "Sugerir de novo" recusa pelo limite de itens' },
] as const;

/**
 * Etapa 297 (6.15): o add-on de IA, os logins de perfil, 3 festas com o
 * checkout ainda não aberto, 3 com o checkout aberto e as sugestões gravadas
 * (com o carimbo da última sugestão em cada situação do "Sugerir de novo") e 1
 * festa de hoje com líder e colega confirmados no Portal, também com as
 * sugestões. Os checkouts preparados abrem ANTES de o recurso "Checkout da festa
 * com IA" ser ligado: com ele ligado, a primeira abertura pediria a sugestão à
 * IA, e a resposta (ou a falha) do provedor chegaria depois do seed, regravando
 * o carimbo da última sugestão.
 */
export async function aiCheckoutParties(lot: Lot): Promise<{
  fresh: SeededEvent[];
  prepared: Array<{ party: SeededEvent; note: string }>;
  today: { parties: SeededEvent[]; lines: string[] };
}> {
  await feature(lot, 'feature_ai');
  const office = (await checkoutParties(lot, RECORDS_PER_FLOW + AI_PREPARED_STATES.length, 74, 'IA')).map((p) => p.party);
  const fresh = office.slice(0, RECORDS_PER_FLOW);
  const preparedParties = office.slice(RECORDS_PER_FLOW);
  const today = await todayCheckoutParties(lot, AI_PORTAL_TIMES, 'IA', () => 'festa de hoje com sugestões da IA');

  const prepared: Array<{ party: SeededEvent; note: string }> = [];
  for (let i = 0; i < preparedParties.length; i++) {
    const party = preparedParties[i]!;
    const state = AI_PREPARED_STATES[i]!;
    await openCheckout(lot, party.id);
    seedCheckoutAiSuggestionsDirect(party.id, CHECKOUT_AI_SUGGESTIONS, state.minutesAgo);
    if (state.full) fillCheckoutItemsDirect(party.id, 60);
    prepared.push({ party, note: state.note });
  }
  for (const party of today.parties) {
    await openCheckout(lot, party.id);
    seedCheckoutAiSuggestionsDirect(party.id, CHECKOUT_AI_SUGGESTIONS, 120);
  }

  await checkoutAiCard(lot);
  return { fresh, prepared, today };
}

/** O recurso "Checkout da festa com IA" da Central de IA, uma vez por lote (o 6.15 e o FC-37). */
function checkoutAiCard(lot: Lot): Promise<boolean> {
  return lot.once('aiCheckoutCard', async () => {
    await apiSetAiFeature(lot.api, 'ai_checkout', true);
    return true;
  });
}

/** O recurso "Voz do cliente" da Central de IA, uma vez por lote (o 12.3 e o FC-37). */
function voiceOfClientCard(lot: Lot): Promise<boolean> {
  return lot.once('voiceOfClientCard', async () => {
    await apiSetAiFeature(lot.api, 'ai_voice_of_client', true);
    return true;
  });
}

// ───────────────────────── 12.3: avaliação no local na Voz do cliente ─────────────────────────

/** Etapa 298 (12.3): a avaliação que a carga já deixa feita (CE "Refazer" e "volta para pendente"). */
export const ON_SITE_SEEDED_RATING = 4;
export const ON_SITE_SEEDED_COMMENT = 'A equipe foi ótima com as crianças';

/** Etapa 298 (12.3): horário da festa de hoje do Portal, fora dos do 13.10 e do 6.15. */
const ON_SITE_PORTAL_TIMES: ReadonlyArray<readonly [string, string]> = [['12:15', '13:45']];

/**
 * Etapa 298 (12.3): o add-on de IA e o card "Voz do cliente" ligados ANTES de
 * qualquer avaliação (o handler do Feedback só grava com os dois), 3 festas do
 * escritório com o checkout aberto e a "Avaliação do cliente" pendente, 1 festa
 * já avaliada com 4 estrelas e comentário (a resolução publica o evento, e o
 * retorno "No local" nasce pelo Outbox logo depois da carga) e 1 festa de hoje
 * com líder e colega confirmados no Portal.
 */
export async function onSiteRatingParties(lot: Lot): Promise<{
  pending: SeededEvent[];
  rated: SeededEvent;
  today: { parties: SeededEvent[]; lines: string[] };
}> {
  await feature(lot, 'feature_ai');
  await voiceOfClientCard(lot);
  const office = (await checkoutParties(lot, RECORDS_PER_FLOW + 1, 130, 'VdC')).map((p) => p.party);
  const pending = office.slice(0, RECORDS_PER_FLOW);
  const rated = office[RECORDS_PER_FLOW]!;
  for (const party of pending) await openCheckout(lot, party.id);

  const items = await openCheckout(lot, rated.id);
  const rating = items.find((i) => i.kind === 'ClientRating');
  if (!rating) throw new Error('12.3: o checkout da festa avaliada não tem "Avaliação do cliente" (itens sugeridos do modelo).');
  await checkoutPost(lot, rated.id, `items/${rating.id}/resolve`, {
    status: 'Done',
    note: ON_SITE_SEEDED_COMMENT,
    rating: ON_SITE_SEEDED_RATING,
  });

  const today = await todayCheckoutParties(lot, ON_SITE_PORTAL_TIMES, 'VdC', () => 'festa de hoje da Voz do cliente');
  return { pending, rated, today };
}

// ───────────────────────── FC-37: o checkout da festa de ponta a ponta ─────────────────────────

/** FC-37: horários das festas de hoje, fora dos do 13.10, do 6.15 e do 12.3. */
const FULL_FLOW_PORTAL_TIMES: ReadonlyArray<readonly [string, string]> = [
  ['17:15', '17:55'],
  ['21:15', '22:15'],
  ['22:30', '23:30'],
];

/**
 * FC-37 (`tests/fluxos-completos/37-checkout-da-festa.spec.ts`): o ponto de
 * partida do encadeamento. O add-on de IA e a "Voz do cliente" ligados ANTES de
 * qualquer avaliação (o handler do Feedback só grava com os dois); 3 festas de
 * hoje do 13.10 (retornável, brinquedo locado com regra, líder e colega
 * confirmados no Portal), a terceira com as 3 sugestões da IA gravadas (o
 * simulador de IA não devolve itens de checkout) e o "Checkout da festa com IA"
 * ligado depois dela, pelo mesmo motivo do 6.15; e 1 festa futura com o checkout
 * ainda não aberto, a "próxima festa" que traz o item levado ao modelo.
 */
export async function fullFlowCheckoutParties(lot: Lot): Promise<{
  today: { parties: SeededEvent[]; lines: string[] };
  withAi: SeededEvent;
  next: SeededEvent;
}> {
  await feature(lot, 'feature_ai');
  await voiceOfClientCard(lot);
  const today = await todayCheckoutParties(lot, FULL_FLOW_PORTAL_TIMES, 'FC37', (i) => `FC-37, festa ${i + 1} de hoje`);
  const withAi = today.parties[today.parties.length - 1]!;
  await openCheckout(lot, withAi.id);
  seedCheckoutAiSuggestionsDirect(withAi.id, CHECKOUT_AI_SUGGESTIONS, 120);
  await checkoutAiCard(lot);
  const [next] = await checkoutParties(lot, 1, 160, 'FC37');
  return { today, withAi, next: next!.party };
}
