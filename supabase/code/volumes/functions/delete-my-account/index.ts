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

/**
 * Exclusão que falha nunca fica só no registro: avisa o administrador (push e
 * e-mail pelo caminho de `admin_notifications`). Em 17/12/2026 um cliente
 * tentou sair 5 vezes, todas falharam e ninguém soube. Sem dado pessoal no
 * texto. Devolve se o aviso foi gravado, para a tela só dizer o que é verdade.
 */
// deno-lint-ignore no-explicit-any
async function alertDeletionFailed(admin: any, userId: string, reason: string): Promise<boolean> {
  try {
    const { error } = await admin.rpc("emit_admin_notification", {
      _event_type: "account_delete_failed",
      _entity_id: userId,
      _title: "Exclusão de conta falhou",
      _body: "Uma pessoa tentou excluir a conta e a exclusão não concluiu. Ela continua com a conta ativa.",
      _route: "/admin/observabilidade",
      _priority: "high",
      _payload: { reason: String(reason).slice(0, 300) },
    });
    if (error) {
      console.error("[delete-my-account] admin alert failed", { error: error.message });
      return false;
    }
    return true;
  } catch (e) {
    console.error("[delete-my-account] admin alert threw", String((e as Error)?.message ?? e));
    return false;
  }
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
      const teamNotified = await alertDeletionFailed(admin, userId, rpcErr.message);
      return json({ ok: false, error: "delete_failed", details: rpcErr.message, team_notified: teamNotified }, 200);
    }

    // 4. Never report success without proof: confirm the user is really gone.
    const { data: stillThere } = await admin.auth.admin.getUserById(userId);
    if (purged !== true || stillThere?.user) {
      console.error("[delete-my-account] user still present after purge", { userId });
      const teamNotified = await alertDeletionFailed(admin, userId, "user_still_exists");
      return json(
        { ok: false, error: "delete_incomplete", details: "user_still_exists", team_notified: teamNotified },
        200,
      );
    }

    console.log("[delete-my-account] account deleted", { userId });
    return json({ ok: true, deleted_user_id: userId });
  } catch (e) {
    console.error("[delete-my-account] unexpected", e);
    return json(
      { ok: false, error: "unexpected", details: String(e instanceof Error ? e.message : e) },
      200,
    );
  }
});
