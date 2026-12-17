import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[ADDON-CHECKOUT] ${step}${d}`);
};

// Régua única: o add-on compra unidades do MESMO pool medido por `debit_units`.
// Fonte única de preço/quantidade/validade: `_shared/pricing.ts`.
import {
  CREDIT_ADDON_PACKS,
  CREDIT_ADDON_VALIDITY_DAYS,
  addonExpiresAt,
  findCreditAddonPack,
} from "../_shared/pricing.ts";

const DEFAULT_PACK = CREDIT_ADDON_PACKS[CREDIT_ADDON_PACKS.length - 1];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN");
    if (!mpToken) {
      return new Response(JSON.stringify({ error: "PIX não configurado" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const serviceClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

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

    const orgId = profile.organization_id;

    let requestedPackKey: string | null = null;
    try {
      const body = await req.json();
      if (body && typeof body.pack_key === "string" && body.pack_key.trim().length > 0) {
        requestedPackKey = body.pack_key.trim();
      }
    } catch {
      // Body vazio mantém compatibilidade com clientes antigos (pacote padrão).
    }

    const pack = requestedPackKey ? findCreditAddonPack(requestedPackKey) : DEFAULT_PACK;
    if (!pack) {
      return new Response(JSON.stringify({ error: "Pacote de unidades inválido" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const addonCredits = pack.units;
    const addonAmount = pack.priceBrl;
    const addonExpiration = addonExpiresAt();
    const pixExpires = new Date(Date.now() + 30 * 60 * 1000); // 30 min for QR code

    log("Creating addon PIX", {
      userId,
      orgId,
      packKey: pack.key,
      credits: addonCredits,
      amount: addonAmount,
      validityDays: CREDIT_ADDON_VALIDITY_DAYS,
    });

    const mpPayload = {
      transaction_amount: addonAmount,
      description: `Axia - +${addonCredits.toLocaleString("pt-BR")} unidades extras (${CREDIT_ADDON_VALIDITY_DAYS} dias)`,
      payment_method_id: "pix",
      payer: {
        email: userEmail,
        first_name: profile.full_name?.split(" ")[0] || "Usuário",
        last_name: profile.full_name?.split(" ").slice(1).join(" ") || "Axia",
      },
      date_of_expiration: pixExpires.toISOString(),
      external_reference: `${orgId}|addon_credits|${addonCredits}`,
    };

    const mpResponse = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mpToken}`,
        "X-Idempotency-Key": `${orgId}-addon-${Date.now()}`,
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
    const paymentId = String(mpData.id);

    // Save in pix_payments (for webhook tracking) with addon_type
    await serviceClient.from("pix_payments").insert({
      organization_id: orgId,
      user_id: userId,
      plan_key: "addon_credits",
      billing_period: "monthly",
      amount: addonAmount,
      mercadopago_payment_id: paymentId,
      status: "pending",
      pix_qr_code: qrCode,
      pix_copy_paste: copyPaste,
      expires_at: pixExpires.toISOString(),
      addon_type: "addon_credits",
    });

    // Pre-create credit_addon row in pending state — webhook will activate
    await serviceClient.from("credit_addons").insert({
      organization_id: orgId,
      user_id: userId,
      credits_purchased: addonCredits,
      credits_remaining: addonCredits,
      amount_paid: addonAmount,
      payment_id: paymentId,
      provider: "pix",
      status: "pending",
      expires_at: addonExpiration.toISOString(),
    });

    log("Addon PIX created", { paymentId, packKey: pack.key });

    return new Response(
      JSON.stringify({
        payment_id: paymentId,
        qr_code: qrCode,
        copy_paste: copyPaste,
        expires_at: pixExpires.toISOString(),
        amount: addonAmount,
        credits: addonCredits,
        pack_key: pack.key,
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
