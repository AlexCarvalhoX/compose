import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { requireCronAuth } from "../_shared/cronAuth.ts";
import { calcBillingMonth, resolveCardDueDate } from "../_shared/cardDueDate.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

interface RecurringEntry {
  id: string;
  descricao: string;
  valor: number;
  categoria: string | null;
  subcategoria: string | null;
  fornecedor?: string | null;
  cliente?: string | null;
  tags: string[] | null;
  cost_center: string | null;
  organization_id: string;
  user_id: string;
  recurrence_frequency: string;
  recurrence_end_date: string | null;
  data_vencimento: string;
  data_compra?: string | null;
  credit_card_id?: string | null;
  forma_pagamento?: string | null;
  forma_recebimento?: string | null;
  recurrence_group_id?: string | null;
  parcela_atual?: number | null;
  total_parcelas?: number | null;
}

function calculateNextDate(currentDate: string, frequency: string): string {
  const d = new Date(currentDate + "T00:00:00Z");
  switch (frequency) {
    case "mensal":
      d.setUTCMonth(d.getUTCMonth() + 1);
      break;
    case "quinzenal":
      d.setUTCDate(d.getUTCDate() + 15);
      break;
    case "semanal":
      d.setUTCDate(d.getUTCDate() + 7);
      break;
    case "anual":
      d.setUTCFullYear(d.getUTCFullYear() + 1);
      break;
    default:
      d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return d.toISOString().split("T")[0];
}

function generateFutureDates(lastDate: string, frequency: string, endDate: string | null): string[] {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const lookAheadDays = endDate ? 35 : 395;
  const horizon = new Date(today);
  horizon.setUTCDate(horizon.getUTCDate() + lookAheadDays);

  const dates: string[] = [];
  let next = calculateNextDate(lastDate, frequency);

  for (let i = 0; i < 12; i++) {
    const nextD = new Date(next + "T00:00:00Z");
    if (nextD > horizon) break;
    if (endDate && nextD > new Date(endDate + "T00:00:00Z")) break;
    dates.push(next);
    next = calculateNextDate(next, frequency);
  }

  return dates;
}

/**
 * Data de REFERÊNCIA do ciclo de uma linha de cartão já gravada.
 *
 * Desde a unificação de convenção, `data_vencimento` é o vencimento da FATURA
 * (dia 11, por exemplo) — usá-lo como data de compra empurrava a série uma
 * fatura para a frente a cada geração. A referência real é a data da compra
 * deslocada pela distância entre a fatura da compra e a fatura desta linha.
 * Espelha src/lib/cardLink.ts::cardReferenceDate.
 */
function cardReferenceDate(args: {
  dataCompra?: string | null;
  billingMonth?: string | null;
  closingDay?: number | null;
  fallback: string;
}): string {
  const { dataCompra, billingMonth, closingDay, fallback } = args;
  if (!dataCompra) return fallback;
  if (!billingMonth || !closingDay) return dataCompra;
  const baseBilling = calcBillingMonth(dataCompra, closingDay);
  const [by, bm] = baseBilling.split("-").map(Number);
  const [ty, tm] = billingMonth.split("-").map(Number);
  if (!by || !bm || !ty || !tm) return dataCompra;
  const diff = (ty - by) * 12 + (tm - bm);
  if (diff <= 0) return dataCompra;
  const d = new Date(dataCompra + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + diff);
  return d.toISOString().split("T")[0];
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    let totalCreated = 0;
    const logs: string[] = [];

    // --- CONTAS A PAGAR (recurring) ---
    const { data: contasPagar, error: errCP } = await supabase
      .from("contas_pagar")
      .select("*")
      .eq("recorrente", true)
      .not("recurrence_frequency", "is", null)
      .order("data_vencimento", { ascending: false });

    if (errCP) throw errCP;

    const cpSeries = new Map<string, RecurringEntry>();
    for (const row of (contasPagar || [])) {
      const key = `${row.organization_id}|${row.descricao}|${row.categoria || ""}`;
      const existing = cpSeries.get(key);
      if (!existing || row.data_vencimento > existing.data_vencimento) {
        cpSeries.set(key, row);
      }
    }

    for (const [, latest] of cpSeries) {
      if (latest.recurrence_end_date && new Date(latest.recurrence_end_date) < new Date()) continue;
      // FIX 68: séries PARCELADAS (com total_parcelas) são 100% materializadas
      // no momento da criação/edição (FE: ContasPagar.tsx + WA: Fix 57 + edit
      // grow via materializeMissingInstallments). A cron só processa recorrência
      // FIXA (sem total_parcelas). Sem isso, "Esta e as próximas" em parcelado
      // regenera parcelas excluídas no próximo tick.
      if (latest.total_parcelas != null) continue;
      if (latest.total_parcelas && latest.parcela_atual && latest.parcela_atual >= latest.total_parcelas) continue;


      if (!latest.recurrence_group_id) {
        const newGroupId = crypto.randomUUID();
        latest.recurrence_group_id = newGroupId;
        await supabase.from("contas_pagar").update({ recurrence_group_id: newGroupId }).eq("id", latest.id);
        logs.push(`CP backfill group_id: ${latest.descricao} → ${newGroupId}`);
      }

      // Pre-fetch the card's cycle once per series (when applicable).
      let cardClosingDay: number | null = null;
      let cardDueDay: number | null = null;
      if (latest.credit_card_id) {
        const { data: card } = await supabase
          .from("credit_cards")
          .select("closing_day, due_day")
          .eq("id", latest.credit_card_id)
          .maybeSingle();
        cardClosingDay = card?.closing_day ?? null;
        cardDueDay = card?.due_day ?? null;
      }

      // Em cartão, a série avança pela DATA DE REFERÊNCIA do ciclo (a compra),
      // nunca pelo vencimento da fatura. Usar data_vencimento aqui (dia 11 num
      // cartão que fecha dia 8) empurrava cada geração uma fatura à frente,
      // deixando uma fatura vazia e duplicando a seguinte.
      const seriesAnchor = (latest.credit_card_id && cardClosingDay !== null)
        ? cardReferenceDate({
            dataCompra: latest.data_compra,
            billingMonth: (latest as any).billing_month ?? null,
            closingDay: cardClosingDay,
            fallback: latest.data_vencimento,
          })
        : latest.data_vencimento;

      const futureDates = generateFutureDates(
        seriesAnchor,
        latest.recurrence_frequency,
        latest.recurrence_end_date
      );

      for (const [dateIndex, nextDate] of futureDates.entries()) {
        const newParcelaAtual = latest.total_parcelas ? (latest.parcela_atual || 0) + dateIndex + 1 : null;

        if (latest.recurrence_group_id && newParcelaAtual != null) {
          const { data: existingByParcela } = await supabase
            .from("contas_pagar")
            .select("id")
            .eq("recurrence_group_id", latest.recurrence_group_id)
            .eq("parcela_atual", newParcelaAtual)
            .limit(1);
          if (existingByParcela && existingByParcela.length > 0) continue;
        }

        // Fatura e vencimento saem da fonte única (_shared/cardDueDate.ts),
        // a partir da referência de ciclo desta ocorrência.
        const cycle = (latest.credit_card_id && cardClosingDay !== null)
          ? resolveCardDueDate({ purchaseDate: nextDate, closingDay: cardClosingDay, dueDay: cardDueDay })
          : { billing_month: null as string | null, data_vencimento: nextDate };
        const billingMonth = cycle.billing_month;
        const dueDate = cycle.data_vencimento;


        // Stronger duplicate check: include billing_month so a series can't get
        // multiple rows in the same invoice for the same group.
        const dupQuery = supabase
          .from("contas_pagar")
          .select("id")
          .eq("organization_id", latest.organization_id)
          .eq("descricao", latest.descricao);

        if (latest.recurrence_group_id && billingMonth) {
          dupQuery.eq("recurrence_group_id", latest.recurrence_group_id).eq("billing_month", billingMonth);
        } else {
          dupQuery.eq("data_vencimento", nextDate);
        }

        const { data: existing } = await dupQuery.limit(1);
        if (existing && existing.length > 0) continue;

        // Don't generate beyond total installments
        if (latest.total_parcelas && newParcelaAtual && newParcelaAtual > latest.total_parcelas) break;

        // GUARD: never insert into a closed/paid invoice. If any row in this billing
        // month for this card is already 'pago', the invoice is closed — skip.
        if (latest.credit_card_id && billingMonth) {
          const { data: closedInvoice } = await supabase
            .from("contas_pagar")
            .select("id")
            .eq("credit_card_id", latest.credit_card_id)
            .eq("billing_month", billingMonth)
            .eq("status", "pago")
            .limit(1);
          if (closedInvoice && closedInvoice.length > 0) {
            console.log(`[generate-recurring][skip_closed_invoice] org=${latest.organization_id} card=${latest.credit_card_id} bm=${billingMonth} desc="${latest.descricao}"`);
            continue;
          }
        }

        // Recorrência fixa no cartão é uma COBRANÇA NOVA a cada ciclo (assinatura),
        // não uma parcela da compra original: a data de referência do ciclo é a
        // data desta ocorrência. Assim a próxima geração ancora no lugar certo.
        const newDataCompra = latest.credit_card_id ? nextDate : (latest.data_compra ?? null);


        const { error: insErr } = await supabase.from("contas_pagar").insert({
          descricao: latest.descricao,
          valor: latest.valor,
          categoria: latest.categoria,
          subcategoria: latest.subcategoria,
          fornecedor: latest.fornecedor,
          tags: latest.tags,
          cost_center: latest.cost_center,
          organization_id: latest.organization_id,
          user_id: latest.user_id,
          data_vencimento: dueDate,
          data_compra: newDataCompra,
          billing_month: billingMonth,
          status: "pendente",
          recorrente: true,
          recurrence_frequency: latest.recurrence_frequency,
          recurrence_end_date: latest.recurrence_end_date,
          credit_card_id: latest.credit_card_id,
          forma_pagamento: latest.forma_pagamento,
          auto_generated: true,
          recurrence_group_id: latest.recurrence_group_id || null,
          parcela_atual: newParcelaAtual,
          total_parcelas: latest.total_parcelas || null,
        });

        if (insErr) {
          logs.push(`Erro CP ${latest.descricao}: ${insErr.message}`);
        } else {
          totalCreated++;
          logs.push(`CP criada: ${latest.descricao} → ${nextDate}`);
        }
      }
    }

    // --- CONTAS A RECEBER ---
    const { data: contasReceber, error: errCR } = await supabase
      .from("contas_receber")
      .select("*")
      .eq("recorrente", true)
      .not("recurrence_frequency", "is", null)
      .order("data_vencimento", { ascending: false });

    if (errCR) throw errCR;

    const crSeries = new Map<string, RecurringEntry>();
    for (const row of (contasReceber || [])) {
      const key = `${row.organization_id}|${row.descricao}|${row.categoria || ""}`;
      const existing = crSeries.get(key);
      if (!existing || row.data_vencimento > existing.data_vencimento) {
        crSeries.set(key, row);
      }
    }

    for (const [, latest] of crSeries) {
      if (latest.recurrence_end_date && new Date(latest.recurrence_end_date) < new Date()) continue;
      // FIX 68: parcelado é 100% materializado na criação/edição — cron só processa fixa.
      if (latest.total_parcelas != null) continue;
      if (latest.total_parcelas && latest.parcela_atual && latest.parcela_atual >= latest.total_parcelas) continue;


      if (!latest.recurrence_group_id) {
        const newGroupId = crypto.randomUUID();
        latest.recurrence_group_id = newGroupId;
        await supabase.from("contas_receber").update({ recurrence_group_id: newGroupId }).eq("id", latest.id);
        logs.push(`CR backfill group_id: ${latest.descricao} → ${newGroupId}`);
      }

      const futureDates = generateFutureDates(
        latest.data_vencimento,
        latest.recurrence_frequency,
        latest.recurrence_end_date
      );

      for (const [dateIndex, nextDate] of futureDates.entries()) {
        const newParcelaAtual = latest.total_parcelas ? (latest.parcela_atual || 0) + dateIndex + 1 : null;

        if (latest.recurrence_group_id && newParcelaAtual != null) {
          const { data: existingByParcela } = await supabase
            .from("contas_receber")
            .select("id")
            .eq("recurrence_group_id", latest.recurrence_group_id)
            .eq("parcela_atual", newParcelaAtual)
            .limit(1);
          if (existingByParcela && existingByParcela.length > 0) continue;
        }

        const { data: existing } = await supabase
          .from("contas_receber")
          .select("id")
          .eq("organization_id", latest.organization_id)
          .eq("descricao", latest.descricao)
          .eq("data_vencimento", nextDate)
          .limit(1);

        if (existing && existing.length > 0) continue;

        if (latest.total_parcelas && newParcelaAtual && newParcelaAtual > latest.total_parcelas) break;

        const { error: insErr } = await supabase.from("contas_receber").insert({
          descricao: latest.descricao,
          valor: latest.valor,
          categoria: latest.categoria,
          subcategoria: latest.subcategoria,
          cliente: latest.cliente,
          tags: latest.tags,
          cost_center: latest.cost_center,
          organization_id: latest.organization_id,
          user_id: latest.user_id,
          data_vencimento: nextDate,
          status: "pendente",
          recorrente: true,
          recurrence_frequency: latest.recurrence_frequency,
          recurrence_end_date: latest.recurrence_end_date,
          forma_recebimento: latest.forma_recebimento,
          auto_generated: true,
          recurrence_group_id: latest.recurrence_group_id || null,
          parcela_atual: newParcelaAtual,
          total_parcelas: latest.total_parcelas || null,
        });

        if (insErr) {
          logs.push(`Erro CR ${latest.descricao}: ${insErr.message}`);
        } else {
          totalCreated++;
          logs.push(`CR criada: ${latest.descricao} → ${nextDate}`);
        }
      }
    }

    // Legacy blocks (Orphan Recovery + Safety Net) removed.
    // All installment creation now happens at entry time in the frontend/import flows.

    console.log(`generate-recurring: ${totalCreated} registros criados`, logs);

    return new Response(
      JSON.stringify({ success: true, created: totalCreated, logs }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("generate-recurring error:", error);
    const message = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({ error: message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
