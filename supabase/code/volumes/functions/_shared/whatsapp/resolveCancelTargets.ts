/**
 * PR-A — Resolver IA-first de alvos de cancelamento em lote.
 *
 * Recebe um payload estruturado vindo do `classify_unified` (campos opcionais
 * compostos: indices, ordinals, refs_textuais, range, exclude) e devolve a
 * lista final de índices 1-based que devem ser cancelados.
 *
 * Reusa o léxico já existente:
 *   - `categoryAliasResolver.getCanonicalL1ForL2Term` pra desambiguar refs
 *     textuais quando o usuário fala da categoria do item ("aquele do mercado",
 *     "o da gasolina")
 *   - `fuzzy-finance.levenshtein` pra fuzzy match de descrições/categorias
 *
 * Não toca banco, não toca state — função pura, testável.
 *
 * Doc canônico: `.lovable/memory/audit/whatsapp-non-ai-first-shortcuts.md`
 * (este resolver substitui a `NUMERIC_MULTI_VERB_RE` em produção).
 */

import { levenshtein } from './fuzzy-finance.ts'
import { getCanonicalL1ForL2Term } from './categoryAliasResolver.ts'

export type CancelOrdinal = 'first' | 'last' | 'penultimate' | 'antepenultimate'

export interface CancelResolverPayload {
  indices?: number[]
  ordinals?: CancelOrdinal[]
  refs_textuais?: string[]
  range?: { from: number; to: number }
  exclude?: number[]
}

export interface CancelResolverItem {
  /** descrição livre do item (ex.: "Mercado", "Uber", "Aluguel") */
  description?: string | null
  /** categoria (slug ou display name) */
  category?: string | null
  /** subcategoria (opcional, ajuda no fuzzy) */
  subcategory?: string | null
}

export interface CancelResolveResult {
  /** Índices 1-based finais, ordenados, sem duplicatas. */
  resolved: number[]
  /** Índices que não casaram com nada (ex.: ref textual inexistente). */
  unmatched: string[]
  /** Por que cada índice entrou — útil pra telemetria. */
  reasons: Array<{ idx: number; source: 'index' | 'ordinal' | 'ref' | 'range'; detail?: string }>
}

function stripAccentsLower(s: string): string {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

/** Resolve refs textuais → índices via match em description/category/subcategory.
 *
 * Estratégia em camadas: aplica a CAMADA MAIS ESPECÍFICA que produzir match e
 * para. Evita que "gasolina" (substring direto em description) puxe também
 * "multa do carro" via léxico canônico Veículo.
 *
 *   Camada 1: substring direto em description/category/subcategory
 *   Camada 2: fuzzy levenshtein em description (typos)
 *   Camada 3: léxico canônico L2→L1 (só se camadas 1+2 não pegaram NADA)
 */
function matchRef(ref: string, items: CancelResolverItem[]): number[] {
  const needle = stripAccentsLower(ref)
  if (!needle || needle.length < 2) return []

  // Camada 1: substring
  const substringHits: number[] = []
  items.forEach((it, i) => {
    const desc = stripAccentsLower(it.description ?? '')
    const cat = stripAccentsLower(it.category ?? '')
    const sub = stripAccentsLower(it.subcategory ?? '')
    if (desc.includes(needle) || cat.includes(needle) || sub.includes(needle)) {
      substringHits.push(i + 1)
    }
  })
  if (substringHits.length > 0) return substringHits

  // Camada 2: fuzzy em description (typos)
  if (needle.length >= 4) {
    const fuzzyHits: number[] = []
    items.forEach((it, i) => {
      const desc = stripAccentsLower(it.description ?? '')
      if (!desc) return
      // testa cada token da description
      const tokens = desc.split(/\s+/).filter(Boolean)
      const threshold = needle.length <= 5 ? 1 : 2 // tolera transposições "mercaod↔mercado"
      for (const tok of tokens) {
        if (Math.abs(tok.length - needle.length) > threshold + 1) continue
        if (levenshtein(needle, tok) <= threshold) {
          fuzzyHits.push(i + 1)
          break
        }
      }
    })
    if (fuzzyHits.length > 0) return fuzzyHits
  }

  // Camada 3: léxico canônico (último recurso)
  const canonical = getCanonicalL1ForL2Term(ref)
  if (canonical) {
    const lexicalHits: number[] = []
    items.forEach((it, i) => {
      const slugCat = stripAccentsLower(it.category ?? '').replace(/\s+/g, '')
      if (slugCat.includes(canonical.parent_l1_slug)) lexicalHits.push(i + 1)
    })
    if (lexicalHits.length > 0) return lexicalHits
  }
  return []
}

function resolveOrdinal(ordinal: CancelOrdinal, total: number): number | null {
  switch (ordinal) {
    case 'first': return total >= 1 ? 1 : null
    case 'last': return total >= 1 ? total : null
    case 'penultimate': return total >= 2 ? total - 1 : null
    case 'antepenultimate': return total >= 3 ? total - 2 : null
    default: return null
  }
}

/**
 * Resolve o payload IA-first em uma lista final de índices 1-based.
 *
 * Ordem de aplicação:
 *   1. Coleta candidatos de indices/ordinals/refs/range (UNION).
 *   2. Aplica exclude (DIFF).
 *   3. Se nenhum field foi enviado → resolved=[] (caller decide fallback).
 */
export function resolveCancelTargets(
  payload: CancelResolverPayload,
  items: CancelResolverItem[],
): CancelResolveResult {
  const total = items.length
  const reasons: CancelResolveResult['reasons'] = []
  const unmatched: string[] = []
  const collected = new Set<number>()

  // 1. indices literais
  if (Array.isArray(payload.indices)) {
    for (const raw of payload.indices) {
      const n = Number(raw)
      if (Number.isInteger(n) && n >= 1 && n <= total) {
        collected.add(n)
        reasons.push({ idx: n, source: 'index' })
      }
    }
  }

  // 2. ordinals
  if (Array.isArray(payload.ordinals)) {
    for (const ord of payload.ordinals) {
      const n = resolveOrdinal(ord, total)
      if (n !== null) {
        collected.add(n)
        reasons.push({ idx: n, source: 'ordinal', detail: ord })
      }
    }
  }

  // 3. range {from, to}
  if (payload.range && typeof payload.range.from === 'number' && typeof payload.range.to === 'number') {
    const from = Math.max(1, Math.min(total, Math.floor(payload.range.from)))
    const to = Math.max(1, Math.min(total, Math.floor(payload.range.to)))
    const [lo, hi] = from <= to ? [from, to] : [to, from]
    for (let n = lo; n <= hi; n++) {
      collected.add(n)
      reasons.push({ idx: n, source: 'range', detail: `${lo}-${hi}` })
    }
  }

  // 4. refs textuais ("aquele do mercado", "o da gasolina")
  if (Array.isArray(payload.refs_textuais)) {
    for (const ref of payload.refs_textuais) {
      if (typeof ref !== 'string' || !ref.trim()) continue
      const matches = matchRef(ref, items)
      if (matches.length === 0) {
        unmatched.push(ref.trim())
        continue
      }
      for (const n of matches) {
        if (!collected.has(n)) {
          collected.add(n)
          reasons.push({ idx: n, source: 'ref', detail: ref.trim() })
        }
      }
    }
  }

  // 5. exclude (sempre por último)
  if (Array.isArray(payload.exclude)) {
    for (const raw of payload.exclude) {
      const n = Number(raw)
      if (Number.isInteger(n) && collected.has(n)) {
        collected.delete(n)
      }
    }
  }

  // Caso especial: usuário disse só "exclui todos menos o 3" — caller passou
  // exclude sem nenhum indice. Tratamos como "todos do lote menos exclude".
  const hasAnyPositive = (payload.indices?.length ?? 0) > 0
    || (payload.ordinals?.length ?? 0) > 0
    || (payload.refs_textuais?.length ?? 0) > 0
    || !!payload.range
  if (!hasAnyPositive && Array.isArray(payload.exclude) && payload.exclude.length > 0) {
    const excludeSet = new Set(payload.exclude.map((n) => Number(n)).filter((n) => Number.isInteger(n)))
    for (let n = 1; n <= total; n++) {
      if (!excludeSet.has(n)) {
        collected.add(n)
        reasons.push({ idx: n, source: 'index', detail: `all_except_${[...excludeSet].join(',')}` })
      }
    }
  }

  const resolved = Array.from(collected).sort((a, b) => a - b)
  return { resolved, unmatched, reasons }
}
