/**
 * Kill-switches para a cadência de mensagens de espera.
 *
 *  - `axia_wait_message_enabled` (default true)   → master ON/OFF
 *  - `axia_wait_message_max_slot` (default 4, 1-4) → reduz cadência sem deploy
 *
 * Env overrides (botão de pânico):
 *   AXIA_WAIT_MESSAGE_ENABLED=off
 *   AXIA_WAIT_MESSAGE_MAX_SLOT=2
 *
 * Cache in-memory de 30s alinhado com costMode/coordinatedReply.
 */

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.95.3'
import { flagEnv } from '../flags/registry.ts'

export interface WaitSwitchState {
  enabled: boolean
  maxSlot: 1 | 2 | 3 | 4
}

const CACHE_TTL_MS = 30_000
let cached: { state: WaitSwitchState; expiresAt: number } | null = null
let client: SupabaseClient | null = null

function getClient(): SupabaseClient {
  if (client) return client
  const url = Deno.env.get('SUPABASE_URL')!
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  client = createClient(url, key, { auth: { persistSession: false } })
  return client
}

function clampMaxSlot(v: unknown): 1 | 2 | 3 | 4 {
  const n = Number(v)
  if (!Number.isFinite(n)) return 4
  if (n <= 1) return 1
  if (n >= 4) return 4
  return (Math.round(n) as 1 | 2 | 3 | 4)
}

export async function getWaitSwitchState(): Promise<WaitSwitchState> {
  // Env override absoluto.
  const envEnabled = Deno.env.get(flagEnv('AXIA_WAIT_MESSAGE_ENABLED'))?.toLowerCase()
  const envMax = Deno.env.get(flagEnv('AXIA_WAIT_MESSAGE_MAX_SLOT'))
  if (envEnabled === 'off') {
    return { enabled: false, maxSlot: 4 }
  }

  if (cached && cached.expiresAt > Date.now()) return cached.state

  let enabled = true
  let maxSlot: 1 | 2 | 3 | 4 = 4
  try {
    const { data } = await getClient()
      .from('app_settings')
      .select('key,value')
      .in('key', ['axia_wait_message_enabled', 'axia_wait_message_max_slot'])
    for (const row of (data ?? []) as Array<{ key: string; value: unknown }>) {
      if (row.key === 'axia_wait_message_enabled') {
        enabled = row.value === true || row.value === 'true' || row.value === 1 || row.value === '1'
        // se o registro não existir, mantém o default true (não cai aqui).
        if (row.value === false || row.value === 'false' || row.value === 0 || row.value === '0') enabled = false
      }
      if (row.key === 'axia_wait_message_max_slot') maxSlot = clampMaxSlot(row.value)
    }
  } catch (_e) {
    // fail-safe: mantém ligado, cadência cheia
  }

  if (envEnabled === 'on') enabled = true
  if (envMax) maxSlot = clampMaxSlot(envMax)

  const state: WaitSwitchState = { enabled, maxSlot }
  cached = { state, expiresAt: Date.now() + CACHE_TTL_MS }
  return state
}

export function invalidateWaitSwitchCache(): void {
  cached = null
}
