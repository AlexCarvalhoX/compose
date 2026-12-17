/**
 * Helper compartilhado de formato do `correction_history` (runtime Deno).
 *
 * MIRROR: `src/lib/correctionHistory.ts`
 *
 * MIRROR-PARITY: keep these symbols byte-identical between
 *   src/lib/correctionHistory.ts and supabase/functions/_shared/correctionHistory.ts
 *     - HISTORY_MAX, AMBIGUITY_THRESHOLD, HistoryEntry
 *     - normalizeSubcategoria, buildHistoryEntry, appendHistory
 *     - ambiguityKey, distinctClassifications, countDistinctClassifications
 *     - isHistoryWellFormed, isHistoryAmbiguous
 *
 * Por que existe: o detector de ambiguidade em `learnedRules.ts` usa a chave
 * `ambiguityKey` pra contar classificações distintas. Se web e WhatsApp gravarem
 * `subcategoria` com tipos diferentes (ex.: `""` vs `null`), a mesma correção
 * contaria como duas → falso positivo de "AMBÍGUO".
 *
 * Coberto pelo teste `src/test/correctionHistory.parity.test.ts`.
 */

export const HISTORY_MAX = 5;

/**
 * Quantas classificações distintas (categoria+subcategoria) nas últimas
 * `HISTORY_MAX` entradas marcam uma keyword como AMBÍGUA.
 */
export const AMBIGUITY_THRESHOLD = 3;

export interface HistoryEntry {
  categoria: string;
  subcategoria: string | null;
  at: string;
  via: string;
}

/**
 * Normaliza qualquer entrada de `subcategoria` (string com whitespace, vazia, null,
 * undefined) para o valor canônico: ou uma string sem espaços nas pontas, ou `null`.
 *
 * Use SEMPRE este helper antes de gravar `subcategoria` em `classification_rules`
 * ou em `correction_history`. Pular a normalização cria regras-fantasma com `"  "`
 * ou `""` que quebram `ambiguityKey` (`"lazer|   "` ≠ `"lazer|"`) e geram conflitos
 * invisíveis no detector de ambiguidade.
 */
export function normalizeSubcategoria(
  sub: string | null | undefined,
): string | null {
  if (sub === null || sub === undefined) return null;
  const trimmed = String(sub).trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Constrói uma entrada normalizada. Coage `""`, `undefined` e whitespace para `null`
 * em `subcategoria` — "sem subcategoria" é SEMPRE `null` no histórico.
 */
export function buildHistoryEntry(
  categoria: string,
  subcategoria: string | null | undefined,
  via: string,
  now: string = new Date().toISOString(),
): HistoryEntry {
  return {
    categoria,
    subcategoria: normalizeSubcategoria(subcategoria),
    at: now,
    via,
  };
}

export function appendHistory(prev: unknown, entry: HistoryEntry): HistoryEntry[] {
  const arr = Array.isArray(prev) ? (prev as HistoryEntry[]) : [];
  return [...arr, entry].slice(-HISTORY_MAX);
}

/**
 * Chave canônica usada pelo detector de ambiguidade. Mesma string em web e Deno.
 * Use em qualquer lugar que precise comparar "essa correção é a mesma classificação
 * que aquela?" — NUNCA reconstrua a string ad-hoc.
 */
export function ambiguityKey(e: Pick<HistoryEntry, 'categoria' | 'subcategoria'>): string {
  return `${e.categoria}|${e.subcategoria ?? ''}`;
}

/**
 * Conjunto de classificações distintas presentes no histórico.
 */
export function distinctClassifications(h: HistoryEntry[]): Set<string> {
  return new Set(h.map(ambiguityKey));
}

/**
 * Quantidade de classificações distintas presentes no histórico.
 * Use ao invés de `new Set(h.map(e => e.categoria)).size` — essa última ignora
 * a subcategoria e diverge da regra que define ambiguidade.
 */
export function countDistinctClassifications(h: HistoryEntry[]): number {
  return distinctClassifications(h).size;
}

/**
 * Guard defensivo: retorna `true` se TODAS as entries têm o formato canônico.
 * Útil pra `learnedRules.ts` evitar interpretar histórico legado/corrompido
 * como ambíguo.
 */
export function isHistoryWellFormed(h: unknown): h is HistoryEntry[] {
  if (!Array.isArray(h)) return false;
  return h.every(
    (e) =>
      e &&
      typeof e === 'object' &&
      typeof (e as any).categoria === 'string' &&
      ((e as any).subcategoria === null || typeof (e as any).subcategoria === 'string') &&
      typeof (e as any).at === 'string' &&
      typeof (e as any).via === 'string',
  );
}

/**
 * Detector único de ambiguidade. Substitui qualquer `new Set(...).size >= N`
 * inline. Devolve `false` pra histórico malformado/curto — só marca ambíguo
 * quando há sinal real de oscilação (≥ AMBIGUITY_THRESHOLD classificações
 * distintas em ≥ AMBIGUITY_THRESHOLD entradas).
 */
export function isHistoryAmbiguous(h: unknown): boolean {
  if (!isHistoryWellFormed(h)) return false;
  if (h.length < AMBIGUITY_THRESHOLD) return false;
  return countDistinctClassifications(h) >= AMBIGUITY_THRESHOLD;
}
