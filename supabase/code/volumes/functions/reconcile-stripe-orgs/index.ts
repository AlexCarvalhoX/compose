import { sendAppEmail } from '../_shared/appEmail.ts'
// Camada 3 de defesa: reconciliação proativa de assinaturas Stripe.
// Cron chama esta função a cada 15 min. Também aceita ?org_id=<uuid> para
// reconciliar uma org específica sob demanda (admin / suporte).
//
// PR-1 (2026-07-20): swap `esm.sh/stripe@18.5.0?target=deno` → `npm:stripe@18.5.0`.
// O import via esm.sh puxava um shim antigo que chama `Deno.core.runMicrotasks()`,
// removido do runtime Edge Functions em 2026-07. Isso quebrava TODA execução do
// cron com `UncaughtException` e era o principal contribuidor pros 525k rollbacks
// (transações abertas + FK inserts que nunca commitavam). `npm:` specifier é a
// forma oficial recomendada pela doc Lovable e roda nativo no Deno.
import Stripe from "npm:stripe@18.5.0";
import { createClient } from "npm:@supabase/supabase-js@2.95.3";
import { resolveLatestSubscriptionCharge } from "../_shared/stripeCharge.ts";
import { requireCronAuth } from "../_shared/cronAuth.ts";
import { readCheckoutTrail, type CheckoutTrail } from "../_shared/checkoutTrail.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[RECONCILE-STRIPE-ORGS] ${step}${d}`);
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

interface OrgRow {
  payment_provider?: string | null;
  id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  plan_status: string;
}

const ALERT_RECIPIENT = "alex.advcarvalho@gmail.com";

type AlertReason = "error" | "checkout_abandoned";

async function notifyReconcileFailure(
  supabase: any,
  org: { id: string; stripe_customer_id: string | null },
  reason: AlertReason,
  errorMessage: string | null,
  opts: { dedupHours?: number; trail?: CheckoutTrail } = {},
) {
  try {
    // Dedup window depends on reason:
    //   - error              → 6h (re-alert if a real failure persists)
    //   - checkout_abandoned → 30 days (informational; one alert is enough)
    const dedupHours =
      opts.dedupHours ?? (reason === "checkout_abandoned" ? 24 * 30 : 6);
    const errorType =
      reason === "checkout_abandoned"
        ? "stripe_reconcile_alert_abandoned"
        : "stripe_reconcile_alert_error";
    const since = new Date(Date.now() - dedupHours * 3600_000).toISOString();
    const { data: recent } = await supabase
      .from("error_logs")
      .select("id")
      .eq("organization_id", org.id)
      .eq("error_type", errorType)
      .gte("created_at", since)
      .limit(1)
      .maybeSingle();
    if (recent) {
      log("alert dedup skip", { org_id: org.id, reason, dedupHours });
      return;
    }


    // Resolve org name + owner (nome + email) for context
    const { data: orgRow } = await supabase
      .from("organizations")
      .select("name, subscription_source")
      .eq("id", org.id)
      .maybeSingle();

    // profiles NÃO tem coluna email — o email vive em auth.users.
    const { data: ownerProfile } = await supabase
      .from("profiles")
      .select("user_id, full_name")
      .eq("organization_id", org.id)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    const ownerUserId = (ownerProfile as { user_id?: string } | null)?.user_id;
    const ownerName =
      (ownerProfile as { full_name?: string } | null)?.full_name || undefined;

    let ownerEmail: string | undefined;
    if (ownerUserId) {
      try {
        const { data: authUser } = await supabase.auth.admin.getUserById(ownerUserId);
        ownerEmail = authUser?.user?.email || undefined;
      } catch (e) {
        log("owner email lookup failed", { org_id: org.id, err: (e as Error).message });
      }
    }

    const isInternal =
      (orgRow as { subscription_source?: string } | null)?.subscription_source === "admin_grant";

    const adminUrl = ownerEmail
      ? `https://app-axia.com.br/admin/organizacoes?search=${encodeURIComponent(ownerEmail)}`
      : `https://app-axia.com.br/admin/organizacoes`;

    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 10); // yyyymmddhh
    const idempotencyKey = `stripe-alert-${org.id}-${reason}-${stamp}`;

    const alertResult = await sendAppEmail({
          templateName: "stripe-reconcile-alert",
          recipientEmail: ALERT_RECIPIENT,
          idempotencyKey,
          templateData: {
            orgId: org.id,
            orgName: (orgRow as { name?: string } | null)?.name || null,
            ownerName,
            ownerEmail,
            isInternal,
            stripeCustomerId: org.stripe_customer_id,
            reason,
            errorMessage,
            adminUrl,
            trailSummary: opts.trail?.summary ?? null,
            trailVerdict: opts.trail?.verdict ?? null,
          },

        });
    const invokeErr = alertResult.sent ? null : (alertResult.reason === 'send_failed' ? alertResult.error : 'recipient_suppressed');
    if (invokeErr) {
      log("alert invoke failed", { org_id: org.id, err: invokeErr });
      return;
    }

    await supabase.from("error_logs").insert({
      organization_id: org.id,
      error_type: errorType,
      message: `Alert sent to ${ALERT_RECIPIENT} (reason=${reason})`,
      route: "reconcile-stripe-orgs",
    });
    log("alert sent", { org_id: org.id, reason });
  } catch (err) {
    log("alert error", { org_id: org.id, err: (err as Error).message });
  }
}



Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const unauthorized = await requireCronAuth(req, corsHeaders);
  if (unauthorized) return unauthorized;


  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
  if (!stripeKey) return json({ error: "Stripe not configured" }, 500);
  const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" });

  // Optional: single-org mode for admin / on-demand
  let targetOrgId: string | null = null;
  try {
    const url = new URL(req.url);
    targetOrgId = url.searchParams.get("org_id");
    if (!targetOrgId && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      if (typeof body?.org_id === "string") targetOrgId = body.org_id;
    }
  } catch (_) { /* noop */ }

  // Build candidate list
  let candidates: OrgRow[] = [];
  if (targetOrgId) {
    const { data, error } = await supabase
      .from("organizations")
      .select("id, stripe_customer_id, stripe_subscription_id, plan_status, payment_provider")
      .eq("id", targetOrgId)
      .maybeSingle();
    if (error) return json({ error: error.message }, 500);
    if (data) candidates = [data as OrgRow];
  } else {
    const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("organizations")
      .select("id, stripe_customer_id, stripe_subscription_id, plan_status, payment_provider")
      .not("stripe_customer_id", "is", null)
      .is("stripe_subscription_id", null)
      .in("plan_status", ["trial", "suspended"])
      .lt("updated_at", cutoff)
      .limit(100);
    if (error) return json({ error: error.message }, 500);
    candidates = (data || []) as OrgRow[];
  }

  log("scan", { count: candidates.length, targeted: !!targetOrgId });

  let reconciled = 0;
  let missed = 0;
  const details: Array<Record<string, unknown>> = [];

  for (const org of candidates) {
    if (!org.stripe_customer_id) continue;

    // Org que migrou para PIX não deve ser "reconciliada" de volta para o
    // cartão: só reportamos a divergência para auditoria.
    if ((org as any).payment_provider === "pix") {
      details.push({
        org_id: org.id,
        status: "provider_mismatch",
        message: "Org é cobrada por PIX; assinatura antiga no Stripe ignorada.",
      });
      continue;
    }

    try {
      // Buscar assinaturas em TODOS os status relevantes — não só "active".
      // Cobre trialing, past_due, incomplete, canceled, etc.
      const subs = await stripe.subscriptions.list({
        customer: org.stripe_customer_id,
        status: "all",
        limit: 10,
      });

      if (subs.data.length === 0) {
        missed++;
        details.push({
          org_id: org.id,
          status: "no_subscription_found",
          message: "Cliente Stripe existe, mas nunca teve assinatura criada.",
        });
        continue;
      }

      // Priorizar active > trialing > past_due > incomplete > o resto
      const priority: Record<string, number> = {
        active: 0, trialing: 1, past_due: 2, incomplete: 3,
        unpaid: 4, paused: 5, incomplete_expired: 6, canceled: 7,
      };
      const sorted = [...subs.data].sort(
        (a, b) => (priority[a.status] ?? 99) - (priority[b.status] ?? 99),
      );
      const sub = sorted[0];
      const stripeStatus = sub.status;

      // Status não-sincronizáveis: relatar com clareza, não tentar gravar.
      if (["incomplete", "incomplete_expired", "past_due", "unpaid"].includes(stripeStatus)) {
        missed++;
        details.push({
          org_id: org.id,
          status: "payment_pending",
          stripe_status: stripeStatus,
          sub_id: sub.id,
          message: "Pagamento ainda não foi confirmado pelo Stripe.",
        });
        continue;
      }

      if (["canceled", "paused"].includes(stripeStatus)) {
        missed++;
        details.push({
          org_id: org.id,
          status: "subscription_inactive",
          stripe_status: stripeStatus,
          sub_id: sub.id,
          message: `Assinatura mais recente está ${stripeStatus === "canceled" ? "cancelada" : "pausada"}.`,
        });
        continue;
      }

      // Apenas active/trialing prosseguem para sincronização.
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
        missed++;
        details.push({
          org_id: org.id,
          status: "unknown_price",
          price_id: priceId,
          sub_id: sub.id,
          message: "Plano Stripe não reconhecido na configuração da Axia.",
        });
        continue;
      }

      const updatePayload: Record<string, unknown> = {
        stripe_subscription_id: sub.id,
        plan_status: planKey,
      };
      if (planKey === "pf_casal") updatePayload.type = "couple";
      const periodEnd = sub.items?.data?.[0]?.current_period_end;
      if (periodEnd) updatePayload.trial_expires_at = new Date(periodEnd * 1000).toISOString();

      await supabase.from("organizations").update(updatePayload).eq("id", org.id);

      // Payment history (idempotent on external_payment_id)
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
          const { data: owner } = await supabase
            .from("profiles")
            .select("user_id")
            .eq("organization_id", org.id)
            .limit(1)
            .maybeSingle();
          await supabase.from("payment_history").insert({
            organization_id: org.id,
            user_id: owner?.user_id ?? "00000000-0000-0000-0000-000000000000",
            payment_method: "stripe",
            payment_type: "subscription",
            amount: resolved.amountPaidCents / 100,
            external_payment_id: externalId,
          });
        }
      } catch (chargeErr) {
        log("payment_history skipped", { org_id: org.id, err: (chargeErr as Error).message });
      }

      await supabase.from("error_logs").insert({
        organization_id: org.id,
        error_type: "stripe_reconciled",
        message: `Subscription ${sub.id} reconciled (plan=${planKey}, stripe_status=${stripeStatus}).`,
        route: "reconcile-stripe-orgs",
      });

      reconciled++;
      details.push({
        org_id: org.id,
        status: "reconciled",
        sub_id: sub.id,
        plan_key: planKey,
        stripe_status: stripeStatus,
        message: "Assinatura sincronizada com sucesso.",
      });
      log("reconciled", { org_id: org.id, sub_id: sub.id, plan_key: planKey, stripeStatus });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      missed++;
      details.push({ org_id: org.id, status: "error", message });
      await supabase.from("error_logs").insert({
        organization_id: org.id,
        error_type: "stripe_reconcile_failed",
        message,
        route: "reconcile-stripe-orgs",
      });
      log("error", { org_id: org.id, message });
      await notifyReconcileFailure(supabase, org, "error", message);
    }
  }

  // Cenário 2: customer Stripe sem assinatura há >96h (checkout abandonado).
  // 96h = depois que a régua de usuário (lifecycle: 6h/24h/72h) terminou
  // todas as 3 tentativas. Aí sim o alerta admin faz sentido (caso humano).
  if (!targetOrgId) {
    try {
      const limboCutoff = new Date(Date.now() - 96 * 60 * 60 * 1000).toISOString();
      // Contas internas nunca passaram por checkout: acesso concedido pelo admin
      // (subscription_source = 'admin_grant') ou trial "infinito" (> 1 ano).
      const internalTrialCutoff = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
      const { data: limboOrgs } = await supabase
        .from("organizations")
        .select("id, stripe_customer_id, subscription_source, trial_expires_at")
        .not("stripe_customer_id", "is", null)
        .neq("stripe_customer_id", "")
        .is("stripe_subscription_id", null)
        .eq("plan_status", "trial")
        .lt("updated_at", limboCutoff)
        .limit(50);
      const realCandidates = ((limboOrgs || []) as Array<{
        id: string;
        stripe_customer_id: string | null;
        subscription_source: string | null;
        trial_expires_at: string | null;
      }>).filter((o) => {
        if (o.subscription_source === "admin_grant") return false;
        if (o.trial_expires_at && o.trial_expires_at > internalTrialCutoff) return false;
        return true;
      });
      log("limbo scan", { found: (limboOrgs || []).length, alertable: realCandidates.length });
      for (const org of realCandidates) {
        const trail = org.stripe_customer_id ? await readCheckoutTrail(stripe, org.stripe_customer_id) : undefined;
        if (trail?.verdict === "paid") continue;
        await notifyReconcileFailure(supabase, org, "checkout_abandoned", null, { dedupHours: 24 * 30, trail });
      }

    } catch (err) {
      log("limbo scan error", { err: (err as Error).message });
    }
  }

  return json({ scanned: candidates.length, reconciled, missed, details });
});
