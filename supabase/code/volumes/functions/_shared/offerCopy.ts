/**
 * Espelho de `src/lib/offerCopy.ts` para WhatsApp e e-mail.
 * "grátis" só para o teste; "Gratuito" só como nome do plano; proibido prometer validade eterna.
 */
export const TRIAL_DAYS = 7;
export const REFERRAL_TRIAL_DAYS = 20;
export const REFERRAL_DISCOUNT_PCT = 20;
export const REFERRAL_CLEARANCE_DAYS = 8;
export const REFERRAL_ANNUAL_WINDOW_DAYS = 365;
export const REFERRAL_UNITS_VALIDITY_DAYS = 365;
export const REFERRAL_MAX_REWARDED_PER_YEAR = 3;

export interface ReferralLadderStep {
  readonly level: 1 | 2 | 3;
  readonly units: number;
  readonly months: number;
  readonly days: number;
}

export const REFERRAL_LADDER: readonly ReferralLadderStep[] = [
  { level: 1, units: 1000, months: 0, days: 0 },
  { level: 2, units: 1000, months: 1, days: 30 },
  { level: 3, units: 2000, months: 2, days: 60 },
] as const;

export const REFERRAL_TOTAL_MONTHS_YEAR = REFERRAL_LADDER.reduce((s, x) => s + x.months, 0);
export const REFERRAL_TOTAL_UNITS_YEAR = REFERRAL_LADDER.reduce((s, x) => s + x.units, 0);

export function resolveReferralLadderStep(rewardedInWindow: number): ReferralLadderStep | null {
  if (rewardedInWindow < 0 || rewardedInWindow >= REFERRAL_LADDER.length) return null;
  return REFERRAL_LADDER[rewardedInWindow] ?? null;
}

export const REFERRAL_LADDER_SUMMARY =
  '1º amigo: +1.000 unidades de IA (1 ano) · 2º amigo: 1 mês grátis + 1.000 unidades · 3º amigo: +2 meses grátis + 2.000 unidades (até 3 meses grátis e 4.000 unidades por ano).';

export const REFERRAL_LADDER_SUMMARY_IN_APP =
  '1º amigo: +1.000 unidades de IA (1 ano) · 2º amigo: 1 mês grátis + 1.000 unidades · 3º amigo: +2 meses grátis + 2.000 unidades. Seu amigo ganha 20 dias de teste.';

export const OFFER = {
  /** Convite curto no WhatsApp. */
  waInvite: `🎁 *${TRIAL_DAYS} dias com a Axia completa*, incluindo o WhatsApp. Sem cartão.`,
  waInviteCancel: `🎁 *${TRIAL_DAYS} dias com a Axia completa*, sem cartão. Cancela em 1 clique.`,
  waCta: `👉 *app-axia.com.br* — ${TRIAL_DAYS} dias com tudo, sem cartão.`,
  /** Instrução para o modelo (chat livre de quem não tem conta). */
  modelOffer: `o teste de ${TRIAL_DAYS} dias com a Axia completa (sem cupom, sem cartão)`,
  emailSubjectLast: `Último toque: ${TRIAL_DAYS} dias com a Axia completa, sem cartão`,
} as const;
