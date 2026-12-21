import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { corsHeaders as baseCorsHeaders } from "https://esm.sh/@supabase/supabase-js@2.95.3/cors";
import { requireCronAuth } from "../_shared/cronAuth.ts";
import { currentSlotHourBRT, matchesSlot } from "../_shared/scheduleSlots.ts";
import { buildReminders } from "../_shared/googleCalendarReminders.ts";
const corsHeaders = { ...baseCorsHeaders, "Access-Control-Allow-Headers": ((baseCorsHeaders as any)["Access-Control-Allow-Headers"] || "authorization, x-client-info, apikey, content-type") + ", x-cron-secret" };

const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID")!;
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CALENDAR_CLIENT_SECRET")!;

async function refreshAccessToken(
  supabase: any,
  tokenRow: { id: string; access_token: string; refresh_token: string; expires_at: string }
): Promise<string> {
  if (new Date(tokenRow.expires_at).getTime() > Date.now() + 120_000) {
    return tokenRow.access_token;
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: tokenRow.refresh_token,
      grant_type: "refresh_token",
    }),
  });

  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Token refresh failed: ${JSON.stringify(data)}`);
  }

  const newExpiry = new Date(Date.now() + (data.expires_in ?? 3600) * 1000).toISOString();
  await supabase
    .from("google_calendar_tokens")
    .update({ access_token: data.access_token, expires_at: newExpiry })
    .eq("id", tokenRow.id);

  return data.access_token;
}

function buildRichTitle(conta: any): string {
  const today = new Date().toISOString().substring(0, 10);
  const isOverdue = conta.data_vencimento < today;
  const emoji = isOverdue ? "🚨" : (conta.type === "pagar" ? "💰" : "💵");
  const label = isOverdue
    ? "ATRASADO"
    : (conta.type === "pagar" ? "Vencimento" : "Recebimento");
  const parcela = conta.parcela_atual && conta.total_parcelas
    ? ` (${conta.parcela_atual}/${conta.total_parcelas})`
    : "";
  return `${emoji} ${label}: ${conta.descricao}${parcela}`;
}

function buildRichDescription(conta: any): string {
  const valor = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(conta.valor);
  let desc = `💵 Valor: ${valor}`;
  if (conta.categoria) desc += `\n📁 Categoria: ${conta.categoria}`;
  if (conta.subcategoria) desc += ` › ${conta.subcategoria}`;
  if (conta.parcela_atual && conta.total_parcelas) {
    desc += `\n📋 Parcela: ${conta.parcela_atual} de ${conta.total_parcelas}`;
  }
  const contactLabel = conta.type === "pagar" ? "Fornecedor" : "Cliente";
  const contactValue = conta.type === "pagar" ? conta.fornecedor : conta.cliente;
  if (contactValue) desc += `\n🏢 ${contactLabel}: ${contactValue}`;
  if (conta.apelido) desc += `\n🏷️ Apelido: ${conta.apelido}`;
  if (conta.observacoes) desc += `\n📝 ${conta.observacoes}`;
  return desc;
}

/** Calcula a data de vencimento (YYYY-MM-DD) da fatura para um billing_month YYYY-MM e due_day */
function getInvoiceDueDate(billingMonth: string, dueDay: number): string {
  const [y, m] = billingMonth.split("-").map(Number);
  // Clamp do due_day pro último dia do mês quando necessário
  const lastDay = new Date(y, m, 0).getDate();
  const day = Math.min(dueDay, lastDay);
  return `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function buildInvoiceTitle(card: { name: string }, total: number, itemCount: number, dueDate: string, today: string): string {
  const valor = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(total);
  const isOverdue = dueDate < today;
  const emoji = isOverdue ? "🚨" : "💳";
  const prefix = isOverdue ? "FATURA ATRASADA" : "Fatura";
  const itensTxt = itemCount === 1 ? "1 item" : `${itemCount} itens`;
  return `${emoji} ${prefix} ${card.name}: ${valor} (${itensTxt})`;
}

function buildInvoiceDescription(
  card: { name: string; brand?: string; last_four_digits?: string | null },
  billingMonth: string,
  total: number,
  items: Array<{ descricao: string; valor: number; categoria?: string | null }>,
): string {
  const valor = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(total);
  const [y, m] = billingMonth.split("-");
  const monthLabel = new Date(Number(y), Number(m) - 1, 1).toLocaleDateString("pt-BR", { month: "long", year: "numeric" });

  let desc = `💳 Cartão: ${card.name}`;
  if (card.brand) desc += ` (${card.brand}`;
  if (card.last_four_digits) desc += ` ····${card.last_four_digits}`;
  if (card.brand) desc += `)`;
  desc += `\n📅 Competência: ${monthLabel}`;
  desc += `\n💵 Total: ${valor}`;
  desc += `\n🧾 ${items.length} ${items.length === 1 ? "lançamento" : "lançamentos"}`;

  // Top 5 categorias por soma
  const byCat = new Map<string, number>();
  for (const it of items) {
    const k = it.categoria || "Outros";
    byCat.set(k, (byCat.get(k) || 0) + Number(it.valor || 0));
  }
  const topCats = [...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (topCats.length) {
    desc += `\n\n🏷️ Top categorias:`;
    for (const [cat, sum] of topCats) {
      const v = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(sum);
      desc += `\n  • ${cat}: ${v}`;
    }
  }

  desc += `\n\nVeja detalhes no app Axia.`;
  return desc;
}

async function createGoogleEvent(
  accessToken: string,
  calendarId: string,
  event: { summary: string; description?: string; start: string; end?: string; allDay?: boolean; reminderMinutes?: number | null }
): Promise<{ id: string }> {
  const body: Record<string, unknown> = {
    summary: event.summary,
    description: event.description || "",
  };

  if (event.allDay) {
    const dateStr = event.start.substring(0, 10);
    body.start = { date: dateStr };
    body.end = { date: event.end?.substring(0, 10) || dateStr };
  } else {
    body.start = { dateTime: event.start, timeZone: "America/Sao_Paulo" };
    body.end = { dateTime: event.end || new Date(new Date(event.start).getTime() + 3600_000).toISOString(), timeZone: "America/Sao_Paulo" };
  }

  // O lembrete escolhido pelo usuário é o lembrete enviado (ver _shared/googleCalendarReminders.ts)
  body.reminders = buildReminders(event.reminderMinutes, !!event.allDay);

  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Google Calendar API error: ${res.status} ${err}`);
  }

  return await res.json();
}

async function patchGoogleEvent(
  accessToken: string,
  calendarId: string,
  eventId: string,
  patch: { summary?: string; description?: string; reminders?: unknown }
) {
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`,
    {
      method: "PATCH",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }
  );
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    const err = await res.text();
    console.error(`Patch event ${eventId} failed: ${res.status} ${err}`);
  }
}


async function deleteGoogleEvent(accessToken: string, calendarId: string, eventId: string) {
  try {
    const res = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      const err = await res.text();
      console.error(`Delete event ${eventId} failed: ${res.status} ${err}`);
    }
  } catch (err) {
    console.error(`Delete event ${eventId} error:`, err);
  }
}

async function cleanupOrphanAndPaidEvents(
  supabase: any,
  accessToken: string,
  calendarId: string,
  orgId: string,
  userId: string,
): Promise<number> {
  let cleaned = 0;

  // 1. Orphan events: conta foi deletada (FK SET NULL), mas não eventos custom/fatura
  const { data: orphans } = await supabase
    .from("calendar_events")
    .select("id, google_event_id, event_type")
    .eq("organization_id", orgId)
    .eq("user_id", userId)
    .is("related_conta_pagar_id", null)
    .is("related_conta_receber_id", null)
    .in("event_type", ["payment_reminder", "receivable_reminder"]);

  if (orphans?.length) {
    for (const evt of orphans) {
      if (evt.google_event_id) {
        await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
      }
      await supabase.from("calendar_events").delete().eq("id", evt.id);
      cleaned++;
    }
    console.log(`Cleaned ${orphans.length} orphan events for org ${orgId}`);
  }

  // Threshold: eventos com mais de 7 dias de atraso são silenciados
  const staleThreshold = new Date(Date.now() - 7 * 86400_000).toISOString().substring(0, 10);

  // 2. Eventos vinculados a contas_pagar — remover se: pago/cancelado, OU stale, OU é compra de cartão (não deveria existir)
  const { data: pagarEvents } = await supabase
    .from("calendar_events")
    .select("id, google_event_id, related_conta_pagar_id, start_at")
    .eq("organization_id", orgId)
    .eq("user_id", userId)
    .not("related_conta_pagar_id", "is", null);

  if (pagarEvents?.length) {
    const contaIds = pagarEvents.map((e: any) => e.related_conta_pagar_id);
    const { data: contas } = await supabase
      .from("contas_pagar")
      .select("id, status, data_vencimento, credit_card_id")
      .in("id", contaIds);

    const contaMap = new Map((contas || []).map((c: any) => [c.id, c]));

    for (const evt of pagarEvents) {
      const conta: any = contaMap.get(evt.related_conta_pagar_id);
      if (!conta) continue;
      const isDone = conta.status !== "pendente";
      const isStalePending = conta.status === "pendente" && conta.data_vencimento < staleThreshold;
      const isCardPurchase = !!conta.credit_card_id; // ❌ compras de cartão não deveriam estar aqui
      if (isDone || isStalePending || isCardPurchase) {
        if (evt.google_event_id) {
          await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
        }
        await supabase.from("calendar_events").delete().eq("id", evt.id);
        cleaned++;
      }
    }
  }

  // 3. Eventos vinculados a contas_receber — mesma lógica (sem cartão)
  const { data: receberEvents } = await supabase
    .from("calendar_events")
    .select("id, google_event_id, related_conta_receber_id, start_at")
    .eq("organization_id", orgId)
    .eq("user_id", userId)
    .not("related_conta_receber_id", "is", null);

  if (receberEvents?.length) {
    const contaIds = receberEvents.map((e: any) => e.related_conta_receber_id);
    const { data: contas } = await supabase
      .from("contas_receber")
      .select("id, status, data_vencimento")
      .in("id", contaIds);

    const contaMap = new Map((contas || []).map((c: any) => [c.id, c]));

    for (const evt of receberEvents) {
      const conta: any = contaMap.get(evt.related_conta_receber_id);
      if (!conta) continue;
      const isDone = conta.status !== "pendente";
      const isStalePending = conta.status === "pendente" && conta.data_vencimento < staleThreshold;
      if (isDone || isStalePending) {
        if (evt.google_event_id) {
          await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
        }
        await supabase.from("calendar_events").delete().eq("id", evt.id);
        cleaned++;
      }
    }
  }

  return cleaned;
}

/**
 * Sincroniza eventos consolidados de fatura de cartão.
 * - 1 evento por (cartão ativo, billing_month) que tenha pelo menos 1 lançamento pendente
 * - Atualiza título/descrição se total mudou
 * - Remove evento se fatura ficou totalmente paga ou sem itens
 * - Limita a faturas dentro da janela lookahead_days a partir de hoje
 */
async function syncCardInvoiceEvents(
  supabase: any,
  accessToken: string,
  calendarId: string,
  orgId: string,
  userId: string,
  lookaheadDays: number,
  reminderMinutes: number,
  workspacePrefix: string,
): Promise<{ created: number; updated: number; removed: number }> {
  let created = 0;
  let updated = 0;
  let removed = 0;

  const today = new Date().toISOString().substring(0, 10);
  const horizon = new Date(Date.now() + lookaheadDays * 86400_000).toISOString().substring(0, 10);

  // Carrega cartões ativos da org
  const { data: cards } = await supabase
    .from("credit_cards")
    .select("id, name, brand, due_day, last_four_digits, is_active")
    .eq("organization_id", orgId)
    .eq("is_active", true);

  if (!cards?.length) {
    // Sem cartões: ainda assim limpa eventos card_invoice antigos
    const { data: stale } = await supabase
      .from("calendar_events")
      .select("id, google_event_id")
      .eq("organization_id", orgId)
      .eq("user_id", userId)
      .eq("event_type", "card_invoice");
    for (const evt of stale || []) {
      if (evt.google_event_id) await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
      await supabase.from("calendar_events").delete().eq("id", evt.id);
      removed++;
    }
    return { created, updated, removed };
  }

  // Busca todas as compras de cartão pendentes da org (que tenham billing_month)
  const cardIds = cards.map((c: any) => c.id);
  const { data: purchases } = await supabase
    .from("contas_pagar")
    .select("id, descricao, valor, categoria, credit_card_id, billing_month, status")
    .eq("organization_id", orgId)
    .in("credit_card_id", cardIds)
    .eq("status", "pendente")
    .not("billing_month", "is", null);

  // Agrupa por (card_id, billing_month)
  const groupKey = (cardId: string, bm: string) => `${cardId}__${bm}`;
  const groups = new Map<string, { cardId: string; billingMonth: string; items: any[]; total: number }>();
  const purchasesList: any[] = (purchases as any[]) || [];
  for (const p of purchasesList) {
    const k = groupKey(p.credit_card_id, p.billing_month);
    const g = groups.get(k) || { cardId: p.credit_card_id, billingMonth: p.billing_month, items: [] as any[], total: 0 };
    g.items.push(p);
    g.total += Number(p.valor || 0);
    groups.set(k, g);
  }

  // Carrega eventos card_invoice existentes da org
  const { data: existingInvoiceEvents } = await supabase
    .from("calendar_events")
    .select("id, google_event_id, related_card_id, billing_month, title, description")
    .eq("organization_id", orgId)
    .eq("user_id", userId)
    .eq("event_type", "card_invoice");

  const existingMap = new Map<string, any>();
  for (const evt of existingInvoiceEvents || []) {
    if (evt.related_card_id && evt.billing_month) {
      existingMap.set(groupKey(evt.related_card_id, evt.billing_month), evt);
    }
  }

  const cardMap = new Map(cards.map((c: any) => [c.id, c]));

  // Cria/atualiza eventos para cada grupo válido
  for (const [k, g] of groups) {
    const card: any = cardMap.get(g.cardId);
    if (!card) continue;

    const dueDate = getInvoiceDueDate(g.billingMonth, card.due_day);

    // Filtro de janela: só sincroniza fatura cujo vencimento esteja dentro do lookahead OU já vencida
    // (faturas vencidas devem aparecer como ATRASADO até serem pagas)
    if (dueDate > horizon) continue;

    const title = workspacePrefix + buildInvoiceTitle(card, g.total, g.items.length, dueDate, today);
    const description = buildInvoiceDescription(card, g.billingMonth, g.total, g.items);

    const existing = existingMap.get(k);
    if (existing) {
      // Atualiza se mudou
      if (existing.title !== title || existing.description !== description) {
        if (existing.google_event_id) {
          await patchGoogleEvent(accessToken, calendarId, existing.google_event_id, {
            summary: title,
            description,
            reminders: buildReminders(reminderMinutes, true),
          });
        }
        await supabase
          .from("calendar_events")
          .update({ title, description, start_at: `${dueDate}T09:00:00-03:00`, synced_at: new Date().toISOString() })
          .eq("id", existing.id);
        updated++;
      }
      existingMap.delete(k); // marca como tratado
    } else {
      // Cria novo
      try {
        const googleEvent = await createGoogleEvent(accessToken, calendarId, {
          summary: title,
          description,
          start: dueDate,
          allDay: true,
          reminderMinutes,
        });

        await supabase.from("calendar_events").insert({
          organization_id: orgId,
          user_id: userId,
          title,
          description,
          start_at: `${dueDate}T09:00:00-03:00`,
          all_day: true,
          event_type: "card_invoice",
          google_event_id: googleEvent.id,
          related_card_id: g.cardId,
          billing_month: g.billingMonth,
          synced_at: new Date().toISOString(),
        });
        created++;
      } catch (err) {
        console.error(`Failed to create invoice event for card ${g.cardId} ${g.billingMonth}:`, err);
      }
    }
  }

  // O que sobrou em existingMap = faturas que não têm mais lançamentos pendentes → remover
  for (const [, evt] of existingMap) {
    if (evt.google_event_id) {
      await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
    }
    await supabase.from("calendar_events").delete().eq("id", evt.id);
    removed++;
  }

  return { created, updated, removed };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  try {
    const supabase: any = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const nowUTC = new Date();
    const brtHour = currentSlotHourBRT(nowUTC);

    const url = new URL(req.url);
    const force = url.searchParams.get("force") === "1";

    const { data: prefsList, error: prefsErr } = await supabase
      .from("gcal_sync_preferences")
      .select("*")
      .eq("enabled", true);

    if (prefsErr) throw prefsErr;
    if (!prefsList?.length) {
      return new Response(JSON.stringify({ orgs_processed: 0, events_created: 0, events_cleaned: 0, invoice_events: { created: 0, updated: 0, removed: 0 } }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const activePrefs = force
      ? prefsList
      : prefsList.filter((p: any) => matchesSlot([p.sync_hour_1, p.sync_hour_2, p.sync_hour_3], brtHour));

    if (!activePrefs.length) {
      return new Response(JSON.stringify({ orgs_processed: 0, events_created: 0, events_cleaned: 0, note: `No orgs scheduled for BRT hour ${brtHour}` }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let totalOrgs = 0;
    let totalEvents = 0;
    let totalCleaned = 0;
    let totalInvoiceCreated = 0;
    let totalInvoiceUpdated = 0;
    let totalInvoiceRemoved = 0;

    for (const pref of activePrefs) {
      try {
        // Cada pessoa do espaço tem a sua agenda: um token por (organização, usuário).
        const { data: tokenRows } = await supabase
          .from("google_calendar_tokens")
          .select("*")
          .eq("organization_id", pref.organization_id);

        if (!tokenRows?.length) continue;

        // Rótulo do espaço: só prefixa quando a pessoa vive em mais de uma organização
        const { data: orgRow } = await supabase
          .from("organizations")
          .select("name")
          .eq("id", pref.organization_id)
          .maybeSingle();
        const orgName: string = orgRow?.name || "";

        // === CONTAS PENDENTES DO ESPAÇO (iguais para todos os membros) ===
        const now = new Date();
        const futureDate = new Date(now.getTime() + pref.lookahead_days * 86400_000);
        const nowStr = now.toISOString().substring(0, 10);
        const futureStr = futureDate.toISOString().substring(0, 10);

        const contasToSync: any[] = [];

        if (pref.sync_contas_pagar) {
          const { data: contasPagar } = await supabase
            .from("contas_pagar")
            .select("id, descricao, valor, data_vencimento, fornecedor, categoria, subcategoria, parcela_atual, total_parcelas, apelido, observacoes")
            .eq("organization_id", pref.organization_id)
            .eq("status", "pendente")
            .is("credit_card_id", null) // ✅ EXCLUI compras de cartão
            .gte("data_vencimento", nowStr)
            .lte("data_vencimento", futureStr);

          if (contasPagar?.length) {
            contasToSync.push(
              ...contasPagar.map((c: any) => ({
                ...c,
                type: "pagar",
                related_field: "related_conta_pagar_id",
                event_type: "payment_reminder",
              }))
            );
          }
        }

        if (pref.sync_contas_receber) {
          const { data: contasReceber } = await supabase
            .from("contas_receber")
            .select("id, descricao, valor, data_vencimento, cliente, categoria, subcategoria, parcela_atual, total_parcelas, observacoes")
            .eq("organization_id", pref.organization_id)
            .eq("status", "pendente")
            .gte("data_vencimento", nowStr)
            .lte("data_vencimento", futureStr);

          if (contasReceber?.length) {
            contasToSync.push(
              ...contasReceber.map((c: any) => ({
                ...c,
                type: "receber",
                fornecedor: c.cliente,
                related_field: "related_conta_receber_id",
                event_type: "receivable_reminder",
              }))
            );
          }
        }

        const pagarIds = contasToSync.filter((c: any) => c.type === "pagar").map((c: any) => c.id);
        const receberIds = contasToSync.filter((c: any) => c.type === "receber").map((c: any) => c.id);

        for (const tokenRow of tokenRows) {
          try {
            const accessToken = await refreshAccessToken(supabase, tokenRow);
            const calendarId = tokenRow.calendar_id || "primary";
            const reminderMinutes: number = pref.reminder_minutes ?? 1440;

            const { count: orgCount } = await supabase
              .from("organization_memberships")
              .select("organization_id", { count: "exact", head: true })
              .eq("user_id", tokenRow.user_id)
              .eq("active", true);
            const workspacePrefix = (orgCount ?? 1) > 1 && orgName ? `[${orgName}] ` : "";

            // === CLEANUP: remove orphan + paid/cancelled + compras de cartão erroneamente sincronizadas ===
            const cleaned = await cleanupOrphanAndPaidEvents(
              supabase,
              accessToken,
              calendarId,
              pref.organization_id,
              tokenRow.user_id,
            );
            totalCleaned += cleaned;

            // === SYNC: faturas consolidadas de cartão ===
            if (pref.sync_contas_pagar) {
              const inv = await syncCardInvoiceEvents(
                supabase,
                accessToken,
                calendarId,
                pref.organization_id,
                tokenRow.user_id,
                pref.lookahead_days,
                reminderMinutes,
                workspacePrefix,
              );
              totalInvoiceCreated += inv.created;
              totalInvoiceUpdated += inv.updated;
              totalInvoiceRemoved += inv.removed;
            }

            if (!contasToSync.length) continue;

            // Deduplicate — por (organização, pessoa, lançamento)
            const existingSet = new Set<string>();

            if (pagarIds.length) {
              const { data: existing } = await supabase
                .from("calendar_events")
                .select("related_conta_pagar_id")
                .eq("organization_id", pref.organization_id)
                .eq("user_id", tokenRow.user_id)
                .in("related_conta_pagar_id", pagarIds);
              (existing || []).forEach((e: any) => existingSet.add(e.related_conta_pagar_id));
            }

            if (receberIds.length) {
              const { data: existing } = await supabase
                .from("calendar_events")
                .select("related_conta_receber_id")
                .eq("organization_id", pref.organization_id)
                .eq("user_id", tokenRow.user_id)
                .in("related_conta_receber_id", receberIds);
              (existing || []).forEach((e: any) => existingSet.add(e.related_conta_receber_id));
            }

            const toCreate = contasToSync.filter((c: any) => !existingSet.has(c.id));

            for (const conta of toCreate) {
              try {
                const title = workspacePrefix + buildRichTitle(conta);
                const desc = buildRichDescription(conta);

                const googleEvent = await createGoogleEvent(accessToken, calendarId, {
                  summary: title,
                  description: desc,
                  start: conta.data_vencimento,
                  allDay: true,
                  reminderMinutes,
                });

                const insertData: Record<string, any> = {
                  organization_id: pref.organization_id,
                  user_id: tokenRow.user_id,
                  title,
                  description: desc,
                  start_at: `${conta.data_vencimento}T09:00:00-03:00`,
                  all_day: true,
                  event_type: conta.event_type,
                  google_event_id: googleEvent.id,
                  synced_at: new Date().toISOString(),
                };

                if (conta.type === "pagar") {
                  insertData.related_conta_pagar_id = conta.id;
                } else {
                  insertData.related_conta_receber_id = conta.id;
                }

                await supabase.from("calendar_events").insert(insertData);
                totalEvents++;
              } catch (err) {
                console.error(`Failed to sync conta ${conta.id}:`, err);
              }
            }
          } catch (err) {
            console.error(`Failed to process token ${tokenRow.id}:`, err);
          }
        }

        totalOrgs++;
      } catch (err) {
        console.error(`Failed to process org ${pref.organization_id}:`, err);
      }
    }


    return new Response(
      JSON.stringify({
        orgs_processed: totalOrgs,
        events_created: totalEvents,
        events_cleaned: totalCleaned,
        invoice_events: {
          created: totalInvoiceCreated,
          updated: totalInvoiceUpdated,
          removed: totalInvoiceRemoved,
        },
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("google-calendar-cron error:", err);
    return new Response(JSON.stringify({ error: "Erro interno" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
