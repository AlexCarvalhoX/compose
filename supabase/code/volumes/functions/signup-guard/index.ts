/**
 * signup-guard — proteção de cadastro sem depender de telefone obrigatório.
 *
 * Dois modos:
 *  - action='check' (antes do signUp): confere bloqueio selado de e-mail
 *    (`is_identifier_blocked`), aplica limite de tentativas por rede (IP hash)
 *    e por aparelho (`device_id`), e registra a tentativa em `signup_attempts`.
 *  - action='link' (logo após o signUp, autenticado): associa `user_id` à
 *    tentativa recente para o painel admin enxergar concentrações na mesma rede.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const MAX_PER_IP_HOUR = 5;
const MAX_PER_IP_DAY = 12;
const MAX_PER_DEVICE_DAY = 5;
const BLOCKED_MSG = "Não foi possível concluir. Tente novamente mais tarde.";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function hashIp(ip: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`axia-ip:${ip}`));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
}

function extractIp(req: Request): string {
  return (
    req.headers.get("cf-connecting-ip")?.trim() ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({})) as {
      action?: string;
      email?: string;
      device_id?: string;
      attempt_id?: string;
    };

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const ip = extractIp(req);
    const ipHash = await hashIp(ip);
    const deviceId = typeof body.device_id === "string" ? body.device_id.trim().slice(0, 80) || null : null;

    if (body.action === "link") {
      const authHeader = req.headers.get("Authorization") || "";
      const token = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (!token) return json({ linked: false });
      const { data: userRes } = await supabase.auth.getUser(token);
      const userId = userRes?.user?.id;
      if (!userId) return json({ linked: false });
      const userDomain = (userRes?.user?.email ?? "").split("@")[1]?.toLowerCase() || null;

      const attemptId = typeof body.attempt_id === "string" ? body.attempt_id.trim() : "";
      if (attemptId) {
        // Só liga a tentativa da MESMA pessoa: mesmo domínio de e-mail, últimos
        // 7 dias e mesmo IP ou mesmo aparelho. Id solto no corpo não basta.
        const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
        let q = supabase
          .from("signup_attempts")
          .update({ user_id: userId }, { count: "exact" })
          .eq("id", attemptId)
          .is("user_id", null)
          .gte("created_at", weekAgo);
        if (userDomain) q = q.eq("email_domain", userDomain);
        const safeDevice = deviceId && /^[A-Za-z0-9_-]+$/.test(deviceId) ? deviceId : null;
        q = safeDevice ? q.or(`ip_hash.eq.${ipHash},device_id.eq.${safeDevice}`) : q.eq("ip_hash", ipHash);
        const { count } = await q;
        return json({ linked: (count ?? 0) > 0 });
      }

      // Fallback para login social (Google/Apple) no 1º acesso sem attempt prévio
      const email = (userRes?.user?.email || "").trim().toLowerCase();
      const domain = email.includes("@") ? email.split("@")[1]?.slice(0, 80) || null : null;
      await supabase.from("signup_attempts").insert({
        ip_hash: ipHash,
        device_id: deviceId,
        email_domain: domain,
        user_id: userId,
        blocked: false,
      });
      return json({ linked: true });
    }

    // action === 'check' (padrão antes de criar conta)
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const domain = email.includes("@") ? email.split("@")[1]?.slice(0, 80) || null : null;

    if (email) {
      const { data: isBlocked } = await supabase.rpc("is_identifier_blocked", {
        _email: email,
        _phone: null,
      });
      if (isBlocked === true) {
        await supabase.from("signup_attempts").insert({
          ip_hash: ipHash,
          device_id: deviceId,
          email_domain: domain,
          blocked: true,
        });
        return json({ allowed: false, reason: "blocked", message: BLOCKED_MSG });
      }
    }

    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const [{ count: ipHour }, { count: ipDay }, deviceRes] = await Promise.all([
      supabase
        .from("signup_attempts")
        .select("id", { count: "exact", head: true })
        .eq("ip_hash", ipHash)
        .gte("created_at", hourAgo),
      supabase
        .from("signup_attempts")
        .select("id", { count: "exact", head: true })
        .eq("ip_hash", ipHash)
        .gte("created_at", dayAgo),
      deviceId
        ? supabase
            .from("signup_attempts")
            .select("id", { count: "exact", head: true })
            .eq("device_id", deviceId)
            .gte("created_at", dayAgo)
        : Promise.resolve({ count: 0 }),
    ]);

    const deviceDay = deviceRes.count ?? 0;
    if ((ipHour ?? 0) >= MAX_PER_IP_HOUR || (ipDay ?? 0) >= MAX_PER_IP_DAY || deviceDay >= MAX_PER_DEVICE_DAY) {
      await supabase.from("signup_attempts").insert({
        ip_hash: ipHash,
        device_id: deviceId,
        email_domain: domain,
        blocked: true,
      });
      return json({
        allowed: false,
        reason: "rate_limited",
        message: "Muitas tentativas de cadastro a partir desta rede ou aparelho. Aguarde um pouco e tente novamente.",
      });
    }

    const { data: inserted } = await supabase
      .from("signup_attempts")
      .insert({
        ip_hash: ipHash,
        device_id: deviceId,
        email_domain: domain,
        blocked: false,
      })
      .select("id")
      .maybeSingle();

    return json({ allowed: true, attempt_id: inserted?.id ?? null });
  } catch (err) {
    console.error("[signup-guard] error", err);
    // Fail-open em erro transitório de infraestrutura para não travar cadastros legítimos
    return json({ allowed: true, attempt_id: null });
  }
});