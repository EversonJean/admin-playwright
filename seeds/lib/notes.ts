import {
  activities,
  clients,
  collaborators,
  companySheet,
  inputPeople,
  leads,
  Named,
  OtherCompanyScreens,
  otherCompanyScreens,
  packages,
  partners,
  personSheet,
  portalUsers,
  products,
  RECORDS_PER_FLOW,
  roleUsers,
  SeededAccount,
  skills,
} from './builders';
import { Lot, NoteFor, NotesFor } from './lot';
import { brDate } from './random';

/**
 * Anotações do relatório do lote: o que cada fluxo recebeu, no nome que a
 * pessoa vê na tela. Cada função garante o cadastro (cria se ainda não existe
 * no lote) e anota no fluxo em carga. `opts.for`: os cenários a que cada
 * registro serve, uma lista por registro, na ordem (`seeds/CLAUDE.md`).
 */

export function noteNamed(
  lot: Lot,
  kind: string,
  list: Named[],
  detail: (item: Named, i: number) => string = () => 'já cadastrado',
  opts?: NotesFor,
): void {
  list.forEach((item, i) => lot.note(`${kind} ${i + 1}: ${item.name}`, detail(item, i), { for: opts?.for?.[i] }));
}

export async function noteClients(lot: Lot, opts?: NotesFor): Promise<void> {
  (await clients(lot)).forEach((c, i) => lot.note(`Cliente ${i + 1}: ${c.name}`, personSheet(c), { for: opts?.for?.[i] }));
}

/**
 * Três leads novos no funil. `desiredFirstDay`: cada um com a data desejada e
 * 10 crianças (Etapa 310, fluxos 4.4 e 5.9: "Pedido pelo cliente: … (lead)").
 */
export async function noteLeads(lot: Lot, desiredFirstDay?: number, opts?: NotesFor): Promise<void> {
  (await leads(lot, desiredFirstDay)).forEach((l, i) => {
    const desired = l.desiredDate ? ` · data desejada ${brDate(l.desiredDate)}, 10 crianças` : '';
    lot.note(`Lead ${i + 1}: ${l.name}`, `situação Novo · WhatsApp ${l.phone}${desired}`, { for: opts?.for?.[i] });
  });
}

export async function noteActivities(lot: Lot, opts?: NotesFor): Promise<void> {
  (await activities(lot)).forEach((a, i) => lot.note(`Atividade ${i + 1}: ${a.name}`, `R$ ${a.price},00 por criança`, { for: opts?.for?.[i] }));
}

export async function noteProducts(lot: Lot, opts?: NotesFor): Promise<void> {
  noteNamed(lot, 'Produto', await products(lot), undefined, opts);
}

export async function notePackages(lot: Lot, opts?: NotesFor): Promise<void> {
  noteNamed(lot, 'Pacote', await packages(lot), () => 'ativo, com duas atividades', opts);
}

export async function notePartners(lot: Lot, opts?: NotesFor): Promise<void> {
  (await partners(lot)).forEach((p, i) => lot.note(`Parceiro ${i + 1}: ${p.name}`, `CNPJ ${p.cnpj} · categoria Buffet`, { for: opts?.for?.[i] }));
}

export async function noteCollaborators(lot: Lot, opts?: NotesFor): Promise<void> {
  (await collaborators(lot)).forEach((c, i) =>
    lot.note(`Colaborador ${i + 1}: ${c.name}`, `E-mail: ${c.email} · Celular: ${c.phone}`, { for: opts?.for?.[i] }),
  );
}

export async function noteSkills(lot: Lot, opts?: NotesFor): Promise<void> {
  (await skills(lot)).forEach((s, i) => lot.note(`Habilidade ${i + 1}: ${s.name}`, `já vinculada a ${s.collaboratorName}`, { for: opts?.for?.[i] }));
}

/** Um usuário de cada perfil interno; o login também vai para "Como entrar". */
export async function noteRoleUsers(lot: Lot, opts?: NotesFor): Promise<void> {
  (await roleUsers(lot)).forEach((u, i) => lot.note(`Usuário com perfil ${u.role}`, `Login: ${u.email} · Senha: ${u.password}`, { for: opts?.for?.[i] }));
}

export async function notePortalUsers(lot: Lot, opts?: NotesFor): Promise<void> {
  (await portalUsers(lot)).forEach((u, i) => lot.note(`Acesso ao Portal de ${u.name}`, `Login: ${u.email} · Senha: ${u.password}`, { for: opts?.for?.[i] }));
}

/** Três pessoas sorteadas para DIGITAR no formulário (nada vai para o banco). */
export function notePeopleSheets(lot: Lot, kind: string, tag: string, extra: (i: number) => string = () => '', opts?: NotesFor): void {
  inputPeople(lot, tag).forEach((p, i) => {
    const more = extra(i);
    lot.note(`Ficha ${i + 1} para digitar (${kind})`, `${personSheet(p)}${more ? ` · ${more}` : ''}`, { for: opts?.for?.[i] });
  });
}

/** Três empresas sorteadas para DIGITAR num cadastro de empresa. */
export function noteCompanySheets(lot: Lot, opts?: NotesFor): void {
  for (let i = 1; i <= RECORDS_PER_FLOW; i++) lot.note(`Ficha ${i} para digitar (empresa nova)`, companySheet(lot, i), { for: opts?.for?.[i - 1] });
}

/** Contas de outras empresas (`companyAccounts`), uma por registro, com o login. */
export function noteAccounts(lot: Lot, kind: string, list: SeededAccount[], opts?: NotesFor): void {
  list.forEach((a, i) => lot.note(`${kind} ${i + 1}: ${a.name}`, `Login: ${a.email} · Senha: ${a.password}`, { for: opts?.for?.[i] }));
}

/**
 * A outra empresa com dados (`otherCompanyScreens`): o login do dono e, com
 * `screen`, o endereço da tela de um registro dela, para o cenário de isolamento.
 */
export async function noteOtherCompany(lot: Lot, screen?: keyof OtherCompanyScreens['screens'] | 'game', opts?: NoteFor): Promise<void> {
  const other = await otherCompanyScreens(lot);
  // A brincadeira não tem tela própria: vai o nome, para buscar no repertório (2.9, CE-08).
  const where = screen === 'game' ? ` · brincadeira dela: ${other.gameName}` : screen ? ` · tela de um registro dela: ${other.screens[screen]}` : '';
  lot.note(`Outra empresa: ${other.company.name}`, `Login do dono: ${other.company.email} · Senha: ${other.company.password}${where}`, opts);
}

/** A própria empresa do lote, para os fluxos que só precisam estar logados. */
export function noteCompany(lot: Lot, opts?: NoteFor): void {
  lot.note(`Empresa do lote: ${lot.company.name}`, `Dono: ${lot.company.adminName} · Login: ${lot.company.email} · Senha: ${lot.company.password}`, opts);
}
