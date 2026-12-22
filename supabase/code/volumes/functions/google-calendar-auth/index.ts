import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { corsHeaders } from "https://esm.sh/@supabase/supabase-js@2.95.3/cors";
import { DEFAULT_APP_ORIGIN, isAllowedOrigin, resolveAllowedOrigin } from "../_shared/allowedOrigins.ts";

const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID")!;
const PUBLIC_SUPABASE_URL = (Deno.env.get("PUBLIC_SUPABASE_URL") || Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
const REDIRECT_URI = `${PUBLIC_SUPABASE_URL}/functions/v1/google-calendar-callback`;
const SCOPES = "https://www.googleapis.com/auth/calendar.events";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      console.error("Missing auth header");
      return new Response(JSON.stringify({ error: "Token de autenticação ausente" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const { data: { user }, error: authErr } = await supabase.auth.getUser();
    if (authErr || !user) {
      console.error("Auth failed:", authErr?.message);
      return new Response(JSON.stringify({ error: "Não autenticado" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (!profile?.organization_id) {
      console.error("No org for user", user.id);
      return new Response(JSON.stringify({ error: "Organização não encontrada" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Parse return_url com whitelist estrita — salva apenas a origin limpa
    let returnUrl = DEFAULT_APP_ORIGIN;
    try {
      const body = await req.json();
      if (body?.return_url && typeof body.return_url === "string" && isAllowedOrigin(body.return_url)) {
        returnUrl = resolveAllowedOrigin(body.return_url);
      } else if (body?.return_url) {
        console.warn("Rejected return_url (not whitelisted):", body.return_url);
      }
    } catch {
      // No body — use default
    }

    // Generate secure nonce
    const nonceBytes = new Uint8Array(32);
    crypto.getRandomValues(nonceBytes);
    const nonce = Array.from(nonceBytes).map(b => b.toString(16).padStart(2, "0")).join("");

    // Persist state using service role
    const serviceClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { error: stateErr } = await serviceClient
      .from("oauth_states")
      .insert({
        nonce,
        user_id: user.id,
        org_id: profile.organization_id,
        return_url: returnUrl,
      });

    if (stateErr) {
      console.error("Failed to persist OAuth state:", stateErr);
      return new Response(JSON.stringify({ error: "Erro ao iniciar autorização" }), {
        status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`OAuth started: user=${user.id} org=${profile.organization_id} return=${returnUrl}`);

    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", GOOGLE_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", SCOPES);
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "consent");
    authUrl.searchParams.set("state", nonce);

    return new Response(JSON.stringify({ url: authUrl.toString() }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("google-calendar-auth error:", err);
    return new Response(JSON.stringify({ error: "Erro interno" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
