/**
 * Centralised AI billing helpers: pre-check, dynamic credits and silent refund.
 *
 * Every AI edge should:
 *   1. chargePreflightCredit  → gate (1 credit before calling AI)
 *   2. chargeDynamicCredits   → post-AI (remaining N-1 credits)
 *   3. refundCredits          → on failure (silent, fire-and-forget)
 *
 * All functions are fail-open — infra errors never block the edge.
 */

import { aiCreditsWarning, aiCreditsExhausted } from './push/copy.ts'
import { CREDIT_ADDON_MIN_PRICE_BRL, formatBRL } from './pricing.ts'
import { currentMonthBRT } from './dateUtils.ts'


const corsDefault: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

/**
 * Debits 1 credit as a pre-check gate. Returns `{ ok: true }` if allowed,
 * or `{ ok: false, response }` with a ready-made 429 Response if limit reached.
 */
export async function chargePreflightCredit(
  supabase: any,
  opts: { orgId: string; counter: string; limit: number; corsHeaders?: Record<string, string> },
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const cors = opts.corsHeaders ?? corsDefault
  try {
    const { data: allowed } = await supabase.rpc('increment_usage', {
      p_org_id: opts.orgId,
      p_counter: opts.counter,
      p_limit: opts.limit,
    })
    if (allowed === false) {
      return {
        ok: false,
        response: new Response(
          JSON.stringify({
            error: 'plan_limit',
            resource: opts.counter,
            message: `Limite mensal atingido. Você pode adicionar um pacote extra a partir de ${formatBRL(CREDIT_ADDON_MIN_PRICE_BRL)} ou ajustar seu plano.`,
            cta_url: 'https://app-axia.com.br/upgrade',
          }),
          { status: 429, headers: { ...cors, 'Content-Type': 'application/json' } },
        ),
      }
    }
    return { ok: true }
  } catch (e) {
    console.error('[ai-billing] chargePreflightCredit fail-open:', e)
    return { ok: true }
  }
}

/**
 * After a successful AI call, debits the remaining dynamic credits (N-1).
 * Formula: min(10, max(1, ceil(totalTokens / 1500))).
 * Returns the total credits used (including the 1 from pre-check).
 */
export async function chargeDynamicCredits(
  supabase: any,
  opts: { orgId: string; counter: string; limit: number; totalTokens: number; userId?: string },
): Promise<number> {
  const creditsUsed = Math.min(10, Math.max(1, Math.ceil(opts.totalTokens / 1500)))
  try {
    for (let w = 1; w < creditsUsed; w++) {
      await supabase.rpc('increment_usage', {
        p_org_id: opts.orgId,
        p_counter: opts.counter,
        p_limit: opts.limit,
      })
    }
    // Alerta de 80% via push (best-effort, nunca bloqueia)
    await maybeAlertAiCreditThreshold(supabase, {
      orgId: opts.orgId,
      userId: opts.userId,
      counter: opts.counter,
      limit: opts.limit,
    })
  } catch (e) {
    console.error('[ai-billing] chargeDynamicCredits error (non-fatal):', e)
  }
  return creditsUsed
}

/**
 * V3 turn closure debit. No pre-check was made before AI, so this debits the
 * full computed amount in a single RPC call. Formula is the same as the legacy
 * dynamic charge: min(10, max(1, ceil(totalTokens / 1500))).
 * Uses `increment_usage_amount` when available for a single round-trip.
 */
export async function chargeDynamicCreditsV3(
  supabase: any,
  opts: { orgId: string; counter: string; limit: number; totalTokens: number; userId?: string },
): Promise<number> {
  const creditsUsed = Math.min(10, Math.max(1, Math.ceil(opts.totalTokens / 1500)))
  try {
    const { data: allowed } = await supabase.rpc('increment_usage_amount', {
      p_org_id: opts.orgId,
      p_counter: opts.counter,
      p_limit: opts.limit,
      p_amount: creditsUsed,
    })
    if (allowed === false) {
      // Limit reached: warn in logs but do not block the reply.
      console.warn('[ai-billing] chargeDynamicCreditsV3 limit reached:', opts.counter, opts.orgId)
    }
    // Alerta de 80% via push (best-effort, nunca bloqueia)
    await maybeAlertAiCreditThreshold(supabase, {
      orgId: opts.orgId,
      userId: opts.userId,
      counter: opts.counter,
      limit: opts.limit,
    })
  } catch (e) {
    console.error('[ai-billing] chargeDynamicCreditsV3 error (non-fatal):', e)
  }
  return creditsUsed
}

/**
 * Silently refunds credits when AI fails after pre-check.
 * Fire-and-forget — never throws, never notifies the user.
 */
export async function refundCredits(
  supabase: any,
  opts: { orgId: string; counter: string; amount?: number },
): Promise<void> {
  try {
    await supabase.rpc('refund_usage', {
      p_org_id: opts.orgId,
      p_counter: opts.counter,
      p_amount: opts.amount ?? 1,
    })
    console.log(`🔄 [ai-billing] refunded ${opts.amount ?? 1} credit(s) for ${opts.counter} (org ${opts.orgId.slice(0, 8)}…)`)
  } catch (e) {
    console.error('[ai-billing] refundCredits error (swallowed):', e)
  }
}

const COUNTER_TO_LIMIT_COLUMN: Record<string, string> = {
  whatsapp_count: 'whatsapp_limit',
  chat_count: 'chat_limit',
  insights_count: 'insights_limit',
  media_count: 'media_limit',
  classify_count: 'classify_limit',
  import_count: 'import_limit',
}

const COUNTER_TO_LABEL: Record<string, string> = {
  whatsapp_count: 'WhatsApp IA',
  chat_count: 'Chat IA',
  insights_count: 'Insights IA',
  media_count: 'Mídia IA',
  classify_count: 'Classificação IA',
  import_count: 'Importação IA',
}

/**
 * Envia push quando o uso do mês atinge 80% do limite.
 * Fire-and-forget: nunca derruba o fluxo principal.
 */
export async function maybeAlertAiCreditThreshold(
  supabase: any,
  opts: { orgId: string; userId?: string; counter: string; limit: number },
): Promise<void> {
  try {
    const limitCol = COUNTER_TO_LIMIT_COLUMN[opts.counter]
    if (!limitCol) return

    const period = currentMonthBRT()
    const { data: counters } = await supabase
      .from('usage_counters')
      .select(`${opts.counter}`)
      .eq('organization_id', opts.orgId)
      .eq('period', period)
      .maybeSingle()

    const current = Number(counters?.[opts.counter] ?? 0)
    const ratio = opts.limit > 0 ? current / opts.limit : 0
    if (ratio < 0.8) return

    let userId = opts.userId
    if (!userId) {
      const { data: owner } = await supabase
        .from('organization_memberships')
        .select('user_id')
        .eq('organization_id', opts.orgId)
        .eq('role', 'org_owner')
        .eq('active', true)
        .limit(1)
        .maybeSingle()
      userId = owner?.user_id
    }
    if (!userId) return

    await supabase.functions.invoke('send-push', {
      body: {
        user_id: userId,
        ...(ratio >= 1
          ? aiCreditsExhausted(COUNTER_TO_LABEL[opts.counter] || 'IA')
          : aiCreditsWarning(Math.round(ratio * 100), COUNTER_TO_LABEL[opts.counter] || 'IA')),
        category: 'ai_credits',
        dedup_key: `ai-credits-80pct:${opts.orgId}:${period}:${opts.counter}`,
        data: { route: '/upgrade' },
      },
    })
  } catch (e) {
    console.error('[ai-billing] maybeAlertAiCreditThreshold error (swallowed):', e)
  }
}
