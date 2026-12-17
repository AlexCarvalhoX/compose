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

/**
 * Lista as contas bloqueadas cruzando o registro (`user_bans`) com o estado
 * real da autenticação. Divergência não é escondida: vira estado explícito.
 *   banned            → registro e autenticação concordam
 * ` pending`          → registro diz bloqueado, autenticação não confirma
 *   account_missing   → a conta não existe mais
 */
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

    const { data: bans, error: banErr } = await admin
      .from("user_bans")
      .select("user_id, email, banned, reason, banned_by, created_at, updated_at")
      .order("updated_at", { ascending: false });
    if (banErr) return json({ error: banErr.message }, 200);

    const rows = await Promise.all((bans || []).map(async (b: Record<string, unknown>) => {
      const targetId = String(b.user_id);
      const { data: target } = await admin.auth.admin.getUserById(targetId);
      const authUser = target?.user ?? null;
      const bannedUntil = (authUser as { banned_until?: string } | null)?.banned_until ?? null;
      const authBanned = !!bannedUntil && new Date(bannedUntil).getTime() > Date.now();

      // Sem conta na autenticação o registro não é "desbloqueado": é arquivo.
      let state: "banned" | "pending" | "account_missing" | "archived_record" | "inactive_record" =
        "inactive_record";
      if (!authUser) state = b.banned ? "account_missing" : "archived_record";
      else if (b.banned && authBanned) state = "banned";
      else if (b.banned && !authBanned) state = "pending";

      return {
        user_id: targetId,
        email: (authUser?.email ?? b.email ?? null) as string | null,
        banned: !!b.banned,
        reason: b.reason ?? null,
        banned_by: b.banned_by ?? null,
        banned_at: b.updated_at ?? b.created_at ?? null,
        state,
      };
    }));

    return json({ success: true, bans: rows });
  } catch (err) {
    console.error("[ADMIN-LIST-BANS] error", (err as Error).message);
    return json({ error: "Falha ao carregar os bloqueios." }, 200);
  }
});
