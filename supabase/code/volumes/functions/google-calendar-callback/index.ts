import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { DEFAULT_APP_ORIGIN, resolveAllowedOrigin } from "../_shared/allowedOrigins.ts";

const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID")!;
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CALENDAR_CLIENT_SECRET")!;
const PUBLIC_SUPABASE_URL = (Deno.env.get("PUBLIC_SUPABASE_URL") || Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
const REDIRECT_URI = `${PUBLIC_SUPABASE_URL}/functions/v1/google-calendar-callback`;
const FALLBACK_APP_URL = DEFAULT_APP_ORIGIN;

function redirectTo(baseUrl: string, status: string, reason?: string) {
  const safeOrigin = resolveAllowedOrigin(baseUrl);
  const url = new URL(`${safeOrigin}/configuracoes`);
  url.searchParams.set("tab", "google-agenda");
  url.searchParams.set("gcal", status);
  if (reason) url.searchParams.set("reason", reason);
  return Response.redirect(url.toString(), 302);
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const nonce = url.searchParams.get("state");
  const error = url.searchParams.get("error");

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  let appUrl = FALLBACK_APP_URL;

  if (error) {
    console.warn("Google OAuth denied:", error);
    return redirectTo(appUrl, "error", error === "access_denied" ? "acesso_negado" : error);
  }

  if (!code || !nonce) {
    console.error("Missing code or state");
    return redirectTo(appUrl, "error", "parametros_ausentes");
  }

  try {
    // 1. Validate state
    const { data: stateRecord, error: stateErr } = await supabase
      .from("oauth_states")
      .select("*")
      .eq("nonce", nonce)
      .eq("consumed", false)
      .maybeSingle();

    if (stateErr || !stateRecord) {
      console.error("Invalid OAuth state:", stateErr?.message || "not found", "nonce:", nonce);
      return redirectTo(appUrl, "error", "state_invalido");
    }

    appUrl = resolveAllowedOrigin(stateRecord.return_url);

    // Check expiration
    if (new Date(stateRecord.expires_at) < new Date()) {
      console.error("OAuth state expired for user", stateRecord.user_id);
      await supabase.from("oauth_states").update({ consumed: true }).eq("id", stateRecord.id);
      return redirectTo(appUrl, "error", "sessao_expirada");
    }

    // Consume state (single-use)
    await supabase.from("oauth_states").update({ consumed: true }).eq("id", stateRecord.id);

    const { user_id, org_id } = stateRecord;
    if (!user_id || !org_id) {
      console.error("State missing user_id or org_id");
      return redirectTo(appUrl, "error", "state_incompleto");
    }

    console.log(`OAuth callback: user=${user_id} org=${org_id}`);

    // 2. Exchange code for tokens
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: "authorization_code",
      }),
    });

    const tokens = await tokenRes.json();
    if (!tokenRes.ok || !tokens.access_token) {
      console.error("Token exchange failed:", JSON.stringify(tokens));
      return redirectTo(appUrl, "error", "falha_token");
    }

    console.log(`Token exchange success. Has refresh_token: ${!!tokens.refresh_token}`);

    // 3. Save tokens — org-level connection
    const expiresAt = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString();

    // A conexão é da PESSOA dentro do espaço: (organization_id, user_id).
    // Nunca sobrescrever a linha de outro membro da mesma organização.
    const { data: existing } = await supabase
      .from("google_calendar_tokens")
      .select("id, refresh_token")
      .eq("organization_id", org_id)
      .eq("user_id", user_id)
      .maybeSingle();

    if (existing) {
      // Update da própria conexão — user_id não é mutável aqui
      const updateData: Record<string, unknown> = {
        access_token: tokens.access_token,
        expires_at: expiresAt,
      };
      // Only overwrite refresh_token if Google sent a new one
      if (tokens.refresh_token) {
        updateData.refresh_token = tokens.refresh_token;
      }
      const { error: updateErr } = await supabase
        .from("google_calendar_tokens")
        .update(updateData)
        .eq("id", existing.id);

      if (updateErr) {
        console.error("Update token error:", updateErr);
        return redirectTo(appUrl, "error", "falha_salvar");
      }
    } else {
      // Primeira conexão desta pessoa: sem refresh_token não há como renovar depois
      if (!tokens.refresh_token) {
        console.error("No refresh_token on first connection for user", user_id);
        return redirectTo(appUrl, "error", "reautorizacao_necessaria");
      }

      const { error: insertErr } = await supabase
        .from("google_calendar_tokens")
        .insert({
          organization_id: org_id,
          user_id,
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          expires_at: expiresAt,
          calendar_id: "primary",
        });

      if (insertErr) {
        console.error("Insert token error:", insertErr);
        return redirectTo(appUrl, "error", "falha_salvar");
      }
    }

    console.log(`Google Calendar tokens saved for org=${org_id} by user=${user_id}`);
    return redirectTo(appUrl, "success");
  } catch (err) {
    console.error("Callback error:", err);
    return redirectTo(appUrl, "error", "erro_interno");
  }
});
