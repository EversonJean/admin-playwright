import { apiCreateCollaborator, apiCreatePackage } from '../../helpers/api-entities';
import { apiAssignCollaborator, apiConfirmCollaborator, apiCreateBudget, apiSendBudget } from '../../helpers/api-event-flow';
import { seedUserWithRoleDirect } from '../../helpers/db-helper';
import { apiConnectGoogleCalendar, apiListGooglePending, moveEvent, waitConnectionStatus, waitForGoogleEvent, waitForGoogleSyncIdle } from '../../helpers/external-calendar';
import { fakeGoogleCalendar } from '../../helpers/fake-providers';
import { assertOk, readJson } from '../../helpers/response';
import { setupAcceptedEvent } from '../../helpers/setup-flows';
import {
  acceptedEvents,
  companyAccounts,
  completedEvents,
  draftContracts,
  extraCompanyApi,
  noteEvents,
  operationalEvents,
  staffEvents,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { frontLink, Lot, LOT_PASSWORD, NoteFor, noter, NotesFor } from '../lib/lot';
import { noteCompany, noteOtherCompany, notePortalUsers, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomCnpj, randomMobile, randomPeople, VENUES } from '../lib/random';
import { formalizeManually, signedSeries } from './09-contracts';

/**
 * Etapa 288 (fluxo 8, CE-07) - festa com contrato assinado: arrastar para outro
 * dia é recusado pelo back e o card volta. Três festas aceitas, cada uma com o
 * contrato formalizado por aceite manual; o parâmetro "Mover só o horário de
 * festa com contrato assinado..." fica no padrão (ligado).
 */
async function noteSignedEvents(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  for (const [i, c] of (await draftContracts(lot)).entries()) {
    await formalizeManually(lot, c.contractId, 'massa 8');
    const res = await lot.api.get(`/api/events/${c.eventId}`);
    await assertOk(res, 'GET evento (massa 8)');
    const ev = await readJson<{ eventDate: string; startTime: string; endTime: string; location: string | null }>(res);
    note(
      `Festa assinada ${i + 1} (contrato formalizado)`,
      `${brDate(ev.eventDate)} · ${ev.startTime.slice(0, 5)} às ${ev.endTime.slice(0, 5)} · ${ev.location ?? 'sem local'} · identificador da festa: ${c.eventId}`,
    );
  }
}

/** Como a agenda externa da empresa própria fica no fim da carga. */
type CalendarState = 'none' | 'connected' | 'revoked' | 'revokedUnnoticed' | 'deleted' | 'restored';

const STATE_NOTE: Record<CalendarState, (google: string) => string> = {
  none: () => 'sem agenda externa conectada',
  connected: (g) => `agenda do Google conectada pelo Dono (conta ${g}), com as festas espelhadas`,
  revoked: (g) => `agenda do Google conectada (conta ${g}) e o acesso retirado na conta do Google depois; o chip fica vermelho em instantes`,
  revokedUnnoticed: (g) => `agenda do Google conectada (conta ${g}), com as festas espelhadas, e o acesso retirado na conta do Google depois do último envio, sem o sistema ter descoberto: a primeira sincronização descobre`,
  deleted: (g) => `agenda do Google conectada (conta ${g}) e a agenda "Recreativo — Eventos" apagada na conta do Google depois; o chip fica vermelho em instantes`,
  restored: (g) =>
    `agenda do Google conectada (conta ${g}); numa mudança de festa o Google respondeu que a agenda "Recreativo — Eventos" não existia, e a agenda já está de volta na conta: a central ainda a mostra como apagada`,
};

/**
 * Etapa 566 (fluxos 8.2 a 8.5) - empresa própria de um cenário de agenda
 * externa: conectar, desconectar, sincronizar (que só repete depois de 5 min) e
 * personalizar valem para a empresa inteira, então cada cenário que muda a
 * conexão ou os padrões ganha a sua. `events` festas aceitas futuras; `state`
 * como a agenda fica (conectada pelo simulador do Google na stack de e2e, com o
 * acesso retirado ou a agenda apagada depois e uma festa nova ou mudada para o
 * back descobrir; em `revokedUnnoticed`, sem mudança depois); `budget` um orçamento enviado; `roles` os
 * logins de Gerente e Financeiro; `admin` o de Administrador; `block` um bloqueio
 * de agenda; `packageAndPartner` uma festa com pacote e uma vendida via
 * parceiro. Uma anotação por empresa.
 */
async function noteCalendarCompany(
  lot: Lot,
  tag: string,
  label: string,
  opts: { state: CalendarState; events?: number; failures?: number; googleDown?: number | 'always'; handEdits?: boolean; budget?: boolean; roles?: boolean; admin?: boolean; block?: boolean; packageAndPartner?: boolean },
  noteFor?: NoteFor,
): Promise<void> {
  const [account] = await companyAccounts(lot, tag, 1, { confirmed: true, onboarded: true });
  const api = await extraCompanyApi(account!);
  try {
    const parts: string[] = [];
    // Etapa 566 - os logins nascem antes da conexão: o aviso de agenda desconectada vai a quem
    // gerencia no momento em que o back descobre o corte (8.2 CE-03).
    const logins: string[] = [];
    let rolePassword = '';
    if (opts.roles) {
      const manager = seedUserWithRoleDirect({ tenantId: account!.tenantId, role: 'Manager', emailPrefix: `gerente.${tag}.${lot.id}` });
      const financial = seedUserWithRoleDirect({ tenantId: account!.tenantId, role: 'Financial', emailPrefix: `financeiro.${tag}.${lot.id}` });
      logins.push(`Gerente: ${manager.email}`, `Financeiro: ${financial.email}`);
      rolePassword = manager.password;
    }
    if (opts.admin) {
      const admin = seedUserWithRoleDirect({ tenantId: account!.tenantId, role: 'Admin', emailPrefix: `administrador.${tag}.${lot.id}` });
      logins.push(`Administrador: ${admin.email}`);
      rolePassword = admin.password;
    }
    const venue = () => lot.rng.pick(VENUES);
    const festas: string[] = [];
    const eventIds: string[] = [];
    let base: { clientId: string; activityId: string } | null = null;
    for (let i = 0; i < (opts.events ?? 3); i++) {
      const date = dayPlus(20 + i * 7);
      const e = await setupAcceptedEvent(api, {
        ...(base ? { clientId: base.clientId, activityIds: [base.activityId] } : {}),
        budget: { eventDate: date, eventLocation: venue() },
      });
      base ??= { clientId: e.clienteId, activityId: e.atividadeId };
      festas.push(`${brDate(date)} (identificador ${e.eventId})`);
      eventIds.push(e.eventId);
    }
    parts.push(`festas aceitas: ${festas.join(', ')}`);
    if (opts.packageAndPartner) {
      const pkg = await apiCreatePackage(api, { name: `Pacote da agenda ${lot.id}`, activityIds: [base!.activityId] });
      const withPackage = await setupAcceptedEvent(api, { activityIds: [], budget: { eventDate: dayPlus(50), eventLocation: venue(), packageId: pkg.id } });
      // Etapa 566 (8.5 CF-03) - o back só inicia festa com equipe e líder (`Event.StartNoTeam`/`StartNoLeader`).
      const person = randomPeople(lot.rng, lot.id, 1, 'lider.agenda')[0]!;
      const leader = await apiCreateCollaborator(api, { name: person.name, email: person.email, phone: person.phone });
      await apiAssignCollaborator(api, withPackage.eventId, leader.id, { isLeader: true });
      await apiConfirmCollaborator(api, withPackage.eventId, leader.id);
      const salonName = `Buffet parceiro da agenda ${lot.id}`;
      const salonRes = await api.post('/api/clients', { data: { type: 'PJ', name: salonName, document: randomCnpj(lot.rng), phone: randomMobile(lot.rng), isPartner: true, partnerCategory: 'Buffet' } });
      await assertOk(salonRes, 'criar parceiro (massa 8.5)');
      const salon = await readJson<{ id: string }>(salonRes);
      const family = randomPeople(lot.rng, lot.id, 1, 'familia.agenda')[0]!.name;
      const viaPartner = await setupAcceptedEvent(api, {
        clientId: salon.id,
        activityIds: [base!.activityId],
        budget: { eventDate: dayPlus(57), eventLocation: venue(), partnerSale: { endCustomerName: family } },
      });
      parts.push(
        `festa com o pacote "${pkg.name}" em ${brDate(dayPlus(50))}, de cliente com e-mail, telefone e documento, com ${person.name} escalado como líder e confirmado (identificador ${withPackage.eventId})`,
        `festa vendida via parceiro "${salonName}" para ${family} em ${brDate(dayPlus(57))} (identificador ${viaPartner.eventId})`,
      );
    }
    if (opts.block) {
      const date = dayPlus(30);
      const res = await api.post('/api/events/operational', {
        data: { kind: 'ExternalCommitment', eventDate: date, startTime: '09:00', endTime: '12:00', location: 'Manutenção dos brinquedos', childrenCount: 10 },
      });
      await assertOk(res, 'criar bloqueio de agenda (massa 8.5)');
      parts.push(`bloqueio de agenda "Manutenção dos brinquedos" em ${brDate(date)}, 09:00 às 12:00`);
    }
    if (opts.budget) {
      const budget = await apiCreateBudget(api, { clientId: base!.clientId, activityIds: [base!.activityId], eventDate: dayPlus(64), eventLocation: venue() });
      const sent = await apiSendBudget(api, budget.id);
      parts.push(`orçamento enviado, pronto para aceitar, para ${brDate(dayPlus(64))}: ${frontLink(lot, sent.publicUrl)}`);
    }
    let google = '';
    if (opts.state !== 'none') {
      const connected = await apiConnectGoogleCalendar(api, LOT_PASSWORD, { email: `agenda.${tag}.${lot.id}@example.com` });
      google = connected.email;
      // Etapa 566 - a sincronização de depois da conexão gastaria a falha armada a seguir.
      await waitForGoogleSyncIdle(api, { description: `sincronização da conexão (massa ${tag})` });
      if (opts.failures) {
        // Etapa 566 - como o spec 8.4: o Google desta conta responde 500 e cada festa muda de
        // horário. O Outbox tenta 5 vezes (1, 5, 30 e 120 s entre elas, MessagingOptions); o
        // Google só volta depois da última, senão a 4ª tentativa acerta e a falha some.
        const failing = eventIds.slice(0, opts.failures);
        // Todas espelhadas antes da falha: a que ainda não foi criada no Google também falharia.
        for (const id of eventIds) await waitForGoogleEvent(connected.sub, id, (ev) => ev?.status === 'confirmed', { description: `festa ${id} espelhada (massa)` });
        await fakeGoogleCalendar.setFailure(connected.sub, '500');
        try {
          for (const id of failing) await moveEvent(api, id, 15);
          const deadline = Date.now() + 300_000;
          for (;;) {
            const failed = await apiListGooglePending(api, 'Failed');
            if (failing.every((id) => (failed.find((p) => p.eventId === id)?.attempts ?? 0) >= 5)) break;
            if (Date.now() > deadline) throw new Error('massa 8.4: as festas não chegaram às 5 tentativas com falha');
            await new Promise((r) => setTimeout(r, 2_000));
          }
        } finally {
          await fakeGoogleCalendar.clearFailure(connected.sub);
        }
        parts.push(`${failing.length} festas com falha no envio ao Google (horário mudado para as 15:00 com o Google fora do ar, todas as tentativas esgotadas): aparecem na aba "Com falha" da central de pendências`);
      }
      if (opts.handEdits) {
        // Etapa 566 (8.3 CF-01) - como o spec 8.3 E7: na agenda do Google, o evento da primeira
        // festa apagado à mão e um "Dentista" criado à mão, sem o marcador do sistema.
        const first = await waitForGoogleEvent(connected.sub, eventIds[0]!, (ev) => ev?.status === 'confirmed', { description: 'primeira festa espelhada (massa 8.3)' });
        await fakeGoogleCalendar.deleteEventByHand(connected.calendarId, first!.id);
        const date = dayPlus(12);
        await fakeGoogleCalendar.createEventByHand(connected.calendarId, {
          summary: 'Dentista',
          start: { dateTime: `${date}T15:00:00`, timeZone: 'America/Sao_Paulo' },
          end: { dateTime: `${date}T16:00:00`, timeZone: 'America/Sao_Paulo' },
        });
        parts.push(`na agenda do Google, o evento da festa de ${brDate(dayPlus(20))} foi apagado à mão e há um "Dentista" criado à mão em ${brDate(date)}, 15:00 às 16:00`);
      }
      if (opts.googleDown) {
        // Etapa 566 - o Google fica fora do ar só para a conta desta empresa (as outras seguem espelhando).
        // As festas espelhadas antes: a falha armada vale para o que o cenário faz depois.
        for (const id of eventIds) await waitForGoogleEvent(connected.sub, id, (ev) => ev?.status === 'confirmed', { description: `festa ${id} espelhada (massa)` });
        await waitForGoogleSyncIdle(api, { description: `sem sincronização ativa (massa ${tag})` });
        await fakeGoogleCalendar.setFailure(connected.sub, '500', opts.googleDown === 'always' ? undefined : opts.googleDown);
        parts.push(opts.googleDown === 'always' ? 'o Google desta conta fica fora do ar (responde erro) até a stack reiniciar' : `o Google desta conta responde erro nas próximas ${opts.googleDown} chamadas e depois volta`);
      }
      if (opts.state === 'revoked') await fakeGoogleCalendar.revokeAccount(connected.sub);
      if (opts.state === 'revokedUnnoticed') {
        // Etapa 457 (8.3 CE-05) - tudo espelhado e nenhuma mudança depois do corte: quem o descobre é o
        // "Sincronizar" do cenário, que termina em "Falhou". Com o Google só fora do ar ele não falha:
        // fica "Em andamento" enquanto o Outbox tenta de novo.
        for (const id of eventIds) await waitForGoogleEvent(connected.sub, id, (ev) => ev?.status === 'confirmed', { description: `festa ${id} espelhada (massa)` });
        await waitForGoogleSyncIdle(api, { description: `sem sincronização ativa (massa ${tag})` });
        await fakeGoogleCalendar.revokeAccount(connected.sub);
      }
      if (opts.state === 'deleted') await fakeGoogleCalendar.deleteCalendarByHand(connected.calendarId);
      if (opts.state === 'restored') {
        // Etapa 566 (8.4 CE-04) - como o calendarGoneAndDetect do spec 8.4 E12: o Google desta
        // conta responde "agenda não encontrada" na mudança de uma festa, o back marca a conexão
        // e a falha sai; a agenda nunca foi apagada no simulador, então ela "voltou".
        for (const id of eventIds) await waitForGoogleEvent(connected.sub, id, (ev) => ev?.status === 'confirmed', { description: `festa ${id} espelhada (massa)` });
        await waitForGoogleSyncIdle(api, { description: `sem sincronização ativa (massa ${tag})` });
        await fakeGoogleCalendar.setFailure(connected.sub, '404calendar');
        try {
          await moveEvent(api, eventIds[0]!, 16);
          await waitConnectionStatus(api, 'CalendarNotFound');
        } finally {
          await fakeGoogleCalendar.clearFailure(connected.sub);
        }
        parts.push(`a festa de ${brDate(dayPlus(20))} teve o horário mudado para as 16:00 com a agenda dada como não encontrada`);
      }
      if (opts.state === 'revoked' || opts.state === 'deleted') {
        // Uma mudança depois de cortar o acesso: é no envio dela que o back descobre o corte.
        const late = await setupAcceptedEvent(api, { clientId: base!.clientId, activityIds: [base!.activityId], budget: { eventDate: dayPlus(71), eventLocation: venue() } });
        await moveEvent(api, late.eventId, 15);
        parts.push(`festa criada depois do corte, em ${brDate(dayPlus(71))} (identificador ${late.eventId})`);
      }
    }
    if (logins.length) parts.push(`${logins.join(' · ')} (senha ${rolePassword})`);
    lot.note(
      `${label}: ${account!.name}`,
      `Login do dono: ${account!.email} · Senha: ${account!.password} · ${STATE_NOTE[opts.state](google)} · ${parts.join(' · ')}`,
      noteFor,
    );
  } finally {
    await api.dispose();
  }
}

export const calendarSeeds: FlowSeed[] = [
  {
    flow: '8',
    summary: '5 festas aceitas e 3 compromissos operacionais espalhados pelas próximas semanas (uma das festas com equipe escalada, uma para arrastar e uma para a falha de rede), 3 festas concluídas, 3 festas com contrato formalizado, 1 série de 4 ocorrências com contrato-mestre formalizado, os logins de Administrador, Gestor, Financeiro e do Portal e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      const events = await acceptedEvents(lot, 15, 5);
      const team = await staffEvents(lot, [events[1]!]);
      noteEvents(lot, 'aceita', events, (_e, i) => (i === 1 ? `equipe: ${team[0]}` : i === 3 ? 'para arrastar' : i === 4 ? 'para a falha de rede' : ''), {
        for: [['CF-01', 'CF-02', 'CF-03'], ['CF-01', 'CF-03'], ['CF-01', 'CF-03'], ['CF-04'], ['CE-01']],
      });
      const blocks = await operationalEvents(lot);
      lot.note('Compromisso 1', `${blocks[0]!.location} · ${brDate(blocks[0]!.eventDate)} · 09:00 às 12:00`, { for: ['CF-01', 'CF-03'] });
      lot.note('Compromisso 2', `${blocks[1]!.location} · ${brDate(blocks[1]!.eventDate)} · 09:00 às 12:00`, { for: ['CF-01', 'CF-03'] });
      lot.note('Compromisso 3', `${blocks[2]!.location} · ${brDate(blocks[2]!.eventDate)} · 09:00 às 12:00`, { for: ['CF-01', 'CF-03'] });
      noteEvents(lot, 'concluída', await completedEvents(lot, 25), undefined, { for: [['CE-04'], [], []] });
      await noteSignedEvents(lot, { for: [['CE-07'], [], []] });
      const series = await signedSeries(lot, 90);
      lot.note(
        'Série com contrato-mestre formalizado',
        `4 ocorrências semanais a partir de ${brDate(series.anchor)}, das 14:00 às 17:00; o CE-08 usa a mesma série do CF-05 · identificador da primeira festa: ${series.eventId}`,
        { for: ['CF-05', 'CE-08'] },
      );
      await noteRoleUsers(lot, { for: [[], [], ['CE-02']] });
      await notePortalUsers(lot, { for: [['CE-03'], [], []] });
      noteCompany(lot, { for: ['CE-05'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-06'] });
    },
  },
  {
    flow: '8.2',
    summary: '6 empresas próprias, cada uma com 3 festas aceitas futuras: uma sem agenda externa, com os logins de Gerente e Financeiro; três com a agenda do Google conectada (uma com um orçamento enviado e os logins de Gerente e Financeiro; uma com o Google da conta respondendo erro nas 3 chamadas seguintes); uma conectada e com o acesso retirado na conta do Google, com uma 4ª festa, a "festa criada depois do corte", e os logins de Gerente, Financeiro e Administrador; e uma sem agenda, com um orçamento enviado.',
    run: async (lot) => {
      // Etapa 566 - o CF-01, o CE-04 e o CE-05 (janela do Google) são "Prepare à mão": sem `googleClientId`
      // no front da stack de e2e, o item "Google Agenda" de "Vincular agenda" vem desabilitado.
      await noteCalendarCompany(lot, 'ag82a', 'Empresa sem agenda (Gerente e Financeiro)', { state: 'none', roles: true }, { for: ['CE-01'] });
      await noteCalendarCompany(lot, 'ag82f', 'Empresa conectada (Gerente e Financeiro)', { state: 'connected', budget: true, roles: true }, { for: ['CF-02', 'CF-03', 'CE-01'] });
      await noteCalendarCompany(lot, 'ag82b', 'Empresa para desconectar', { state: 'connected' }, { for: ['CF-04'] });
      await noteCalendarCompany(lot, 'ag82c', 'Empresa conectada (Google fora do ar)', { state: 'connected', googleDown: 3 }, { for: ['CE-02', 'CE-06'] });
      await noteCalendarCompany(lot, 'ag82d', 'Empresa com o acesso retirado', { state: 'revoked', roles: true, admin: true }, { for: ['CE-03'] });
      await noteCalendarCompany(lot, 'ag82e', 'Segunda empresa (orçamento para aceitar)', { state: 'none', budget: true }, { for: ['CE-06'] });
    },
  },
  {
    flow: '8.3',
    summary: '6 empresas próprias, cada uma com 3 festas aceitas futuras e a agenda do Google conectada e espelhada, uma por cenário de sincronização: uma com um evento apagado e um "Dentista" criado à mão na agenda do Google; uma com os logins de Gerente e Financeiro e o Google da conta fora do ar; uma com o Google da conta respondendo erro nas 3 chamadas seguintes; uma com 2 festas com falha no envio e o Google da conta respondendo erro nas 2 chamadas seguintes; uma com o acesso retirado na conta do Google depois do último envio, sem o sistema ter descoberto; e uma sem nada a mais, para comparar.',
    run: async (lot) => {
      await noteCalendarCompany(lot, 'ag83a', 'Empresa para sincronizar', { state: 'connected', handEdits: true }, { for: ['CF-01'] });
      // Etapa 566 - o CF-02 (reconciliação diária) é "Prepare à mão": a stack de e2e desliga o worker
      // de reconciliação (ReconcileWorkerEnabled: false) e a linha do dia seguinte nunca apareceria.
      // Etapa 566 - com o Google respondendo, a sincronização de 3 festas termina em segundos e o
      // "Cancelar" do CF-03 não chega a aparecer; com o Google fora, como o spec 8.3 E20, ela fica
      // "Em andamento" enquanto o Outbox tenta de novo.
      await noteCalendarCompany(lot, 'ag83c', 'Empresa com Gerente e Financeiro', { state: 'connected', roles: true, googleDown: 'always' }, { for: ['CF-03', 'CE-04'] });
      // Etapa 566 - pelo mesmo motivo, o Google responde erro nas 3 chamadas seguintes: a sincronização
      // do CE-01 fica "Em andamento" enquanto o Outbox tenta de novo (1, 5 e 30 s) e depois termina,
      // para o CE-02 pedir de novo dentro dos 5 minutos.
      await noteCalendarCompany(lot, 'ag83d', 'Empresa das duas abas', { state: 'connected', googleDown: 3 }, { for: ['CE-01', 'CE-02'] });
      await noteCalendarCompany(lot, 'ag83e', 'Empresa da sincronização com falhas', { state: 'connected', failures: 2, googleDown: 2 }, { for: ['CE-03', 'CE-06'] });
      await noteCalendarCompany(lot, 'ag83f', 'Empresa da sincronização que falha', { state: 'revokedUnnoticed' }, { for: ['CE-05'] });
      await noteCalendarCompany(lot, 'ag83g', 'Segunda empresa conectada', { state: 'connected' }, { for: ['CE-06'] });
    },
  },
  {
    flow: '8.4',
    summary: '6 empresas próprias com festas aceitas futuras e a agenda do Google conectada: duas com festas que falharam no envio ao Google (uma com 5 festas, 4 com falha; outra com 2 com falha e o Google da conta respondendo erro nas 2 chamadas seguintes), uma com o acesso retirado na conta do Google e uma festa criada depois, uma com a agenda apagada na conta do Google e os logins de Gerente, Financeiro e Administrador, uma com a agenda dada como não encontrada numa mudança de festa e já de volta na conta e uma com 2 festas com falha e os logins de Gerente e Financeiro para comparar as centrais; a empresa do lote fica sem agenda externa.',
    run: async (lot) => {
      await noteCalendarCompany(lot, 'ag84a', 'Empresa para reenviar as falhas', { state: 'connected', events: 5, failures: 4 }, { for: ['CF-01'] });
      await noteCalendarCompany(lot, 'ag84b', 'Empresa das quatro portas', { state: 'connected', failures: 2, googleDown: 2 }, { for: ['CF-02'] });
      // Etapa 566 - o CF-03 e o CF-04 (Reconectar) são "Prepare à mão": sem `googleClientId` no front da
      // stack de e2e, o clique responde "A integração com o Google Agenda não está configurada neste ambiente."
      await noteCalendarCompany(lot, 'ag84e', 'Empresa com o acesso retirado', { state: 'revoked' }, { for: ['CE-01'] });
      await noteCalendarCompany(lot, 'ag84f', 'Empresa com a agenda apagada', { state: 'deleted', roles: true, admin: true }, { for: ['CE-02', 'CE-03'] });
      await noteCalendarCompany(lot, 'ag84g', 'Empresa da agenda restaurada', { state: 'restored' }, { for: ['CE-04'] });
      await noteCalendarCompany(lot, 'ag84h', 'Segunda empresa para comparar', { state: 'connected', events: 2, failures: 2, roles: true }, { for: ['CE-05', 'CE-03'] });
      noteCompany(lot, { for: ['CE-06'] });
    },
  },
  {
    flow: '8.5',
    summary: '5 empresas próprias, cada uma com 3 festas aceitas futuras e a agenda do Google conectada e espelhada: uma para a cor das festas, uma com um bloqueio de agenda, uma com uma festa com pacote, com um líder escalado e confirmado, e uma vendida via parceiro, uma com os logins de Gerente e Financeiro e uma para desmarcar todos os tipos; e a outra empresa da massa, com uma festa.',
    run: async (lot) => {
      await noteCalendarCompany(lot, 'ag85a', 'Empresa para a cor das festas', { state: 'connected' }, { for: ['CF-01'] });
      await noteCalendarCompany(lot, 'ag85b', 'Empresa com bloqueio de agenda', { state: 'connected', block: true }, { for: ['CF-02', 'CE-05'] });
      await noteCalendarCompany(lot, 'ag85c', 'Empresa com pacote e parceiro', { state: 'connected', packageAndPartner: true }, { for: ['CF-03'] });
      await noteCalendarCompany(lot, 'ag85d', 'Empresa com Gerente e Financeiro', { state: 'connected', roles: true }, { for: ['CF-04', 'CE-01', 'CE-03'] });
      await noteCalendarCompany(lot, 'ag85e', 'Empresa para desmarcar os tipos', { state: 'connected' }, { for: ['CE-02'] });
      await noteOtherCompany(lot, 'event', { for: ['CE-04'] });
    },
  },
];
