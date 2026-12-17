/**
 * Validador de drift entre CAPABILITY_MAP e os enums dos contratos.
 *
 * Roda no boot do worker (process-whatsapp/index.ts). Se algo divergir,
 * loga `capability_map_drift` (estruturado) com lista de problemas.
 *
 * Não lança erro — drift é alerta, não bloqueio (pra não derrubar o worker
 * por um typo de capability nova). Mas o log dispara observability.
 */

import { CAPABILITY_MAP, type Capability } from './capabilityMap.ts'
import {
  ActionIntentSchema,
  SmalltalkIntentSchema,
  QueryIntentSchema,
  GoalIntentSchema,
  BudgetIntentSchema,
} from '../../process-whatsapp/contracts/intent.ts'

export interface CapabilityMapDriftReport {
  ok: boolean
  problems: string[]
  stats: {
    total: number
    by_category: Record<string, number>
  }
}

function enumValues(schema: any, path: string): string[] {
  // Zod object → encontra propriedade → ZodEnum.options
  try {
    const shape = schema._def.shape()
    const node = path.split('.').reduce((acc: any, key: string) => acc?.[key] ?? acc?._def?.shape?.()?.[key], shape)
    return node?._def?.values ?? node?.options ?? []
  } catch {
    return []
  }
}

export function validateCapabilityMap(): CapabilityMapDriftReport {
  const problems: string[] = []

  // ── 1. IDs únicos ─────────────────────────────────────────────────────────
  const seen = new Set<string>()
  for (const c of CAPABILITY_MAP) {
    if (seen.has(c.id)) problems.push(`duplicate_id: ${c.id}`)
    seen.add(c.id)
  }

  // ── 2. Enum action (ActionIntentSchema) ───────────────────────────────────
  const actionEnum = (ActionIntentSchema as any)._def.shape().action._def.values as string[]
  for (const c of CAPABILITY_MAP) {
    if (c.intent_type === 'action' && c.intent_action) {
      if (!actionEnum.includes(c.intent_action)) {
        problems.push(`unknown_action: ${c.id} → action="${c.intent_action}" not in enum`)
      }
    }
  }
  // Reverso: toda action no enum tem ao menos 1 capacidade?
  const actionsCovered = new Set(
    CAPABILITY_MAP.filter((c) => c.intent_type === 'action' && c.intent_action).map((c) => c.intent_action!),
  )
  for (const a of actionEnum) {
    if (!actionsCovered.has(a)) {
      problems.push(`uncovered_action: enum value "${a}" has no Capability entry`)
    }
  }

  // ── 3. Enum subtype (SmalltalkIntentSchema) ───────────────────────────────
  const subtypeEnum = (SmalltalkIntentSchema as any)._def.shape().subtype._def.values as string[]
  for (const c of CAPABILITY_MAP) {
    if (c.intent_type === 'smalltalk' && c.intent_subtype) {
      if (!subtypeEnum.includes(c.intent_subtype)) {
        problems.push(`unknown_subtype: ${c.id} → subtype="${c.intent_subtype}" not in enum`)
      }
    }
  }
  const subtypesCovered = new Set(
    CAPABILITY_MAP.filter((c) => c.intent_type === 'smalltalk' && c.intent_subtype).map((c) => c.intent_subtype!),
  )
  for (const s of subtypeEnum) {
    if (!subtypesCovered.has(s)) {
      problems.push(`uncovered_subtype: enum value "${s}" has no Capability entry`)
    }
  }

  // ── 4. Enum topic (QueryIntentSchema) ─────────────────────────────────────
  const topicEnum = (QueryIntentSchema as any)._def.shape().topic._def.values as string[]
  for (const c of CAPABILITY_MAP) {
    if (c.intent_type === 'query' && c.intent_topic) {
      if (!topicEnum.includes(c.intent_topic)) {
        problems.push(`unknown_topic: ${c.id} → topic="${c.intent_topic}" not in enum`)
      }
    }
  }

  // ── 5. Enum goal action ───────────────────────────────────────────────────
  const goalActionEnum = (GoalIntentSchema as any)._def.shape().action._def.values as string[]
  for (const c of CAPABILITY_MAP) {
    if (c.intent_type === 'goal' && c.intent_action) {
      if (!goalActionEnum.includes(c.intent_action)) {
        problems.push(`unknown_goal_action: ${c.id} → action="${c.intent_action}" not in enum`)
      }
    }
  }

  // ── 6. Enum budget action ─────────────────────────────────────────────────
  const budgetActionEnum = (BudgetIntentSchema as any)._def.shape().action._def.values as string[]
  for (const c of CAPABILITY_MAP) {
    if (c.intent_type === 'budget' && c.intent_action) {
      if (!budgetActionEnum.includes(c.intent_action)) {
        problems.push(`unknown_budget_action: ${c.id} → action="${c.intent_action}" not in enum`)
      }
    }
  }

  // ── 7. Sanity: trigger_examples e behavior_rules não vazios ───────────────
  for (const c of CAPABILITY_MAP) {
    if (!c.trigger_examples.length) problems.push(`empty_triggers: ${c.id}`)
    if (!c.behavior_rules.length) problems.push(`empty_behavior_rules: ${c.id}`)
    if (!c.system_executes) problems.push(`empty_system_executes: ${c.id}`)
  }

  // ── Stats ─────────────────────────────────────────────────────────────────
  const by_category: Record<string, number> = {}
  for (const c of CAPABILITY_MAP) {
    by_category[c.category] = (by_category[c.category] ?? 0) + 1
  }

  return {
    ok: problems.length === 0,
    problems,
    stats: { total: CAPABILITY_MAP.length, by_category },
  }
}

/**
 * Roda o validator e loga o resultado de forma estruturada.
 * Chamado uma vez no startup do worker.
 */
export function logCapabilityMapValidation(): CapabilityMapDriftReport {
  const report = validateCapabilityMap()
  if (report.ok) {
    console.log(JSON.stringify({
      event: 'capability_map_validated',
      total: report.stats.total,
      by_category: report.stats.by_category,
    }))
  } else {
    console.warn(JSON.stringify({
      event: 'capability_map_drift',
      total: report.stats.total,
      problems_count: report.problems.length,
      problems: report.problems,
    }))
  }
  return report
}
