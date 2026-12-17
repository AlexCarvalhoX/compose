/**
 * Evolution API health-check com cache de 30s.
 *
 * Por que existe: quando a Evolution API cai (DNS, container down, easypanel
 * reiniciando), cada envio sequencial gasta 5s no timeout antes de descobrir.
 * Em uma única conversa isso vira 30+ segundos de espera por nada.
 *
 * Aqui fazemos UM probe leve a cada 30s e cacheamos o estado.
 * Se UP → tenta enviar normal.
 * Se DOWN → pula direto pra fila de re-delivery.
 */

interface HealthCacheEntry {
  ok: boolean
  checked_at: number
  reason?: string
}

const cache = new Map<string, HealthCacheEntry>()
const TTL_MS = 30_000
const PROBE_TIMEOUT_MS = 3_000

export async function isEvolutionHealthy(instance: string): Promise<{ ok: boolean; reason?: string }> {
  const cached = cache.get(instance)
  if (cached && Date.now() - cached.checked_at < TTL_MS) {
    return { ok: cached.ok, reason: cached.reason }
  }

  const evolutionUrl = Deno.env.get('EVOLUTION_API_URL')
  const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
  if (!evolutionUrl || !evolutionKey || !instance) {
    const result = { ok: false, reason: 'missing_config' as const }
    cache.set(instance, { ...result, checked_at: Date.now() })
    return result
  }

  try {
    const baseUrl = new URL(evolutionUrl).origin
    const resp = await fetch(`${baseUrl}/instance/connectionState/${instance}`, {
      method: 'GET',
      headers: { apikey: evolutionKey },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })

    if (!resp.ok) {
      const result = { ok: false, reason: `http_${resp.status}` }
      cache.set(instance, { ...result, checked_at: Date.now() })
      await resp.text().catch(() => {})
      return result
    }

    const data = await resp.json().catch(() => null)
    const state = data?.instance?.state || data?.state || ''
    const ok = state === 'open' || state === 'connected'
    const result = ok ? { ok: true } : { ok: false, reason: `state_${state || 'unknown'}` }
    cache.set(instance, { ...result, checked_at: Date.now() })
    return result
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const reason = msg.includes('dns') ? 'dns_failure'
      : msg.includes('timed out') || msg.includes('timeout') ? 'timeout'
      : 'network_error'
    cache.set(instance, { ok: false, reason, checked_at: Date.now() })
    return { ok: false, reason }
  }
}

/** Força nova checagem na próxima chamada (útil após sucesso de envio). */
export function invalidateEvolutionHealth(instance: string): void {
  cache.delete(instance)
}

/** Marca explicitamente como saudável (após delivery bem-sucedido). */
export function markEvolutionHealthy(instance: string): void {
  cache.set(instance, { ok: true, checked_at: Date.now() })
}
