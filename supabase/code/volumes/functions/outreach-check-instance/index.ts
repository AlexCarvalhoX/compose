// Verifica na Evolution API se a instância do outreach está conectada
// e atualiza `outreach_numbers.status` conforme resposta.
import { createClient } from "npm:@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return json({ error: "unauthorized" }, 401);
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );

    const token = authHeader.replace("Bearer ", "");
    const { data: claims, error: claimsError } = await supabase.auth.getClaims(token);
    if (claimsError || !claims?.claims?.sub) return json({ error: "unauthorized" }, 401);

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: isSysAdmin } = await admin.rpc("has_role", {
      _user_id: claims.claims.sub,
      _role: "sys_admin",
    });
    if (!isSysAdmin) return json({ error: "forbidden" }, 403);

    const { number_id } = await req.json();
    if (!number_id) return json({ error: "missing number_id" }, 400);

    const { data: num, error: numErr } = await admin
      .from("outreach_numbers")
      .select("id, evolution_instance")
      .eq("id", number_id)
      .maybeSingle();
    if (numErr || !num) return json({ error: "number_not_found" }, 404);
    if (!num.evolution_instance) return json({ error: "no_evolution_instance" }, 400);

    const evoUrl = Deno.env.get("OUTREACH_EVOLUTION_URL");
    const evoKey = Deno.env.get("OUTREACH_EVOLUTION_API_KEY");
    if (!evoUrl || !evoKey) return json({ error: "evolution_not_configured" }, 500);

    const url = `${evoUrl.replace(/\/$/, "")}/instance/connectionState/${encodeURIComponent(num.evolution_instance)}`;
    const resp = await fetch(url, {
      method: "GET",
      headers: { apikey: evoKey, "Content-Type": "application/json" },
    });
    const body = await resp.json().catch(() => ({}));

    if (!resp.ok) {
      return json({ error: "evolution_error", status: resp.status, body }, 200);
    }

    // Evolution retorna { instance: { instanceName, state: "open" | "close" | "connecting" } }
    const state: string = body?.instance?.state ?? body?.state ?? "unknown";
    const newStatus = state === "open" ? "conectado" : "desconectado";

    const patch: Record<string, unknown> = { status: newStatus };
    if (newStatus === "conectado") patch.connected_at = new Date().toISOString();

    await admin.from("outreach_numbers").update(patch).eq("id", num.id);

    // Leitura de volta do webhook configurado no provedor. HTTP 200 na gravação
    // não é prova: o que vale é o que a instância diz estar valendo.
    let webhook: Record<string, unknown> = { read: false };
    try {
      const wResp = await fetch(
        `${evoUrl.replace(/\/$/, "")}/webhook/find/${encodeURIComponent(num.evolution_instance)}`,
        { headers: { apikey: evoKey, "Content-Type": "application/json" } },
      );
      const wBody = await wResp.json().catch(() => ({}));
      const cfg = (wBody as any)?.webhook ?? wBody;
      const rawUrl = String((cfg as any)?.url ?? "");
      const cfgHeaders = (cfg as any)?.headers;
      const hasHeaderSecret = !!(
        cfgHeaders &&
        typeof cfgHeaders === "object" &&
        Object.entries(cfgHeaders as Record<string, unknown>).some(
          ([k, v]) => k.toLowerCase() === "x-outreach-secret" && typeof v === "string" && v.length > 0,
        )
      );
      const secretInUrl = /secret=/i.test(rawUrl);
      webhook = {
        read: true,
        http_status: wResp.status,
        enabled: (cfg as any)?.enabled ?? null,
        // nunca devolvemos o segredo
        url: rawUrl.replace(/secret=[^&]*/i, "secret=***"),
        points_to_us: rawUrl.includes("receive-outreach-whatsapp"),
        has_secret: hasHeaderSecret || secretInUrl,
        secret_in_url: secretInUrl,
        events: Array.isArray((cfg as any)?.events) ? (cfg as any).events : [],
      };
    } catch (e) {
      webhook = { read: false, error: String((e as any)?.message ?? e) };
    }

    return json({ state, status: newStatus, webhook });
  } catch (e) {
    return json({ error: "internal", message: String(e) }, 200);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
