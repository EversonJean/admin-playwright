import { apiAddCollaboratorSkill, apiFindOrCreateSkill } from '../../helpers/api-entities';
import { assertOk } from '../../helpers/response';
import { acceptedEventsAt, extraCompanyApi, ownCollaborators, setPixKey, skills, collaborators } from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { noteCollaborators, notePeopleSheets, notePortalUsers, noteRoleUsers, noteSkills, noteOtherCompany } from '../lib/notes';
import { randomCpf, randomMobile, brDate, dayPlus } from '../lib/random';
import { Lot } from '../lib/lot';

/** Bloqueio de dia inteiro do colaborador na data dada (`POST /api/collaborators/{id}/blocks`). */
async function blockDay(lot: Lot, collaboratorId: string, date: string, description: string): Promise<void> {
  const res = await lot.api.post(`/api/collaborators/${collaboratorId}/blocks`, {
    data: { startDateTime: `${date}T12:00:00.000Z`, endDateTime: `${date}T21:00:00.000Z`, blockType: 'Vacation', isFullDay: true, description },
  });
  await assertOk(res, 'criar bloqueio (massa)');
}

/** A primeira quarta-feira a partir de `days` dias à frente. */
function wednesdayFrom(days: number): string {
  for (let d = days; ; d++) {
    const iso = dayPlus(d);
    if (new Date(`${iso}T12:00:00Z`).getUTCDay() === 3) return iso;
  }
}

export const teamSeeds: FlowSeed[] = [
  {
    flow: '3.1',
    summary: '3 colaboradores cadastrados e ativos (com um nível de remuneração), 3 habilidades no catálogo, 3 fichas de colaborador novo para digitar, 5 colaboradores próprios do fluxo (um para editar, um sem festa para inativar, um sem habilidades e sem Portal para o pedido de revisão, um com acesso ao Portal e um para o endereço localizado), o usuário Financeiro do lote e uma outra empresa com colaborador próprio.',
    run: async (lot) => {
      await noteCollaborators(lot, { for: [['CE-03'], [], []] });
      await noteSkills(lot);
      notePeopleSheets(lot, 'colaborador novo', 'novo.colab', undefined, { for: [['CF-01'], ['CE-07'], ['CE-01', 'CE-02']] });
      const labels = ['para editar', 'ativo e sem festa, para inativar', 'sem habilidades e sem Portal, para o pedido de revisão', 'com acesso ao Portal, para a tentativa de exclusão', 'confirme o endereço com "Localizar" antes do cenário'];
      (await ownCollaborators(lot, 'colab31', [{}, {}, {}, { portal: true }, {}])).forEach((c, i) =>
        lot.note(`Colaborador ${labels[i]}: ${c.name}`, `E-mail: ${c.email} · Celular: ${c.phone}${c.login ? ` · Portal: ${c.login.email} / ${c.login.password}` : ''}`, {
          for: [['CF-02'], ['CF-03'], ['CF-04'], ['CE-04'], ['CE-08']][i],
        }),
      );
      await noteRoleUsers(lot, { for: [[], [], ['CE-05']] });
      await noteOtherCompany(lot, 'collaborator', { for: ['CE-06'] });
    },
  },
  {
    flow: '3.2',
    summary: '3 colaboradores cadastrados, cada um com acesso ao Portal (login e senha), e, próprios do fluxo: 2 colaboradores sem bloqueio (férias e treinamento), 2 com acesso ao Portal e sem disponibilidade informada, um com bloqueio de dia inteiro na data de uma festa aceita sem ele, um com acesso ao Portal que só informou sábados e uma festa aceita numa quarta-feira sem ele, um com um bloqueio para remover; o usuário Financeiro do lote e uma outra empresa com colaborador próprio.',
    run: async (lot) => {
      await noteCollaborators(lot);
      await notePortalUsers(lot);
      const [vacation, training, pattern, override, blocked, saturday, removable] = await ownCollaborators(lot, 'colab32', [
        {}, {}, { portal: true }, { portal: true }, {}, { portal: true }, {},
      ]);
      lot.note(`Colaborador sem bloqueio (férias): ${vacation!.name}`, `E-mail: ${vacation!.email}`, { for: ['CF-01'] });
      lot.note(`Colaborador sem bloqueio (treinamento): ${training!.name}`, `E-mail: ${training!.email}`, { for: ['CF-02'] });
      lot.note(`Colaborador do Portal sem disponibilidade: ${pattern!.name}`, `Portal: ${pattern!.login!.email} / ${pattern!.login!.password}`, { for: ['CF-03'] });
      lot.note(`Colaborador do Portal sem disponibilidade: ${override!.name}`, `Portal: ${override!.login!.email} / ${override!.login!.password}`, { for: ['CF-04', 'CE-02'] });
      const [blockedParty] = await acceptedEventsAt(lot, [{ date: dayPlus(48) }]);
      await blockDay(lot, blocked!.id, blockedParty!.eventDate, 'Férias da massa');
      lot.note(`Colaborador bloqueado no dia de uma festa: ${blocked!.name}`, `bloqueio de dia inteiro em ${brDate(blockedParty!.eventDate)} · festa aceita nesse dia, sem ele na equipe: ${lot.frontUrl}/app/events/${blockedParty!.id}`, {
        for: ['CE-04', 'CE-03'],
      });
      const portal = await extraCompanyApi(saturday!.login!);
      try {
        await assertOk(
          await portal.put('/api/portal/availability/recurrences', { data: { recurrences: [{ dayOfWeek: 'Saturday', startTime: '08:00:00', endTime: '20:00:00' }] } }),
          'padrão semanal do colaborador (massa)',
        );
      } finally {
        await portal.dispose();
      }
      const [wednesday] = await acceptedEventsAt(lot, [{ date: wednesdayFrom(52), fixedDate: true }]);
      lot.note(`Colaborador que só informou sábados: ${saturday!.name}`, `Portal: ${saturday!.login!.email} / ${saturday!.login!.password} · festa aceita na quarta-feira ${brDate(wednesday!.eventDate)}, sem ele na equipe: ${lot.frontUrl}/app/events/${wednesday!.id}`, {
        for: ['CE-05'],
      });
      await blockDay(lot, removable!.id, dayPlus(80), 'Bloqueio lançado por engano');
      lot.note(`Colaborador com um bloqueio para remover: ${removable!.name}`, `bloqueio de dia inteiro em ${brDate(dayPlus(80))}`, { for: ['CE-07'] });
      await noteRoleUsers(lot, { for: [[], [], ['CE-03']] });
      await noteOtherCompany(lot, 'collaborator', { for: ['CE-06'] });
    },
  },
  {
    flow: '3.3',
    summary: '3 colaboradores cadastrados sem dados bancários, 3 chaves Pix fictícias (CPF, celular e e-mail) para digitar e, próprios do fluxo, 9 colaboradores: 2 com acesso ao Portal e sem chave Pix, 3 com chave "Informado", 2 com chave "Validado" (um deles com acesso ao Portal para trocar a chave), um com chave "Validado" para ver os dados e um sem acesso ao Portal e sem chave; o usuário Gestor do lote e uma outra empresa com colaborador próprio.',
    run: async (lot) => {
      await noteCollaborators(lot);
      lot.note('Ficha 1 para digitar (chave Pix CPF)', randomCpf(lot.rng), { for: ['CF-01'] });
      lot.note('Ficha 2 para digitar (chave Pix celular)', randomMobile(lot.rng), { for: ['CF-03'] });
      lot.note('Ficha 3 para digitar (chave Pix e-mail)', `pix.${lot.id}@massa.test`, { for: ['CE-02'] });
      const team = await ownCollaborators(lot, 'colab33', [
        { portal: true }, { portal: true }, { portal: true }, { portal: true }, { portal: true }, { portal: true }, { portal: true }, { portal: true }, {},
      ]);
      const states: Array<'none' | 'Informed' | 'Validated'> = ['none', 'none', 'Informed', 'Informed', 'Informed', 'Validated', 'Validated', 'Validated', 'none'];
      const labels = ['com Portal e sem chave', 'com Portal e sem chave', 'chave "Informado"', 'chave "Informado"', 'chave "Informado"', 'chave "Validado", com Portal', 'chave "Validado"', 'chave "Validado"', 'sem Portal e sem chave'];
      for (let i = 0; i < team.length; i++) {
        const c = team[i]!;
        const key = states[i] === 'none' ? '' : ` · chave CPF ${await setPixKey(lot, c.id, c.login!, c.name, states[i] === 'Validated')}`;
        const portal = c.login && [0, 1, 5].includes(i) ? ` · Portal: ${c.login.email} / ${c.login.password}` : '';
        lot.note(`Colaborador ${labels[i]}: ${c.name}`, `E-mail: ${c.email}${key}${portal}`, {
          for: [['CF-01'], ['CE-01', 'CE-02'], ['CF-02'], ['CE-07'], ['CE-04'], ['CF-03'], ['CF-04'], ['CE-05'], ['CE-03']][i],
        });
      }
      await noteRoleUsers(lot, { for: [[], ['CE-04'], []] });
      await noteOtherCompany(lot, 'collaborator', { for: ['CE-06'] });
    },
  },
  {
    flow: '3.4',
    summary: '3 habilidades no catálogo, cada uma já vinculada a um dos 3 colaboradores do lote, e, próprias do fluxo: 2 habilidades sem uso (inativar e excluir), "pintura facil" (usada por 1 colaborador) e "Pintura Artística" para mesclar, "Pintura Facial", e uma habilidade inativa que um colaborador já tem; o usuário Gestor do lote e uma outra empresa com habilidade própria.',
    run: async (lot) => {
      await noteSkills(lot, { for: [['CE-02'], [], []] });
      await noteCollaborators(lot);
      await skills(lot);
      const toggle = await apiFindOrCreateSkill(lot.api, `Contação de histórias ${lot.id}`);
      lot.note(`Habilidade sem uso (inativar e reativar): ${toggle.name}`, '0 colaborador(es) · 0 atividade(s)', { for: ['CF-02'] });
      const doomed = await apiFindOrCreateSkill(lot.api, `Escultura em balão ${lot.id}`);
      lot.note(`Habilidade sem uso (excluir): ${doomed.name}`, '0 colaborador(es) · 0 atividade(s)', { for: ['CF-03'] });
      const [painter, holder, other] = await ownCollaborators(lot, 'colab34', [{}, {}, {}]);
      const easy = await apiFindOrCreateSkill(lot.api, 'pintura facil');
      await apiAddCollaboratorSkill(lot.api, painter!.id, easy.id);
      await apiFindOrCreateSkill(lot.api, 'Pintura Artística');
      lot.note('Habilidades para mesclar: "pintura facil" e "Pintura Artística"', `"pintura facil" usada por ${painter!.name}`, { for: ['CF-04'] });
      await apiFindOrCreateSkill(lot.api, 'Pintura Facial');
      lot.note('Habilidade "Pintura Facial"', 'ativa, sem uso', { for: ['CE-01', 'CE-07'] });
      const inactive = await apiFindOrCreateSkill(lot.api, `Perna de pau ${lot.id}`);
      await apiAddCollaboratorSkill(lot.api, holder!.id, inactive.id);
      await assertOk(await lot.api.post(`/api/skills/${inactive.id}/deactivate`), 'inativar habilidade (massa)');
      lot.note(`Habilidade inativa: ${inactive.name}`, `${holder!.name} já a tem; ${other!.name} não a tem`, { for: ['CE-04'] });
      await noteRoleUsers(lot, { for: [[], ['CE-05'], []] });
      await noteOtherCompany(lot, 'skill', { for: ['CE-06'] });
    },
  },
  {
    flow: '3.5',
    summary: '3 colaboradores ativos com o gênero "Não informado", cada um com o endereço do cadastro anotado e acesso ao Portal, 3 fichas de colaborador novo para digitar e um usuário de cada perfil (Administrador, Gestor, Financeiro).',
    run: async (lot) => {
      await noteCollaborators(lot);
      (await collaborators(lot)).forEach((c, i) => lot.note(`Endereço do cadastro do colaborador ${i + 1}`, `${lot.frontUrl}/app/collaborators/${c.id}`));
      notePeopleSheets(lot, 'colaborador novo', 'novo.genero');
      await notePortalUsers(lot);
      await noteRoleUsers(lot);
    },
  },
];
