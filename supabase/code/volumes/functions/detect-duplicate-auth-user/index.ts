// detect-duplicate-auth-user
// Admin-only diagnostic: returns whether more than one auth.users row exists with the given email.
// Used by check-auth-provider as defense in depth when OAuth auto-link fails and a "ghost" account is created.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return json({ duplicate: false, count: 0, error: "unauthorized" }, 401);
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const token = authHeader.replace(/^Bearer\s+/i, "");
    const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
    if (userErr || !userData?.user) {
      return json({ duplicate: false, count: 0, error: "unauthorized" }, 401);
    }

    // Verify caller is sys_admin
    const { data: roleRow } = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", userData.user.id)
      .eq("role", "sys_admin")
      .maybeSingle();
    if (!roleRow) {
      return json({ duplicate: false, count: 0, error: "forbidden" }, 403);
    }

    const { email } = await req.json().catch(() => ({}));
    if (!email || typeof email !== "string") {
      return new Response(
        JSON.stringify({ duplicate: false, count: 0 }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const normalized = email.trim().toLowerCase();
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({
      page: 1,
      perPage: 1000,
    });

    if (error) {
      console.error("[detect-duplicate-auth-user] listUsers error:", error.message);
      return new Response(
        JSON.stringify({ duplicate: false, count: 0, error: "listUsers failed" }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const matches = (data?.users || []).filter(
      (u: any) => (u.email || "").trim().toLowerCase() === normalized,
    );

    return new Response(
      JSON.stringify({
        duplicate: matches.length > 1,
        count: matches.length,
        user_ids: matches.map((u: any) => u.id),
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (err) {
    console.error("[detect-duplicate-auth-user] error:", err);
    return new Response(
      JSON.stringify({ duplicate: false, count: 0, error: "internal" }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
