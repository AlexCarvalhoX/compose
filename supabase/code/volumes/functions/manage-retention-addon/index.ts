import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { RETENTION_ADDON_PRICE_CENTS } from "../_shared/pricing.ts";
import { BILLING_OWNER_ONLY_MESSAGE, isOrgBillingOwner } from "../_shared/orgBillingOwner.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: any) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[MANAGE-RETENTION-ADDON] ${step}${d}`);
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Auth
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) throw new Error("Não autorizado");
    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) throw new Error("Usuário não autenticado");
    const userId = userData.user.id;

    // Get org
    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (!profile?.organization_id) throw new Error("Organização não encontrada");
    const orgId = profile.organization_id;

    const isOwner = await isOrgBillingOwner(supabase, userId, orgId);
    if (!isOwner) {
      return new Response(JSON.stringify({ error: BILLING_OWNER_ONLY_MESSAGE }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get org details
    const { data: org } = await supabase
      .from("organizations")
      .select("stripe_subscription_id, stripe_customer_id, plan_status, trial_expires_at")
      .eq("id", orgId)
      .maybeSingle();

    const { retention_months } = await req.json();
    if (![12, 24, 36].includes(retention_months)) {
      throw new Error("Período inválido. Use 12, 24 ou 36 meses.");
    }

    log("Request", { userId, orgId, retention_months });

    // Check org has active plan (Stripe OR PIX)
    const isActivePlan = () => {
      if (org?.plan_status === "suspended" || org?.plan_status === "trial") return false;
      if (org?.stripe_subscription_id) return true;
      // PIX users: check valid trial_expires_at with paid plan
      if (org?.trial_expires_at && new Date(org.trial_expires_at) > new Date() && new Date(org.trial_expires_at).getFullYear() < 2099) return true;
      return false;
    };

    if (!isActivePlan()) {
      throw new Error("Você precisa ter um plano ativo para contratar retenção estendida.");
    }

    // Get current retention settings
    const { data: currentSettings } = await supabase
      .from("storage_retention_settings")
      .select("*")
      .eq("organization_id", orgId)
      .maybeSingle();

    // O id gravado no banco pode ter sido alterado pelo dono do espaço: só é usado
    // se o Stripe confirmar que o item pertence à assinatura desta organização.
    let currentItemId: string | null = null;
    const storedItemId = currentSettings?.stripe_subscription_item_id || null;
    if (storedItemId && org?.stripe_subscription_id) {
      try {
        const stripeCheck = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { apiVersion: "2025-04-30.basil" });
        const item = await stripeCheck.subscriptionItems.retrieve(storedItemId);
        if (item?.subscription === org.stripe_subscription_id) currentItemId = storedItemId;
        else log("Ignoring subscription item from another subscription", { storedItemId });
      } catch (e) {
        log("Stored subscription item not usable", { error: e instanceof Error ? e.message : String(e) });
      }
    }

    // If selecting free tier (12 months)
    if (retention_months === 12) {
      // Remove existing Stripe subscription item if any
      if (currentItemId) {
        const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
          apiVersion: "2025-04-30.basil",
        });
        try {
          await stripe.subscriptionItems.del(currentItemId, { proration_behavior: "create_prorations" });
          log("Removed subscription item", { itemId: currentItemId });
        } catch (e) {
          log("Warning: could not remove subscription item", { error: e instanceof Error ? e.message : String(e) });
        }
      }

      // Update DB
      if (currentSettings) {
        await supabase
          .from("storage_retention_settings")
          .update({ retention_months: 12, extended_retention: false, stripe_subscription_item_id: null } as any)
          .eq("id", currentSettings.id);
      } else {
        await supabase
          .from("storage_retention_settings")
          .insert({ organization_id: orgId, retention_months: 12, extended_retention: false } as any);
      }

      log("Set to 12 months (free)");
      return new Response(JSON.stringify({ success: true, retention_months: 12 }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Paid tiers (24 or 36)
    // If org has Stripe subscription, use Stripe subscription items
    if (org?.stripe_subscription_id) {
      // Resolve price_id from stripe_config
      const planKey = retention_months === 24 ? "addon_retention_24" : "addon_retention_36";
      const { data: stripeConfig } = await supabase
        .from("stripe_config")
        .select("stripe_price_id")
        .eq("plan_key", planKey)
        .eq("billing_period", "monthly")
        .maybeSingle();

      if (!stripeConfig?.stripe_price_id) {
        throw new Error("Configuração de preço não encontrada para este add-on. Entre em contato com o suporte.");
      }

      const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
        apiVersion: "2025-04-30.basil",
      });

      let newItemId: string;

      if (currentItemId) {
        try {
          const updated = await stripe.subscriptionItems.update(currentItemId, {
            price: stripeConfig.stripe_price_id,
            proration_behavior: "create_prorations",
          });
          newItemId = updated.id;
          log("Updated subscription item", { itemId: newItemId });
        } catch (e) {
          log("Update failed, creating new item", { error: e instanceof Error ? e.message : String(e) });
          const created = await stripe.subscriptionItems.create({
            subscription: org.stripe_subscription_id,
            price: stripeConfig.stripe_price_id,
            proration_behavior: "create_prorations",
          });
          newItemId = created.id;
        }
      } else {
        const created = await stripe.subscriptionItems.create({
          subscription: org.stripe_subscription_id,
          price: stripeConfig.stripe_price_id,
          proration_behavior: "create_prorations",
        });
        newItemId = created.id;
        log("Created subscription item", { itemId: newItemId });
      }

      // Update DB
      if (currentSettings) {
        await supabase
          .from("storage_retention_settings")
          .update({
            retention_months,
            extended_retention: true,
            stripe_subscription_item_id: newItemId,
          } as any)
          .eq("id", currentSettings.id);
      } else {
        await supabase
          .from("storage_retention_settings")
          .insert({
            organization_id: orgId,
            retention_months,
            extended_retention: true,
            stripe_subscription_item_id: newItemId,
          } as any);
      }

      log("Retention updated via Stripe", { retention_months, itemId: newItemId });
    } else {
      // PIX flow — generate a PIX payment for the addon
      const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN");
      if (!mpToken) {
        throw new Error("Configuração de pagamento PIX indisponível. Entre em contato com o suporte.");
      }

      // Preço vem da FONTE ÚNICA — mesmo valor cobrado no Stripe.
      const amount = (RETENTION_ADDON_PRICE_CENTS[retention_months] ?? 0) / 100;
      if (!amount) throw new Error("Preço do addon não encontrado.");

      const addonType = retention_months === 24 ? "addon_retention_24" : "addon_retention_36";

      // Create PIX payment via Mercado Pago
      const mpPayload = {
        transaction_amount: amount,
        description: `Axia - Retenção estendida ${retention_months} meses`,
        payment_method_id: "pix",
        payer: { email: userData.user.email || "cliente@axia.app" },
      };

      const mpRes = await fetch("https://api.mercadopago.com/v1/payments", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mpToken}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": `${orgId}-retention-${retention_months}-${Date.now()}`,
        },
        body: JSON.stringify(mpPayload),
      });

      if (!mpRes.ok) {
        const errorText = await mpRes.text();
        log("MP payment creation failed", { status: mpRes.status, error: errorText });
        throw new Error("Erro ao gerar pagamento PIX para retenção estendida.");
      }

      const mpPayment = await mpRes.json();
      const qrCode = mpPayment.point_of_interaction?.transaction_data?.qr_code_base64 || "";
      const copyPaste = mpPayment.point_of_interaction?.transaction_data?.qr_code || "";
      const expiresAt = mpPayment.date_of_expiration || new Date(Date.now() + 30 * 60 * 1000).toISOString();

      // Save to pix_payments with addon_type
      await supabase.from("pix_payments").insert({
        organization_id: orgId,
        user_id: userId,
        plan_key: org?.plan_status || "unknown",
        billing_period: "monthly",
        amount,
        mercadopago_payment_id: String(mpPayment.id),
        status: "pending",
        pix_qr_code: qrCode,
        pix_copy_paste: copyPaste,
        expires_at: expiresAt,
        addon_type: addonType,
      } as any);

      log("PIX addon payment created", { paymentId: mpPayment.id, addonType });

      return new Response(JSON.stringify({
        success: true,
        retention_months,
        payment_method: "pix",
        payment_id: String(mpPayment.id),
        qr_code: qrCode,
        copy_paste: copyPaste,
        expires_at: expiresAt,
        amount,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ success: true, retention_months, payment_method: "stripe" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Error:", message);
    return new Response(JSON.stringify({ error: message }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
