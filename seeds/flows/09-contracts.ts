import { createHash } from 'crypto';
import { unlinkSync } from 'fs';
import { APIRequestContext } from '@playwright/test';
import { apiCreateEventCategory, apiSetSettingParameter, apiCreateClient, apiSetAiFeature } from '../../helpers/api-entities';
import {
  apiCreateBudget,
  apiCreatePaymentPlan,
  apiGetPaymentPlan,
  apiGetPaymentSummary,
  apiRegisterPayment,
  apiSendBudget,
  apiAssignCollaborator,
} from '../../helpers/api-event-flow';
import {
  disableFeatureFlagDirect,
  execSql,
  setEventLocationDirect,
  enableFeatureFlagDirect,
  expireAddendumLinkDirect,
  seedUserWithRoleDirect,
} from '../../helpers/db-helper';
import { assertOk, readJson, unwrapList } from '../../helpers/response';
import { apiCreateActiveContractTemplate, loginAsRole, setupAcceptedEvent, setupDraftContract } from '../../helpers/setup-flows';
import { docxBytes, pdfBytes, pngBytes } from '../../helpers/binary-files';
import { apiCancelEvent } from '../../helpers/event-history';
import { fakeOpenAi } from '../../helpers/fake-providers';
import { storedDocumentFile } from '../../helpers/local-storage';
import { apiChangeTenantPlanBySuperAdmin } from '../../helpers/platform-panel';
import { tenantDayPlus } from '../../helpers/rain-plan';
import {
  acceptedEvents,
  activities,
  clauses,
  clients,
  collaborators,
  contractTemplates,
  draftContracts,
  feature,
  noteEvents,
  packages,
  roleUsers,
  contractTemplateName,
  extraCompanyApi,
  noteOwnCompany,
  ownCompany,
  otherCompanyScreens,
  ownClauses,
  ownCollaborators,
  ownContractTemplates,
  RECORDS_PER_FLOW,
  SeededAccount,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot, openLot, frontLink, lotFile, NoteFor, noter, NotesFor } from '../lib/lot';
import { noteCollaborators, noteNamed, notePartners, noteCompany, noteOtherCompany, notePortalUsers, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, VENUES, Person, randomCnpj, randomMobile, randomPeople } from '../lib/random';
import { createClientRequest } from './06-events';

async function noteDraftContracts(lot: Lot, opts?: NotesFor, count = RECORDS_PER_FLOW): Promise<void> {
  const note = noter(lot, opts);
  (await draftContractsN(lot, count)).forEach((c, i) =>
    note(`Contrato ${i + 1} (rascunho)`, `gerado para uma festa aceita própria; abra pela aba Contrato da festa · identificador da festa: ${c.eventId}`),
  );
}

const LEGACY_LOCATIONS = ['Salão Arco-Íris', 'Chácara Boa Vista', 'Espaço Pé de Moleque'];

/** Contrato formalizado por aceite manual (massas do 8, 9.7, 9.8, 9.9, 9.12 e 9.13). */
export async function formalizeManually(lot: Lot, contractId: string, label: string, api: APIRequestContext = lot.api): Promise<void> {
  await assertOk(
    await api.post(`/api/contracts/${contractId}/formalize-manual`, {
      data: {
        signerName: 'Cliente da massa',
        channel: 'presencial',
        reason: 'Aceite registrado pela massa de teste',
        evidenceText: null,
        signerPhone: null,
        signerEmail: null,
      },
    }),
    `POST formalize-manual (${label})`,
  );
}

/**
 * Etapa 285 (fluxo 9.12) - aditivo antigo aberto com o evento já alterado. Na
 * vida real ele nasce da propagação de série sobre um contrato-mestre
 * formalizado; a massa encurta o caminho: contrato formalizado por aceite
 * manual, aditivo de local em rascunho pela API e a marca do legado por SQL
 * (`EffectsStatus = AppliedBeforeFormalization`, `ChangeSet` nulo), o mesmo
 * estado que a migration `Etapa285_AddendumChangeSet` deu aos antigos. O local
 * da festa NÃO muda (a propagação teria mudado): o roteiro só confere a lista, o
 * selo e o cancelamento.
 */
async function noteLegacyPendingAddendums(lot: Lot, opts?: NotesFor, count = RECORDS_PER_FLOW): Promise<void> {
  const note = noter(lot, opts);
  const contracts = await draftContractsN(lot, count);
  for (const [i, c] of contracts.entries()) {
    await formalizeManually(lot, c.contractId, 'massa 9.12');
    const location = LEGACY_LOCATIONS[i % LEGACY_LOCATIONS.length]!;
    // Etapa 287 - o local se propõe pela festa (`contract-changes`); o caminho do
    // contrato recusa com `Addendums.ScopeViaEvent`.
    const created = await lot.api.post(`/api/events/${c.eventId}/contract-changes`, {
      data: { reason: `Propagação da série: festa mudou para ${location}`, change: { location } },
    });
    await assertOk(created, 'POST contract-changes (massa 9.12)');
    const addendum = await readJson<{ addendumId: string; addendumNumber: number }>(created);
    execSql(
      `UPDATE "ContractAddendums" SET "EffectsStatus" = 'AppliedBeforeFormalization', "ChangeSet" = NULL WHERE "Id" = '${addendum.addendumId}'`,
    );
    note(
      `Aditivo antigo ${i + 1} (rascunho, evento já alterado)`,
      `aditivo #${addendum.addendumNumber} do contrato formalizado de uma festa aceita própria; já mudou no evento: "Local do evento" (${location}) · identificador da festa: ${c.eventId}`,
    );
  }
}

/**
 * Etapa 286 (fluxo 9.7) - aditivo de cláusulas. Três contratos formalizados,
 * cada um com a cláusula do modelo vigente; três cláusulas ativas na biblioteca
 * para incluir ou substituir; e uma cláusula sem versão ativa, para a recusa da
 * escolha na biblioteca.
 */
async function noteClauseAddendumContracts(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  const contracts = await draftContractsN(lot, 4);
  for (const [i, c] of contracts.entries()) {
    await formalizeManually(lot, c.contractId, 'massa 9.7');
    note(
      `Contrato ${i + 1} (formalizado)`,
      `uma cláusula vigente, a do modelo; abra pela aba Contrato da festa, "Cláusulas vigentes" e "Criar aditivo" · identificador da festa: ${c.eventId}`,
    );
  }
  const library = await clauses(lot);
  noteNamed(lot, 'Cláusula da biblioteca', library, () => 'com versão ativa; para incluir ou substituir', note.take(library.length));
  const inactiveTitle = `Cláusula sem versão ativa ${lot.id}`;
  const inactiveBody = 'Cláusula da massa de teste ainda sem versão ativa.';
  await assertOk(
    await lot.api.post('/api/clauses', {
      // `applicableTo` é flags e o DTO recebe o número (1 = pessoa física)
      data: { title: inactiveTitle, category: 'Geral', applicableTo: 1, isRequired: false, suggestedOrder: 99, bodyHtml: `<p>${inactiveBody}</p>`, bodyPlain: inactiveBody },
    }),
    'criar cláusula sem versão ativa (massa 9.7)',
  );
  note('Cláusula da biblioteca sem versão ativa', `"${inactiveTitle}": aparece na busca com "sem versão ativa" e é recusada na escolha`);
}

const money = (value: number) => `R$ ${value.toFixed(2).replace('.', ',')}`;

const PLAN_STATES = {
  depositPaid: 'sinal pago, 2 parcelas em aberto',
  allOpen: 'as 3 parcelas em aberto',
  allPaid: 'as 3 parcelas pagas',
} as const;

/**
 * Plano de pagamento em 3 parcelas (vencem em 3, 7 e 10 dias) com as pagas por
 * Pix conforme o estado; devolve a descrição para o arquivo do lote (massas do
 * 9.4, 9.8 e 9.13).
 */
async function planInThree(lot: Lot, eventId: string, state: keyof typeof PLAN_STATES, api: APIRequestContext = lot.api): Promise<string> {
  const total = (await apiGetPaymentSummary(api, eventId)).eventTotal;
  const part = Math.floor((total / 3) * 100) / 100;
  const last = Math.round((total - part * 2) * 100) / 100;
  const plan = await apiCreatePaymentPlan(api, eventId, [
    { order: 1, label: 'Sinal', expectedAmount: part, dueDate: dayPlus(3) },
    { order: 2, label: 'Segunda parcela', expectedAmount: part, dueDate: dayPlus(7) },
    { order: 3, label: 'Quitação', expectedAmount: last, dueDate: dayPlus(10) },
  ]);
  const toPay = state === 'depositPaid' ? plan.installments.slice(0, 1) : state === 'allPaid' ? plan.installments : [];
  for (const inst of toPay) {
    await apiRegisterPayment(api, eventId, { amount: inst.expectedAmount, method: 'Pix', installmentId: inst.id });
  }
  return `total ${money(total)} em 3 parcelas (vencem em 3, 7 e 10 dias), ${PLAN_STATES[state]}`;
}

/**
 * Etapa 288 (fluxo 9.4) - com os efeitos do aditivo, o CF-02 vê as parcelas
 * mudarem: os 3 contratos em rascunho ganham o plano em 3 parcelas com o sinal
 * pago (antes da formalização, que fica com quem testa, pelo roteiro 9.3).
 */
async function noteDraftContractsWithPlan(lot: Lot, opts?: NotesFor, count = RECORDS_PER_FLOW): Promise<void> {
  const note = noter(lot, opts);
  for (const [i, c] of (await draftContractsN(lot, count)).entries()) {
    const detail = await planInThree(lot, c.eventId, 'depositPaid');
    await formalizeManually(lot, c.contractId, 'massa 9.4');
    note(`Contrato ${i + 1} (formalizado)`, `gerado para uma festa aceita própria, ${detail}, formalizado por aceite manual e sem aditivo; abra pela aba Contrato da festa · identificador da festa: ${c.eventId}`);
  }
}

/**
 * `count` contratos em rascunho, cada um numa festa aceita própria: os 3 do
 * `draftContracts` e, além deles, novos pelo `setupDraftContract` (Etapa 566:
 * um registro por cenário que consome o contrato).
 */
async function draftContractsN(lot: Lot, count: number): Promise<Array<{ contractId: string; eventId: string }>> {
  const out = (await draftContracts(lot)).slice(0, count);
  if (out.length < count) await feature(lot, 'feature_digital_signature');
  while (out.length < count) out.push(await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id)));
  return out;
}

/**
 * Contrato numa festa aceita nova da empresa de `api`, com modelo e cláusula
 * ativos, sem ligar o add-on de assinatura digital (o `setupDraftContract` o
 * liga); `formalize` o formaliza por aceite manual (Etapa 566, empresas próprias).
 */
async function contractIn(lot: Lot, api: APIRequestContext, formalize: boolean, templateName: string): Promise<{ contractId: string; eventId: string }> {
  const { eventId } = await setupAcceptedEvent(api, { budget: { eventDate: dayPlus(40), eventLocation: lot.rng.pick(VENUES) } });
  const templateId = await apiCreateActiveContractTemplate(api, { name: templateName });
  const res = await api.post('/api/contracts', { data: { eventId, templateId } });
  await assertOk(res, 'POST /api/contracts (massa)');
  const { id } = await readJson<{ id: string }>(res);
  if (formalize) await formalizeManually(lot, id, 'massa, empresa própria', api);
  return { contractId: id, eventId };
}

/**
 * Etapa 566 - a outra empresa da massa (`otherCompanyScreens`) com uma
 * cláusula, um modelo de contrato e um contrato com parceiro de nome conhecido,
 * para os cenários de isolamento do 9.1, do 9.2 e do 9.5. Uma vez por lote.
 */
function otherCompanyContracts(lot: Lot): Promise<{ login: string; clause: string; template: string; partner: string }> {
  return lot.once('otherCompanyContracts', async () => {
    const { company } = await otherCompanyScreens(lot);
    const api = await extraCompanyApi(company);
    try {
      const [clause] = await ownClauses(lot, 'da outra empresa', 1, api);
      const [template] = await ownContractTemplates(lot, 'da outra empresa', 1, api);
      const partner = `Buffet da outra empresa ${lot.id}`;
      const partnerRes = await api.post('/api/clients', { data: { type: 'PJ', name: partner, document: randomCnpj(lot.rng), phone: randomMobile(lot.rng), isPartner: true, partnerCategory: 'Buffet' } });
      await assertOk(partnerRes, 'criar parceiro da outra empresa');
      const { id: partnerId } = await readJson<{ id: string }>(partnerRes);
      await assertOk(
        await api.post('/api/partner-contracts', {
          data: {
            partnerId, type: 'FixedMonthly', startDate: dayPlus(0), endDate: null, autoRenew: false, exclusivity: false, fixedValue: 1500,
            commissionPercentage: null, minimumTeamSize: null, coveredLocations: null, operatingDaysHours: null, notes: null,
          },
        }),
        'criar contrato com parceiro da outra empresa',
      );
      return { login: `Login do dono: ${company.email} · Senha: ${company.password}`, clause: clause!.name, template: template!.name, partner };
    } finally {
      await api.dispose();
    }
  });
}

/**
 * Etapa 287 (fluxo 9.8) - aditivo de escopo, preço e pagamento, proposto pela
 * festa. Quatro contratos formalizados por aceite manual: três com plano de
 * pagamento em 3 parcelas (a 1 com o sinal pago, a 2 toda em aberto, a 3 toda
 * paga) e um sem plano; três pacotes no catálogo para a troca. O teto de crédito
 * da empresa do lote fica no padrão (sem limite): o CE-04 o liga na "Empresa para
 * o limite de crédito", própria. As festas 5 e 6 servem ao CF-03 e ao CF-05.
 */
async function noteScopeAddendumContracts(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  await feature(lot, 'feature_digital_signature');
  const contracts = [...(await draftContracts(lot)), await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id))];
  const states: Array<keyof typeof PLAN_STATES> = ['depositPaid', 'allOpen', 'allPaid'];
  for (const [i, c] of contracts.entries()) {
    const state = states[i];
    const detail = state ? await planInThree(lot, c.eventId, state) : 'sem plano de pagamento';
    await formalizeManually(lot, c.contractId, 'massa 9.8');
    note(
      `Festa ${i + 1} (contrato formalizado)`,
      `${detail}; abra pela aba Contrato da festa e "Criar aditivo" · identificador da festa: ${c.eventId}`,
    );
  }
  const catalog = await packages(lot);
  noteNamed(lot, 'Pacote', catalog, () => 'ativo no catálogo; para a troca de pacote em "Pacote da festa"', note.take(catalog.length));

  // Etapa 566 - um registro por cenário que consome a festa.
  const extra: Array<Awaited<ReturnType<typeof setupDraftContract>>> = [];
  for (let i = 0; i < 4; i++) extra.push(await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id)));
  const [c5, c6, c7, c8] = extra;
  note('Festa 5 (contrato formalizado)', `${await planInThree(lot, c5!.eventId, 'depositPaid')}; para o crédito, sem aditivo aberto · identificador da festa: ${c5!.eventId}`);
  await formalizeManually(lot, c5!.contractId, 'massa 9.8');
  const [helper] = await ownCollaborators(lot, 'esc98', [{}]);
  await apiAssignCollaborator(lot.api, c6!.eventId, helper!.id, { isLeader: true });
  const [busy] = await acceptedEvents(lot, 85, 1);
  await apiAssignCollaborator(lot.api, busy!.id, helper!.id, { isLeader: true });
  const plan6 = await planInThree(lot, c6!.eventId, 'allOpen');
  await formalizeManually(lot, c6!.contractId, 'massa 9.8');
  note(
    'Festa 6 (contrato formalizado, equipe escalada)',
    `${plan6}; ${helper!.name} escalado nela e também na festa de ${brDate(busy!.eventDate)}: mude a data para esse dia · identificador da festa: ${c6!.eventId}`,
  );
  note('Festa 7 (contrato em rascunho)', `contrato ainda não formalizado · identificador da festa: ${c7!.eventId}`);
  await formalizeManually(lot, c8!.contractId, 'massa 9.8');
  await apiCancelEvent(lot.api, c8!.eventId, 'Cliente desistiu (massa 9.8)');
  note('Festa 8 (contrato formalizado, festa cancelada)', `a festa foi cancelada depois de formalizado o contrato · identificador da festa: ${c8!.eventId}`);
}

const MOVED_LOCATIONS = ['Salão Arco-Íris', 'Chácara Boa Vista'];

/**
 * Etapa 288 (fluxo 9.13) - efeitos do aditivo formalizado na festa. Três festas
 * com contrato formalizado por aceite manual e plano em 3 parcelas (sinal pago),
 * cada uma com um aditivo em rascunho proposto pela festa e pronto para
 * formalizar (a formalização é o passo que o roteiro testa): 1, data nova; 2,
 * acréscimo de R$ 200 distribuído nas parcelas em aberto; 3, local novo, e
 * depois o local da festa trocado por SQL, para o "antes" do aditivo não bater
 * mais (CE-01). Com o contrato assinado a tela não muda o local da festa; a
 * massa encurta o caminho, como a do 9.12.
 */
async function noteAddendumEffects(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  const contracts = await draftContracts(lot);
  for (const [i, c] of contracts.entries()) {
    const plan = await planInThree(lot, c.eventId, 'depositPaid');
    await formalizeManually(lot, c.contractId, 'massa 9.13');
    const newDate = dayPlus(120 + i);
    const change =
      i === 0
        ? { eventDate: newDate }
        : i === 1
          ? { manualAdjustment: 200, manualAdjustmentDescription: 'Hora extra combinada', payment: { mode: 'DistributeOverOpen' } }
          : { location: MOVED_LOCATIONS[0] };
    const created = await lot.api.post(`/api/events/${c.eventId}/contract-changes`, {
      data: { reason: 'Pedido do cliente (massa 9.13)', change },
    });
    await assertOk(created, 'POST contract-changes (massa 9.13)');
    const addendum = await readJson<{ addendumNumber: number }>(created);
    let what =
      i === 0
        ? `data nova ${brDate(newDate)}`
        : i === 1
          ? 'acréscimo de R$ 200,00 ("Hora extra combinada") distribuído nas parcelas em aberto'
          : `local novo "${MOVED_LOCATIONS[0]}"`;
    if (i === 2) {
      setEventLocationDirect(c.eventId, MOVED_LOCATIONS[1]);
      what += `; a festa já está em "${MOVED_LOCATIONS[1]}" (mudou depois da proposta): formalizar dá "Falhou"`;
    }
    note(
      `Festa ${i + 1} (contrato formalizado, aditivo #${addendum.addendumNumber} em rascunho)`,
      `${plan}; aditivo com ${what}; abra pela aba Contrato da festa · identificador da festa: ${c.eventId}`,
    );
  }
}

/**
 * Etapa 290 (fluxo 9.10) - aceite do aditivo pelo link. Três festas com
 * contrato formalizado e plano em 3 parcelas (sinal pago), cada uma com um
 * aditivo proposto pelo Dono pela festa (não precisa de aprovação), com o PDF
 * gerado e o link de aceite já gerado: 1, data nova (para aceitar, CF-01); 2,
 * acréscimo de R$ 150 nas parcelas em aberto (para recusar, CF-02); 3, local
 * novo (para corrigir e ver o link antigo deixar de abrir, CE-03, e para a
 * página aberta durante a correção ficou numa empresa própria, CE-05). O token em claro só existe na URL
 * que o `POST public-link` devolve: a massa a grava no arquivo do lote, como o
 * link do orçamento. Mais uma festa com aditivo proposto por um Gestor, em
 * rascunho e precisando de aprovação, sem link (CE-01), e uma com o link vencido (CE-04).
 */
async function noteAddendumPublicLinks(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  const contracts = await draftContracts(lot);
  for (const [i, c] of contracts.entries()) {
    const plan = await planInThree(lot, c.eventId, 'depositPaid');
    await formalizeManually(lot, c.contractId, 'massa 9.10');
    const newDate = dayPlus(140 + i);
    const change =
      i === 0
        ? { eventDate: newDate }
        : i === 1
          ? { manualAdjustment: 150, manualAdjustmentDescription: 'Monitor extra', payment: { mode: 'DistributeOverOpen' } }
          : { location: MOVED_LOCATIONS[1] };
    const { addendum, link } = await sendAddendumByLink(lot.api, c.eventId, change);
    const what =
      i === 0
        ? `data nova ${brDate(newDate)}; para aceitar`
        : i === 1
          ? 'acréscimo de R$ 150,00 ("Monitor extra") nas parcelas em aberto; para recusar'
          : `local novo "${MOVED_LOCATIONS[1]}"; para corrigir e ver o link antigo deixar de abrir`;
    note(
      `Festa ${i + 1} (aditivo #${addendum.addendumNumber} enviado pelo link)`,
      `${plan}; aditivo com ${what} · link do cliente: ${frontLink(lot, link.url)} · identificador da festa: ${c.eventId}`,
    );
  }

  // Aditivo proposto por um Gestor: nasce em rascunho e precisa da aprovação interna antes do link.
  await feature(lot, 'feature_digital_signature');
  const pending = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
  await formalizeManually(lot, pending.contractId, 'massa 9.10');
  const manager = await loginAsRole(lot.company.tenantId, 'Manager');
  try {
    const proposed = await manager.api.post(`/api/events/${pending.eventId}/contract-changes`, {
      data: { reason: 'O cliente pediu outro local (massa 9.10)', change: { location: MOVED_LOCATIONS[0] } },
    });
    await assertOk(proposed, 'POST contract-changes do Gestor (massa 9.10)');
    const addendum = await readJson<{ addendumNumber: number }>(proposed);
    note(
      'Festa com aditivo que precisa de aprovação',
      `aditivo #${addendum.addendumNumber} (local novo "${MOVED_LOCATIONS[0]}") proposto por um Gestor da massa (${manager.email}, fora dos logins do lote), em rascunho, sem link: "Gerar link de aceite" fica indisponível até a aprovação · identificador da festa: ${pending.eventId}`,
    );
  } finally {
    await manager.api.dispose();
  }

  // Etapa 566 - link de aceite vencido (CE-04): a validade volta pelo helper do spec, sem esperar.
  const expired = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
  await formalizeManually(lot, expired.contractId, 'massa 9.10');
  const expiredDate = dayPlus(150);
  const old = await sendAddendumByLink(lot.api, expired.eventId, { eventDate: expiredDate });
  expireAddendumLinkDirect(old.addendum.addendumId);
  note(
    `Festa com o link do aditivo vencido (aditivo #${old.addendum.addendumNumber})`,
    `aditivo com data nova ${brDate(expiredDate)}, enviado pelo link, com a validade do link já vencida · link do cliente: ${frontLink(lot, old.link.url)} · identificador da festa: ${expired.eventId}`,
  );
}

/** Aditivo proposto pela festa, com o PDF gerado e o link de aceite do cliente (massa 9.10). */
async function sendAddendumByLink(api: APIRequestContext, eventId: string, change: Record<string, unknown>) {
  const created = await api.post(`/api/events/${eventId}/contract-changes`, { data: { reason: 'Pedido do cliente (massa 9.10)', change } });
  await assertOk(created, 'POST contract-changes (massa 9.10)');
  const addendum = await readJson<{ addendumId: string; addendumNumber: number }>(created);
  // O hash do PDF da revisão atual é pré-requisito do link (`Addendums.PdfRequired`).
  await assertOk(await api.get(`/api/addendums/${addendum.addendumId}/pdf`), 'GET pdf do aditivo (massa 9.10)');
  const linkRes = await api.post(`/api/addendums/${addendum.addendumId}/public-link`);
  await assertOk(linkRes, 'POST public-link (massa 9.10)');
  return { addendum, link: await readJson<{ url: string; expiresAt: string }>(linkRes) };
}

/** Aditivo de data nova proposto pela festa, com o PDF da revisão atual gerado (massa 9.14). */
async function proposeDateAddendumWithPdf(
  api: Lot['api'],
  eventId: string,
  newDate: string,
): Promise<{ addendumId: string; addendumNumber: number }> {
  const created = await api.post(`/api/events/${eventId}/contract-changes`, {
    data: { reason: 'Pedido do cliente (massa 9.14)', change: { eventDate: newDate } },
  });
  await assertOk(created, 'POST contract-changes (massa 9.14)');
  const addendum = await readJson<{ addendumId: string; addendumNumber: number }>(created);
  await assertOk(await api.get(`/api/addendums/${addendum.addendumId}/pdf`), 'GET pdf do aditivo (massa 9.14)');
  return addendum;
}

/**
 * Etapa 291 (fluxo 9.14) - aditivo formalizado por PDF assinado externo ou por
 * assinatura digital. Na empresa do lote, com o add-on de assinatura digital
 * ligado (`setupDraftContract` o liga): três festas com contrato formalizado e
 * um aditivo de data nova em rascunho do Dono (sem aprovação), com o PDF gerado
 * (para subir o PDF assinado, para enviar, cancelar e reenviar, e para enviar e
 * recolher); uma festa com aditivo proposto por um Gestor, enviado para aprovação
 * e aprovado pelo Dono (`Approved`); uma com aditivo de Gestor em rascunho que
 * precisa da aprovação (o botão fica indisponível com a dica). O add-on vale para a empresa inteira (armadilha do `CLAUDE.md` da
 * pasta), então a "empresa sem o add-on" é uma segunda empresa, aberta aqui com
 * o `openLot` e o add-on desligado depois do contrato; o login dela entra no
 * arquivo do lote.
 */
async function noteAddendumSignatures(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  const uses = [
    'para "Formalizar (PDF assinado)": baixe o PDF pelo "Pré-visualizar PDF" e suba-o como o assinado',
    'para "Enviar para assinatura digital", "Cancelar envio" e enviar de novo',
    'para enviar para assinatura digital e depois "Recolher" e "Corrigir"',
    'para enviar de novo com um envio ainda ativo, em duas abas',
  ];
  for (const [i, c] of (await draftContractsN(lot, 4)).entries()) {
    await formalizeManually(lot, c.contractId, 'massa 9.14');
    const newDate = dayPlus(160 + i);
    const addendum = await proposeDateAddendumWithPdf(lot.api, c.eventId, newDate);
    note(
      `Festa ${i + 1} (aditivo #${addendum.addendumNumber} em rascunho, com o PDF)`,
      `data nova ${brDate(newDate)}; ${uses[i]} · identificador da festa: ${c.eventId}`,
    );
  }

  // Dois aditivos de um Gestor: um aprovado pelo Dono, outro em rascunho que precisa da aprovação.
  const manager = await loginAsRole(lot.company.tenantId, 'Manager');
  try {
    await feature(lot, 'feature_digital_signature');
    for (const [i, approve] of [true, false].entries()) {
      const c = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      await formalizeManually(lot, c.contractId, 'massa 9.14');
      const newDate = dayPlus(170 + i);
      const addendum = await proposeDateAddendumWithPdf(manager.api, c.eventId, newDate);
      if (approve) {
        await assertOk(await manager.api.post(`/api/addendums/${addendum.addendumId}/submit`), 'POST submit (massa 9.14)');
        await assertOk(await lot.api.post(`/api/addendums/${addendum.addendumId}/approve`), 'POST approve (massa 9.14)');
      }
      note(
        approve ? 'Festa com aditivo aprovado' : 'Festa com aditivo que precisa de aprovação',
        approve
          ? `aditivo #${addendum.addendumNumber} (data nova ${brDate(newDate)}) proposto por um Gestor da massa (${manager.email}, fora dos logins do lote) e aprovado pelo Dono, com o PDF; formaliza pelo PDF assinado ou vai para assinatura digital · identificador da festa: ${c.eventId}`
          : `aditivo #${addendum.addendumNumber} (data nova ${brDate(newDate)}) proposto por um Gestor da massa, em rascunho e precisando da aprovação interna: "Formalizar (PDF assinado)" não aparece e "Enviar para assinatura digital" fica indisponível · identificador da festa: ${c.eventId}`,
      );
    }
  } finally {
    await manager.api.dispose();
  }

  // Segunda empresa, sem o add-on: o mesmo aditivo, sem o botão da assinatura digital.
  const other = await openLot();
  try {
    const c = await setupDraftContract(other.api, other.company.tenantId, contractTemplateName(other.id));
    await formalizeManually(other, c.contractId, 'massa 9.14, empresa sem o add-on');
    disableFeatureFlagDirect(other.company.tenantId, 'feature_digital_signature');
    // A empresa já leu entitlements (cache de 60 s): reaplicar o plano pelo painel invalida o cache.
    await apiChangeTenantPlanBySuperAdmin(other.company.tenantId, 'plan_professional');
    const newDate = dayPlus(175);
    const addendum = await proposeDateAddendumWithPdf(other.api, c.eventId, newDate);
    lot.addLogin({
      role: 'Dono de uma segunda empresa, sem o add-on de assinatura digital',
      url: `${other.frontUrl}/auth/login`,
      email: other.company.email,
      password: other.company.password,
      note: `empresa "${other.company.name}"`,
    });
    note(
      'Festa da empresa sem o add-on',
      `na segunda empresa ("${other.company.name}", login no topo do arquivo): aditivo #${addendum.addendumNumber} (data nova ${brDate(newDate)}) em rascunho, com o PDF; "Enviar para assinatura digital" não aparece · identificador da festa: ${c.eventId}`,
    );
  } finally {
    await other.dispose();
  }
}

/** Aditivo formalizado por aceite manual (massa 9.11). */
async function formalizeAddendumManually(lot: Lot, addendumId: string, api: APIRequestContext = lot.api): Promise<void> {
  await assertOk(
    await api.post(`/api/addendums/${addendumId}/formalize-manual`, {
      data: {
        signerName: 'Cliente da massa',
        channel: 'presencial',
        reason: 'Aceite do aditivo registrado pela massa de teste',
        evidenceText: null,
        signerPhone: null,
        signerEmail: null,
      },
    }),
    'POST formalize-manual do aditivo (massa 9.11)',
  );
}

/**
 * Espera os efeitos do aditivo formalizado saírem de `Pending` (o outbox do back
 * os aplica em segundos) e devolve a situação final. Não falha a carga: a
 * situação vai no arquivo do lote, e quem testa vê o que encontrou.
 */
async function waitForAddendumEffects(lot: Lot, addendumId: string, api: APIRequestContext = lot.api): Promise<string> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const res = await api.get(`/api/addendums/${addendumId}`);
    await assertOk(res, 'GET aditivo (massa 9.11)');
    const { effectsStatus } = await readJson<{ effectsStatus: string }>(res);
    if (effectsStatus !== 'Pending') return effectsStatus;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return 'Pending';
}

const EFFECTS_NOTE: Record<string, string> = {
  Applied: '"Efeitos aplicados"',
  Failed: '"Falhou"',
  NotApplicable: 'só de cláusula, sem efeitos na festa',
  Pending: 'ainda "Aplicando…": espere "Efeitos aplicados" antes de desfazer',
};

/** Proposta pela festa (dono, sem aprovação interna); devolve o aditivo em rascunho. */
async function proposeFromEvent(
  lot: Lot,
  eventId: string,
  change: Record<string, unknown>,
  reason: string,
  api: APIRequestContext = lot.api,
): Promise<{ addendumId: string; addendumNumber: number }> {
  const created = await api.post(`/api/events/${eventId}/contract-changes`, { data: { reason, change } });
  await assertOk(created, 'POST contract-changes (massa 9.11)');
  return readJson<{ addendumId: string; addendumNumber: number }>(created);
}

/** Proposta pela festa, formalizada à mão e com os efeitos esperados. */
async function proposeAndFormalize(
  lot: Lot,
  eventId: string,
  change: Record<string, unknown>,
  reason: string,
  api: APIRequestContext = lot.api,
): Promise<{ addendumId: string; addendumNumber: number; effects: string }> {
  const addendum = await proposeFromEvent(lot, eventId, change, reason, api);
  await formalizeAddendumManually(lot, addendum.addendumId, api);
  return { ...addendum, effects: await waitForAddendumEffects(lot, addendum.addendumId, api) };
}

/**
 * Etapa 292 (fluxo 9.11) - estorno de aditivo. Sete festas com contrato
 * formalizado por aceite manual, cada uma num estado de partida do roteiro:
 * 1, aditivo de data nova formalizado e aplicado (CF-01); 2, plano todo pago e
 * aditivo de acréscimo de R$ 300 em parcela extra, formalizado, aplicado e com a
 * parcela extra paga (CF-02, CE-06); 3, aditivo só de cláusula (a do modelo
 * substituída por texto livre) formalizado (CF-03); 4, aditivo de local
 * formalizado com os efeitos "Falhou", porque o local da festa mudou por SQL
 * antes da formalização, como na massa do 9.13 (CE-03); 5, aditivo de data
 * nova enviado ao cliente e não assinado (CE-07); 6, aditivo de data
 * formalizado e aplicado e, depois dele, outro aditivo de data formalizado e
 * aplicado (o conflito do CE-05); 7, aditivo de data formalizado e aplicado com
 * outro aditivo (local) em rascunho (CE-04). A formalização espera o outbox do
 * back aplicar os efeitos; a situação de cada um vai no arquivo do lote.
 */
async function noteAddendumReversals(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  await feature(lot, 'feature_digital_signature');
  const [c1, c2, c3] = await draftContracts(lot);
  const rest: Array<Awaited<ReturnType<typeof setupDraftContract>>> = [];
  for (let i = 0; i < 4; i++) rest.push(await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id)));
  const [c4, c5, c6, c7] = rest;
  for (const c of [c1!, c2!, c3!, c4!, c5!, c6!, c7!]) await formalizeManually(lot, c.contractId, 'massa 9.11');

  // 1 - data nova, formalizado e aplicado.
  const plan1 = await planInThree(lot, c1!.eventId, 'depositPaid');
  const date1 = dayPlus(190);
  const a1 = await proposeAndFormalize(lot, c1!.eventId, { eventDate: date1 }, 'O cliente mudou a data (massa 9.11)');
  note(
    `Festa 1 (aditivo #${a1.addendumNumber} de data formalizado)`,
    `${plan1}; o aditivo mudou a data para ${brDate(date1)}, ${EFFECTS_NOTE[a1.effects] ?? a1.effects}; para "Desfazer" e ver a festa voltar à data de antes · identificador da festa: ${c1!.eventId}`,
  );

  // 2 - acréscimo em parcela extra, com a parcela extra paga.
  const plan2 = await planInThree(lot, c2!.eventId, 'allPaid');
  const a2 = await proposeAndFormalize(
    lot,
    c2!.eventId,
    { manualAdjustment: 300, manualAdjustmentDescription: 'Personagem extra', payment: { mode: 'ExtraInstallments', installmentCount: 1 } },
    'O cliente pediu um personagem extra (massa 9.11)',
  );
  const extra = (await apiGetPaymentPlan(lot.api, c2!.eventId))?.installments.find((inst) => inst.balance > 0);
  if (extra) {
    await apiRegisterPayment(lot.api, c2!.eventId, { amount: extra.balance, method: 'Pix', installmentId: extra.id });
  }
  note(
    `Festa 2 (aditivo #${a2.addendumNumber} de valor formalizado e pago)`,
    `${plan2}; o aditivo acrescentou R$ 300,00 ("Personagem extra") numa parcela extra, ${EFFECTS_NOTE[a2.effects] ?? a2.effects}; ${extra ? 'a parcela extra já foi paga' : 'a parcela extra não apareceu no plano (confira os efeitos)'}; para desfazer e ver o pago virar crédito do cliente · identificador da festa: ${c2!.eventId}`,
  );

  // 3 - só de cláusula: a cláusula do modelo substituída por um texto livre.
  const effective = await lot.api.get(`/api/contracts/${c3!.contractId}/effective-clauses`);
  await assertOk(effective, 'GET effective-clauses (massa 9.11)');
  const [clause] = await readJson<Array<{ clauseId: string; title: string }>>(effective);
  const freeTitle = `${clause!.title} (redação do aditivo)`;
  const created3 = await lot.api.post(`/api/contracts/${c3!.contractId}/addendums`, {
    data: {
      reason: 'Nova redação combinada com o cliente (massa 9.11)',
      clauses: [
        {
          operation: 'Replace',
          targetClauseId: clause!.clauseId,
          clauseVersionId: null,
          freeTitle,
          freeBodyHtml: '<p>Redação nova combinada com o cliente pela massa de teste.</p>',
        },
      ],
    },
  });
  await assertOk(created3, 'POST addendums só de cláusula (massa 9.11)');
  const a3 = await readJson<{ id: string; addendumNumber: number }>(created3);
  await formalizeAddendumManually(lot, a3.id);
  note(
    `Festa 3 (aditivo #${a3.addendumNumber} só de cláusula formalizado)`,
    `a cláusula "${clause!.title}" foi substituída por "${freeTitle}"; em "Cláusulas vigentes" aparece a redação do aditivo; para desfazer e ver a redação de antes voltar · identificador da festa: ${c3!.eventId}`,
  );

  // 4 - efeitos "Falhou": o local da festa mudou depois da proposta.
  const a4 = await proposeFromEvent(lot, c4!.eventId, { location: MOVED_LOCATIONS[0] }, 'O cliente pediu outro local (massa 9.11)');
  setEventLocationDirect(c4!.eventId, MOVED_LOCATIONS[1]);
  await formalizeAddendumManually(lot, a4.addendumId);
  const effects4 = await waitForAddendumEffects(lot, a4.addendumId);
  note(
    `Festa 4 (aditivo #${a4.addendumNumber} formalizado com os efeitos falhos)`,
    `o aditivo pedia o local "${MOVED_LOCATIONS[0]}", mas a festa já estava em "${MOVED_LOCATIONS[1]}": ${EFFECTS_NOTE[effects4] ?? effects4}; "Desfazer" não aparece · identificador da festa: ${c4!.eventId}`,
  );

  // 5 - enviado ao cliente e ainda não assinado.
  const date5 = dayPlus(195);
  const a5 = await proposeFromEvent(lot, c5!.eventId, { eventDate: date5 }, 'O cliente mudou a data (massa 9.11)');
  await assertOk(await lot.api.post(`/api/addendums/${a5.addendumId}/send`), 'POST send do aditivo (massa 9.11)');
  note(
    `Festa 5 (aditivo #${a5.addendumNumber} enviado, não assinado)`,
    `data nova ${brDate(date5)}, "Enviado"; só tem "Cancelar aditivo", nunca "Desfazer" · identificador da festa: ${c5!.eventId}`,
  );

  // 6 - conflito: a data mudou de novo por outro aditivo depois do primeiro.
  const date6a = dayPlus(200);
  const date6b = dayPlus(207);
  const a6 = await proposeAndFormalize(lot, c6!.eventId, { eventDate: date6a }, 'O cliente mudou a data (massa 9.11)');
  const b6 = await proposeAndFormalize(lot, c6!.eventId, { eventDate: date6b }, 'O cliente mudou a data de novo (massa 9.11)');
  note(
    `Festa 6 (aditivo #${a6.addendumNumber} e, depois dele, #${b6.addendumNumber}, os dois de data)`,
    `o #${a6.addendumNumber} mudou a data para ${brDate(date6a)} (${EFFECTS_NOTE[a6.effects] ?? a6.effects}) e o #${b6.addendumNumber} para ${brDate(date6b)} (${EFFECTS_NOTE[b6.effects] ?? b6.effects}); "Desfazer" no #${a6.addendumNumber} mostra a festa mudada depois dele · identificador da festa: ${c6!.eventId}`,
  );

  // 7 - outro aditivo aberto no contrato.
  const date7 = dayPlus(210);
  const a7 = await proposeAndFormalize(lot, c7!.eventId, { eventDate: date7 }, 'O cliente mudou a data (massa 9.11)');
  const open7 = await proposeFromEvent(lot, c7!.eventId, { location: MOVED_LOCATIONS[0] }, 'O cliente pediu outro local (massa 9.11)');
  note(
    `Festa 7 (aditivo #${a7.addendumNumber} de data formalizado e #${open7.addendumNumber} em rascunho)`,
    `o #${a7.addendumNumber} mudou a data para ${brDate(date7)} (${EFFECTS_NOTE[a7.effects] ?? a7.effects}); o #${open7.addendumNumber} (local "${MOVED_LOCATIONS[0]}") está em rascunho: desfazer o #${a7.addendumNumber} é recusado até cancelar o #${open7.addendumNumber} · identificador da festa: ${c7!.eventId}`,
  );
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Nome do `DayOfWeek` de uma data local (`yyyy-MM-dd`), para a regra de recorrência do orçamento.
 * Exportado na Etapa 305: a massa do 13.12 também monta série.
 */
export function dayOfWeekName(date: string): string {
  return DAY_NAMES[new Date(`${date}T12:00:00Z`).getUTCDay()]!;
}

/**
 * Etapa 289 (fluxo 9.9) - mudança em festa com contrato assinado vira aditivo,
 * com aprovação interna. Três festas avulsas com contrato formalizado e sem
 * aditivo (o ponto de partida do CF-01, CF-04, CF-06 e das recusas); uma com o
 * aditivo #1 proposto por um Gestor e enviado para aprovação ("Aguardando
 * aprovação", CF-03, CE-06, CE-08); uma com o aditivo #1 proposto pelo Dono e
 * já enviado ao cliente ("Enviado", CE-02); e uma série de 4 ocorrências com o
 * contrato-mestre formalizado (CF-05), a massa que faltava desde a Etapa 288.
 */
async function noteSignedEventChanges(lot: Lot, opts?: NotesFor): Promise<void> {
  const note = noter(lot, opts);
  const signed = await draftContracts(lot);
  for (const [i, c] of signed.entries()) {
    await formalizeManually(lot, c.contractId, 'massa 9.9');
    note(
      `Festa assinada ${i + 1} (contrato formalizado, sem aditivo)`,
      `festa aceita própria; mude a data, os itens ou a série por ela · identificador da festa: ${c.eventId}`,
    );
  }

  // Três aditivos aguardando aprovação, propostos e enviados para aprovação por um Gestor.
  await feature(lot, 'feature_digital_signature');
  const manager = await loginAsRole(lot.company.tenantId, 'Manager');
  try {
    for (const [i, location] of LEGACY_LOCATIONS.slice(0, 3).entries()) {
      const awaiting = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      await formalizeManually(lot, awaiting.contractId, 'massa 9.9');
      const proposed = await manager.api.post(`/api/events/${awaiting.eventId}/contract-changes`, {
        data: { reason: `O cliente pediu para mudar a festa para ${location} (massa 9.9)`, change: { location } },
      });
      await assertOk(proposed, 'POST contract-changes do Gestor (massa 9.9)');
      const addendum = await readJson<{ addendumId: string; addendumNumber: number }>(proposed);
      await assertOk(await manager.api.post(`/api/addendums/${addendum.addendumId}/submit`), 'POST submit (massa 9.9)');
      note(
        `Festa com aditivo aguardando aprovação ${i + 1}`,
        `aditivo #${addendum.addendumNumber} (local novo "${location}"), proposto por um Gestor da massa (${manager.email}, fora dos logins do lote) e enviado para aprovação; aparece em "Aditivos aguardando aprovação" · identificador da festa: ${awaiting.eventId}`,
      );
    }
  } finally {
    await manager.api.dispose();
  }

  // Aditivo já enviado ao cliente: proposto e enviado pelo Dono (não precisa de aprovação).
  await feature(lot, 'feature_digital_signature');
  const sent = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
  await formalizeManually(lot, sent.contractId, 'massa 9.9');
  const sentDate = dayPlus(130);
  const sentProposal = await lot.api.post(`/api/events/${sent.eventId}/contract-changes`, {
    data: { reason: 'O cliente pediu outra data (massa 9.9)', change: { eventDate: sentDate } },
  });
  await assertOk(sentProposal, 'POST contract-changes do Dono (massa 9.9)');
  const sentAddendum = await readJson<{ addendumId: string; addendumNumber: number }>(sentProposal);
  await assertOk(await lot.api.post(`/api/addendums/${sentAddendum.addendumId}/send`), 'POST send (massa 9.9)');
  note(
    'Festa com aditivo enviado ao cliente',
    `aditivo #${sentAddendum.addendumNumber} (data nova ${brDate(sentDate)}) em "Enviado"; propor outra mudança nela dá "já saiu do rascunho" e "Recolher e incluir" · identificador da festa: ${sent.eventId}`,
  );

  const series = await signedSeries(lot, 45);
  note(
    'Série com contrato-mestre formalizado',
    `4 ocorrências semanais a partir de ${brDate(series.anchor)}; use "Editar e replicar na série", "Encerrar série" ou "Cancelar ocorrências" · identificador da primeira festa: ${series.eventId}`,
  );
}

/**
 * Série de 4 ocorrências semanais, a partir de `firstDay` dias, com o
 * contrato-mestre formalizado por aceite manual. Exportada na Etapa 566: o
 * fluxo 8 (CF-05, CE-08) ganha a própria série.
 */
export async function signedSeries(lot: Lot, firstDay: number): Promise<{ eventId: string; anchor: string }> {
  const anchor = lot.freeDay(dayPlus(firstDay));
  const series = await setupAcceptedEvent(lot.api, {
    budget: { eventDate: anchor, recurrence: { daysOfWeek: [dayOfWeekName(anchor)], occurrenceCount: 4 } },
  });
  const anchorRes = await lot.api.get(`/api/events/${series.eventId}`);
  await assertOk(anchorRes, 'GET âncora da série (massa)');
  const { seriesId } = await readJson<{ seriesId: string | null }>(anchorRes);
  if (!seriesId) throw new Error('massa: o aceite recorrente não devolveu a série');
  const templateId = await apiCreateActiveContractTemplate(lot.api, { name: contractTemplateName(lot.id) });
  const masterRes = await lot.api.post('/api/contracts', { data: { seriesId, templateId } });
  await assertOk(masterRes, 'POST contrato-mestre da série (massa)');
  const master = await readJson<{ id: string }>(masterRes);
  await formalizeManually(lot, master.id, 'massa da série');
  return { eventId: series.eventId, anchor };
}

/** Contrato formalizado numa festa aceita própria e o título da cláusula que entrou nele (massa 9.1, CE-02). */
async function formalizedClause(lot: Lot): Promise<{ title: string; eventId: string }> {
  await feature(lot, 'feature_digital_signature');
  const c = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
  await formalizeManually(lot, c.contractId, 'massa 9.1');
  const res = await lot.api.get(`/api/contracts/${c.contractId}/effective-clauses`);
  await assertOk(res, 'GET effective-clauses (massa 9.1)');
  const [clause] = await readJson<Array<{ title: string }>>(res);
  return { title: clause!.title, eventId: c.eventId };
}

/**
 * Etapa 566 - empresa própria de um cenário de contrato: `company` diz o que a
 * carga cria nela (nada; uma festa sem contrato; contrato em rascunho; contrato
 * formalizado com plano; plano todo pago e aditivo de parcela extra aplicado e
 * pago; contrato formalizado e o login de Administrador). Uma anotação por empresa.
 */
async function noteContractCompany(
  lot: Lot,
  tag: string,
  label: string,
  company: 'empty' | 'eventOnly' | 'draft' | 'formalizedWithPlan' | 'paidExtraAddendum' | 'formalizedWithAdmin' | 'addendumLink',
  noteFor?: NoteFor,
): Promise<void> {
  const { account, api } = await ownCompany(lot, tag);
  try {
    const parts: string[] = [];
    if (company === 'empty') parts.push('configuração inicial concluída, sem festa');
    if (company === 'eventOnly') {
      const e = await setupAcceptedEvent(api, { budget: { eventDate: dayPlus(40), eventLocation: lot.rng.pick(VENUES) } });
      parts.push(`festa aceita sem contrato e nenhum modelo de contrato ativo (identificador ${e.eventId})`);
    }
    if (company === 'draft') {
      const c = await contractIn(lot, api, false, contractTemplateName(`${lot.id}${tag}`));
      parts.push(`contrato em rascunho, sem o add-on de assinatura digital (identificador da festa ${c.eventId})`);
    }
    if (company === 'formalizedWithPlan') {
      const c = await contractIn(lot, api, false, contractTemplateName(`${lot.id}${tag}`));
      const plan = await planInThree(lot, c.eventId, 'depositPaid', api);
      await formalizeManually(lot, c.contractId, 'massa 9.8', api);
      parts.push(`contrato formalizado, ${plan}, sem aditivo (identificador da festa ${c.eventId})`);
    }
    if (company === 'paidExtraAddendum') {
      const c = await contractIn(lot, api, true, contractTemplateName(`${lot.id}${tag}`));
      const plan = await planInThree(lot, c.eventId, 'allPaid', api);
      const a = await proposeAndFormalize(
        lot,
        c.eventId,
        { manualAdjustment: 300, manualAdjustmentDescription: 'Personagem extra', payment: { mode: 'ExtraInstallments', installmentCount: 1 } },
        'O cliente pediu um personagem extra (massa 9.11)',
        api,
      );
      const extra = (await apiGetPaymentPlan(api, c.eventId))?.installments.find((inst) => inst.balance > 0);
      if (extra) await apiRegisterPayment(api, c.eventId, { amount: extra.balance, method: 'Pix', installmentId: extra.id });
      await apiSetSettingParameter(api, 'CREDIT_MAX_BALANCE_PER_CLIENT', '100');
      parts.push(
        `contrato formalizado, ${plan}; aditivo #${a.addendumNumber} de R$ 300,00 ("Personagem extra") numa parcela extra, ${EFFECTS_NOTE[a.effects] ?? a.effects}, ${extra ? 'com a parcela extra paga' : 'sem a parcela extra no plano (confira os efeitos)'} (identificador da festa ${c.eventId})`,
        'teto de crédito por cliente em R$ 100,00 nos Parâmetros',
      );
    }
    if (company === 'addendumLink') {
      const c = await contractIn(lot, api, true, contractTemplateName(`${lot.id}${tag}`));
      const date = dayPlus(145);
      const { addendum, link } = await sendAddendumByLink(api, c.eventId, { eventDate: date });
      parts.push(`contrato formalizado; aditivo #${addendum.addendumNumber} com data nova ${brDate(date)}, enviado pelo link · link do cliente: ${frontLink(lot, link.url)} (identificador da festa ${c.eventId})`);
    }
    if (company === 'formalizedWithAdmin') {
      const c = await contractIn(lot, api, true, contractTemplateName(`${lot.id}${tag}`));
      const admin = seedUserWithRoleDirect({ tenantId: account.tenantId, role: 'Admin', emailPrefix: `admin.${tag}.${lot.id}` });
      parts.push(`contrato formalizado, sem aditivo (identificador da festa ${c.eventId})`, `Administrador: ${admin.email} (senha ${admin.password})`);
    }
    noteOwnCompany(lot, label, account, parts, noteFor);
  } finally {
    await api.dispose();
  }
}

// ───────────────────────────── 9.16 e 9.17 — contrato por arquivo (Etapa 569) ─────────────────────────────

/** Empresa própria com a IA no plano e o recurso ligado na Central de IA. Quem chama descarta a API. */
async function aiFileCompany(lot: Lot, tag: string, feature: 'ai_contract_import' | 'ai_contract_template_import'): Promise<{ account: SeededAccount; api: APIRequestContext }> {
  const company = await ownCompany(lot, tag);
  enableFeatureFlagDirect(company.account.tenantId, 'feature_ai');
  await apiSetAiFeature(company.api, feature, true);
  return company;
}

/**
 * Contrato assinado fora do sistema, em PDF com texto, e a leitura dele armada
 * no simulador da IA. O marcador vai numa linha do PDF e é o que o simulador
 * procura no pedido; a leitura armada vale para um envio. `withDocument: false`
 * tira o CPF do contrato e da leitura (cliente reconhecido só pelo nome).
 */
async function signedPdf(lot: Lot, scenario: string, client: Person, date: string, withDocument = true, flow = '9-16'): Promise<{ file: string; bytes: Buffer; line: string }> {
  const marker = `contrato${scenario}${lot.id}`;
  const location = lot.rng.pick(VENUES);
  const document = withDocument ? client.cpf : null;
  const bytes = pdfBytes([
    `CONTRATO DE RECREACAO INFANTIL - codigo ${marker}`,
    `Contratante: ${client.name}${document ? `, CPF ${document}` : ''}`,
    `E-mail ${client.email}, celular ${client.phone}`,
    `Festa em ${brDate(date)}, das 14:00 as 18:00, em ${location}, para 20 criancas.`,
    'Valor total de R$ 1.500,00, em duas parcelas de R$ 750,00.',
    `Assinado por ${client.name}.`,
  ]);
  await fakeOpenAi.scriptNext(
    marker,
    JSON.stringify({
      client: { name: client.name, document, email: client.email, phone: client.phone },
      event: { date, endDate: null, startTime: '14:00', endTime: '18:00', location, childrenCount: 20 },
      financial: { total: '1500.00', installments: [{ dueDate: dayPlus(5), amount: '750.00' }, { dueDate: dayPlus(35), amount: '750.00' }] },
      signer: { name: client.name, document },
      confidence: 0.9,
    }),
  );
  const file = lotFile(lot, `${flow}-${scenario}.pdf`, bytes);
  return { file, bytes, line: `${file} · cliente ${client.name}${document ? `, CPF ${document}` : ', sem CPF no contrato'} · festa em ${brDate(date)}, 14:00 às 18:00 · R$ 1.500,00` };
}

/** Envia o PDF pela API e espera a leitura terminar (o worker passa a cada 10 s); devolve o id do rascunho. */
async function importRead(api: APIRequestContext, bytes: Buffer, fileName: string): Promise<string> {
  const res = await api.post('/api/contracts/imports', {
    data: { fileBase64: bytes.toString('base64'), fileName, expectedHashSha256: createHash('sha256').update(bytes).digest('hex') },
  });
  await assertOk(res, 'POST /api/contracts/imports (massa 9.16)');
  const { id } = await readJson<{ id: string }>(res);
  let status = 'Pending';
  for (let i = 0; i < 90 && status === 'Pending'; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const current = await api.get(`/api/contracts/imports/${id}`);
    await assertOk(current, 'GET /api/contracts/imports/{id} (massa 9.16)');
    ({ status } = await readJson<{ status: string }>(current));
  }
  if (status !== 'Suggested') throw new Error(`massa 9.16: a leitura de ${fileName} terminou em ${status}`);
  return id;
}

/** 9.16 CE-10 — a carga importa um contrato até "Gerar contrato", o que cria o modelo "Contrato importado", e o arquiva. */
async function archiveImportedTemplate(api: APIRequestContext, importId: string, client: Person, date: string): Promise<void> {
  const step = async (name: string, data?: object) => assertOk(await api.post(`/api/contracts/imports/${importId}/${name}`, { data }), `POST /api/contracts/imports/{id}/${name} (massa 9.16)`);
  await step('client', { clientId: null, type: 'PF', name: client.name, document: client.cpf, email: client.email, phone: client.phone });
  await step('event', { eventDate: date, startTime: '14:00', endTime: '18:00', endDate: null, location: 'Salão da massa', childrenCount: 20, totalAmount: 1500 });
  await step('contract');
  const templates = await unwrapList<{ id: string; name: string }>(await api.get('/api/contract-templates'));
  const imported = templates.find((t) => t.name === 'Contrato importado');
  if (!imported) throw new Error('massa 9.16: a importação não criou o modelo "Contrato importado"');
  await assertOk(await api.post(`/api/contract-templates/${imported.id}/archive`), 'arquivar o modelo "Contrato importado" (massa 9.16)');
}

/** Resposta da IA fora do formato: o back pede de novo uma vez, então ela é armada para as duas tentativas. */
const NOT_JSON = 'Desculpe, nao consegui responder.';

/**
 * 9.17 — contrato em Word com 3 cláusulas e as respostas da IA armadas: uma
 * para separar as cláusulas, uma para reescrever cada uma. [ALERTA] O arquivo
 * inteiro vai no pedido que separa, com o texto das cláusulas dentro: o
 * marcador do ARQUIVO se arma antes dos delas, porque o simulador usa a
 * primeira resposta armada que casa. `failSecond`: a IA falha na segunda, e a
 * resposta certa fica armada para o "Tentar de novo".
 */
async function templateDocx(lot: Lot, scenario: string, failSecond = false): Promise<string> {
  const marker = `modelo${scenario}${lot.id}`;
  const clausesOfFile = [
    { title: 'Do objeto', text: 'Recreação infantil na festa do contratante, com a equipe combinada.', variable: 'cliente.nome' },
    { title: 'Do pagamento', text: 'O contratante paga metade na assinatura e metade na semana da festa.', variable: 'evento.data' },
    { title: 'Do cancelamento', text: 'O cancelamento a menos de sete dias da festa retém o sinal.', variable: 'cliente.nome' },
  ].map((c, i) => ({ ...c, code: `clausula${i + 1}${scenario}${lot.id}`, n: i + 1 }));
  const rawText = (c: (typeof clausesOfFile)[number]) => `${c.text} (item ${c.code})`;
  await fakeOpenAi.scriptNext(
    marker,
    JSON.stringify({
      header: null,
      footer: null,
      layoutHint: { fontFamily: 'serif', hasLogo: false, columns: 1 },
      clauses: clausesOfFile.map((c) => ({ title: c.title, rawText: rawText(c), suggestedCategory: 'Geral', suggestedApplicability: ['ClientIndividual'] })),
    }),
  );
  for (const c of clausesOfFile) {
    if (failSecond && c.n === 2) await fakeOpenAi.scriptNext(c.code, NOT_JSON, 2);
    const bodyHtml = `<p>${c.text} <span class="var-pill" data-var="${c.variable}">{${c.variable}}</span></p>`;
    await fakeOpenAi.scriptNext(c.code, JSON.stringify({ bodyHtml, bodyPlain: c.text, suggestedTitle: c.title, suggestedCategory: 'Geral' }));
  }
  const text = `CONTRATO DE PRESTAÇÃO DE SERVIÇOS, código ${marker}. ${clausesOfFile.map((c) => `CLÁUSULA ${c.n} - ${c.title.toUpperCase()}: ${rawText(c)}`).join(' ')}`;
  return lotFile(lot, `9-17-${scenario}.docx`, docxBytes(text));
}

/** Modelo ativo, padrão de uma categoria só da massa 9.15, cuja única cláusula usa `{pedidos.obrigatorios}`. */
async function requestsTemplate(lot: Lot): Promise<{ templateName: string; categoryId: string; categoryName: string }> {
  const post = async <T>(url: string, data: unknown, label: string): Promise<T> => {
    const res = await lot.api.post(url, { data });
    await assertOk(res, `${label} (massa 9.15)`);
    return readJson<T>(res);
  };
  const bodyPlain = 'Pedidos combinados com o cliente: {pedidos.obrigatorios}. Fim dos pedidos.';
  const body = { bodyHtml: `<p>${bodyPlain}</p>`, bodyPlain };
  const clause = await post<{ id: string }>(
    '/api/clauses',
    // `applicableTo` é flags e o DTO recebe o número (1 = pessoa física)
    { title: `Pedidos combinados ${lot.id}`, category: 'Geral', applicableTo: 1, isRequired: false, suggestedOrder: 1, ...body },
    'criar cláusula',
  );
  const version = await post<{ id?: string; versionId?: string }>(`/api/clauses/${clause.id}/versions`, body, 'emitir versão');
  await assertOk(
    await lot.api.post(`/api/clauses/${clause.id}/versions/${version.id ?? version.versionId}/activate`),
    'ativar versão da cláusula (massa 9.15)',
  );

  const layouts = await lot.api.get('/api/contract-layouts');
  await assertOk(layouts, 'listar layouts de contrato (massa 9.15)');
  const [layout] = await unwrapList<{ key: string }>(layouts);
  const templateName = `Contrato com pedidos ${lot.id}`;
  const template = await post<{ id: string }>(
    '/api/contract-templates',
    { name: templateName, description: 'Modelo da massa de teste', type: 'ClientIndividual', layoutKey: layout!.key, header: 'Contrato de prestação de serviços', footer: lot.company.name, showLogo: true },
    'criar modelo',
  );
  const categoryName = `Festa com contrato ${lot.id}`;
  const categoryId = (await apiCreateEventCategory(lot.api, { group: 'Festa', name: categoryName })).id;
  const url = `/api/contract-templates/${template.id}`;
  await assertOk(await lot.api.put(`${url}/clauses`, { data: { clauses: [{ clauseId: clause.id, order: 1 }] } }), 'vincular cláusula (massa 9.15)');
  await assertOk(await lot.api.post(`${url}/activate`), 'ativar modelo (massa 9.15)');
  await assertOk(await lot.api.put(`${url}/default-categories`, { data: { categoryIds: [categoryId] } }), 'categoria do modelo (massa 9.15)');
  return { templateName, categoryId, categoryName };
}

/**
 * Etapa 542 (fluxo 9.15) - pedidos obrigatórios no contrato. Os pedidos entram
 * antes do envio (depois dele o orçamento não os aceita), e cada cenário usa o
 * seu orçamento: o aceite do CF-02 consome só o Orçamento 1. O tipo renomeado
 * no CE-04 ("Cor da roupa da equipe") não está em nenhum outro.
 */
async function noteRequestsInContract(lot: Lot): Promise<void> {
  const [cs, [activity], team] = [await clients(lot), await activities(lot), await collaborators(lot)];
  const { templateName, categoryId, categoryName } = await requestsTemplate(lot);
  await apiSetSettingParameter(lot.api, 'CONTRACT_AT_ACCEPTANCE', 'true');
  lot.note(`Modelo de contrato: ${templateName}`, `ativo, padrão da categoria "${categoryName}", com a cláusula que usa {pedidos.obrigatorios}; contrato no aceite ligado`);

  const otherName = 'Observação do gestor';
  await assertOk(
    await lot.api.post('/api/client-request-types', {
      data: { category: 'Other', name: otherName, options: [], multipleOptions: false, defaultStrength: 'Mandatory', defaultVisibleToTeam: false },
    }),
    `criar o tipo "${otherName}"`,
  );
  const typesRes = await lot.api.get('/api/client-request-types');
  await assertOk(typesRes, 'GET tipos de pedido (massa 9.15)');
  const types = await readJson<Array<{ id: string; name: string }>>(typesRes);
  const typeId = (name: string) => types.find((t) => t.name === name)!.id;
  const request = (
    typeName: string,
    content: { selectedOptions?: string[]; description?: string; targetCollaboratorId?: string; strength?: string; visibleToTeam?: boolean },
  ) => ({
    id: null,
    typeId: typeId(typeName),
    selectedOptions: [],
    description: null,
    targetCollaboratorId: null,
    targetSkillId: null,
    targetGameId: null,
    strength: 'Mandatory',
    visibleToTeam: true,
    ...content,
  });

  const veto = 'Recreador que o cliente não quer';
  const slots = [
    {
      state: '"Idioma da festa" (Inglês) e "Pintura facial" (Sem glitter), obrigatórios e com "A equipe vê"',
      requests: [
        request('Idioma da festa', { selectedOptions: ['Inglês'] }),
        request('Pintura facial', { selectedOptions: ['Sem glitter'], description: 'Só no rosto' }),
      ],
    },
    {
      state: `"${veto}" (${team[0]!.name}), obrigatório`,
      requests: [request(veto, { targetCollaboratorId: team[0]!.id, visibleToTeam: false })],
    },
    {
      state: '"Fotos das crianças" (Não fotografar), só preferência',
      requests: [request('Fotos das crianças', { selectedOptions: ['Não fotografar'], strength: 'Preference' })],
    },
    {
      state: `"${otherName}" (Confirmar o som com antecedência), obrigatório, sem "A equipe vê"`,
      requests: [request(otherName, { description: 'Confirmar o som com antecedência', visibleToTeam: false })],
    },
    ...[1, 2].map(() => ({
      state: '"Cor da roupa da equipe" (Azul), obrigatório e com "A equipe vê"',
      requests: [request('Cor da roupa da equipe', { selectedOptions: ['Azul'] })],
    })),
  ];
  const venues = lot.rng.take(VENUES, slots.length);
  for (const [i, slot] of slots.entries()) {
    const client = cs[i % cs.length]!;
    const eventDate = dayPlus(30 + i * 7);
    const budget = await apiCreateBudget(lot.api, {
      clientId: client.id,
      activityIds: [activity!.id],
      eventCategoryId: categoryId,
      eventDate,
      childrenCount: 20,
      eventLocation: venues[i]!,
    });
    await assertOk(
      await lot.api.put(`/api/budgets/${budget.id}/client-requests`, { data: { items: slot.requests } }),
      `pedidos do orçamento ${i + 1} (massa 9.15)`,
    );
    const { publicUrl } = await apiSendBudget(lot.api, budget.id);
    lot.note(
      `Orçamento ${i + 1} (enviado, com ${slot.state})`,
      `Cliente ${client.name} · CPF ${client.cpf} · festa em ${brDate(eventDate)} · ${venues[i]!} · link do cliente: ${publicUrl}`,
    );
  }

  const eventDate = lot.freeDay(dayPlus(80));
  const { eventId } = await setupAcceptedEvent(lot.api, {
    clientId: cs[0]!.id,
    activityIds: [activity!.id],
    budget: { eventDate, childrenCount: 20, eventLocation: lot.rng.pick(VENUES) },
  });
  await createClientRequest(lot, eventId, typeId('Idioma da festa'), { selectedOptions: ['Inglês'], strength: 'Mandatory', visibleToTeam: true });
  lot.note('Festa sem contrato', `Cliente ${cs[0]!.name} · festa em ${brDate(eventDate)} · pedido "Idioma da festa" (Inglês), obrigatório e com "A equipe vê"`);
}

export const contractSeeds: FlowSeed[] = [
  {
    flow: '9.1',
    summary: '4 cláusulas próprias do fluxo, cada uma com a primeira versão ativa, para corrigir, versionar, arquivar e ativar em duas abas; 1 cláusula usada num contrato formalizado; o login de Gestor; e a outra empresa da massa, com uma cláusula de título conhecido.',
    run: async (lot) => {
      noteNamed(lot, 'Cláusula do fluxo', await ownClauses(lot, '9.1', 4), () => 'categoria Geral · versão 1 ativa', { for: [['CF-02'], ['CF-03'], ['CF-04'], ['CE-05']] });
      const used = await formalizedClause(lot);
      lot.note('Cláusula usada em contrato formalizado', `"${used.title}" · identificador da festa: ${used.eventId}`, { for: ['CE-02'] });
      noteCompany(lot, { for: ['CF-01', 'CE-01', 'CE-04'] });
      await noteRoleUsers(lot, { for: [[], ['CE-03'], []] });
      const other = await otherCompanyContracts(lot);
      lot.note('Outra empresa: a cláusula dela', `${other.login} · título da cláusula: "${other.clause}"`, { for: ['CE-06'] });
    },
  },
  {
    flow: '9.2',
    summary: '4 modelos de contrato próprios do fluxo, cada um com uma cláusula própria (um já ativo), 1 categoria de evento própria, 3 cláusulas ativas na biblioteca, o login de Gestor, uma empresa própria sem IA no plano e a outra empresa da massa, com um modelo de nome conhecido.',
    run: async (lot) => {
      const templates = await ownContractTemplates(lot, '9.2', 4);
      await assertOk(await lot.api.post(`/api/contract-templates/${templates[1]!.id}/activate`), 'ativar modelo (massa 9.2)');
      noteNamed(lot, 'Modelo de contrato', templates, (_t, i) => (i === 1 ? 'ativo, com uma cláusula' : 'rascunho, com uma cláusula'), {
        for: [['CF-02'], ['CF-03'], ['CF-04'], ['CE-03']],
      });
      const category = await apiCreateEventCategory(lot.api, { group: 'Festa', name: `Aniversário 9.2 ${lot.id}` });
      lot.note('Categoria de evento do fluxo', `"${category.name}"`, { for: ['CF-03'] });
      noteNamed(lot, 'Cláusula', await clauses(lot), () => 'ativa', { for: [['CF-02'], ['CE-03'], []] });
      noteCompany(lot, { for: ['CF-01', 'CE-01', 'CE-02'] });
      await noteRoleUsers(lot, { for: [[], ['CE-04'], []] });
      await noteContractCompany(lot, 'semia92', 'Empresa sem IA no plano', 'empty', { for: ['CE-05'] });
      const other = await otherCompanyContracts(lot);
      lot.note('Outra empresa: o modelo dela', `${other.login} · nome do modelo: "${other.template}"`, { for: ['CE-06'] });
    },
  },
  {
    flow: '9.3',
    summary: '7 contratos em rascunho, cada um numa festa aceita própria, com modelo e cláusula ativos e o add-on de assinatura digital ligado; 2 festas aceitas sem contrato; 1 modelo ativo com a cláusula da data por extenso e uma festa para ele; o login de Gestor; uma empresa própria sem modelo ativo e outra sem o add-on de assinatura digital.',
    run: async (lot) => {
      await noteDraftContracts(lot, { for: [['CF-02'], ['CF-03'], ['CF-04'], ['CE-02'], ['CE-05'], ['CE-08'], ['CE-04']] }, 7);
      noteEvents(lot, 'aceita, sem contrato', await acceptedEvents(lot, 50, 2), undefined, { for: [['CF-01', 'CE-03'], ['CE-01']] });
      const body = 'A festa acontece em {evento.data_extenso}, {evento.dia_semana}.';
      const templateId = await apiCreateActiveContractTemplate(lot.api, { bodyHtml: `<p>${body}</p>`, bodyPlain: body, name: contractTemplateName(lot.id) });
      const templateRes = await lot.api.get(`/api/contract-templates/${templateId}`);
      await assertOk(templateRes, 'GET modelo (massa 9.3)');
      const { name } = await readJson<{ name: string }>(templateRes);
      noteEvents(lot, `aceita, sem contrato; gere com o modelo "${name}", da cláusula com a data por extenso`, await acceptedEvents(lot, 64, 1), undefined, { for: [['CF-05']] });
      await noteRoleUsers(lot, { for: [[], ['CE-04'], []] });
      await noteContractCompany(lot, 'semmodelo93', 'Empresa sem modelo ativo', 'eventOnly', { for: ['CE-06'] });
      await noteContractCompany(lot, 'semass93', 'Empresa sem assinatura digital', 'draft', { for: ['CE-07'] });
    },
  },
  {
    flow: '9.4',
    summary: '9 contratos formalizados, cada um numa festa aceita própria com plano de pagamento em 3 parcelas (sinal pago) e sem aditivo, 1 contrato ainda em rascunho e a outra empresa da massa.',
    run: async (lot) => {
      await noteDraftContractsWithPlan(lot, { for: [['CF-01', 'CE-01', 'CE-06'], ['CF-02'], ['CF-03'], ['CF-04'], ['CE-03'], ['CE-04'], ['CE-07'], ['CE-08'], ['CE-11']] }, 9);
      const draft = await setupDraftContract(lot.api, lot.company.tenantId, contractTemplateName(lot.id));
      lot.note('Contrato em rascunho', `contrato ainda não formalizado · identificador da festa: ${draft.eventId}`, { for: ['CE-02'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-12'] });
    },
  },
  {
    flow: '9.5',
    summary: '3 parceiros, 3 colaboradores e 3 modelos de contrato em rascunho, para gerar contrato com parceiro e com colaborador; os logins do Portal; e a outra empresa da massa, com um contrato com parceiro de nome conhecido.',
    run: async (lot) => {
      await notePartners(lot, { for: [['CF-01', 'CF-04'], ['CF-03'], ['CE-01', 'CE-02', 'CE-03']] });
      await noteCollaborators(lot, { for: [['CF-02'], ['CE-04'], []] });
      noteNamed(lot, 'Modelo de contrato', await contractTemplates(lot), () => 'rascunho, com uma cláusula');
      await notePortalUsers(lot, { for: [['CE-05'], [], []] });
      const other = await otherCompanyContracts(lot);
      lot.note('Outra empresa: o contrato com parceiro dela', `${other.login} · parceiro: "${other.partner}"`, { for: ['CE-06'] });
    },
  },
  {
    flow: '9.6',
    summary: '3 cláusulas ativas na biblioteca e o add-on de IA ligado na empresa, para pedir sugestão e revisão de cláusula (na stack de e2e a resposta vem do simulador de IA), e uma empresa própria sem IA no plano.',
    run: async (lot) => {
      await feature(lot, 'feature_ai');
      noteNamed(lot, 'Cláusula', await clauses(lot), () => 'ativa', { for: [['CF-03'], ['CE-06'], []] });
      noteCompany(lot, { for: ['CF-01', 'CF-02', 'CE-02', 'CE-03', 'CE-05'] });
      await noteContractCompany(lot, 'semia96', 'Empresa sem IA no plano', 'empty', { for: ['CE-01'] });
    },
  },
  {
    flow: '9.7',
    summary: '4 contratos formalizados, cada um numa festa aceita própria e com a cláusula do modelo vigente, 3 cláusulas ativas na biblioteca para incluir ou substituir, 1 cláusula sem versão ativa, os logins de Administrador, Gestor e Financeiro e a outra empresa da massa.',
    run: async (lot) => {
      await noteClauseAddendumContracts(lot, { for: [['CF-01', 'CE-06'], ['CF-02', 'CE-01'], ['CF-03'], ['CE-02', 'CE-03', 'CE-07'], ['CF-01'], [], [], ['CE-02']] });
      await noteRoleUsers(lot, { for: [[], ['CE-04'], ['CE-04']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-05'] });
    },
  },
  {
    flow: '9.8',
    summary: '8 festas com contrato, cada uma num ponto de partida: 3 com plano de pagamento em 3 parcelas (sinal pago, toda em aberto, toda paga) e 1 sem plano, formalizadas; mais 1 com o sinal pago e 1 com a equipe escalada e o mesmo colaborador noutra festa, formalizadas; 1 com o contrato em rascunho; 1 formalizada e cancelada; 3 pacotes no catálogo; os logins de Administrador, Gestor e Financeiro; uma empresa própria com contrato formalizado; e a outra empresa da massa.',
    run: async (lot) => {
      await noteScopeAddendumContracts(lot, { for: [['CF-02'], ['CF-01', 'CE-02', 'CE-07'], ['CE-06'], ['CE-05'], ['CF-01'], [], [], ['CF-03'], ['CF-05'], ['CE-03'], ['CE-10']] });
      await roleUsers(lot);
      await noteContractCompany(lot, 'teto98', 'Empresa para o limite de crédito', 'formalizedWithPlan', { for: ['CE-04'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-09'] });
    },
  },
  {
    flow: '9.9',
    summary: '3 festas com contrato formalizado e sem aditivo, 3 festas com aditivo proposto por um Gestor e aguardando aprovação, 1 festa com aditivo já enviado ao cliente, 1 série de 4 ocorrências semanais com contrato-mestre formalizado, 1 festa com aditivo antigo pendente, os logins de Administrador, Gestor (sem formalizar contratos) e Financeiro, uma empresa própria com contrato formalizado e o login de Administrador, e a outra empresa da massa.',
    run: async (lot) => {
      await noteSignedEventChanges(lot, { for: [['CF-01', 'CF-04', 'CE-01', 'CE-11'], ['CF-02', 'CE-04'], ['CF-06'], ['CF-03', 'CE-07'], ['CE-08'], ['CE-05'], ['CE-02'], ['CF-05']] });
      await noteLegacyPendingAddendums(lot, { for: [['CE-09']] }, 1);
      await noteRoleUsers(lot, { for: [['CF-03', 'CE-05', 'CE-08'], ['CF-02', 'CE-04', 'CE-07'], []] });
      await noteContractCompany(lot, 'quatro99', 'Empresa dos quatro olhos', 'formalizedWithAdmin', { for: ['CE-06'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-10'] });
    },
  },
  {
    flow: '9.10',
    summary: '3 festas com contrato formalizado e plano em 3 parcelas (sinal pago), cada uma com um aditivo enviado pelo link de aceite (o link do cliente vai no arquivo do lote): data nova para aceitar, acréscimo de R$ 150 nas parcelas para recusar e local novo para corrigir; 1 festa com aditivo de um Gestor que precisa de aprovação, sem link; 1 festa com aditivo enviado pelo link já vencido; uma empresa própria com contrato formalizado e aditivo enviado pelo link; os logins de Administrador, Gestor e Financeiro; e a outra empresa da massa.',
    run: async (lot) => {
      await noteAddendumPublicLinks(lot, { for: [['CF-01', 'CE-06', 'CE-07', 'CE-08'], ['CF-02', 'CE-10'], ['CF-03', 'CE-03'], ['CE-01'], ['CE-04']] });
      await roleUsers(lot);
      await noteContractCompany(lot, 'link910', 'Empresa para renomear com a página aberta', 'addendumLink', { for: ['CE-05'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-09'] });
    },
  },
  {
    flow: '9.11',
    summary: '7 festas com contrato formalizado, cada uma num ponto de partida do estorno: aditivo de data nova formalizado e aplicado; plano todo pago e aditivo de acréscimo de R$ 300 em parcela extra, aplicado e com a parcela extra paga; aditivo só de cláusula formalizado; aditivo formalizado com os efeitos falhos (a festa mudou de local antes); aditivo enviado ao cliente e não assinado; aditivo de data seguido de outro aditivo de data, os dois aplicados (o conflito); aditivo de data aplicado com outro aditivo em rascunho; os logins de Administrador, Gestor e Financeiro; uma empresa própria com o mesmo aditivo de parcela extra pago e o teto de crédito por cliente em R$ 100,00; e a outra empresa da massa.',
    run: async (lot) => {
      await noteAddendumReversals(lot, { for: [['CF-01', 'CE-01', 'CE-02', 'CE-08'], ['CF-02'], ['CF-03', 'CE-08'], ['CE-03'], ['CE-07'], ['CE-05'], ['CE-04']] });
      await noteRoleUsers(lot, { for: [[], ['CE-08'], ['CE-08']] });
      await noteContractCompany(lot, 'teto911', 'Empresa para o teto de crédito', 'paidExtraAddendum', { for: ['CE-06'] });
      await noteOtherCompany(lot, undefined, { for: ['CE-09'] });
    },
  },
  {
    flow: '9.12',
    summary: '3 contratos formalizados, cada um numa festa aceita própria, com um aditivo antigo em rascunho marcado como "evento já alterado" (mudança de local), os logins de Administrador, Gestor e Financeiro e a outra empresa da massa; o aviso do sino sai quando o sistema sobe depois da carga.',
    run: async (lot) => {
      await noteLegacyPendingAddendums(lot, { for: [['CF-01', 'CF-02'], ['CF-01', 'CE-01'], ['CF-01', 'CE-02']] });
      await noteRoleUsers(lot, { for: [[], ['CE-03'], ['CE-03']] });
      await noteOtherCompany(lot, undefined, { for: ['CE-04'] });
      noteCompany(lot, { for: ['CE-05'] });
    },
  },
  {
    flow: '9.13',
    summary: '3 festas com contrato formalizado e plano em 3 parcelas (sinal pago), cada uma com um aditivo em rascunho pronto para formalizar: data nova, acréscimo de R$ 200 nas parcelas em aberto e local novo numa festa que já mudou de local depois da proposta; 1 série de 4 ocorrências com contrato-mestre formalizado; os logins de Administrador, Gestor e Financeiro; e a outra empresa da massa.',
    run: async (lot) => {
      await noteAddendumEffects(lot, { for: [['CF-01'], ['CF-01'], ['CE-01', 'CE-02', 'CE-03']] });
      const series = await signedSeries(lot, 100);
      lot.note('Série com contrato-mestre formalizado', `4 ocorrências semanais a partir de ${brDate(series.anchor)} · identificador da primeira festa: ${series.eventId}`, { for: ['CE-05'] });
      await noteRoleUsers(lot, { for: [[], ['CE-03'], []] });
      await noteOtherCompany(lot, undefined, { for: ['CE-04'] });
    },
  },
  {
    flow: '9.14',
    summary: '4 festas com contrato formalizado e um aditivo de data nova em rascunho com o PDF gerado (para subir o PDF assinado, para enviar à assinatura digital, cancelar e reenviar, para enviar e recolher e para o envio em duas abas), 1 festa com aditivo de um Gestor aprovado pelo Dono e 1 com aditivo de um Gestor que ainda precisa de aprovação, com o add-on de assinatura digital ligado; uma segunda empresa sem o add-on, com um aditivo em rascunho (o login dela vai no arquivo do lote); os logins de Administrador, Gestor e Financeiro; e a outra empresa da massa.',
    run: async (lot) => {
      await noteAddendumSignatures(lot, { for: [['CF-01', 'CE-01'], ['CF-02', 'CF-03', 'CE-04', 'CE-08'], ['CE-07'], ['CE-03'], [], ['CE-02'], ['CE-05']] });
      await noteRoleUsers(lot, { for: [[], ['CE-08'], []] });
      await noteOtherCompany(lot, undefined, { for: ['CE-09'] });
    },
  },
  {
    flow: '9.16',
    summary: 'Uma empresa própria com a importação de contrato por IA ligada, um Gestor, um cliente já cadastrado com CPF e um sem documento; 8 contratos assinados em PDF para enviar, cada um com a leitura da IA já preparada (um deles já enviado, com o arquivo apagado do armazenamento), 1 PDF sem texto, 1 imagem renomeada para .pdf, 1 arquivo que não é PDF e 1 PDF de 26 MB; uma empresa própria com o modelo "Contrato importado" arquivado e um PDF; e uma empresa sem IA no plano.',
    run: async (lot) => {
      const people = randomPeople(lot.rng, lot.id, 10, 'imp916');
      const { account, api } = await aiFileCompany(lot, 'importa916', 'ai_contract_import');
      try {
        const manager = seedUserWithRoleDirect({ tenantId: account.tenantId, role: 'Manager', emailPrefix: `gestor916.${lot.id}` });
        noteOwnCompany(lot, 'Empresa para importar contratos', account, ['"Importar contrato assinado" ligado na Central de IA', 'todos os PDFs abaixo são para enviar nela, uma vez cada um'], {
          for: ['CF-01', 'CF-02', 'CF-03', 'CF-04', 'CE-01', 'CE-02', 'CE-03', 'CE-06', 'CE-07', 'CE-08', 'CE-09', 'CE-11', 'CE-12'],
        });
        lot.note('Gestor da empresa dos contratos', `Login: ${manager.email} · Senha: ${manager.password}`, { for: ['CE-05'] });

        const past = await signedPdf(lot, 'passada', people[0]!, tenantDayPlus(-30));
        lot.note('PDF de cliente novo, festa já passada', past.line, { for: ['CF-01'] });
        const known = people[1]!;
        await apiCreateClient(api, { name: known.name, email: known.email, phone: known.phone, document: known.cpf });
        lot.note('PDF de cliente já cadastrado, festa futura', `${(await signedPdf(lot, 'cadastrado', known, dayPlus(60))).line} · o cliente já está no cadastro com o mesmo CPF`, { for: ['CF-03'] });
        lot.note('PDF para descartar', (await signedPdf(lot, 'descarte', people[2]!, dayPlus(63))).line, { for: ['CF-04'] });
        const noDocument = people[3]!;
        await apiCreateClient(api, { name: noDocument.name, email: noDocument.email, phone: noDocument.phone, document: '' });
        lot.note('PDF de cliente cadastrado sem documento', `${(await signedPdf(lot, 'semdocumento', noDocument, dayPlus(66), false)).line} · o cliente está no cadastro sem CPF · CPF para completar o cadastro: ${noDocument.cpf}`, { for: ['CE-01'] });
        lot.note('PDF para os dados do cliente e do valor', `${(await signedPdf(lot, 'dados', people[4]!, dayPlus(69))).line} · CNPJ para digitar: ${randomCnpj(lot.rng)}`, { for: ['CE-08', 'CE-09'] });
        lot.note('PDF para as datas erradas', (await signedPdf(lot, 'datas', people[5]!, dayPlus(72))).line, { for: ['CE-11', 'CE-12'] });
        lot.note('PDF para as duas abas', (await signedPdf(lot, 'abas', people[6]!, dayPlus(75))).line, { for: ['CE-03'] });

        // CE-02: o rascunho já lido fica vivo e quem testa o retoma reenviando o mesmo PDF; o arquivo guardado some.
        const lost = await signedPdf(lot, 'sumiu', people[7]!, dayPlus(78));
        const lostId = await importRead(api, lost.bytes, 'contrato-sumiu.pdf');
        const stored = storedDocumentFile(`${account.tenantId}/contract-imports/${lostId}.pdf`);
        if (!stored) throw new Error('massa 9.16: o PDF enviado não está no armazenamento local');
        unlinkSync(stored);
        lot.note('PDF já enviado, com o arquivo apagado do armazenamento', `${lost.line} · reenviar o mesmo PDF retoma a importação, já lida`, { for: ['CE-02'] });
      } finally {
        await api.dispose();
      }
      lot.note('PDF sem texto (escaneado)', lotFile(lot, '9-16-sem-texto.pdf', pdfBytes([])), { for: ['CF-02'] });
      lot.note('Imagem renomeada para .pdf', lotFile(lot, '9-16-imagem.pdf', pngBytes()), { for: ['CE-07'] });
      lot.note('Arquivo que não é PDF', lotFile(lot, '9-16-nao-e-pdf.txt', 'Este arquivo não é um PDF.'), { for: ['CE-06'] });
      const small = pdfBytes([]);
      lot.note('PDF de 26 MB', lotFile(lot, '9-16-26mb.pdf', Buffer.concat([small, Buffer.alloc(26 * 1024 * 1024 - small.length, 0x20)])), { for: ['CE-06'] });

      const archived = await aiFileCompany(lot, 'arquivado916', 'ai_contract_import');
      try {
        const first = await signedPdf(lot, 'primeiro', people[8]!, dayPlus(80));
        await archiveImportedTemplate(archived.api, await importRead(archived.api, first.bytes, 'contrato-primeiro.pdf'), people[8]!, dayPlus(80));
        const next = await signedPdf(lot, 'arquivado', people[9]!, dayPlus(84));
        noteOwnCompany(lot, 'Empresa com o modelo arquivado', archived.account, ['"Contrato importado" arquivado em Modelos → Contrato', `PDF para enviar nela: ${next.line}`], { for: ['CE-10'] });
      } finally {
        await archived.api.dispose();
      }
      await noteContractCompany(lot, 'semia916', 'Empresa sem IA no plano', 'empty', { for: ['CE-04'] });
    },
  },
  {
    flow: '9.18',
    summary: 'Uma empresa própria com a importação de contrato por IA ligada e 5 contratos assinados em PDF para enviar, cada um com a leitura da IA já preparada, um por cenário.',
    run: async (lot) => {
      const people = randomPeople(lot.rng, lot.id, 6, 'ret918');
      const { account, api } = await aiFileCompany(lot, 'retoma918', 'ai_contract_import');
      await api.dispose();
      noteOwnCompany(lot, 'Empresa para retomar importações', account, ['"Importar contrato assinado" ligado na Central de IA', 'todos os PDFs abaixo são para enviar nela'], {
        for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03'],
      });
      const other = people[5]!;
      const pdf = async (scenario: string, i: number) => (await signedPdf(lot, scenario, people[i]!, dayPlus(60 + 3 * i), true, '9-18')).line;
      lot.note('PDF para corrigir o evento', `${await pdf('corrigir', 0)} · outro cliente para digitar: ${other.name}, CPF ${other.cpf}`, { for: ['CF-01', 'CE-01'] });
      lot.note('PDF para retomar do evento', await pdf('retomar', 1), { for: ['CF-02'] });
      lot.note('PDF para retomar do contrato', await pdf('contrato', 2), { for: ['CF-03'] });
      lot.note('PDF para o evento em duas abas', await pdf('duasabas', 3), { for: ['CE-02'] });
      lot.note('PDF para o evento que não carrega', await pdf('carregar', 4), { for: ['CE-03'] });
    },
  },
  {
    flow: '9.17',
    summary: 'Uma empresa própria com a criação de modelo por arquivo ligada na Central de IA e um Gestor; 5 contratos em Word com 3 cláusulas cada, para enviar, com as respostas da IA já preparadas (em dois deles a IA falha na segunda cláusula e acerta quando se pede de novo); 1 PDF sem texto, 1 arquivo .doc e 1 arquivo de 11 MB.',
    run: async (lot) => {
      const { account, api } = await aiFileCompany(lot, 'modelo917', 'ai_contract_template_import');
      await api.dispose();
      const manager = seedUserWithRoleDirect({ tenantId: account.tenantId, role: 'Manager', emailPrefix: `gestor917.${lot.id}` });
      noteOwnCompany(lot, 'Empresa para criar modelo por arquivo', account, ['"Criar modelo a partir do seu contrato" ligado na Central de IA', 'cada arquivo abaixo é para enviar nela, uma vez'], {
        for: ['CF-01', 'CF-02', 'CF-03', 'CE-01', 'CE-02', 'CE-03', 'CE-06'],
      });
      lot.note('Gestor da empresa do modelo por arquivo', `Login: ${manager.email} · Senha: ${manager.password}`, { for: ['CE-04'] });
      const three = 'cláusulas "Do objeto", "Do pagamento" e "Do cancelamento"';
      lot.note('Contrato em Word para criar o modelo', `${await templateDocx(lot, 'criar')} · ${three}`, { for: ['CF-01'] });
      lot.note('Contrato em Word para descartar', `${await templateDocx(lot, 'descartar')} · ${three}`, { for: ['CF-02'] });
      lot.note('Contrato em Word com uma cláusula para refazer', `${await templateDocx(lot, 'refazer', true)} · ${three} · a IA falha em "Do pagamento" e acerta no "Tentar de novo"`, { for: ['CF-03'] });
      lot.note('Contrato em Word para desmarcar tudo', `${await templateDocx(lot, 'desmarcar')} · ${three}`, { for: ['CE-01'] });
      lot.note('Contrato em Word com uma cláusula que falha', `${await templateDocx(lot, 'falha', true)} · ${three} · a IA falha em "Do pagamento"`, { for: ['CE-02'] });
      lot.note('PDF sem texto (digitalizado)', lotFile(lot, '9-17-sem-texto.pdf', pdfBytes([])), { for: ['CE-06'] });
      lot.note('Arquivo .doc', lotFile(lot, '9-17-antigo.doc', 'Contrato no formato antigo do Word.'), { for: ['CE-03'] });
      lot.note('Arquivo de 11 MB', lotFile(lot, '9-17-11mb.txt', Buffer.alloc(11 * 1024 * 1024, 0x20)), { for: ['CE-03'] });
    },
  },
  {
    flow: '9.15',
    summary: '1 modelo de contrato ativo cuja cláusula lista os pedidos obrigatórios do cliente, padrão de uma categoria de evento, com o contrato no aceite ligado; 6 orçamentos enviados dessa categoria, com o link do cliente: 1 com dois pedidos obrigatórios que a equipe vê, 1 com um recreador que o cliente não quer, 1 com um pedido só de preferência, 1 com um pedido obrigatório que só o gestor vê e 2 com a cor da roupa da equipe, para mudar enquanto o cliente lê; e 1 festa aceita sem contrato, com um pedido obrigatório.',
    run: noteRequestsInContract,
  },
];
