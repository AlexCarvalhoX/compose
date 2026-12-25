import type { ContextEnvelope, NumberedEntry } from './contextEnvelope.ts'
import { isQuoteInSource, type TurnAppOnlyRequest, type TurnPlan } from './turnResolver.ts'
import { parseModelNumber } from '../../_shared/whatsapp/modelNumber.ts'
import {
  APP_ONLY_EDIT_FIELDS,
  fieldLooksOutOfScope,
  normalizeEditFieldContract,
  type EditDecisionDiff,
} from './editFieldContract.ts'

export interface AuthorizedTurnPlan {
  mutationPlan: TurnPlan | null
  appOnlyRequests: TurnAppOnlyRequest[]
  strippedFields: string[]
  /** Chaves que o modelo mandou e o contrato não conhece (telemetria). */
  unknownFields: string[]
  decisionDiff: EditDecisionDiff[]
  unresolvedFields: string[]
}

/** Separa decisão semântica da IA da autorização de escrita do produto. */
export function authorizeTurnPlan(
  plan: TurnPlan,
  envelope?: ContextEnvelope,
  source?: { rawMessage: string; reading?: string | null },
): AuthorizedTurnPlan {
  if (plan.action !== 'editar') {
    return {
      mutationPlan: plan,
      appOnlyRequests: plan.app_only_requests ?? [],
      strippedFields: [],
      unknownFields: [],
      decisionDiff: [],
      unresolvedFields: [],
    }
  }

  const normalizedInput = normalizeEditFieldContract(plan.fields ?? {}, envelope)
  const fields: Record<string, string> = {}
  const strippedFields: string[] = []
  const unknownFields = normalizedInput.unknownFields
  const decisionDiff = [...normalizedInput.decisionDiff]
  for (const [key, value] of Object.entries(normalizedInput.fields)) {
    const normalized = key.toLowerCase()
    if (APP_ONLY_EDIT_FIELDS.has(normalized)) {
      strippedFields.push(key)
      decisionDiff.push({ field: key, before: value, after: null, reason: 'product_boundary' })
    }
    else {
      // Estado factual, não interpretação de linguagem: confirmar "à vista"
      // num item que já é unitário não pode virar reconciliação de série.
      if (normalized === 'installments' && Number(value) === 1 && envelope) {
        const target = envelope.recent_entries.find((entry) => entry.index === plan.targets[0])
        const isAlreadySingle = !!target && (
          !target.recurrence_group_id || Number(target.installment_count ?? 1) === 1
        )
        if (isAlreadySingle) {
          strippedFields.push(key)
          console.info('[edit_noop_field]', JSON.stringify({
            field: key,
            value,
            target_id: target.id,
            current_installments: target.installment_count ?? 1,
          }))
          continue
        }
      }
      // Move I.56: abatimento na edição exige a MESMA prova do registro —
      // citação literal na mensagem atual (ou na leitura da mídia). Citação
      // de mensagem antiga não vale (07/12/2026, "descontar não somar").
      if (normalized === 'card_credit' && source && String(value).trim().toLowerCase() === 'true') {
        const quote = (plan.fields ?? {} as Record<string, unknown>)['card_credit_quote']
        // A citação específica ou a citação do pedido precisam estar NESTA
        // mensagem; o fato decidido continua sendo da IA.
        const proven = isQuoteInSource(quote, source.rawMessage, source.reading)
          || isQuoteInSource(plan.reasoning_quote, source.rawMessage, source.reading)
        if (!proven) {
          strippedFields.push(key)
          decisionDiff.push({ field: key, before: { value, quote: quote ?? null }, after: null, reason: 'quote_not_in_source' })
          continue
        }
      }
      fields[normalized] = value
    }
  }

  const inferredRequests = strippedFields
    .filter((field) => APP_ONLY_EDIT_FIELDS.has(field.toLowerCase()))
    .map((field): TurnAppOnlyRequest => ({
    // Direção vem do VALOR que a IA escreveu, nunca fixa em "pago" (trace
    // Julia 02/11/2026: "não paguei" virava baixa).
    capability: field.toLowerCase() === 'status' || field.toLowerCase() === 'pago' || field.toLowerCase() === 'recebido'
      ? (/pendente|aberto|a pagar|a receber|nao|não|false/i.test(String(plan.fields[field] ?? ''))
        ? 'mark_as_pending'
        : 'mark_as_paid')
      : 'change_due_or_payment_date',
    target: plan.targets[0] ?? 1,
    user_quote: plan.reasoning_quote ?? '',
    requested_value: plan.fields[field],
  }))

  // Só campos desconhecidos: NUNCA `empty_edit_changes` mudo. O turno vira
  // pedido acolhido e a chave inventada fica medida.
  const hasWritable = Object.keys(fields).length > 0
  const outOfScopeFields = unknownFields.filter(fieldLooksOutOfScope)
  const unresolvedFields = unknownFields.filter((field) => !fieldLooksOutOfScope(field))
  if (!hasWritable && unknownFields.length > 0) {
    console.warn('[edit_field_not_in_contract]', JSON.stringify({
      fields: unknownFields,
       out_of_scope: outOfScopeFields.length > 0,
    }))
    if (outOfScopeFields.length > 0) {
      inferredRequests.push({
        capability: 'payment_method_not_tracked',
        target: plan.targets[0] ?? 1,
        user_quote: plan.reasoning_quote ?? '',
        requested_value: plan.fields[outOfScopeFields[0]],
      })
      for (const field of outOfScopeFields) {
        decisionDiff.push({ field, before: plan.fields[field], after: null, reason: 'product_boundary' })
      }
    }
  } else if (unknownFields.length > 0) {
    console.info('[edit_field_not_in_contract]', JSON.stringify({
      fields: unknownFields,
      applied_writable: Object.keys(fields),
    }))
  }

  return {
    mutationPlan: hasWritable ? { ...plan, fields } : null,
    appOnlyRequests: plan.app_only_requests?.length
      ? [...plan.app_only_requests, ...inferredRequests]
      : inferredRequests,
    strippedFields,
    unknownFields,
    decisionDiff,
    unresolvedFields,
  }
}

const MEDIA_SENTINEL_RX = /^\((?:áudio|audio|imagem|documento|vídeo|video)[^)]*\)$/i

/**
 * Trava factual pura (zero regex de palavras em português): impede mutação
 * silenciosa de `direction` ou `description` quando uma mensagem SEM citação
 * traz exatamente o mesmo valor de um lançamento recente já gravado.
 *
 * Contra-exemplos legítimos que passam direto (retornam `null`):
 *   - "isso foi receita" (sem número);
 *   - "é em 5x" (número 5 != valor, nem altera direction/description);
 *   - "muda o valor pra 600" (troca amount para outro número);
 *   - usuário cita o recibo (`quoted_target`), edita no WhatsApp (`native_edit`)
 *     ou aponta mídia (`quoted_media`).
 */
export function detectAmbiguousSameAmountEdit(
  plan: TurnPlan,
  mutationPlan: TurnPlan | null,
  envelope?: ContextEnvelope,
  rawMessage?: string | null,
): NumberedEntry | null {
  if (plan.action !== 'editar' || !mutationPlan) return null
  if (envelope?.quoted_target || envelope?.native_edit || envelope?.quoted_media) return null
  const fields = mutationPlan.fields ?? {}
  if (!fields.direction && !fields.description) return null
  if (!Array.isArray(mutationPlan.targets) || mutationPlan.targets.length !== 1) return null
  const target = envelope?.recent_entries.find((e) => e.index === mutationPlan.targets[0]) ?? null
  if (!target || !(Number(target.amount) > 0)) return null
  const msg = String(rawMessage ?? '').trim()
  if (!msg || MEDIA_SENTINEL_RX.test(msg)) return null
  const parsedNums = (msg.match(/\d+(?:[.,]\d+)*/g) ?? [])
    .map((tok) => parseModelNumber(tok))
    .filter((n): n is number => Number.isFinite(n) && n > 0)
  if (!parsedNums.length) return null
  const targetAmount = Number(target.amount)
  const hasSameAmount = parsedNums.some((n) => Math.abs(n - targetAmount) < 0.005)
  const hasOtherAmount = parsedNums.some((n) => Math.abs(n - targetAmount) >= 0.005)
  if (!hasSameAmount || hasOtherAmount) return null
  const editAmount = fields.amount ? parseModelNumber(String(fields.amount)) : NaN
  if (Number.isFinite(editAmount) && editAmount > 0 && Math.abs(editAmount - targetAmount) >= 0.005) return null
  return target
}
