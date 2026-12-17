import { phoneVariantsForLookup } from './phoneNormalize.ts'

export function getEvolutionOrigin(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim().replace(/\/+$/, '')
  if (!trimmed) return null

  try {
    return new URL(trimmed).origin
  } catch {
    return trimmed.replace(/\/(message\/(sendText|sendReaction)|instance\/connectionState)(\/.*)?$/, '')
  }
}

export function buildEvolutionEndpoint(
  rawUrl: string | null | undefined,
  endpoint: 'message/sendText' | 'message/sendReaction' | 'instance/connectionState',
  instance: string,
): string | null {
  const origin = getEvolutionOrigin(rawUrl)
  if (!origin || !instance) return null
  return `${origin}/${endpoint}/${encodeURIComponent(instance)}`
}

/**
 * Fonte única da instância Evolution.
 *
 * A instância NÃO é cadastro da organização (a coluna
 * `organizations.whatsapp_instance` nunca existiu) — é FATO DE TRÁFEGO:
 * o `instance_name` da última mensagem real. A cascata abaixo é cópia fiel
 * do comportamento já comprovado em `send-reminders`.
 *
 * Ordem: telefone → organização → EVOLUTION_DEFAULT_INSTANCE.
 */
export async function resolveInstanceName(
  supabase: { from: (table: string) => any },
  opts: { phone?: string | null; organizationId?: string | null },
): Promise<string | null> {
  const digits = (opts.phone || '').replace(/\D/g, '')

  const pick = (rows: unknown): string | null => {
    const value = Array.isArray(rows) ? (rows[0] as { instance_name?: unknown })?.instance_name : null
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }

  if (digits) {
    const { canonical, legacy } = phoneVariantsForLookup(digits)
    const phoneVariants = Array.from(new Set([digits, canonical, ...legacy].filter(Boolean)))
    const { data } = await supabase
      .from('message_queue')
      .select('instance_name')
      .in('phone', phoneVariants)
      .not('instance_name', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
    const byPhone = pick(data)
    if (byPhone) return byPhone
  }

  if (opts.organizationId) {
    const { data } = await supabase
      .from('message_queue')
      .select('instance_name')
      .eq('organization_id', opts.organizationId)
      .not('instance_name', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
    const byOrg = pick(data)
    if (byOrg) return byOrg
  }

  const fallback = (Deno.env.get('EVOLUTION_DEFAULT_INSTANCE') || '').trim()
  return fallback || null
}
