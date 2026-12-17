/**
 * policy.ts — fonte única da política de teto de push.
 *
 * O teto plano de 3/24h tratava um lembrete de conta e um push de aniversário
 * como a mesma coisa: o cron das 15h queimava as vagas e o momento afetivo era
 * descartado como `daily_cap`. A correção é classificar cada categoria em um
 * tier e contar vagas SEPARADAMENTE por tier.
 *
 * Regra: toda categoria usada em qualquer invoke('send-push') precisa existir
 * em PUSH_TIER (guard em policy_test.ts).
 */

export type PushTier = 'critical' | 'moment' | 'routine'

export const PUSH_TIER: Record<string, PushTier> = {
  // CRÍTICO — sem teto. Se não chegar, o usuário perde dinheiro ou acesso.
  system: 'critical',
  billing: 'critical',
  ai_credits: 'critical',
  // Compromisso agendado pela própria pessoa — nunca barrado por teto de rotina.
  agenda: 'critical',

  // MOMENTO — esporádico e afetivo (aniversário, meta batida, dívida quitada).
  // Fora do teto diário; tem teto próprio mensal.
  lifecycle: 'moment',

  // ROTINA — previsível e recorrente. Teto diário compartilhado.
  reminders: 'routine',
  weekly: 'routine',
  financial: 'routine',
  anon_reactivation: 'routine',
}

/** Teto diário (24h) das categorias de rotina, somadas. */
export const ROUTINE_DAILY_CAP = 3

/** Teto mensal das categorias de momento. */
export const MOMENT_MONTHLY_CAP = 4

export function tierOf(category: string): PushTier {
  // Categoria não declarada é tratada como rotina: na dúvida, respeita o teto
  // em vez de abrir uma porta silenciosa de spam.
  return PUSH_TIER[category] ?? 'routine'
}

export function categoriesInTier(tier: PushTier): string[] {
  return Object.keys(PUSH_TIER).filter((c) => PUSH_TIER[c] === tier)
}
