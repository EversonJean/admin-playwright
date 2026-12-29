import { randomUUID } from 'node:crypto';
import {
  apiCreateActivity,
  apiCreateClient,
  apiCreateCollaboratorLevel,
  apiCreatePackage,
  apiSetAiFeature,
  apiSetSettingParameter,
} from '../../helpers/api-entities';
import {
  apiAcceptPublicBudget,
  apiCreateBudget,
  apiSendBudget,
  createPublicApiContext,
  CreateBudgetInput,
  extractTokenFromPublicUrl,
  setupCommunityEvent,
} from '../../helpers/api-event-flow';
import { apiGetCompanyAddress, apiSetCompanySubdomain, CompanyAddressView, uniqueCompanyAddress } from '../../helpers/company-address';
import { apiRefuseBudget } from '../../helpers/counter-proposal';
import {
  createRoleWithoutPermissionsDirect,
  execSql,
  seedOutboundDispatchesDirect,
  seedUserWithRoleDirect,
} from '../../helpers/db-helper';
import { apiCancelEvent } from '../../helpers/event-history';
import {
  MarketingTemplate,
  PROMOTION_TEMPLATES,
  seedMarketingTemplateDirect,
  seedNegativeFeedbackDirect,
} from '../../helpers/promotion-messages';
import {
  ageCouponDirect,
  answerSurveyAsPromoterDirect,
  apiApplyCoupon,
  apiApproveClaim,
  apiCreatePaymentTemplate,
  apiCreatePromotion,
  apiCreateReferredClient,
  apiCreateReferredLead,
  apiGetReferralCode,
  apiInformCoupon,
  apiInviteToPost,
  apiIssueCoupon,
  apiRegisterPost,
  apiSubmitPost,
  completeDaysAgoDirect,
  createPublicUploadContext,
  expirePostInviteDirect,
  movePartyDirect,
  openConversationDirect,
  PAYMENT_TEMPLATES,
  PaymentTemplateInput,
  PromotionInput,
  setupPartyWithInstallments,
  storedPhoneDirect,
  TUESDAY_TO_THURSDAY,
} from '../../helpers/promotions';
import { tenantDayPlus } from '../../helpers/rain-plan';
import { assertOk } from '../../helpers/response';
import { setupAcceptedEvent, suggestedBirthdayCampaign } from '../../helpers/setup-flows';
import {
  activities,
  clients,
  extraCompanies,
  feature,
  leads,
  Named,
  noteBudgets,
  partners,
  SeededBudget,
  SeededClient,
  SentBudget,
  whatsappChannel,
} from '../lib/builders';
import { FlowSeed } from '../lib/flow';
import { Lot } from '../lib/lot';
import { noteClients, noteCompany, noteNamed, notePackages, notePartners, noteRoleUsers } from '../lib/notes';
import { brDate, dayPlus, randomPeople } from '../lib/random';

/** Cinco nomes deste tamanho mais o complemento de 1000 passam do teto do regulamento (19.1/CE-11). */
const LONG_NAME_LENGTH = 200;
const LONG_NAME_PACKAGES = 5;

/** A promoção do 19.1 que nasce com cupom emitido (19.1/CE-05). */
const WELCOME_PROMOTION = 'Boas-vindas';

/** A promoção da massa: o corpo da API, se nasce ativa e a frase do relatório do lote. */
type PromotionSheet = PromotionInput & { activate: boolean; detail: string };

/** As promoções do 19.1, na forma do `SavePromotionDto`: três ativas e três rascunhos. */
function promotionSheets(): PromotionSheet[] {
  const nextSeason = dayPlus(180);
  const welcomeEnd = dayPlus(90);
  const expired = dayPlus(-2);
  return [
    {
      name: 'Reserva antecipada',
      publicTitle: 'Reserve antes e pague menos',
      kind: 'EarlyBooking',
      benefit: { type: 'Percentage', percent: 10 },
      rule: { minDaysInAdvance: 60 },
      validFrom: dayPlus(0),
      validUntil: nextSeason,
      slotsTotal: 20,
      activate: true,
      detail: `10% para quem fecha com 60 dias de antecedência · 20 vagas · até ${brDate(nextSeason)}`,
    },
    {
      name: 'Volte sempre',
      publicTitle: 'Desconto para quem volta',
      kind: 'Rebooking',
      benefit: { type: 'FixedAmount', amount: 100 },
      rule: { minPastEvents: 1 },
      validFrom: dayPlus(0),
      validUntil: null,
      slotsTotal: null,
      activate: true,
      detail: 'R$ 100,00 para quem já fez 1 festa · sem limite de vagas · sem data de fim',
    },
    {
      name: WELCOME_PROMOTION,
      publicTitle: 'Sua primeira festa com a gente',
      kind: 'Advertised',
      benefit: { type: 'Percentage', percent: 5 },
      validFrom: dayPlus(0),
      validUntil: welcomeEnd,
      slotsTotal: 50,
      activate: true,
      detail: `5% · 50 vagas · até ${brDate(welcomeEnd)} · com cupom emitido, então travada para edição`,
    },
    {
      name: 'Brinde da equipe',
      publicTitle: 'Um presente para a sua festa',
      kind: 'Manual',
      benefit: { type: 'Gift', giftDescription: 'Algodão doce para as crianças' },
      validFrom: dayPlus(0),
      validUntil: null,
      slotsTotal: null,
      activate: false,
      detail: 'brinde de algodão doce',
    },
    {
      name: 'Queima de agenda',
      publicTitle: '30% para fechar a agenda',
      kind: 'Advertised',
      benefit: { type: 'Percentage', percent: 30 },
      validFrom: dayPlus(0),
      validUntil: null,
      slotsTotal: 5,
      activate: false,
      detail: '30%, acima do limite de 20% da empresa · 5 vagas · criada pelo dono',
    },
    {
      name: 'Promoção que passou',
      publicTitle: 'Festa do mês passado',
      kind: 'Advertised',
      benefit: { type: 'Percentage', percent: 5 },
      validFrom: dayPlus(-30),
      validUntil: expired,
      slotsTotal: null,
      activate: false,
      detail: `5% · validade vencida em ${brDate(expired)}`,
    },
  ];
}

/** As promoções do 19.2, todas ativas: uma de anúncio, duas da equipe e uma por regra, que não aceita cupom. */
function couponPromotionSheets(): PromotionSheet[] {
  const adEnd = dayPlus(90);
  const base = { validFrom: dayPlus(0), validUntil: null, slotsTotal: null, activate: true };
  return [
    {
      ...base,
      name: 'Dia das Crianças',
      publicTitle: 'Festa do Dia das Crianças com desconto',
      kind: 'Advertised',
      benefit: { type: 'Percentage', percent: 15 },
      validUntil: adEnd,
      detail: `de anúncio, 15% · até ${brDate(adEnd)}`,
    },
    {
      ...base,
      name: 'Cupom de agradecimento',
      publicTitle: 'Obrigado por festejar com a gente',
      kind: 'Manual',
      benefit: { type: 'FixedAmount', amount: 100 },
      detail: 'concedida pela equipe, R$ 100,00 · cada cliente já tem o cupom dele',
    },
    {
      ...base,
      name: 'Pedido de desculpas',
      publicTitle: 'Um desconto para a próxima festa',
      kind: 'Manual',
      benefit: { type: 'FixedAmount', amount: 150 },
      detail: 'concedida pela equipe, R$ 150,00 · sem cupom ainda',
    },
    {
      ...base,
      name: 'Volte sempre',
      publicTitle: 'Desconto para quem volta',
      kind: 'Rebooking',
      benefit: { type: 'FixedAmount', amount: 50 },
      rule: { minPastEvents: 1 },
      detail: 'por regra, R$ 50,00 · não aceita cupom',
    },
  ];
}

/** Um endereço por empresa, gravado uma vez: outro fluxo do mesmo lote pode ter definido. */
export async function publicAddress(lot: Lot): Promise<CompanyAddressView> {
  const company = await apiGetCompanyAddress(lot.api);
  return company.subdomain ? company : apiSetCompanySubdomain(lot.api, uniqueCompanyAddress('cupons'));
}

/** O cupom de cada cliente do 19.2: não informado, informado e perto de vencer, e vencido. */
async function thankYouCoupons(lot: Lot, promotionId: string): Promise<void> {
  const [first, second, third] = await clients(lot);
  const soon = dayPlus(10);
  const expired = dayPlus(-5);

  const uninformed = await apiIssueCoupon(lot.api, promotionId, 'personal', { clientId: first!.id, expiresOn: dayPlus(60) });
  ageCouponDirect(uninformed.id, 3);
  lot.note(`Cupom do Cliente 1: ${uninformed.code}`, `${first!.name} · emitido há 3 dias, não informado · até ${brDate(dayPlus(60))}`);

  const informed = await apiIssueCoupon(lot.api, promotionId, 'personal', { clientId: second!.id, expiresOn: soon });
  await apiInformCoupon(lot.api, informed);
  lot.note(`Cupom do Cliente 2: ${informed.code}`, `${second!.name} · informado pessoalmente · até ${brDate(soon)}`);

  const old = await apiIssueCoupon(lot.api, promotionId, 'personal', { clientId: third!.id, expiresOn: soon });
  await apiInformCoupon(lot.api, old);
  ageCouponDirect(old.id, 20, expired);
  lot.note(`Cupom do Cliente 3: ${old.code}`, `${third!.name} · vencido em ${brDate(expired)}`);
}

export async function createPromotion(lot: Lot, sheet: PromotionSheet): Promise<string> {
  const { activate, detail, ...input } = sheet;
  const id = await apiCreatePromotion(lot.api, input, { activate });
  lot.note(`Promoção ${activate ? 'ativa' : 'em rascunho'}: ${sheet.name}`, `${detail} · endereço /app/promotions/${id}`);
  return id;
}

/** A primeira data a partir de hoje + `from` dias que cai no dia da semana (0 = domingo). */
function nextWeekday(from: number, weekday: number): string {
  const first = new Date(`${dayPlus(from)}T12:00:00Z`).getUTCDay();
  return dayPlus(from + ((weekday - first + 7) % 7));
}

type CodedPromotionSheet = PromotionSheet & { code?: string };

/** Cria as promoções com o código público de cada uma; a da equipe ganha um cupom pessoal do Cliente 1. */
async function createPromotionsWithCodes(lot: Lot, sheets: CodedPromotionSheet[], expiredCode: string): Promise<void> {
  const [first] = await clients(lot);
  for (const { code, ...sheet } of sheets) {
    const id = await createPromotion(lot, sheet);
    if (sheet.kind === 'Manual') {
      const personal = await apiIssueCoupon(lot.api, id, 'personal', { clientId: first!.id, expiresOn: dayPlus(60) });
      lot.note(`Cupom do Cliente 1: ${personal.code}`, `${first!.name} · da promoção "${sheet.name}" · até ${brDate(dayPlus(60))}`);
    }
    if (!code) continue;
    const coupon = await apiIssueCoupon(lot.api, id, 'public', { code, channel: 'Instagram' });
    if (code === expiredCode) ageCouponDirect(coupon.id, 20, dayPlus(-1));
    lot.note(`Código público: ${coupon.code}`, `da promoção "${sheet.name}"`);
  }
}

/** As promoções do 19.3, todas ativas, com o código público de cada uma (sem código: por regra ou pessoal). */
function budgetPromotionSheets(): CodedPromotionSheet[] {
  const start = dayPlus(20);
  const base = { validFrom: dayPlus(0), validUntil: null, slotsTotal: null, activate: true };
  const fixed = { type: 'FixedAmount', amount: 100 };
  return [
    {
      ...base,
      name: 'Festa na semana',
      publicTitle: 'Festa de terça a quinta',
      kind: 'EventDateRule',
      benefit: { type: 'Percentage', percent: 15 },
      rule: { daysOfWeek: TUESDAY_TO_THURSDAY },
      detail: 'por regra, 15% · festa de terça a quinta',
    },
    {
      ...base,
      name: 'Pedido de desculpas',
      publicTitle: 'Um desconto para a próxima festa',
      kind: 'Manual',
      benefit: { type: 'FixedAmount', amount: 150 },
      detail: 'concedida pela equipe, R$ 150,00',
    },
    { ...base, name: 'Anúncio', publicTitle: 'R$ 100 na sua festa', kind: 'Advertised', benefit: fixed, code: 'FESTA100', detail: 'de anúncio, R$ 100,00 · um uso por cliente' },
    {
      ...base,
      name: 'Anúncio da semana',
      publicTitle: 'Semana com desconto',
      kind: 'Advertised',
      benefit: fixed,
      restrictions: { daysOfWeek: TUESDAY_TO_THURSDAY },
      code: 'SEMANA100',
      detail: 'de anúncio, R$ 100,00 · só festa de terça a quinta',
    },
    { ...base, name: 'Doce de presente', publicTitle: 'Um doce para a sua festa', kind: 'Advertised', benefit: { type: 'Gift', giftDescription: 'Algodão doce' }, code: 'DOCE', detail: 'de anúncio, brinde de algodão doce' },
    { ...base, name: 'Vaga única', publicTitle: 'Só para o primeiro', kind: 'Advertised', benefit: fixed, slotsTotal: 1, code: 'VAGAUNICA', detail: 'de anúncio, R$ 100,00 · 1 vaga' },
    { ...base, name: 'Uma por dia', publicTitle: 'Uma festa por dia', kind: 'Advertised', benefit: fixed, maxPerEventDate: 1, code: 'UMAPORDIA', detail: 'de anúncio, R$ 100,00 · 1 festa promocional por data' },
    {
      ...base,
      name: 'Primeira festa',
      publicTitle: 'Sua primeira festa com a gente',
      kind: 'Advertised',
      benefit: fixed,
      restrictions: { audience: 'NewClientsOnly' },
      code: 'PRIMEIRA',
      detail: 'de anúncio, R$ 100,00 · só clientes novos',
    },
    { ...base, name: 'Festa grande', publicTitle: 'Festa grande com desconto', kind: 'Advertised', benefit: { ...fixed, minSubtotal: 1500 }, code: 'FESTAGRANDE', detail: 'de anúncio, R$ 100,00 · a partir de R$ 1.500,00' },
    { ...base, name: 'Próxima temporada', publicTitle: 'Próxima temporada', kind: 'Advertised', benefit: fixed, validFrom: start, code: 'TEMPORADA', detail: `de anúncio, R$ 100,00 · só começa em ${brDate(start)}` },
    { ...base, name: 'Promoção antiga', publicTitle: 'Desconto que passou', kind: 'Advertised', benefit: fixed, code: 'VENCIDO', detail: 'de anúncio, R$ 100,00 · código vencido ontem' },
    { ...base, name: 'Reserva parada', publicTitle: 'Desconto reservado', kind: 'Advertised', benefit: fixed, code: 'PRAZO', detail: 'de anúncio, R$ 100,00 · já aplicada no orçamento 8' },
  ];
}

/** As atividades de R$ 50,00 e de R$ 20,00 por criança do 19.3 e do 19.4, com os níveis de colaborador. */
function budgetActivities(lot: Lot): Promise<{ regular: Named; cheap: Named }> {
  return lot.once('promotionBudgetsSetup', async () => {
    // Os níveis dão o custo de R$ 250,00 da equipe, que o 19.3/CE-14 e o 19.4/CE-06 usam para o prejuízo.
    await apiCreateCollaboratorLevel(lot.api, { name: 'Júnior', order: 1, baseValue: 100, canLead: false });
    await apiCreateCollaboratorLevel(lot.api, { name: 'Pleno', order: 2, baseValue: 150, canLead: true });
    const names = { regular: `Oficina de R$ 50 ${lot.id}`, cheap: `Oficina de R$ 20 ${lot.id}` };
    return {
      regular: { id: (await apiCreateActivity(lot.api, { name: names.regular, price: 50 })).id, name: names.regular },
      cheap: { id: (await apiCreateActivity(lot.api, { name: names.cheap, price: 20 })).id, name: names.cheap },
    };
  });
}

/** Os 9 rascunhos do 19.3: R$ 50,00 ou R$ 20,00 por criança, 20 crianças, equipe sem cobrança. */
async function promotionBudgets(lot: Lot): Promise<SeededBudget[]> {
  const [first, second, third] = await clients(lot);
  const [salon] = await partners(lot);
  const { regular, cheap } = await budgetActivities(lot);
  noteNamed(lot, 'Atividade', [regular, cheap], (_, i) => `R$ ${[50, 20][i]},00 por criança`);

  const [wednesday, saturday] = [nextWeekday(30, 3), nextWeekday(30, 6)];
  const nextWednesday = nextWeekday(37, 3);
  const drafts: Array<{ client: { id: string; name: string }; eventDate: string; label: string; activity?: typeof cheap; input?: Partial<CreateBudgetInput> }> = [
    { client: first!, eventDate: wednesday, label: 'quarta-feira, R$ 1.000,00' },
    { client: second!, eventDate: nextWednesday, label: 'quarta-feira, R$ 1.000,00' },
    { client: third!, eventDate: saturday, label: 'sábado, R$ 1.000,00' },
    { client: second!, eventDate: saturday, label: 'no mesmo sábado do orçamento 3, R$ 400,00', activity: cheap },
    { client: first!, eventDate: nextWednesday, label: 'evento comunitário', input: { chargeMode: 'Community' } },
    { client: salon!, eventDate: nextWednesday, label: 'venda via parceiro', input: { partnerSale: { endCustomerName: 'Família da festa' } } },
    { client: second!, eventDate: nextWeekday(44, 3), label: 'semanal, com 3 datas', input: { recurrence: { daysOfWeek: ['Wednesday'], occurrenceCount: 3 } } },
    { client: third!, eventDate: nextWeekday(44, 6), label: 'com o cupom PRAZO, cuja reserva já venceu' },
    { client: first!, eventDate: nextWeekday(44, 6), label: 'sábado, R$ 1.000,00' },
  ];
  const venue = 'Salão do bairro, sem endereço no mapa';
  const budgets: SeededBudget[] = [];
  for (const { client, eventDate, label, activity = regular, input } of drafts) {
    const { id } = await apiCreateBudget(lot.api, {
      clientId: client.id,
      activityIds: [activity.id],
      eventDate,
      childrenCount: 20,
      teamSize: 2,
      teamPricePerCollaborator: 0,
      eventLocation: venue,
      ...input,
    });
    budgets.push({ id, clientName: client.name, eventDate, venue, activityName: `${activity.name} · ${label}` });
  }
  return budgets;
}

/** As promoções do 19.4, todas ativas; códigos diferentes dos do 19.3, porque o código é único na empresa. */
function clientCouponSheets(): CodedPromotionSheet[] {
  const base = { kind: 'Advertised' as const, validFrom: dayPlus(0), validUntil: null, slotsTotal: null, activate: true };
  const fixed = { type: 'FixedAmount', amount: 100 };
  const adEnd = dayPlus(90);
  return [
    {
      ...base,
      name: 'Anúncio do Dia das Crianças',
      publicTitle: 'Festa do Dia das Crianças com desconto',
      benefit: { type: 'Percentage', percent: 15 },
      validUntil: adEnd,
      slotsTotal: 20,
      showRemainingSlots: true,
      code: 'DIADASCRIANCAS',
      detail: `de anúncio, 15% · 20 vagas, mostradas ao cliente · até ${brDate(adEnd)}`,
    },
    { ...base, name: 'Última vaga', publicTitle: 'Só para o primeiro da fila', benefit: fixed, slotsTotal: 1, code: 'ULTIMAVAGA', detail: 'de anúncio, R$ 100,00 · 1 vaga, já ocupada por um rascunho' },
    { ...base, name: 'Festa acima de R$ 1.500', publicTitle: 'Desconto para festa grande', benefit: { ...fixed, minSubtotal: 1500 }, code: 'ACIMADE1500', detail: 'de anúncio, R$ 100,00 · a partir de R$ 1.500,00' },
    {
      ...base,
      name: 'Meio da semana',
      publicTitle: 'Desconto no meio da semana',
      benefit: fixed,
      restrictions: { daysOfWeek: TUESDAY_TO_THURSDAY },
      code: 'MEIODASEMANA',
      detail: 'de anúncio, R$ 100,00 · só festa de terça a quinta',
    },
    { ...base, name: 'Desconto enorme', publicTitle: 'Quase de graça', benefit: { type: 'FixedAmount', amount: 900 }, code: 'QUASEGRATIS', detail: 'de anúncio, R$ 900,00 · deixa a festa de R$ 1.000,00 no prejuízo' },
    { ...base, name: 'Anúncio do mês passado', publicTitle: 'Desconto que passou', benefit: fixed, code: 'MESPASSADO', detail: 'de anúncio, R$ 100,00 · código vencido ontem' },
    {
      ...base,
      name: 'Presente de cliente',
      publicTitle: 'Um presente para a sua próxima festa',
      kind: 'Manual',
      benefit: { type: 'FixedAmount', amount: 150 },
      detail: 'concedida pela equipe, R$ 150,00',
    },
  ];
}

/** Os 6 orçamentos enviados do 19.4, de R$ 1.000,00 e 20 crianças, e o rascunho que ocupa a vaga do ULTIMAVAGA. */
async function clientCouponBudgets(lot: Lot): Promise<{ sent: SentBudget[]; holder: SeededBudget }> {
  const [first, second, third] = await clients(lot);
  const { regular } = await budgetActivities(lot);
  noteNamed(lot, 'Atividade', [regular], () => 'R$ 50,00 por criança');
  const venue = 'Salão do bairro, sem endereço no mapa';
  const create = async (
    client: { id: string; name: string },
    eventDate: string,
    label: string,
    input?: Partial<CreateBudgetInput>,
  ): Promise<SeededBudget> => {
    const { id } = await apiCreateBudget(lot.api, {
      clientId: client.id,
      activityIds: [regular.id],
      eventDate,
      childrenCount: 20,
      teamSize: 2,
      teamPricePerCollaborator: 0,
      eventLocation: venue,
      ...input,
    });
    return { id, clientName: client.name, eventDate, venue, activityName: `${regular.name} · ${label}` };
  };

  const saturday = nextWeekday(51, 6);
  const byManager = await create(third!, nextWeekday(58, 3), 'quarta-feira, com o cupom MEIODASEMANA aplicado pela equipe');
  await apiApplyCoupon(lot.api, byManager.id, 'MEIODASEMANA');
  const expired = await create(first!, nextWeekday(65, 6), 'validade vencida ontem');
  const drafts = [
    await create(first!, saturday, 'sem promoção'),
    await create(second!, nextWeekday(58, 6), 'sem promoção'),
    await create(third!, nextWeekday(65, 6), 'sem promoção'),
    byManager,
    expired,
    await create(second!, nextWeekday(65, 3), 'evento comunitário', { chargeMode: 'Community' }),
  ];
  const sent: SentBudget[] = [];
  for (const draft of drafts) sent.push({ ...draft, publicUrl: (await apiSendBudget(lot.api, draft.id)).publicUrl });
  // A API só aceita validade no futuro.
  execSql(`UPDATE "Budgets" SET "ValidUntil" = '${dayPlus(-1)}' WHERE "Id" = '${expired.id}';`);

  const holder = await create(third!, nextWeekday(72, 6), 'ocupa a única vaga do cupom ULTIMAVAGA');
  await apiApplyCoupon(lot.api, holder.id, 'ULTIMAVAGA');
  return { sent, holder };
}

/**
 * Três pedidos com cupom que era válido no envio. O cupom vai direto no banco: só o
 * formulário público o grava, e ele aceita 5 chamadas por minuto na aplicação de desenvolvimento.
 */
async function leadsWithCoupon(lot: Lot): Promise<void> {
  const codes = ['DIADASCRIANCAS', 'ULTIMAVAGA', 'ACIMADE1500'];
  const list = await leads(lot, 40);
  list.forEach((lead, i) => {
    execSql(`UPDATE "Leads" SET "CouponCode" = '${codes[i]}', "CouponCheckOutcome" = 'Valid' WHERE "Id" = '${lead.id}';`);
    lot.note(
      `Lead ${i + 1}: ${lead.name}`,
      `situação Novo · WhatsApp ${lead.phone} · data desejada ${brDate(lead.desiredDate!)}, 10 crianças · informou o cupom ${codes[i]}`,
    );
  });
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAY_LABELS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

/** Prazo para enviar o post nas promoções do 19.5: longo, para a massa servir por semanas. */
const POST_WINDOW_DAYS = 30;

interface SocialPostPromotions {
  coupon: string;
  installment: string;
  weekday: string;
  onePerClient: string;
}

/** As quatro promoções "Postou, ganhou" do 19.5, todas ativas e de R$ 100,00. */
async function socialPostPromotions(lot: Lot): Promise<SocialPostPromotions> {
  // As festas realizadas da massa são de 1 a 5 dias atrás: nenhuma cai no dia da semana de hoje.
  const weekday = new Date(`${dayPlus(0)}T12:00:00Z`).getUTCDay();
  const base = {
    kind: 'SocialPost' as const,
    benefit: { type: 'FixedAmount', amount: 100 },
    rule: {
      requiredHandle: 'suaempresa',
      requiredHashtag: 'festafeliz',
      acceptStory: true,
      acceptFeed: true,
      submissionWindowDays: POST_WINDOW_DAYS,
    },
    maxPerClient: 10,
    validFrom: dayPlus(-60),
    validUntil: null,
    slotsTotal: null,
    activate: true,
  };
  return {
    coupon: await createPromotion(lot, {
      ...base,
      name: 'Poste e ganhe cupom',
      publicTitle: 'Poste a sua festa e ganhe',
      detail: `R$ 100,00 em cupom para a próxima festa · ${POST_WINDOW_DAYS} dias para enviar o post`,
    }),
    installment: await createPromotion(lot, {
      ...base,
      name: 'Poste e abata a parcela',
      publicTitle: 'Poste a sua festa e pague menos',
      delivery: 'OpenInstallment',
      detail: 'R$ 100,00 de desconto na parcela em aberto',
    }),
    weekday: await createPromotion(lot, {
      ...base,
      name: 'Poste a festa do dia certo',
      publicTitle: 'Festa no dia certo paga menos',
      delivery: 'OpenInstallment',
      restrictions: { daysOfWeek: [WEEKDAYS[weekday]!] },
      detail: `R$ 100,00 de desconto na parcela, só para festa de ${WEEKDAY_LABELS[weekday]} · nenhuma festa realizada da massa cai nesse dia`,
    }),
    onePerClient: await createPromotion(lot, {
      ...base,
      name: 'Um post por cliente',
      publicTitle: 'Um presente pelo seu post',
      maxPerClient: 1,
      detail: 'R$ 100,00 em cupom, um por cliente · o Cliente 3 já ganhou o dele',
    }),
  };
}

/** `completeDaysAgoDirect` com a data da massa. */
export function completeDaysAgo(eventId: string, daysAgo: number): void {
  completeDaysAgoDirect(eventId, daysAgo, dayPlus);
}

/** Festa aceita de R$ 1.000,00, com duas parcelas de R$ 500,00; `paid` quita as duas. */
export async function partyWithInstallments(
  lot: Lot,
  clientId: string,
  options: { paid?: boolean; budget?: Partial<CreateBudgetInput> } = {},
): Promise<string> {
  const { regular } = await budgetActivities(lot);
  return setupPartyWithInstallments(lot.api, { clientId, activityId: regular.id, dayPlus, ...options });
}

/** As 16 festas do 19.5 e a participação de cada uma, no estado em que os cenários começam. */
async function socialPostParties(lot: Lot, promotions: SocialPostPromotions): Promise<void> {
  const [first, second, third] = await clients(lot);
  const [salon] = await partners(lot);
  const { regular } = await budgetActivities(lot);
  noteNamed(lot, 'Atividade', [regular], () => 'R$ 50,00 por criança');

  let number = 0;
  const note = (clientName: string, day: string, detail: string): void =>
    lot.note(`Festa ${++number}: ${clientName}`, `${brDate(day)} · ${detail}`);
  const completed = async (client: Named, daysAgo: number, detail: string, paid = false): Promise<string> => {
    const eventId = await partyWithInstallments(lot, client.id, { paid });
    completeDaysAgo(eventId, daysAgo);
    note(client.name, dayPlus(-daysAgo), `realizada · ${paid ? 'quitada' : 'duas parcelas de R$ 500,00 em aberto'} · ${detail}`);
    return eventId;
  };

  await completed(first!, 1, 'sem convite');
  await completed(second!, 1, 'sem convite');
  await completed(third!, 1, 'sem convite');

  const publicApi = await createPublicUploadContext();
  try {
    const toApprove = await apiInviteToPost(lot.api, promotions.coupon, await completed(first!, 2, 'para conferir em "Poste e ganhe cupom", enviada pelo cliente com link, @ e print'));
    await apiSubmitPost(publicApi, toApprove, 'https://www.instagram.com/p/festa-4', '@cliente.da.festa');
    lot.note('Link do convite da festa 4', toApprove.url);
    await apiRegisterPost(lot.api, promotions.installment, await completed(second!, 2, 'para conferir em "Poste e abata a parcela"'), 'https://www.instagram.com/p/festa-5');
    await apiRegisterPost(lot.api, promotions.installment, await completed(third!, 2, 'para conferir em "Poste e abata a parcela"', true), 'https://www.instagram.com/p/festa-6');
    await apiRegisterPost(lot.api, promotions.coupon, await completed(first!, 3, 'para conferir em "Poste e ganhe cupom"'), 'https://www.instagram.com/p/festa-7');

    const toSend = await apiInviteToPost(lot.api, promotions.coupon, await completed(second!, 3, 'convidada em "Poste e ganhe cupom"'));
    lot.note('Link do convite da festa 8', toSend.url);
    const overdue = await apiInviteToPost(lot.api, promotions.coupon, await completed(third!, 3, `convidada em "Poste e ganhe cupom", com o prazo vencido em ${brDate(dayPlus(-1))}`));
    expirePostInviteDirect(overdue.claim.id, dayPlus(-1));
    lot.note('Link do convite da festa 9, com o prazo vencido', overdue.url);
    const toRenew = await apiInviteToPost(lot.api, promotions.coupon, await completed(first!, 4, 'convidada em "Poste e ganhe cupom"'));
    lot.note('Link do convite da festa 10', toRenew.url);

    const approved = await apiInviteToPost(lot.api, promotions.onePerClient, await completed(third!, 4, 'aprovada com cupom em "Um post por cliente"'));
    await apiSubmitPost(publicApi, approved, 'https://www.instagram.com/p/festa-11', '@festa.aprovada');
    await apiApproveClaim(lot.api, approved.claim.id, { expiresOn: dayPlus(90) });
    lot.note('Link do convite da festa 11, já aprovado', approved.url);
  } finally {
    await publicApi.dispose();
  }

  await partyWithInstallments(lot, first!.id);
  note(first!.name, dayPlus(20), 'agendada');
  const community = await setupCommunityEvent(lot.api, { eventDate: dayPlus(20), activityIds: [regular.id] });
  completeDaysAgo(community.eventId, 5);
  note('evento comunitário', dayPlus(-5), 'realizada · o cliente começa com "Escola"');
  const partnerParty = await partyWithInstallments(lot, salon!.id, { budget: { partnerSale: { endCustomerName: 'Família da festa' } } });
  completeDaysAgo(partnerParty, 5);
  note(salon!.name, dayPlus(-5), 'realizada · venda via parceiro');
  await completed(second!, POST_WINDOW_DAYS + 10, 'fora do prazo de todas as promoções');

  const seriesDate = dayPlus(20);
  const seriesDay = WEEKDAYS[new Date(`${seriesDate}T12:00:00Z`).getUTCDay()]!;
  const series = await setupAcceptedEvent(lot.api, {
    clientId: first!.id,
    activityIds: [regular.id],
    budget: {
      eventDate: seriesDate,
      childrenCount: 20,
      teamSize: 2,
      teamPricePerCollaborator: 0,
      eventLocation: 'Salão do bairro, sem endereço no mapa',
      recurrence: { daysOfWeek: [seriesDay], occurrenceCount: 2 },
    },
  });
  completeDaysAgo(series.eventId, 5);
  note(first!.name, dayPlus(-5), 'realizada · festa de série, de um orçamento que se repete');
}

/** Dias depois da festa em que o "Volte sempre" do 19.6 libera o cupom: longe das festas do 19.5. */
const RETURN_AFTER_DAYS = 10;

/** As 8 festas do 19.6: quatro com direito ao cupom e quatro que ficam de fora. */
async function returnParties(lot: Lot): Promise<void> {
  const [first, second, third] = await clients(lot);
  const [salon] = await partners(lot);
  const { regular } = await budgetActivities(lot);
  noteNamed(lot, 'Atividade', [regular], () => 'R$ 50,00 por criança');

  let number = 0;
  const note = (clientName: string, daysAgo: number, detail: string): void =>
    lot.note(`Festa ${++number}: ${clientName}`, `${brDate(dayPlus(-daysAgo))} · realizada · ${detail}`);
  const completed = async (client: Named, daysAgo: number, detail: string): Promise<void> => {
    completeDaysAgo(await partyWithInstallments(lot, client.id), daysAgo);
    note(client.name, daysAgo, detail);
  };

  await completed(first!, RETURN_AFTER_DAYS, 'com direito ao cupom');
  await completed(second!, RETURN_AFTER_DAYS, 'com direito ao cupom');
  await completed(third!, RETURN_AFTER_DAYS, 'com direito ao cupom');
  await completed(second!, RETURN_AFTER_DAYS + 1, 'com direito ao cupom · a outra festa do mesmo cliente');
  await completed(first!, 3, `recente demais: o cupom sai ${RETURN_AFTER_DAYS} dias depois da festa`);
  await completed(third!, 30, 'antiga demais: o prazo para emitir passou');

  const community = await setupCommunityEvent(lot.api, { eventDate: dayPlus(20), activityIds: [regular.id] });
  completeDaysAgo(community.eventId, RETURN_AFTER_DAYS);
  note('evento comunitário', RETURN_AFTER_DAYS, 'o cliente começa com "Escola"');
  const partnerParty = await partyWithInstallments(lot, salon!.id, { budget: { partnerSale: { endCustomerName: 'Família da festa' } } });
  completeDaysAgo(partnerParty, RETURN_AFTER_DAYS);
  note(salon!.name, RETURN_AFTER_DAYS, 'venda via parceiro');
}

/** As duas "Volte sempre" do 19.6. Depois das festas: o ciclo que avisa e emite passa uma vez por dia. */
async function returnPromotions(lot: Lot): Promise<void> {
  const base = {
    kind: 'PostEventReturn' as const,
    publicTitle: 'Desconto na sua próxima festa',
    validFrom: dayPlus(-60),
    validUntil: null,
    slotsTotal: null,
    activate: true,
  };
  await createPromotion(lot, {
    ...base,
    name: 'Cupom de retorno',
    benefit: { type: 'FixedAmount', amount: 100 },
    rule: { issueAfterDays: RETURN_AFTER_DAYS, autoIssue: false },
    detail: `"Volte sempre", R$ 100,00 · ${RETURN_AFTER_DAYS} dias depois da festa · emitida pela equipe`,
  });
  await createPromotion(lot, {
    ...base,
    name: 'Retorno automático',
    benefit: { type: 'FixedAmount', amount: 50 },
    rule: { issueAfterDays: RETURN_AFTER_DAYS, autoIssue: true },
    detail: `"Volte sempre", R$ 50,00 · ${RETURN_AFTER_DAYS} dias depois da festa · emitida sozinha`,
  });
}

/** Rascunho de R$ 1.000,00: 20 crianças a R$ 50,00, equipe sem cobrança. */
async function plainBudget(lot: Lot, clientId: string, eventDate: string, input: Partial<CreateBudgetInput> = {}): Promise<string> {
  const { regular } = await budgetActivities(lot);
  const { id } = await apiCreateBudget(lot.api, {
    clientId,
    activityIds: [regular.id],
    eventDate,
    childrenCount: 20,
    teamSize: 2,
    teamPricePerCollaborator: 0,
    eventLocation: 'Salão do bairro, sem endereço no mapa',
    ...input,
  });
  return id;
}

/** A "Indique e ganhe" do 19.6: três leads indicados, quatro amigos com orçamento e um cliente sem indicação. */
async function referrals(lot: Lot): Promise<void> {
  const [first, second, third] = await clients(lot);
  await createPromotion(lot, {
    name: 'Traga um amigo',
    publicTitle: 'Boas-vindas de quem foi indicado',
    kind: 'Referral',
    benefit: { type: 'FixedAmount', amount: 100 },
    rule: { welcomeBenefit: { type: 'FixedAmount', amount: 80 } },
    validFrom: dayPlus(-60),
    validUntil: null,
    slotsTotal: null,
    activate: true,
    detail: '"Indique e ganhe", R$ 100,00 em cupom para quem indica, um por cliente, e R$ 80,00 para o amigo',
  });

  const codes: Array<{ code: string; url: string }> = [];
  for (const [i, client] of [first!, second!, third!].entries()) {
    const referral = await apiGetReferralCode(lot.api, client.id);
    codes.push(referral);
    lot.note(`Código de indicação do Cliente ${i + 1}: ${referral.code}`, client.name);
  }
  const [ofFirst, ofSecond, ofThird] = codes;
  lot.note('Link de indicação do Cliente 1', ofFirst!.url);
  lot.note('Link de indicação com um código que não existe', ofFirst!.url.replace(ofFirst!.code, 'NAO-EXISTE'));

  const people = randomPeople(lot.rng, lot.id, 7, 'indicado');
  for (const [i, friend] of people.slice(0, 3).entries()) {
    await apiCreateReferredLead(lot.api, friend, ofSecond!.code);
    lot.note(`Lead ${i + 1}: ${friend.name}`, `WhatsApp ${friend.phone} · indicado pelo Cliente 2`);
  }

  const [rewarded, overLimit, weekly, samePhone] = people.slice(3);
  const accepted = await plainBudget(lot, await apiCreateReferredClient(lot.api, rewarded!, ofThird!.code), nextWeekday(30, 6));
  await assertOk(await lot.api.post(`/api/budgets/${accepted}/accept`), 'fechar o orçamento do amigo indicado');
  lot.note(`Amigo 1: ${rewarded!.name}`, 'indicado pelo Cliente 3 · já fechou a festa, e o Cliente 3 já ganhou o cupom');

  const noteDraft = (label: string, detail: string, budgetId: string): void =>
    lot.note(label, `${detail} · orçamento em rascunho, R$ 1.000,00 por festa · endereço /app/budgets/${budgetId}`);
  noteDraft(
    `Amigo 2: ${overLimit!.name}`,
    'indicado pelo Cliente 3',
    await plainBudget(lot, await apiCreateReferredClient(lot.api, overLimit!, ofThird!.code), nextWeekday(37, 6)),
  );
  noteDraft(
    `Amigo 3: ${weekly!.name}`,
    'indicado pelo Cliente 2 · festa semanal, com 3 datas',
    await plainBudget(lot, await apiCreateReferredClient(lot.api, weekly!, ofSecond!.code), nextWeekday(30, 3), {
      recurrence: { daysOfWeek: ['Wednesday'], occurrenceCount: 3 },
    }),
  );
  noteDraft(
    `Amigo 4: ${samePhone!.name}`,
    `WhatsApp ${samePhone!.phone} · indicado pelo Cliente 2`,
    await plainBudget(lot, await apiCreateReferredClient(lot.api, samePhone!, ofSecond!.code), nextWeekday(44, 6)),
  );
  noteDraft('Orçamento sem indicação', `${first!.name}, o Cliente 1`, await plainBudget(lot, first!.id, nextWeekday(51, 6)));
}

/** Festas do 19.7 que recebem a oferta: 5 dias atrás. As de quem deu nota 9 ou 10 ficam fora dos "últimos 10 dias". */
const OFFER_PARTY_DAYS_AGO = 5;
const PROMOTER_PARTY_DAYS_AGO = 20;
const BIRTHDAY_PARTY_DAYS_AGO = 45;

interface MessageTemplates {
  offer: string;
  delivery: string;
  postInvite: string;
  birthday: string;
}

/** Os modelos do 19.7. O catálogo é da plataforma: o nome leva o lote, e o vínculo é só da empresa dele. */
async function messageTemplates(lot: Lot): Promise<MessageTemplates> {
  await whatsappChannel(lot);
  const create = (template: MarketingTemplate, detail: string): string => {
    const name = `${template.name}_${lot.id}`;
    const id = seedMarketingTemplateDirect(lot.company.tenantId, { ...template, name });
    lot.note(`Modelo de mensagem: ${name}`, detail);
    return id;
  };
  const templates = {
    offer: create(PROMOTION_TEMPLATES.offer, 'da oferta, com gancho e validade'),
    delivery: create(PROMOTION_TEMPLATES.delivery, 'da entrega do cupom'),
    postInvite: create(PROMOTION_TEMPLATES.postInvite, 'do convite para postar'),
    birthday: create(PROMOTION_TEMPLATES.birthday, 'do aniversário com cupom'),
  };
  create(
    { name: 'sem_validade', body: 'Oi, {{1}}! {{2}} Use o código {{3}}.', variables: ['nome', 'mensagem', 'codigo'] },
    'com código e sem validade, para as recusas da Festa de novo',
  );
  create(
    { name: 'cupom_sem_validade', body: 'Oi, {{1}}! {{2}} Use o código {{3}}.', variables: ['primeiro_nome', 'beneficio', 'codigo'] },
    'com código e sem validade, para a recusa da promoção',
  );
  create(
    { name: 'variavel_estranha', body: 'Oi! {{1}} Desconto de {{2}}.', variables: ['mensagem', 'desconto'] },
    'com a variável "desconto", que ninguém preenche',
  );
  return templates;
}

/** As promoções do 19.7; devolve o id de cada uma pelo nome. */
async function messagePromotions(lot: Lot, templates: MessageTemplates): Promise<Map<string, string>> {
  const base = { validFrom: dayPlus(-60), validUntil: null, slotsTotal: null, activate: true };
  const fixed = { type: 'FixedAmount', amount: 100 };
  const offer = [{ purpose: 'Offer', templateId: templates.offer }];
  const end = dayPlus(90);
  const start = dayPlus(30);
  const sheets: PromotionSheet[] = [
    { ...base, name: 'Volte a festejar', publicTitle: 'Desconto para a próxima festa', kind: 'Advertised', benefit: { type: 'Percentage', percent: 10 }, validUntil: end, messageTemplates: offer, detail: `de anúncio, 10% · até ${brDate(end)} · com o modelo da oferta` },
    {
      ...base,
      name: 'Cupom de agradecimento',
      publicTitle: 'Obrigado por festejar com a gente',
      kind: 'Manual',
      benefit: fixed,
      messageTemplates: [{ purpose: 'CouponDelivery', templateId: templates.delivery }],
      detail: 'concedida pela equipe, R$ 100,00 · com o modelo da entrega do cupom',
    },
    {
      ...base,
      name: 'Poste e ganhe cupom',
      publicTitle: 'Poste a sua festa e ganhe',
      kind: 'SocialPost',
      benefit: fixed,
      rule: { requiredHandle: 'suaempresa', requiredHashtag: 'festafeliz', acceptStory: true, acceptFeed: true, submissionWindowDays: 30 },
      messageTemplates: [{ purpose: 'SocialPostInvite', templateId: templates.postInvite }],
      detail: '"Postou, ganhou", R$ 100,00 em cupom · com o modelo do convite',
    },
    { ...base, name: 'Aniversário com cupom', publicTitle: 'Um presente de aniversário', kind: 'Manual', benefit: fixed, detail: 'concedida pela equipe, R$ 100,00 · escolhida na "Festa de novo"' },
    { ...base, name: 'Pedido de desculpas', publicTitle: 'Um desconto para a próxima festa', kind: 'Manual', benefit: { type: 'FixedAmount', amount: 150 }, detail: 'concedida pela equipe, R$ 150,00' },
    { ...base, name: 'Oferta sem modelo', publicTitle: 'Desconto da casa', kind: 'Advertised', benefit: fixed, detail: 'de anúncio, R$ 100,00 · sem modelo de mensagem' },
    { ...base, name: 'Oferta sem data de fim', publicTitle: 'Desconto sem pressa', kind: 'Advertised', benefit: fixed, messageTemplates: offer, detail: 'de anúncio, R$ 100,00 · com o modelo da oferta, que diz a validade' },
    { ...base, name: 'Oferta do mês que vem', publicTitle: 'Desconto que vem aí', kind: 'Advertised', benefit: fixed, validFrom: start, validUntil: end, messageTemplates: offer, detail: `de anúncio, R$ 100,00 · só começa em ${brDate(start)}` },
  ];
  const ids = new Map<string, string>();
  for (const sheet of sheets) ids.set(sheet.name, await createPromotion(lot, sheet));
  return ids;
}

/** Clientes próprios do 19.7: quem recebe uma mensagem fica 30 dias sem poder receber outra. */
async function messageClients(lot: Lot, tag: string, count: number): Promise<SeededClient[]> {
  const created: SeededClient[] = [];
  for (const person of randomPeople(lot.rng, lot.id, count, tag)) {
    const { id } = await apiCreateClient(lot.api, { name: person.name, email: person.email, phone: person.phone, document: person.cpf });
    created.push({ ...person, id });
  }
  return created;
}

async function completedParty(lot: Lot, clientId: string, daysAgo: number): Promise<string> {
  const eventId = await partyWithInstallments(lot, clientId);
  completeDaysAgo(eventId, daysAgo);
  return eventId;
}

/** Três festas para oferecer e quatro clientes que ficam fora do envio, um por motivo. */
async function offerAudience(lot: Lot, marketingTemplateId: string): Promise<void> {
  for (const [i, client] of (await messageClients(lot, 'oferta', 3)).entries()) {
    await completedParty(lot, client.id, OFFER_PARTY_DAYS_AGO);
    lot.note(`Oferta ${i + 1}: ${client.name}`, `festa realizada em ${brDate(dayPlus(-OFFER_PARTY_DAYS_AGO))} · pode receber`);
  }

  const [stopped, noInvites, capped, noPhone] = await messageClients(lot, 'fora', 4);
  for (const client of [stopped!, noInvites!, capped!, noPhone!]) await completedParty(lot, client.id, OFFER_PARTY_DAYS_AGO);
  const { tenantId } = lot.company;
  const [identityId, phone] = [randomUUID(), storedPhoneDirect(stopped!.id)];
  execSql(`
    INSERT INTO "ContactIdentities"
      ("Id", "TenantId", "DisplayName", "PrimaryPhone", "ClientId", "IsKnown", "Source", "Tags", "LastInteractionAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES ('${identityId}', '${tenantId}', '${stopped!.name.replace(/'/g, "''")}', '${phone}', '${stopped!.id}', true, 'Manual', '{}', now(), now(), now(), false);
    INSERT INTO "ContactPoints"
      ("Id", "TenantId", "ContactIdentityId", "Type", "Value", "NormalizedValue", "IsPrimary", "IsVerified", "ConsentStatus", "ConsentUpdatedAt", "CreatedAt", "UpdatedAt", "IsDeleted")
    VALUES (gen_random_uuid(), '${tenantId}', '${identityId}', 'Whatsapp', '${phone}', '${phone}', true, true, 'OptOut', now(), now(), now(), false);
    UPDATE "Clients" SET "ReengagementOptOut" = true WHERE "Id" = '${noInvites!.id}';
    UPDATE "Clients" SET "Phone" = NULL, "PhoneNormalized" = NULL WHERE "Id" = '${noPhone!.id}';
  `);
  seedOutboundDispatchesDirect({
    tenantId,
    conversationId: openConversationDirect(lot.company.tenantId, capped!, 'Oi!'),
    templateId: marketingTemplateId,
    toPhone: storedPhoneDirect(capped!.id),
    count: 1,
  });
  lot.note(`Fora do envio 1: ${stopped!.name}`, 'pediu SAIR');
  lot.note(`Fora do envio 2: ${noInvites!.name}`, 'não quer novos convites');
  lot.note(`Fora do envio 3: ${capped!.name}`, 'recebeu uma mensagem de divulgação hoje');
  lot.note(`Fora do envio 4: ${noPhone!.name}`, 'sem telefone no cadastro');
}

/**
 * Três clientes com nota 10 na pesquisa e conversa aberta. A resposta entra pela fila de eventos,
 * como no recebimento da mensagem: é o back que cria o aviso no sino.
 */
async function promoters(lot: Lot): Promise<void> {
  for (const [i, client] of (await messageClients(lot, 'nota10', 3)).entries()) {
    const eventId = await completedParty(lot, client.id, PROMOTER_PARTY_DAYS_AGO);
    const { conversationId } = answerSurveyAsPromoterDirect(lot.company.tenantId, eventId, client);
    lot.note(`Nota 10, cliente ${i + 1}: ${client.name}`, `conversa aberta por 24 horas · endereço /app/conversations/${conversationId}`);
  }
}

/** Três clientes com campanha de aniversário para aprovar e um retorno negativo cada; o primeiro tem conversa sem nota. */
async function birthdaysAndComplaints(lot: Lot): Promise<void> {
  const people = await messageClients(lot, 'aniversario', 3);
  const children = ['Lia', 'Theo', 'Nina'];
  for (const [i, client] of people.entries()) {
    const { eventId } = await suggestedBirthdayCampaign(lot.api, {
      tenantId: lot.company.tenantId,
      clientId: client.id,
      child: children[i]!,
      messageText: 'Que tal repetir a festa do ano passado?',
    });
    // Fora do período dos envios (10 e 30 dias): a festa só sustenta o consentimento da campanha.
    completeDaysAgo(eventId, BIRTHDAY_PARTY_DAYS_AGO);
    lot.note(`Aniversário ${i + 1}: ${children[i]}`, `responsável ${client.name} · campanha aguardando a aprovação`);
    const conversationId = i === 0 ? openConversationDirect(lot.company.tenantId, client, 'A festa atrasou.') : null;
    seedNegativeFeedbackDirect(lot.company.tenantId, client.id, conversationId);
    lot.note(`Retorno negativo ${i + 1}: ${client.name}`, 'na "Voz do cliente", aba "Retornos"');
    if (conversationId) lot.note('Conversa sem nota da pesquisa', `${client.name} · endereço /app/conversations/${conversationId}`);
  }
}

/** Todo o 19.7. A Voz do cliente vem antes das respostas: sem ela, o aviso não é criado. */
async function whatsAppIncentive(lot: Lot): Promise<void> {
  await feature(lot, 'feature_ai');
  await publicAddress(lot);
  await budgetActivities(lot);
  const templates = await messageTemplates(lot);
  const promotions = await messagePromotions(lot, templates);
  await apiSetSettingParameter(lot.api, 'COMPANY_GOOGLE_REVIEW_URL', 'https://g.page/r/massa/review');
  await apiSetAiFeature(lot.api, 'ai_voice_of_client', true);
  await apiSetAiFeature(
    lot.api,
    'ai_birthday_campaigns',
    true,
    JSON.stringify({ templateId: templates.birthday, messageVariableKey: 'mensagem', leadDays: 75, promotionId: promotions.get('Aniversário com cupom') }),
  );

  await offerAudience(lot, templates.offer);
  for (const [i, client] of (await clients(lot)).entries()) {
    const coupon = await apiIssueCoupon(lot.api, promotions.get('Cupom de agradecimento')!, 'personal', { clientId: client.id, expiresOn: dayPlus(60) });
    lot.note(`Cupom do Cliente ${i + 1}: ${coupon.code}`, `${client.name} · não informado · até ${brDate(dayPlus(60))}`);
  }
  await promoters(lot);
  await birthdaysAndComplaints(lot);
}

/** Um dia do mês da carga (`monthOffset` 0) ou do seguinte (1), no fuso da empresa: o período conta pela data da festa. */
function dayOfMonth(day: number, monthOffset: 0 | 1 = 0): string {
  const [year, month] = tenantDayPlus(0).split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1 + monthOffset, day)).toISOString().slice(0, 10);
}

/** As promoções do 19.8 que têm festa ou nenhum uso; devolve o id de cada uma, pelo nome. */
async function resultPromotions(lot: Lot): Promise<Map<string, string>> {
  const base = { validFrom: dayPlus(-60), validUntil: null, slotsTotal: null, activate: true };
  const sheets: PromotionSheet[] = [
    {
      ...base,
      name: 'Anúncio de aniversário',
      publicTitle: 'R$ 100 na sua festa',
      kind: 'Advertised',
      benefit: { type: 'FixedAmount', amount: 100 },
      maxPerClient: 10,
      slotsTotal: 20,
      detail: 'de anúncio, R$ 100,00 · 20 vagas · dois códigos, um por canal',
    },
    {
      ...base,
      name: 'Doce para quem reserva cedo',
      publicTitle: 'Um doce para quem reserva cedo',
      kind: 'EarlyBooking',
      benefit: { type: 'Gift', giftDescription: 'Algodão doce' },
      rule: { minDaysInAdvance: 10 },
      detail: 'por regra, brinde de algodão doce · sem código',
    },
    {
      ...base,
      name: 'Volta às aulas',
      publicTitle: 'Desconto de volta às aulas',
      kind: 'Manual',
      benefit: { type: 'FixedAmount', amount: 80 },
      detail: 'concedida pela equipe, R$ 80,00 · sem cupom e sem nenhum uso',
    },
  ];
  const ids = new Map<string, string>();
  for (const sheet of sheets) ids.set(sheet.name, await createPromotion(lot, sheet));
  return ids;
}

/** As 5 festas e os 3 orçamentos do 19.8, todos de R$ 1.000,00 antes do desconto. */
async function resultParties(lot: Lot, promotions: Map<string, string>): Promise<void> {
  const [first, second, third] = await clients(lot);
  const advertised = promotions.get('Anúncio de aniversário')!;
  for (const [code, channel] of [['ANIVERINSTA', 'Instagram'], ['ANIVERPANFLETO', 'Panfleto']]) {
    const coupon = await apiIssueCoupon(lot.api, advertised, 'public', { code, channel });
    lot.note(`Código público: ${coupon.code}`, `canal ${channel} · da promoção "Anúncio de aniversário"`);
  }

  let day = 30;
  const budgetWith = async (client: Named, promotion: { couponCode: string } | { promotionId: string }): Promise<string> => {
    const id = await plainBudget(lot, client.id, dayPlus(day++));
    await assertOk(await lot.api.post(`/api/budgets/${id}/promotion`, { data: promotion }), 'aplicar a promoção no orçamento');
    return id;
  };
  const insta = { couponCode: 'ANIVERINSTA' };
  const flyer = { couponCode: 'ANIVERPANFLETO' };
  const gift = { promotionId: promotions.get('Doce para quem reserva cedo')! };

  const parties = [
    { client: first!, promotion: insta, date: dayOfMonth(10), detail: 'cupom ANIVERINSTA · R$ 900,00' },
    { client: second!, promotion: flyer, date: dayOfMonth(15), detail: 'cupom ANIVERPANFLETO · R$ 900,00' },
    { client: third!, promotion: insta, date: dayOfMonth(10, 1), detail: 'do mês seguinte ao da carga · cupom ANIVERINSTA · R$ 900,00' },
    { client: first!, promotion: insta, date: dayOfMonth(20), detail: 'cancelada · cupom ANIVERINSTA devolvido', canceled: true },
    { client: second!, promotion: gift, date: dayOfMonth(18), detail: 'brinde de algodão doce, sem código · R$ 1.000,00' },
  ];
  const publicApi = await createPublicApiContext();
  try {
    for (const [i, { client, promotion, date, detail, canceled }] of parties.entries()) {
      const { publicUrl } = await apiSendBudget(lot.api, await budgetWith(client, promotion));
      const { eventId } = await apiAcceptPublicBudget(publicApi, extractTokenFromPublicUrl(publicUrl));
      if (canceled) await apiCancelEvent(lot.api, eventId, 'Cliente desistiu');
      // Depois do aceite: a API não fecha festa com data passada, e o dia 10 pode já ter passado.
      movePartyDirect(eventId, date);
      lot.note(`Festa ${i + 1}: ${client.name}`, `${brDate(date)} · ${detail} · endereço /app/events/${eventId}`);
    }
  } finally {
    await publicApi.dispose();
  }

  const refused = await budgetWith(second!, flyer);
  await apiSendBudget(lot.api, refused);
  await apiRefuseBudget(lot.api, refused, 'Achou caro');
  lot.note('Orçamento recusado', `${second!.name} · cupom ANIVERPANFLETO devolvido`);
  await apiSendBudget(lot.api, await budgetWith(third!, insta));
  lot.note('Orçamento enviado, sem resposta', `${third!.name} · cupom ANIVERINSTA`);
  await budgetWith(first!, insta);
  lot.note('Orçamento em rascunho', `${first!.name} · cupom ANIVERINSTA, nunca enviado`);
}

/** Três de cada pendência do 19.8: cupom não informado, cupom informado perto de vencer, post para conferir e festa com direito ao cupom. */
async function resultPending(lot: Lot): Promise<void> {
  const base = { validFrom: dayPlus(-60), validUntil: null, slotsTotal: null, activate: true };
  const team = { ...base, kind: 'Manual' as const, benefit: { type: 'FixedAmount', amount: 100 } };
  const thanks = await createPromotion(lot, { ...team, name: 'Cupom de agradecimento', publicTitle: 'Obrigado por festejar com a gente', detail: 'concedida pela equipe · 3 cupons não informados' });
  const sorry = await createPromotion(lot, { ...team, name: 'Pedido de desculpas', publicTitle: 'Um desconto para a próxima festa', detail: 'concedida pela equipe · 3 cupons informados, perto de vencer' });
  const post = await createPromotion(lot, {
    ...base,
    name: 'Poste e ganhe cupom',
    publicTitle: 'Poste a sua festa e ganhe',
    kind: 'SocialPost',
    benefit: { type: 'FixedAmount', amount: 100 },
    rule: { requiredHandle: 'suaempresa', requiredHashtag: null, acceptStory: true, acceptFeed: true, submissionWindowDays: POST_WINDOW_DAYS },
    detail: '"Postou, ganhou" · 3 participações para conferir',
  });

  for (const [i, client] of (await clients(lot)).entries()) {
    const uninformed = await apiIssueCoupon(lot.api, thanks, 'personal', { clientId: client.id, expiresOn: dayPlus(60) });
    lot.note(`Cupom não informado ${i + 1}: ${uninformed.code}`, `${client.name} · até ${brDate(dayPlus(60))}`);
    const expiring = await apiIssueCoupon(lot.api, sorry, 'personal', { clientId: client.id, expiresOn: dayPlus(10) });
    await apiInformCoupon(lot.api, expiring);
    lot.note(`Cupom perto de vencer ${i + 1}: ${expiring.code}`, `${client.name} · informado · até ${brDate(dayPlus(10))}`);

    const eventId = await completedParty(lot, client.id, RETURN_AFTER_DAYS);
    await apiRegisterPost(lot.api, post, eventId, `https://www.instagram.com/p/festa-realizada-${i + 1}`);
    lot.note(
      `Festa realizada ${i + 1}: ${client.name}`,
      `${brDate(dayPlus(-RETURN_AFTER_DAYS))} · sem promoção no orçamento · com post para conferir e direito ao cupom do "Volte sempre"`,
    );
  }

  // Depois das festas, como no 19.6.
  await createPromotion(lot, {
    ...base,
    name: 'Cupom de retorno',
    publicTitle: 'Desconto na sua próxima festa',
    kind: 'PostEventReturn',
    benefit: { type: 'FixedAmount', amount: 100 },
    rule: { issueAfterDays: RETURN_AFTER_DAYS, autoIssue: false },
    detail: `"Volte sempre" · ${RETURN_AFTER_DAYS} dias depois da festa · emitida pela equipe`,
  });
}

/** Nenhum perfil do sistema vê o Painel sem ver as promoções: o do 19.8/CE-02 é só deste lote. */
function loginWithoutPromotions(lot: Lot): void {
  const role = createRoleWithoutPermissionsDirect(['promotions.read', 'promotions.manage']);
  const user = seedUserWithRoleDirect({ tenantId: lot.company.tenantId, role, emailPrefix: `sem.promocoes.${lot.id}` });
  lot.addLogin({ role: 'Pessoa sem acesso a Promoções', url: `${lot.frontUrl}/auth/login`, email: user.email, password: user.password });
  lot.note('Pessoa sem acesso a Promoções', `Login: ${user.email} · Senha: ${user.password}`);
}

async function createPaymentTemplate(lot: Lot, input: PaymentTemplateInput, detail: string): Promise<string> {
  const id = await apiCreatePaymentTemplate(lot.api, input);
  lot.note(`Modelo de pagamento: ${input.name}`, detail);
  return id;
}

/** Os modelos de pagamento, as duas promoções por regra e os 6 rascunhos de R$ 1.000,00 do 19.17. */
async function paymentAndJointPartyBudgets(lot: Lot): Promise<void> {
  await createPaymentTemplate(
    lot,
    PAYMENT_TEMPLATES.threeTimes,
    'padrão da empresa · 40% no aceite, 30% a 15 dias e 30% a 5 dias da festa',
  );
  const cash = await createPaymentTemplate(lot, PAYMENT_TEMPLATES.cash, '100% no aceite');

  const base = { validFrom: dayPlus(0), validUntil: null, slotsTotal: 20, maxPerClient: 10, activate: true };
  await createPromotion(lot, {
    ...base,
    name: 'Pague à vista',
    publicTitle: 'Desconto no Pix à vista',
    kind: 'PaymentCondition',
    benefit: { type: 'FixedAmount', amount: 100 },
    rule: { paymentTermsTemplateIds: [cash] },
    detail: 'por regra, R$ 100,00 · só com o modelo "À vista no Pix" · 20 vagas',
  });
  await createPromotion(lot, {
    ...base,
    name: 'Festa em dupla',
    publicTitle: 'Desconto para duas famílias',
    kind: 'JointParty',
    benefit: { type: 'Percentage', percent: 10 },
    detail: 'por regra, 10% · só com "Festa conjunta" marcada · 20 vagas',
  });

  const { regular } = await budgetActivities(lot);
  noteNamed(lot, 'Atividade', [regular], () => 'R$ 50,00 por criança');
  const people = await clients(lot);
  const venue = 'Salão do bairro, sem endereço no mapa';
  const drafts: SeededBudget[] = [];
  for (let i = 0; i < 6; i++) {
    const client = people[i % people.length]!;
    const eventDate = nextWeekday(51 + i * 7, 6);
    const { id } = await apiCreateBudget(lot.api, {
      clientId: client.id,
      activityIds: [regular.id],
      eventDate,
      childrenCount: 20,
      teamSize: 2,
      teamPricePerCollaborator: 0,
      eventLocation: venue,
    });
    drafts.push({ id, clientName: client.name, eventDate, venue, activityName: regular.name });
  }
  noteBudgets(lot, 'rascunho', drafts);
}

export const promotionSeeds: FlowSeed[] = [
  {
    flow: '19.1',
    summary: '6 promoções: 3 ativas ("Reserva antecipada", 10% com 20 vagas; "Volte sempre", R$ 100,00 sem limite de vagas; e "Boas-vindas", 5% com 50 vagas, já com o cupom BOASVINDAS emitido) e 3 em rascunho ("Brinde da equipe", com brinde; "Queima de agenda", de 30%, acima do limite de 20% da empresa; e "Promoção que passou", com a validade vencida); 3 pacotes, mais 5 com nome de 200 letras para o regulamento longo; e um usuário de cada perfil.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      await notePackages(lot);
      const [activity] = await activities(lot);
      for (let i = 1; i <= LONG_NAME_PACKAGES; i++) {
        const prefix = `Pacote comprido ${i}`;
        await apiCreatePackage(lot.api, { name: `${prefix} `.padEnd(LONG_NAME_LENGTH, 'x'), activityIds: [activity!.id] });
        lot.note(prefix, `nome com ${LONG_NAME_LENGTH} letras, para o regulamento longo`);
      }
      // Na ordem inversa: a lista mostra a mais nova primeiro.
      for (const sheet of promotionSheets().reverse()) {
        const id = await createPromotion(lot, sheet);
        if (sheet.name !== WELCOME_PROMOTION) continue;
        const coupon = await apiIssueCoupon(lot.api, id, 'public', { code: 'BOASVINDAS', channel: 'Instagram' });
        lot.note(`Código público: ${coupon.code}`, 'canal Instagram · da promoção "Boas-vindas"');
      }
    },
  },
  {
    flow: '19.2',
    summary: 'a empresa com endereço público definido; 4 promoções ativas ("Dia das Crianças", de anúncio, 15%; "Cupom de agradecimento", R$ 100,00, e "Pedido de desculpas", R$ 150,00, concedidas pela equipe; e "Volte sempre", por regra, que não aceita cupom); o código público FESTA-PANFLETO; 3 clientes com celular, cada um com um "Cupom de agradecimento": um emitido há 3 dias e não informado, um informado que vence em 10 dias e um vencido; e um usuário de cada perfil.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      lot.note('Endereço público da empresa', (await publicAddress(lot)).subdomain!);
      await noteClients(lot);

      const ids = new Map<string, string>();
      for (const sheet of couponPromotionSheets()) ids.set(sheet.name, await createPromotion(lot, sheet));
      const flyer = await apiIssueCoupon(lot.api, ids.get('Dia das Crianças')!, 'public', { code: 'FESTA-PANFLETO', channel: 'Panfleto' });
      lot.note(`Código público: ${flyer.code}`, 'canal Panfleto · da promoção "Dia das Crianças"');
      await thankYouCoupons(lot, ids.get('Cupom de agradecimento')!);
    },
  },
  {
    flow: '19.3',
    summary: '12 promoções ativas: "Festa na semana", por regra, 15% de terça a quinta; "Pedido de desculpas", R$ 150,00, com um cupom pessoal do Cliente 1; e dez de anúncio, cada uma com o seu código (FESTA100, SEMANA100, DOCE, VAGAUNICA, UMAPORDIA, PRIMEIRA, FESTAGRANDE, TEMPORADA, VENCIDO e PRAZO); 9 orçamentos em rascunho, com 20 crianças e 2 pessoas na festa sem cobrança: o 1 e o 2 de quarta-feira, o 3 e o 9 de sábado, de R$ 1.000,00; o 4 de R$ 400,00, no mesmo sábado do 3; o 5 comunitário; o 6 via parceiro; o 7 semanal; o 8 com o cupom PRAZO e a reserva vencida; uma festa do Cliente 3 já fechada; os níveis "Pleno" (R$ 150,00) e "Júnior" (R$ 100,00); e um usuário de cada perfil.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      await noteClients(lot);
      await notePartners(lot);
      const [, , third] = await clients(lot);

      await createPromotionsWithCodes(lot, budgetPromotionSheets(), 'VENCIDO');

      const budgets = await promotionBudgets(lot);
      const parked = budgets[7]!;
      await apiApplyCoupon(lot.api, parked.id, 'PRAZO');
      // A reserva acompanha a validade do orçamento, que a API só aceita no futuro.
      execSql(`UPDATE "PromotionRedemptions" SET "HoldUntil" = '${dayPlus(-2)}' WHERE "BudgetId" = '${parked.id}';`);
      noteBudgets(lot, 'rascunho', budgets);

      const [activity] = await activities(lot);
      const partyDate = dayPlus(75);
      await setupAcceptedEvent(lot.api, { clientId: third!.id, activityIds: [activity!.id], budget: { eventDate: partyDate } });
      lot.note('Festa já fechada do Cliente 3', `${third!.name} · ${brDate(partyDate)}`);
    },
  },
  {
    flow: '19.4',
    summary: 'a empresa com o add-on de leads e endereço público definido; 7 promoções ativas: seis de anúncio, cada uma com o seu código (DIADASCRIANCAS, 15%, com 20 vagas mostradas ao cliente; ULTIMAVAGA, com a única vaga já ocupada; ACIMADE1500, a partir de R$ 1.500,00; MEIODASEMANA, só de terça a quinta; QUASEGRATIS, de R$ 900,00, que dá prejuízo; e MESPASSADO, vencido ontem) e uma da equipe, com um cupom pessoal de R$ 150,00 do Cliente 1; 3 leads com cupom informado (DIADASCRIANCAS, ULTIMAVAGA e ACIMADE1500); 6 orçamentos enviados de R$ 1.000,00, com o link do cliente: 1, 2 e 3 sem promoção, 4 com o MEIODASEMANA aplicado pela equipe, 5 com a validade vencida e 6 comunitário; um rascunho que ocupa a vaga do ULTIMAVAGA; e os níveis "Pleno" (R$ 150,00) e "Júnior" (R$ 100,00).',
    run: async (lot) => {
      noteCompany(lot);
      const { leadPageUrl } = await publicAddress(lot);
      lot.note('Link do pedido de orçamento', leadPageUrl!);
      lot.note('Link do anúncio, com o cupom', `${leadPageUrl}?cupom=DIADASCRIANCAS`);
      await noteClients(lot);
      await createPromotionsWithCodes(lot, clientCouponSheets(), 'MESPASSADO');
      await leadsWithCoupon(lot);

      const { sent, holder } = await clientCouponBudgets(lot);
      noteBudgets(lot, 'enviado', sent);
      lot.note('Rascunho que ocupa a vaga do ULTIMAVAGA', `Cliente ${holder.clientName} · festa em ${brDate(holder.eventDate)}`);
    },
  },
  {
    flow: '19.5',
    summary: '4 promoções "Postou, ganhou" ativas, de R$ 100,00 e 30 dias para enviar o post: "Poste e ganhe cupom", "Poste e abata a parcela", "Poste a festa do dia certo" (na parcela, só para um dia da semana em que nenhuma festa da massa caiu) e "Um post por cliente" (o Cliente 3 já ganhou); 16 festas de R$ 1.000,00: 1, 2 e 3 realizadas e sem convite; 4, 5, 6 e 7 com participação para conferir (a 4 com link, @ e print; a 6 quitada); 8, 9 e 10 convidadas, com o link de cada uma (o da 9 com o prazo vencido ontem); 11 aprovada com cupom; 12 agendada; 13 comunitária; 14 vendida por parceiro; 15 realizada há 40 dias; e 16 realizada, de um orçamento que se repete; e um usuário de cada perfil.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      await noteClients(lot);
      await notePartners(lot);
      await socialPostParties(lot, await socialPostPromotions(lot));
    },
  },
  {
    flow: '19.6',
    summary: 'a empresa com o add-on de leads e endereço público definido; 3 promoções ativas: "Cupom de retorno", R$ 100,00, e "Retorno automático", R$ 50,00, as duas "Volte sempre" que liberam o cupom 10 dias depois da festa; e "Traga um amigo", "Indique e ganhe", com R$ 100,00 para quem indica, um por cliente, e R$ 80,00 para o amigo; 8 festas realizadas: 1, 2, 3 e 4 com direito ao cupom (a 2 e a 4 do mesmo cliente), 5 recente demais, 6 antiga demais, 7 comunitária e 8 vendida por parceiro; o código de indicação de 3 clientes e o link do Cliente 1; 3 leads indicados pelo Cliente 2; 4 amigos indicados com orçamento de R$ 1.000,00: o 1 já fechado, com o cupom do Cliente 3 emitido, e o 2, o 3 (semanal, com 3 datas) e o 4 em rascunho; um orçamento do Cliente 1, sem indicação; e um usuário de cada perfil.',
    run: async (lot) => {
      noteCompany(lot);
      await feature(lot, 'feature_leads');
      await noteRoleUsers(lot);
      await publicAddress(lot);
      await noteClients(lot);
      await notePartners(lot);
      await returnParties(lot);
      await returnPromotions(lot);
      await referrals(lot);
    },
  },
  {
    flow: '19.7',
    summary: 'a empresa com o WhatsApp conectado (número de teste; os envios saem pelo simulador da stack de e2e), IA, endereço público, link do Google e a Voz do cliente e a "Festa de novo" ligadas; 7 modelos de mensagem de Marketing, três deles feitos para as recusas; 8 promoções ativas: "Volte a festejar", "Cupom de agradecimento", "Poste e ganhe cupom", "Aniversário com cupom", "Pedido de desculpas", "Oferta sem modelo", "Oferta sem data de fim" e "Oferta do mês que vem"; 3 clientes com festa há 5 dias que podem receber e 4 que ficam fora (pediu SAIR, não quer convites, já recebeu divulgação e sem telefone); 3 clientes com cupom não informado; 3 clientes com nota 10 e conversa aberta por 24 horas; 3 campanhas de aniversário para aprovar e 3 retornos negativos dos mesmos clientes, um deles com conversa sem nota; duas outras empresas, sem WhatsApp; e um usuário de cada perfil.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      await extraCompanies(lot);
      await noteClients(lot);
      await whatsAppIncentive(lot);
    },
  },
  {
    flow: '19.8',
    summary: '7 promoções ativas: "Anúncio de aniversário", R$ 100,00 e 20 vagas, com os códigos ANIVERINSTA (canal Instagram) e ANIVERPANFLETO (canal Panfleto); "Doce para quem reserva cedo", por regra, com brinde; "Volta às aulas", sem nenhum uso; "Cupom de agradecimento", "Pedido de desculpas", "Poste e ganhe cupom" e "Cupom de retorno", que trazem as pendências; 5 festas fechadas com promoção, de R$ 1.000,00 antes do desconto: a 1, a 2, a 4 (cancelada) e a 5 (brinde) no mês da carga, nos dias 10, 15, 20 e 18, e a 3 no dia 10 do mês seguinte; 3 orçamentos com o cupom do anúncio: um recusado, um enviado e um rascunho; 3 cupons não informados; 3 cupons informados que vencem em 10 dias; 3 festas realizadas há 10 dias, cada uma com um post para conferir e com direito ao cupom do "Volte sempre"; e o login de uma pessoa sem acesso a Promoções.',
    run: async (lot) => {
      noteCompany(lot);
      await noteClients(lot);
      await resultParties(lot, await resultPromotions(lot));
      await resultPending(lot);
      loginWithoutPromotions(lot);
    },
  },
  {
    flow: '19.17',
    summary: '2 modelos de pagamento: "Em 3 vezes", o padrão da empresa, e "À vista no Pix", com uma parcela só; 2 promoções ativas por regra, com 20 vagas: "Pague à vista", R$ 100,00 para quem usa "À vista no Pix", e "Festa em dupla", 10% para a festa conjunta; 6 orçamentos em rascunho, de R$ 1.000,00, aos sábados, no modelo padrão e sem a marca de festa conjunta: o 1 e o 4 do Cliente 1, o 2 e o 5 do Cliente 2, o 3 e o 6 do Cliente 3; e um usuário de cada perfil.',
    run: async (lot) => {
      noteCompany(lot);
      await noteRoleUsers(lot);
      await noteClients(lot);
      await paymentAndJointPartyBudgets(lot);
    },
  },
];
