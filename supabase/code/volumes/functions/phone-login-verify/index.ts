/**
 * phone-login-verify — entrada pelo número de WhatsApp (passo 2).
 *
 * Confere o código de 6 dígitos e devolve um `token_hash` de magic link, que o
 * app troca por sessão via `supabase.auth.verifyOtp`. Nenhum token de sessão é
 * montado à mão aqui.
 *
 * Regras (não afrouxar):
 *  - Só o código mais recente e não consumido vale; máximo 5 tentativas.
 *  - Código errado/expirado devolve sempre a mesma mensagem genérica.
 *  - Nunca devolve o e-mail em texto puro — só a versão mascarada, e apenas
 *    DEPOIS do código correto (aí a titularidade já está provada).
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { normalizePhone } from "../_shared/phoneNormalize.ts";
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

function maskEmail(email: string): string {
  const [user, domain] = email.split("@");
  if (!domain) return "•••";
  const head = user.slice(0, 2);
  return `${head}${"•".repeat(Math.max(3, user.length - 2))}@${domain}`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const GENERIC = "Código inválido ou expirado. Peça um novo código.";

  try {
    const { phone, country_code, code, purpose: rawPurpose } = await req.json().catch(() => ({}));
    const purpose = rawPurpose === "password_reset" ? "password_reset" : "login";
    const normalized = normalizePhone(String(phone || ""), country_code || "+55");
    const cleanCode = String(code || "").replace(/\D/g, "");

    if (!normalized || cleanCode.length !== 6) {
      return json({ error: GENERIC, code: "invalid_code" });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Número selado pelo admin: nunca vira sessão, e a fala é a mesma de sempre.
    const { data: phoneBlocked } = await supabase.rpc("is_identifier_blocked", {
      _email: null,
      _phone: normalized,
    });
    if (phoneBlocked === true) {
      console.warn("[phone-login-verify] blocked_identifier", { tail: normalized.slice(-4) });
      return json({ error: GENERIC, code: "invalid_code" });
    }

    const { data: row } = await supabase
      .from("phone_login_codes")
      .select("id, code_hash, expires_at, attempts, consumed_at")
      .eq("phone_normalized", normalized)
      .eq("purpose", purpose)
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
        .from("phone_login_codes")
        .update({ attempts: row.attempts + 1 })
        .eq("id", row.id);
      return json({ error: GENERIC, code: "invalid_code" });
    }

    // Consome imediatamente — uso único, mesmo se o resto falhar.
    await supabase
      .from("phone_login_codes")
      .update({ consumed_at: new Date().toISOString() })
      .eq("id", row.id);

    const { data: profile } = await supabase
      .from("profiles")
      .select("user_id, phone_verified_at")
      .eq("phone_normalized", normalized)
      .maybeSingle();

    if (!profile?.user_id) return json({ error: GENERIC, code: "invalid_code" });
    if (purpose === "password_reset" && !profile.phone_verified_at) {
      return json({ error: GENERIC, code: "invalid_code" });
    }

    const { data: userRes } = await supabase.auth.admin.getUserById(profile.user_id);
    const email = userRes?.user?.email;
    if (!email) {
      return json({ error: "Sua conta não tem e-mail cadastrado. Fale com o suporte." }, 400);
    }

    const { data: link, error: linkError } = await supabase.auth.admin.generateLink({
      type: purpose === "password_reset" ? "recovery" : "magiclink",
      email,
    });

    if (linkError || !link?.properties?.hashed_token) {
      console.error("[phone-login-verify] generate_link_failed", linkError?.message);
      return json({ error: "Não consegui completar a entrada. Tente novamente.", code: "internal" });
    }

    console.log("[phone-login-verify] verified", { tail: normalized.slice(-4), purpose });

    return json({
      token_hash: link.properties.hashed_token,
      email_masked: maskEmail(email),
      purpose,
    });
  } catch (err) {
    console.error("[phone-login-verify] error", err);
    return json({ error: "Erro interno. Tente novamente." }, 500);
  }
});
