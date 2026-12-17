import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { maskEmail } from '../_shared/logMask.ts'
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { resolveAllowedRedirectUrl } from "../_shared/allowedOrigins.ts";
import { BILLING_OWNER_ONLY_MESSAGE, isOrgBillingOwner } from "../_shared/orgBillingOwner.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
      apiVersion: "2025-04-30.basil",
    });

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
      .select("organization_id")
      .eq("user_id", userId)
      .single();

    if (!profile?.organization_id) {
      return new Response(JSON.stringify({ error: "No organization" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const isOwner = await isOrgBillingOwner(serviceClient, userId, profile.organization_id);
    if (!isOwner) {
      return new Response(JSON.stringify({ error: "forbidden_not_owner", message: BILLING_OWNER_ONLY_MESSAGE }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: org } = await serviceClient
      .from("organizations")
      .select("stripe_customer_id")
      .eq("id", profile.organization_id)
      .single();

    let stripeCustomerId = org?.stripe_customer_id;

    // Fallback: busca por e-mail apenas se o customer pertencer à MESMA organização
    // (evita cruzar o cartão do espaço Pessoal para um espaço Empresa sem assinatura).
    if (!stripeCustomerId && userEmail) {
      console.log("[customer-portal] No stripe_customer_id, searching by email:", maskEmail(userEmail));
      const customers = await stripe.customers.list({ email: userEmail, limit: 10 });
      const matching = customers.data.find(
        (c: { id: string; metadata?: Record<string, string> | null }) => c.metadata?.organization_id === profile.organization_id,
      );
      if (matching) {
        stripeCustomerId = matching.id;
        // Persist for future calls
        await serviceClient
          .from("organizations")
          .update({ stripe_customer_id: stripeCustomerId })
          .eq("id", profile.organization_id);
        console.log("[customer-portal] Found and saved org-matched customer:", stripeCustomerId);
      }
    }

    if (!stripeCustomerId) {
      return new Response(JSON.stringify({ error: "no_subscription", message: "Nenhuma assinatura encontrada no Stripe para este email." }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json().catch(() => ({}));

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: stripeCustomerId,
      return_url: resolveAllowedRedirectUrl(
        body?.return_url,
        req.headers.get("origin"),
        "/configuracoes",
      ),
    });

    return new Response(JSON.stringify({ url: portalSession.url }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Portal error:", error);
    const message = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
