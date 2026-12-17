import { CARD_LEXICON, FINANCE_TERM_LEXICON, type LexiconEntry } from './domain-lexicon.ts'

export function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

export function normalizeToken(value: string): string {
  return stripAccents(value || '').toLowerCase().trim()
}

export function levenshtein(a: string, b: string): number {
  const an = a.length
  const bn = b.length
  if (an === 0) return bn
  if (bn === 0) return an
  const matrix = Array.from({ length: bn + 1 }, (_, i) => [i])
  for (let j = 1; j <= an; j++) matrix[0][j] = j
  for (let i = 1; i <= bn; i++) {
    for (let j = 1; j <= an; j++) {
      matrix[i][j] = b.charAt(i - 1) === a.charAt(j - 1)
        ? matrix[i - 1][j - 1]
        : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1)
    }
  }
  return matrix[bn][an]
}

export function findLexiconMatch(value: string, lexicon: LexiconEntry[], maxDistance = 2): {
  canonical: string
  alias: string
  confidence: number
} | null {
  const normalized = normalizeToken(value)
  if (!normalized) return null

  let best: { canonical: string; alias: string; distance: number } | null = null
  for (const entry of lexicon) {
    for (const alias of entry.aliases) {
      const candidate = normalizeToken(alias)
      if (candidate === normalized) return { canonical: entry.canonical, alias, confidence: 1 }
      const distance = levenshtein(normalized, candidate)

      // T3 (Fix 35): threshold mais conservador para evitar falsos positivos
      // como `cancela`↔`parcela` (distance=2, 7 chars, inicial diferente).
      // - Palavras curtas (≤7 chars): aceita só distance ≤ 1.
      // - Palavras longas (≥8 chars): mantém distance ≤ 2.
      // - Rejeita match se primeira letra difere E palavra é curta:
      //   typo de inicial é raríssimo; substantivo confundido com verbo é comum.
      const len = Math.max(candidate.length, normalized.length)
      const allowedDistance = len <= 7 ? 1 : Math.min(maxDistance, 2)
      const initialDiffers = normalized[0] !== candidate[0]
      if (initialDiffers && len <= 7) continue
      const threshold = Math.min(allowedDistance, Math.max(1, Math.floor(candidate.length / 3)))
      if (distance <= threshold && (!best || distance < best.distance)) {
        best = { canonical: entry.canonical, alias, distance }
      }
    }
  }

  if (!best) return null
  const confidence = Math.max(0.6, 1 - best.distance / Math.max(normalized.length, normalizeToken(best.alias).length, 1))
  return { canonical: best.canonical, alias: best.alias, confidence: Number(confidence.toFixed(2)) }
}

export function findCardMatch(value: string) {
  return findLexiconMatch(value, CARD_LEXICON, 2)
}

export function findFinanceTermMatch(value: string) {
  return findLexiconMatch(value, FINANCE_TERM_LEXICON, 2)
}