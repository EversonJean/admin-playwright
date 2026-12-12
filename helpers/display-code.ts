/**
 * Código curto de exibição de uma entidade, a partir do id, com a mesma regra do
 * back (`DisplayCode.From`, `Domain/Shared/DisplayCode.cs`) e do front
 * (`displayCode`, `shared/util/guid-format.ts`).
 *
 * [DECISAO] Decisão 4 do PLANO-PERFORMANCE (2026-12-12): no UUID v7 os 8
 * primeiros hex são o relógio, então o código usa os 8 ÚLTIMOS; no v4 legado,
 * os 8 primeiros. Sai em minúsculas (nome de arquivo); na tela e no PDF o
 * código do orçamento vem com `#` e em maiúsculas (`#${displayCode(id).toUpperCase()}`).
 */
export function displayCode(id: string): string {
  const hex = id.replace(/-/g, '').toLowerCase();
  return hex[12] === '7' ? hex.slice(-8) : hex.slice(0, 8);
}
