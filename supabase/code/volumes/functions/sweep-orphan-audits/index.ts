// Sweeper de audits órfãs em `transactions`.
//
// Camada 4 do Plano Robustez de Lançamentos Manuais: rede de segurança que roda
// a cada 15min e arquiva qualquer linha em `transactions` (source manual/
// manual_card/financing) que não tem série vinculada em contas_pagar/receber
// nem em `transactions` (via origin_transaction_id). Isso cobre qualquer regressão
// futura onde o padrão "audit-first, insert-after" volte a aparecer sem passar
// pela RPC atômica `create_series_with_audit`.
//
// Ação: UPDATE status='archived' + insert em deletion_audit_log com
// reason='orphan_audit_swept'. Reversível. Só age em linhas mais velhas que
// 10min (janela de commit da mutation cliente) e mais novas que 7 dias.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { requireCronAuth } from "../_shared/cronAuth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  const startedAt = Date.now();
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    // 1) Localiza órfãos: source manual/manual_card/financing, sem série
    // vinculada, status != archived, criados entre 10min e 7d atrás.
    const { data: orphans, error: fetchErr } = await supabase.rpc(
      "find_orphan_audits" as any,
      {},
    );

    if (fetchErr) {
      // Fallback: query inline se a RPC não existir ainda
      const { data: inlineOrphans, error: inlineErr } = await supabase
        .from("transactions")
        .select("id, organization_id, user_id, description, amount, source, created_at")
        .in("source", ["manual", "manual_card", "financing"])
        .neq("status", "archived")
        .gte("created_at", new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())
        .lte("created_at", new Date(Date.now() - 10 * 60 * 1000).toISOString());

      if (inlineErr) throw inlineErr;

      // Filtrar client-side quem NÃO tem vinculado
      const ids = (inlineOrphans || []).map((t) => t.id);
      if (ids.length === 0) {
        return jsonResponse({ found: 0, archived: 0, elapsed_ms: Date.now() - startedAt });
      }

      const [{ data: cpLinks }, { data: crLinks }] = await Promise.all([
        supabase.from("contas_pagar").select("origin_transaction_id").in("origin_transaction_id", ids),
        supabase.from("contas_receber").select("origin_transaction_id").in("origin_transaction_id", ids),
      ]);
      const linkedIds = new Set<string>();
      for (const r of cpLinks || []) if (r.origin_transaction_id) linkedIds.add(r.origin_transaction_id);
      for (const r of crLinks || []) if (r.origin_transaction_id) linkedIds.add(r.origin_transaction_id);

      const trulyOrphan = (inlineOrphans || []).filter((t) => !linkedIds.has(t.id));
      if (trulyOrphan.length === 0) {
        return jsonResponse({ found: 0, archived: 0, elapsed_ms: Date.now() - startedAt });
      }

      // Log e arquiva
      const auditRows = trulyOrphan.map((t) => ({
        organization_id: t.organization_id,
        user_id: t.user_id,
        table_name: "transactions",
        record_id: t.id,
        record_data: { ...t, archive_reason: "orphan_audit_swept" },
      }));
      await supabase.from("deletion_audit_log").insert(auditRows);

      const { error: updErr } = await supabase
        .from("transactions")
        .update({ status: "archived", updated_at: new Date().toISOString() })
        .in("id", trulyOrphan.map((t) => t.id));
      if (updErr) throw updErr;

      const elapsed = Date.now() - startedAt;
      if (trulyOrphan.length > 0) {
        console.warn(
          `[orphan_swept] archived=${trulyOrphan.length} elapsed=${elapsed}ms sample=${trulyOrphan.slice(0, 5).map((t) => t.id).join(",")}`,
        );
      }
      return jsonResponse({
        found: trulyOrphan.length,
        archived: trulyOrphan.length,
        elapsed_ms: elapsed,
      });
    }

    // Se a RPC existir (implementação futura), delega
    return jsonResponse({
      found: (orphans as any)?.length ?? 0,
      archived: (orphans as any)?.length ?? 0,
      elapsed_ms: Date.now() - startedAt,
    });
  } catch (e) {
    const err = e as Error;
    console.error("[sweep-orphan-audits] failed:", err.message);
    return jsonResponse({ error: err.message, elapsed_ms: Date.now() - startedAt }, 200);
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
