/**
 * Tipos compartilhados do Axia Lovecycle.
 *
 * Cada `MomentType` representa um evento orquestrado de relacionamento
 * (não uma mensagem solta). Veja o plano em `.lovable/plan.md` para detalhes
 * de cada momento.
 */

export type MomentType =
  | 'wrapped_anniversary'   // Wrapped Axia (1 ano de relação)
  | 'dream_realized'        // Sonho atingido
  | 'debt_cleared'          // Dívida zerada
  | 'user_birthday'         // Aniversário do usuário
  | 'reunion_30d'           // Volta após 30+ dias
  | 'farewell_immediate'    // Cancelou: despedida com Wrapped + export
  | 'farewell_30d'          // 30 dias após cancelar: única chance de retorno
  | 'micro_win_week'        // Microconquista semanal
  | 'streak_7d'             // Streak de 7 dias
  | 'streak_30d'            // Streak de 30 dias
  | 'streak_21d'            // Streak de 21 dias (formação de hábito)
  | 'streak_90d'            // Streak de 90 dias
  // ─── Régua de boas-vindas e ativação (primeiros 14 dias) ─────────────────
  | 'welcome_d0'                  // Imediatamente após cadastro
  | 'tour_d1'                     // +24h, ainda sem 1º lançamento
  | 'first_register_celebration'  // 1º lançamento de quem tem <7d de cadastro (inline no recibo)
  | 'discover_dreams_d3'          // +4 dias, ≥1 lançamento, 0 metas (nome histórico mantido)
  | 'onboarding_d2_value_tip'     // +2 dias, ainda sem foto/áudio: mostra que dá pra mandar
  | 'onboarding_d7_summary'       // +7 dias, ≥3 lançamentos: primeiro raio-x com números reais
  | 'bill_due_invite'             // ≥1 lançamento e nenhuma conta a pagar: convite a mandar conta com vencimento
  | 'app_invite_d3'               // usa o WhatsApp há 3+ dias e não tem o app
  | 'inactivity_d3'               // 3 dias sem lançar (desde o último lançamento)
  | 'inactivity_d7'               // 7 dias sem nenhum lançamento
  | 'inactivity_d14'              // 14 dias sem nenhum lançamento (última batida antes de reunion_30d)
  | 'signup_no_org'               // Cadastrou mas abandonou o wizard (2-24h, organization_id NULL)
  // ─── Régua de cobrança: checkout abandonado (criou customer Stripe sem pagar) ─
  | 'checkout_abandoned_6h'       // +6h da criação do customer Stripe, sem subscription → email
  | 'checkout_abandoned_24h'      // +24h, sem subscription → WhatsApp
  | 'checkout_abandoned_72h'      // +72h, sem subscription → email final
  // ─── Régua de cobrança: trial expirado sem pagamento (sem customer Stripe) ───
  | 'trial_expired_d1'            // +1d depois do trial acabar, sem pagar → email
  | 'trial_expired_d3'            // +3d, sem pagar → WhatsApp
  | 'trial_expired_d7'            // +7d, sem pagar → email final
  | 'trial_ending_d2'             // faltam ~2 dias pro teste acabar → WhatsApp + push
  | 'trial_ending_d0'             // último dia do teste → WhatsApp + push
  | 'access_ended_explained'      // reparo: explica o fim de acesso a quem recebeu a fala antiga
  | 'expired_trial_winback'       // onda de reengajamento para espaços cujo teste já encerrou
  // ─── Programa de Indicação (escada progressiva) ──────────────────────────
  | 'referral_nudge'              // convite no momento certo (D+1 conquista ou hábito)
  | 'referral_signed_up'          // amigo entrou pelo convite (primeiro nome)
  | 'referral_converted'          // prêmio liberado (8 dias após 1º pagamento)
  // ─── Trilha "Descubra a Axia" (dicas factuais por recurso não usado) ─────
  | 'feature_discovery'           // 1 recurso por vez (máx 1/sem assinante, top 3 no trial)

export type LifecycleChannel = 'whatsapp' | 'email' | 'inapp' | 'push' | 'orchestrated'

export type LifecycleStatus =
  | 'queued'
  | 'sent'
  | 'failed'
  | 'skipped_optout'
  | 'skipped_dedupe'
  | 'skipped_quiet_hours'
  | 'expired'

export type GiftType =
  | 'free_month'      // gift_value: { days: 30 }
  | 'bonus_credits'   // gift_value: { credits: 100 }
  | 'addon_discount'  // gift_value: { discount_brl: 9.90 }
  | 'badge'           // gift_value: { badge_slug: 'liberdade_financeira', label: 'Liberdade Financeira' }

export type FactKey =
  | 'active_dream'
  | 'top_category'
  | 'last_win'
  | 'current_struggle'
  | 'birth_date'
  | 'member_since'
  | 'last_topic'
  | 'dreams_realized_count'

export interface LifecyclePreferences {
  user_id: string
  enable_wrapped: boolean
  enable_birthday: boolean
  enable_celebrations: boolean
  enable_reunion: boolean
  enable_micro_wins: boolean
  enable_farewell: boolean
  enable_onboarding: boolean
  enable_billing_recovery: boolean
  enable_feature_tips: boolean
  quiet_hours_start: number
  quiet_hours_end: number
  push_enabled: boolean
  push_financial_alerts: boolean
  push_weekly_summary: boolean
  push_lifecycle: boolean
  push_billing: boolean
  push_reminders: boolean
  push_ai_credits: boolean
}

export interface MemoryFact {
  fact_key: FactKey
  fact_value: string | null
  metadata?: Record<string, unknown>
}

/** Mapa de qual preferência controla cada momento. */
export const MOMENT_TO_PREFERENCE: Record<MomentType, keyof LifecyclePreferences> = {
  wrapped_anniversary: 'enable_wrapped',
  dream_realized: 'enable_celebrations',
  debt_cleared: 'enable_celebrations',
  user_birthday: 'enable_birthday',
  reunion_30d: 'enable_reunion',
  farewell_immediate: 'enable_farewell',
  farewell_30d: 'enable_farewell',
  micro_win_week: 'enable_micro_wins',
  streak_7d: 'enable_micro_wins',
  streak_21d: 'enable_micro_wins',
  streak_30d: 'enable_micro_wins',
  streak_90d: 'enable_micro_wins',
  // Régua de boas-vindas (todos sob o mesmo toggle)
  welcome_d0: 'enable_onboarding',
  tour_d1: 'enable_onboarding',
  first_register_celebration: 'enable_onboarding',
  discover_dreams_d3: 'enable_onboarding',
  onboarding_d2_value_tip: 'enable_onboarding',
  onboarding_d7_summary: 'enable_onboarding',
  inactivity_d3: 'enable_onboarding',
  bill_due_invite: 'enable_onboarding',
  app_invite_d3: 'enable_onboarding',
  inactivity_d7: 'enable_onboarding',
  inactivity_d14: 'enable_onboarding',
  signup_no_org: 'enable_onboarding',
  // Régua de cobrança (todos sob o mesmo toggle)
  checkout_abandoned_6h: 'enable_billing_recovery',
  checkout_abandoned_24h: 'enable_billing_recovery',
  checkout_abandoned_72h: 'enable_billing_recovery',
  trial_expired_d1: 'enable_billing_recovery',
  trial_expired_d3: 'enable_billing_recovery',
  trial_expired_d7: 'enable_billing_recovery',
  trial_ending_d2: 'enable_billing_recovery',
  trial_ending_d0: 'enable_billing_recovery',
  access_ended_explained: 'enable_billing_recovery',
  expired_trial_winback: 'enable_billing_recovery',
  // Programa de Indicação (sob o toggle de celebrações/momentos bons)
  referral_nudge: 'enable_celebrations',
  referral_signed_up: 'enable_celebrations',
  referral_converted: 'enable_celebrations',
  // Trilha "Descubra a Axia" (interruptor dedicado em Configurações › Mensagens da Axia)
  feature_discovery: 'enable_feature_tips',
}

/**
 * IMPORTANTE: em `lifecycle_preferences`, os campos `quiet_hours_start` e
 * `quiet_hours_end` armazenam a JANELA PERMITIDA DE ENVIO (default 7→22),
 * não a janela de silêncio. O nome herdado é confuso — leia como
 * "horário em que a Axia pode falar".
 */

/** Retorna true se o horário atual (BRT) está dentro da janela permitida de envio. */
export function isWithinAllowedWindow(
  prefs: Pick<LifecyclePreferences, 'quiet_hours_start' | 'quiet_hours_end'>,
  now: Date = new Date(),
): boolean {
  // BRT = UTC-3 fixo (Brasil aboliu DST em 2019)
  const brtHour = (now.getUTCHours() - 3 + 24) % 24
  const start = prefs.quiet_hours_start
  const end = prefs.quiet_hours_end
  if (start <= end) {
    return brtHour >= start && brtHour < end
  }
  // Janela cruza meia-noite (ex: 22 → 8)
  return brtHour >= start || brtHour < end
}

/** Retorna true se o horário atual está em quiet hours (fora da janela permitida). */
export function isInQuietHours(
  prefs: Pick<LifecyclePreferences, 'quiet_hours_start' | 'quiet_hours_end'>,
  now: Date = new Date(),
): boolean {
  return !isWithinAllowedWindow(prefs, now)
}

/** @deprecated Nome enganoso. Use `isWithinAllowedWindow` ou `isInQuietHours`. */
export const isInQuietWindow = isWithinAllowedWindow
