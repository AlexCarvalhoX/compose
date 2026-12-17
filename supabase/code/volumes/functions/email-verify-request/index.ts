import { sendAppEmail } from '../_shared/appEmail.ts'
/**
 * email-verify-request — confirmação do e-mail do próprio usuário (passo 1).
 *
 * Por que existe: um e-mail errado no cadastro faz avisos de cobrança, recibos
 * e alertas sumirem sem ninguém perceber. Um código no ato prova o endereço.
 *
 * Regras (não afrouxar):
 *  - Exige usuário logado (JWT). O código só vai para o e-mail do PRÓPRIO
 *    usuário autenticado — nunca para um endereço arbitrário.
 *  - Código de 6 dígitos, 10 minutos, uso único, guardado só como hash SHA-256.
 *  - Máximo 3 pedidos por hora por e-mail e 10 por hora por IP.
 *  - Nada aqui bloqueia o acesso do usuário: confirmar é opcional e a qualquer
 *    momento.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PER_EMAIL_HOUR = 3;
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

/** Mostra só o suficiente pra pessoa reconhecer o endereço: ma***@gmail.com */
function maskEmail(email: string): string {
  const [user, domain] = email.split("@");
  if (!domain) return email;
  const head = user.slice(0, 2);
  return `${head}${"*".repeat(Math.max(1, user.length - 2))}@${domain}`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Faça login para confirmar seu e-mail." }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: userRes } = await supabase.auth.getUser(token);
    const user = userRes?.user;
    if (!user?.id) return json({ error: "Sessão expirada. Entre de novo e tente." }, 401);

    const email = (user.email || "").trim().toLowerCase();
    if (!email) return json({ error: "Sua conta não tem e-mail cadastrado.", code: "no_email" });

    const { data: profile } = await supabase
      .from("profiles")
      .select("full_name, email_verified_at")
      .eq("user_id", user.id)
      .maybeSingle();

    if (profile?.email_verified_at) {
      return json({ already_verified: true, masked: maskEmail(email) });
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    // Só conta desafios efetivamente enviados: os que falharam no envio são
    // apagados no rollback, então nunca queimam a cota do usuário.
    const { data: recentEmail } = await supabase
      .from("email_verify_codes")
      .select("created_at")
      .eq("email", email)
      .gte("created_at", hourAgo)
      .order("created_at", { ascending: true });
    if ((recentEmail?.length ?? 0) >= MAX_PER_EMAIL_HOUR) {
      const oldest = new Date(recentEmail![0].created_at).getTime();
      const retryAfter = Math.max(1, Math.ceil((oldest + 60 * 60 * 1000 - Date.now()) / 1000));
      return json({
        error: `Você já pediu ${MAX_PER_EMAIL_HOUR} códigos na última hora. Aguarde um pouco — dá pra confirmar depois, sem travar nada.`,
        code: "rate_limited",
        retry_after_seconds: retryAfter,
      });
    }

    const { count: ipCount } = await supabase
      .from("email_verify_codes")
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

    const code = generateCode();
    const { data: challenge, error: insertError } = await supabase
      .from("email_verify_codes")
      .insert({
        user_id: user.id,
        email,
        code_hash: await sha256(code),
        expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
        requester_ip: ip,
      })
      .select("id")
      .single();
    if (insertError || !challenge) {
      console.error("[email-verify-request] challenge_insert_failed", insertError?.message);
      return json({ error: "Não consegui preparar o código agora. Tente novamente.", code: "internal" });
    }

    const firstName = (profile?.full_name || "").trim().split(/\s+/)[0] || undefined;
    const sendResult = await sendAppEmail({
          templateName: "email-verify-code",
          recipientEmail: email,
          idempotencyKey: `email-verify-${challenge.id}`,
          templateData: { name: firstName, code },
        });

    const sendFailed = !sendResult.sent;
    if (sendFailed) {
      const { error: cleanupError } = await supabase
        .from("email_verify_codes")
        .delete()
        .eq("id", challenge.id);
      if (cleanupError) console.error("[email-verify-request] challenge_cleanup_failed", cleanupError.message);
      const failureReason = sendResult.sent ? null : sendResult.reason;
      console.error("[email-verify-request] send_failed", failureReason);
      const suppressed = failureReason === "recipient_suppressed";
      return json({
        error: suppressed
          ? "Esse endereço está bloqueado para envios (deu erro nas últimas tentativas). Fale com o suporte pra liberar."
          : "O envio do e-mail está indisponível agora. Tente de novo em instantes — isso não consumiu sua cota.",
        code: suppressed ? "suppressed" : "send_unavailable",
      });
    }

    const { error: invalidateError } = await supabase
      .from("email_verify_codes")
      .update({ consumed_at: new Date().toISOString() })
      .eq("email", email)
      .is("consumed_at", null)
      .neq("id", challenge.id);
    if (invalidateError) {
      console.error("[email-verify-request] previous_challenges_invalidate_failed", invalidateError.message);
    }

    console.log("[email-verify-request] code_sent", { masked: maskEmail(email) });
    return json({ sent: true, masked: maskEmail(email) });
  } catch (err) {
    console.error("[email-verify-request] error", err);
    return json({ error: "Erro interno. Tente novamente." }, 500);
  }
});
