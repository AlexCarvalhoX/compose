/**
 * Helpers para montar menus numerados de categorias/subcategorias no WhatsApp.
 *
 * Estratégia:
 *  - Top 8 mais usadas (ranking por uso nos últimos 90 dias da org).
 *  - Fallback alfabético se não houver histórico.
 *  - Paginação simples: [9] Ver mais.
 *  - Sempre adiciona [0] Outra (criar nova).
 *
 * Usado pelo interceptor (ramos `[3]`/`[4]`/`[1.4]`/`[1.5]`) e pelo pipeline v2 (batch).
 */

import { enqueueSubcategoryEmbedding } from './whatsapp/embedSubcategoryHook.ts'
import { fetchAllRows } from './fetchAllRows.ts'

const PAGE_SIZE = 8

export interface CategoryOption {
  n: number
  slug: string
  nome: string
  tipo?: string
}

export interface MenuResult {
  text: string
  options: CategoryOption[]
  page: number
  has_more: boolean
  parent_categoria?: string | null
  tipo: 'pagar' | 'receber'
}

function normalizeSlug(input: string): string {
  return (input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/**
 * Conta uso de cada categoria/subcategoria nos últimos 90 dias.
 * Retorna mapa: { categoriaName -> count }.
 */
async function fetchCategoryUsage(
  supabase: any,
  orgId: string,
  tipo: 'pagar' | 'receber',
  field: 'categoria' | 'subcategoria',
): Promise<Record<string, number>> {
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()
  const table = tipo === 'receber' ? 'contas_receber' : 'contas_pagar'
  const { data } = await fetchAllRows(() => supabase
    .from(table)
    .select(field)
    .eq('organization_id', orgId)
    .neq('status', 'cancelado')
    .gte('created_at', cutoff)
    .not(field, 'is', null)
    .order('id'), { maxRows: 20_000 })

  const counts: Record<string, number> = {}
  for (const row of (data || []) as any[]) {
    const v = row[field]
    if (!v) continue
    const key = String(v).toLowerCase()
    counts[key] = (counts[key] || 0) + 1
  }
  return counts
}

/**
 * Constrói menu numerado de categorias para o tipo do lançamento.
 */
export async function buildCategoryMenu(
  supabase: any,
  orgId: string,
  tipo: 'pagar' | 'receber',
  page = 0,
): Promise<MenuResult> {
  const { data: cats } = await supabase.rpc('get_categories_for_org', {
    p_org_id: orgId,
    p_tipo: tipo,
  })

  const list = ((cats || []) as any[])
    .filter((c) => c.tipo === tipo || c.tipo === 'ambos')
    .map((c) => ({ slug: c.slug || normalizeSlug(c.nome), nome: c.nome, tipo: c.tipo }))

  const usage: Record<string, number> = await fetchCategoryUsage(supabase, orgId, tipo, 'categoria').catch(() => ({} as Record<string, number>))

  list.sort((a, b) => {
    const ca = usage[a.nome.toLowerCase()] || usage[a.slug] || 0
    const cb = usage[b.nome.toLowerCase()] || usage[b.slug] || 0
    if (cb !== ca) return cb - ca
    return a.nome.localeCompare(b.nome, 'pt-BR')
  })

  const start = page * PAGE_SIZE
  const slice = list.slice(start, start + PAGE_SIZE)
  const has_more = list.length > start + PAGE_SIZE

  const options: CategoryOption[] = slice.map((c, i) => ({
    n: i + 1,
    slug: c.slug,
    nome: c.nome,
    tipo: c.tipo,
  }))

  const lines = options.map((o) => ` ${o.n}. ${o.nome}`)
  if (has_more) lines.push(' 9. Ver mais')
  lines.push(' 0. Outra (criar nova)')

  const header = `Categorias (${tipo === 'receber' ? 'receita' : 'despesa'}):\n`
  const text = `${header}\n${lines.join('\n')}\n\nManda o número.`

  return { text, options, page, has_more, tipo }
}

/**
 * Constrói menu numerado de subcategorias de uma categoria pai.
 */
export async function buildSubcategoryMenu(
  supabase: any,
  orgId: string,
  parentCatSlug: string,
  parentCatLabel: string,
  tipo: 'pagar' | 'receber',
  page = 0,
): Promise<MenuResult> {
  const { data: subs } = await supabase.rpc('get_subcategories_for_org', {
    p_org_id: orgId,
    p_categoria_slug: parentCatSlug,
  })

  const list = ((subs || []) as any[]).map((s) => ({
    slug: s.slug || normalizeSlug(s.nome),
    nome: s.nome,
  }))

  const usage: Record<string, number> = await fetchCategoryUsage(supabase, orgId, tipo, 'subcategoria').catch(() => ({} as Record<string, number>))

  list.sort((a, b) => {
    const ca = usage[a.nome.toLowerCase()] || usage[a.slug] || 0
    const cb = usage[b.nome.toLowerCase()] || usage[b.slug] || 0
    if (cb !== ca) return cb - ca
    return a.nome.localeCompare(b.nome, 'pt-BR')
  })

  const start = page * PAGE_SIZE
  const slice = list.slice(start, start + PAGE_SIZE)
  const has_more = list.length > start + PAGE_SIZE

  const options: CategoryOption[] = slice.map((s, i) => ({
    n: i + 1,
    slug: s.slug,
    nome: s.nome,
  }))

  const lines = options.map((o) => ` ${o.n}. ${o.nome}`)
  if (has_more) lines.push(' 9. Ver mais')
  lines.push(' 0. Outra (criar nova)')

  const header = list.length === 0
    ? `Você ainda não tem subcategorias em *${parentCatLabel}*.\n`
    : `Subcategorias de *${parentCatLabel}*:\n`

  const text = `${header}\n${lines.join('\n')}\n\nManda o número.`

  return { text, options, page, has_more, parent_categoria: parentCatSlug, tipo }
}

/**
 * Distância de Levenshtein simples (até ~80 chars não tem custo relevante).
 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const m = a.length, n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  return dp[m][n]
}

function normalizeForMatch(s: string): string {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

/**
 * Tenta encontrar match exato/fuzzy entre o nome digitado e a lista existente.
 * Retorna o item se houver match exato OU fuzzy (distância <= 1) OU substring forte.
 */
export function findFuzzyMatch(
  candidates: Array<{ slug: string; nome: string }>,
  proposed: string,
): { slug: string; nome: string; exact: boolean } | null {
  const normProp = normalizeForMatch(proposed)
  if (!normProp) return null

  for (const c of candidates) {
    if (normalizeForMatch(c.nome) === normProp || c.slug === normalizeSlug(proposed)) {
      return { ...c, exact: true }
    }
  }
  // Fuzzy
  let best: { item: { slug: string; nome: string }; dist: number } | null = null
  for (const c of candidates) {
    const d = levenshtein(normalizeForMatch(c.nome), normProp)
    if (d <= 1 && (!best || d < best.dist)) best = { item: c, dist: d }
  }
  return best ? { ...best.item, exact: false } : null
}

/**
 * Carrega lista completa de candidatos (categoria ou subcategoria) para fuzzy match.
 */
export async function loadCandidates(
  supabase: any,
  orgId: string,
  kind: 'category' | 'subcategory',
  parentCatSlug?: string | null,
  tipo?: 'pagar' | 'receber',
): Promise<Array<{ slug: string; nome: string }>> {
  if (kind === 'category') {
    const { data } = await supabase.rpc('get_categories_for_org', {
      p_org_id: orgId,
      p_tipo: tipo || null,
    })
    return ((data || []) as any[])
      .filter((c) => !tipo || c.tipo === tipo || c.tipo === 'ambos')
      .map((c) => ({ slug: c.slug || normalizeSlug(c.nome), nome: c.nome }))
  } else {
    const { data } = await supabase.rpc('get_subcategories_for_org', {
      p_org_id: orgId,
      p_categoria_slug: parentCatSlug || null,
    })
    return ((data || []) as any[]).map((s) => ({
      slug: s.slug || normalizeSlug(s.nome),
      nome: s.nome,
    }))
  }
}

/**
 * Cria categoria custom no escopo da org.
 */
export async function createCustomCategory(
  supabase: any,
  orgId: string,
  userId: string,
  nome: string,
  tipo: 'pagar' | 'receber',
): Promise<{ ok: boolean; slug: string; nome: string; alreadyExisted?: boolean; error?: string }> {
  const cleanName = nome.trim().slice(0, 60)
  const slug = normalizeSlug(cleanName)
  if (!slug) return { ok: false, slug: '', nome: cleanName, error: 'Nome inválido.' }

  const { error } = await supabase.from('categorias').insert({
    organization_id: orgId,
    user_id: userId,
    nome: cleanName,
    slug,
    tipo,
    is_native: false,
  })
  if (error) {
    if ((error as any).code === '23505') {
      return { ok: true, slug, nome: cleanName, alreadyExisted: true }
    }
    return { ok: false, slug, nome: cleanName, error: error.message }
  }
  return { ok: true, slug, nome: cleanName }
}

/**
 * Cria subcategoria custom dentro de uma categoria pai.
 */
export async function createCustomSubcategory(
  supabase: any,
  orgId: string,
  userId: string,
  nome: string,
  parentCatSlug: string,
): Promise<{ ok: boolean; slug: string; nome: string; alreadyExisted?: boolean; error?: string }> {
  const cleanName = nome.trim().slice(0, 60)
  const slug = normalizeSlug(cleanName)
  if (!slug) return { ok: false, slug: '', nome: cleanName, error: 'Nome inválido.' }

  const { data, error } = await supabase.from('subcategorias').insert({
    organization_id: orgId,
    user_id: userId,
    nome: cleanName,
    slug,
    categoria: parentCatSlug,
    is_native: false,
  }).select('id').maybeSingle()
  if (error) {
    if ((error as any).code === '23505') {
      return { ok: true, slug, nome: cleanName, alreadyExisted: true }
    }
    return { ok: false, slug, nome: cleanName, error: error.message }
  }
  // Fire-and-forget embedding hook.
  try {
    if (data?.id) {
      enqueueSubcategoryEmbedding({ subcategoria_id: data.id, organization_id: orgId })
    }
  } catch { /* noop */ }
  return { ok: true, slug, nome: cleanName }
}

/**
 * Detecta se o texto livre parece pergunta sobre opções ("quais tem?", "lista", "?").
 */
export function looksLikeOptionsQuery(text: string): boolean {
  const t = (text || '').trim().toLowerCase()
  if (!t) return false
  if (/^[\?\.]+$/.test(t)) return true
  return /\b(quais|lista|listar|mostra|mostrar|opcoes|opções|tem|que tem)\b/i.test(t)
}
