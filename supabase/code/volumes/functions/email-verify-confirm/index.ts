/**
 * email-verify-confirm — confirmação do e-mail (passo 2).
 *
 * Confere o código de 6 dígitos enviado por `email-verify-request` e marca
 * `email_verified_at` no perfil do PRÓPRIO usuário logado.
 *
 * Regras (não afrouxar):
 *  - Exige JWT; o código é buscado pelo e-mail da conta autenticada.
 *  - Só o código mais recente, não consumido, vale; máximo 5 tentativas;
 *    mensagem de erro sempre genérica.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { safeEqual } from "../_shared/safeEqual.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const MAX_ATTEMPTS = 5;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sha256(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const GENERIC = "Código inválido ou expirado. Peça um novo código.";

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Faça login para confirmar seu e-mail." }, 401);

    const { code } = await req.json().catch(() => ({}));
    const cleanCode = String(code || "").replace(/\D/g, "");
    if (cleanCode.length !== 6) return json({ error: GENERIC, code: "invalid_code" });

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: userRes } = await supabase.auth.getUser(token);
    const user = userRes?.user;
    if (!user?.id) return json({ error: "Sessão expirada. Entre de novo e tente." }, 401);

    const email = (user.email || "").trim().toLowerCase();
    if (!email) return json({ error: "Sua conta não tem e-mail cadastrado.", code: "no_email" });

    const { data: row } = await supabase
      .from("email_verify_codes")
      .select("id, code_hash, expires_at, attempts, consumed_at")
      .eq("email", email)
      .is("consumed_at", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!row) return json({ error: GENERIC, code: "invalid_code" });
    if (row.attempts >= MAX_ATTEMPTS) {
      return json({ error: "Muitas tentativas com esse código. Peça um novo.", code: "too_many_attempts" });
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      return json({ error: "Esse código expirou (vale 10 minutos). Peça um novo.", code: "expired" });
    }

    if (!safeEqual(await sha256(cleanCode), row.code_hash)) {
      await supabase
        .from("email_verify_codes")
        .update({ attempts: row.attempts + 1 })
        .eq("id", row.id);
      return json({ error: GENERIC, code: "invalid_code" });
    }

    const { data: updatedProfile, error: updErr } = await supabase
      .from("profiles")
      .update({
        email_verified_at: new Date().toISOString(),
        email_verification_snoozed_until: null,
      })
      .eq("user_id", user.id)
      .select("user_id")
      .maybeSingle();

    if (updErr || !updatedProfile) {
      console.error("[email-verify-confirm] profile_update_failed", updErr?.message || "profile_not_updated");
      return json({ error: "Não consegui salvar a confirmação. Tente novamente." }, 500);
    }

    const { data: consumed, error: consumeError } = await supabase
      .from("email_verify_codes")
      .update({ consumed_at: new Date().toISOString() })
      .eq("id", row.id)
      .is("consumed_at", null)
      .select("id")
      .maybeSingle();
    if (consumeError || !consumed) {
      console.error("[email-verify-confirm] challenge_consume_failed", consumeError?.message);
    }

    console.log("[email-verify-confirm] verified", { user_id: user.id });
    return json({ verified: true });
  } catch (err) {
    console.error("[email-verify-confirm] error", err);
    return json({ error: "Erro interno. Tente novamente." }, 500);
  }
});
