/**
 * Fonte única da verdade sobre QUEM pode receber QUAL tipo de mensagem
 * proativa da Axia. Todo disparador (send-reminders, lifecycle-orchestrator,
 * winback-dispatcher, birthday-dispatcher) DEVE passar por aqui antes de enfileirar.
 *
 * Matriz:
 *
 *   Tipo             │ ativo (paid/trial) │ inativo/expirado │ sem plano
 *   ─────────────────┼────────────────────┼──────────────────┼──────────
 *   operational      │        ✅          │       ❌         │    ❌
 *   reengagement     │        ❌          │       ✅         │    ✅
 *   affective        │        ✅          │       ✅         │    ✅
 *   offer            │        ❌          │       ✅         │    ✅
 */

import { resolveAccessState, type SubscriptionOrg } from '../subscriptionStatus.ts';

export type MessageCategory = 'operational' | 'reengagement' | 'affective' | 'offer';

/**
 * Mapeia cada MomentType do lifecycle para sua categoria de elegibilidade.
 */
export const MOMENT_CATEGORY: Record<string, MessageCategory> = {
  // Afetivo (sempre)
  user_birthday: 'affective',
  wrapped_anniversary: 'affective',
  dream_realized: 'affective',
  debt_cleared: 'affective',
  micro_win_week: 'affective',
  streak_7d: 'affective',
  streak_21d: 'affective',
  streak_30d: 'affective',
  onboarding_d7_summary: 'affective',
  streak_90d: 'affective',
  first_register_celebration: 'affective',
  farewell_immediate: 'affective',
  // Reencontro de 30 dias tem duas versões (plano ativo e Gratuito)
  reunion_30d: 'affective',
  // Reengajamento (só quem está sem plano ativo)
  signup_no_org: 'reengagement',
  expired_trial_winback: 'reengagement',
  // Oferta (com brinde) — só inativo/sem plano
  farewell_30d: 'offer',
  // Operacional (só quem tem WhatsApp ativo — nunca convida expirado a mandar áudio)
  welcome_d0: 'operational',
  tour_d1: 'operational',
  onboarding_d2_value_tip: 'operational',
  discover_dreams_d3: 'operational',
  inactivity_d3: 'operational',
  bill_due_invite: 'operational',
  app_invite_d3: 'operational',
  inactivity_d7: 'operational',
  inactivity_d14: 'operational',
  checkout_abandoned_6h: 'operational',
  checkout_abandoned_24h: 'operational',
  checkout_abandoned_72h: 'operational',
  trial_expired_d1: 'reengagement',
  trial_expired_d3: 'reengagement',
  trial_expired_d7: 'reengagement',
  trial_ending_d2: 'operational',
  trial_ending_d0: 'operational',
  // Quem já perdeu o acesso: só alcança inativos.
  access_ended_explained: 'reengagement',
  // Programa de Indicação
  referral_nudge: 'operational',
  referral_signed_up: 'affective',
  referral_converted: 'affective',
  // Trilha "Descubra a Axia" (só quem tem WhatsApp ativo — assinantes e em teste)
  feature_discovery: 'operational',
};

export interface EligibilityInput {
  supabase: any;
  organizationId: string;
  category: MessageCategory;
}

export interface EligibilityResult {
  eligible: boolean;
  reason: string;
  planStatus: string | null;
}

// A decisão de "esta org tem plano vigente?" NÃO mora aqui. Fonte única:
// `_shared/subscriptionStatus.ts` (`resolveAccessState`), que conhece as chaves
// canônicas da grade V8, os aliases legados, o vitalício e a carência.
//
// PROIBIDO reintroduzir whitelist ou regex de plano neste arquivo — foi
// exatamente uma regex de prefixo que silenciou a grade nova em todos os
// disparos operacionais (informe de segunda/sexta, lembretes, welcome_d0).

export async function resolveMessageEligibility(
  input: EligibilityInput,
): Promise<EligibilityResult> {
  const { supabase, organizationId, category } = input;
  if (!organizationId) {
    return { eligible: false, reason: 'no_org', planStatus: null };
  }

  const { data: org, error } = await supabase
    .from('organizations')
    .select(
      'plan_status, trial_expires_at, expired_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until',
    )
    .eq('id', organizationId)
    .maybeSingle();

  if (error || !org) {
    return { eligible: false, reason: 'org_not_found', planStatus: null };
  }

  const status = (org.plan_status ?? '').toLowerCase();
  const bucket = resolveEligibilityBucket(org);

  const matrix: Record<MessageCategory, Record<EligibilityBucket, boolean>> = {
    operational:  { active: true,  inactive: false, noplan: false },
    reengagement: { active: false, inactive: true,  noplan: true  },
    affective:    { active: true,  inactive: true,  noplan: true  },
    offer:        { active: false, inactive: true,  noplan: true  },
  };

  const eligible = matrix[category][bucket];

  return {
    eligible,
    reason: eligible ? `allowed_${bucket}` : `blocked_${bucket}`,
    planStatus: status || null,
  };
}

export type EligibilityBucket = 'active' | 'inactive' | 'noplan';

/**
 * Traduz o estado de assinatura da org no balde de elegibilidade.
 * Puro e exportado para o guard de CI conseguir cobrir toda a grade de planos
 * sem precisar de banco.
 */
export function resolveEligibilityBucket(
  org: SubscriptionOrg & { expired_at?: string | null },
  now: Date = new Date(),
): EligibilityBucket {
  // `expired_at` é desligamento explícito — vence qualquer outra leitura.
  if (org.expired_at) return 'inactive';

  const status = (org.plan_status ?? '').toLowerCase();
  if (!status || status === 'none') return 'noplan';

  const state = resolveAccessState({ ...org, plan_status: status }, now);
  return state === 'lifetime' || state === 'active' || state === 'trial' || state === 'grace'
    ? 'active'
    : 'inactive';
}

