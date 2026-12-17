/**
 * Escada progressiva de indicações — motor único para Cartão (Stripe), PIX,
 * Apple App Store, Google Play e contas em teste/cortesia.
 *
 * Fluxo em dois passos (cada passo com UPDATE atômico condicionado ao estado anterior):
 *   1. Dia 0 (1º pagamento do indicado em stripe-webhook / mercadopago-webhook / validate-store-purchase):
 *      `pending` → `awaiting_clearance`, grava `paid_at` e `reward_due_at = +8 dias`.
 *   2. Dia 8 (`lifecycle-scheduler` via `releaseDueReferralRewards`):
 *      confere se o espaço do indicado segue ativo e sem reembolso/estorno;
 *      - se estornado/inativo → `refunded` (sem prêmio);
 *      - se ativo → `converted`, entrega o degrau da escada (`REFERRAL_LADDER`,
 *        janela móvel de 365 dias, máx. 3 indicados premiados) e enfileira
 *        o aviso `referral_converted`.
 */
import Stripe from 'https://esm.sh/stripe@18.5.0?target=deno';
import { fetchAllRows } from './fetchAllRows.ts';
import {
  REFERRAL_ANNUAL_WINDOW_DAYS,
  REFERRAL_CLEARANCE_DAYS,
  REFERRAL_UNITS_VALIDITY_DAYS,
  resolveReferralLadderStep,
  type ReferralLadderStep,
} from './offerCopy.ts';
import { orgEverPaid } from './orgEverPaid.ts';
import { canonicalPlanKey, planPriceCents } from './pricing.ts';
import { appleExtendSubscription, googleDeferSubscription } from './storeLookup.ts';
import { refreshStoreSubscription, STORE_SUB_COLUMNS, type StoreSubRow } from './storeNotifications.ts';
import {
  effectiveExpiry,
  extendExpiry,
  isPaidPlan,
  resolveAccessState,
  resolvePaymentProvider,
  type SubscriptionOrg,
} from './subscriptionStatus.ts';

const DAY_MS = 86400_000;

export interface ReferralOrgCandidate extends SubscriptionOrg {
  id: string;
  stripe_customer_id?: string | null;
  created_at?: string | null;
  expired_at?: string | null;
  plan_key_before_suspension?: string | null;
}

export interface ReferralRewardDeps {
  now?: () => Date;
  createStripeBalanceCredit?: (params: {
    customerId: string;
    amountCentsNegative: number;
    description: string;
    idempotencyKey: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  appleExtend?: (
    originalTransactionId: string,
    days: number,
    requestId: string,
  ) => Promise<{ ok: true; effectiveDate: string | null } | { ok: false; error: string }>;
  googleDefer?: (
    purchaseToken: string,
    productId: string,
    days: number,
  ) => Promise<{ ok: true; newExpiryTime: string | null } | { ok: false; error: string }>;
  refreshStoreSub?: (admin: any, sub: StoreSubRow) => Promise<string>;
}

async function defaultStripeBalanceCredit(params: {
  customerId: string;
  amountCentsNegative: number;
  description: string;
  idempotencyKey: string;
}): Promise<{ ok: boolean; error?: string }> {
  const key = Deno.env.get('STRIPE_SECRET_KEY');
  if (!key) return { ok: false, error: 'stripe_not_configured' };
  try {
    const stripe = new Stripe(key, { apiVersion: '2025-08-27.basil' });
    await stripe.customers.createBalanceTransaction(
      params.customerId,
      {
        amount: params.amountCentsNegative,
        currency: 'brl',
        description: params.description,
      },
      { idempotencyKey: params.idempotencyKey },
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Escolhe o espaço dono do indicador onde o prêmio deve cair:
 * sempre prioriza o espaço PAGO ativo do qual a pessoa é dona (não a tela aberta),
 * depois teste/cortesia ativo, depois qualquer espaço próprio.
 */
export function pickReferrerTargetOrg(
  orgs: ReferralOrgCandidate[],
  now: Date,
): ReferralOrgCandidate | null {
  if (!orgs.length) return null;
  const score = (o: ReferralOrgCandidate): number => {
    const state = resolveAccessState(o, now);
    const paid = isPaidPlan(o.plan_status);
    if (state === 'active' && paid) return 100;
    if (state === 'lifetime') return 90;
    if (state === 'trial') return 70;
    if (state === 'grace' && paid) return 60;
    if (paid) return 40;
    return 10;
  };
  return [...orgs].sort((a, b) => score(b) - score(a))[0] ?? null;
}

/**
 * Crédito financeiro mensal para Stripe (mensal ou anual):
 * SEMPRE múltiplo da mensalidade avulsa vigente — nunca porcentagem do ciclo anual.
 */
export function computeStripeReferralCreditCents(
  planStatus: string | null | undefined,
  months: number,
): number | null {
  if (!planStatus || months <= 0) return null;
  const canonical = canonicalPlanKey(planStatus);
  const monthlyCents = planPriceCents(canonical, 'monthly');
  if (!monthlyCents || monthlyCents <= 0) return null;
  return -(monthlyCents * months);
}

/** Encontra o usuário dono da organização recém-paga (para localizar o convite). */
async function resolveOrgOwnerUserId(supabase: any, orgId: string): Promise<string | null> {
  const { data: org } = await supabase
    .from('organizations')
    .select('created_by')
    .eq('id', orgId)
    .maybeSingle();
  if (org?.created_by) return String(org.created_by);

  const { data: member } = await supabase
    .from('organization_memberships')
    .select('user_id')
    .eq('organization_id', orgId)
    .in('role', ['owner', 'org_owner'])
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (member?.user_id) return String(member.user_id);

  const { data: prof } = await supabase
    .from('profiles')
    .select('user_id')
    .eq('organization_id', orgId)
    .limit(1)
    .maybeSingle();
  return prof?.user_id ? String(prof.user_id) : null;
}

/**
 * Passo 1 (Dia 0): chamado no primeiro pagamento do amigo indicado
 * (Stripe, Mercado Pago PIX ou loja Apple/Google).
 * Marca `pending` → `awaiting_clearance` com janela de 8 dias (CDC Art. 49).
 * Totalmente idempotente: segundo webhook no-op porque o status já mudou.
 */
export async function processReferralReward(
  supabase: any,
  orgId: string,
  now: Date = new Date(),
): Promise<void> {
  try {
    const referredUserId = await resolveOrgOwnerUserId(supabase, orgId);
    if (!referredUserId) return;

    const paidAtIso = now.toISOString();
    const dueAtIso = new Date(now.getTime() + REFERRAL_CLEARANCE_DAYS * DAY_MS).toISOString();

    const { data: claimed, error } = await supabase
      .from('referrals')
      .update({
        status: 'awaiting_clearance',
        paid_at: paidAtIso,
        reward_due_at: dueAtIso,
      })
      .eq('referred_user_id', referredUserId)
      .eq('status', 'pending')
      .select('id, referrer_user_id')
      .maybeSingle();

    if (error) {
      console.warn('[referral] awaiting_clearance update error', orgId, error.message);
      return;
    }
    if (!claimed?.id) {
      console.log(`[referral] no pending referral for user=${referredUserId} — skipping`);
      return;
    }
    console.log(`[referral] referral=${claimed.id} moved to awaiting_clearance due=${dueAtIso}`);
  } catch (e) {
    console.warn('[referral] processReferralReward failed', orgId, (e as Error).message);
  }
}

/** Carrega todos os espaços dos quais o usuário é dono. */
async function loadOwnedOrgs(supabase: any, userId: string): Promise<ReferralOrgCandidate[]> {
  const { data: memberships } = await supabase
    .from('organization_memberships')
    .select('organization_id')
    .eq('user_id', userId)
    .in('role', ['owner', 'org_owner']);

  const ids = new Set<string>(
    (memberships || []).map((m: any) => String(m.organization_id)).filter(Boolean),
  );

  const { data: created } = await supabase
    .from('organizations')
    .select('id')
    .eq('created_by', userId);
  for (const c of created || []) {
    if (c?.id) ids.add(String(c.id));
  }

  if (!ids.size) return [];

  const { data: orgs } = await supabase
    .from('organizations')
    .select(
      'id, plan_status, trial_expires_at, expired_at, plan_key_before_suspension, stripe_subscription_id, stripe_current_period_end, stripe_customer_id, payment_provider, referral_bonus_until, created_at',
    )
    .in('id', [...ids]);

  return (orgs || []) as ReferralOrgCandidate[];
}

/** Confere se o amigo indicado segue pagante ativo e sem estorno nos últimos 8 dias. */
async function isReferredStillPaidAndClean(
  supabase: any,
  referredUserId: string,
  paidAtIso: string | null,
  now: Date,
): Promise<boolean> {
  const orgs = await loadOwnedOrgs(supabase, referredUserId);
  const activePaidOrgs = orgs.filter((o) => {
    const st = resolveAccessState(o, now);
    return (st === 'active' || st === 'lifetime') && isPaidPlan(o.plan_status);
  });
  if (!activePaidOrgs.length) return false;

  const orgIds = activePaidOrgs.map((o) => o.id);
  const { data: refunded, error: refundErr } = await supabase
    .from('payment_history')
    .select('id')
    .in('organization_id', orgIds)
    .in('refund_status', ['refunded', 'chargeback', 'reversed'])
    .gte('created_at', paidAtIso ?? new Date(now.getTime() - 30 * DAY_MS).toISOString())
    .limit(1);

  if (refundErr) {
    console.warn('[referral] payment_history refund check failed (fail-closed):', refundErr.message);
    return false;
  }
  if (refunded && refunded.length > 0) return false;

  // Também confere store_subscriptions revogadas/expiradas para orgs de loja
  for (const o of activePaidOrgs) {
    const prov = resolvePaymentProvider(o);
    if (prov === 'apple' || prov === 'google') {
      const { data: sub } = await supabase
        .from('store_subscriptions')
        .select('status')
        .eq('organization_id', o.id)
        .eq('platform', prov)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (sub && sub.status !== 'active') return false;
    }
  }
  return true;
}

/** Credita unidades de prêmio no mesmo pool (`credit_addons`), idempotente por `payment_id`. */
async function grantReferralUnits(
  supabase: any,
  params: {
    organizationId: string;
    userId: string;
    referralId: string;
    units: number;
    now: Date;
  },
): Promise<boolean> {
  if (params.units <= 0) return true;
  const paymentId = `referral-${params.referralId}`;
  const expiresAt = new Date(
    params.now.getTime() + REFERRAL_UNITS_VALIDITY_DAYS * DAY_MS,
  ).toISOString();

  const { data: existing } = await supabase
    .from('credit_addons')
    .select('id')
    .eq('payment_id', paymentId)
    .maybeSingle();
  if (existing?.id) return true;

  const { error } = await supabase.from('credit_addons').insert({
    organization_id: params.organizationId,
    user_id: params.userId,
    credits_purchased: params.units,
    credits_remaining: params.units,
    amount_paid: 0,
    payment_id: paymentId,
    provider: 'referral',
    status: 'active',
    expires_at: expiresAt,
  });
  if (!error) return true;
  if (error.code === '23505' || /duplicate key/i.test(String(error.message ?? ''))) return true;
  console.warn('[referral] grantReferralUnits failed:', error.message);
  return false;
}

/** Aplica dias extras no campo separado `referral_bonus_until` (nunca sobrescrito por store-reconcile). */
async function grantReferralBonusDays(
  supabase: any,
  org: ReferralOrgCandidate,
  days: number,
  now: Date,
): Promise<string> {
  const currentFloor = effectiveExpiry(org);
  const nextBonus = extendExpiry(currentFloor, days, 'day', 'extend', now).toISOString();
  await supabase
    .from('organizations')
    .update({ referral_bonus_until: nextBonus })
    .eq('id', org.id);
  return nextBonus;
}

export async function deliverReferralMonths(
  supabase: any,
  org: ReferralOrgCandidate,
  referralId: string,
  step: ReferralLadderStep,
  now: Date,
  deps: ReferralRewardDeps,
): Promise<{ provider: string; appleFallback: boolean }> {
  if (step.months <= 0) {
    return { provider: 'units_only', appleFallback: false };
  }

  const provider = resolvePaymentProvider(org);

  // 1. Cartão (Stripe — mensal ou anual): crédito em R$ da mensalidade avulsa
  if (provider === 'stripe' && org.stripe_customer_id) {
    const creditCents = computeStripeReferralCreditCents(org.plan_status, step.months);
    if (creditCents && creditCents < 0) {
      const fn = deps.createStripeBalanceCredit ?? defaultStripeBalanceCredit;
      const res = await fn({
        customerId: org.stripe_customer_id,
        amountCentsNegative: creditCents,
        description: `Prêmio de indicação Axia (Nível ${step.level} — ${step.months} ${step.months === 1 ? 'mês' : 'meses'})`,
        idempotencyKey: `referral-reward-${referralId}`,
      });
      if (res.ok) return { provider: 'stripe', appleFallback: false };
      console.warn('[referral] stripe credit failed, falling back to bonus days:', res.error);
    }
    await grantReferralBonusDays(supabase, org, step.days, now);
    return { provider: 'stripe_fallback_bonus', appleFallback: false };
  }

  // 2. Apple App Store: estende via App Store Server API (30d ou 60d) e re-sincroniza via refreshStoreSubscription
  if (provider === 'apple') {
    const { data: sub } = await supabase
      .from('store_subscriptions')
      .select(STORE_SUB_COLUMNS)
      .eq('organization_id', org.id)
      .eq('platform', 'apple')
      .eq('status', 'active')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sub?.original_transaction_id) {
      const extendFn = deps.appleExtend ?? appleExtendSubscription;
      const ext = await extendFn(
        sub.original_transaction_id,
        step.days,
        `axia-ref-${referralId}`,
      );
      if (ext.ok) {
        const refreshFn = deps.refreshStoreSub ?? refreshStoreSubscription;
        await refreshFn(supabase, sub as StoreSubRow);
        return { provider: 'apple', appleFallback: false };
      }
      console.warn('[referral] apple extend refused, granting Axia bonus days:', ext.error);
    }
    await grantReferralBonusDays(supabase, org, step.days, now);
    return { provider: 'apple_fallback_bonus', appleFallback: true };
  }

  // 3. Google Play: adia cobrança via :defer e re-sincroniza via refreshStoreSubscription
  if (provider === 'google') {
    const { data: sub } = await supabase
      .from('store_subscriptions')
      .select(STORE_SUB_COLUMNS)
      .eq('organization_id', org.id)
      .eq('platform', 'google')
      .eq('status', 'active')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sub?.purchase_token) {
      const deferFn = deps.googleDefer ?? googleDeferSubscription;
      const def = await deferFn(sub.purchase_token, sub.product_id, step.days);
      if (def.ok) {
        const refreshFn = deps.refreshStoreSub ?? refreshStoreSubscription;
        await refreshFn(supabase, sub as StoreSubRow);
        return { provider: 'google', appleFallback: false };
      }
      console.warn('[referral] google defer refused, granting Axia bonus days:', def.error);
    }
    await grantReferralBonusDays(supabase, org, step.days, now);
    return { provider: 'google_fallback_bonus', appleFallback: true };
  }

  // 4. PIX, teste, cupom, cortesia ou espaço no Gratuito (sem assinatura de loja):
  // soma +30 ou +60 dias no vencimento (extendExpiry). Se o espaço estava em
  // expired_trial ou suspended por fim de teste, promove plan_status para 'trial'
  // e limpa expired_at para destravar o acesso ao WhatsApp na hora.
  const nextExpiry = extendExpiry(org.trial_expires_at, step.days, 'day', 'extend', now).toISOString();
  const updates: Record<string, unknown> = { trial_expires_at: nextExpiry };
  const statusLower = (org.plan_status ?? '').toLowerCase();
  if (statusLower === 'expired_trial' || !statusLower || statusLower === 'none') {
    updates.plan_status = 'trial';
    updates.expired_at = null;
  } else if (statusLower === 'suspended') {
    const prevPlan = org.plan_key_before_suspension;
    const hadPaid = prevPlan && isPaidPlan(prevPlan) && (await orgEverPaid(supabase, org.id)) === true;
    updates.plan_status = hadPaid ? canonicalPlanKey(prevPlan) : 'trial';
    updates.expired_at = null;
  }
  await supabase
    .from('organizations')
    .update(updates)
    .eq('id', org.id);
  return { provider: provider === 'pix' ? 'pix' : 'trial', appleFallback: false };
}

/**
 * Passo 2 (Dia 8+): executado diariamente pelo `lifecycle-scheduler` (sem cron novo).
 * Libera todos os prêmios cuja janela de 8 dias já venceu, respeitando estorno,
 * teto anual (3 amigos em 365 dias) e idempotência por UPDATE atômico.
 */
export async function releaseDueReferralRewards(
  supabase: any,
  deps: ReferralRewardDeps = {},
): Promise<{ checked: number; converted: number; refunded: number; thankYou: number; skipped: number }> {
  const now = deps.now ? deps.now() : new Date();
  const nowIso = now.toISOString();
  const stats = { checked: 0, converted: 0, refunded: 0, thankYou: 0, skipped: 0 };

  const { data: dueRows, error } = await fetchAllRows<any>(() =>
    supabase
      .from('referrals')
      .select('id, referrer_user_id, referred_user_id, paid_at, reward_due_at')
      .eq('status', 'awaiting_clearance')
      .lte('reward_due_at', nowIso)
      .order('reward_due_at', { ascending: true })
      .order('id', { ascending: true }),
  );
  if (error) {
    console.warn('[referral] fetch due referrals failed:', error.message);
    return stats;
  }

  const PHONE_GATE_CUTOFF_MS = Date.parse('2026-11-29T12:00:00Z');

  for (const row of dueRows) {
    stats.checked++;
    if (!row.referred_user_id || !row.referrer_user_id) {
      stats.skipped++;
      continue;
    }

    // Trava antifraude: impede autoindicação por telefone igual e exige telefone
    // verificado para indicadores novos que ainda nunca pagaram.
    const [{ data: referrerProf }, { data: referredProf }] = await Promise.all([
      supabase
        .from('profiles')
        .select('phone_normalized, phone_verified_at, created_at')
        .eq('user_id', row.referrer_user_id)
        .maybeSingle(),
      supabase
        .from('profiles')
        .select('phone_normalized')
        .eq('user_id', row.referred_user_id)
        .maybeSingle(),
    ]);
    const referrerPhone = (referrerProf?.phone_normalized || '').trim();
    const referredPhone = (referredProf?.phone_normalized || '').trim();
    if (referrerPhone && referredPhone && referrerPhone === referredPhone) {
      await supabase
        .from('referrals')
        .update({ status: 'refunded' })
        .eq('id', row.id)
        .eq('status', 'awaiting_clearance');
      stats.refunded++;
      continue;
    }

    const clean = await isReferredStillPaidAndClean(
      supabase,
      row.referred_user_id,
      row.paid_at ?? null,
      now,
    );

    if (!clean) {
      const { data: marked } = await supabase
        .from('referrals')
        .update({ status: 'refunded' })
        .eq('id', row.id)
        .eq('status', 'awaiting_clearance')
        .select('id')
        .maybeSingle();
      if (marked?.id) stats.refunded++;
      else stats.skipped++;
      continue;
    }

    const referrerOrgsCheck = await loadOwnedOrgs(supabase, row.referrer_user_id);
    const targetOrgCheck = pickReferrerTargetOrg(referrerOrgsCheck, now);
    const referrerCreatedMs = referrerProf?.created_at ? Date.parse(referrerProf.created_at) : 0;
    if (referrerCreatedMs >= PHONE_GATE_CUTOFF_MS && !referrerProf?.phone_verified_at) {
      const referrerEverPaid = targetOrgCheck ? (await orgEverPaid(supabase, targetOrgCheck.id)) === true : false;
      if (!referrerEverPaid) {
        // Mantém em awaiting_clearance até o indicador confirmar um WhatsApp único.
        stats.skipped++;
        continue;
      }
    }

    // Conta quantos indicados já foram premiados nos últimos 365 dias (fetchAllRows)
    const windowStartIso = new Date(
      now.getTime() - REFERRAL_ANNUAL_WINDOW_DAYS * DAY_MS,
    ).toISOString();
    const { data: recentConverted, error: cntErr } = await fetchAllRows<any>(() =>
      supabase
        .from('referrals')
        .select('id, reward_months, reward_units, reward_level')
        .eq('referrer_user_id', row.referrer_user_id)
        .eq('status', 'converted')
        .gte('converted_at', windowStartIso)
        .order('id', { ascending: true }),
    );
    if (cntErr) {
      console.warn('[referral] count recent converted failed:', cntErr.message);
      stats.skipped++;
      continue;
    }

    const rewardedRows = recentConverted.filter((r: any) => (r.reward_level ?? 0) > 0 || (r.reward_months ?? 0) > 0 || (r.reward_units ?? 0) > 0);
    const step = resolveReferralLadderStep(rewardedRows.length);

    // Posse atômica: só quem muda de awaiting_clearance → converted entrega o prêmio
    const { data: claimed, error: claimErr } = await supabase
      .from('referrals')
      .update({
        status: 'converted',
        converted_at: nowIso,
        reward_months: step ? step.months : 0,
        reward_units: step ? step.units : 0,
        reward_level: step ? step.level : null,
        reward_provider: step ? 'pending_delivery' : 'thank_you',
      })
      .eq('id', row.id)
      .eq('status', 'awaiting_clearance')
      .select('id')
      .maybeSingle();

    if (claimErr || !claimed?.id) {
      stats.skipped++;
      continue;
    }

    const referrerOrgs = await loadOwnedOrgs(supabase, row.referrer_user_id);
    const targetOrg = pickReferrerTargetOrg(referrerOrgs, now);

    let deliveredProvider = 'thank_you';
    let appleFallback = false;
    if (step && targetOrg) {
      await grantReferralUnits(supabase, {
        organizationId: targetOrg.id,
        userId: row.referrer_user_id,
        referralId: row.id,
        units: step.units,
        now,
      });
      const res = await deliverReferralMonths(supabase, targetOrg, row.id, step, now, deps);
      deliveredProvider = res.provider;
      appleFallback = res.appleFallback;
    }

    await supabase
      .from('referrals')
      .update({ reward_provider: deliveredProvider })
      .eq('id', row.id);

    const totalMonthsYear =
      rewardedRows.reduce((s: number, r: any) => s + Number(r.reward_months ?? 0), 0) +
      (step?.months ?? 0);
    const totalUnitsYear =
      rewardedRows.reduce((s: number, r: any) => s + Number(r.reward_units ?? 0), 0) +
      (step?.units ?? 0);
    const everPaid = targetOrg ? (await orgEverPaid(supabase, targetOrg.id)) === true : false;

    // Primeiro nome do amigo (se existir)
    const { data: refdProf } = await supabase
      .from('profiles')
      .select('full_name')
      .eq('user_id', row.referred_user_id)
      .maybeSingle();
    const referredFirstName = String(refdProf?.full_name ?? '').trim().split(/\s+/)[0] || null;

    await supabase.from('lifecycle_events').insert({
      user_id: row.referrer_user_id,
      organization_id: targetOrg?.id ?? null,
      moment_type: 'referral_converted',
      period_key: `ref-conv-${row.id}`,
      channel: 'orchestrated',
      status: 'queued',
      payload: {
        referral_id: row.id,
        level: step?.level ?? null,
        units: step?.units ?? 0,
        months: step?.months ?? 0,
        days: step?.days ?? 0,
        provider: deliveredProvider,
        apple_fallback: appleFallback,
        ever_paid: everPaid,
        referred_first_name: referredFirstName,
        total_months_year: totalMonthsYear,
        total_units_year: totalUnitsYear,
      },
    });

    if (step) stats.converted++;
    else stats.thankYou++;
  }

  return stats;
}
