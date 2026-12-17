// Bulk delete batched de parcelas (contas_pagar / contas_receber).
// Substitui o loop sequencial do FE em /contas-receber, /contas-pagar, CardStatement.
//
// Pipeline:
//   1. Resolve registros alvo conforme o `mode` (single | future | all)
//   2. Snapshot único em deletion_audit_log (chunk 500)
//   3. DELETE em batch via .in('id', [...])
//   4. Para recorrência fixa em mode=future: desliga repetição (recorrente=false)
//   5. Cancela transações órfãs (origin_transaction_id sem parcelas restantes)
//
// Retorna 200 com JSON estruturado mesmo em erro (Core memory: Edge Functions).
// Pode usar EdgeRuntime.waitUntil quando o lote for grande, respondendo rápido.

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

type Mode = "single" | "future" | "all";
type Table = "contas_pagar" | "contas_receber";

interface ReqBody {
  table: Table;
  id: string;
  mode: Mode;
  groupId?: string | null;
  parcelaAtual?: number | null;
  organization_id: string;
  /** Quando true, usa EdgeRuntime.waitUntil pra responder antes do trabalho terminar. */
  async_mode?: boolean;
}

// BRT (UTC-3) – espelha helper todayBRT() do FE/BE
function todayBRT(): string {
  const now = new Date();
  const brt = new Date(now.getTime() - 3 * 3600 * 1000);
  return brt.toISOString().slice(0, 10);
}

/**
 * Autores distintos das linhas que este pedido vai apagar.
 * Mesma resolução de alvos do processDelete — usada só para provar permissão
 * ANTES de qualquer escrita (inclusive antes do registro de auditoria).
 */
async function resolveTargetAuthors(
  supabase: ReturnType<typeof createClient>,
  body: ReqBody,
): Promise<string[]> {
  const { table, id, mode, groupId, parcelaAtual, organization_id } = body;
  let rows: { user_id: string | null }[] = [];

  if (mode === "single" || !groupId) {
    const { data } = await supabase
      .from(table)
      .select("user_id")
      .eq("id", id)
      .eq("organization_id", organization_id);
    rows = (data ?? []) as any;
  } else {
    let q = supabase
      .from(table)
      .select("user_id, parcela_atual")
      .eq("organization_id", organization_id)
      .eq("recurrence_group_id", groupId)
      .in("status", ["pendente", "vencido"]);
    if (mode === "future" && parcelaAtual != null) {
      q = q.gte("parcela_atual", parcelaAtual);
    }
    const { data } = await q;
    rows = (data ?? []) as any;
  }

  return Array.from(new Set(rows.map((r) => r.user_id).filter(Boolean) as string[]));
}

async function processDelete(
  supabase: ReturnType<typeof createClient>,
  body: ReqBody,
  userId: string,
): Promise<{
  deleted: number;
  cancelledTx: number;
  recurrenceStopped: boolean;
}> {
  const { table, id, mode, groupId, parcelaAtual, organization_id } = body;

  // 1. Resolver registros alvo
  let targets: { id: string; origin_transaction_id: string | null }[] = [];

  if (mode === "single" || !groupId) {
    const { data } = await supabase
      .from(table)
      .select("id, origin_transaction_id")
      .eq("id", id)
      .eq("organization_id", organization_id);
    targets = (data ?? []) as any;
  } else if (mode === "future") {
    let q = supabase
      .from(table)
      .select("id, origin_transaction_id, parcela_atual")
      .eq("organization_id", organization_id)
      .eq("recurrence_group_id", groupId)
      .in("status", ["pendente", "vencido"]);
    if (parcelaAtual != null) q = q.gte("parcela_atual", parcelaAtual);
    const { data } = await q;
    targets = (data ?? []) as any;
  } else if (mode === "all") {
    const { data } = await supabase
      .from(table)
      .select("id, origin_transaction_id")
      .eq("organization_id", organization_id)
      .eq("recurrence_group_id", groupId)
      .in("status", ["pendente", "vencido"]);
    targets = (data ?? []) as any;
  }

  if (targets.length === 0) {
    return { deleted: 0, cancelledTx: 0, recurrenceStopped: false };
  }

  const ids = targets.map((t) => t.id);
  const originIds = Array.from(
    new Set(targets.map((t) => t.origin_transaction_id).filter(Boolean) as string[]),
  );

  // 2. Snapshot pra deletion_audit_log (busca payload completo em batch)
  const { data: fullRows } = await supabase
    .from(table)
    .select("*")
    .in("id", ids);
  if (fullRows && fullRows.length > 0) {
    const auditRows = (fullRows as any[]).map((r) => ({
      organization_id,
      user_id: userId,
      table_name: table,
      record_id: r.id,
      record_data: r,
    }));
    for (let i = 0; i < auditRows.length; i += 500) {
      await supabase.from("deletion_audit_log" as any).insert(auditRows.slice(i, i + 500));
    }
  }

  // 3. DELETE batched (chunk de 500 pra não estourar URL)
  let deleted = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const slice = ids.slice(i, i + 500);
    const { data: del, error } = await supabase
      .from(table)
      .delete()
      .in("id", slice)
      .select("id");
    if (error) throw new Error(`delete_failed: ${error.message}`);
    deleted += del?.length ?? 0;
  }

  // 4. Recorrência fixa em mode=future → desliga repetição
  let recurrenceStopped = false;
  if (mode === "future" && groupId && parcelaAtual == null) {
    const { error } = await supabase
      .from(table)
      .update({ recorrente: false, recurrence_end_date: todayBRT() })
      .eq("organization_id", organization_id)
      .eq("recurrence_group_id", groupId);
    if (!error) recurrenceStopped = true;
  }

  // 4b. FIX 68 + Fix Ressurreição — a série passa a DECLARAR o tamanho real.
  //
  // Quando o usuário deleta "esta e as próximas" a partir da parcela N,
  // encolhemos total_parcelas em todas as linhas remanescentes para N-1 e
  // fixamos recurrence_end_date/recorrente. Isso torna a série a fonte de
  // verdade permanente: qualquer edit futuro terá prevTotal correto e o
  // materializer nunca vai "acordar" pra recriar parcelas excluídas.
  if (mode === "future" && groupId && parcelaAtual != null) {
    const newTotal = Math.max(0, parcelaAtual - 1);

    // Pega a maior data_vencimento das linhas remanescentes pra selar o fim
    const { data: remaining } = await supabase
      .from(table)
      .select("data_vencimento")
      .eq("organization_id", organization_id)
      .eq("recurrence_group_id", groupId)
      .order("data_vencimento", { ascending: false })
      .limit(1);
    const endDate = (remaining && remaining[0]?.data_vencimento) || todayBRT();

    await supabase
      .from(table)
      .update({
        total_parcelas: newTotal,
        recurrence_end_date: endDate,
        recorrente: false,
      })
      .eq("organization_id", organization_id)
      .eq("recurrence_group_id", groupId);
    recurrenceStopped = true;
  }


  // 5. Orphan cleanup — arquiva transactions cujas parcelas todas sumiram
  let cancelledTx = 0;
  if (originIds.length > 0) {
    for (const txId of originIds) {
      const [{ count: payCount }, { count: recCount }] = await Promise.all([
        supabase
          .from("contas_pagar")
          .select("id", { count: "exact", head: true })
          .eq("origin_transaction_id", txId),
        supabase
          .from("contas_receber")
          .select("id", { count: "exact", head: true })
          .eq("origin_transaction_id", txId),
      ]);
      if ((payCount ?? 0) > 0 || (recCount ?? 0) > 0) continue;

      const { data: updated } = await supabase
        .from("transactions")
        .update({
          status: "archived",
          rejection_reason: "Parcelas vinculadas foram excluídas",
        })
        .eq("id", txId)
        .not("status", "in", "(archived,rejected)")
        .select("id")
        .maybeSingle();
      if (updated) cancelledTx++;
    }
  }

  return { deleted, cancelledTx, recurrenceStopped };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader) return jsonResponse({ ok: false, error: "missing_auth" }, 200);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { global: { headers: { Authorization: authHeader } } },
    );

    const { data: userData, error: userErr } = await supabase.auth.getUser(
      authHeader.replace(/^Bearer\s+/i, ""),
    );
    if (userErr || !userData?.user) {
      return jsonResponse({ ok: false, error: "invalid_auth" }, 200);
    }
    const userId = userData.user.id;

    const body = (await req.json().catch(() => null)) as ReqBody | null;
    if (
      !body?.table ||
      !["contas_pagar", "contas_receber"].includes(body.table) ||
      !body.id ||
      !body.mode ||
      !body.organization_id
    ) {
      return jsonResponse({ ok: false, error: "invalid_payload" }, 200);
    }

    // Verifica que o user pertence à org
    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", userId)
      .single();
    if (!profile || (profile as any).organization_id !== body.organization_id) {
      return jsonResponse({ ok: false, error: "forbidden" }, 200);
    }

    // Permissão de apagar é a MESMA decisão das policies: administrador do
    // sistema, autor do lançamento ou membro com permissão explícita.
    // Pertencer à organização nunca basta (espelha bulk-delete-transactions).
    const authorIds = await resolveTargetAuthors(supabase, body);
    for (const authorId of authorIds) {
      const { data: canDelete, error: permissionErr } = await supabase.rpc(
        "can_delete_org_entry",
        { _org_id: body.organization_id, _author_id: authorId },
      );
      if (permissionErr || canDelete !== true) {
        return jsonResponse({ ok: false, error: "forbidden" }, 200);
      }
    }



    // Contagem rápida pra decidir async vs sync
    let estimated = 1;
    if (body.mode !== "single" && body.groupId) {
      let q = supabase
        .from(body.table)
        .select("id", { count: "exact", head: true })
        .eq("organization_id", body.organization_id)
        .eq("recurrence_group_id", body.groupId)
        .in("status", ["pendente", "vencido"]);
      if (body.mode === "future" && body.parcelaAtual != null) {
        q = q.gte("parcela_atual", body.parcelaAtual);
      }
      const { count } = await q;
      estimated = count ?? 0;
    }

    // > 50 ou async_mode explícito → roda em background
    if ((estimated > 50 || body.async_mode) && body.mode !== "single") {
      const promise = processDelete(supabase, body, userId).catch((err: Error) =>
        console.error("bulk-delete-contas background error:", err.message),
      );
      // @ts-ignore EdgeRuntime
      if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
        // @ts-ignore
        EdgeRuntime.waitUntil(promise);
      }
      return jsonResponse({ ok: true, async: true, estimated }, 200);
    }

    const result = await processDelete(supabase, body, userId);
    return jsonResponse({ ok: true, async: false, ...result, estimated }, 200);
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        error: "unexpected",
        detail: err instanceof Error ? err.message : String(err),
      },
      200,
    );
  }
});
