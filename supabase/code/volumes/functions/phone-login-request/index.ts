/**
 * phone-login-request — entrada pelo número de WhatsApp (passo 1).
 *
 * Por que existe: muita gente não lembra qual e-mail usou no cadastro. O número
 * do WhatsApp é o identificador que a pessoa SEMPRE sabe.
 *
 * Regras de segurança (não afrouxar):
 *  - A resposta é SEMPRE a mesma, exista ou não conta com aquele número.
 *    Nada aqui pode virar oráculo de "esse telefone tem conta?".
 *  - Código de 6 dígitos, 10 minutos, uso único, guardado só como hash SHA-256.
 *  - Máximo 3 pedidos por hora por telefone e 10 por hora por IP.
 *  - Envio pela mesma linha da Axia (Evolution) — custo zero de SMS.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { normalizePhone } from "../_shared/phoneNormalize.ts";
import { buildEvolutionEndpoint } from "../_shared/evolutionUrl.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PER_PHONE_HOUR = 3;
const MAX_PER_IP_HOUR = 10;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sha256(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function generateCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, "0");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  // Resposta neutra: nunca revela se o número existe.
  const NEUTRAL = { sent: true };

  try {
    const { phone, country_code, purpose: rawPurpose } = await req.json().catch(() => ({}));
    // 'login' entra na conta; 'password_reset' abre a troca de senha. Cotas e
    // desafios são contados separadamente por finalidade.
    const purpose = rawPurpose === "password_reset" ? "password_reset" : "login";
    const normalized = normalizePhone(String(phone || ""), country_code || "+55");
    if (!normalized) {
      return json({ error: "Número inválido. Confira o DDD e o número." }, 400);
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Número selado pelo admin: resposta neutra, nenhum código sai.
    const { data: phoneBlocked } = await supabase.rpc("is_identifier_blocked", {
      _email: null,
      _phone: normalized,
    });
    if (phoneBlocked === true) {
      console.warn("[phone-login-request] blocked_identifier", { tail: normalized.slice(-4) });
      return json(NEUTRAL);
    }

    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const { count: phoneCount } = await supabase
      .from("phone_login_codes")
      .select("id", { count: "exact", head: true })
      .eq("phone_normalized", normalized)
      .eq("purpose", purpose)
      .gte("created_at", hourAgo);
    if ((phoneCount ?? 0) >= MAX_PER_PHONE_HOUR) {
      return json({
        error: `Você já pediu ${MAX_PER_PHONE_HOUR} códigos na última hora. Aguarde um pouco antes de pedir outro.`,
        code: "rate_limited",
        retry_after_seconds: 900,
      });
    }

    const { count: ipCount } = await supabase
      .from("phone_login_codes")
      .select("id", { count: "exact", head: true })
      .eq("requester_ip", ip)
      .gte("created_at", hourAgo);
    if ((ipCount ?? 0) >= MAX_PER_IP_HOUR) {
      return json({
        error: "Muitos pedidos de código a partir desta conexão. Tente de novo daqui a pouco.",
        code: "rate_limited",
        retry_after_seconds: 900,
      });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("user_id, phone_verified_at")
      .eq("phone_normalized", normalized)
      .maybeSingle();

    // Redefinir senha por WhatsApp só vale para número já confirmado — mas a
    // resposta continua neutra para não virar oráculo de contas.
    const eligible = purpose === "password_reset"
      ? Boolean(profile?.user_id && profile.phone_verified_at)
      : Boolean(profile?.user_id);

    // Número desconhecido (ou não elegível): consome o rate limit e devolve a MESMA resposta.
    if (!eligible) {
      await supabase.from("phone_login_codes").insert({
        phone_normalized: normalized,
        code_hash: await sha256(crypto.randomUUID()),
        expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
        requester_ip: ip,
        purpose,
      });
      console.log("[phone-login-request] unknown_phone", { tail: normalized.slice(-4), purpose });
      return json(NEUTRAL);
    }

    const code = generateCode();
    await supabase.from("phone_login_codes").insert({
      phone_normalized: normalized,
      code_hash: await sha256(code),
      expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
      requester_ip: ip,
      purpose,
    });

    // Envio pela linha da Axia.
    const evolutionUrl = Deno.env.get("EVOLUTION_API_URL");
    const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
    let instance = Deno.env.get("EVOLUTION_DEFAULT_INSTANCE") || "";
    try {
      const { data: lastMsg } = await supabase
        .from("message_queue")
        .select("instance_name")
        .eq("phone", normalized)
        .not("instance_name", "is", null)
        .order("created_at", { ascending: false })
        .limit(1);
      if (lastMsg?.[0]?.instance_name) instance = lastMsg[0].instance_name;
    } catch (_e) { /* usa a instância padrão */ }

    const sendUrl = buildEvolutionEndpoint(evolutionUrl, "message/sendText", instance);
    if (!sendUrl || !evolutionKey) {
      console.error("[phone-login-request] evolution_not_configured");
      return json({ error: "O envio pelo WhatsApp está indisponível agora. Tente de novo em instantes.", code: "send_unavailable" });
    }

    const text = purpose === "password_reset"
      ? [
        `🔐 Seu código para redefinir a senha da Axia é *${code}*`,
        "",
        "Ele vale por 10 minutos e serve só para criar uma nova senha.",
        "",
        "_Se não foi você que pediu, é só ignorar esta mensagem._",
      ].join("\n")
      : [
        `🔐 Seu código de acesso Axia é *${code}*`,
        "",
        "Ele vale por 10 minutos e serve só para entrar no app.",
        "",
        "_Se não foi você que pediu, é só ignorar esta mensagem._",
      ].join("\n");

    const res = await fetch(sendUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: evolutionKey },
      body: JSON.stringify({ number: normalized, text }),
    });
    if (!res.ok) {
      console.error("[phone-login-request] send_failed", res.status);
      return json({ error: "O envio pelo WhatsApp está indisponível agora. Tente de novo em instantes.", code: "send_unavailable" });
    }
    await res.text().catch(() => "");

    console.log("[phone-login-request] code_sent", { tail: normalized.slice(-4), purpose });
    return json(NEUTRAL);
  } catch (err) {
    console.error("[phone-login-request] error", err);
    return json({ error: "Erro interno. Tente novamente." }, 500);
  }
});
