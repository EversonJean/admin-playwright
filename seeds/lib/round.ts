import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { cell, Lot, SCENARIOS_DIR, scenarioIds } from './lot';

/**
 * Rodada de teste manual (`npm run seed -- <fluxos> --round [fumaca]`): grava
 * `docs/cenarios-de-teste/execucoes/rodada-AAAA-MM-DD-<lote>.md` na forma do
 * `execucoes/_MODELO.md`, uma linha por cenário com a Observação tirada do
 * `for` dos registros. Quem decide se há rodada (e as recusas) é o
 * `scripts/seed.js`; quem chama é o `run.seed.ts`, depois do relatório do lote.
 */

export type RoundMode = 'fluxos' | 'fumaca';

const WORKSPACE = path.resolve(SCENARIOS_DIR, '..', '..');
const REPOS: Array<[string, string]> = [
  ['back', path.join(WORKSPACE, 'source', 'admin-backend')],
  ['front', path.join(WORKSPACE, 'source', 'admin-frontend')],
  ['e2e', path.join(WORKSPACE, 'source', 'admin-playwright')],
  ['docs', WORKSPACE],
];

function git(dir: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * `branch x · back <sha> · front <sha> (branch y) + alterações locais · ...`.
 * Nos repos de código conta qualquer alteração; na raiz, só a de
 * `docs/cenarios-de-teste/` fora de `execucoes/` (o resto do `docs/` vive sujo,
 * e a própria rodada suja `execucoes/`).
 */
function version(): string {
  const branch = git(REPOS[2]![1], ['branch', '--show-current']) ?? '?';
  const parts = [`branch \`${branch}\``];
  for (const [name, dir] of REPOS) {
    const sha = git(dir, ['rev-parse', '--short', 'HEAD']);
    if (sha === null) {
      parts.push(`${name} ausente`);
      continue;
    }
    const own = git(dir, ['branch', '--show-current']);
    const scope =
      name === 'docs' ? ['--', 'docs/cenarios-de-teste', ':(exclude)docs/cenarios-de-teste/execucoes'] : [];
    const dirty = git(dir, ['status', '--porcelain', ...scope]);
    parts.push(
      `${name} \`${sha}\`${own && own !== branch ? ` (branch \`${own}\`)` : ''}${dirty ? ' + alterações locais' : ''}`,
    );
  }
  return parts.join(' · ');
}

function scope(mode: RoundMode, requested: string[], total: number): string {
  if (mode === 'fumaca') return 'roteiro de fumaça';
  if (requested.some((r) => r.toLowerCase() === 'all')) return `tudo, ${total} fluxos`;
  const flows = requested.filter((r) => !/^\d+$/.test(r) && r.toLowerCase() !== 'fc');
  return [
    ...requested.filter((r) => /^\d+$/.test(r)).map((r) => `área ${r}`),
    ...(requested.some((r) => r.toLowerCase() === 'fc') ? ['fluxos completos'] : []),
    ...(flows.length ? [`${flows.length > 1 ? 'fluxos' : 'fluxo'} ${flows.join(', ')}`] : []),
  ].join(' · ');
}

/** Os `**<fluxo>/CF-NN**` do bloco FUMACA do `ROTEIRO-DE-FUMACA.md`, na ordem do bloco. */
function smokeRows(): Array<[string, string]> {
  const text = fs.readFileSync(path.join(SCENARIOS_DIR, 'ROTEIRO-DE-FUMACA.md'), 'utf8');
  const block = /<!-- FUMACA: início[\s\S]*?<!-- FUMACA: fim -->/.exec(text)?.[0] ?? '';
  return [...block.matchAll(/\*\*([^*/]+)\/(CF-\d+)\*\*/g)].map((m) => [m[1]!, m[2]!]);
}

/** Grava a rodada do lote (nunca sobrescreve: `wx`) e devolve o caminho. */
export function writeRound(lot: Lot, mode: RoundMode, requested: string[], flows: string[], failed: string[]): string {
  const ver = version(); // antes de gravar: a rodada suja a raiz
  const row = (flow: string, id: string): string => {
    if (failed.includes(flow)) return `| ${flow}/${id} | não executado | — | massa falhou |`;
    const labels = lot.records.filter((r) => r.flow === flow && r.for.includes(id)).map((r) => r.label);
    return `| ${flow}/${id} | | | ${labels.length ? cell(`massa: ${labels.join('; ')}`) : 'prepare à mão'} |`;
  };
  const rows: string[] = [];
  if (mode === 'fumaca') for (const [flow, id] of smokeRows()) rows.push(row(flow, id));
  else
    for (const flow of flows) {
      const ids = scenarioIds(flow) ?? [];
      if (ids.length === 0) rows.push(`| ${flow} | não executado | — | sem arquivo de cenário |`);
      for (const id of ids) rows.push(row(flow, id));
    }

  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const what = scope(mode, requested, flows.length);
  const backUrl = process.env.BACK_URL ?? 'https://localhost:1501';
  const up = process.env.SEED_UP === 'true' ? ' · `--up` (a carga subiu o back)' : '';
  const lines = [
    `# Rodada ${date} — ${what}`,
    '',
    '> **Quem testou:** <nome>',
    `> **Lote da massa:** \`${lot.id}\` (\`npm run seed -- ${requested.join(' ')} --lot ${lot.id}\` refaz os mesmos dados)`,
    `> **Versão:** ${ver}`,
    `> **Ambiente:** back ${backUrl} · banco \`${process.env.PG_DATABASE ?? 'adminbackend'}\`${up}`,
    `> **Escopo:** ${what}`,
    '',
    '## Resultado',
    '',
    '| Cenário | Resultado | Achado | Observação |',
    '|---|---|---|---|',
    ...rows,
    '',
    'Resultado: `passou` · `falhou` · `não executado` (com o motivo na observação).',
    '',
    '## Achados',
    '',
    '```',
    `A1 · <fluxo>/<cenário> · lote ${lot.id}`,
    'Fiz:       <passo e ação>',
    'Esperado:  <o que o cenário diz>',
    'Apareceu:  <o que a tela mostrou>',
    'Tipo:      defeito do sistema | cenário errado | desenho errado | massa insuficiente | roteiro confuso',
    'Destino:   <pedido de correção, arquivo corrigido, ou em aberto>',
    '```',
    '',
    '## Resumo',
    '',
    '<executados · passaram · falharam · não executados; o que ficou em aberto>',
  ];
  const file = path.join(SCENARIOS_DIR, 'execucoes', `rodada-${date}-${lot.id}.md`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { encoding: 'utf8', flag: 'wx' });
  return file;
}
