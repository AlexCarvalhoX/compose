/**
 * descriptionMemory — Fix 60 (description→subcategory binding)
 *
 * Lê o histórico recente da org pra responder: "quando esse usuário lançou
 * uma despesa com EXATAMENTE essa descrição (case/diacrítico insensitive),
 * qual subcategoria ele usou?". Se houve consistência (≥2 lançamentos e
 * ≥60% pra mesma sub), trava nessa sub e ignora o chute zero-shot da IA.
 *
 * Caso de uso real: "carro" → primeira vez IA classificou "manutencao_mecanica",
 * segunda vez classificou "Financiamento". Mesma descrição, sub diferente.
 * Sem memória, cada turno é zero-shot. Esse helper resolve.
 *
 * Janela: 90 dias. Tabelas: contas_pagar (expense) ou contas_receber (income).
 * NUNCA throws — em qualquer falha devolve null e cai no fluxo normal.
 *
 * @see .lovable/plan.md "Onda B — Memória de descrição → subcategoria"
 */

export interface DescriptionMemoryResult {
  /** Slug da subcategoria que predomina no histórico (≥60% e ≥2 ocorrências). */
  subcategorySlug: string
  /** Slug da categoria predominante (geralmente bate com a atual). */
  categorySlug: string | null
  /** Quantas vezes essa sub apareceu na janela. */
  subCount: number
  /** Total de lançamentos com a mesma descrição na janela. */
  totalCount: number
  /** Mais recente created_at do histórico (pra debug). */
  lastSeenAt: string
}

export interface ResolveByDescriptionArgs {
  supabase: any
  organizationId: string
  description: string | null | undefined
  /** 'expense' usa contas_pagar; 'income' usa contas_receber. */
  type: 'expense' | 'income'
  /** ID do lançamento recém-inserido pra excluir do histórico (se já gravou). */
  excludeId?: string | null
  /** Categoria atual (slug) — se vier, só considera histórico dessa mesma categoria. */
  currentCategorySlug?: string | null
  /** Janela em dias. Default 90. */
  windowDays?: number
  /** Mínimo de ocorrências pra considerar memória. Default 2. */
  minCount?: number
  /** Fração mínima de dominância. Default 0.60. */
  minDominance?: number
}

function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * Tenta resolver subcategoria por memória de descrição.
 * Retorna null quando não há histórico suficiente ou em qualquer erro.
 */
export async function resolveSubcategoryByDescription(
  args: ResolveByDescriptionArgs,
): Promise<DescriptionMemoryResult | null> {
  const desc = (args.description || '').trim()
  if (!desc || desc.length < 3) return null

  const table = args.type === 'income' ? 'contas_receber' : 'contas_pagar'
  const windowDays = args.windowDays ?? 90
  const minCount = args.minCount ?? 2
  const minDominance = args.minDominance ?? 0.60
  const cutoffIso = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString()
  const descNorm = normalize(desc)

  try {
    // Busca conservadora: traz tudo dessa org na janela com descrição igual
    // (case-insensitive via ilike). Filtra/normaliza em memória pra cobrir
    // diacríticos. Limit 200 = paranoia anti-runaway.
    let query = args.supabase
      .from(table)
      .select('id, descricao, categoria, subcategoria, created_at, status')
      .eq('organization_id', args.organizationId)
      .neq('status', 'cancelado')
      .not('subcategoria', 'is', null)
      .gte('created_at', cutoffIso)
      .ilike('descricao', desc)
      .order('created_at', { ascending: false })
      .limit(200)

    if (args.excludeId) {
      query = query.neq('id', args.excludeId)
    }

    const { data, error } = await query
    if (error || !Array.isArray(data) || data.length === 0) return null

    // Filtro estrito em memória: descrição normalizada idêntica.
    const matches = (data as any[]).filter((row) => {
      if (!row?.descricao) return false
      return normalize(String(row.descricao)) === descNorm
    })

    if (matches.length < minCount) return null

    // Filtra por categoria atual se fornecida (evita "carro" da Veículo
    // pegar histórico de "carro" que algum dia foi pra Lazer).
    const scoped = args.currentCategorySlug
      ? matches.filter((r) => {
          const rc = String(r.categoria || '').toLowerCase()
          return rc === args.currentCategorySlug!.toLowerCase()
        })
      : matches

    const pool = scoped.length >= minCount ? scoped : matches
    if (pool.length < minCount) return null

    // Conta sub vencedora
    const subCounts = new Map<string, { count: number; categoria: string | null; lastSeen: string }>()
    for (const row of pool) {
      const sub = String(row.subcategoria || '').trim()
      if (!sub) continue
      const cur = subCounts.get(sub)
      if (cur) {
        cur.count++
        if (row.created_at > cur.lastSeen) cur.lastSeen = row.created_at
      } else {
        subCounts.set(sub, {
          count: 1,
          categoria: row.categoria || null,
          lastSeen: row.created_at,
        })
      }
    }

    if (subCounts.size === 0) return null

    // Vencedora = maior count
    let winner: string | null = null
    let winnerCount = 0
    let winnerCategoria: string | null = null
    let winnerLastSeen = ''
    for (const [sub, info] of subCounts) {
      if (info.count > winnerCount) {
        winner = sub
        winnerCount = info.count
        winnerCategoria = info.categoria
        winnerLastSeen = info.lastSeen
      }
    }

    if (!winner || winnerCount < minCount) return null

    const dominance = winnerCount / pool.length
    if (dominance < minDominance) return null

    return {
      subcategorySlug: winner,
      categorySlug: winnerCategoria,
      subCount: winnerCount,
      totalCount: pool.length,
      lastSeenAt: winnerLastSeen,
    }
  } catch (e) {
    console.warn('[descriptionMemory] failed:', (e as Error)?.message || e)
    return null
  }
}
