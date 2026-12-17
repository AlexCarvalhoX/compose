import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// In-memory per-IP rate limit to mitigate email enumeration scraping.
// Best-effort (edge instances are ephemeral); combined with the reduced
// response payload (no duplicate scan, no user list) it turns bulk
// enumeration into an expensive, low-signal exercise.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 10;
const ipHits = new Map<string, { count: number; resetAt: number }>();

function rateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || entry.resetAt < now) {
    ipHits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  entry.count += 1;
  if (entry.count > RATE_MAX) return false;
  return true;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("cf-connecting-ip") ||
    "unknown";
  if (!rateLimit(ip)) {
    return new Response(
      JSON.stringify({ provider: null, duplicate: false }),
      { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  try {
    const { email } = await req.json();

    if (!email || typeof email !== "string") {
      return new Response(
        JSON.stringify({ provider: null, duplicate: false }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data, error } = await supabaseAdmin.rpc(
      "get_auth_provider_for_email",
      { p_email: email },
    );

    if (error) {
      console.error("RPC error:", error.message);
      return new Response(
        JSON.stringify({ provider: null, duplicate: false }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // NOTE: duplicate detection was removed from this public endpoint.
    // Enumerating auth.users leaks the entire user directory; the admin-only
    // `detect-duplicate-auth-user` function performs the same check with a
    // sys_admin JWT gate for support flows.
    return new Response(
      JSON.stringify({ provider: data || null, duplicate: false }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (err) {
    console.error("check-auth-provider error:", err);
    return new Response(
      JSON.stringify({ provider: null, duplicate: false }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
