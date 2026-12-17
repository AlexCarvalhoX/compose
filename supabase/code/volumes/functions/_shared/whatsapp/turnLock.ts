/**
 * PR-E / E.2 — Turn-Lock (semáforo de turno em processamento)
 *
 * Evita que uma mensagem nova entre num pipeline paralelo enquanto AXIA ainda
 * processa o turno anterior. Hoje, mesmo com `quietWindow` agrupando bursts,
 * uma mensagem que chega DURANTE o processamento (entre flush e resposta,
 * tipicamente ~4-6s) inicia outro pipeline → race de estado, intents
 * desencontrados, recibo duplicado.
 *
 * Modelo simples e seguro:
 *   - RPC atômica `try_acquire_turn_lock` sobre `whatsapp_turn_locks`.
 *   - Antes do worker disparar `process-whatsapp`: tenta adquirir lock por phone.
 *   - Se lock ativo (idade < TURN_LOCK_TIMEOUT_MS): worker defere o job
 *     (mantém pending, sem incrementar attempts) e dispara reação 👀.
 *   - Após processamento: release exige o holder_id proprietário.
 *   - Lock órfão (>TURN_LOCK_TIMEOUT_MS) pode ser readquirido atomicamente.
 *
 * Kill switch: `whatsapp.turn_lock` (default OFF). Env `AXIA_TURN_LOCK=off`.
 */

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.95.3'

// Fix order-of-burst: lock precisa cobrir o pior caso real (lote de 10 itens
// ~45s, áudio ~100s, imagem ~130s). Antes (25s) o lock expirava no meio do
// turno, o próximo tick do worker quebrava o semáforo e disparava pipeline
// paralelo — resultado: respostas chegavam fora de ordem na rajada.
// 200s alinhado ao timeout do fetch worker→process-whatsapp (180s + buffer).
const TURN_LOCK_TIMEOUT_MS = 200_000

let cachedClient: SupabaseClient | null = null

function getServiceClient(): SupabaseClient {
  if (cachedClient) return cachedClient
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) throw new Error('[turnLock] SUPABASE_URL/SERVICE_ROLE_KEY missing')
  cachedClient = createClient(url, key, { auth: { persistSession: false } })
  return cachedClient
}

export type AcquireResult =
  | { acquired: true; turnId: string; lockKey: string }
  | { acquired: false; reason: 'busy'; activeTurnId: string; ageMs: number }
  | { acquired: false; reason: 'killswitch_off' }
  | { acquired: false; reason: 'db_error'; error: string }

export async function isTurnLockEnabled(): Promise<boolean> {
  const { getBooleanFlag } = await import('../featureFlags.ts')
  // Fix order-of-burst — default ON. Sem o lock, fan-out paralelo entrega
  // respostas fora de ordem em rajadas (texto curto termina antes da imagem
  // e do lote). Kill switch: AXIA_TURN_LOCK=off ou app_settings flag false.
  return getBooleanFlag('whatsapp.turn_lock', {
    defaultValue: true,
    envOverride: 'AXIA_TURN_LOCK',
  })
}

/** Adquire o semáforo via INSERT .. ON CONFLICT condicional dentro do banco. */
export async function acquireTurnLock(
  phone: string,
  organizationId: string,
  opts?: { client?: SupabaseClient; nowMs?: number; newTurnId?: string },
): Promise<AcquireResult> {
  if (!phone || !organizationId) {
    return { acquired: false, reason: 'db_error', error: 'missing_phone_or_org' }
  }
  const client = opts?.client ?? getServiceClient()
  const lockKey = `phone:${phone}`
  try {
    const { data, error } = await client.rpc('try_acquire_turn_lock', {
      p_key: lockKey,
      p_phone: phone,
      p_org: organizationId,
      p_ttl_sec: Math.ceil(TURN_LOCK_TIMEOUT_MS / 1000),
    })
    if (error) {
      return { acquired: false, reason: 'db_error', error: error.message }
    }
    const holderId = typeof data === 'string' ? data : null
    if (!holderId) {
      return { acquired: false, reason: 'busy', activeTurnId: 'held', ageMs: 0 }
    }
    return { acquired: true, turnId: holderId, lockKey }
  } catch (e) {
    return { acquired: false, reason: 'db_error', error: (e as Error)?.message ?? String(e) }
  }
}

/** Libera somente se o caller ainda for o proprietário do lock. */
export async function releaseTurnLock(
  phone: string,
  holderId: string,
  client?: SupabaseClient,
): Promise<void> {
  if (!phone || !holderId) return
  const c = client ?? getServiceClient()
  try {
    const { error } = await c.rpc('release_turn_lock', {
      p_key: `phone:${phone}`,
      p_holder: holderId,
    })
    if (error) console.warn('[turn_lock_release_failed]', error.message)
  } catch (e) {
    console.warn('[turn_lock_release_failed]', (e as Error)?.message)
  }
}

export const TURN_LOCK_INTERNAL = { TURN_LOCK_TIMEOUT_MS }
