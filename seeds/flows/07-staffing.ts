import { acceptedEvents, clients, noteEvents, staffEvents, weekendEvents } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCollaborators, notePortalUsers, noteSkills } from '../lib/notes';
import { brDate, dayPlus, randomPeople } from '../lib/random';
import { apiCreateActivity, apiCreateCollaboratorLevel } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCommunityBudget, apiCreateBudget, CreateBudgetInput } from '../../helpers/api-event-flow';
import { execSql } from '../../helpers/db-helper';
import { assertOk, readJson } from '../../helpers/response';
import { fakeAddress } from '../../helpers/test-data';
import { closedParty, VENUE_ON_MAP } from './05-budgets';

/** Três festas no mesmo fim de semana (duas no sábado, uma no domingo), ainda sem equipe. */
async function noteWeekend(lot: Lot): Promise<void> {
  const labels = ['sábado de manhã, 09:00 às 12:00', 'sábado à tarde, 15:00 às 18:00', 'domingo, 14:00 às 18:00'];
  noteEvents(lot, 'sem equipe', await weekendEvents(lot), (_, i) => labels[i]!);
  await noteCollaborators(lot);
}

/** Etapa 383 (fluxo 7.7) — as pessoas do lote, pelo papel que o cenário cita; o cachê sai do nível, salvo o valor próprio. */
const TEAM_COST_PEOPLE = [
  { role: 'Líder Pleno', level: 'lead', detail: 'nível Pleno, R$ 150,00' },
  { role: 'Segundo Pleno', level: 'lead', detail: 'nível Pleno, R$ 150,00' },
  { role: 'Júnior', level: 'support', detail: 'nível Júnior, R$ 100,00' },
  { role: 'Segundo Júnior', level: 'support', detail: 'nível Júnior, R$ 100,00' },
  { role: 'Júnior com valor próprio', level: 'support', ownValue: 60, detail: 'nível Júnior, com valor padrão por evento de R$ 60,00' },
  { role: 'Pessoa sem valor', detail: 'sem nível e sem valor padrão por evento' },
] as const;

type TeamCostRole = (typeof TEAM_COST_PEOPLE)[number]['role'];

/** Etapa 383 (fluxo 7.7) — 7 festas de 3 pessoas, cada uma num estado do previsto contra a escala atual. */
async function noteTeamCostParties(lot: Lot): Promise<void> {
  const cs = await clients(lot);
  const activity = await apiCreateActivity(lot.api, { name: `Oficina de dança ${lot.id}`, price: 50 });
  const party = (week: number): CreateBudgetInput & { eventDate: string } => ({
    clientId: cs[week % cs.length]!.id,
    activityIds: [activity.id],
    eventDate: lot.freeDay(dayPlus(15 + week * 7)),
    childrenCount: 20,
    teamSize: 3,
    teamPricePerCollaborator: 0,
    eventLocation: 'Rua da Festa, 100, Colombo',
    address: VENUE_ON_MAP,
  });

  // A festa 5 fecha antes de existir nível: a equipe fica "não estimada no aceite".
  const beforeLevels = party(4);
  const beforeLevelsId = await closedParty(lot, beforeLevels);

  const levels = {
    support: await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false }),
    lead: await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true }),
  };
  lot.note('Níveis de colaborador', 'Pleno, R$ 150,00, lidera · Júnior, R$ 100,00, não lidera');

  const team = new Map<TeamCostRole, string>();
  const people = randomPeople(lot.rng, lot.id, TEAM_COST_PEOPLE.length, 'previsto');
  for (const [i, spec] of TEAM_COST_PEOPLE.entries()) {
    const person = people[i]!;
    const res = await lot.api.post('/api/collaborators', {
      data: {
        name: person.name,
        role: 'Recreador',
        email: person.email,
        phone: person.phone,
        address: fakeAddress(),
        levelId: 'level' in spec ? levels[spec.level].id : null,
        defaultPaymentPerEvent: 'ownValue' in spec ? spec.ownValue : null,
      },
    });
    await assertOk(res, `criar o colaborador "${spec.role}"`);
    team.set(spec.role, (await readJson<{ id: string }>(res)).id);
    lot.note(`Colaborador: ${spec.role}`, `${person.name} · ${spec.detail}`);
  }

  const staffed = async (label: string, input: { clientId: string; eventDate: string }, eventId: string, roles: TeamCostRole[]) => {
    for (const [i, role] of roles.entries()) await apiAssignCollaborator(lot.api, eventId, team.get(role)!, { isLeader: i === 0 });
    const client = cs.find((c) => c.id === input.clientId)!;
    lot.note(label, `Cliente ${client.name} · ${brDate(input.eventDate)} · escalados: ${roles.join(', ') || 'ninguém'}`);
  };

  const charged: Array<{ label: string; roles: TeamCostRole[] }> = [
    { label: 'Festa 1 (equipe completa)', roles: ['Líder Pleno', 'Júnior', 'Segundo Pleno'] },
    { label: 'Festa 2 (falta 1 pessoa)', roles: ['Líder Pleno', 'Júnior'] },
    { label: 'Festa 3 (com pessoa sem valor)', roles: ['Líder Pleno', 'Júnior', 'Pessoa sem valor'] },
    { label: 'Festa 4 (ninguém escalado)', roles: [] },
  ];
  for (const [i, { label, roles }] of charged.entries()) {
    const input = party(i);
    await staffed(label, input, await closedParty(lot, input), roles);
  }
  await staffed('Festa 5 (fechada antes dos níveis)', beforeLevels, beforeLevelsId, ['Líder Pleno', 'Júnior', 'Segundo Pleno']);

  // O aceite sempre congela a estimativa: a festa sem ela só existe tirando a linha do banco (como no 12.6).
  const unfrozen = party(5);
  const unfrozenId = await closedParty(lot, unfrozen);
  execSql(`DELETE FROM "EventCostSnapshots" WHERE "EventId" = '${unfrozenId.replace(/'/g, "''")}';`);
  await staffed('Festa 6 (sem estimativa congelada)', unfrozen, unfrozenId, ['Líder Pleno']);

  const community = party(6);
  const { id: communityBudgetId } = await apiCreateBudget(lot.api, { ...community, chargeMode: 'Community' });
  const { anchorEventId } = await apiConfirmCommunityBudget(lot.api, communityBudgetId);
  await staffed('Festa 7 (ação comunitária)', community, anchorEventId, ['Líder Pleno', 'Júnior', 'Segundo Júnior']);
}

export const staffingSeeds: FlowSeed[] = [
  {
    flow: '7.1',
    summary: '3 festas aceitas ainda sem equipe e 3 colaboradores ativos, cada um com uma habilidade, para escalar.',
    run: async (lot) => {
      noteEvents(lot, 'sem equipe', await acceptedEvents(lot));
      await noteSkills(lot);
    },
  },
  {
    flow: '7.2',
    summary: '3 festas aceitas com líder e apoio escalados e aguardando confirmação, e o acesso ao Portal de cada colaborador para confirmar ou recusar.',
    run: async (lot) => {
      const events = await acceptedEvents(lot);
      const staff = await staffEvents(lot, events);
      noteEvents(lot, 'equipe aguardando confirmação', events, (_, i) => staff[i]!);
      await notePortalUsers(lot);
    },
  },
  {
    flow: '7.3',
    summary: '3 festas aceitas e 3 colaboradores, para mudar os parâmetros operacionais da agenda e ver o efeito na escalação.',
    run: async (lot) => {
      noteEvents(lot, 'sem equipe', await acceptedEvents(lot));
      await noteCollaborators(lot);
    },
  },
  {
    flow: '7.4',
    summary: '3 festas aceitas no mesmo fim de semana (duas no sábado, uma no domingo), sem equipe, e 3 colaboradores para montar a escalação da semana.',
    run: noteWeekend,
  },
  {
    flow: '7.5',
    summary: '3 festas aceitas no mesmo fim de semana, duas delas no mesmo sábado (manhã e tarde), para o mesmo colaborador emendar uma festa na outra, e 3 colaboradores.',
    run: noteWeekend,
  },
  {
    flow: '7.6',
    summary: '3 festas aceitas no mesmo fim de semana, sem equipe, e 3 colaboradores, para pedir a proposta de escalação da semana.',
    run: noteWeekend,
  },
  {
    flow: '7.7',
    summary: 'os níveis "Pleno" (R$ 150,00, lidera) e "Júnior" (R$ 100,00, não lidera), 6 colaboradores (dois Plenos, dois Júniores, um Júnior com valor próprio de R$ 60,00 e um sem nível e sem valor) e 7 festas agendadas de R$ 1.000,00, com 20 crianças e 3 pessoas na equipe: a 1 completa; a 2 com 2 escalados; a 3 com a pessoa sem valor; a 4 sem ninguém; a 5 fechada antes de existirem os níveis; a 6 sem estimativa congelada; a 7 é ação comunitária, sem cobrança.',
    run: noteTeamCostParties,
  },
];
