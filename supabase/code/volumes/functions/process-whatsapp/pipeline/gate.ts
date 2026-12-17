/**
 * Estágio Gate — validação de acesso em TEMPO REAL.
 *
 * Resolve a "Dor 5": Tauan mandou "Oii" antes do cron rodar e passou.
 * Agora a verificação acontece a cada mensagem, sem depender de backfill.
 *
 * Espelho funcional do isAccessBlocked (frontend) e evaluateAccessBlock antigo.
 * Esta é a fonte de verdade do v2.
 */

import type { AccessGateResult } from '../contracts/types.ts'
import {
  effectiveExpiry,
  graceEndsAt,
  isLifetime as isLifetimeOrg,
  isPaidPlan,
} from '../../_shared/subscriptionStatus.ts'

const STRIPE_PROBLEM_STATUSES = new Set(['past_due', 'canceled', 'unpaid', 'incomplete_expired'])

interface OrgGateRow {
  id: string
  plan_status: string | null
  trial_expires_at: string | null
  stripe_subscription_id: string | null
  stripe_current_period_end?: string | null
  payment_provider?: string | null
  referral_bonus_until?: string | null
  stripe_status?: string | null
}

export async function checkAccess(
  supabase: any,
  organizationId: string,
): Promise<AccessGateResult> {
  if (!organizationId) {
    return { allowed: false, reason: 'no_organization' }
  }

  // NOTA: stripe_status não existe nesta base — usamos só plan_status + trial_expires_at + stripe_subscription_id.
  // Se um dia for adicionada, basta incluir no select abaixo.
  const { data: org, error } = await supabase
    .from('organizations')
    .select('id, plan_status, trial_expires_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until')
    .eq('id', organizationId)
    .maybeSingle()

  // Defensive: erro de leitura NÃO bloqueia o usuário com mensagem de "sem cadastro".
  // Se a org existe mas o select falhou (timeout, coluna faltando, etc), liberamos
  // pra que o fluxo legacy decida. Bloquear aqui = falso positivo grave.
  if (error) {
    console.warn('[gate] db error, allowing through:', error.message ?? error)
    return { allowed: true, plan_status: 'unknown_db_error' }
  }
  if (!org) {
    return { allowed: false, reason: 'no_organization' }
  }

  return evaluateGate(org as OrgGateRow)
}

export function evaluateGate(org: OrgGateRow): AccessGateResult {
  const nowDate = new Date()
  const now = nowDate.getTime()
  const shared = {
    plan_status: org.plan_status,
    trial_expires_at: org.trial_expires_at,
    stripe_subscription_id: org.stripe_subscription_id,
    stripe_current_period_end: org.stripe_current_period_end,
    payment_provider: org.payment_provider,
    referral_bonus_until: org.referral_bonus_until,
  }
  const effExpiry = effectiveExpiry(shared)
  const expiresAt = effExpiry ? effExpiry.getTime() : null
  const isLifetime = isLifetimeOrg(shared)
  const isExpired = expiresAt !== null && expiresAt < now && !isLifetime
  // Carência: 3 dias no plano pago, 0 no trial (subscriptionStatus é fonte única).
  const graceEnd = graceEndsAt(shared)
  const inGrace = !isLifetime && graceEnd !== null && graceEnd.getTime() > now && isExpired

  // 1) Status explicitamente bloqueado
  if (org.plan_status === 'suspended') {
    return { allowed: false, reason: 'suspended', plan_status: org.plan_status }
  }
  if (org.plan_status === 'expired_trial') {
    return { allowed: false, reason: 'expired_trial', plan_status: org.plan_status }
  }

  // 2) Stripe com problema (assinatura paga vencida)
  if (org.stripe_status && STRIPE_PROBLEM_STATUSES.has(org.stripe_status)) {
    const reason = (org.stripe_status === 'past_due' || org.stripe_status === 'unpaid')
      ? 'past_due'
      : 'canceled'
    return { allowed: false, reason, plan_status: org.plan_status ?? undefined }
  }

  // 3) Vencido sem Stripe ativo — plano pago ainda tem carência
  if (isExpired && !org.stripe_subscription_id && !inGrace) {
    if (org.plan_status === 'trial' || org.plan_status === null) {
      return {
        allowed: false,
        reason: 'expired_trial',
        plan_status: org.plan_status ?? undefined,
        trial_expires_at: org.trial_expires_at,
      }
    }
    if (isPaidPlan(org.plan_status)) {
      return {
        allowed: false,
        reason: 'expired_paid',
        plan_status: org.plan_status,
        trial_expires_at: org.trial_expires_at,
      }
    }
  }

  // 4) Plano ativo (trial no prazo, lifetime, pago ativo ou em carência)
  if (org.plan_status === 'trial' && !isExpired) return { allowed: true, plan_status: 'trial' }
  if (isLifetime) return { allowed: true, plan_status: org.plan_status ?? 'lifetime' }
  if (isPaidPlan(org.plan_status)) {
    return { allowed: true, plan_status: org.plan_status! }
  }

  return { allowed: false, reason: 'inactive_plan', plan_status: org.plan_status ?? undefined }
}
