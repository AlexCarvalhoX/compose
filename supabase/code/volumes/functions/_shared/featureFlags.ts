/**
 * Feature Flags — leitura unificada de switches operacionais
 * ─────────────────────────────────────────────────────────────
 *
 * Lê flags da tabela `public.app_settings` (RLS sys_admin-only) com:
 *   1. Cache in-memory de 30s por flag (evita +1 query por mensagem)
 *   2. Fail-safe: se DB falhar, retorna defaultValue (nunca derruba a função)
 *   3. Override absoluto via env var: se Deno.env.get(envOverride) === 'off',
 *      vence a flag do banco (botão de pânico via dashboard Supabase)
 *
 * Uso típico:
 *   const enabled = await getBooleanFlag('axia_free_chat', {
 *     defaultValue: true,
 *     envOverride: 'AXIA_FREE_CHAT',
 *   })
 */

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.95.3'

const CACHE_TTL_MS = 30_000

interface CacheEntry {
  value: unknown
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()
let cachedClient: SupabaseClient | null = null

function getServiceClient(): SupabaseClient {
  if (cachedClient) return cachedClient
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) {
    throw new Error('[featureFlags] SUPABASE_URL/SERVICE_ROLE_KEY missing')
  }
  cachedClient = createClient(url, key, { auth: { persistSession: false } })
  return cachedClient
}

interface FlagOptions<T> {
  /** Valor padrão se DB falhar OU flag inexistente (fail-safe). */
  defaultValue: T
  /**
   * Nome da env var que age como override absoluto.
   * Se `Deno.env.get(envOverride)?.toLowerCase() === 'off'`, retorna o "estado off"
   * apropriado pro tipo (false p/ boolean). Útil como botão de pânico via Supabase.
   */
  envOverride?: string
  /** Forçar bypass do cache (para testes ou mudanças críticas). */
  skipCache?: boolean
}

/**
 * Lê uma flag booleana. JSONB no banco deve ser literal `true` ou `false`.
 * Se a env var de override estiver setada como 'off', retorna `false` direto.
 */
export async function getBooleanFlag(
  key: string,
  opts: FlagOptions<boolean>,
): Promise<boolean> {
  // 1) Override absoluto via env (botão de pânico)
  if (opts.envOverride) {
    const envVal = Deno.env.get(opts.envOverride)?.toLowerCase()
    if (envVal === 'off') return false
    if (envVal === 'on') return true
  }

  // 2) Cache hit
  if (!opts.skipCache) {
    const cached = cache.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      return Boolean(cached.value)
    }
  }

  // 3) Lê do DB (fail-safe pro default)
  try {
    const supabase = getServiceClient()
    const { data, error } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', key)
      .maybeSingle()

    if (error) {
      console.warn(`[featureFlags] read error for ${key}:`, error.message)
      return opts.defaultValue
    }

    const raw = data?.value
    const value = typeof raw === 'boolean' ? raw : opts.defaultValue
    cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS })
    return value
  } catch (err) {
    console.warn(`[featureFlags] unexpected error for ${key}:`, err)
    return opts.defaultValue
  }
}

/** Limpa o cache de uma flag (ou todas) — útil após write no painel admin. */
export function invalidateFlagCache(key?: string): void {
  if (key) cache.delete(key)
  else cache.clear()
}
