/**
 * Memory facts helper para o Lovecycle.
 *
 * Os 5 fatos vivos (`active_dream`, `top_category`, `last_win`,
 * `current_struggle`, `birth_date`) são consultados antes de cada mensagem
 * proativa para evitar genéricos. Aqui só temos leitura — escrita acontece
 * via RPC `upsert_memory_fact` (PR 2) ou via job diário (PR 5).
 */

import type { FactKey, MemoryFact } from './types.ts'

export type MemoryFactsMap = Partial<Record<FactKey, MemoryFact>>

export async function loadMemoryFacts(
  supabase: any,
  userId: string,
): Promise<MemoryFactsMap> {
  const { data, error } = await supabase
    .from('user_memory_facts')
    .select('fact_key, fact_value, metadata')
    .eq('user_id', userId)

  if (error) {
    console.warn('loadMemoryFacts failed:', error.message)
    return {}
  }

  const map: MemoryFactsMap = {}
  for (const row of (data || [])) {
    map[row.fact_key as FactKey] = {
      fact_key: row.fact_key,
      fact_value: row.fact_value ?? null,
      metadata: row.metadata ?? {},
    }
  }
  return map
}

export function factValue(facts: MemoryFactsMap, key: FactKey): string | null {
  const f = facts[key]
  if (!f) return null
  const v = f.fact_value
  if (v === null || v === undefined || v.trim() === '') return null
  return v
}
