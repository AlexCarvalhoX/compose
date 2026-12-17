export type BatchDraftSource = 'text' | 'audio' | 'image'

export type BatchDraftStatus =
  | 'draft'
  | 'awaiting_confirmation'
  | 'awaiting_item_pick'
  | 'awaiting_field_pick'
  | 'awaiting_field_value'

export type BatchDraftField =
  | 'amount_total'
  | 'card_name'
  | 'counterparty_name'
  | 'entry_mode'
  | 'payment_context'
  | 'installments'
  | 'due_date'
  | 'category'
  | 'subcategory'
  | 'description'
  | 'type'

export type BatchDraftEntryMode = 'single' | 'installment' | 'fixed' | 'recurring'

export type BatchDraftPaymentContext = 'regular' | 'credit_card'

export type BatchDraftRecurrenceFrequency = 'semanal' | 'quinzenal' | 'mensal' | 'anual'

export interface BatchDraftItem {
  item_id: string
  type: 'expense' | 'income'
  entry_mode?: BatchDraftEntryMode | null
  payment_context?: BatchDraftPaymentContext | null
  amount_total: number
  amount_per_installment?: number | null
  installments: number
  installment_current: number
  description: string
  /** PR 2 (Ponto 2) — info adicional/justificativa do item (multa, motivo, contexto)
   *  separada da `description` (que dirige a categoria). Persistida em
   *  `contas_pagar.observacoes`/`contas_receber.observacoes` e renderizada com 📝.
   *  Limite 140 chars. Nunca usar pra inferir categoria. */
  observation?: string | null
  counterparty_name?: string | null
  category?: string | null
  subcategory?: string | null
  credit_card_id?: string | null
  card_name?: string | null
  purchase_date?: string | null
  start_date?: string | null
  billing_month?: string | null
  due_date?: string | null
  recurrence_frequency?: BatchDraftRecurrenceFrequency | null
  recurrence_end_date?: string | null
  confidence?: number | null
  source_excerpt?: string | null
  amount_source_text?: string | null
  installments_source_text?: string | null
  /** Guard removeu o parcelamento por falta de citação verificável.
   *  O item entra como único, MAS o usuário precisa ser avisado. */
  installments_unconfirmed?: boolean | null
  /** Fix 66 — item captado por só uma das leituras do áudio: pedir conferência. */
  needs_confirmation?: boolean | null

  assumptions?: string[] | null
  category_display_name?: string | null
  subcategory_display_name?: string | null
  category_needs_review?: boolean | null
  persisted_id?: string | null
  persisted_table?: 'contas_pagar' | 'contas_receber' | null
  // Fix 42 — telemetria de origem da classificação por item.
  // Aditivo, opcional, sem default. Usado pelo render pra mostrar
  // "conforme você pediu" / "categoria nova criada".
  classification_source?: 'caption_global' | 'user_explicit' | 'history_match' | null
  category_created_now?: boolean | null
}

export interface BatchDraft {
  draft_id: string
  source: BatchDraftSource
  status: BatchDraftStatus
  created_at: string
  updated_at: string
  assumptions: {
    installment_value_mode: 'total'
  }
  selected_item_id?: string | null
  selected_field?: BatchDraftField | null
  review_reason?: 'batch_size' | 'ambiguity' | 'edit_intent' | 'missing_mapping' | 'low_confidence' | 'mixed_risk' | null
  review_risk_flags?: string[]
  review_expires_at?: string | null
  items: BatchDraftItem[]
  summary: {
    count: number
    expense_count: number
    income_count: number
    total_expense_amount: number
    total_income_amount: number
  }
}

export function summarizeBatchDraft(items: BatchDraftItem[]): BatchDraft['summary'] {
  return items.reduce<BatchDraft['summary']>((acc, item) => {
    acc.count += 1
    if (item.type === 'expense') {
      acc.expense_count += 1
      acc.total_expense_amount += Number(item.amount_total || 0)
    } else {
      acc.income_count += 1
      acc.total_income_amount += Number(item.amount_total || 0)
    }
    return acc
  }, {
    count: 0,
    expense_count: 0,
    income_count: 0,
    total_expense_amount: 0,
    total_income_amount: 0,
  })
}

export function buildBatchDraft(args: {
  source: BatchDraftSource
  items: BatchDraftItem[]
  status?: BatchDraftStatus
  selected_item_id?: string | null
  selected_field?: BatchDraftField | null
  review_reason?: BatchDraft['review_reason']
  review_risk_flags?: string[]
  review_expires_at?: string | null
  draft_id?: string
  created_at?: string
}): BatchDraft {
  const now = new Date().toISOString()
  return {
    draft_id: args.draft_id ?? crypto.randomUUID(),
    source: args.source,
    status: args.status ?? 'draft',
    created_at: args.created_at ?? now,
    updated_at: now,
    assumptions: { installment_value_mode: 'total' },
    selected_item_id: args.selected_item_id ?? null,
    selected_field: args.selected_field ?? null,
    review_reason: args.review_reason ?? null,
    review_risk_flags: args.review_risk_flags ?? [],
    review_expires_at: args.review_expires_at ?? null,
    items: args.items,
    summary: summarizeBatchDraft(args.items),
  }
}