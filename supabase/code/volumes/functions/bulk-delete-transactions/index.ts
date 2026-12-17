// Bulk delete batched no servidor.
// Substitui o loop sequencial do FE em /transacoes — 1 round-trip vs N×10.
//
// Pipeline:
//   1. Busca transactions + linked contas_pagar/contas_receber (via origin_transaction_id)
//   2. Expande séries (recurrence_group_id) das contas linked
//   3. Snapshot único em deletion_audit_log
//   4. 3 DELETEs em batch com .in('id', [...])
//
// Sempre retorna 200 com JSON estruturado (Core memory: Edge Functions).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface ReqBody {
  organization_id: string;
  transaction_ids: string[];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader) {
      return jsonResponse({ ok: false, error: "missing_auth" }, 200);
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { global: { headers: { Authorization: authHeader } } },
    );

    // valida user
    const { data: userData, error: userErr } = await supabase.auth.getUser(
      authHeader.replace(/^Bearer\s+/i, ""),
    );
    if (userErr || !userData?.user) {
      return jsonResponse({ ok: false, error: "invalid_auth" }, 200);
    }
    const userId = userData.user.id;

    const body = (await req.json().catch(() => null)) as ReqBody | null;
    if (!body?.organization_id || !Array.isArray(body.transaction_ids) || body.transaction_ids.length === 0) {
      return jsonResponse({ ok: false, error: "invalid_payload" }, 200);
    }
    if (body.transaction_ids.length > 500) {
      return jsonResponse({ ok: false, error: "too_many_ids", max: 500 }, 200);
    }

    const orgId = body.organization_id;
    const txIds = Array.from(new Set(body.transaction_ids));

    // Verifica que o user pertence à org (evita cross-tenant delete)
    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", userId)
      .single();
    if (!profile || (profile as any).organization_id !== orgId) {
      return jsonResponse({ ok: false, error: "forbidden" }, 200);
    }

    // 1) Snapshot transactions
    const { data: txRows } = await supabase
      .from("transactions")
      .select("*")
      .eq("organization_id", orgId)
      .in("id", txIds);

    const validTxIds = (txRows ?? []).map((r: any) => r.id);
    if (validTxIds.length === 0) {
      return jsonResponse({ ok: true, deleted: 0, linked: 0 }, 200);
    }

    // A função usa a mesma decisão das policies: dono do espaço, autor do
    // lançamento ou membro com permissão explícita. Nunca basta só pertencer.
    const authorIds = Array.from(new Set((txRows ?? []).map((r: any) => r.user_id).filter(Boolean))) as string[];
    for (const authorId of authorIds) {
      const { data: canDelete, error: permissionErr } = await supabase.rpc(
        "can_delete_org_entry",
        { _org_id: orgId, _author_id: authorId },
      );
      if (permissionErr || canDelete !== true) {
        return jsonResponse({ ok: false, error: "forbidden" }, 200);
      }
    }

    // 2) Linked contas_pagar/receber via FK direto
    const [{ data: cpPrimary }, { data: crPrimary }] = await Promise.all([
      supabase
        .from("contas_pagar")
        .select("*")
        .eq("organization_id", orgId)
        .in("origin_transaction_id", validTxIds),
      supabase
        .from("contas_receber")
        .select("*")
        .eq("organization_id", orgId)
        .in("origin_transaction_id", validTxIds),
    ]);

    // 3) Expande séries
    const cpGroupIds = Array.from(
      new Set((cpPrimary ?? []).map((r: any) => r.recurrence_group_id).filter(Boolean)),
    ) as string[];
    const crGroupIds = Array.from(
      new Set((crPrimary ?? []).map((r: any) => r.recurrence_group_id).filter(Boolean)),
    ) as string[];

    let cpAll = cpPrimary ?? [];
    let crAll = crPrimary ?? [];

    if (cpGroupIds.length > 0) {
      const { data: extras } = await supabase
        .from("contas_pagar")
        .select("*")
        .eq("organization_id", orgId)
        .in("recurrence_group_id", cpGroupIds);
      const seen = new Set(cpAll.map((r: any) => r.id));
      for (const r of extras ?? []) {
        if (!seen.has((r as any).id)) {
          cpAll.push(r);
          seen.add((r as any).id);
        }
      }
    }
    if (crGroupIds.length > 0) {
      const { data: extras } = await supabase
        .from("contas_receber")
        .select("*")
        .eq("organization_id", orgId)
        .in("recurrence_group_id", crGroupIds);
      const seen = new Set(crAll.map((r: any) => r.id));
      for (const r of extras ?? []) {
        if (!seen.has((r as any).id)) {
          crAll.push(r);
          seen.add((r as any).id);
        }
      }
    }

    // 4) Audit log único (Core memory: log to deletion_audit_log)
    const auditRows: any[] = [];
    for (const r of cpAll) {
      auditRows.push({
        organization_id: orgId,
        user_id: userId,
        table_name: "contas_pagar",
        record_id: (r as any).id,
        record_data: r,
      });
    }
    for (const r of crAll) {
      auditRows.push({
        organization_id: orgId,
        user_id: userId,
        table_name: "contas_receber",
        record_id: (r as any).id,
        record_data: r,
      });
    }
    for (const r of txRows ?? []) {
      auditRows.push({
        organization_id: orgId,
        user_id: userId,
        table_name: "transactions",
        record_id: (r as any).id,
        record_data: r,
      });
    }
    if (auditRows.length > 0) {
      // Chunk de 500 pra evitar payload gigante
      for (let i = 0; i < auditRows.length; i += 500) {
        await supabase.from("deletion_audit_log" as any).insert(auditRows.slice(i, i + 500));
      }
    }

    // 5) Deletes batched (Core memory: verify affected_rows > 0)
    let cpDeleted = 0;
    let crDeleted = 0;
    let txDeleted = 0;

    if (cpAll.length > 0) {
      const ids = cpAll.map((r: any) => r.id);
      const { data: del, error } = await supabase
        .from("contas_pagar")
        .delete()
        .in("id", ids)
        .select("id");
      if (error) return jsonResponse({ ok: false, error: "delete_cp_failed", detail: error.message }, 200);
      cpDeleted = del?.length ?? 0;
    }
    if (crAll.length > 0) {
      const ids = crAll.map((r: any) => r.id);
      const { data: del, error } = await supabase
        .from("contas_receber")
        .delete()
        .in("id", ids)
        .select("id");
      if (error) return jsonResponse({ ok: false, error: "delete_cr_failed", detail: error.message }, 200);
      crDeleted = del?.length ?? 0;
    }
    {
      const { data: del, error } = await supabase
        .from("transactions")
        .delete()
        .in("id", validTxIds)
        .select("id");
      if (error) return jsonResponse({ ok: false, error: "delete_tx_failed", detail: error.message }, 200);
      txDeleted = del?.length ?? 0;
    }

    return jsonResponse({
      ok: true,
      deleted: txDeleted,
      linked: cpDeleted + crDeleted,
      cp_deleted: cpDeleted,
      cr_deleted: crDeleted,
      requested: txIds.length,
    });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: "unexpected", detail: err instanceof Error ? err.message : String(err) },
      200,
    );
  }
});
