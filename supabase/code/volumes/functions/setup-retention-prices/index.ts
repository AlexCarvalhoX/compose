// Edge function: setup-retention-prices
// Garante que os add-ons de guarda de comprovantes existam no Stripe com o
// preço da FONTE ÚNICA (`_shared/pricing.ts`). Idempotente: se o preço no
// Stripe divergir da fonte, cria um novo price e atualiza `stripe_config`.

import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { RETENTION_ADDON_PRICE_CENTS } from "../_shared/pricing.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: unknown) => {
  console.log(`[SETUP-RETENTION-PRICES] ${step}${details ? ` - ${JSON.stringify(details)}` : ""}`);
};

const ADDONS = [
  { months: 24, planKey: "addon_retention_24", name: "Guarda de comprovantes — 24 meses" },
  { months: 36, planKey: "addon_retention_36", name: "Guarda de comprovantes — 36 meses" },
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Cria preço no Stripe e reescreve a configuração de cobrança: só
    // administrador do sistema, mesmo padrão de sync-plan-prices.
    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    const callerId = userErr ? null : userData?.user?.id ?? null;
    let allowed = false;
    if (callerId) {
      const { data: isAdmin } = await supabase.rpc("has_role", {
        _user_id: callerId,
        _role: "sys_admin",
      });
      allowed = isAdmin === true;
    }
    if (!allowed) {
      return new Response(JSON.stringify({ error: "forbidden: sys_admin only" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }


    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
      apiVersion: "2025-04-30.basil",
    });

    const { data: existing } = await supabase
      .from("stripe_config")
      .select("plan_key, stripe_price_id, stripe_product_id")
      .in("plan_key", ADDONS.map((a) => a.planKey));

    const results: unknown[] = [];

    for (const addon of ADDONS) {
      const target = RETENTION_ADDON_PRICE_CENTS[addon.months];
      if (!target) continue;

      const row = existing?.find((e) => e.plan_key === addon.planKey);

      // Preço já existe e bate com a fonte única? Nada a fazer.
      if (row?.stripe_price_id) {
        try {
          const price = await stripe.prices.retrieve(row.stripe_price_id);
          if (price.unit_amount === target && price.active) {
            results.push({ plan_key: addon.planKey, status: "ok", price_id: price.id });
            continue;
          }
        } catch (e) {
          log("Price lookup failed, will recreate", { planKey: addon.planKey, error: String(e) });
        }
      }

      // Reaproveita o produto quando já existe; senão cria.
      let productId = row?.stripe_product_id ?? null;
      if (!productId) {
        const product = await stripe.products.create({
          name: addon.name,
          description: `Guarda dos comprovantes anexados por ${addon.months} meses`,
          metadata: { project: "axia", type: "addon_retention" },
        });
        productId = product.id;
      }

      const price = await stripe.prices.create({
        product: productId,
        unit_amount: target,
        currency: "brl",
        recurring: { interval: "month" },
        metadata: { project: "axia", plan_key: addon.planKey },
      });
      log("Price created", { planKey: addon.planKey, priceId: price.id, amount: target });

      if (row) {
        await supabase
          .from("stripe_config")
          .update({ stripe_price_id: price.id, stripe_product_id: productId })
          .eq("plan_key", addon.planKey)
          .eq("billing_period", "monthly");
      } else {
        await supabase.from("stripe_config").insert({
          plan_key: addon.planKey,
          billing_period: "monthly",
          stripe_price_id: price.id,
          stripe_product_id: productId,
        });
      }

      results.push({ plan_key: addon.planKey, status: "updated", price_id: price.id, amount: target });
    }

    return new Response(JSON.stringify({ success: true, results }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("ERROR", { message });
    return new Response(JSON.stringify({ error: message }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
