/**
 * subcategoryMostUsed — Camada 4.5 (Fix 56.20) + Fix 66 (afinidade obrigatória)
 *
 * Quando as Camadas 1-4 não conseguem resolver subcategoria, em vez de cair
 * direto no fallback "Geral" (Camada 5), olhamos o HISTÓRICO REAL do usuário
 * pra essa categoria nos últimos 90 dias e escolhemos a subcategoria que ele
 * mais usa. Funciona pra categorias nativas E personalizadas (query é por slug).
 *
 * Fix 66 — AFINIDADE OBRIGATÓRIA:
 *   "mais usada" sem relação com a descrição é chute com cara de dado. Um lote
 *   real mandou "Panelas para casa", "Boné" e "Doce do shopping" pra
 *   `compras › assinaturas` só porque era a sub mais frequente da categoria.
 *   Agora só devolvemos a sub mais usada quando existe afinidade de token
 *   entre a descrição do lançamento e o nome da subcategoria. Sem afinidade,
 *   retorna null → Camada 5 ("Geral"), que é um vazio honesto.
 *
 * Regras anti-ruído:
 *   - Mínimo 2 ocorrências (evita promover acidente único).
 *   - Ignora subcategoria "Geral" (não queremos perpetuar fallback).
 *   - Lookback fixo de 90 dias.
 *   - NUNCA throws — em qualquer falha devolve null e a cascata segue.
 */

const LOOKBACK_DAYS = 90
const MIN_HITS = 2

export interface MostUsedSubcategoryResult {
  subcategorySlug: string
  subcategoryDisplayName: string
  hits: number
}

function tokenize(value: string): string[] {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 3)
}

/**
 * Afinidade de token entre a descrição do lançamento e o nome da subcategoria.
 * Basta um token em comum (ou um conter o outro) — é uma barreira contra o
 * chute cego, não um classificador semântico.
 */
export function hasSubcategoryAffinity(description: string, subName: string): boolean {
  const descTokens = tokenize(description)
  const subTokens = tokenize(subName)
  if (descTokens.length === 0 || subTokens.length === 0) return false
  for (const d of descTokens) {
    for (const s of subTokens) {
      if (d === s) return true
      if (d.length >= 4 && s.length >= 4 && (d.includes(s) || s.includes(d))) return true
    }
  }
  return false
}

export async function getMostUsedSubcategory(
  supabase: any,
  organizationId: string,
  params: {
    categorySlug: string
    /** 'pagar' (despesa) ou 'receber' (receita). Default 'pagar'. */
    tipo?: 'pagar' | 'receber'
    /** Fix 66 — descrição do lançamento; sem afinidade com a sub, não aplica. */
    description?: string | null
  },
): Promise<MostUsedSubcategoryResult | null> {

  const catSlug = (params.categorySlug || '').trim().toLowerCase()
  if (!catSlug || !organizationId) return null

  const table = params.tipo === 'receber' ? 'contas_receber' : 'contas_pagar'

  try {
    const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
      .toISOString().slice(0, 10)

    const { data, error } = await supabase
      .from(table)
      .select('subcategoria')
      .eq('organization_id', organizationId)
      .ilike('categoria', catSlug)
      .not('subcategoria', 'is', null)
      .gte('data_vencimento', since)
      .neq('status', 'cancelado')
      .limit(500)

    if (error) {
      console.warn('[subcategoryMostUsed] query failed:', error.message)
      return null
    }
    if (!data || data.length === 0) return null

    const counts = new Map<string, number>()
    for (const row of data as Array<{ subcategoria: string | null }>) {
      const s = (row.subcategoria || '').trim()
      if (!s) continue
      // Ignora fallback "Geral" — não queremos perpetuar o fardo técnico.
      if (s.toLowerCase() === 'geral') continue
      counts.set(s, (counts.get(s) || 0) + 1)
    }

    if (counts.size === 0) return null

    const ranked = [...counts.entries()]
      .map(([name, hits]) => ({ name, hits }))
      .filter((c) => c.hits >= MIN_HITS)
      .sort((a, b) => b.hits - a.hits)

    if (ranked.length === 0) return null

    // Fix 66 — só vale a sub mais usada que tenha afinidade com a descrição.
    const description = (params.description || '').trim()
    const best = ranked.find((c) => hasSubcategoryAffinity(description, c.name))

    if (!best) {
      console.info('[subcategoryMostUsed][no_affinity]', JSON.stringify({
        organization_id: organizationId,
        categoria: catSlug,
        description: description.slice(0, 60),
        top_candidate: ranked[0]?.name ?? null,
      }))
      return null
    }

    return {
      subcategorySlug: best.name,
      subcategoryDisplayName: best.name,
      hits: best.hits,
    }

  } catch (e) {
    console.warn('[subcategoryMostUsed] threw:', (e as Error).message)
    return null
  }
}
