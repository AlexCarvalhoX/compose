import type { ContextEnvelope } from './contextEnvelope.ts'

export type EditDecisionReason =
  | 'protocol_alias'
  | 'catalog_id_resolution'
  | 'grounding_rejected'
  | 'product_boundary'
  | 'model_repair'
  | 'user_resolution_required'
  | 'quote_not_in_source'

export interface EditDecisionDiff {
  field: string
  before: unknown
  after: unknown
  reason: EditDecisionReason
}

export interface NormalizedEditFields {
  fields: Record<string, string>
  unknownFields: string[]
  decisionDiff: EditDecisionDiff[]
}

// Só nomes de PROTOCOLO (o schema de `edit_entries` já é canônico e fechado).
// PROIBIDO alias de linguagem ("titulo", "valor", "cartao"): interpretar
// português depois da IA é a interferência semântica que este trabalho removeu.
const FIELD_ALIASES: Record<string, string> = {
  card_id: 'card',
  installment_count: 'installments',
}

export const WRITABLE_EDIT_FIELDS = new Set([
  'description', 'amount', 'observation',
  'direction', 'installments', 'installment_amount', 'card',
  // Move I.54: "descontar, não somar" vira abatimento na fatura.
  'card_credit',
])

export const APP_ONLY_EDIT_FIELDS = new Set([
  'date', 'data', 'due_date', 'vencimento', 'payment_date', 'paid_at',
  'status', 'pago', 'recebido',
])

export const OUT_OF_SCOPE_EDIT_HINTS = [
  'payment_method', 'payment_type', 'forma_pagamento', 'forma_recebimento',
  'meio_pagamento', 'metodo', 'method', 'account', 'conta', 'bank', 'banco',
  'transfer', 'transferencia', 'pix', 'wallet', 'carteira',
]

export function fieldLooksOutOfScope(field: string): boolean {
  const normalized = field.toLocaleLowerCase('pt-BR')
  return OUT_OF_SCOPE_EDIT_HINTS.some((hint) => normalized.includes(hint))
}

export function normalizeEditFieldContract(
  input: Record<string, unknown>,
  envelope?: ContextEnvelope,
): NormalizedEditFields {
  const fields: Record<string, string> = {}
  const unknownFields: string[] = []
  const decisionDiff: EditDecisionDiff[] = []

  const subcategoryId = String(input.subcategory_id ?? '').trim()
  const catalogLabel = String(input.catalog_label ?? '').trim()
  if (subcategoryId || catalogLabel) {
    const resolved = envelope?.catalog_ids?.[subcategoryId]
    const categoryLabel = resolved ? (envelope?.category_labels?.[resolved.category] ?? resolved.category) : ''
    const subcategoryKey = resolved ? `${resolved.category}:${resolved.subcategory.toLocaleLowerCase('pt-BR')}` : ''
    const subcategoryLabel = resolved
      ? (envelope?.subcategory_labels?.[subcategoryKey] ?? resolved.subcategory)
      : ''
    const expectedLabel = resolved ? `${categoryLabel} › ${subcategoryLabel}` : ''
    if (!resolved || !catalogLabel || catalogLabel !== expectedLabel) {
      unknownFields.push('subcategory_id')
      decisionDiff.push({
        field: 'subcategory_id',
        before: { subcategory_id: subcategoryId, catalog_label: catalogLabel },
        after: null,
        reason: 'user_resolution_required',
      })
    } else {
      fields.category = resolved.category
      fields.subcategory = resolved.subcategory
      decisionDiff.push({
        field: 'subcategory_id',
        before: subcategoryId,
        after: { category: resolved.category, subcategory: resolved.subcategory },
        reason: 'catalog_id_resolution',
      })
    }
  }

  for (const [rawKey, rawValue] of Object.entries(input)) {
    if (rawValue === null || rawValue === undefined || String(rawValue).trim() === '') continue
    const key = rawKey.toLocaleLowerCase('pt-BR')
    if (key === 'subcategory_state') {
      decisionDiff.push({
        field: rawKey,
        before: rawValue,
        after: null,
        reason: 'protocol_alias',
      })
      continue
    }
    if (key === 'subcategory_id' || key === 'catalog_label' || key === 'card_credit_quote' || key === 'direction_quote') {
      continue
    }

    const canonical = FIELD_ALIASES[key] ?? key
    if (!WRITABLE_EDIT_FIELDS.has(canonical) && !APP_ONLY_EDIT_FIELDS.has(canonical)) {
      unknownFields.push(rawKey)
      continue
    }
    fields[canonical] = String(rawValue).trim()
    if (canonical !== key) {
      decisionDiff.push({
        field: rawKey,
        before: rawValue,
        after: { field: canonical, value: fields[canonical] },
        reason: 'protocol_alias',
      })
    }
  }

  return { fields, unknownFields, decisionDiff }
}