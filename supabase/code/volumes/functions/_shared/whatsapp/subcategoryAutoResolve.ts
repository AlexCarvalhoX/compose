/**
 * subcategoryAutoResolve — Invariante 11 (Carta Magna)
 *
 * Resolve automaticamente a subcategoria de um lançamento financeiro quando
 * a IA não fornece. Usado pelo pipeline de Recepção (executeExpense) para
 * garantir que o recibo SEMPRE tenha L2 = "Categoria › Subcategoria".
 *
 * Estratégia em 2 camadas (a primeira que matchar com confidence ≥ 0.7 vence):
 *   1. classification_rules — regra do org (ex.: "google ads" → Marketing Digital)
 *   2. token-match contra catálogo do org — fallback determinístico
 *
 * Front: shared (importável por reception/edit/interaction)
 *
 * @see docs/whatsapp-taxonomy.md §"Utilitários compartilhados"
 * @see docs/axia-product-invariants.md §"Invariante 11"
 */

const MIN_CONFIDENCE = 0.7

export interface AutoResolveResult {
  subcategorySlug: string | null
  subcategoryDisplayName: string | null
  confidence: number
  source: 'rule' | 'token_match' | 'none'
}

interface SubcategoryRow {
  id: string
  nome: string
  slug: string | null
  categoria: string
}

/**
 * Match de keyword com fronteira de palavra (aceita keywords multi-token).
 * Evita "casa" casar dentro de "casaco" / "casamento".
 * Exportado pra ser coberto por teste de invariante.
 */
export function matchesWholeWord(haystack: string, keyword: string): boolean {
  const h = ` ${haystack.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  const k = ` ${keyword.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  if (k.trim().length === 0) return false
  return h.includes(k)
}



/**
 * Tenta resolver a subcategoria. NUNCA throws — em qualquer falha retorna
 * `{ source: 'none', confidence: 0 }` pra não quebrar o pipeline de registro.
 */
export async function autoResolveSubcategory(
  supabase: any,
  orgId: string,
  params: {
    description: string | null | undefined
    categorySlug: string | null | undefined
    /** Subcategoria já fornecida pela IA — se presente e ≥ 0.7, mantém. */
    aiSubcategory?: string | null
  },
): Promise<AutoResolveResult> {
  const desc = (params.description || '').trim().toLowerCase()
  const catSlug = (params.categorySlug || '').trim().toLowerCase()

  // Já tem subcategoria da IA? confia (foi validada pelo intent prompt).
  if (params.aiSubcategory && params.aiSubcategory.trim()) {
    return {
      subcategorySlug: params.aiSubcategory.trim(),
      subcategoryDisplayName: null, // resolver downstream resolve display name
      confidence: 1,
      source: 'rule',
    }
  }

  if (!desc || !catSlug) {
    return { subcategorySlug: null, subcategoryDisplayName: null, confidence: 0, source: 'none' }
  }

  // ── Camada 1: classification_rules do org ─────────────────────────────────
  // Auditoria seguros (L2): antes escolhíamos a PRIMEIRA regra cuja keyword
  // estivesse contida na descrição, sem ordem definida no SQL. Isso deixava
  // "casa" (curta) vencer "seguro casa" (específica) por acaso de ordenação.
  // Agora aplicamos o mesmo critério do L1 (`match_classification_rule`):
  // keyword mais longa > maior correction_count > correção mais recente.
  // Match exige fronteira de palavra pra "casa" não casar dentro de "casaco".
  try {
    const { data: rules } = await supabase
      .from('classification_rules')
      .select('keyword, subcategoria, correction_count, last_corrected_at')
      .eq('organization_id', orgId)
      .ilike('categoria', catSlug)
      .not('subcategoria', 'is', null)
      .limit(200)

    if (rules && rules.length > 0) {
      const candidates = (rules as Array<{ keyword?: string; subcategoria?: string; correction_count?: number; last_corrected_at?: string | null }>)
        .map((r) => ({ ...r, kw: (r.keyword || '').trim().toLowerCase() }))
        .filter((r) => r.kw.length > 0 && matchesWholeWord(desc, r.kw))
        .sort((a, b) => {
          if (b.kw.length !== a.kw.length) return b.kw.length - a.kw.length
          const cc = (b.correction_count ?? 0) - (a.correction_count ?? 0)
          if (cc !== 0) return cc
          const at = (b.last_corrected_at ?? '').localeCompare(a.last_corrected_at ?? '')
          return at
        })

      const winner = candidates[0]
      if (winner) {
        return {
          subcategorySlug: winner.subcategoria as string,
          subcategoryDisplayName: null,
          confidence: 0.9,
          source: 'rule',
        }
      }
    }
  } catch (e) {
    console.warn('[subcategoryAutoResolve] rules lookup failed:', (e as Error).message)
  }


  // ── Camada 2: token-match contra catálogo do org ──────────────────────────
  // Fix 43.10 — coluna real é `categoria` (text/slug), NÃO `categoria_id`.
  // Bug histórico fazia toda a Camada 2 falhar silenciosamente.
  try {
    const { data: subs } = await supabase
      .from('subcategorias')
      .select('id, nome, slug, categoria')
      .ilike('categoria', catSlug)
      .or(`organization_id.eq.${orgId},organization_id.is.null`)
      .limit(100)

    if (!subs || subs.length === 0) {
      return { subcategorySlug: null, subcategoryDisplayName: null, confidence: 0, source: 'none' }
    }

    const tokens = desc.split(/\s+/).filter((t) => t.length >= 3)
    let best: { sub: SubcategoryRow; score: number } | null = null

    // Fix 43.10 — containment bidirecional + prefix-match cobre "bike"⊂"bicicleta",
    // "academ"⊂"academia", etc. Sem isso o token-match nunca casava abreviações.
    const sharedPrefix = (a: string, b: string, min = 4) => {
      const len = Math.min(a.length, b.length)
      let i = 0
      while (i < len && a[i] === b[i]) i++
      return i >= min ? i : 0
    }

    for (const sub of subs as SubcategoryRow[]) {
      const subName = (sub.nome || '').toLowerCase()
      const subSlug = (sub.slug || '').toLowerCase()
      let score = 0
      // Match exato no nome → score forte
      if (desc.includes(subName) && subName.length >= 4) score += 0.95
      else if (subSlug && desc.includes(subSlug) && subSlug.length >= 4) score += 0.9
      // Token match parcial (containment bidirecional + prefix)
      for (const tok of tokens) {
        if (subName.includes(tok) || (subSlug && subSlug.includes(tok))) {
          score += 0.5
        } else if (tok.length >= 4 && (tok.includes(subName) || (subSlug && tok.includes(subSlug)))) {
          score += 0.45
        } else if (sharedPrefix(tok, subName) >= 4 || (subSlug && sharedPrefix(tok, subSlug) >= 4)) {
          score += 0.4
        }
      }
      if (score > 0 && (!best || score > best.score)) best = { sub, score }
    }

    if (best && best.score >= MIN_CONFIDENCE) {
      return {
        subcategorySlug: best.sub.slug || best.sub.nome,
        subcategoryDisplayName: best.sub.nome,
        confidence: Math.min(1, best.score),
        source: 'token_match',
      }
    }
  } catch (e) {
    console.warn('[subcategoryAutoResolve] token-match failed:', (e as Error).message)
  }

  return { subcategorySlug: null, subcategoryDisplayName: null, confidence: 0, source: 'none' }
}
