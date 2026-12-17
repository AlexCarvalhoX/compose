import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

/**
 * Aplica no PRÓPRIO armazenamento a lista de tipos de arquivo aceitos.
 *
 * Por que existe: validar extensão só no navegador não vale nada — quem chama a
 * API direto sobe .exe/.html/.svg. A regra precisa morar no bucket, que é
 * servidor e não pode ser burlado. Não dá para fazer por migração (SQL em
 * storage.buckets é bloqueado), então a porta é esta função com chave de serviço.
 *
 * Tamanho NÃO é controle de segurança aqui: o teto é folgado (50 MB), só para
 * ninguém entupir o armazenamento.
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const GENEROUS_LIMIT = 50 * 1024 * 1024;

const DOCS = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
const IMAGES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

const POLICY: Record<string, { mimes: string[]; public: boolean }> = {
  "comprovantes": { mimes: DOCS, public: false },
  "feedback-attachments": { mimes: DOCS, public: false },
  "blog-assets": { mimes: IMAGES, public: true },
  "email-assets": { mimes: IMAGES, public: true },
  // Bancada interna: mídia crua do WhatsApp chega com mime parametrizado
  // ("audio/ogg; codecs=opus"), então aqui a lista é por família — o que
  // importa é continuar recusando executável e página.
  "wa-cases": { mimes: ["image/*", "audio/*", "application/pdf"], public: false },
  "data-exports": { mimes: ["application/json", "text/csv", "application/zip"], public: false },
};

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

    const results: Record<string, string> = {};
    for (const [bucket, cfg] of Object.entries(POLICY)) {
      const { error } = await admin.storage.updateBucket(bucket, {
        public: cfg.public,
        allowedMimeTypes: cfg.mimes,
        fileSizeLimit: GENEROUS_LIMIT,
      });
      results[bucket] = error ? `erro: ${error.message}` : "ok";
    }

    console.log("[ADMIN-HARDEN-STORAGE]", JSON.stringify(results));
    return json({ success: true, results });
  } catch (err) {
    return json({ error: (err as Error).message }, 200);
  }
});
