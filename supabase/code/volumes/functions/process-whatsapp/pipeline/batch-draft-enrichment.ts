import { todayBRT } from '../../_shared/dateUtils.ts'
import { resolveCardDueDate } from '../../_shared/cardDueDate.ts'
import { getOrgCategories } from '../../_shared/categories.ts'
import { normalizeToOrgSlug } from '../../_shared/categoryNormalization.ts'
import { levenshtein, stripAccents } from '../../_shared/whatsapp/fuzzy-finance.ts'
import { buildBatchDraft, type BatchDraft, type BatchDraftItem } from '../contracts/batch-draft.ts'

export interface CreditCardPreviewLookup {
  id: string
  name: string
  brand?: string | null
  closing_day: number
  due_day: number
  credit_limit?: number | null
}

const BANK_ALIASES: Record<string, string[]> = {
  nubank: ['nubank', 'nu', 'roxinho'],
  inter: ['inter', 'banco inter'],
  itau: ['itaú', 'itau', 'itaú uniclass', 'itau uniclass'],
  bradesco: ['bradesco'],
  santander: ['santander'],
  caixa: ['caixa', 'caixa economica', 'caixa econômica'],
  bb: ['bb', 'banco do brasil', 'brasil'],
  c6: ['c6', 'c6 bank'],
  picpay: ['picpay'],
  mercado_pago: ['mercado pago', 'mp'],
  safra: ['banco safra', 'safra'],
  btg: ['btg pactual', 'btg'],
  xp: ['xp investimentos', 'xp'],
}

export function findCardByName(cards: CreditCardPreviewLookup[], mention: string | null | undefined): CreditCardPreviewLookup | null {
  if (!mention || !cards.length) return null
  const norm = stripAccents(String(mention).toLowerCase().trim())
  if (!norm) return null

  const direct = cards.find((card) => {
    const name = stripAccents(card.name.toLowerCase())
    const brand = stripAccents((card.brand || '').toLowerCase())
    return name.includes(norm) || norm.includes(name) ||
      brand.includes(norm) || norm.includes(brand) ||
      levenshtein(name, norm) <= 2 || levenshtein(brand, norm) <= 2
  }) || null
  if (direct) return direct

  const aliasTerms = BANK_ALIASES[norm]
  if (aliasTerms) {
    for (const term of aliasTerms) {
      const found = cards.find((card) => {
        const name = stripAccents(card.name.toLowerCase())
        const brand = stripAccents((card.brand || '').toLowerCase())
        return name.includes(term) || term.includes(name) || brand.includes(term) || term.includes(brand)
      })
      if (found) return found
    }
  }

  for (const terms of Object.values(BANK_ALIASES)) {
    if (terms.some((term) => norm.includes(term) || term.includes(norm))) {
      for (const term of terms) {
        const found = cards.find((card) => {
          const name = stripAccents(card.name.toLowerCase())
          const brand = stripAccents((card.brand || '').toLowerCase())
          return name.includes(term) || term.includes(name) || brand.includes(term) || term.includes(brand)
        })
        if (found) return found
      }
    }
  }

  return null
}

export function enrichBatchDraftWithCards(args: {
  draft: BatchDraft
  cards: CreditCardPreviewLookup[]
  purchaseDate?: string
}): BatchDraft {
  const purchaseDate = args.purchaseDate || todayBRT()
  const items: BatchDraftItem[] = args.draft.items.map((item) => {
    if (item.type === 'income') {
      return {
        ...item,
        card_name: null,
        billing_month: null,
        due_date: item.due_date || purchaseDate,
      }
    }

    const matchedCard = item.card_name ? findCardByName(args.cards, item.card_name) : null
    const resolved = matchedCard
      ? resolveCardDueDate({
          purchaseDate,
          closingDay: matchedCard.closing_day,
          dueDay: matchedCard.due_day,
        })
      : null

    return {
      ...item,
      card_name: matchedCard?.name ?? item.card_name ?? null,
      billing_month: resolved?.billing_month ?? item.billing_month ?? null,
      due_date: resolved?.data_vencimento ?? item.due_date ?? purchaseDate,
    }
  })

  return buildBatchDraft({
    draft_id: args.draft.draft_id,
    source: args.draft.source,
    created_at: args.draft.created_at,
    items,
    status: args.draft.status,
    selected_item_id: args.draft.selected_item_id ?? null,
    selected_field: args.draft.selected_field ?? null,
  })
}

export async function enrichBatchDraftForPreview(args: {
  supabase: any
  organizationId: string | null | undefined
  draft: BatchDraft
  purchaseDate?: string
}): Promise<BatchDraft> {
  const purchaseDate = args.purchaseDate || todayBRT()
  let orgCats = null
  if (args.organizationId) {
    try {
      orgCats = await getOrgCategories(args.supabase, args.organizationId)
    } catch (error) {
      console.warn('[batch-draft-enrichment] failed loading org categories', error instanceof Error ? error.message : error)
    }
  }

  const normalizedDraft = buildBatchDraft({
    draft_id: args.draft.draft_id,
    source: args.draft.source,
    created_at: args.draft.created_at,
    status: args.draft.status,
    selected_item_id: args.draft.selected_item_id ?? null,
    selected_field: args.draft.selected_field ?? null,
    review_reason: args.draft.review_reason ?? null,
    review_risk_flags: args.draft.review_risk_flags ?? [],
    review_expires_at: args.draft.review_expires_at ?? null,
    items: args.draft.items.map((item) => {
      if (!orgCats) {
        return {
          ...item,
          category_display_name: item.category_display_name ?? item.category ?? null,
          subcategory_display_name: item.subcategory_display_name ?? item.subcategory ?? null,
          category_needs_review: item.category_needs_review ?? false,
        }
      }
      const normalized = normalizeToOrgSlug(item.category ?? null, item.subcategory ?? null, orgCats, item.type === 'income' ? 'income' : 'expense')
      return {
        ...item,
        category: normalized.categoria ?? item.category ?? null,
        subcategory: normalized.subcategoria ?? null,
        category_display_name: normalized.categoryDisplayName ?? item.category_display_name ?? item.category ?? null,
        subcategory_display_name: normalized.subcategoryDisplayName ?? item.subcategory_display_name ?? item.subcategory ?? null,
        category_needs_review: !normalized.categoryMatched,
      }
    }),
  })

  if (!args.organizationId) {
    return enrichBatchDraftWithCards({ draft: normalizedDraft, cards: [], purchaseDate })
  }

  const { data } = await args.supabase
    .from('credit_cards')
    .select('id, name, brand, closing_day, due_day, credit_limit')
    .eq('organization_id', args.organizationId)
    .eq('is_active', true)

  return enrichBatchDraftWithCards({
    draft: normalizedDraft,
    cards: (data || []) as CreditCardPreviewLookup[],
    purchaseDate,
  })
}