/**
 * subcategoryAutoCreate — Fix 43.10 (Invariante 11, Camadas 4 + 5)
 *                         + Fix 45 (Confirm-First Categorization)
 *
 * Cria automaticamente uma subcategoria dentro de uma categoria do org.
 * Idempotente por (organization_id, categoria, slug). NUNCA lança.
 *
 * Limites:
 *   - Nome 2..32 chars, com pelo menos 1 letra
 *   - Rate-limit: 5 subs novas/dia/org (auto-criadas, is_native=false)
 *   - Camada 5 helper: `ensureFallbackSubcategory(...)` → garante sub "Geral"
 *     para qualquer categoria, criando uma vez se não existir (sem rate limit).
 *
 * Fix 45 — Gate Confirm-First (apenas para `source='ai_suggested'`):
 *   - Bloqueia nomes genéricos ("Outros", "Geral", "Diversos", "Serviços
 *     digitais", "Coisas", "Vários", "Compras") — palitos de cauda longa
 *     que poluem a estrutura sem agregar valor.
 *   - Exige `min_confidence` (default 0.85, configurável). Se a IA tem
 *     confiança baixa, NÃO cria — caller cai na Camada 5 (Geral) e o recibo
 *     pede a correção do usuário (microergunta natural).
 *   - Quando o usuário corrige ("muda pra Anúncios FB"), o motor de
 *     classificação chama com `source='user_explicit'` (sem gate, sem
 *     blocklist) — aí cria de fato porque o usuário pediu.
 */

import { enqueueSubcategoryEmbedding } from './embedSubcategoryHook.ts'

const MAX_AUTO_CREATE_PER_DAY = 5
/** Fix 66 — teto por LOTE (áudio/imagem com muitos itens num único turno). */
const MAX_AUTO_CREATE_PER_BATCH = 5
const MIN_NAME_LEN = 2
const MAX_NAME_LEN = 32

/** Contadores por lote (vivem só no turno/instância). */
const batchCounters = new Map<string, { used: number; ts: number }>()
const BATCH_COUNTER_TTL_MS = 10 * 60 * 1000

function takeBatchSlot(batchId: string): number {
  const now = Date.now()
  for (const [k, v] of batchCounters) {
    if (now - v.ts > BATCH_COUNTER_TTL_MS) batchCounters.delete(k)
  }
  const entry = batchCounters.get(batchId) ?? { used: 0, ts: now }
  entry.used += 1
  entry.ts = now
  batchCounters.set(batchId, entry)
  return entry.used
}

/** Fix 45 — confiança mínima padrão pra Camada 4 (ai_suggested). */
const DEFAULT_MIN_CONFIDENCE = 0.85


/**
 * Fix 45 — Blocklist anti-genérico. Slugs (normalizados) que NUNCA podem
 * virar subcategoria nova vinda da IA. Se a IA propor um desses, retorna
 * `blocked_generic` e o caller cai no fallback "Geral" + microergunta.
 *
 * Rationale: nomes genéricos viram lixo de cauda longa. Se o item é
 * realmente "Outros", a Camada 5 já garante a sub "Geral" — não precisa
 * criar uma sub "Diversos" duplicada.
 */
const GENERIC_NAME_BLOCKLIST = new Set([
  'outros', 'outro', 'outras', 'outra',
  'geral', 'gerais',
  'diversos', 'diverso', 'diversas', 'diversa',
  'servicos_digitais', 'servico_digital', 'servicos_online', 'servico_online',
  'coisas', 'coisa',
  'varios', 'varias', 'vario', 'varia',
  'compras', 'compra',
  'gastos', 'gasto',
  'despesas', 'despesa',
  'misc', 'miscelanea', 'miscelaneo',
  'sem_categoria', 'sem_subcategoria',
  'nao_classificado', 'nao_categorizado',
])

export interface AutoCreateSubArgs {
  supabase: any
  organization_id: string
  user_id: string
  category_slug: string
  raw_name: string
  /**
   * Origem da criação (define se passa pelo gate Fix 45):
   *   - 'ai_suggested'      → Camada 4: gate ativo (blocklist + min_confidence)
   *   - 'user_explicit'     → usuário pediu explicitamente: gate desativado
   *   - 'fallback_generic'  → Camada 5 ("Geral"): gate desativado, sem rate-limit
   */
  source: 'ai_suggested' | 'user_explicit' | 'fallback_generic'
  /**
   * Fix 45 — Confiança da IA (0..1). Só consultada quando source='ai_suggested'.
   * Default: 0.85. Abaixo disso, retorna `low_confidence` sem criar.
   */
  ai_confidence?: number
  /**
   * Fix 45 — Override do mínimo (raro, pra testes). Default: 0.85.
   */
  min_confidence?: number
  /**
   * Fix 66 — id do lote em processamento. Quando presente, o rate-limit passa
   * a ser por lote (5 subs novas) em vez do teto diário do org.
   */
  batch_id?: string | null

}

export interface AutoCreateSubResult {
  ok: boolean
  slug?: string
  display_name?: string
  created_now?: boolean
  reason?:
    | 'invalid_name'
    | 'rate_limit_exceeded'
    | 'db_error'
    | 'missing_args'
    | 'blocked_generic'
    | 'low_confidence'
}

export function slugifySubName(name: string): string {
  return (name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s_-]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40)
}

function displayCapitalize(name: string): string {
  const s = (name || '').trim()
  if (!s) return s
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()
}

function isValidName(name: string): boolean {
  const t = (name || '').trim()
  if (t.length < MIN_NAME_LEN || t.length > MAX_NAME_LEN) return false
  if (/^\d+$/.test(t)) return false
  if (!/[a-zà-úA-ZÀ-Ú]/.test(t)) return false
  return true
}

export async function autoCreateSubcategoryIfMissing(
  args: AutoCreateSubArgs,
): Promise<AutoCreateSubResult> {
  const { supabase, organization_id, user_id, category_slug, raw_name, source } = args
  if (!organization_id || !user_id || !category_slug) return { ok: false, reason: 'missing_args' }
  if (!isValidName(raw_name)) return { ok: false, reason: 'invalid_name' }

  const slug = slugifySubName(raw_name)
  if (!slug || slug.length < 2) return { ok: false, reason: 'invalid_name' }
  const display = displayCapitalize(raw_name)
  const catSlug = category_slug.toLowerCase().trim()

  // ── Fix 45: Gate Confirm-First (apenas pra ai_suggested) ─────────────
  // Anti-genérico + confiança mínima. Se bloquear, caller cai na Camada 5
  // (sub "Geral") e o recibo já mostra a microergunta natural pro user.
  // user_explicit (correção do user) e fallback_generic ("Geral") passam direto.
  if (source === 'ai_suggested') {
    if (GENERIC_NAME_BLOCKLIST.has(slug)) {
      console.info('[fix45_blocked_generic]', JSON.stringify({
        organization_id, categoria: catSlug, raw_name, slug,
      }))
      return { ok: false, reason: 'blocked_generic' }
    }
    const minConf = typeof args.min_confidence === 'number' ? args.min_confidence : DEFAULT_MIN_CONFIDENCE
    const conf = typeof args.ai_confidence === 'number' ? args.ai_confidence : 0
    if (conf < minConf) {
      console.info('[fix45_low_confidence]', JSON.stringify({
        organization_id, categoria: catSlug, raw_name, slug,
        ai_confidence: conf, min_required: minConf,
      }))
      return { ok: false, reason: 'low_confidence' }
    }
  }

  // Idempotência: já existe sub dessa categoria com mesmo slug ou nome?
  try {
    const { data: existing } = await supabase
      .from('subcategorias')
      .select('id, slug, nome')
      .eq('organization_id', organization_id)
      .ilike('categoria', catSlug)
      .or(`slug.eq.${slug},nome.ilike.${display}`)
      .limit(1)
      .maybeSingle()
    if (existing?.slug) {
      return { ok: true, slug: existing.slug, display_name: existing.nome, created_now: false }
    }
  } catch (e) {
    console.warn('[subcategoryAutoCreate] lookup failed:', (e as Error).message)
  }

  // Rate-limit (só pra ai_suggested; fallback_generic não tem teto pra Invariante 11)
  //
  // Fix 66 — escopo de LOTE: num áudio com 37 lançamentos, o teto diário de 5
  // estourava nos primeiros itens e todo o resto do lote caía em "Geral" sem
  // motivo. Quando o caller informa `batch_id`, o teto passa a ser por lote
  // (contador em memória do turno), e o teto diário não bloqueia o lote.
  if (source === 'ai_suggested') {
    if (args.batch_id) {
      const used = takeBatchSlot(args.batch_id)
      if (used > MAX_AUTO_CREATE_PER_BATCH) {
        console.warn('[subcategoryAutoCreate] batch_rate_limit_exceeded', {
          organization_id, batch_id: args.batch_id, used,
        })
        return { ok: false, reason: 'rate_limit_exceeded' }
      }
    } else {
      try {
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        const { count } = await supabase
          .from('subcategorias')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', organization_id)
          .eq('is_native', false)
          .gte('created_at', since)
        if (typeof count === 'number' && count >= MAX_AUTO_CREATE_PER_DAY) {
          console.warn('[subcategoryAutoCreate] rate_limit_exceeded', { organization_id, count })
          return { ok: false, reason: 'rate_limit_exceeded' }
        }
      } catch (e) {
        console.warn('[subcategoryAutoCreate] rate-limit lookup failed:', (e as Error).message)
      }
    }
  }


  try {
    const { data, error } = await supabase
      .from('subcategorias')
      .insert({
        organization_id,
        user_id,
        nome: display,
        slug,
        categoria: catSlug,
        icone: 'Tag',
        is_native: false,
      })
      .select('id, slug, nome')
      .maybeSingle()
    if (error) {
      if (error.code === '23505') {
        const { data: dup } = await supabase
          .from('subcategorias')
          .select('slug, nome')
          .eq('organization_id', organization_id)
          .ilike('categoria', catSlug)
          .eq('slug', slug)
          .maybeSingle()
        if (dup?.slug) return { ok: true, slug: dup.slug, display_name: dup.nome, created_now: false }
      }
      console.error('[subcategoryAutoCreate] insert failed:', error.message, error.code)
      return { ok: false, reason: 'db_error' }
    }
    if (!data?.slug) return { ok: false, reason: 'db_error' }
    console.info('[subcategory_auto_created]', JSON.stringify({
      organization_id, categoria: catSlug, slug: data.slug, nome: data.nome, source,
    }))
    // Fire-and-forget: embeda a nova sub pra próximo turno já contar com semântica.
    try {
      if (data.id) {
        enqueueSubcategoryEmbedding({ subcategoria_id: data.id, organization_id })
      }
    } catch { /* noop */ }
    return { ok: true, slug: data.slug, display_name: data.nome, created_now: true }
  } catch (e) {
    console.error('[subcategoryAutoCreate] insert threw:', (e as Error).message)
    return { ok: false, reason: 'db_error' }
  }
}

/**
 * Camada 5 — Fallback "Geral" garantido. Cria a sub "Geral" na categoria se
 * não existir (sem rate-limit). Honra a Invariante 11 quando todas as outras
 * camadas falham. Retorna { slug, display_name } sempre, mesmo em erro DB
 * devolve { slug: 'geral', display_name: 'Geral' } para manter o pipeline vivo.
 */
export async function ensureFallbackSubcategory(
  supabase: any,
  organization_id: string,
  user_id: string,
  category_slug: string,
): Promise<{ slug: string; display_name: string; created_now: boolean }> {
  const result = await autoCreateSubcategoryIfMissing({
    supabase, organization_id, user_id,
    category_slug, raw_name: 'Geral', source: 'fallback_generic',
  })
  if (result.ok && result.slug) {
    return { slug: result.slug, display_name: result.display_name || 'Geral', created_now: !!result.created_now }
  }
  // Defesa final: nunca retorna NULL pro caller (mesmo sem persistir).
  return { slug: 'geral', display_name: 'Geral', created_now: false }
}
