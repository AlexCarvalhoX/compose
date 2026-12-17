// Edge function: export-user-data
// Generates a ZIP with CSVs of all user/org data + README, uploads to data-exports bucket
// Returns a signed URL valid for 7 days. LGPD compliance.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// Tables to export. Most are org-scoped; profile/user_roles are user-scoped.
const ORG_TABLES = [
  "transactions",
  "contas_pagar",
  "contas_receber",
  "credit_cards",
  "categorias",
  "subcategorias",
  "goals",
  "goal_contributions",
  "budgets",
  "investments",
  "investment_contributions",
  "investment_dividends",
  "payment_history",
  "classification_rules",
  "whatsapp_user_facts",
  "calendar_events",
  "notifications",
  "balance_adjustments",
];
const USER_TABLES = ["profiles"];

function toCsv(rows: any[]): string {
  if (!rows || rows.length === 0) return "";
  const cols = Array.from(
    rows.reduce((acc: Set<string>, r) => {
      Object.keys(r ?? {}).forEach((k) => acc.add(k));
      return acc;
    }, new Set<string>()),
  );
  const esc = (v: any) => {
    if (v === null || v === undefined) return "";
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

// Minimal ZIP writer (store, no compression) — avoids extra deps.
async function makeZip(files: { name: string; content: string }[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  // CRC32 table
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (b: Uint8Array) => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < b.length; i++) c = (c >>> 8) ^ crcTable[(c ^ b[i]) & 0xFF];
    return (c ^ 0xFFFFFFFF) >>> 0;
  };

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const data = enc.encode(f.content);
    const crc = crc32(data);
    const size = data.length;

    // Local file header
    const lh = new Uint8Array(30 + nameBytes.length);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);  // version
    dv.setUint16(6, 0, true);   // flags
    dv.setUint16(8, 0, true);   // method=store
    dv.setUint16(10, 0, true);  // mod time
    dv.setUint16(12, 0, true);  // mod date
    dv.setUint32(14, crc, true);
    dv.setUint32(18, size, true);
    dv.setUint32(22, size, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    chunks.push(lh);
    chunks.push(data);

    // Central directory entry
    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, 0, true);
    cdv.setUint16(14, 0, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, size, true);
    cdv.setUint32(24, size, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += lh.length + data.length;
  }

  const centralSize = central.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  for (const c of central) { out.set(c, p); p += c.length; }
  out.set(eocd, p);
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return json({ ok: false, error: "missing_authorization" }, 200);

    const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } });
    const { data: userData, error: uErr } = await userClient.auth.getUser();
    if (uErr || !userData?.user) return json({ ok: false, error: "invalid_session" }, 200);
    const userId = userData.user.id;
    const userEmail = userData.user.email;

    const admin = createClient(supabaseUrl, serviceKey);

    const { data: profile } = await admin
      .from("profiles")
      .select("organization_id")
      .eq("user_id", userId)
      .maybeSingle();

    const orgId = profile?.organization_id;
    if (!orgId) return json({ ok: false, error: "no_org" }, 200);

    const files: { name: string; content: string }[] = [];

    files.push({
      name: "LEIA-ME.txt",
      content: [
        "EXPORTAÇÃO DE DADOS — AXIA",
        "============================",
        `Usuário: ${userEmail ?? userId}`,
        `Organização: ${orgId}`,
        `Gerado em: ${new Date().toISOString()}`,
        "",
        "Este pacote contém uma cópia completa dos seus dados na Axia em formato CSV.",
        "Você pode abrir cada arquivo no Excel, Google Sheets, Numbers ou qualquer editor.",
        "",
        "Arquivos incluídos:",
        ...ORG_TABLES.map((t) => `  - ${t}.csv — registros da organização`),
        ...USER_TABLES.map((t) => `  - ${t}.csv — registros do seu usuário`),
        "",
        "Observação LGPD: você tem direito a portar seus dados a qualquer momento.",
        "Em caso de dúvida, escreva para suporte@app-axia.com.br.",
      ].join("\n"),
    });

    for (const t of ORG_TABLES) {
      try {
        // Lê com a sessão da pessoa: as regras de acesso do banco decidem o que ela pode ver.
        const { data } = await userClient.from(t).select("*").eq("organization_id", orgId);
        files.push({ name: `${t}.csv`, content: toCsv(data || []) });
      } catch (e) {
        files.push({ name: `${t}.csv`, content: `# erro ao exportar: ${(e as Error).message}` });
      }
    }
    for (const t of USER_TABLES) {
      try {
        const { data } = await userClient.from(t).select("*").eq("user_id", userId);
        files.push({ name: `${t}.csv`, content: toCsv(data || []) });
      } catch (e) {
        files.push({ name: `${t}.csv`, content: `# erro: ${(e as Error).message}` });
      }
    }

    const zip = await makeZip(files);
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const path = `${orgId}/axia-export-${ts}.zip`;

    const { error: upErr } = await admin.storage.from("data-exports").upload(path, zip, {
      contentType: "application/zip",
      upsert: true,
    });
    if (upErr) return json({ ok: false, error: "upload_failed", details: upErr.message }, 200);

    // 7-day signed URL
    const { data: signed, error: signErr } = await admin.storage
      .from("data-exports")
      .createSignedUrl(path, 60 * 60 * 24 * 7);
    if (signErr || !signed?.signedUrl) return json({ ok: false, error: "sign_failed" }, 200);

    // Audit
    try {
      await admin.from("deletion_audit_log").insert({
        entity_type: "data_export",
        entity_id: orgId,
        deleted_by: userId,
        reason: "user_requested_export",
        metadata: { path, files: files.length, size_bytes: zip.length },
      });
    } catch (_) { /* non-fatal */ }

    return json({ ok: true, url: signed.signedUrl, expires_in_days: 7, files: files.length });
  } catch (e) {
    console.error("[export-user-data] error", e);
    return json({ ok: false, error: "unexpected", details: String((e as Error)?.message ?? e) }, 200);
  }
});
