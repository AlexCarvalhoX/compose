/**
 * EXECUTE — Roteador real das 3 frentes (Fix 24, passo 12 — isolamento físico real)
 *
 *   ┌──────────────┬──────────────────────────────────────────────────┐
 *   │ Frente       │ Arquivo                                          │
 *   ├──────────────┼──────────────────────────────────────────────────┤
 *   │ RECEPÇÃO     │ ./reception.ts  (expense, income, batch)         │
 *   │ EDIÇÃO       │ ./edit.ts       (change_*, cancel_*, free_edit)  │
 *   │ INTERAÇÃO    │ ./interaction.ts (query, goal, budget, smalltalk)│
 *   └──────────────┴──────────────────────────────────────────────────┘
 *
 * Toda chamada de pipeline passa por `executeIntent` aqui. NUNCA importar
 * de `../execute.ts` — esse arquivo é shim de compatibilidade temporário e
 * será removido. Importar diretamente das frentes ou de `_helpers/`.
 *
 * @see docs/whatsapp-taxonomy.md
 * @see ../../front_isolation_test.ts
 * @see ../../no_legacy_monolith_test.ts
 */

import type { Intent } from '../../contracts/intent.ts'
import type { ExecuteInput, ExecuteOutput } from './_helpers/types.ts'
import { findCapabilityForIntent } from '../../../_shared/whatsapp/capabilityMap.ts'
import { isReceptionIntent, executeReception } from './reception.ts'
import { isEditIntent, executeEdit } from './edit.ts'
import { isInteractionIntent, executeInteraction } from './interaction.ts'

export type { ExecuteInput, ExecuteOutput }
export { BUILD_VERSION } from './_helpers/types.ts'

/**
 * Roteador físico: cada `intent.type` resolve para EXATAMENTE uma frente.
 * Falha de roteamento (intent fora das 3 frentes) devolve `unsupported`,
 * mantendo a mesma superfície de erro do monolito antigo.
 */
export async function executeIntent(input: ExecuteInput): Promise<ExecuteOutput> {
  const { intent } = input

  // Capability map lookup — taggeia o trace com a capacidade resolvida.
  const capability = findCapabilityForIntent(intent)
  const ctxAny = (input as any).ctx
  if (ctxAny && typeof ctxAny === 'object') {
    if (capability) {
      ctxAny.metadata = {
        ...(ctxAny.metadata ?? {}),
        capability_id: capability.id,
        capability_category: capability.category,
      }
    } else {
      ctxAny.metadata = {
        ...(ctxAny.metadata ?? {}),
        capability_id: 'unmapped',
        capability_drift: true,
      }
      console.warn(JSON.stringify({
        event: 'capability_drift_runtime',
        intent_type: intent.type,
        intent_payload_keys: Object.keys(intent as any).filter((k) => k !== 'type'),
      }))
    }
  }

  // Onda Zero — span por dispatch + sub-span por frente.
  const __obs = await (async () => {
    try { return await import('../../../_shared/observability/mark.ts') } catch { return null }
  })()
  const __traceCtx = { trace_id: (input as any)?.ctx?.trace_id ?? null }
  const __dispT0 = Date.now()
  const __front: string = isReceptionIntent(intent) ? 'reception'
    : isEditIntent(intent) ? 'edit'
    : isInteractionIntent(intent) ? 'interaction'
    : 'unsupported'
  __obs?.mark(__traceCtx as any, 'execute.dispatch', {
    front: __front,
    intent_type: (intent as Intent).type,
  })

  try {
    let __out: ExecuteOutput
    if (isReceptionIntent(intent))      __out = await executeReception(input, intent)
    else if (isEditIntent(intent))      __out = await executeEdit(input, intent)
    else if (isInteractionIntent(intent)) __out = await executeInteraction(input, intent)
    else {
      __obs?.mark(__traceCtx as any, `execute.${__front}`, {
        latency_ms: Date.now() - __dispT0,
        error_kind: 'unsupported',
      })
      return {
        ok: false,
        kind: 'unsupported',
        error: `unsupported_intent_type:${(intent as Intent).type}`,
      }
    }
    __obs?.mark(__traceCtx as any, `execute.${__front}`, {
      latency_ms: Date.now() - __dispT0,
      ok: __out?.ok !== false,
      kind: (__out as any)?.kind ?? null,
    })
    return __out
  } catch (e) {
    __obs?.mark(__traceCtx as any, `execute.${__front}`, {
      latency_ms: Date.now() - __dispT0,
      error_kind: 'exception',
    })
    return {
      ok: false,
      kind: 'error',
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

/**
 * Manifesto declarativo da árvore. O guardião `front_isolation_test.ts`
 * lê isso pra garantir que cada `intent_type` declarado no contrato
 * está mapeado a EXATAMENTE UMA frente.
 */
export const FRONT_MANIFEST = {
  reception: {
    intent_types: ['expense', 'income', 'batch', 'consolidate_batch'] as const,
    description:
      'Recepção: dado bruto (texto/áudio/imagem) → lançamento financeiro com recibo Invariante 11.',
    file: './reception.ts',
  },
  edit: {
    intent_types: ['action'] as const,
    intent_actions: [
      'change_category', 'change_subcategory', 'change_value', 'change_date',
      'change_card', 'change_billing_month',
      'cancel_last', 'cancel_scope', 'undo', 'undo_recategorize',
      'edit_last_field', 'edit_batch_item_field',
      'recategorize_recent', 'multi_recategorize', 'free_edit',
      'pay_bill', 'mark_received',
      'select_active_item', 'resolve_ambiguity', 'escalate_to_app',
    ] as const,
    description:
      'Edição: NLP altera/cancela algo já lançado. Saída = confirmação + diff.',
    file: './edit.ts',
  },
  interaction: {
    intent_types: [
      'query', 'goal', 'budget',
      'smalltalk', 'clarification', 'resolve_clarification',
    ] as const,
    description:
      'Interação: consulta/conversa, sem alterar dado financeiro existente.',
    file: './interaction.ts',
  },
} as const

export type FrontName = keyof typeof FRONT_MANIFEST
