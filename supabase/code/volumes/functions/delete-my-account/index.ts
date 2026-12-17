// Edge function: delete-my-account
// Allows the authenticated user to permanently delete their own account.
// Cascade delete in 25 tables already handled by DB (see Org Deletion Policy memory).
// Required for App Store compliance (Apple Guideline 5.1.1(v) — Account deletion).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    // 1. Validate caller using their JWT.
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      return json({ ok: false, error: "missing_authorization" }, 200);
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) {
      return json({ ok: false, error: "invalid_session" }, 200);
    }
    const userId = userData.user.id;

    // 2. Optional confirmation token from the body to avoid accidental calls.
    let confirm = "";
    try {
      const body = await req.json();
      confirm = String(body?.confirm ?? "").trim().toUpperCase();
    } catch {
      // no body is fine
    }
    if (confirm !== "EXCLUIR") {
      return json(
        {
          ok: false,
          error: "confirmation_required",
          message:
            "Envie { confirm: 'EXCLUIR' } no corpo da requisição para confirmar.",
        },
        200,
      );
    }

    // 3. Delete through the declared routine: it removes memberships, sole-owner
    // organizations, roles, profile and the auth row, and writes deletion_audit_log.
    const admin = createClient(supabaseUrl, serviceKey);
    const { data: purged, error: rpcErr } = await admin.rpc("delete_my_account", {
      p_user_id: userId,
    });

    if (rpcErr) {
      console.error("[delete-my-account] delete_my_account failed", {
        userId,
        error: rpcErr.message,
      });
      return json({ ok: false, error: "delete_failed", details: rpcErr.message }, 200);
    }

    // 4. Never report success without proof: confirm the user is really gone.
    const { data: stillThere } = await admin.auth.admin.getUserById(userId);
    if (purged !== true || stillThere?.user) {
      console.error("[delete-my-account] user still present after purge", { userId });
      return json(
        { ok: false, error: "delete_incomplete", details: "user_still_exists" },
        200,
      );
    }

    console.log("[delete-my-account] account deleted", { userId });
    return json({ ok: true, deleted_user_id: userId });
  } catch (e) {
    console.error("[delete-my-account] unexpected", e);
    return json(
      { ok: false, error: "unexpected", details: String(e?.message ?? e) },
      200,
    );
  }
});
