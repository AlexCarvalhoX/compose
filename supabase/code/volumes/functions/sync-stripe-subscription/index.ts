// Safety-net function: reconciles a Stripe subscription into the database when
// the webhook didn't deliver. Mirrors the writes that stripe-webhook does on
// `checkout.session.completed` so the user is never stuck in "limbo" after a
// successful card payment.
import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { resolveLatestSubscriptionCharge } from "../_shared/stripeCharge.ts";
import { notifyPlanConfirmed, notifyAdmin } from "../_shared/subscriptionNotify.ts";
import { logPlanChange } from "../_shared/adminAuditLog.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SYNC-STRIPE-SUB] ${step}${d}`);
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Missing authorization" }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false } },
    );

    const { data: userData, error: userErr } = await supabase.auth.getUser(
      authHeader.replace("Bearer ", ""),
    );
    if (userErr || !userData.user) {
      return json({ error: "Unauthorized" }, 401);
    }
    const user = userData.user;

    // Resolve org for this user
    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", user.id)
      .maybeSingle();

    const orgId = profile?.organization_id;
    if (!orgId) return json({ synced: false, reason: "no_organization" });

    const { data: org } = await supabase
      .from("organizations")
      .select("id, stripe_customer_id, stripe_subscription_id, plan_status")
      .eq("id", orgId)
      .maybeSingle();

    if (!org?.stripe_customer_id) {
      return json({ synced: false, reason: "no_stripe_customer" });
    }
    if (org.stripe_subscription_id) {
      return json({ synced: false, reason: "already_synced", plan: org.plan_status });
    }

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) return json({ error: "Stripe not configured" }, 500);

    const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" });

    // Procura em todos os status — diferencia "sem assinatura" de "pagamento pendente".
    const subs = await stripe.subscriptions.list({
      customer: org.stripe_customer_id,
      status: "all",
      limit: 10,
    });

    if (subs.data.length === 0) {
      log("no subscription found", { customer: org.stripe_customer_id });
      return json({ synced: false, reason: "no_subscription_found" });
    }

    const priority: Record<string, number> = {
      active: 0, trialing: 1, past_due: 2, incomplete: 3,
      unpaid: 4, paused: 5, incomplete_expired: 6, canceled: 7,
    };
    const sorted = [...subs.data].sort(
      (a, b) => (priority[a.status] ?? 99) - (priority[b.status] ?? 99),
    );
    const sub = sorted[0];
    const stripeStatus = sub.status;

    if (["incomplete", "incomplete_expired", "past_due", "unpaid"].includes(stripeStatus)) {
      log("payment pending", { stripeStatus, sub: sub.id });
      return json({ synced: false, reason: "payment_pending", stripe_status: stripeStatus });
    }
    if (["canceled", "paused"].includes(stripeStatus)) {
      log("subscription inactive", { stripeStatus, sub: sub.id });
      return json({ synced: false, reason: "subscription_inactive", stripe_status: stripeStatus });
    }

    const priceId = sub.items?.data?.[0]?.price?.id;

    let planKey: string | null = sub.metadata?.plan_key ?? null;
    if (priceId) {
      const { data: cfg } = await supabase
        .from("stripe_config")
        .select("plan_key")
        .eq("stripe_price_id", priceId)
        .maybeSingle();
      if (cfg?.plan_key) planKey = cfg.plan_key;
    }
    if (!planKey) {
      log("price not in stripe_config, not ours", { priceId });
      return json({ synced: false, reason: "unknown_price" });
    }

    // Mirror webhook update
    const updatePayload: Record<string, unknown> = {
      stripe_subscription_id: sub.id,
      plan_status: planKey,
    };
    if (planKey === "pf_casal") updatePayload.type = "couple";

    // Extend access until end of current paid period
    const periodEnd = sub.items?.data?.[0]?.current_period_end;
    if (periodEnd) {
      updatePayload.trial_expires_at = new Date(periodEnd * 1000).toISOString();
    }

    await supabase.from("organizations").update(updatePayload).eq("id", orgId);

    // Record into payment_history (idempotent on external_payment_id)
    try {
      const resolved = await resolveLatestSubscriptionCharge(stripe, sub.id);
      const externalId =
        resolved.chargeId ||
        resolved.paymentIntentId ||
        resolved.invoiceId ||
        sub.id;

      const { data: existing } = await supabase
        .from("payment_history")
        .select("id")
        .eq("external_payment_id", externalId)
        .maybeSingle();

      if (!existing) {
        await supabase.from("payment_history").insert({
          organization_id: orgId,
          user_id: user.id,
          payment_method: "stripe",
          payment_type: "subscription",
          amount: resolved.amountPaidCents / 100,
          external_payment_id: externalId,
        });
      }

      // Bloco 2.4 — reactivation notify + audit. When the org was previously
      // suspended/expired_trial and now Stripe has an active sub, treat this as
      // a real reactivation (user + admin get the recibo, log gets a line).
      const wasSuspended = ["suspended", "expired_trial", "past_due"].includes(
        String(org.plan_status || ""),
      );
      if (wasSuspended) {
        await notifyPlanConfirmed(supabase, {
          orgId,
          planKey,
          paymentMethod: "stripe",
          externalId,
        });
        await notifyAdmin(supabase, {
          eventType: "renewed",
          orgId,
          planKey,
          previousPlan: org.plan_status,
          paymentMethod: "stripe",
          reason: "reactivated_via_sync",
          idempotencyKey: `admin-reactivated-${sub.id}-${externalId}`,
        });
        await logPlanChange(supabase, {
          orgId,
          previousStatus: org.plan_status ?? null,
          newStatus: planKey,
          reasonPreset: "stripe_reactivated",
          reasonNote: `subscription=${sub.id}`,
        });
      }
    } catch (chargeErr) {
      log("payment_history / reactivation notify failed", { error: (chargeErr as Error).message });
    }

    log("synced ok", { orgId, planKey, subscription: sub.id });
    return json({ synced: true, plan: planKey, subscription_id: sub.id });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[SYNC-STRIPE-SUB] ERROR", message);
    return json({ error: message }, 500);
  }
});
