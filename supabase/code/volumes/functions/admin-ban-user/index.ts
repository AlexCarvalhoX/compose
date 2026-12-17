import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[ADMIN-BAN-USER] ${step}${d}`);
};

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

/** Banimento "permanente" na prática: 100 anos. */
const FOREVER = "876000h";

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

    const body = await req.json().catch(() => ({}));
    const action = String((body as any).action || "ban");
    const targetId = String((body as any).user_id || "");
    const reason = String((body as any).reason || "").trim();

    if (!targetId) return json({ error: "Informe quem será banido." }, 400);
    if (targetId === user.id) return json({ error: "Você não pode banir a própria conta." }, 400);

    // Nunca banir outro sys_admin por esta porta.
    const { data: targetRoles } = await admin
      .from("user_roles")
      .select("role")
      .eq("user_id", targetId);
    if ((targetRoles || []).some((r: { role: string }) => r.role === "sys_admin")) {
      return json({ error: "Esta conta é da equipe interna e não pode ser banida por aqui." }, 400);
    }

    const { data: targetUser } = await admin.auth.admin.getUserById(targetId);
    const authUserExists = !!targetUser?.user;

    // Conta apagada não devolve e-mail: o registro guarda o que já sabíamos.
    const { data: existingRecord } = await admin
      .from("user_bans")
      .select("email")
      .eq("user_id", targetId)
      .maybeSingle();
    const email = targetUser?.user?.email ?? existingRecord?.email ?? null;

    // Bloqueio selado: o identificador entra na lista e sobrevive ao apagamento
    // da conta. Sem isso, apagar o cadastro devolvia a porta ao mesmo e-mail.
    const { data: targetProfile } = await admin
      .from("profiles")
      .select("phone_normalized, phone")
      .eq("user_id", targetId)
      .maybeSingle();
    const digits = (v: string | null | undefined) => String(v || "").replace(/\D/g, "");
    const phoneDigits = digits(targetProfile?.phone_normalized) || digits(targetProfile?.phone);
    const emailValue = email ? email.trim().toLowerCase() : null;

    if (action === "unban") {
      // Sem conta na autenticação não há o que desbanir — só o registro sobra.
      // Tentar desbanir o inexistente é o que travava "Arquivar bloqueio".
      if (authUserExists) {
        const { error } = await admin.auth.admin.updateUserById(targetId, { ban_duration: "none" });
        if (error) return json({ error: error.message }, 200);
      }

      if (emailValue) {
        await admin.from("blocked_identifiers").delete().eq("kind", "email").eq("value", emailValue);
      }
      if (phoneDigits) {
        await admin.from("blocked_identifiers").delete().eq("kind", "phone").eq("value", phoneDigits);
      }

      const { error: recordErr } = await admin.from("user_bans").upsert(
        { user_id: targetId, email, banned: false, reason: reason || null, banned_by: user.id },
        { onConflict: "user_id" },
      );
      if (recordErr) return json({ error: recordErr.message }, 200);

      log(authUserExists ? "unbanned" : "record_archived", { targetId });
      return json({ success: true, banned: false, record_closed: !authUserExists });
    }


    if (action !== "ban") return json({ error: "Ação desconhecida." }, 400);
    if (reason.length < 3) return json({ error: "Descreva o motivo do banimento." }, 400);

    const { error } = await admin.auth.admin.updateUserById(targetId, { ban_duration: FOREVER });
    if (error) return json({ error: error.message }, 200);

    // Derruba as sessões abertas — banir sem isso deixa o token vivo até expirar.
    await admin.auth.admin.signOut(targetId, "global").catch(() => {});

    await admin.from("user_bans").upsert(
      { user_id: targetId, email, banned: true, reason, banned_by: user.id },
      { onConflict: "user_id" },
    );

    const sealed: Array<{ kind: string; value: string }> = [];
    if (emailValue) sealed.push({ kind: "email", value: emailValue });
    if (phoneDigits) sealed.push({ kind: "phone", value: phoneDigits });
    if (sealed.length) {
      await admin.from("blocked_identifiers").upsert(
        sealed.map((s) => ({ ...s, reason, blocked_by: user.id, source_user_id: targetId })),
        { onConflict: "kind,value" },
      );
    }

    await admin.from("deletion_audit_log").insert({
      user_id: user.id,
      table_name: "auth.users",
      record_id: targetId,
      record_data: { email, action: "ban" },
      reason,
    });

    log("banned", { targetId, email });
    return json({ success: true, banned: true });
  } catch (err) {
    log("error", { message: (err as Error).message });
    return json({ error: "Falha ao processar o banimento." }, 200);
  }
});
