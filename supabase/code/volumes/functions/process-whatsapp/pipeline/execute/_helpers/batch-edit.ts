/**
 * batch-edit.ts — Direct-apply de edição de itens em batch_draft (Frente Edição).
 *
 * Aplicado quando há EXATAMENTE 1 match no resolveBatchTargetMatches e o campo
 * pedido está na whitelist de campos seguros. Evita escalar pra Magic Link em
 * operações simples como "item 2 é alimentação" ou "muda o do Inter pra 100".
 *
 * Whitelist (SAFE_BATCH_EDIT_FIELDS):
 *   - category / subcategory  → renormaliza via categoryResolution
 *   - amount_total            → numeric > 0
 *   - installments            → integer 1..60
 *   - description             → string 2..200 chars
 *   - cancel                  → remove o item do draft inteiramente
 *
 * Campos FORA da whitelist (card, due_date, billing_month, type, payment_context)
 * continuam escalando pra Magic Link — risco alto de recálculo de N parcelas.
 *
 * Persiste o draft de volta em whatsapp_conversation_state.menu_payload.batch_draft
 * com optimistic update (writeState upsert).
 *
 * @see docs/whatsapp-taxonomy.md §"Frente 2 — Edição"
 * @see plan: Fix 32 — Edição cirúrgica de batch
 */

import type { OrgCategoriesPayload, OrgSubcategory } from '../../../../_shared/categories.ts'
import { getOrgCategories } from '../../../../_shared/categories.ts'
import { normalizeToOrgSlug } from '../../../../_shared/categoryNormalization.ts'
import { writeState, readState } from '../../../../_shared/whatsappInterceptor.ts'
import { autoResolveSubcategory } from '../../../../_shared/whatsapp/subcategoryAutoResolve.ts'

export const SAFE_BATCH_EDIT_FIELDS = [
  'category',
  'subcategory',
  'amount_total',
  'installments',
  'description',
  'cancel',
] as const
export type SafeBatchEditField = typeof SAFE_BATCH_EDIT_FIELDS[number]

export function isSafeBatchEditField(field: unknown): field is SafeBatchEditField {
  return typeof field === 'string' && (SAFE_BATCH_EDIT_FIELDS as readonly string[]).includes(field)
}

export interface ApplyBatchDraftEditArgs {
  supabase: any
  organization_id: string
  phone: string
  /** Snapshot atual do draft (já lido do menu_payload). */
  draft: { items?: any[]; [k: string]: any }
  /** Índice 0-based do item a editar. Vem de resolveBatchTargetMatches. */
  index: number
  field: SafeBatchEditField
  value: unknown
}

export interface SubcategoryCandidate {
  slug: string
  nome: string
}

export interface ApplyBatchDraftEditResult {
  ok: boolean
  field: SafeBatchEditField
  /** Label legível do item editado (ex: "#2 Inter R$ 50,00"). */
  item_label: string
  /** Valor antes da edição (já formatado pra display). */
  before: string | null
  /** Valor depois (já formatado pra display). */
  after: string | null
  /** True se o item foi removido (field=cancel). */
  removed?: boolean
  /** Itens restantes no draft após a edição (pra render do recibo, se necessário). */
  remaining_count: number
  error?: string
  /**
   * Fix 37 — quando categoria foi aplicada mas subcategoria precisa de microergunta.
   * Caller (edit.ts) deve renderizar menu de clarification e gravar last_menu apontando
   * de volta pra applyBatchDraftEdit com field='subcategory'.
   */
  pending_subcategory?: {
    item_index: number
    category_slug: string
    category_display_name: string
    candidates: SubcategoryCandidate[]
  }
  /** Fix 37 — confirma que sub foi auto-resolvida (telemetria + render diferente). */
  subcategory_auto_resolved?: {
    slug: string
    display_name: string
    source: 'rule' | 'token_match'
    confidence: number
  }
  /** Fix 37 — smart fallback: usuário disse "categoria" mas era sub; sistema inferiu parent. */
  smart_fallback?: {
    user_input: string
    inferred_category_slug: string
    inferred_category_display: string
    applied_subcategory_slug: string
    applied_subcategory_display: string
  }
}

function formatBRL(v: number): string {
  try { return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) }
  catch { return `R$ ${v.toFixed(2)}` }
}

function buildItemLabel(item: any, idx: number): string {
  const n = idx + 1
  const hint = String(item?.card_name ?? item?.counterparty_name ?? item?.description ?? `item ${n}`)
  const amount = Number(item?.amount_total ?? 0)
  const inst = Number(item?.installments ?? 1)
  const valStr = formatBRL(amount)
  return inst > 1 ? `#${n} ${hint} ${valStr} ${inst}x` : `#${n} ${hint} ${valStr}`
}

/**
 * Aplica a edição direta no draft e persiste no state.
 *
 * Falhas retornam { ok: false, error } SEM tocar o state — caller decide se
 * escala pra Magic Link ou pede esclarecimento ao usuário.
 */
export async function applyBatchDraftEdit(
  args: ApplyBatchDraftEditArgs,
): Promise<ApplyBatchDraftEditResult> {
  const { supabase, organization_id, phone, draft, index, field, value } = args
  const items = Array.isArray(draft?.items) ? [...draft.items] : []

  if (index < 0 || index >= items.length) {
    return {
      ok: false, field, item_label: '', before: null, after: null,
      remaining_count: items.length, error: 'index_out_of_range',
    }
  }

  const item = { ...items[index] }
  const itemLabel = buildItemLabel(item, index)
  let before: string | null = null
  let after: string | null = null
  let removed = false

  // ── cancel ──────────────────────────────────────────────────────────────
  if (field === 'cancel') {
    items.splice(index, 1)
    removed = true
    before = itemLabel
    after = null
  }

  // ── amount_total ────────────────────────────────────────────────────────
  else if (field === 'amount_total') {
    const num = typeof value === 'number' ? value : parseFloat(String(value ?? '').replace(/[^\d.,-]/g, '').replace(',', '.'))
    if (!Number.isFinite(num) || num <= 0) {
      return { ok: false, field, item_label: itemLabel, before: null, after: null, remaining_count: items.length, error: 'invalid_amount' }
    }
    before = formatBRL(Number(item.amount_total ?? 0))
    item.amount_total = +num.toFixed(2)
    // Se for parcelado, recalcula amount_per_installment
    const inst = Number(item.installments ?? 1)
    if (inst > 1) item.amount_per_installment = +(item.amount_total / inst).toFixed(2)
    after = formatBRL(item.amount_total)
    items[index] = item
  }

  // ── installments ────────────────────────────────────────────────────────
  else if (field === 'installments') {
    const n = Math.floor(Number(value))
    if (!Number.isFinite(n) || n < 1 || n > 60) {
      return { ok: false, field, item_label: itemLabel, before: null, after: null, remaining_count: items.length, error: 'invalid_installments' }
    }
    before = `${item.installments ?? 1}x`
    item.installments = n
    if (n > 1 && item.amount_total) {
      item.amount_per_installment = +(Number(item.amount_total) / n).toFixed(2)
    } else {
      item.amount_per_installment = null
    }
    after = `${n}x`
    items[index] = item
  }

  // ── description ─────────────────────────────────────────────────────────
  else if (field === 'description') {
    const desc = String(value ?? '').trim()
    if (desc.length < 2 || desc.length > 200) {
      return { ok: false, field, item_label: itemLabel, before: null, after: null, remaining_count: items.length, error: 'invalid_description' }
    }
    before = String(item.description ?? '—')
    item.description = desc
    after = desc
    items[index] = item
  }

  // ── category / subcategory ──────────────────────────────────────────────
  // Fix 37 — auto-resolve + smart-fallback + pending_subcategory clarification.
  let pendingSubcategory: ApplyBatchDraftEditResult['pending_subcategory']
  let subcategoryAutoResolved: ApplyBatchDraftEditResult['subcategory_auto_resolved']
  let smartFallback: ApplyBatchDraftEditResult['smart_fallback']

  if (field === 'category' || field === 'subcategory') {
    let orgCats: OrgCategoriesPayload
    try {
      orgCats = await getOrgCategories(supabase, organization_id)
    } catch (e) {
      return { ok: false, field, item_label: itemLabel, before: null, after: null, remaining_count: items.length, error: `org_cats_failed:${(e as Error).message}` }
    }
    const direction = item.type === 'income' ? 'income' : 'expense'
    const targetCat = field === 'category' ? String(value ?? '') : (item.category ?? '')
    const targetSub = field === 'subcategory' ? String(value ?? '') : (item.subcategory ?? '')
    const norm = normalizeToOrgSlug(targetCat, targetSub, orgCats, direction)

    // SMART FALLBACK: usuário disse "categoria=X" mas X só existe como SUB.
    // Ex.: "item 2 é mercado" → mercado é sub de Alimentação. Aplica os dois.
    if (field === 'category' && !norm.categoryMatched) {
      const userTerm = String(value ?? '').trim()
      const subHit = userTerm
        ? findSubcategoryAcrossCategories(userTerm, orgCats, direction)
        : null
      if (subHit) {
        before = String(item.category_display_name ?? item.category ?? '—')
        item.category = subHit.parentSlug
        item.category_display_name = subHit.parentDisplay
        item.subcategory = subHit.subSlug
        item.subcategory_display_name = subHit.subDisplay
        item.category_needs_review = false
        after = `${subHit.parentDisplay} › ${subHit.subDisplay}`
        smartFallback = {
          user_input: userTerm,
          inferred_category_slug: subHit.parentSlug,
          inferred_category_display: subHit.parentDisplay,
          applied_subcategory_slug: subHit.subSlug,
          applied_subcategory_display: subHit.subDisplay,
        }
        items[index] = item
        console.info('[batch_smart_fallback_subcategory]', JSON.stringify(smartFallback))
      } else {
        return { ok: false, field, item_label: itemLabel, before: null, after: null, remaining_count: items.length, error: 'category_not_in_org_catalog' }
      }
    } else if (field === 'subcategory' && !norm.subcategoryMatched) {
      return { ok: false, field, item_label: itemLabel, before: null, after: null, remaining_count: items.length, error: 'subcategory_not_in_org_catalog' }
    } else if (field === 'category') {
      before = String(item.category_display_name ?? item.category ?? '—')
      item.category = norm.categoria
      item.category_display_name = norm.categoryDisplayName
      item.subcategory = null
      item.subcategory_display_name = null
      item.category_needs_review = false
      after = String(norm.categoryDisplayName ?? norm.categoria ?? '—')

      // AUTO-RESOLVE subcategoria (Invariante 14: L1+L2 obrigatório).
      const subsOfCategory = orgCats.subcategoriesByCategory[item.category] || []
      if (subsOfCategory.length > 0) {
        try {
          const auto = await autoResolveSubcategory(supabase, organization_id, {
            description: String(item.description ?? '') || null,
            categorySlug: item.category,
            aiSubcategory: null,
          })
          if (auto.source !== 'none' && auto.subcategorySlug) {
            const match = subsOfCategory.find((s) =>
              s.slug.toLowerCase() === String(auto.subcategorySlug).toLowerCase() ||
              s.nome.toLowerCase() === String(auto.subcategorySlug).toLowerCase(),
            )
            if (match) {
              item.subcategory = match.slug
              item.subcategory_display_name = match.nome
              after = `${item.category_display_name} › ${match.nome}`
              subcategoryAutoResolved = {
                slug: match.slug,
                display_name: match.nome,
                source: auto.source as 'rule' | 'token_match',
                confidence: auto.confidence,
              }
              console.info('[batch_subcategory_auto_resolved]', JSON.stringify(subcategoryAutoResolved))
            } else {
              pendingSubcategory = buildPendingSubcategory(index, item.category, item.category_display_name, subsOfCategory)
            }
          } else {
            pendingSubcategory = buildPendingSubcategory(index, item.category, item.category_display_name, subsOfCategory)
          }
        } catch (e) {
          console.warn('[batch_auto_resolve_failed]', (e as Error).message)
          pendingSubcategory = buildPendingSubcategory(index, item.category, item.category_display_name, subsOfCategory)
        }
      }
      items[index] = item
    } else {
      // field === 'subcategory' (matched)
      before = String(item.subcategory_display_name ?? item.subcategory ?? '—')
      item.subcategory = norm.subcategoria
      item.subcategory_display_name = norm.subcategoryDisplayName
      after = String(norm.subcategoryDisplayName ?? norm.subcategoria ?? '—')
      items[index] = item
    }
  }

  // ── persiste o draft de volta no state ──────────────────────────────────
  // Re-lê pra evitar sobrescrever campos paralelos do menu_payload (defensivo).
  const state = await readState(supabase, phone)
  const currentMenuPayload = (state?.menu_payload && typeof state.menu_payload === 'object')
    ? state.menu_payload
    : {}
  const updatedDraft = {
    ...draft,
    items,
    updated_at: new Date().toISOString(),
    summary: items.reduce(
      (acc: any, it: any) => {
        acc.count += 1
        if (it?.type === 'expense') {
          acc.expense_count += 1
          acc.total_expense_amount += Number(it.amount_total || 0)
        } else {
          acc.income_count += 1
          acc.total_income_amount += Number(it.amount_total || 0)
        }
        return acc
      },
      { count: 0, expense_count: 0, income_count: 0, total_expense_amount: 0, total_income_amount: 0 },
    ),
  }

  await writeState(supabase, phone, organization_id, {
    menu_payload: { ...currentMenuPayload, batch_draft: updatedDraft },
  })

  // Telemetria estruturada — facilita auditoria de regressões.
  console.info('[batch_item_updated]', JSON.stringify({
    field, index, removed, remaining_count: items.length, item_label: itemLabel,
  }))

  return {
    ok: true,
    field,
    item_label: itemLabel,
    before,
    after,
    removed,
    remaining_count: items.length,
    pending_subcategory: pendingSubcategory,
    subcategory_auto_resolved: subcategoryAutoResolved,
    smart_fallback: smartFallback,
  }
}

// ─── Helpers (Fix 37) ───────────────────────────────────────────────────────

function stripAccentsLower(s: string): string {
  return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
}

/**
 * Procura termo do usuário ("mercado") como SUBCATEGORIA em qualquer
 * categoria do catálogo do org (smart fallback). Restringe ao direction.
 */
function findSubcategoryAcrossCategories(
  userTerm: string,
  orgCats: OrgCategoriesPayload,
  direction: 'expense' | 'income',
): { parentSlug: string; parentDisplay: string; subSlug: string; subDisplay: string } | null {
  const term = stripAccentsLower(userTerm)
  if (term.length < 3) return null
  const validParents = direction === 'expense' ? orgCats.expenseSlugs : orgCats.incomeSlugs
  const validParentSet = new Set(validParents.map((s) => s.toLowerCase()))
  const allCats = direction === 'expense' ? orgCats.expenseCategories : orgCats.incomeCategories

  let best: { parent: { slug: string; nome: string }; sub: OrgSubcategory; score: number } | null = null
  for (const parent of allCats) {
    if (!validParentSet.has(parent.slug.toLowerCase())) continue
    const subs = orgCats.subcategoriesByCategory[parent.slug] || []
    for (const sub of subs) {
      const subSlugN = stripAccentsLower(sub.slug)
      const subNameN = stripAccentsLower(sub.nome)
      let score = 0
      if (subSlugN === term || subNameN === term) score = 1.0
      else if (term.length >= 4 && (subSlugN.startsWith(term) || subNameN.startsWith(term))) score = 0.85
      if (score > 0 && (!best || score > best.score)) best = { parent, sub, score }
    }
  }
  if (!best || best.score < 0.85) return null
  return {
    parentSlug: best.parent.slug,
    parentDisplay: best.parent.nome,
    subSlug: best.sub.slug,
    subDisplay: best.sub.nome,
  }
}

function buildPendingSubcategory(
  itemIndex: number,
  categorySlug: string,
  categoryDisplay: string | null,
  subs: OrgSubcategory[],
): NonNullable<ApplyBatchDraftEditResult['pending_subcategory']> {
  return {
    item_index: itemIndex,
    category_slug: categorySlug,
    category_display_name: categoryDisplay || categorySlug,
    candidates: subs.slice(0, 5).map((s) => ({ slug: s.slug, nome: s.nome })),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Fix 47 — Auto-confirm helpers
// ─────────────────────────────────────────────────────────────────────────────

export interface DraftReadinessReport {
  /** True quando TODOS os itens estão classificados sem ambiguidade. */
  ready: boolean
  /** Itens que ainda precisam de atenção (com motivo). */
  pending: Array<{
    index: number
    label: string
    reason:
      | 'no_category'
      | 'no_subcategory'
      | 'category_needs_review'
      | 'low_confidence'
  }>
  total: number
}

/**
 * Avalia se um batch_draft está 100% pronto pra commit automático.
 *
 * Critérios (todos OBRIGATÓRIOS para `ready=true`):
 *   1. Pelo menos 1 item.
 *   2. Todo item tem `category` (slug não-vazio).
 *   3. Todo item tem `subcategory` (Invariante 11: L1+L2 obrigatório).
 *   4. Nenhum item com `category_needs_review === true`.
 *   5. Nenhum item com `confidence` < 0.70 (Fix 24 — threshold de auto-register).
 *
 * Retorna report detalhado pra que o caller possa decidir entre auto-commit
 * (ready=true) ou microergunta cirúrgica (lista os pending por nome).
 */
export function isBatchDraftReady(
  draft: { items?: any[] } | null | undefined,
): DraftReadinessReport {
  const items = Array.isArray(draft?.items) ? draft!.items : []
  const total = items.length
  const pending: DraftReadinessReport['pending'] = []

  if (total === 0) {
    return { ready: false, pending, total: 0 }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {}
    const label = buildItemLabel(item, i)
    const cat = String(item.category ?? '').trim()
    const sub = String(item.subcategory ?? '').trim()
    const needsReview = item.category_needs_review === true
    const conf = typeof item.confidence === 'number' ? item.confidence : 1

    if (!cat) {
      pending.push({ index: i, label, reason: 'no_category' })
      continue
    }
    if (!sub) {
      pending.push({ index: i, label, reason: 'no_subcategory' })
      continue
    }
    if (needsReview) {
      pending.push({ index: i, label, reason: 'category_needs_review' })
      continue
    }
    if (conf < 0.70) {
      pending.push({ index: i, label, reason: 'low_confidence' })
      continue
    }
  }

  return { ready: pending.length === 0, pending, total }
}

/** Helper público pro pipeline-v2 reusar a label oficial dos itens. */
export function buildBatchItemLabel(item: any, idx: number): string {
  return buildItemLabel(item, idx)
}

/**
 * Auto-commit silencioso do batch_draft se estiver 100% pronto.
 *
 * Fluxo:
 *   1. Lê o estado atual do interceptor.
 *   2. Avalia readiness via `isBatchDraftReady`. Se pendente → no-op.
 *   3. Chama `commitReviewBatchDraft` (mesmo path do "pode salvar").
 *   4. Se commit ok, limpa `batch_draft` e `last_menu` do menu_payload.
 *   5. Devolve `{ committed: true, reply, batchItems }` pra o caller renderizar
 *      o recibo final em vez do prompt "quer ajustar mais?".
 *
 * Se commit falhar (erro DB / dedup), devolve `{ committed: false, error }` —
 * caller mantém o draft e segue com o footer normal de "pode salvar".
 *
 * IMPORTANTE: este helper NÃO faz preroute, NÃO chama IA. É puramente o
 * "acabou de configurar tudo, salva já" — o usuário não precisa dizer "1".
 */
export async function tryAutoCommitDraftIfReady(args: {
  supabase: any
  organization_id: string
  user_id: string
  phone: string
  org_type?: string | null
  is_org_owner?: boolean
  raw_message?: string | null
}): Promise<
  | { committed: false; reason: 'not_ready' | 'no_draft' | 'commit_failed'; error?: string; reply?: string }
  | { committed: true; reply: string; batchItems: any[]; insertedIds: string[] }
> {
  try {
    const { readState, writeState } = await import('../../../../_shared/whatsappInterceptor.ts')
    const { commitReviewBatchDraft } = await import('../../../../_shared/whatsappReview.ts')

    const state = await readState(args.supabase, args.phone)
    const menuPayload = (state?.menu_payload ?? {}) as Record<string, any>
    const draft = menuPayload?.batch_draft as { items?: any[]; [k: string]: any } | null | undefined

    if (!draft || !Array.isArray(draft.items) || draft.items.length === 0) {
      return { committed: false, reason: 'no_draft' }
    }

    const readiness = isBatchDraftReady(draft)
    if (!readiness.ready) {
      return { committed: false, reason: 'not_ready' }
    }

    const result = await commitReviewBatchDraft({
      supabase: args.supabase,
      draft: draft as any,
      orgId: args.organization_id,
      userId: args.user_id,
      orgType: args.org_type ?? null,
      isOrgOwner: !!args.is_org_owner,
      phone: args.phone,
      rawMessage: args.raw_message ?? null,
    })

    if (!result?.ok) {
      console.warn('[auto_commit_draft_failed]', JSON.stringify({
        phone: args.phone,
        error: (result as any)?.error ?? 'unknown',
      }))
      return { committed: false, reason: 'commit_failed', error: (result as any)?.error, reply: (result as any)?.reply }
    }

    // Limpa batch_draft e last_menu silenciosamente — draft virou DB.
    try {
      const cleanedPayload = { ...menuPayload }
      delete cleanedPayload.batch_draft
      delete cleanedPayload.last_menu
      delete cleanedPayload.pending_subcategory
      await writeState(args.supabase, args.phone, args.organization_id, {
        menu_payload: cleanedPayload,
      } as any)
    } catch (e) {
      console.warn('[auto_commit_state_clear_failed]', (e as Error).message)
    }

    console.info('[auto_commit_draft_success]', JSON.stringify({
      phone: args.phone,
      items: (result as any).batchItems?.length ?? 0,
    }))

    return {
      committed: true,
      reply: String((result as any).reply ?? '✅ Tudo salvo.'),
      batchItems: ((result as any).batchItems as any[]) ?? [],
      insertedIds: ((result as any).insertedIds as string[]) ?? [],
    }
  } catch (e) {
    console.error('[auto_commit_threw]', (e as Error).message)
    return { committed: false, reason: 'commit_failed', error: (e as Error).message }
  }
}
