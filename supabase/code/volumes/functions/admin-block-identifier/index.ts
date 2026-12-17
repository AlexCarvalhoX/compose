/**
 * admin-block-identifier — bloqueio manual por e-mail ou número.
 *
 * Existe para selar um identificador que ainda não tem conta (ou cuja conta já
 * foi apagada). Só a equipe interna (sys_admin) alcança esta porta.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Não autorizado" }, 401);

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userErr } = await admin.auth.getUser(token);
    if (userErr || !user) return json({ error: "Usuário não autenticado" }, 401);

    const { data: roleRow } = await admin
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .eq("role", "sys_admin")
      .maybeSingle();
    if (!roleRow) return json({ error: "Acesso negado" }, 403);

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const action = String(body.action || "block");

    if (action === "list") {
      const { data } = await admin
        .from("blocked_identifiers")
        .select("id, kind, value, reason, created_at, source_user_id")
        .order("created_at", { ascending: false })
        .limit(500);
      return json({ items: data || [] });
    }

    const kind = String(body.kind || "");
    if (kind !== "email" && kind !== "phone") return json({ error: "Informe e-mail ou telefone." }, 400);

    const raw = String(body.value || "").trim();
    const value = kind === "email" ? raw.toLowerCase() : raw.replace(/\D/g, "");
    if (!value || (kind === "email" && !value.includes("@")) || (kind === "phone" && value.length < 8)) {
      return json({ error: "Valor inválido." }, 400);
    }

    if (action === "unblock") {
      await admin.from("blocked_identifiers").delete().eq("kind", kind).eq("value", value);
      return json({ success: true, blocked: false });
    }

    const reason = String(body.reason || "").trim();
    if (reason.length < 3) return json({ error: "Descreva o motivo do bloqueio." }, 400);

    const { error } = await admin.from("blocked_identifiers").upsert(
      { kind, value, reason, blocked_by: user.id },
      { onConflict: "kind,value" },
    );
    if (error) return json({ error: error.message }, 200);

    return json({ success: true, blocked: true });
  } catch (err) {
    console.error("[ADMIN-BLOCK-IDENTIFIER]", (err as Error).message);
    return json({ error: "Falha ao processar o bloqueio." }, 200);
  }
});
