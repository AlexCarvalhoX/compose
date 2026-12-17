/**
 * Helper para enviar push notifications de alertas financeiros
 * (orçamento estourado, limite de cartão, fatura de cartão vencendo, etc.)
 * sem bloquear o fluxo principal.
 *
 * Contrato:
 *   - best-effort: falhas são logadas, nunca jogadas
 *   - dedup_key obrigatório para idempotência
 *   - categoria é 'budget' | 'credit_card' | 'ai_credits' | 'billing'
 */

export type FinancialPushCategory = 'budget' | 'credit_card' | 'ai_credits' | 'billing'

export interface FinancialPushArgs {
  supabase: any
  orgId: string
  userId?: string | null
  title: string
  body: string
  category: FinancialPushCategory
  dedup_key: string
  route: string
}

export async function sendFinancialPush(args: FinancialPushArgs): Promise<void> {
  const { supabase, orgId, userId, title, body, category, dedup_key, route } = args

  let resolvedUserId = userId

  if (!resolvedUserId) {
    try {
      const { data: orgOwner } = await supabase
        .from('organization_memberships')
        .select('user_id')
        .eq('organization_id', orgId)
        .eq('role', 'owner')
        .order('created_at', { ascending: true })
        .limit(1)
        .single()

      resolvedUserId = orgOwner?.user_id
    } catch (err) {
      console.warn('[financialPushAlert] could not resolve org owner:', err)
      return
    }
  }

  if (!resolvedUserId) {
    console.warn('[financialPushAlert] no user_id resolved, skipping push', { orgId, dedup_key })
    return
  }

  try {
    const { data, error } = await supabase.functions.invoke('send-push', {
      body: {
        user_id: resolvedUserId,
        title,
        body,
        category,
        dedup_key,
        data: { route },
      },
    })

    if (error) {
      console.warn('[financialPushAlert] send-push returned error:', error.message)
    } else if (!data?.ok) {
      console.warn('[financialPushAlert] send-push not ok:', data?.reason || 'unknown')
    } else {
      console.log('[financialPushAlert] push sent:', { dedup_key, user_id: resolvedUserId, category })
    }
  } catch (err) {
    console.warn('[financialPushAlert] exception:', err instanceof Error ? err.message : err)
  }
}

export function cleanMarkdownForPush(text: string): string {
  return text
    .replace(/\*\*/g, '')
    .replace(/\*/g, '')
    .replace(/_/g, '')
    .replace(/`/g, '')
    .replace(/\n+/g, ' ')
    .trim()
}
