import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import {
  CREDIT_ADDON_PACKS,
  CREDIT_ADDON_VALIDITY_DAYS,
  findCreditAddonPack,
} from "../_shared/pricing.ts";
import { resolveAllowedOrigin } from "../_shared/allowedOrigins.ts";

const DEFAULT_PACK = CREDIT_ADDON_PACKS[CREDIT_ADDON_PACKS.length - 1];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

function safeReturnPath(raw: unknown): string {
  if (typeof raw !== "string") return "/upgrade";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/upgrade";
  return trimmed.slice(0, 120);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) return json({ error: "Pagamento com cartão indisponível no momento." }, 500);

    const serviceClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const token = req.headers.get("Authorization")?.replace("Bearer ", "");
    if (!token) return json({ error: "Unauthorized" }, 401);

    const { data: userData, error: userError } = await serviceClient.auth.getUser(token);
    if (userError || !userData?.user) return json({ error: "Unauthorized" }, 401);

    const userId = userData.user.id;
    const userEmail = userData.user.email ?? undefined;

    const { data: profile } = await serviceClient
      .from("profiles")
      .select("organization_id")
      .eq("user_id", userId)
      .maybeSingle();

    if (!profile?.organization_id) return json({ error: "Organização não encontrada." }, 400);
    const orgId = profile.organization_id;

    const body = await req.json().catch(() => ({}));
    const requestedKey = typeof body?.pack_key === "string" && body.pack_key.trim() ? body.pack_key.trim() : null;
    const pack = requestedKey ? findCreditAddonPack(requestedKey) : DEFAULT_PACK;
    if (!pack) return json({ error: "Pacote de unidades inválido." }, 400);

    const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" });

    const { data: org } = await serviceClient
      .from("organizations")
      .select("id, stripe_customer_id")
      .eq("id", orgId)
      .maybeSingle();

    let customerId = org?.stripe_customer_id ?? undefined;
    if (!customerId && userEmail) {
      const customer = await stripe.customers.create({
        email: userEmail,
        metadata: { project: "axia", organization_id: orgId },
      });
      customerId = customer.id;
      await serviceClient
        .from("organizations")
        .update({ stripe_customer_id: customerId })
        .eq("id", orgId);
    }

    const origin = resolveAllowedOrigin(req.headers.get("origin"));
    const returnPath = safeReturnPath(body?.return_path);
    const sep = returnPath.includes("?") ? "&" : "?";
    const unitsLabel = pack.units.toLocaleString("pt-BR");

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      customer: customerId,
      customer_email: customerId ? undefined : userEmail,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "brl",
            unit_amount: pack.priceCents,
            product_data: {
              name: `Axia — +${unitsLabel} unidades extras`,
              description: `Pacote avulso de ${unitsLabel} unidades de IA válidas por ${CREDIT_ADDON_VALIDITY_DAYS} dias corridos.`,
            },
          },
        },
      ],
      metadata: {
        project: "axia",
        kind: "credit_addon",
        pack_key: pack.key,
        organization_id: orgId,
        user_id: userId,
        credits: String(pack.units),
      },
      success_url: `${origin}${returnPath}${sep}addon_session={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}${returnPath}${sep}addon_cancel=1`,
    });

    console.log(
      `[ADDON-CARD-CHECKOUT] Created session - ${JSON.stringify({ sessionId: session.id, orgId, packKey: pack.key, units: pack.units, priceCents: pack.priceCents })}`,
    );

    return json({
      url: session.url,
      session_id: session.id,
      pack_key: pack.key,
      credits: pack.units,
      amount: pack.priceBrl,
    });
  } catch (err) {
    console.error("[ADDON-CARD-CHECKOUT] Unhandled error:", err);
    return json({ error: "Não consegui abrir o pagamento no cartão agora. Tente novamente." }, 500);
  }
});