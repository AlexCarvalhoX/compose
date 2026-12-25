/**
 * FONTE ÚNICA do ciclo de vida de assinatura.
 *
 * Espelho de backend em `supabase/functions/_shared/subscriptionStatus.ts`,
 * mantido em paridade pelo teste `src/test/subscriptionStatus.parity.test.ts`.
 *
 * PROIBIDO fora deste módulo:
 *   - `plan_key.startsWith('pf_')` ou qualquer prefixo de plano
 *   - comparar `trial_expires_at` cru com `new Date()`
 *   - somar intervalo em `now` para estender vencimento
 *
 * Vocabulário único: um plano pago se lê por chave canônica (grade V8),
 * o vencimento efetivo é Stripe `current_period_end` OU `trial_expires_at`,
 * e toda extensão de prazo usa `extendExpiry` (piso `max(now, atual)`).
 */
import { canonicalPlanKey } from './pricing.ts';

/** Chaves canônicas de plano pago (grade V8). */
export const PAID_PLAN_KEYS = [
  'pessoal',
  'pessoal_plus',
  'casal',
  'casal_plus',
  'empresarial',
  'empresarial_plus',
] as const;

/** Chaves antigas que ainda existem em orgs não migradas e continuam pagas. */
export const LEGACY_PAID_PLAN_KEYS = [
  'basico',
  'prata',
  'ouro',
  'diamante',
  'pj_essencial',
  'pj_profissional',
  'pj_premium',
] as const;

/** Estados possíveis de `organizations.plan_status` que NÃO são plano pago. */
export const NON_PLAN_STATUSES = [
  'trial',
  'expired_trial',
  'suspended',
  'canceled',
] as const;

/** Dias de carência antes da suspensão. Plano pago ganha respiro; trial não. */
export const GRACE_DAYS_PAID = 3;
export const GRACE_DAYS_TRIAL = 0;

/** Ano a partir do qual o vencimento é tratado como acesso vitalício. */
export const LIFETIME_YEAR = 2099;

export type AccessState =
  | 'lifetime'
  | 'trial'
  | 'active'
  | 'grace'
  | 'expired'
  | 'suspended'
  | 'canceled';

/** Meio de pagamento vigente da organização. Fonte única: coluna `payment_provider`. */
export type PaymentProvider = 'stripe' | 'pix' | 'apple' | 'google' | 'none';

/** Lojas do aparelho: a data de fim vem da Apple/Google e mora em `trial_expires_at`. */
export function isStoreProvider(p: PaymentProvider): p is 'apple' | 'google' {
  return p === 'apple' || p === 'google';
}

export interface SubscriptionOrg {
  plan_status?: string | null;
  trial_expires_at?: string | null;
  stripe_subscription_id?: string | null;
  stripe_current_period_end?: string | null;
  payment_provider?: string | null;
  promo_code?: string | null;
  /** Dias extras de prêmio de indicação (piso separado para não colidir com store-reconcile). */
  referral_bonus_until?: string | null;
}

/**
 * Quem cobra esta org hoje. Lê a coluna quando existe; só cai na inferência
 * legada (`stripe_subscription_id`) para linhas ainda sem backfill.
 */
export function resolvePaymentProvider(org: SubscriptionOrg): PaymentProvider {
  const declared = org.payment_provider;
  if (
    declared === 'stripe' || declared === 'pix' || declared === 'apple' ||
    declared === 'google' || declared === 'none'
  ) return declared;
  if (org.stripe_subscription_id) return 'stripe';
  if (org.trial_expires_at) return 'pix';
  return 'none';
}

/** É plano pago? Lê pela chave canônica — nunca por prefixo. */
export function isPaidPlan(planKey: string | null | undefined): boolean {
  if (!planKey) return false;
  const key = canonicalPlanKey(planKey);
  return (
    (PAID_PLAN_KEYS as readonly string[]).includes(key) ||
    (LEGACY_PAID_PLAN_KEYS as readonly string[]).includes(key)
  );
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Vencimento efetivo, sempre pelo provedor VIGENTE:
 *   - cartão  → `stripe_current_period_end` (fallback `trial_expires_at`);
 *   - PIX     → `trial_expires_at` (nunca o período antigo do cartão);
 *   - loja (Apple/Google) → `trial_expires_at`, gravado com a data da loja na
 *     compra, em cada aviso e na conferência diária (`store-reconcile`);
 *   - nenhum  → o que houver.
 * Sem isso, quem migra de cartão para PIX carrega um vencimento fantasma.
 */
export function effectiveExpiry(org: SubscriptionOrg): Date | null {
  const provider = resolvePaymentProvider(org);
  const primary = provider === 'pix' || isStoreProvider(provider)
    ? (toDate(org.trial_expires_at) ?? toDate(org.stripe_current_period_end))
    : (toDate(org.stripe_current_period_end) ?? toDate(org.trial_expires_at));
  const bonus = toDate(org.referral_bonus_until);
  if (!primary) return bonus;
  if (!bonus) return primary;
  return bonus.getTime() > primary.getTime() ? bonus : primary;
}

export function isLifetime(org: SubscriptionOrg): boolean {
  const expiry = effectiveExpiry(org);
  return expiry !== null && expiry.getUTCFullYear() >= LIFETIME_YEAR;
}

/** Dias inteiros até o vencimento (negativo = já venceu). `null` sem data. */
export function daysUntilExpiry(
  org: SubscriptionOrg,
  now: Date = new Date(),
): number | null {
  const expiry = effectiveExpiry(org);
  if (!expiry) return null;
  return Math.ceil((expiry.getTime() - now.getTime()) / 86400000);
}

/** Carência aplicável ao status atual. */
export function graceDaysFor(planStatus: string | null | undefined): number {
  return isPaidPlan(planStatus) ? GRACE_DAYS_PAID : GRACE_DAYS_TRIAL;
}

/** Fim da carência (vencimento + dias de carência). */
export function graceEndsAt(org: SubscriptionOrg): Date | null {
  const expiry = effectiveExpiry(org);
  if (!expiry) return null;
  const days = graceDaysFor(org.plan_status);
  return new Date(expiry.getTime() + days * 86400000);
}

/**
 * Estado de acesso da organização. Cascata mutuamente exclusiva.
 * `grace` = venceu mas ainda tem acesso; `expired` = venceu e perdeu acesso.
 */
export function resolveAccessState(
  org: SubscriptionOrg,
  now: Date = new Date(),
): AccessState {
  const status = org.plan_status ?? null;
  if (status === 'suspended') return 'suspended';
  if (status === 'canceled') return 'canceled';
  if (isLifetime(org)) return 'lifetime';

  const expiry = effectiveExpiry(org);
  const expired = expiry !== null && expiry.getTime() <= now.getTime();
  const paid = isPaidPlan(status);

  if (status === 'expired_trial') {
    return expiry !== null && !expired ? 'trial' : 'expired';
  }

  if (!expired) {
    if (paid || org.stripe_subscription_id) return 'active';
    if (status === 'trial') return 'trial';
    return expiry === null ? 'expired' : 'trial';
  }

  const graceEnd = graceEndsAt(org);
  if (graceEnd && graceEnd.getTime() > now.getTime()) return 'grace';
  return 'expired';
}

/** Tem acesso ao produto agora? (carência ainda dá acesso) */
export function hasAccess(org: SubscriptionOrg, now: Date = new Date()): boolean {
  const state = resolveAccessState(org, now);
  return state === 'lifetime' || state === 'active' || state === 'trial' || state === 'grace';
}

/**
 * Estende um vencimento com PISO em `now`: nunca encurta o que o usuário já
 * tem, nunca soma brinde em cima de brinde a partir de uma data futura quando
 * a regra é substituição. Use `mode: 'extend'` para renovação paga (parte do
 * maior entre agora e o vencimento atual) e `mode: 'floor'` para brinde/cupom
 * (o resultado é o MAIOR entre o vencimento atual e `now + duração`).
 */
export function extendExpiry(
  currentExpiry: string | Date | null | undefined,
  amount: number,
  unit: 'day' | 'month',
  mode: 'extend' | 'floor' = 'extend',
  now: Date = new Date(),
): Date {
  const current =
    currentExpiry instanceof Date ? currentExpiry : toDate(currentExpiry ?? null);

  const addTo = (base: Date): Date => {
    const d = new Date(base.getTime());
    if (unit === 'day') d.setDate(d.getDate() + amount);
    else d.setMonth(d.getMonth() + amount);
    return d;
  };

  if (mode === 'floor') {
    const fromNow = addTo(now);
    if (current && current.getTime() > fromNow.getTime()) return current;
    return fromNow;
  }

  const anchor = current && current.getTime() > now.getTime() ? current : now;
  return addTo(anchor);
}
