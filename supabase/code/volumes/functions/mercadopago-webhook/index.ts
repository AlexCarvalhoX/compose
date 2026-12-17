import { sendAppEmail } from '../_shared/appEmail.ts'
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { safeEqual } from "../_shared/safeEqual.ts";
import {
  notifyRefundConfirmed,
  notifyAdmin,
  notifyRenewalConfirmed,
} from "../_shared/subscriptionNotify.ts";
import { scheduleOrgExpiration } from "../_shared/scheduleOrgExpiration.ts";
import { logPlanChange } from "../_shared/adminAuditLog.ts";
import { processReferralReward } from "../_shared/referralReward.ts";
import { enqueueFarewellImmediate } from "../_shared/enqueueFarewell.ts";
import { extendExpiry, isPaidPlan } from "../_shared/subscriptionStatus.ts";
import { claimPaymentEvent, settlePaymentEvent } from "../_shared/paymentEvents.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[MP-WEBHOOK] ${step}${d}`);
};

async function verifySignature(req: Request, body: string): Promise<boolean> {
  const secret = Deno.env.get("MERCADOPAGO_WEBHOOK_SECRET");
  if (!secret) {
    log("ERROR", "MERCADOPAGO_WEBHOOK_SECRET not set — rejecting webhook");
    return false;
  }

  const xSignature = req.headers.get("x-signature");
  const xRequestId = req.headers.get("x-request-id");

  if (!xSignature || !xRequestId) {
    log("Signature validation failed", "Missing x-signature or x-request-id headers");
    return false;
  }

  const parts: Record<string, string> = {};
  for (const part of xSignature.split(",")) {
    const [key, value] = part.split("=", 2);
    if (key && value) parts[key.trim()] = value.trim();
  }

  const ts = parts["ts"];
  const v1 = parts["v1"];

  if (!ts || !v1) {
    log("Signature validation failed", "Missing ts or v1 in x-signature");
    return false;
  }

  const url = new URL(req.url);
  const dataId = url.searchParams.get("data.id") || "";
  const manifest = `id:${dataId};request-id:${xRequestId};ts:${ts};`;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(manifest));
  const computedHash = Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (!safeEqual(computedHash, v1)) {
    log("Signature mismatch", { expected: v1, computed: computedHash });
    return false;
  }

  return true;
}

async function resolveOrgOwnerEmail(
  supabase: any,
  orgId: string
): Promise<string | null> {
  // Get the org creator or first profile member
  const { data: org } = await supabase
    .from("organizations")
    .select("created_by")
    .eq("id", orgId)
    .maybeSingle();

  const userId = org?.created_by;
  if (!userId) return null;

  const { data: authUser } = await supabase.auth.admin.getUserById(userId);
  return authUser?.user?.email || null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // Registro central do aviso: preenchido assim que sabemos qual evento é.
  let eventRowId: string | null = null;
  let eventClient: any = null;


  try {
    const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN");
    if (!mpToken) {
      log("ERROR", "Missing MERCADOPAGO_ACCESS_TOKEN");
      return new Response("OK", { status: 200 });
    }

    const bodyText = await req.text();

    const isValid = await verifySignature(req, bodyText);
    if (!isValid) {
      log("Rejected", "Invalid webhook signature");
      return new Response("Unauthorized", { status: 401 });
    }

    const body = JSON.parse(bodyText);
    log("Received", { type: body.type, action: body.action, id: body.data?.id });

    if (body.type !== "payment" || !body.data?.id) {
      return new Response("OK", { status: 200 });
    }

    const paymentId = String(body.data.id);

    const mpResponse = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${mpToken}` },
    });

    if (!mpResponse.ok) {
      log("Failed to fetch payment from MP", { status: mpResponse.status });
      return new Response("OK", { status: 200 });
    }

    const payment = await mpResponse.json();
    log("Payment status", { id: paymentId, status: payment.status, method: payment.payment_method_id });

    if (payment.payment_method_id !== "pix") {
      log("Not a PIX payment, skipping");
      return new Response("OK", { status: 200 });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { data: pixPayment, error: fetchError } = await supabase
      .from("pix_payments")
      .select("*")
      .eq("mercadopago_payment_id", paymentId)
      .maybeSingle();

    if (fetchError || !pixPayment) {
      log("PIX payment not found in DB", { paymentId, error: fetchError });
      return new Response("OK", { status: 200 });
    }

    let newStatus = pixPayment.status;
    const mpStatus = String(payment.status || "");
    const mpStatusDetail = String(payment.status_detail || "");
    const isRefund = mpStatus === "refunded" || mpStatusDetail.startsWith("refund");
    if (mpStatus === "approved") {
      newStatus = "approved";
    } else if (isRefund) {
      newStatus = "refunded";
    } else if (["cancelled", "rejected"].includes(mpStatus)) {
      newStatus = "cancelled";
    }


    // Portão de idempotência: o mesmo pagamento no mesmo estado só é
    // processado uma vez, mesmo com avisos simultâneos do Mercado Pago.
    eventClient = supabase;
    const claim = await claimPaymentEvent(supabase, {
      provider: "mercadopago",
      eventId: `${paymentId}:${mpStatus || "unknown"}`,
      eventType: `payment.${mpStatus || "unknown"}`,
      organizationId: pixPayment.organization_id ?? null,
      payload: { paymentId, mpStatus, mpStatusDetail },
    });
    if (!claim.fresh) {
      log("Duplicate notification ignored", { paymentId, mpStatus });
      return new Response("OK", { status: 200 });
    }
    eventRowId = claim.rowId;

    // Linha do tempo do pagamento (mesmo funil do Stripe). Best-effort.
    if (newStatus !== pixPayment.status && ["approved", "cancelled"].includes(newStatus)) {
      await supabase.from("funnel_events").insert({
        organization_id: pixPayment.organization_id ?? null,
        event_type: newStatus === "approved" ? "pix_paid" : "pix_expired",
        metadata: { payment_id: String(paymentId), mp_status: mpStatus, mp_status_detail: mpStatusDetail },
      }).then(() => {}, () => {});
    }

    if (newStatus === pixPayment.status) {
      log("No status change", { current: pixPayment.status });
      await settlePaymentEvent(supabase, eventRowId, "ignored", {
        failureReason: "no_status_change",
      });
      return new Response("OK", { status: 200 });
    }


    await supabase
      .from("pix_payments")
      .update({ status: newStatus })
      .eq("id", pixPayment.id);

    log("Updated pix_payment", { id: pixPayment.id, newStatus });

    // 1.3 — REFUND flow (MP dashboard-initiated refund).
    if (newStatus === "refunded") {
      const orgId = pixPayment.organization_id;
      const { data: refundedOrg } = await supabase
        .from("organizations")
        .select("plan_status")
        .eq("id", orgId)
        .maybeSingle();

      await supabase
        .from("organizations")
        .update({ plan_status: "suspended", trial_expires_at: null, payment_provider: "none" })
        .eq("id", orgId);

      await scheduleOrgExpiration(supabase, orgId, { source: "mp_refund" });

      // Mark payment_history as refunded
      try {
        await supabase
          .from("payment_history")
          .update({ refund_status: "refunded", refund_id: paymentId })
          .eq("organization_id", orgId)
          .eq("external_payment_id", paymentId);
      } catch (e) {
        log("payment_history refund mark failed (pix)", { error: (e as Error).message });
      }

      // Bloco 2.2 — enqueue farewell lifecycle (parity with subscription.deleted).
      await enqueueFarewellImmediate(supabase, orgId, `pix-refund-${paymentId}`);

      await notifyRefundConfirmed(supabase, {
        orgId,
        chargeId: paymentId,
        amount: pixPayment.amount || 0,
        planKey: pixPayment.plan_key,
        paymentMethod: "pix",
      });
      await logPlanChange(supabase, {
        orgId,
        previousStatus: refundedOrg?.plan_status ?? null,
        newStatus: "suspended",
        reasonPreset: "refund_pix",
        reasonNote: `mp_payment=${paymentId}`,
      });

      await settlePaymentEvent(supabase, eventRowId, "processed", {
        organizationId: orgId,
      });
      return new Response("OK", { status: 200 });
    }

    if (newStatus === "approved") {
      const addonType = (pixPayment as any).addon_type || "subscription";

      if (addonType === "subscription") {
        const planKey = pixPayment.plan_key;
        const orgId = pixPayment.organization_id;

        const now = new Date();
        const interval = pixPayment.billing_period === "annual" ? 12 : 1;

        const { data: currentOrg } = await supabase
          .from("organizations")
          .select("stripe_subscription_id, plan_status, trial_expires_at")
          .eq("id", orgId)
          .maybeSingle();

        // Renovação paga soma os dias que o usuário já pagou (mode 'extend').
        // Trial/cupom NÃO acumula em cima da compra: o ciclo começa agora.
        const wasPaid = isPaidPlan(currentOrg?.plan_status ?? null);
        const expiresAt = extendExpiry(
          wasPaid ? currentOrg?.trial_expires_at ?? null : null,
          interval,
          "month",
          "extend",
          now,
        );

        // 1.2 — if org has an ACTIVE Stripe subscription, cancel it via API so
        // the user isn't charged twice next cycle. Prorate=false to keep it
        // valid until the end of the current period; deletion webhook will fire
        // and hit our subscription.deleted handler.
        if (currentOrg?.stripe_subscription_id) {
          try {
            const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
            if (stripeKey) {
              const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" });
              const existing = await stripe.subscriptions.retrieve(currentOrg.stripe_subscription_id).catch(() => null);
              if (existing && ["active", "past_due", "trialing"].includes(existing.status)) {
                await stripe.subscriptions.update(currentOrg.stripe_subscription_id, {
                  cancel_at_period_end: true,
                  metadata: { ...(existing.metadata || {}), migrated_to_pix: "true" },
                });
                log("Scheduled Stripe cancel_at_period_end due to PIX migration", {
                  orgId,
                  stripeSubId: currentOrg.stripe_subscription_id,
                });
                await notifyAdmin(supabase, {
                  eventType: "cancelled",
                  orgId,
                  planKey: currentOrg.plan_status,
                  paymentMethod: "stripe",
                  reason: "migrated_to_pix",
                  idempotencyKey: `admin-migrate-stripe-to-pix-${paymentId}`,
                  extra: { stripe_subscription_id: currentOrg.stripe_subscription_id, pix_payment_id: paymentId },
                });
              }
            }
          } catch (e) {
            log("Failed to schedule Stripe cancel on PIX migration", { orgId, error: (e as Error).message });
          }
        }

        const orgUpdate: Record<string, any> = {
          plan_status: planKey,
          trial_expires_at: expiresAt.toISOString(),
          stripe_subscription_id: null,   // PIX becomes source of truth
          // Sem isso o vencimento antigo do cartão continuava mandando
          // em effectiveExpiry() e a org exibia data fantasma.
          stripe_current_period_end: null,
          payment_provider: "pix",
          expired_at: null,
          data_deletion_scheduled_at: null,
        };

        const { error: updateError } = await supabase
          .from("organizations")
          .update(orgUpdate)
          .eq("id", orgId);

        if (updateError) {
          log("Failed to update org", { orgId, error: updateError });
        } else {
          log("Plan activated", { orgId, planKey, expiresAt: expiresAt.toISOString() });
        }

        // Bloco 1.4 — detect renewal ONLY from prior approved PIX subscription
        // payments. Filtering by payment_method='pix' prevents a Stripe→PIX
        // migration's first PIX purchase from being misclassified as a renewal.
        const { count: priorPixPayments } = await supabase
          .from("payment_history")
          .select("id", { count: "exact", head: true })
          .eq("organization_id", orgId)
          .eq("payment_method", "pix")
          .eq("payment_type", "subscription")
          .neq("external_payment_id", paymentId);
        const isRenewal = (priorPixPayments ?? 0) > 0;

        await supabase.from("payment_history").upsert(
          {
            organization_id: orgId,
            user_id: (pixPayment as any).user_id || "00000000-0000-0000-0000-000000000000",
            payment_method: "pix",
            payment_type: "subscription",
            amount: pixPayment.amount || 0,
            external_payment_id: paymentId,
          },
          { onConflict: "external_payment_id,payment_type", ignoreDuplicates: true },
        );
        log("payment_history recorded (pix)", { orgId, amount: pixPayment.amount, isRenewal });

        if (planKey === "pf_casal") {
          await supabase.from("organizations").update({ type: "couple" }).eq("id", orgId);
        }

        // 2.2 — renewal recibo (2ª aprovação em diante) OR plan-confirmed (1ª).
        try {
          const ownerEmail = await resolveOrgOwnerEmail(supabase, orgId);
          if (isRenewal) {
            await notifyRenewalConfirmed(supabase, {
              orgId,
              planKey,
              amount: pixPayment.amount || 0,
              paymentMethod: "pix",
              billingPeriod: pixPayment.billing_period,
              externalId: paymentId,
            });
          } else if (ownerEmail) {
            await sendAppEmail({
                templateName: "plan-confirmed",
                recipientEmail: ownerEmail,
                idempotencyKey: `plan-confirmed-pix-${paymentId}`,
                templateData: { plan_key: planKey, payment_method: "pix" },
              });
          }
        } catch (e) {
          log("Failed to send confirmation email", { error: (e as Error).message });
        }

        // Admin notification: new vs renewed
        try {

          if (isRenewal) {
            await notifyAdmin(supabase, {
              eventType: "renewed",
              orgId,
              planKey,
              paymentMethod: "pix",
              amount: pixPayment.amount || 0,
              billingPeriod: pixPayment.billing_period,
              idempotencyKey: `admin-renewed-pix-${paymentId}`,
            });
          } else {
            // Nova assinatura PIX — porta única `notifyAdmin` → admin-subscription-event.
            await notifyAdmin(supabase, {
              eventType: "new_subscription",
              orgId,
              planKey,
              paymentMethod: "pix",
              amount: pixPayment.amount || 0,
              billingPeriod: pixPayment.billing_period,
              idempotencyKey: `admin-newsub-pix-${paymentId}`,
            });
          }

        } catch (e) {
          log("admin notification failed (pix)", { error: (e as Error).message });
        }

        // 2.3 — referral reward parity with Stripe.
        if (!isRenewal) {
          await processReferralReward(supabase, orgId);
        }

        // 3.2 — audit
        await logPlanChange(supabase, {
          orgId,
          previousStatus: currentOrg?.plan_status ?? null,
          newStatus: planKey,
          previousExpiresAt: currentOrg?.trial_expires_at ?? null,
          newExpiresAt: expiresAt.toISOString(),
          reasonPreset: isRenewal ? "pix_renewed" : (currentOrg?.stripe_subscription_id ? "migrated_to_pix" : "pix_new"),
          reasonNote: `mp_payment=${paymentId}`,
        });
      } else if (addonType === "addon_credits") {
        const orgId = pixPayment.organization_id;

        // Activate the pre-created credit_addon row
        const { error: addonErr } = await supabase
          .from("credit_addons")
          .update({ status: "active" })
          .eq("payment_id", paymentId)
          .eq("status", "pending");

        if (addonErr) {
          log("Failed to activate credit addon", { paymentId, error: addonErr });
        } else {
          log("Credit addon activated", { orgId, paymentId });
        }

        // Record in payment_history
        await supabase.from("payment_history").insert({
          organization_id: orgId,
          user_id: (pixPayment as any).user_id || "00000000-0000-0000-0000-000000000000",
          payment_method: "pix",
          payment_type: "addon_credits",
          amount: pixPayment.amount || 0,
          external_payment_id: paymentId,
        });
      } else if (addonType.startsWith("addon_retention_")) {
        const orgId = pixPayment.organization_id;
        const retentionMonths = addonType === "addon_retention_24" ? 24 : 36;

        // PIX is a one-time payment — addon is valid for 1 month from approval, then expires automatically
        const extendedUntil = new Date();
        extendedUntil.setMonth(extendedUntil.getMonth() + 1);

        const { data: currentSettings } = await supabase
          .from("storage_retention_settings")
          .select("*")
          .eq("organization_id", orgId)
          .maybeSingle();

        // If user already has extended_until in the future, stack the new month on top
        const existingUntil = (currentSettings as any)?.extended_until
          ? new Date((currentSettings as any).extended_until)
          : null;
        const finalUntil = existingUntil && existingUntil > new Date()
          ? new Date(existingUntil.setMonth(existingUntil.getMonth() + 1))
          : extendedUntil;

        if (currentSettings) {
          await supabase
            .from("storage_retention_settings")
            .update({
              retention_months: retentionMonths,
              extended_retention: true,
              extended_until: finalUntil.toISOString(),
            } as any)
            .eq("id", currentSettings.id);
        } else {
          await supabase
            .from("storage_retention_settings")
            .insert({
              organization_id: orgId,
              retention_months: retentionMonths,
              extended_retention: true,
              extended_until: finalUntil.toISOString(),
            } as any);
        }

        // Record in payment_history
        await supabase.from("payment_history").insert({
          organization_id: orgId,
          user_id: (pixPayment as any).user_id || "00000000-0000-0000-0000-000000000000",
          payment_method: "pix",
          payment_type: addonType,
          amount: pixPayment.amount || 0,
          external_payment_id: paymentId,
        });

        log("Retention addon activated via PIX", { orgId, retentionMonths, extendedUntil: finalUntil.toISOString() });
      }
    }

    await settlePaymentEvent(supabase, eventRowId, "processed");
    return new Response("OK", { status: 200 });
  } catch (err) {
    log("Unhandled error", { message: (err as Error).message });
    // Nunca devolvemos erro ao Mercado Pago: registramos o motivo e
    // respondemos 200, então não entramos em fila de reenvio.
    if (eventClient) {
      await settlePaymentEvent(eventClient, eventRowId, "failed", {
        failureReason: (err as Error).message,
      });
    }
    return new Response("OK", { status: 200 });
  }
});
