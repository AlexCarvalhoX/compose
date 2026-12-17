import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function appendRenameHistory(
  supabase: ReturnType<typeof createClient>,
  table: string,
  ids: string[],
  event: Record<string, unknown>,
  organizationId: string,
) {
  if (!ids.length) return;
  try {
    await supabase.rpc("append_rename_history", {
      p_table: table,
      p_ids: ids,
      p_event: event,
      p_organization_id: organizationId,
    });
  } catch (e) {
    console.warn("[rename_history] failed to append:", (e as Error)?.message);
  }
}

// Campos de identidade nunca vêm do navegador: a função grava com a chave de
// serviço (sem RLS), então quem mandasse `organization_id` moveria a conta para
// o espaço de outro cliente (auditoria 31/10/2026).
const PROTECTED_COLUMNS = [
  "id", "organization_id", "user_id", "created_at", "updated_at",
  "origin_transaction_id", "created_by", "source_message_id",
];
// Lista FECHADA do que o usuário pode editar (auditoria 10/12/2026): campo
// fora daqui é descartado, mesmo que exista na tabela. Histórico de nome,
// parcial e lote de importação são escritos só pelo servidor.
const EDITABLE_COLUMNS = new Set([
  "descricao", "valor", "data_vencimento", "data_pagamento", "data_recebimento", "status",
  "categoria", "subcategoria", "fornecedor", "cliente", "recorrente", "parcela_atual", "total_parcelas",
  "comprovante_url", "observacoes", "forma_pagamento", "forma_recebimento", "numero_documento",
  "recurrence_frequency", "recurrence_end_date", "tags", "cost_center", "credit_card_id",
  "recurrence_group_id", "apelido", "interest_rate", "financing_type", "principal_amount",
  "total_interest", "installment_number", "amortization_amount", "interest_amount",
  "financing_start_date", "is_advanced_mode", "data_compra", "billing_month",
  "classification_source", "currency", "valor_original",
]);
function stripProtected(input: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    if (!PROTECTED_COLUMNS.includes(k) && EDITABLE_COLUMNS.has(k)) out[k] = v;
  }
  return out;
}

async function processUpdate(
  supabase: ReturnType<typeof createClient>,
  table: string,
  id: string,
  data: Record<string, any>,
  mode: string,
  groupId: string | null,
  organizationId: string,
  userId: string,
) {
  data = stripProtected(data);
  // 0. Fetch original date BEFORE update (needed for month-delta calculation
  //    AND for the no-op guard below).
  let originalDueDate: string | null = null;
  let originalBillingMonth: string | null = null;
  let originalParcela: number | null = null;
  if ((data.data_vencimento || data.billing_month) && groupId) {
    // billing_month só existe em contas_pagar — pedir em contas_receber quebra a leitura
    // inteira e zera o monthDelta (a série nunca era deslocada).
    const origCols = table === "contas_pagar"
      ? "data_vencimento, billing_month, parcela_atual"
      : "data_vencimento, parcela_atual";
    const { data: orig } = await supabase
      .from(table)
      .select(origCols)
      .eq("id", id)
      .eq("organization_id", organizationId)
      .single();
    if (orig) {
      originalDueDate = (orig as any).data_vencimento ?? null;
      originalBillingMonth = (orig as any).billing_month ?? null;
      originalParcela = (orig as any).parcela_atual ?? null;
    }
  }


  // 0.1 Capture original title fields BEFORE update so we can append rename
  //     history for both the edited row and any propagated rows in the series.
  let originalDescricao: string | null = null;
  let originalApelido: string | null = null;
  const willRename =
    (data.descricao !== undefined) || (data.apelido !== undefined);
  if (willRename) {
    const titleCols = table === "contas_pagar" ? "descricao, apelido" : "descricao";
    const { data: origTitle } = await supabase
      .from(table)
      .select(titleCols)
      .eq("id", id)
      .eq("organization_id", organizationId)
      .single();
    if (origTitle) {
      originalDescricao = (origTitle as any).descricao ?? null;
      originalApelido = (origTitle as any).apelido ?? null;
    }
  }


  // GUARD (incidente 05/05/26): se o caller mandou data_vencimento/billing_month
  // mas o valor é IGUAL ao atual, removemos do patch antes de propagar pra série.
  // Sem isso, o bulk dispara batch_update_due_day/batch_shift_due_dates e empurra
  // parcelas futuras pra fatura errada mesmo quando o usuário só editou valor.
  if (data.data_vencimento && originalDueDate && data.data_vencimento === originalDueDate) {
    delete data.data_vencimento;
  }
  if (data.billing_month && originalBillingMonth && data.billing_month === originalBillingMonth) {
    delete data.billing_month;
  }

  // 1. Update the current record
  const { error: updateErr, count: updateCount } = await supabase
    .from(table)
    .update(data, { count: "exact" })
    .eq("id", id)
    .eq("organization_id", organizationId);
  if (updateErr) throw updateErr;
  if (!updateCount || updateCount === 0) {
    throw new Error("Record not found in organization");
  }

  // 1.1 Detect actual title change (post-update vs original) and build event.
  const newDescricao: string | null =
    data.descricao !== undefined ? data.descricao : originalDescricao;
  const newApelido: string | null =
    data.apelido !== undefined ? data.apelido : originalApelido;
  const titleChanged =
    willRename &&
    ((newDescricao ?? null) !== (originalDescricao ?? null) ||
      (newApelido ?? null) !== (originalApelido ?? null));

  // Helper: build event payload (scope filled in by caller).
  const buildRenameEvent = (scope: "single" | "series_future" | "series_paid_kept") => ({
    at: new Date().toISOString(),
    by: userId,
    from: { descricao: originalDescricao, apelido: originalApelido },
    to: { descricao: newDescricao, apelido: newApelido },
    scope,
    series_group_id: groupId,
  });

  let updatedCount = 1;

  // For single-scope edits or no group, register the rename on this row only.
  if (titleChanged && (mode !== "all" || !groupId)) {
    await appendRenameHistory(supabase, table, [id], buildRenameEvent("single"), organizationId);
  }

  if (mode !== "all" || !groupId) return updatedCount;

  // --- Propagate to future pending records ---

  // Fields to propagate (exclude per-record fields)
  const propagateKeys = [
    "apelido", "descricao", "valor", "categoria", "subcategoria",
    "fornecedor", "observacoes", "tags", "cost_center",
    "forma_pagamento", "forma_recebimento", "total_parcelas", "status",
    "recurrence_frequency", "recurrence_end_date",
  ];
  const propagateData: Record<string, any> = {};
  for (const k of propagateKeys) {
    if (data[k] !== undefined) propagateData[k] = data[k];
  }

  // Propagate data_compra to ALL records in the group
  if (data.data_compra !== undefined) {
    await supabase
      .from(table)
      .update({ data_compra: data.data_compra })
      .eq("recurrence_group_id", groupId)
      .eq("organization_id", organizationId)
      .neq("id", id);
  }

  // Batch propagate other fields to future pending
  if (Object.keys(propagateData).length > 0) {
    let bulkQuery = supabase
      .from(table)
      .update(propagateData)
      .eq("recurrence_group_id", groupId)
      .eq("organization_id", organizationId)
      .eq("status", "pendente")
      .neq("id", id);

    if (data.parcela_atual) {
      bulkQuery = bulkQuery.gt("parcela_atual", data.parcela_atual);
    } else if (data.data_vencimento) {
      bulkQuery = bulkQuery.gt("data_vencimento", data.data_vencimento);
    }

    const { data: bulkResult, error: bulkErr } = await bulkQuery.select("id");
    if (bulkErr) throw bulkErr;
    updatedCount += (bulkResult?.length || 0);

    // Rename history: register event on the edited row + propagated pendentes
    // (the title was actually changed), and on paid rows in the same series
    // (without touching their title) so the detail view can explain the divergence.
    if (titleChanged) {
      const pendentesIds = (bulkResult ?? []).map((r: any) => r.id as string);
      await appendRenameHistory(
        supabase,
        table,
        [id, ...pendentesIds],
        buildRenameEvent("series_future"),
        organizationId,
      );

      // Find paid rows in same series to leave an explanatory note
      const { data: paidRows } = await supabase
        .from(table)
        .select("id")
        .eq("recurrence_group_id", groupId)
        .eq("organization_id", organizationId)
        .in("status", ["pago", "recebido"]);
      const paidIds = (paidRows ?? []).map((r: any) => r.id as string);
      if (paidIds.length) {
        await appendRenameHistory(
          supabase,
          table,
          paidIds,
          buildRenameEvent("series_paid_kept"),
          organizationId,
        );
      }
    }
  }

  // Batch update due dates using RPC
  if (data.data_vencimento) {
    const newDate = new Date(data.data_vencimento + "T00:00:00Z");
    const newDay = newDate.getUTCDate();
    // Se o caller não mandou parcela_atual, usa a da própria linha editada — sem isso
    // o piso vira 1 e parcelas ANTERIORES pendentes seriam empurradas junto.
    const anchorParcela = data.parcela_atual ?? originalParcela;
    const minParcela = anchorParcela ? Number(anchorParcela) + 1 : 1;


    // Determine closing_day if card expense
    let closingDay: number | null = null;
    if (table === "contas_pagar") {
      const { data: currentRec } = await supabase
        .from("contas_pagar")
        .select("credit_card_id")
        .eq("id", id)
        .eq("organization_id", organizationId)
        .single();

      if (currentRec?.credit_card_id) {
        const { data: card } = await supabase
          .from("credit_cards")
          .select("closing_day")
          .eq("id", currentRec.credit_card_id)
          .single();
        if (card) closingDay = card.closing_day;
      }
    }

    // Calculate month delta between old and new date
    let monthDelta = 0;
    if (originalDueDate) {
      const oldDate = new Date(originalDueDate + "T00:00:00Z");
      monthDelta = (newDate.getUTCFullYear() - oldDate.getUTCFullYear()) * 12
        + (newDate.getUTCMonth() - oldDate.getUTCMonth());
    }

    if (monthDelta !== 0) {
      // Month changed — shift entire timeline
      await supabase.rpc("batch_shift_due_dates", {
        p_table: table,
        p_group_id: groupId,
        p_exclude_id: id,
        p_month_delta: monthDelta,
        p_new_day: newDay,
        p_min_parcela: minParcela,
        p_closing_day: closingDay,
        // Conta fixa (parcela_atual NULL): corta pela data original da ocorrência editada.
        p_from_date: originalDueDate,
      });

    } else {
      // Only day changed — use existing day-only RPC
      await supabase.rpc("batch_update_due_day", {
        p_table: table,
        p_group_id: groupId,
        p_exclude_id: id,
        p_new_day: newDay,
        p_min_parcela: minParcela,
        p_closing_day: closingDay,
      });
    }
  } else if (data.billing_month && table === "contas_pagar") {
    // Recalc billing_month via due day RPC (reuses same logic)
    const { data: currentRec } = await supabase
      .from("contas_pagar")
      .select("credit_card_id, data_vencimento")
      .eq("id", id)
      .eq("organization_id", organizationId)
      .single();

    if (currentRec?.credit_card_id) {
      const { data: card } = await supabase
        .from("credit_cards")
        .select("closing_day")
        .eq("id", currentRec.credit_card_id)
        .single();

      if (card) {
        const currentDay = new Date(currentRec.data_vencimento + "T00:00:00Z").getUTCDate();
        await supabase.rpc("batch_update_due_day", {
          p_table: table,
          p_group_id: groupId,
          p_exclude_id: id,
          p_new_day: currentDay,
          p_min_parcela: data.parcela_atual ? Number(data.parcela_atual) + 1 : 1,
          p_closing_day: card.closing_day,
        });
      }
    }
  }

  // Encerrar repetição: se recurrence_end_date foi setado, apaga ocorrências
  // futuras pendentes que ultrapassam a data limite (só pendentes, nunca pagas).
  if (data.recurrence_end_date !== undefined && data.recurrence_end_date !== null) {
    await supabase
      .from(table)
      .delete()
      .eq("recurrence_group_id", groupId)
      .eq("organization_id", organizationId)
      .eq("status", "pendente")
      .gt("data_vencimento", data.recurrence_end_date);
  }

  // Renumber parcela_atual atomically using RPC
  if (data.total_parcelas && data.parcela_atual) {
    const startParcela = typeof data.parcela_atual === "string"
      ? parseInt(data.parcela_atual)
      : data.parcela_atual;

    await supabase.rpc("renumber_series_parcelas", {
      p_table: table,
      p_group_id: groupId,
      p_start_parcela: startParcela,
    });
  }

  return updatedCount;
}

async function reconcileShrink(
  supabase: ReturnType<typeof createClient>,
  table: string,
  groupId: string,
  organizationId: string,
  newTotal: number,
  userId: string,
): Promise<{ ok: boolean; reason?: string; paid?: number; deleted?: number; skipped_closed?: number }> {
  const { data, error } = await supabase.rpc("reconcile_series_shrink", {
    p_table: table,
    p_group_id: groupId,
    p_organization_id: organizationId,
    p_new_total: newTotal,
    p_user_id: userId,
  });
  if (error) throw error;
  return data as any;
}

async function reconcileGrow(
  supabase: ReturnType<typeof createClient>,
  table: string,
  groupId: string,
  organizationId: string,
  newTotal: number,
  userId: string,
): Promise<{ ok: boolean; reason?: string; created?: number; skipped_closed?: number }> {
  const { data, error } = await supabase.rpc("reconcile_series_grow", {
    p_table: table,
    p_group_id: groupId,
    p_organization_id: organizationId,
    p_new_total: newTotal,
    p_user_id: userId,
  });
  if (error) throw error;
  return data as any;
}

async function reanchorSeries(
  supabase: ReturnType<typeof createClient>,
  opts: {
    table: string;
    anchorId: string;
    groupId: string;
    organizationId: string;
    userId: string;
    newParcela: number;
    newTotal: number;
    recurrence: string;
    closingDay: number | null;
    dueDay: number | null;
  },
): Promise<any> {
  const { data, error } = await supabase.rpc("reanchor_series", {
    p_table: opts.table,
    p_anchor_id: opts.anchorId,
    p_group_id: opts.groupId,
    p_organization_id: opts.organizationId,
    p_user_id: opts.userId,
    p_new_parcela: opts.newParcela,
    p_new_total: opts.newTotal,
    p_recurrence: opts.recurrence,
    p_closing_day: opts.closingDay,
    p_due_day: opts.dueDay,
  });
  if (error) throw error;
  return data;
}

async function fetchCardCycle(
  supabase: ReturnType<typeof createClient>,
  table: string,
  anchorId: string,
  organizationId: string,
): Promise<{ closingDay: number | null; dueDay: number | null }> {
  if (table !== "contas_pagar") return { closingDay: null, dueDay: null };
  const { data: row } = await supabase
    .from("contas_pagar")
    .select("credit_card_id")
    .eq("id", anchorId)
    .eq("organization_id", organizationId)
    .maybeSingle();
  const cardId = (row as any)?.credit_card_id;
  if (!cardId) return { closingDay: null, dueDay: null };
  const { data: card } = await supabase
    .from("credit_cards")
    .select("closing_day, due_day")
    .eq("id", cardId)
    .maybeSingle();
  return {
    closingDay: (card as any)?.closing_day ?? null,
    dueDay: (card as any)?.due_day ?? null,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return jsonResponse({ error: "Unauthorized" }, 401);

    const supabaseAuth = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser();
    if (authError || !user) return jsonResponse({ error: "Unauthorized" }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const body = await req.json();
    const { table, id, data, mode, groupId, orgId } = body;

    if (!["contas_pagar", "contas_receber"].includes(table)) {
      return jsonResponse({ error: "Invalid table" }, 400);
    }

    // Verify user belongs to org
    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", user.id)
      .single();

    if (!profile || !profile.organization_id) {
      return jsonResponse({ error: "Forbidden" }, 403);
    }
    if (orgId && profile.organization_id !== orgId) {
      return jsonResponse({ error: "Forbidden" }, 403);
    }
    const organizationId = profile.organization_id as string;

    // Portão de permissão: alterar contas é direito de dono do espaço
    // (por papel OU por vínculo) ou do administrador do sistema — a mesma
    // decisão que a policy da tabela aplica no caminho direto. Pertencer à
    // organização NUNCA basta. As três funções dependem de auth.uid(), por
    // isso saem do cliente com a sessão, nunca do cliente de serviço.
    const [{ data: isOwnerByRole }, { data: isOwnerByMembership }, { data: isSysAdmin }] =
      await Promise.all([
        supabaseAuth.rpc("has_role", { _user_id: user.id, _role: "org_owner" }),
        supabaseAuth.rpc("is_org_owner_of", { _org_id: organizationId }),
        supabaseAuth.rpc("is_sys_admin"),
      ]);
    if (isOwnerByRole !== true && isOwnerByMembership !== true && isSysAdmin !== true) {
      return jsonResponse({ error: "forbidden_not_owner" }, 403);
    }



    // Detect re-anchor: scope=all + parcela_atual present in payload (with or
    // without total_parcelas). This rewrites the series shape and CANNOT be
    // expressed by simple field propagation.
    const newParcela = data?.parcela_atual != null ? Number(data.parcela_atual) : null;
    const rawTotal = data?.total_parcelas != null ? Number(data.total_parcelas) : null;
    let newTotal = rawTotal;
    let isReanchor = mode === "all" && groupId
      && newParcela != null && !Number.isNaN(newParcela) && newParcela > 0;

    // FIX 68 — guard contra reanchor falso: se parcela_atual/total_parcelas
    // vieram no payload mas são IGUAIS aos da âncora, é só edição de valor/
    // descrição/categoria e deve seguir o caminho clássico de propagação
    // (não recriar parcelas inutilmente).
    if (isReanchor) {
      const { data: anchorRow } = await supabase
        .from(table)
        .select("parcela_atual, total_parcelas")
        .eq("id", id)
        .eq("organization_id", organizationId)
        .maybeSingle();
      const curParcela = (anchorRow as any)?.parcela_atual ?? null;
      const curTotal = (anchorRow as any)?.total_parcelas ?? null;
      // Total ausente no patch = série mantém o tamanho que já tem.
      if (newTotal == null || Number.isNaN(newTotal)) {
        newTotal = curTotal != null ? Number(curTotal) : null;
      }
      if (curParcela === newParcela && curTotal === (rawTotal ?? curTotal)) {
        isReanchor = false;
        // remove do patch pra processUpdate não disparar renumber_series_parcelas
        delete (data as any).parcela_atual;
        delete (data as any).total_parcelas;
      }
    }


    if (isReanchor) {
      if (!newTotal || Number.isNaN(newTotal) || newTotal < newParcela) {
        return jsonResponse({ error: "invalid_total" }, 400);
      }
      // Patch the anchor row first (so descrição/valor/data/categoria already
      // refletem o estado desejado quando o RPC clona a âncora pras novas).
      const anchorPatch: Record<string, any> = stripProtected(data);
      // Don't let the patch fight the RPC for parcela/total — RPC sets them.
      delete anchorPatch.parcela_atual;
      delete anchorPatch.total_parcelas;
      const { error: updErr, count: updCount } = await supabase
        .from(table)
        .update(anchorPatch, { count: "exact" })
        .eq("id", id)
        .eq("organization_id", organizationId);
      if (updErr) throw updErr;
      if (!updCount || updCount === 0) {
        return jsonResponse({ error: "anchor_not_found" }, 404);
      }

      const recurrence = (data?.recurrence_frequency as string) || "mensal";
      const { closingDay, dueDay } = await fetchCardCycle(supabase, table, id, organizationId);

      // For large series, run async
      const { count } = await supabase
        .from(table)
        .select("id", { count: "exact", head: true })
        .eq("recurrence_group_id", groupId)
        .eq("organization_id", organizationId);

      const runReanchor = async () => {
        const result = await reanchorSeries(supabase, {
          table,
          anchorId: id,
          groupId,
          organizationId,
          userId: user.id,
          newParcela,
          newTotal,
          recurrence,
          closingDay,
          dueDay,
        });
        return result;
      };

      if ((count ?? 0) > 50 || (newTotal > 50)) {
        const promise = runReanchor().catch((err: Error) =>
          console.error("bulk-update reanchor background error:", err),
        );
        // @ts-ignore EdgeRuntime.waitUntil is available in Supabase Edge
        if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
          // @ts-ignore
          EdgeRuntime.waitUntil(promise);
        }
        return jsonResponse({ success: true, async: true, estimated: count ?? newTotal }, 202);
      }

      const result = await runReanchor();
      if (result && result.ok === false) {
        return jsonResponse({
          error: result.reason || "reanchor_failed",
          paid: result.paid,
          paid_max: result.paid_max,
          parcela: result.parcela,
        }, 409);
      }
      return jsonResponse({
        success: true,
        reanchor: true,
        created: result?.created ?? 0,
        deleted: result?.deleted ?? 0,
        kept_paid: result?.kept_paid ?? 0,
        skipped_closed: result?.skipped_closed ?? 0,
      });
    }

    // ============= Caminho clássico (sem mudar parcela_atual) =============
    if (mode === "all" && groupId) {
      const { count } = await supabase
        .from(table)
        .select("id", { count: "exact", head: true })
        .eq("recurrence_group_id", groupId)
        .eq("organization_id", organizationId);

      if (!count || count === 0) {
        return jsonResponse({ error: "Forbidden" }, 403);
      }

      if (count > 50) {
        const promise = (async () => {
          await processUpdate(supabase, table, id, data, mode, groupId, organizationId, user.id);
          if (data.total_parcelas) {
            const newTotalAsync = Number(data.total_parcelas);
            if (!isNaN(newTotalAsync) && newTotalAsync > 0) {
              // Grow and shrink are mutually exclusive by design (based on
              // max(parcela_atual) in the group). Running both is safe.
              await reconcileGrow(supabase, table, groupId, organizationId, newTotalAsync, user.id);
              await reconcileShrink(supabase, table, groupId, organizationId, newTotalAsync, user.id);
            }
          }
        })().catch((err: Error) => console.error("bulk-update background error:", err));

        // @ts-ignore - EdgeRuntime.waitUntil is available in Supabase Edge Functions
        if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
          EdgeRuntime.waitUntil(promise);
        }

        return jsonResponse({ success: true, async: true, estimated: count }, 202);
      }
    }

    // Synchronous processing for small series
    const updatedCount = await processUpdate(supabase, table, id, data, mode, groupId, organizationId, user.id);

    // Grow + Shrink reconciliation. They are mutually exclusive by nature
    // (based on max(parcela_atual) in the group), so running both is safe.
    let growResult: any = null;
    let shrinkResult: any = null;
    if (mode === "all" && groupId && data.total_parcelas) {
      const newTotalSync = Number(data.total_parcelas);
      if (!isNaN(newTotalSync) && newTotalSync > 0) {
        growResult = await reconcileGrow(supabase, table, groupId, organizationId, newTotalSync, user.id);
        if (growResult && growResult.ok === false) {
          return jsonResponse({
            error: growResult.reason || "grow_failed",
          }, 409);
        }
        shrinkResult = await reconcileShrink(supabase, table, groupId, organizationId, newTotalSync, user.id);
        if (shrinkResult && shrinkResult.ok === false) {
          return jsonResponse({
            error: shrinkResult.reason || "shrink_failed",
            paid: shrinkResult.paid,
          }, 409);
        }
      }
    }

    return jsonResponse({
      success: true,
      updated: updatedCount,
      created: growResult?.created ?? 0,
      deleted: shrinkResult?.deleted ?? 0,
      skipped_closed: (growResult?.skipped_closed ?? 0) + (shrinkResult?.skipped_closed ?? 0),
    });
  } catch (error: any) {
    console.error("bulk-update-contas error:", error);
    return jsonResponse({ error: error.message }, 500);
  }
});

