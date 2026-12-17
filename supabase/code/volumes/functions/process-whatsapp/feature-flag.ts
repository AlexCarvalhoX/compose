/**
 * Leitor de feature flags com cache em memória (TTL 30s).
 * Falha-segura: se o banco der erro, retorna o default.
 */

const cache = new Map<string, { value: unknown; expires_at: number }>()
const TTL_MS = 30_000

export async function getFlag<T = boolean>(
  supabase: any,
  key: string,
  defaultValue: T,
): Promise<T> {
  const cached = cache.get(key)
  if (cached && cached.expires_at > Date.now()) {
    return cached.value as T
  }

  try {
    const { data, error } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', key)
      .maybeSingle()

    if (error || !data) {
      return defaultValue
    }

    cache.set(key, { value: data.value, expires_at: Date.now() + TTL_MS })
    return data.value as T
  } catch {
    return defaultValue
  }
}

export function invalidateFlagCache(key?: string) {
  if (key) cache.delete(key)
  else cache.clear()
}
