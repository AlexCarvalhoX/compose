// Busca semântica de subcategorias por embedding via pgvector.
//
// Resolve o problema da heurística textual antiga ("o slug L1 precisa aparecer
// literal no texto pra trazer suas subs"): com embedding, "gasolina" sempre
// traz `transporte > combustivel` mesmo sem a org ter histórico.
//
// Caminho crítico: embed do texto (~50-150ms) + RPC pgvector (~10-30ms).
// Tudo cacheado por (org_id, sha1(text)) em memória do edge runtime por 1h.
// Falha silenciosa devolve [] — caller cai no comportamento antigo.

import { embedText } from './aiEmbedding.ts'

export interface SemanticSubcategoryHit {
  categoria: string // slug
  subcategoria: string // slug
  similarity: number
  categoria_nome?: string
  subcategoria_nome?: string
}

interface CacheEntry {
  at: number
  data: SemanticSubcategoryHit[]
}

const CACHE = new Map<string, CacheEntry>()
const TTL_MS = 60 * 60 * 1000 // 1h
const MAX_ENTRIES = 500

async function sha1Hex(s: string): Promise<string> {
  const data = new TextEncoder().encode(s)
  const buf = await crypto.subtle.digest('SHA-1', data)
  const arr = Array.from(new Uint8Array(buf))
  return arr.map((b) => b.toString(16).padStart(2, '0')).join('')
}

function normalizeText(s: string): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function evictIfNeeded() {
  if (CACHE.size < MAX_ENTRIES) return
  // Drop oldest 20%
  const entries = [...CACHE.entries()].sort((a, b) => a[1].at - b[1].at)
  const drop = Math.ceil(entries.length * 0.2)
  for (let i = 0; i < drop; i++) CACHE.delete(entries[i][0])
}

export interface SemanticSearchOptions {
  matchCount?: number
  minSimilarity?: number
  timeoutMs?: number
  trace_id?: string | null
}

export async function searchSemanticSubcategories(
  supabase: any,
  orgId: string,
  text: string,
  opts: SemanticSearchOptions = {},
): Promise<SemanticSubcategoryHit[]> {
  if (!supabase || !orgId) return []
  const norm = normalizeText(text)
  if (norm.length < 2) return []

  const matchCount = opts.matchCount ?? 12
  const minSim = opts.minSimilarity ?? 0.35

  const key = `${orgId}:${matchCount}:${await sha1Hex(norm)}`
  const hit = CACHE.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data

  const vec = await embedText(norm, {
    timeoutMs: opts.timeoutMs ?? 6000,
    supabase,
    organization_id: orgId,
    trace_id: opts.trace_id ?? null,
  })
  if (!vec) return []

  try {
    const { data, error } = await supabase.rpc('match_subcategorias_semantic', {
      p_org_id: orgId,
      p_query_embedding: vec,
      p_match_count: matchCount,
    })
    if (error) {
      console.warn('[semanticSubcategorySearch] rpc error:', error.message)
      return []
    }
    const rows = Array.isArray(data) ? data : []
    const mapped: SemanticSubcategoryHit[] = rows
      .map((r: any) => ({
        categoria: String(r?.categoria_slug ?? ''),
        subcategoria: String(r?.subcategoria_slug ?? ''),
        categoria_nome: r?.categoria_nome ?? undefined,
        subcategoria_nome: r?.subcategoria_nome ?? undefined,
        similarity: typeof r?.similarity === 'number' ? r.similarity : 0,
      }))
      .filter((r: SemanticSubcategoryHit) => r.categoria && r.subcategoria && r.similarity >= minSim)

    evictIfNeeded()
    CACHE.set(key, { at: Date.now(), data: mapped })

    try {
      console.info('[semantic_subs_injected]', JSON.stringify({
        org_id: orgId,
        text_preview: norm.slice(0, 40),
        hits: mapped.length,
        top_pair: mapped[0] ? `${mapped[0].categoria}>${mapped[0].subcategoria}` : null,
        top_sim: mapped[0]?.similarity ?? null,
      }))
    } catch {
      // best-effort log
    }

    return mapped
  } catch (e) {
    console.warn('[semanticSubcategorySearch] threw:', (e as Error).message)
    return []
  }
}

/** Para testes ou rotinas que precisam invalidar (ex: backfill recém-rodado). */
export function clearSemanticSubcategoryCache(): void {
  CACHE.clear()
}
