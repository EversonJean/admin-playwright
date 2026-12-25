import { apiAddCollaboratorSkill, apiFindOrCreateSkill, apiSetAiFeature } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator } from '../../helpers/api-event-flow';
import { completeEventInThePastDirect, seedCollaboratorPortalUserDirect } from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import { assertOk, readJson } from '../../helpers/response';
import { acceptedEvents, acceptedEventsAt, feature, Named, noteEvents, staffEvents, weekendEvents } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteCollaborators, notePortalUsers, noteRoleUsers, noteSkills } from '../lib/notes';
import { dayPlus, randomAddress, randomMobile } from '../lib/random';
import { createClientRequest } from './06-events';

/** Três festas no mesmo fim de semana (duas no sábado, uma no domingo), ainda sem equipe. */
async function noteWeekend(lot: Lot): Promise<void> {
  const labels = ['sábado de manhã, 09:00 às 12:00', 'sábado à tarde, 15:00 às 18:00', 'domingo, 14:00 às 18:00'];
  noteEvents(lot, 'sem equipe', await weekendEvents(lot), (_, i) => labels[i]!);
  await noteCollaborators(lot);
}

type TeamPerson = Named & { gender: 'NotInformed' | 'Female' | 'Male' };

const GENDER_LABEL: Record<TeamPerson['gender'], string> = {
  NotInformed: 'Não informado',
  Female: 'Feminino',
  Male: 'Masculino',
};

/** Etapa 537: equipe com o gênero definido e nome fixo, porque os roteiros do 7.7, do 7.8 e do 12.6 citam cada pessoa. */
export async function teamWithGender(lot: Lot): Promise<TeamPerson[]> {
  const people: Array<Omit<TeamPerson, 'id'>> = [
    { name: 'Ana Ribeiro', gender: 'Female' },
    { name: 'Bia Nunes', gender: 'Female' },
    { name: 'Carlos Rocha', gender: 'Male' },
    { name: 'Dani Lima', gender: 'NotInformed' },
    { name: 'Pedro Dias', gender: 'Male' },
  ];
  const out: TeamPerson[] = [];
  for (const p of people) {
    const res = await lot.api.post('/api/collaborators', {
      data: {
        name: p.name,
        role: 'Recreador',
        email: `${p.name.split(' ')[0]!.toLowerCase()}.pedido${lot.currentFlow.replace('.', '')}.${lot.id}@massa.test`,
        phone: randomMobile(lot.rng),
        address: randomAddress(lot.rng),
        gender: p.gender,
      },
    });
    await assertOk(res, `cadastrar ${p.name}`);
    const { id } = await readJson<{ id: string }>(res);
    out.push({ ...p, id });
  }
  return out;
}

/** Registra pedidos do cliente pelo nome do tipo do catálogo. */
export async function clientRequestAdder(lot: Lot) {
  const res = await lot.api.get('/api/client-request-types');
  await assertOk(res, 'GET tipos de pedido');
  const types = await readJson<{ id: string; name: string }[]>(res);
  return (eventId: string, typeName: string, content: Parameters<typeof createClientRequest>[3] & { targetSkillId?: string }) =>
    createClientRequest(lot, eventId, types.find((t) => t.name === typeName)!.id, content);
}

/** Acesso ao Portal de uma pessoa da `teamWithGender`. */
export function notePortalLogin(lot: Lot, person: Named): void {
  const portal = seedCollaboratorPortalUserDirect({
    tenantId: lot.company.tenantId,
    collaboratorId: person.id,
    emailPrefix: `portal.${person.name.split(' ')[0]!.toLowerCase()}.${lot.id}`,
  });
  lot.addLogin({ role: `Portal do colaborador: ${person.name}`, url: `${lot.frontUrl}/auth/login`, ...portal, note: 'cai direto no Portal' });
  lot.note(`Acesso ao Portal de ${person.name}`, `Login: ${portal.email} · Senha: ${portal.password}`);
}

/**
 * Etapa 537 (fluxo 7.7): três festas do fim de semana que o quadro mostra. A 1
 * pede só mulheres e a Ana; a 2 não quer o Pedro e pede uma habilidade; a 3 pede
 * só mulheres e a Ana, não quer o Pedro e já tem a Ana confirmada. A 4 e a 5,
 * concluída e cancelada, têm pedido de equipe e não mostram o selo.
 */
async function teamRequestParties(lot: Lot): Promise<void> {
  const team = await teamWithGender(lot);
  const byFirstName = (first: string) => team.find((p) => p.name.startsWith(first))!;
  const [ana, bia, pedro] = [byFirstName('Ana'), byFirstName('Bia'), byFirstName('Pedro')];
  const skill = await apiFindOrCreateSkill(lot.api, 'Libras');
  await apiAddCollaboratorSkill(lot.api, bia.id, skill.id);

  const [womenOnly, vetoed, staffed] = await weekendEvents(lot);
  const [completed, canceled] = await acceptedEventsAt(lot, [{ date: dayPlus(110) }, { date: dayPlus(117) }]);

  const add = await clientRequestAdder(lot);

  for (const e of [womenOnly!, staffed!, completed!, canceled!]) {
    await add(e.id, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  }
  for (const e of [womenOnly!, staffed!]) {
    await add(e.id, 'Recreador pedido', { targetCollaboratorId: ana.id });
  }
  for (const e of [vetoed!, staffed!]) {
    await add(e.id, 'Recreador que o cliente não quer', { targetCollaboratorId: pedro.id });
  }
  await add(vetoed!.id, 'Habilidade na equipe', { targetSkillId: skill.id });
  await add(staffed!.id, 'Cor da roupa da equipe', { selectedOptions: ['Azul'], visibleToTeam: true });

  await apiAssignCollaborator(lot.api, staffed!.id, ana.id, { isLeader: true });
  await apiConfirmCollaborator(lot.api, staffed!.id, ana.id);
  completeEventInThePastDirect(completed!.id, 20);
  await apiCancelEvent(lot.api, canceled!.id, 'Cliente desistiu (massa 7.7)');

  const states = [
    'sábado, 09:00 às 12:00, sem equipe · "Só mulheres" e "Recreador pedido: Ana Ribeiro"',
    'sábado, 15:00 às 18:00, sem equipe · "Recreador que o cliente não quer: Pedro Dias" e "Habilidade na equipe: Libras"',
    'domingo, 14:00 às 18:00, Ana Ribeiro líder e confirmada · "Só mulheres", "Recreador pedido: Ana Ribeiro", "Recreador que o cliente não quer: Pedro Dias" e "Cor da roupa da equipe: Azul"',
    'concluída, com a data de ontem · "Só mulheres"',
    'cancelada · "Só mulheres"',
  ];
  noteEvents(lot, 'pedido de equipe', [womenOnly!, vetoed!, staffed!, completed!, canceled!], (_, i) => states[i]!);
  team.forEach((p) => {
    const ability = p.id === bia.id ? ' · habilidade Libras' : '';
    lot.note(`Colaborador: ${p.name}`, `gênero no cadastro: ${GENDER_LABEL[p.gender]}${ability}`);
  });

  notePortalLogin(lot, ana);
  await noteRoleUsers(lot);
}

/**
 * Etapa 538 (fluxo 7.8): a semana que a proposta monta com os pedidos. Cada festa
 * pede 2 pessoas. No domingo as três festas são no mesmo horário: a 5 prende a Ana,
 * a Bia e a Dani, então a 4 ("Só mulheres") só tem homens livres.
 */
async function weekProposalParties(lot: Lot): Promise<void> {
  await feature(lot, 'feature_ai');
  await apiSetAiFeature(lot.api, 'ai_optimal_staffing', true);
  const team = await teamWithGender(lot);
  const idOf = (first: string) => team.find((p) => p.name.startsWith(first))!.id;

  const [womenOnly, requested, menOnly] = await weekendEvents(lot);
  const sunday = { date: menOnly!.eventDate, startTime: '14:00', endTime: '18:00', fixedDate: true };
  const [uncovered, staffed] = await acceptedEventsAt(lot, [sunday, sunday]);

  const add = await clientRequestAdder(lot);
  await add(womenOnly!.id, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  await add(womenOnly!.id, 'Recreador que o cliente não quer', { targetCollaboratorId: idOf('Pedro') });
  await add(requested!.id, 'Recreador pedido', { targetCollaboratorId: idOf('Ana') });
  await add(menOnly!.id, 'Gênero da equipe', { selectedOptions: ['Só homens'] });
  await add(uncovered!.id, 'Gênero da equipe', { selectedOptions: ['Só mulheres'] });
  for (const first of ['Ana', 'Bia', 'Dani']) {
    await apiAssignCollaborator(lot.api, staffed!.id, idOf(first), { isLeader: first === 'Ana' });
  }

  const states = [
    'sábado, 09:00 às 12:00, sem equipe · "Só mulheres" e "Recreador que o cliente não quer: Pedro Dias"',
    'sábado, 15:00 às 18:00, sem equipe · "Recreador pedido: Ana Ribeiro"',
    'domingo, 14:00 às 18:00, sem equipe · "Só homens"',
    'domingo, 14:00 às 18:00, sem equipe · "Só mulheres"',
    'domingo, 14:00 às 18:00, com a Ana (líder), a Bia e a Dani · sem pedido',
  ];
  noteEvents(lot, 'proposta com pedidos', [womenOnly!, requested!, menOnly!, uncovered!, staffed!], (_, i) => states[i]!);
  team.forEach((p) => lot.note(`Colaborador: ${p.name}`, `gênero no cadastro: ${GENDER_LABEL[p.gender]}`));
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
    summary: '5 festas aceitas com pedido do cliente sobre a equipe: 2 no sábado, sem equipe (uma pede só mulheres e a Ana; a outra não quer o Pedro e pede quem saiba Libras), 1 no domingo, com a Ana líder e confirmada (só mulheres, a Ana pedida, o Pedro que o cliente não quer e a cor da roupa, que a equipe vê), 1 concluída e 1 cancelada; 5 colaboradores (Ana e Bia, gênero Feminino, a Bia com Libras; Carlos e Pedro, Masculino; Dani, "Não informado"), o acesso da Ana ao Portal e um usuário de cada perfil.',
    run: teamRequestParties,
  },
  {
    flow: '7.8',
    summary: '5 festas aceitas no mesmo fim de semana, para pedir a proposta da semana: 2 no sábado, sem equipe (de manhã, só mulheres e o Pedro que o cliente não quer; à tarde, a Ana pedida), e 3 no domingo, no mesmo horário (só homens, sem equipe; só mulheres, sem equipe; e uma sem pedido, já com a Ana, a Bia e a Dani); 5 colaboradores (Ana e Bia, gênero Feminino; Carlos e Pedro, Masculino; Dani, "Não informado"), a IA contratada e a "Escala ótima" ligada.',
    run: weekProposalParties,
  },
];
