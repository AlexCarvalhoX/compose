// storage-verify-upload — o arquivo se prova pelos BYTES no servidor.
//
// 21/08/2026 — ataque simulado: com uma conta comum subi um executável
// (bytes MZ) e uma página com script, ambos declarados como image/png,
// direto na API — aceitos com 200. A conferência por bytes existia, mas
// morava SÓ no navegador (src/lib/safeUpload.ts), e a lista do bucket só
// confere o tipo declarado no cabeçalho, não o conteúdo.
//
// Esta função baixa o início do objeto recém-criado, confere o magic number
// contra o content_type registrado em storage.objects e remove o objeto
// quando diverge. É chamada pelo cliente logo após o upload e serve de
// varredura para o que escapar da tela.
//
// Auth: chamável por usuário autenticado do PRÓPRIO bucket ou por
// serviço. Nunca abre para visitante.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { matchesSignature, FILE_MIME_ALLOWLIST } from "../_shared/security/fileSignature.ts";
import { safeEqual } from "../_shared/safeEqual.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !serviceKey) {
    return new Response(JSON.stringify({ ok: false, error: "config" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  if (!bearer) {
    return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  let body: { bucket?: string; path?: string };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "bad_request" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  const { bucket, path } = body;
  if (!bucket || !path) {
    return new Response(JSON.stringify({ ok: false, error: "missing_path" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // Valida assinatura do JWT antes de confiar no caller.
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")
    || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || serviceKey;
  const authClient = createClient(supabaseUrl, anonKey);
  let authedUser: string | null = null;
  if (!safeEqual(bearer, serviceKey)) {
    const { data: u, error: uErr } = await authClient.auth.getUser(bearer);
    if (uErr || !u?.user?.id) {
      return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    authedUser = u.user.id;
  }

  const admin = createClient(supabaseUrl, serviceKey);

  // Confere que o chamador tem direito ao objeto (dono por prefixo ou serviço).
  const { data: meta, error: metaErr } = await admin.storage
    .from(bucket)
    .info(path);
  if (metaErr || !meta) {
    return new Response(JSON.stringify({ ok: false, error: "not_found" }), {
      status: 404,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  // Lista fechada de buckets (auditoria 31/10/2026): bucket fora da lista é
  // recusado, para a função nunca apagar arquivo de bucket interno (ex.: wa-cases).
  const BUCKET_POLICY: Record<string, 'owner' | 'sys_admin'> = {
    'comprovantes': 'owner',
    'feedback-attachments': 'owner',
    'blog-assets': 'sys_admin',
  };
  const policy = BUCKET_POLICY[bucket];
  const forbidden = () => new Response(JSON.stringify({ ok: false, error: "forbidden" }), {
    status: 403,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
  if (!policy) return forbidden();

  if (authedUser) {
    if (policy === 'owner') {
      // Padrão do app: `{orgId}/{userId}/arquivo` ou `{userId}/arquivo`.
      if (!path.split('/').includes(authedUser)) return forbidden();
    } else {
      const { data: roleRow } = await admin
        .from('user_roles').select('role')
        .eq('user_id', authedUser).eq('role', 'sys_admin').maybeSingle();
      if (!roleRow) return forbidden();
    }
  }

  const declared = (meta.metadata?.mimetype as string) || meta.metadata?.contentType || "";
  if (!FILE_MIME_ALLOWLIST.includes(declared)) {
    // Não está nem na lista confiável — remove por padrão (estado fechado).
    await admin.storage.from(bucket).remove([path]);
    return new Response(
      JSON.stringify({ ok: false, error: "rejected", reason: "mime_not_allowed" }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  // Baixa só o início do arquivo (4 KB bastam pro magic number).
  const { data: blob, error: dlErr } = await admin.storage
    .from(bucket)
    .download(path, { transform: undefined });
  if (dlErr || !blob) {
    return new Response(JSON.stringify({ ok: false, error: "read_failed" }), {
      status: 502,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  const bytes = new Uint8Array(await blob.arrayBuffer()).subarray(0, 4096);

  if (!matchesSignature(declared, bytes)) {
    // O conteúdo não bate com o tipo declarado — remove o objeto.
    await admin.storage.from(bucket).remove([path]);
    return new Response(
      JSON.stringify({ ok: false, error: "rejected", reason: "signature_mismatch" }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  return new Response(
    JSON.stringify({ ok: true, path, mime: declared }),
    { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
  );
});
