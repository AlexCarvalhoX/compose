/**
 * PR-D / D.2 — Persistência do snapshot do turno coordenado
 *
 * Helper para gravar o snapshot na tabela `whatsapp_conversation_state`,
 * coluna `last_coordinated_turn` (jsonb) + `last_coordinated_turn_at` (timestamptz).
 *
 * Chamado pelo pipeline-v2 NO FECHAMENTO de um turno em que AXIA emitiu uma
 * resposta coordenada (≥2 itens, ao menos 1 deles expense/income). Turnos
 * single-item NÃO são persistidos aqui (continuam usando `last_entry_*`).
 *
 * Filosofia:
 *  - Idempotente: sobrescreve o snapshot anterior do mesmo phone+org.
 *  - Fire-and-forget: erro nunca derruba o turno; só loga `[coordinated_turn_persist_failed]`.
 *  - Sem RLS: usa service role (mesma client usada por outros helpers do _shared).
 */

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.95.3'
import type {
  CoordinatedTurnItem,
  CoordinatedTurnSnapshot,
} from './contextLastTurn.ts'

let cachedClient: SupabaseClient | null = null

function getServiceClient(): SupabaseClient {
  if (cachedClient) return cachedClient
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) {
    throw new Error('[coordinatedTurnSnapshot] SUPABASE_URL/SERVICE_ROLE_KEY missing')
  }
  cachedClient = createClient(url, key, { auth: { persistSession: false } })
  return cachedClient
}

export interface PersistCoordinatedTurnInput {
  phone: string
  organization_id: string
  turn_id: string
  items: CoordinatedTurnItem[]
  /** Override do client (testes). */
  client?: SupabaseClient
  /** Timestamp explícito (testes). */
  nowIso?: string
}

export interface PersistCoordinatedTurnResult {
  persisted: boolean
  reason?: 'lt_2_items' | 'no_financial_items' | 'db_error' | 'missing_input'
  error?: string
}

/**
 * Valida + grava. Retorna `persisted=false` (sem throw) em qualquer caminho
 * que não justifique snapshot — comportamento defensivo pro pipeline.
 */
export async function persistCoordinatedTurnSnapshot(
  input: PersistCoordinatedTurnInput,
): Promise<PersistCoordinatedTurnResult> {
  if (!input.phone || !input.organization_id || !input.turn_id) {
    return { persisted: false, reason: 'missing_input' }
  }
  const items = Array.isArray(input.items) ? input.items : []
  if (items.length < 2) return { persisted: false, reason: 'lt_2_items' }
  const hasFinancial = items.some((i) => i.kind === 'expense' || i.kind === 'income')
  if (!hasFinancial) return { persisted: false, reason: 'no_financial_items' }

  const snapshot: CoordinatedTurnSnapshot = {
    turn_id: input.turn_id,
    items,
    created_at: input.nowIso ?? new Date().toISOString(),
  }

  const client = input.client ?? getServiceClient()
  try {
    const { error } = await client
      .from('whatsapp_conversation_state')
      .upsert(
        {
          phone: input.phone,
          organization_id: input.organization_id,
          last_coordinated_turn: snapshot,
          last_coordinated_turn_at: input.nowIso ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'phone' },
      )
    if (error) {
      console.warn('[coordinated_turn_persist_failed]', JSON.stringify({
        phone_tail: String(input.phone).slice(-4),
        turn_id: input.turn_id,
        err: error.message,
      }))
      return { persisted: false, reason: 'db_error', error: error.message }
    }
    console.log('[coordinated_turn_persisted]', JSON.stringify({
      phone_tail: String(input.phone).slice(-4),
      turn_id: input.turn_id,
      items_count: items.length,
    }))
    return { persisted: true }
  } catch (e) {
    const err = (e as Error)?.message ?? String(e)
    console.warn('[coordinated_turn_persist_failed]', JSON.stringify({
      phone_tail: String(input.phone).slice(-4),
      turn_id: input.turn_id,
      err,
    }))
    return { persisted: false, reason: 'db_error', error: err }
  }
}

/**
 * Lê o snapshot atual + timestamp. Usado pelo executor antes de aplicar a
 * correção. Devolve `{snap:null, at:null}` se nada existir (sem throw).
 */
export async function loadCoordinatedTurnSnapshot(
  phone: string,
  client?: SupabaseClient,
): Promise<{
  snap: CoordinatedTurnSnapshot | null
  at: string | null
}> {
  if (!phone) return { snap: null, at: null }
  const c = client ?? getServiceClient()
  try {
    const { data, error } = await c
      .from('whatsapp_conversation_state')
      .select('last_coordinated_turn, last_coordinated_turn_at')
      .eq('phone', phone)
      .maybeSingle()
    if (error) {
      console.warn('[coordinated_turn_load_failed]', error.message)
      return { snap: null, at: null }
    }
    return {
      snap: (data?.last_coordinated_turn as CoordinatedTurnSnapshot | null) ?? null,
      at: (data?.last_coordinated_turn_at as string | null) ?? null,
    }
  } catch (e) {
    console.warn('[coordinated_turn_load_failed]', (e as Error)?.message)
    return { snap: null, at: null }
  }
}

/**
 * Limpa o snapshot — chamar APÓS cancelamento de todos os itens, ou quando o
 * usuário inicia um novo turno multi-input. Fire-and-forget.
 */
export async function clearCoordinatedTurnSnapshot(
  phone: string,
  client?: SupabaseClient,
): Promise<void> {
  if (!phone) return
  const c = client ?? getServiceClient()
  try {
    await c
      .from('whatsapp_conversation_state')
      .update({
        last_coordinated_turn: null,
        last_coordinated_turn_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('phone', phone)
  } catch (e) {
    console.warn('[coordinated_turn_clear_failed]', (e as Error)?.message)
  }
}
