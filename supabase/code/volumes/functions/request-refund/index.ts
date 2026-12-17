import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { resolveLatestSubscriptionCharge } from "../_shared/stripeCharge.ts";
import { notifyRefundConfirmed } from "../_shared/subscriptionNotify.ts";
import { scheduleOrgExpiration } from "../_shared/scheduleOrgExpiration.ts";
import { logPlanChange } from "../_shared/adminAuditLog.ts";
import { enqueueFarewellImmediate } from "../_shared/enqueueFarewell.ts";
import { BILLING_OWNER_ONLY_MESSAGE, isOrgBillingOwner } from "../_shared/orgBillingOwner.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: any) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[REQUEST-REFUND] ${step}${d}`);
};

const REFUND_WINDOW_DAYS = 7;

const jsonRes = (body: Record<string, any>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return jsonRes({ error: "Não autorizado" }, 401);
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) {
      return jsonRes({ error: "Usuário não autenticado" }, 401);
    }
    const userId = userData.user.id;
    log("User authenticated", { userId });

    // Get user's org
    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", userId)
      .maybeSingle();

    if (!profile?.organization_id) {
      return jsonRes({ error: "Organização não encontrada" }, 400);
    }
    const orgId = profile.organization_id;

    const isOwner = await isOrgBillingOwner(supabase, userId, orgId);
    if (!isOwner) {
      return jsonRes({
        error: "forbidden_not_owner",
        message: BILLING_OWNER_ONLY_MESSAGE,
      }, 403);
    }

    // Parse optional reason
    let reason = "Garantia de 7 dias";
    try {
      const body = await req.json();
      if (body?.reason) reason = body.reason;
    } catch (_) {}

    // ========== UNIFIED VALIDATION via payment_history ==========

    // 1. Fetch ALL subscription payments for this org
    const { data: payments } = await supabase
      .from("payment_history")
      .select("*")
      .eq("organization_id", orgId)
      .eq("payment_type", "subscription")
      .order("paid_at", { ascending: true });

    if (!payments || payments.length === 0) {
      return jsonRes({ error: "Nenhuma cobrança encontrada para reembolso." }, 400);
    }

    // 2. Check if any payment was already refunded
    const alreadyRefunded = payments.some((p: any) => p.refund_status === "refunded");
    if (alreadyRefunded) {
      return jsonRes({
        error: "already_used",
        message: "A garantia de reembolso de 7 dias já foi utilizada nesta conta. Para casos excepcionais, fale com o suporte.",
      }, 400);
    }

    // 3. Check 7-day window from FIRST payment
    const firstPayment = payments[0];
    const firstPaidAt = new Date(firstPayment.paid_at);
    const now = new Date();
    const daysSinceFirst = (now.getTime() - firstPaidAt.getTime()) / (1000 * 60 * 60 * 24);

    log("Refund window check", { firstPaidAt: firstPayment.paid_at, daysSinceFirst });

    if (daysSinceFirst > REFUND_WINDOW_DAYS) {
      return jsonRes({
        error: "window_expired",
        message: `O prazo de ${REFUND_WINDOW_DAYS} dias para reembolso automático já passou. Fale com o suporte se precisar de revisão manual.`,
      }, 400);
    }

    // 4. Check existing refund_requests
    const { data: existingRefund } = await supabase
      .from("refund_requests")
      .select("id, status")
      .eq("organization_id", orgId)
      .in("status", ["requested", "completed"])
      .maybeSingle();

    if (existingRefund) {
      return jsonRes({
        error: "already_requested",
        message: "Já existe uma solicitação de reembolso para esta conta. Acompanhe pelo suporte.",
      }, 400);
    }

    // 5. Process refund on the MOST RECENT payment
    const lastPayment = payments[payments.length - 1];
    const paymentMethod = lastPayment.payment_method;

    log("Processing refund", { method: paymentMethod, externalId: lastPayment.external_payment_id, amount: lastPayment.amount });

    if (paymentMethod === "stripe") {
      // === STRIPE REFUND ===
      const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
        apiVersion: "2025-04-30.basil",
      });

      const { data: org } = await supabase
        .from("organizations")
        .select("stripe_subscription_id")
        .eq("id", orgId)
        .maybeSingle();

      // Robustly resolve the refundable charge id.
      // 1) If external_payment_id is already a charge (ch_), use it.
      // 2) If it's a payment_intent (pi_), expand to latest_charge.
      // 3) If it's a subscription (sub_) or invoice (in_), or anything else,
      //    re-resolve via the latest invoice + payment_intent chain.
      let chargeId: string | null = null;
      let paymentIntentId: string | null = null;
      const ext = lastPayment.external_payment_id as string | null;

      if (ext?.startsWith("ch_")) {
        chargeId = ext;
      } else if (ext?.startsWith("pi_")) {
        paymentIntentId = ext;
      }

      if (!chargeId && paymentIntentId) {
        try {
          const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
            expand: ["latest_charge"],
          });
          const lc = (pi as any).latest_charge;
          if (typeof lc === "string") chargeId = lc;
          else if (lc?.id) chargeId = lc.id;
        } catch (err) {
          log("PI retrieve failed", { err: (err as Error).message });
        }
      }

      if (!chargeId && org?.stripe_subscription_id) {
        const resolved = await resolveLatestSubscriptionCharge(stripe, org.stripe_subscription_id);
        chargeId = resolved.chargeId;
        if (!paymentIntentId) paymentIntentId = resolved.paymentIntentId;
        log("[REFUND][resolve_charge]", {
          chargeId,
          paymentIntentId,
          invoiceId: resolved.invoiceId,
        });
      }

      if (!chargeId && !paymentIntentId) {
        log("[REFUND][charge_not_found]", { ext, subId: org?.stripe_subscription_id });
        return jsonRes({
          error: "charge_not_found",
          message:
            "Não localizamos a cobrança no Stripe para estornar. Entre em contato com o suporte.",
        }, 400);
      }

      // Insert refund request BEFORE calling Stripe (so we have an audit row).
      const { data: refundRow } = await supabase
        .from("refund_requests")
        .insert({
          organization_id: orgId,
          user_id: userId,
          stripe_subscription_id: org?.stripe_subscription_id,
          amount: lastPayment.amount,
          status: "requested",
          reason,
        })
        .select("id")
        .single();

      let refund: Stripe.Refund;
      try {
        const params: Stripe.RefundCreateParams = chargeId
          ? { charge: chargeId, reason: "requested_by_customer" }
          : { payment_intent: paymentIntentId!, reason: "requested_by_customer" };
        refund = await stripe.refunds.create(params, {
          idempotencyKey: `refund_${orgId}`,
        });
      } catch (err: any) {
        const code = err?.code || err?.raw?.code;
        const stripeMsg = err?.raw?.message || err?.message || "Erro Stripe";
        log("[REFUND][stripe_error]", { code, stripeMsg });

        await supabase
          .from("refund_requests")
          .update({ status: "failed", reason: `${reason} | stripe:${code || "unknown"}` })
          .eq("id", refundRow?.id);

        const friendly =
          code === "charge_already_refunded"
            ? "Esta cobrança já foi estornada anteriormente."
            : code === "charge_disputed"
            ? "Esta cobrança está em disputa e não pode ser estornada por aqui."
            : "Não foi possível processar o estorno no Stripe. Entre em contato com o suporte.";

        return jsonRes({ error: "stripe_refund_failed", message: friendly }, 400);
      }

      log("[REFUND][success]", { refundId: refund.id, amount: lastPayment.amount });

      await supabase
        .from("refund_requests")
        .update({ stripe_refund_id: refund.id, status: "completed" })
        .eq("id", refundRow?.id);

      if (org?.stripe_subscription_id) {
        try {
          await stripe.subscriptions.cancel(org.stripe_subscription_id);
        } catch (err) {
          log("subscription cancel failed (non-fatal)", { err: (err as Error).message });
        }
      }

      // Mark ALL payments as refunded
      await supabase
        .from("payment_history")
        .update({ refund_status: "refunded", refund_id: refund.id })
        .eq("organization_id", orgId)
        .eq("payment_type", "subscription");

      // Suspend org
      await supabase
        .from("organizations")
        .update({ plan_status: "suspended", stripe_subscription_id: null })
        .eq("id", orgId);

      // In-line lifecycle closure (webhook `charge.refunded` also fires; helpers
      // are idempotent so double execution is safe).
      await scheduleOrgExpiration(supabase, orgId, { source: "request_refund_stripe" });
      await enqueueFarewellImmediate(supabase, orgId, `stripe-refund-user-${refund.id}`);
      await notifyRefundConfirmed(supabase, {
        orgId,
        chargeId: refund.id,
        amount: lastPayment.amount,
        planKey: (lastPayment as any).plan_key || null,
        paymentMethod: "stripe",
      });
      await logPlanChange(supabase, {
        orgId,
        previousStatus: null,
        newStatus: "suspended",
        reasonPreset: "refund_stripe_user",
        reasonNote: `refund=${refund.id} charge=${chargeId ?? "(pi)"}`,
      });

      return jsonRes({
        success: true,
        message: "Reembolso processado com sucesso. Sua assinatura foi cancelada.",
        refund_id: refund.id,
        amount: lastPayment.amount,
      });
    } else {
      // === PIX REFUND ===
      const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN");
      if (!mpToken) {
        return jsonRes({ error: "Configuração de pagamento PIX indisponível. Entre em contato com o suporte." }, 500);
      }

      const mpPaymentId = lastPayment.external_payment_id;
      if (!mpPaymentId) {
        return jsonRes({ error: "Nenhuma cobrança encontrada para reembolso." }, 400);
      }

      await supabase.from("refund_requests").insert({
        organization_id: orgId,
        user_id: userId,
        amount: lastPayment.amount,
        status: "requested",
        reason,
      });

      const mpRefundRes = await fetch(
        `https://api.mercadopago.com/v1/payments/${mpPaymentId}/refunds`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${mpToken}`,
            "Content-Type": "application/json",
          },
        }
      );

      if (!mpRefundRes.ok) {
        const mpError = await mpRefundRes.text();
        log("MP refund failed", { status: mpRefundRes.status, error: mpError });
        await supabase
          .from("refund_requests")
          .update({ status: "failed" })
          .eq("organization_id", orgId)
          .eq("status", "requested");
        return jsonRes({ error: "Erro ao processar reembolso PIX. Entre em contato com o suporte." }, 500);
      }

      const mpRefund = await mpRefundRes.json();
      log("PIX refund created", { refundId: mpRefund.id });

      await supabase
        .from("refund_requests")
        .update({ status: "completed" })
        .eq("organization_id", orgId)
        .eq("status", "requested");

      // Update pix_payment status
      await supabase
        .from("pix_payments")
        .update({ status: "refunded" })
        .eq("mercadopago_payment_id", mpPaymentId);

      // Mark ALL payments as refunded
      await supabase
        .from("payment_history")
        .update({ refund_status: "refunded", refund_id: String(mpRefund.id) })
        .eq("organization_id", orgId)
        .eq("payment_type", "subscription");

      // Suspend org
      await supabase
        .from("organizations")
        .update({ plan_status: "suspended" })
        .eq("id", orgId);

      // In-line lifecycle closure (MP webhook `refunded` topic also fires; helpers
      // are idempotent).
      await scheduleOrgExpiration(supabase, orgId, { source: "request_refund_pix" });
      await enqueueFarewellImmediate(supabase, orgId, `pix-refund-user-${mpRefund.id}`);
      await notifyRefundConfirmed(supabase, {
        orgId,
        chargeId: String(mpRefund.id),
        amount: lastPayment.amount,
        planKey: (lastPayment as any).plan_key || null,
        paymentMethod: "pix",
      });
      await logPlanChange(supabase, {
        orgId,
        previousStatus: null,
        newStatus: "suspended",
        reasonPreset: "refund_pix_user",
        reasonNote: `mp_refund=${mpRefund.id} mp_payment=${mpPaymentId}`,
      });

      return jsonRes({
        success: true,
        message: "Reembolso PIX processado com sucesso. Sua assinatura foi cancelada.",
        refund_id: mpRefund.id,
        amount: lastPayment.amount,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("ERROR", { message });
    return jsonRes({ error: message || "Erro ao processar reembolso" }, 500);
  }
});
