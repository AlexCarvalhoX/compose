/**
 * Trava única das boas-vindas (`welcome_d0`) para todos os canais externos
 * (WhatsApp e push).
 *
 * Auditorias 29/09 (Daniel) e 24/11/2026 (Muriele): quem já conversou no
 * WhatsApp ou já lançou gasto/receita nunca deve receber mensagem de
 * apresentação básica — mesmo quando a conversa chegou com/sem 9º dígito.
 *
 * Regras:
 *  - Telefone sempre consultado com todas as variantes (`phoneVariantsForLookup`).
 *  - Atividade vem da fonte única `_shared/lifecycle/activity.ts` (I.32).
 *  - Erro de leitura nunca vira zero (I.26): suprime com `welcome_guard_read_failed`.
 */
import { phoneVariantsForLookup } from '../phoneNormalize.ts'
import { lastEntryAt } from './activity.ts'

export type WelcomeGuardReason =
  | 'already_talking_on_whatsapp'
  | 'already_has_activity'
  | 'welcome_guard_read_failed'

export type WelcomeGuardResult =
  | { skip: false }
  | { skip: true; reason: WelcomeGuardReason }

export function collectPhoneVariants(...raws: Array<string | null | undefined>): string[] {
  const out = new Set<string>()
  for (const raw of raws) {
    if (!raw) continue
    const trimmed = String(raw).trim()
    if (!trimmed) continue
    out.add(trimmed)
    const { canonical, legacy } = phoneVariantsForLookup(trimmed)
    if (canonical) out.add(canonical)
    for (const v of legacy) if (v) out.add(v)
  }
  return Array.from(out)
}

export async function checkWelcomeStillNeeded(
  supabase: any,
  opts: { userId: string; phone?: string | null },
): Promise<WelcomeGuardResult> {
  let profilePhone: string | null = null
  let profileNormalized: string | null = null

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('phone, phone_normalized')
    .eq('user_id', opts.userId)
    .maybeSingle()

  if (profileErr) {
    console.warn('[welcomeGuard] profile read failed:', profileErr.message)
    return { skip: true, reason: 'welcome_guard_read_failed' }
  }
  profilePhone = profile?.phone ?? null
  profileNormalized = profile?.phone_normalized ?? null

  const variants = collectPhoneVariants(opts.phone, profileNormalized, profilePhone)

  const [convRes, lastActivity] = await Promise.all([
    variants.length > 0
      ? supabase
          .from('whatsapp_conversations')
          .select('id', { count: 'exact', head: true })
          .in('phone', variants)
          .eq('role', 'user')
      : Promise.resolve({ count: 0, error: null }),
    lastEntryAt(supabase, opts.userId),
  ])

  if (convRes.error) {
    console.warn('[welcomeGuard] whatsapp_conversations read failed:', convRes.error.message)
    return { skip: true, reason: 'welcome_guard_read_failed' }
  }
  if ((convRes.count ?? 0) > 0) {
    return { skip: true, reason: 'already_talking_on_whatsapp' }
  }

  // I.26: `null` significa falha de leitura em alguma das três tabelas.
  if (lastActivity === null) {
    console.warn('[welcomeGuard] activity read failed for user:', opts.userId)
    return { skip: true, reason: 'welcome_guard_read_failed' }
  }
  if (lastActivity !== undefined) {
    return { skip: true, reason: 'already_has_activity' }
  }

  return { skip: false }
}