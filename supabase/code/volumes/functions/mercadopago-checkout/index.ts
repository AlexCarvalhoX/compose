import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { planPriceCents } from "../_shared/pricing.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[MP-CHECKOUT] ${step}${d}`);
};

// Preços vêm da fonte única (`_shared/pricing.ts`) — não duplicar mapa aqui.

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN");
    if (!mpToken) {
      log("ERROR", "MERCADOPAGO_ACCESS_TOKEN not configured");
      return new Response(JSON.stringify({ error: "PIX não configurado" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const serviceClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Auth
    const token = req.headers.get("Authorization")?.replace("Bearer ", "");
    if (!token) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: userData, error: userError } = await serviceClient.auth.getUser(token);
    if (userError || !userData?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userId = userData.user.id;
    const userEmail = userData.user.email;

    const { data: profile } = await serviceClient
      .from("profiles")
      .select("organization_id, full_name")
      .eq("user_id", userId)
      .single();

    if (!profile?.organization_id) {
      return new Response(JSON.stringify({ error: "No organization found" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { plan_key, billing_period } = await req.json();
    const period = billing_period || "monthly";

    // Validate plan_key + ciclo server-side, direto da fonte única de preços
    const cycle = period === "annual" ? "annual" : "monthly";
    const amountCents = planPriceCents(plan_key, cycle);
    if (!amountCents) {
      return new Response(JSON.stringify({ error: "Plano inválido" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Indicação: 20% na PRIMEIRA assinatura, igual ao cartão (create-subscription).
    // Só vale enquanto a indicação está pendente e nunca houve pagamento pago.
    let finalCents = amountCents;
    const { data: pendingRef } = await serviceClient
      .from("referrals")
      .select("referred_discount_percent")
      .eq("referred_user_id", userId)
      .eq("status", "pending")
      .maybeSingle();
    if (pendingRef) {
      const { count: paidCount } = await serviceClient
        .from("payment_history")
        .select("id", { count: "exact", head: true })
        .eq("organization_id", profile.organization_id);
      if (!paidCount) {
        const pct = Number(pendingRef.referred_discount_percent) || 20;
        finalCents = Math.round(amountCents * (100 - pct) / 100);
        log("Referral discount applied (pix)", { pct, userId });
      }
    }
    const amount = finalCents / 100;

    // Migração cartão → PIX é permitida. Não bloqueamos mais: a confirmação do
    // PIX (mercadopago-webhook) é que agenda `cancel_at_period_end` no Stripe,
    // então não existe cobrança dupla no ciclo seguinte. Aqui só sinalizamos
    // a intenção para a interface avisar o usuário.
    const { data: orgRow } = await serviceClient
      .from("organizations")
      .select("stripe_subscription_id, plan_status, payment_provider")
      .eq("id", profile.organization_id)
      .maybeSingle();
    const migratingFromStripe =
      !!orgRow?.stripe_subscription_id && orgRow.plan_status !== "suspended";
    if (migratingFromStripe) {
      log("PIX gerado com assinatura de cartão vigente (migração)", {
        orgId: profile.organization_id,
      });
    }

    // Cancel any prior pending PIX subscription payments for this org to avoid duplicates on upgrade/downgrade
    const { data: cancelled } = await serviceClient
      .from("pix_payments")
      .update({ status: "cancelled" })
      .eq("organization_id", profile.organization_id)
      .eq("status", "pending")
      .or("addon_type.is.null,addon_type.eq.subscription")
      .select("id, mercadopago_payment_id");

    if (cancelled && cancelled.length > 0) {
      log("Cancelled prior pending PIX payments", { count: cancelled.length });
    }

    log("Creating PIX payment", { plan_key, period, amount, userId });

    // Create PIX payment via Mercado Pago
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 min

    const mpPayload = {
      transaction_amount: amount,
      description: `Axia - Plano ${plan_key} (${period === "annual" ? "Anual" : "Mensal"})`,
      payment_method_id: "pix",
      payer: {
        email: userEmail,
        first_name: profile.full_name?.split(" ")[0] || "Usuário",
        last_name: profile.full_name?.split(" ").slice(1).join(" ") || "Axia",
      },
      date_of_expiration: expiresAt.toISOString(),
      external_reference: `${profile.organization_id}|${plan_key}|${period}`,
    };

    const mpResponse = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mpToken}`,
        "X-Idempotency-Key": `${profile.organization_id}-${plan_key}-${Date.now()}`,
      },
      body: JSON.stringify(mpPayload),
    });

    const mpData = await mpResponse.json();

    if (!mpResponse.ok) {
      log("MP API error", { status: mpResponse.status, body: mpData });
      return new Response(
        JSON.stringify({ error: mpData.message || "Erro ao gerar PIX" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const pixInfo = mpData.point_of_interaction?.transaction_data;
    const qrCode = pixInfo?.qr_code_base64 || null;
    const copyPaste = pixInfo?.qr_code || null;

    log("PIX created", { mpPaymentId: mpData.id, status: mpData.status });

    // Save to pix_payments table
    const { error: insertError } = await serviceClient.from("pix_payments").insert({
      organization_id: profile.organization_id,
      user_id: userId,
      plan_key,
      billing_period: period,
      amount,
      mercadopago_payment_id: String(mpData.id),
      status: "pending",
      pix_qr_code: qrCode,
      pix_copy_paste: copyPaste,
      expires_at: expiresAt.toISOString(),
    });

    if (insertError) {
      log("DB insert error", insertError);
    }

    return new Response(
      JSON.stringify({
        payment_id: String(mpData.id),
        qr_code: qrCode,
        copy_paste: copyPaste,
        expires_at: expiresAt.toISOString(),
        amount,
        // A interface avisa que a assinatura no cartão será encerrada quando
        // este PIX for confirmado (nenhuma cobrança dupla no ciclo seguinte).
        migrating_from_stripe: migratingFromStripe,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  } catch (err) {
    log("Unhandled error", { message: (err as Error).message });
    return new Response(
      JSON.stringify({ error: "Erro interno ao gerar PIX" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
