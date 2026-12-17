import { sendAppEmail } from '../_shared/appEmail.ts'
import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { resolveLatestSubscriptionCharge } from "../_shared/stripeCharge.ts";
import { notifyRefundConfirmed } from "../_shared/subscriptionNotify.ts";
import { scheduleOrgExpiration } from "../_shared/scheduleOrgExpiration.ts";
import { logPlanChange } from "../_shared/adminAuditLog.ts";
import { enqueueFarewellImmediate } from "../_shared/enqueueFarewell.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: any) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[ADMIN-MANUAL-REFUND] ${step}${d}`);
};

const json = (body: Record<string, any>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const ALERT_RECIPIENT = "alex.advcarvalho@gmail.com";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Não autorizado" }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !user) return json({ error: "Usuário não autenticado" }, 401);

    // Verify sys_admin
    const { data: roleRow } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .eq("role", "sys_admin")
      .maybeSingle();
    if (!roleRow) return json({ error: "Acesso negado" }, 403);

    const body = await req.json().catch(() => ({}));
    const {
      organization_id,
      payment_history_id,
      refund_request_id,
      amount: requestedAmount,
      reason,
    } = body as {
      organization_id?: string;
      payment_history_id?: string;
      refund_request_id?: string;
      amount?: number | null;
      reason?: string;
    };

    if (!reason || reason.trim().length < 3) {
      return json({ error: "Motivo do estorno é obrigatório (mín. 3 caracteres)." }, 400);
    }
    if (!organization_id && !refund_request_id) {
      return json({ error: "Informe organization_id ou refund_request_id." }, 400);
    }

    // Resolve org from refund_request if needed
    let orgId = organization_id;
    let existingRefundId: string | null = refund_request_id ?? null;
    if (!orgId && refund_request_id) {
      const { data: rr } = await supabase
        .from("refund_requests")
        .select("organization_id")
        .eq("id", refund_request_id)
        .maybeSingle();
      if (!rr) return json({ error: "Solicitação de reembolso não encontrada." }, 404);
      orgId = rr.organization_id;
    }

    // Resolve payment
    let payment: any = null;
    if (payment_history_id) {
      const { data } = await supabase
        .from("payment_history")
        .select("*")
        .eq("id", payment_history_id)
        .maybeSingle();
      payment = data;
    } else {
      const { data } = await supabase
        .from("payment_history")
        .select("*")
        .eq("organization_id", orgId!)
        .eq("payment_type", "subscription")
        .order("paid_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      payment = data;
    }

    if (!payment) return json({ error: "Cobrança não localizada para esta organização." }, 404);
    if (payment.organization_id !== orgId) return json({ error: "Cobrança não pertence à organização informada." }, 400);

    const totalCents = Math.round(Number(payment.amount) * 100);
    const refundCents = requestedAmount && requestedAmount > 0
      ? Math.min(Math.round(Number(requestedAmount) * 100), totalCents)
      : totalCents;
    const isFullRefund = refundCents >= totalCents;

    log("Resolved payment", {
      orgId,
      paymentId: payment.id,
      method: payment.payment_method,
      external: payment.external_payment_id,
      refundCents,
      isFullRefund,
    });

    // Create or reuse refund_request row
    let refundRowId = existingRefundId;
    if (!refundRowId) {
      const { data: inserted, error: insErr } = await supabase
        .from("refund_requests")
        .insert({
          organization_id: orgId,
          user_id: user.id,
          stripe_subscription_id: null,
          amount: refundCents / 100,
          status: "requested",
          reason: `manual_admin: ${reason}`,
        })
        .select("id")
        .single();
      if (insErr) return json({ error: `Falha ao registrar solicitação: ${insErr.message}` }, 500);
      refundRowId = inserted.id;
    } else {
      await supabase
        .from("refund_requests")
        .update({ status: "requested", reason: `manual_admin: ${reason}`, amount: refundCents / 100 })
        .eq("id", refundRowId);
    }

    let externalRefundId: string | null = null;

    try {
      if (payment.payment_method === "stripe") {
        const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
          apiVersion: "2025-04-30.basil",
        });

        let chargeId: string | null = null;
        let paymentIntentId: string | null = null;
        const ext = payment.external_payment_id as string | null;
        if (ext?.startsWith("ch_")) chargeId = ext;
        else if (ext?.startsWith("pi_")) paymentIntentId = ext;

        if (!chargeId && paymentIntentId) {
          try {
            const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
            const lc = (pi as any).latest_charge;
            if (typeof lc === "string") chargeId = lc;
            else if (lc?.id) chargeId = lc.id;
          } catch (_) { /* fall through */ }
        }

        if (!chargeId && !paymentIntentId) {
          const { data: org } = await supabase
            .from("organizations")
            .select("stripe_subscription_id")
            .eq("id", orgId!)
            .maybeSingle();
          if (org?.stripe_subscription_id) {
            const resolved = await resolveLatestSubscriptionCharge(stripe, org.stripe_subscription_id);
            chargeId = resolved.chargeId;
            paymentIntentId = resolved.paymentIntentId;
          }
        }

        if (!chargeId && !paymentIntentId) {
          throw new Error("Não localizamos a cobrança Stripe para estornar.");
        }

        const params: Stripe.RefundCreateParams = chargeId
          ? { charge: chargeId, amount: refundCents, reason: "requested_by_customer" }
          : { payment_intent: paymentIntentId!, amount: refundCents, reason: "requested_by_customer" };

        const refund = await stripe.refunds.create(params, {
          idempotencyKey: `admin_refund_${refundRowId}`,
        });
        externalRefundId = refund.id;

        if (isFullRefund) {
          const { data: org } = await supabase
            .from("organizations")
            .select("stripe_subscription_id")
            .eq("id", orgId!)
            .maybeSingle();
          if (org?.stripe_subscription_id) {
            try { await stripe.subscriptions.cancel(org.stripe_subscription_id); }
            catch (e) { log("subscription.cancel non-fatal", { e: (e as Error).message }); }
          }
        }
      } else {
        // PIX via Mercado Pago
        const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN");
        if (!mpToken) throw new Error("MERCADOPAGO_ACCESS_TOKEN não configurado.");
        const mpId = payment.external_payment_id;
        if (!mpId) throw new Error("Cobrança PIX sem external_payment_id.");

        const bodyMp = isFullRefund ? {} : { amount: refundCents / 100 };
        const res = await fetch(
          `https://api.mercadopago.com/v1/payments/${mpId}/refunds`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${mpToken}`, "Content-Type": "application/json" },
            body: JSON.stringify(bodyMp),
          },
        );
        if (!res.ok) {
          const txt = await res.text();
          throw new Error(`Mercado Pago refund falhou: ${res.status} ${txt}`);
        }
        const j = await res.json();
        externalRefundId = String(j.id);

        if (isFullRefund) {
          await supabase
            .from("pix_payments")
            .update({ status: "refunded" })
            .eq("mercadopago_payment_id", mpId);
        }
      }
    } catch (err: any) {
      const msg = err?.message || String(err);
      log("[refund_failed]", { msg });
      await supabase
        .from("refund_requests")
        .update({ status: "failed", reason: `manual_admin: ${reason} | erro: ${msg.slice(0, 200)}` })
        .eq("id", refundRowId!);
      await supabase.from("error_logs").insert({
        error_type: "manual_admin_refund_failed",
        error_message: msg,
        context: { orgId, paymentId: payment.id, refundRequestId: refundRowId, adminUserId: user.id },
      });
      return json({ error: "refund_failed", message: msg }, 400);
    }

    // Success: update refund_request, payment_history, org
    await supabase
      .from("refund_requests")
      .update({
        status: "completed",
        stripe_refund_id: payment.payment_method === "stripe" ? externalRefundId : null,
      })
      .eq("id", refundRowId!);

    if (isFullRefund) {
      await supabase
        .from("payment_history")
        .update({ refund_status: "refunded", refund_id: externalRefundId })
        .eq("id", payment.id);
      await supabase
        .from("organizations")
        .update({
          plan_status: "suspended",
          ...(payment.payment_method === "stripe" ? { stripe_subscription_id: null } : {}),
        })
        .eq("id", orgId!);
    } else {
      await supabase
        .from("payment_history")
        .update({ refund_status: "partial", refund_id: externalRefundId })
        .eq("id", payment.id);
    }

    // Audit + alert
    await supabase.from("error_logs").insert({
      error_type: "manual_admin_refund",
      error_message: `Manual refund ${isFullRefund ? "TOTAL" : "PARCIAL"} de R$ ${(refundCents / 100).toFixed(2)} executado por admin`,
      context: {
        orgId,
        paymentId: payment.id,
        refundRequestId: refundRowId,
        externalRefundId,
        method: payment.payment_method,
        adminUserId: user.id,
        adminEmail: user.email,
        reason,
      },
    });

    // Resolve org name + last4 (best-effort)
    let orgName = '(sem nome)';
    let cardLast4: string | null = null;
    try {
      const { data: org } = await supabase
        .from("organizations")
        .select("name")
        .eq("id", orgId!)
        .maybeSingle();
      if (org?.name) orgName = org.name;
    } catch (_) { /* noop */ }

    if (payment.payment_method === "stripe" && payment.external_payment_id?.startsWith("ch_")) {
      try {
        const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
          apiVersion: "2025-04-30.basil",
        });
        const ch = await stripe.charges.retrieve(payment.external_payment_id);
        cardLast4 = (ch as any)?.payment_method_details?.card?.last4 ?? null;
      } catch (_) { /* noop */ }
    }

    // Se refund TOTAL: suspender org + agendar retenção + farewell + audit
    // (paridade total com webhook `charge.refunded` / MP `refund`).
    if (isFullRefund) {
      try {
        const { data: prevOrg } = await supabase
          .from("organizations")
          .select("plan_status")
          .eq("id", orgId!)
          .maybeSingle();

        await supabase
          .from("organizations")
          .update({
            plan_status: "suspended",
            ...(payment.payment_method === "stripe" ? { stripe_subscription_id: null } : {}),
          })
          .eq("id", orgId!);

        await scheduleOrgExpiration(supabase, orgId!, { source: "admin_manual_refund" });
        await enqueueFarewellImmediate(supabase, orgId!, `manual-refund-${refundRowId}`);
        await logPlanChange(supabase, {
          orgId: orgId!,
          previousStatus: prevOrg?.plan_status ?? null,
          newStatus: "suspended",
          reasonPreset: "refund_manual_admin",
          reasonNote: `refund=${externalRefundId ?? refundRowId} by=${user.email ?? user.id} reason="${reason}"`,
        });
      } catch (e) {
        log("full-refund lifecycle closure failed (non-fatal)", { e: (e as Error).message });
      }
    }

    // Notificação in-app + email + WhatsApp para o USUÁRIO final (via helper).
    try {
      const recipientUserId = payment.user_id as string | null;
      if (recipientUserId) {
        await supabase.from("notifications").insert({
          user_id: recipientUserId,
          organization_id: orgId!,
          type: "refund_processed",
          title: `Estorno de R$ ${(refundCents / 100).toFixed(2)} processado`,
          message: payment.payment_method === "stripe"
            ? `O valor deve aparecer na sua fatura do cartão em até 10 dias úteis. Ref.: ${externalRefundId ?? '—'}`
            : `O crédito PIX foi devolvido. Ref.: ${externalRefundId ?? '—'}`,
          read: false,
        });
      }

      // Single source of truth: email + WhatsApp + admin-subscription-event.
      await notifyRefundConfirmed(supabase, {
        orgId: orgId!,
        chargeId: String(externalRefundId ?? refundRowId),
        amount: refundCents / 100,
        planKey: (payment as any).plan_key || null,
        paymentMethod: payment.payment_method === "stripe" ? "stripe" : "pix",
      });
    } catch (e) {
      log("user notification failed (non-fatal)", { e: (e as Error).message });
    }

    // Best-effort email alert to ALERT_RECIPIENT (admin) — inclui detalhe operacional.
    try {
      await sendAppEmail({
          templateName: "stripe-reconcile-alert",
          recipientEmail: ALERT_RECIPIENT,
          idempotencyKey: `manual-refund-alert-${refundRowId}`,
          templateData: {
            orgName,
            orgId,
            ownerEmail: user.email || "(admin)",
            stripeCustomerId: payment.external_payment_id || "—",
            reason: "manual_refund",
            errorMessage: `Estorno manual ${isFullRefund ? "TOTAL" : "PARCIAL"} de R$ ${(refundCents / 100).toFixed(2)} (${payment.payment_method}) executado por ${user.email}. Motivo: ${reason}`,
            adminUrl: `https://app-axia.com.br/admin/reembolsos`,
          },
        });
    } catch (e) {
      log("alert email failed (non-fatal)", { e: (e as Error).message });
    }

    return json({
      success: true,
      refund_id: externalRefundId,
      amount: refundCents / 100,
      full: isFullRefund,
      message: `Estorno ${isFullRefund ? "total" : "parcial"} de R$ ${(refundCents / 100).toFixed(2)} processado.`,
    });
  } catch (e: any) {
    log("FATAL", { e: e?.message });
    return json({ error: e?.message || "Erro inesperado" }, 500);
  }
});
