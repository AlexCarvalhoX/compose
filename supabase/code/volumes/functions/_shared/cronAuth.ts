// Shared auth guard for internal/cron-only edge functions.
// Accepts ANY of:
//  - Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>   (cron / server-to-server)
//  - x-cron-secret: <CRON_SECRET>                         (cron, if configured)
//  - Authorization: Bearer <JWT de usuário com papel sys_admin> (botão do painel)
//
// 21/08/2026 — ataque simulado: o ramo "qualquer usuário logado" deixava uma
// conta comum rodar `monitor-db-health` (200, telemetria de infra) e
// `monitor-whatsapp-slo` (200, alerta disparado). Rotina interna é interna:
// agora o usuário precisa ser sys_admin, verificado no banco via has_role.
// Returns null when authorized, or a Response (401) when not.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { extractBearer, safeEqual } from "./safeEqual.ts";

export async function requireCronAuth(
  req: Request,
  corsHeaders: Record<string, string> = {},
): Promise<Response | null> {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const cronSecret = Deno.env.get("CRON_SECRET") || "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  // Alguns projetos expõem só a publishable key; sem esse fallback o JWT de
  // usuário nunca era validado e o painel recebia 401 no "Testar agora".
  const verifyKey = Deno.env.get("SUPABASE_ANON_KEY")
    || Deno.env.get("SUPABASE_PUBLISHABLE_KEY")
    || serviceKey;

  const bearer = extractBearer(req);
  const cronHeader = req.headers.get("x-cron-secret") || "";

  if (safeEqual(bearer, serviceKey)) return null;
  if (safeEqual(cronHeader, cronSecret)) return null;

  // Único caminho humano: administrador do sistema, provado pelo banco.
  // PROIBIDO voltar a aceitar "qualquer usuário válido" aqui.
  if (bearer && supabaseUrl && verifyKey) {
    try {
      const sb = createClient(supabaseUrl, verifyKey);
      const { data, error } = await sb.auth.getUser(bearer);
      const userId = !error ? data?.user?.id : null;
      if (userId && serviceKey) {
        const admin = createClient(supabaseUrl, serviceKey);
        const { data: isAdmin } = await admin.rpc("has_role", {
          _user_id: userId,
          _role: "sys_admin",
        });
        if (isAdmin === true) return null;
      }
    } catch {
      // fall through to 401
    }
  }

  return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
    status: 401,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

