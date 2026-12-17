/**
 * phone-verify-request — confirmação do número de WhatsApp do próprio usuário (passo 1).
 *
 * Por que existe: um dígito errado no cadastro faz o WhatsApp nunca funcionar e
 * ninguém percebe. Mandar um código no ato prova o número na hora.
 *
 * Regras (não afrouxar):
 *  - Exige usuário logado (JWT). O código só pode ser pedido para o número do
 *    PRÓPRIO perfil — nunca para um número arbitrário.
 *  - Código de 6 dígitos, 10 minutos, uso único, guardado só como hash SHA-256,
 *    com `purpose = 'phone_verify'` (separado do login por telefone).
 *  - Máximo 3 pedidos por hora por telefone e 10 por hora por IP.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { buildEvolutionEndpoint } from "../_shared/evolutionUrl.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PER_PHONE_HOUR = 3;
const MAX_PER_IP_HOUR = 10;
const PURPOSE = "phone_verify";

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

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Faça login para confirmar seu número." }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: userRes } = await supabase.auth.getUser(token);
    const userId = userRes?.user?.id;
    if (!userId) return json({ error: "Sessão expirada. Entre de novo e tente." }, 401);

    const { data: profile } = await supabase
      .from("profiles")
      .select("phone_normalized, phone_verified_at")
      .eq("user_id", userId)
      .maybeSingle();

    const normalized = profile?.phone_normalized || "";
    if (!normalized) {
      return json({ error: "Cadastre e salve seu número antes de confirmar.", code: "no_phone" });
    }
    if (profile?.phone_verified_at) {
      return json({ already_verified: true, tail: normalized.slice(-4) });
    }

    const { data: phoneBlocked } = await supabase.rpc("is_identifier_blocked", {
      _email: null,
      _phone: normalized,
    });
    if (phoneBlocked === true) {
      return json({ error: "Não foi possível concluir. Tente novamente mais tarde.", code: "blocked" });
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    // Só conta desafios efetivamente enviados: os que falharam no envio são
    // apagados no rollback, então nunca queimam a cota do usuário.
    const { data: recentPhone } = await supabase
      .from("phone_login_codes")
      .select("created_at")
      .eq("phone_normalized", normalized)
      .eq("purpose", PURPOSE)
      .gte("created_at", hourAgo)
      .order("created_at", { ascending: true });
    if ((recentPhone?.length ?? 0) >= MAX_PER_PHONE_HOUR) {
      const oldest = new Date(recentPhone![0].created_at).getTime();
      const retryAfter = Math.max(1, Math.ceil((oldest + 60 * 60 * 1000 - Date.now()) / 1000));
      return json({
        error: `Você já pediu ${MAX_PER_PHONE_HOUR} códigos na última hora. Aguarde para pedir outro — dá para confirmar depois, sem travar nada.`,
        code: "rate_limited",
        retry_after_seconds: retryAfter,
      });
    }

    const { count: ipCount } = await supabase
      .from("phone_login_codes")
      .select("id", { count: "exact", head: true })
      .eq("requester_ip", ip)
      .eq("purpose", PURPOSE)
      .gte("created_at", hourAgo);
    if ((ipCount ?? 0) >= MAX_PER_IP_HOUR) {
      return json({
        error: "Muitos pedidos de código a partir desta conexão. Tente de novo daqui a pouco.",
        code: "rate_limited",
        retry_after_seconds: 900,
      });
    }

    const code = generateCode();
    const { data: challenge, error: insertError } = await supabase.from("phone_login_codes").insert({
      phone_normalized: normalized,
      code_hash: await sha256(code),
      expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
      requester_ip: ip,
      purpose: PURPOSE,
    }).select("id").single();
    if (insertError || !challenge) {
      console.error("[phone-verify-request] challenge_insert_failed", insertError?.message);
      return json({ error: "Não consegui preparar o código agora. Tente novamente.", code: "internal" });
    }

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
      const { error: cleanupError } = await supabase.from("phone_login_codes").delete().eq("id", challenge.id);
      if (cleanupError) console.error("[phone-verify-request] challenge_cleanup_failed", cleanupError.message);
      console.error("[phone-verify-request] evolution_not_configured");
      return json({ error: "O envio pelo WhatsApp está indisponível agora. Tente de novo em instantes — isso não consumiu sua cota.", code: "send_unavailable" });
    }

    const text = [
      `🔐 Seu código de confirmação Axia é *${code}*`,
      "",
      "Digite ele no app para confirmar que este WhatsApp é seu.",
      "Vale por 10 minutos.",
      "",
      "_Se não foi você que pediu, é só ignorar esta mensagem._",
    ].join("\n");

    const res = await fetch(sendUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: evolutionKey },
      body: JSON.stringify({ number: normalized, text }),
    });
    if (!res.ok) {
      const { error: cleanupError } = await supabase.from("phone_login_codes").delete().eq("id", challenge.id);
      if (cleanupError) console.error("[phone-verify-request] challenge_cleanup_failed", cleanupError.message);
      console.error("[phone-verify-request] send_failed", res.status);
      return json({ error: "O envio pelo WhatsApp está indisponível agora. Tente de novo em instantes — isso não consumiu sua cota.", code: "send_unavailable" });
    }
    await res.text().catch(() => "");

    const { error: invalidateError } = await supabase
      .from("phone_login_codes")
      .update({ consumed_at: new Date().toISOString() })
      .eq("phone_normalized", normalized)
      .eq("purpose", PURPOSE)
      .is("consumed_at", null)
      .neq("id", challenge.id);
    if (invalidateError) {
      console.error("[phone-verify-request] previous_challenges_invalidate_failed", invalidateError.message);
    }

    console.log("[phone-verify-request] code_sent", { tail: normalized.slice(-4) });
    return json({ sent: true, tail: normalized.slice(-4) });
  } catch (err) {
    console.error("[phone-verify-request] error", err);
    return json({ error: "Erro interno. Tente novamente." }, 500);
  }
});
