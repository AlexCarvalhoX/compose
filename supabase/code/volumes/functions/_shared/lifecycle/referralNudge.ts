/**
 * Regras puras de elegibilidade, cadência e ordenação do convite de indicação
 * (`referral_nudge`) no Axia Lovecycle.
 *
 * Mantidas puras aqui para o teste de contrato validar cada regra sem rede.
 */
import { resolveAccessState, type SubscriptionOrg } from '../subscriptionStatus.ts';

export const MAX_REFERRAL_NUDGES_PER_DAY = 25;
export const MAX_REFERRAL_NUDGES_PER_YEAR = 2;
export const REFERRAL_NUDGE_MIN_GAP_DAYS = 120;
export const REFERRAL_NUDGE_RECENCY_DAYS = 7;
export const REFERRAL_NUDGE_TRIAL_MIN_AGE_DAYS = 5;
export const REFERRAL_NUDGE_PAID_MIN_AGE_DAYS = 14;
export const REFERRAL_NUDGE_MIN_ENTRIES = 10;
/** Hábito é dia de uso, não volume: uma fatura enviada de uma vez não conta como rotina. */
export const REFERRAL_NUDGE_MIN_ACTIVE_DAYS = 3;

const DAY_MS = 86400_000;

export interface ReferralNudgeHistoryItem {
  created_at: string;
  sent_at?: string | null;
  status: string;
}

/**
 * Cadência por `lifecycle_events`: menos de 2 envios em 365 dias E último há >= 120 dias.
 * Não usa `claimNotice` (que conta a vida inteira).
 */
export function canSendReferralNudgeByCadence(
  history: ReferralNudgeHistoryItem[],
  now: Date = new Date(),
): { allowed: boolean; reason?: string } {
  const active = history.filter((h) => h.status === 'sent' || h.status === 'queued');
  if (!active.length) return { allowed: true };

  const nowMs = now.getTime();
  const yearAgoMs = nowMs - 365 * DAY_MS;
  const minGapMs = REFERRAL_NUDGE_MIN_GAP_DAYS * DAY_MS;

  const stamps = active
    .map((h) => new Date(h.sent_at || h.created_at).getTime())
    .filter((t) => Number.isFinite(t));

  const inLastYear = stamps.filter((t) => t >= yearAgoMs).length;
  if (inLastYear >= MAX_REFERRAL_NUDGES_PER_YEAR) {
    return { allowed: false, reason: 'annual_cap_reached' };
  }

  const mostRecent = Math.max(...stamps);
  if (nowMs - mostRecent < minGapMs) {
    return { allowed: false, reason: 'min_gap_120d' };
  }

  return { allowed: true };
}

export interface ReferralNudgeCandidateInput {
  userId: string;
  organizationId: string;
  org: SubscriptionOrg;
  isOwner: boolean;
  everPaid: boolean;
  profileCreatedAt: string;
  totalEntries: number;
  /** Dias distintos (Brasília) com lançamento. */
  activeDays?: number;
  lastEntryAt: string | null;
  recentCelebration: { kind: 'dream_realized' | 'debt_cleared'; factLabel: string } | null;
  history: ReferralNudgeHistoryItem[];
  referralCode: string | null;
  celebrationsEnabled: boolean;
}

export interface EvaluatedReferralCandidate {
  eligible: boolean;
  reason?: string;
  triggerKind?: 'celebration' | 'habit';
  engagementScore: number;
}

/**
 * Elegibilidade própria (não usa balde `active` de eligibility.ts porque lá `grace` passa).
 * Exige: dono, `resolveAccessState` em (`active`, `trial`, `lifetime`), opt-in ligado,
 * código de indicação existente, >= 1 lançamento nos últimos 7 dias, cadência OK,
 * e gatilho (conquista D+1 OU idade/lançamentos conforme teste vs pagante).
 */
export function evaluateReferralNudgeCandidate(
  c: ReferralNudgeCandidateInput,
  now: Date = new Date(),
): EvaluatedReferralCandidate {
  if (!c.isOwner) return { eligible: false, reason: 'not_owner', engagementScore: 0 };
  if (!c.celebrationsEnabled) return { eligible: false, reason: 'opt_out', engagementScore: 0 };
  if (!c.referralCode) return { eligible: false, reason: 'no_referral_code', engagementScore: 0 };

  const state = resolveAccessState(c.org, now);
  if (state !== 'active' && state !== 'trial' && state !== 'lifetime') {
    return { eligible: false, reason: `access_state_${state}`, engagementScore: 0 };
  }

  const cadence = canSendReferralNudgeByCadence(c.history, now);
  if (!cadence.allowed) {
    return { eligible: false, reason: cadence.reason, engagementScore: 0 };
  }

  // Sempre exige ter lançado algo nos últimos 7 dias
  if (!c.lastEntryAt) return { eligible: false, reason: 'no_recent_entry', engagementScore: 0 };
  const lastMs = new Date(c.lastEntryAt).getTime();
  if (!Number.isFinite(lastMs) || now.getTime() - lastMs > REFERRAL_NUDGE_RECENCY_DAYS * DAY_MS) {
    return { eligible: false, reason: 'stale_activity', engagementScore: 0 };
  }

  // Gatilho 1: D+1 após conquista (sonho realizado ou dívida quitada) — vale para todos
  if (c.recentCelebration) {
    return {
      eligible: true,
      triggerKind: 'celebration',
      engagementScore: 100_000 + c.totalEntries,
    };
  }

  // Gatilho 2: hábito (teste/cortesia >= 5d + >= 10 lançamentos; pagante >= 30d + >= 10 lançamentos)
  const ageDays = (now.getTime() - new Date(c.profileCreatedAt).getTime()) / DAY_MS;
  const minAge = c.everPaid ? REFERRAL_NUDGE_PAID_MIN_AGE_DAYS : REFERRAL_NUDGE_TRIAL_MIN_AGE_DAYS;
  if (ageDays < minAge) {
    return { eligible: false, reason: 'account_too_new', engagementScore: 0 };
  }
  if (c.totalEntries < REFERRAL_NUDGE_MIN_ENTRIES) {
    return { eligible: false, reason: 'too_few_entries', engagementScore: 0 };
  }
  if ((c.activeDays ?? 0) < REFERRAL_NUDGE_MIN_ACTIVE_DAYS) {
    return { eligible: false, reason: 'too_few_active_days', engagementScore: 0 };
  }

  return {
    eligible: true,
    triggerKind: 'habit',
    engagementScore: c.totalEntries,
  };
}

/**
 * Seleciona no máximo `cap` candidatos mais engajados e escalona `scheduled_for`
 * ao longo do dia (15 minutos entre cada envio).
 */
export function selectAndStaggerReferralNudges<T extends { engagementScore: number }>(
  candidates: T[],
  now: Date = new Date(),
  cap: number = MAX_REFERRAL_NUDGES_PER_DAY,
): Array<T & { scheduledFor: string }> {
  const sorted = [...candidates]
    .sort((a, b) => b.engagementScore - a.engagementScore)
    .slice(0, cap);
  const baseMs = now.getTime();
  return sorted.map((item, idx) => ({
    ...item,
    scheduledFor: new Date(baseMs + idx * 15 * 60_000).toISOString(),
  }));
}