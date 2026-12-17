/**
 * Top Categories Ranker (Fix 20) — UX/ranking determinístico, NÃO interpretação.
 *
 * Princípio: o Gemini é a única fonte de interpretação semântica
 * (Invariante 0 da Carta Magna). Este módulo NÃO classifica intent, NÃO
 * interpreta texto livre — apenas ordena o catálogo do org por relevância
 * pra exibir no WhatsApp.
 *
 * Quando usar:
 *  - executeQuery → categories_list / subcategories_list (mostrar Top 5)
 *  - Sugerir categorias na confirmação de despesa quando "Outros"
 *
 * Critério de score (puramente determinístico):
 *  - 0.50 × uso da categoria nos últimos 90d (normalizado pelo top1)
 *  - 0.30 × uso da categoria PARA esse fornecedor/descrição (boost contextual)
 *  - 0.20 × match em classification_rules da org pra esse termo
 *
 * Não há regex de aliases, não há lista hardcoded, não há fallback que
 * "adivinha" intent. É só ranking de uso histórico.
 */

import { getOrgCategories, type OrgCategory } from '../categories.ts'
import { fetchAllRows } from '../fetchAllRows.ts'

export interface RankedCategory {
  slug: string
  nome: string
  score: number
  reason: 'usage' | 'context_match' | 'rule_match' | 'native_default'
  hits_90d: number
}

export interface RankTopCategoriesArgs {
  supabase: any
  organizationId: string
  /** Tipo do contexto. 'pagar' = despesa, 'receber' = receita. */
  tipo: 'pagar' | 'receber'
  /** Quantas categorias retornar no topo. Default 5. */
  limit?: number
  /** Descrição/título do lançamento ativo, usado pra boost contextual. */
  contextDescription?: string | null
  /** Nome do fornecedor (quando extraído pelo Gemini), usado pra boost contextual. */
  contextSupplier?: string | null
}

export interface RankTopCategoriesResult {
  /** Top N categorias rankeadas. */
  top: RankedCategory[]
  /** Total de categorias do tipo no catálogo do org. */
  total: number
  /** True quando total > limit — UI deve oferecer Magic Link "ver tudo". */
  hasMore: boolean
}

const LOOKBACK_DAYS = 90

function normalizeForMatch(s: string | null | undefined): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
}

/**
 * Conta uso de categoria nos últimos 90 dias na tabela alvo.
 * Retorna mapa: { categoria_slug_lower -> count }.
 */
async function fetchCategoryUsage(
  supabase: any,
  orgId: string,
  table: 'contas_pagar' | 'contas_receber',
): Promise<Record<string, number>> {
  const cutoff = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const { data, error } = await fetchAllRows(() => supabase
    .from(table)
    .select('categoria')
    .eq('organization_id', orgId)
    .neq('status', 'cancelado')
    .gte('created_at', cutoff)
    .not('categoria', 'is', null)
    .order('id'), { maxRows: 20_000 })

  if (error || !data) return {}

  const counts: Record<string, number> = {}
  for (const row of data) {
    const key = normalizeForMatch(row.categoria)
    if (!key) continue
    counts[key] = (counts[key] || 0) + 1
  }
  return counts
}

/**
 * Conta uso de categoria pra descrições similares (ILIKE %term%) nos últimos 90d.
 * Boost contextual: se o user costuma classificar "lovable" como "Serviços",
 * essa categoria sobe quando a descrição tem "lovable".
 */
async function fetchContextualUsage(
  supabase: any,
  orgId: string,
  table: 'contas_pagar' | 'contas_receber',
  searchTerms: string[],
): Promise<Record<string, number>> {
  if (searchTerms.length === 0) return {}
  const cutoff = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()

  const orFilter = searchTerms
    .filter((t) => t && t.length >= 3)
    .slice(0, 3)
    .map((t) => `descricao.ilike.%${t.replace(/[%_,]/g, '')}%`)
    .join(',')

  if (!orFilter) return {}

  const { data, error } = await supabase
    .from(table)
    .select('categoria')
    .eq('organization_id', orgId)
    .neq('status', 'cancelado')
    .gte('created_at', cutoff)
    .not('categoria', 'is', null)
    .or(orFilter)
    .limit(200)

  if (error || !data) return {}

  const counts: Record<string, number> = {}
  for (const row of data) {
    const key = normalizeForMatch(row.categoria)
    if (!key) continue
    counts[key] = (counts[key] || 0) + 1
  }
  return counts
}

/**
 * Busca regras de classificação que casam com os termos do contexto.
 * Resultado: mapa { categoria_slug_lower -> peso }.
 */
async function fetchRuleMatches(
  supabase: any,
  orgId: string,
  searchTerms: string[],
): Promise<Record<string, number>> {
  if (searchTerms.length === 0) return {}
  const orFilter = searchTerms
    .filter((t) => t && t.length >= 3)
    .slice(0, 3)
    .map((t) => `keyword.ilike.%${t.replace(/[%_,]/g, '')}%`)
    .join(',')

  if (!orFilter) return {}

  const { data, error } = await supabase
    .from('classification_rules')
    .select('keyword, categoria, correction_count')
    .eq('organization_id', orgId)
    .or(orFilter)
    .limit(50)

  if (error || !data) return {}

  const weights: Record<string, number> = {}
  for (const row of data) {
    const key = normalizeForMatch(row.categoria)
    if (!key) continue
    const w = Math.max(1, Number(row.correction_count) || 1)
    weights[key] = Math.max(weights[key] || 0, w)
  }
  return weights
}

/**
 * Extrai termos de busca do contexto (descrição + fornecedor).
 * Tokens >=3 chars, sem acento.
 */
function extractSearchTerms(description?: string | null, supplier?: string | null): string[] {
  const raw = `${supplier || ''} ${description || ''}`.toLowerCase()
  const tokens = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3)
  return Array.from(new Set(tokens)).slice(0, 5)
}

/**
 * Função principal: ranqueia categorias do org pelo critério determinístico.
 */
export async function rankTopCategories(args: RankTopCategoriesArgs): Promise<RankTopCategoriesResult> {
  const limit = Math.max(1, Math.min(args.limit ?? 5, 10))
  const table = args.tipo === 'receber' ? 'contas_receber' : 'contas_pagar'

  let payload
  try {
    payload = await getOrgCategories(args.supabase, args.organizationId)
  } catch {
    return { top: [], total: 0, hasMore: false }
  }

  const catalog: OrgCategory[] = args.tipo === 'receber'
    ? payload.incomeCategories
    : payload.expenseCategories

  if (catalog.length === 0) return { top: [], total: 0, hasMore: false }

  const searchTerms = extractSearchTerms(args.contextDescription, args.contextSupplier)

  const [usage, contextual, ruleMatches] = await Promise.all([
    fetchCategoryUsage(args.supabase, args.organizationId, table),
    fetchContextualUsage(args.supabase, args.organizationId, table, searchTerms),
    fetchRuleMatches(args.supabase, args.organizationId, searchTerms),
  ])

  // Normaliza pelo top1 de cada componente pra ficar em [0,1]
  const maxUsage = Math.max(1, ...Object.values(usage))
  const maxContextual = Math.max(1, ...Object.values(contextual))
  const maxRule = Math.max(1, ...Object.values(ruleMatches))

  const ranked: RankedCategory[] = catalog.map((c) => {
    const slugKey = normalizeForMatch(c.slug)
    const nomeKey = normalizeForMatch(c.nome)

    const hits = (usage[slugKey] || 0) + (usage[nomeKey] || 0)
    const ctxHits = (contextual[slugKey] || 0) + (contextual[nomeKey] || 0)
    const ruleHit = Math.max(ruleMatches[slugKey] || 0, ruleMatches[nomeKey] || 0)

    const usageNorm = hits / maxUsage
    const ctxNorm = ctxHits / maxContextual
    const ruleNorm = ruleHit / maxRule

    const score = usageNorm * 0.5 + ctxNorm * 0.3 + ruleNorm * 0.2

    let reason: RankedCategory['reason'] = 'usage'
    if (ruleNorm > 0 && ruleNorm >= ctxNorm && ruleNorm * 0.2 >= usageNorm * 0.5)
      reason = 'rule_match'
    else if (ctxNorm > 0 && ctxNorm * 0.3 > usageNorm * 0.5)
      reason = 'context_match'
    else if (hits === 0 && ctxHits === 0 && ruleHit === 0)
      reason = 'native_default'

    return {
      slug: c.slug,
      nome: c.nome,
      score,
      reason,
      hits_90d: hits,
    }
  })

  // Ordena: score DESC, depois alfabético pra estabilidade
  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.nome.localeCompare(b.nome, 'pt-BR')
  })

  const top = ranked.slice(0, limit)
  const total = catalog.length
  const hasMore = total > limit

  return { top, total, hasMore }
}

/**
 * Variante pra subcategorias de uma categoria pai.
 */
export async function rankTopSubcategories(args: {
  supabase: any
  organizationId: string
  parentCategorySlug: string
  tipo: 'pagar' | 'receber'
  limit?: number
  contextDescription?: string | null
  contextSupplier?: string | null
}): Promise<{
  top: Array<{ slug: string; nome: string; score: number; hits_90d: number }>
  total: number
  hasMore: boolean
}> {
  const limit = Math.max(1, Math.min(args.limit ?? 5, 10))
  const table = args.tipo === 'receber' ? 'contas_receber' : 'contas_pagar'

  let payload
  try {
    payload = await getOrgCategories(args.supabase, args.organizationId)
  } catch {
    return { top: [], total: 0, hasMore: false }
  }

  const subs = payload.subcategoriesByCategory[args.parentCategorySlug] ?? []
  if (subs.length === 0) return { top: [], total: 0, hasMore: false }

  // Conta uso de subcategoria nos últimos 90d (para essa categoria pai)
  const cutoff = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const { data: usageData } = await args.supabase
    .from(table)
    .select('subcategoria')
    .eq('organization_id', args.organizationId)
    .eq('categoria', args.parentCategorySlug)
    .neq('status', 'cancelado')
    .gte('created_at', cutoff)
    .not('subcategoria', 'is', null)
    .limit(1000)

  const usage: Record<string, number> = {}
  for (const row of (usageData ?? []) as any[]) {
    const key = normalizeForMatch(row.subcategoria)
    if (!key) continue
    usage[key] = (usage[key] || 0) + 1
  }

  // Boost contextual (descrição/fornecedor)
  const searchTerms = extractSearchTerms(args.contextDescription, args.contextSupplier)
  let contextual: Record<string, number> = {}
  if (searchTerms.length > 0) {
    const orFilter = searchTerms
      .filter((t) => t.length >= 3)
      .slice(0, 3)
      .map((t) => `descricao.ilike.%${t.replace(/[%_,]/g, '')}%`)
      .join(',')
    if (orFilter) {
      const { data: ctxData } = await args.supabase
        .from(table)
        .select('subcategoria')
        .eq('organization_id', args.organizationId)
        .eq('categoria', args.parentCategorySlug)
        .neq('status', 'cancelado')
        .gte('created_at', cutoff)
        .not('subcategoria', 'is', null)
        .or(orFilter)
        .limit(200)
      for (const row of (ctxData ?? []) as any[]) {
        const key = normalizeForMatch(row.subcategoria)
        if (!key) continue
        contextual[key] = (contextual[key] || 0) + 1
      }
    }
  }

  const maxUsage = Math.max(1, ...Object.values(usage))
  const maxCtx = Math.max(1, ...Object.values(contextual))

  const ranked = subs.map((s) => {
    const slugKey = normalizeForMatch(s.slug)
    const nomeKey = normalizeForMatch(s.nome)
    const hits = (usage[slugKey] || 0) + (usage[nomeKey] || 0)
    const ctxHits = (contextual[slugKey] || 0) + (contextual[nomeKey] || 0)
    const score = (hits / maxUsage) * 0.6 + (ctxHits / maxCtx) * 0.4
    return { slug: s.slug, nome: s.nome, score, hits_90d: hits }
  })

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.nome.localeCompare(b.nome, 'pt-BR')
  })

  const top = ranked.slice(0, limit)
  return { top, total: subs.length, hasMore: subs.length > limit }
}
