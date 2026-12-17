import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { corsHeaders } from "https://esm.sh/@supabase/supabase-js@2.95.3/cors";
import { buildReminders } from "../_shared/googleCalendarReminders.ts";

const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID")!;
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CALENDAR_CLIENT_SECRET")!;

interface GoogleTokens {
  access_token: string;
  refresh_token: string;
  expires_at: string;
  calendar_id: string;
  id: string;
  organization_id: string;
  user_id: string;
}

async function refreshAccessToken(
  supabase: any,
  tokenRow: GoogleTokens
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
  patch: Record<string, unknown>,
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
    console.error(`Patch event ${eventId} failed: ${res.status} ${await res.text()}`);
  }
}

async function deleteGoogleEvent(accessToken: string, calendarId: string, eventId: string) {
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(`Delete failed: ${res.status}`);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUser = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: req.headers.get("Authorization")! } } }
    );

    const { data: { user }, error: authErr } = await supabaseUser.auth.getUser();
    if (authErr || !user) {
      return new Response(JSON.stringify({ error: "Não autenticado" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const supabase: any = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { data: profile } = await supabase
      .from("profiles")
      .select("organization_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (!profile?.organization_id) {
      return new Response(JSON.stringify({ ok: false, error: "Organização não encontrada" }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const orgId = profile.organization_id;

    const { data: tokenRow } = await supabase
      .from("google_calendar_tokens")
      .select("*")
      .eq("organization_id", orgId)
      .eq("user_id", user.id)
      .maybeSingle();

    if (!tokenRow) {
      return new Response(JSON.stringify({ ok: false, error: "Google Calendar não conectado" }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const body = await req.json();
    const { action } = body;

    const accessToken = await refreshAccessToken(supabase, tokenRow as GoogleTokens);
    const calendarId = tokenRow.calendar_id || "primary";

    if (action === "create_event") {
      const { title, description, start_at, end_at, all_day, event_type, related_conta_pagar_id, related_conta_receber_id } = body;

      // If rich data fields are present, use buildRichTitle/Description
      const hasRichData = body.descricao && body.valor != null;
      let finalTitle = title;
      let finalDescription = description;

      if (hasRichData) {
        finalTitle = buildRichTitle(body);
        finalDescription = buildRichDescription(body);
      }

      if (!finalTitle || !start_at) {
        return new Response(JSON.stringify({ ok: false, error: "Título e data de início são obrigatórios" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const googleEvent = await createGoogleEvent(accessToken, calendarId, {
        summary: finalTitle,
        description: finalDescription,
        start: start_at,
        end: end_at,
        allDay: all_day,
        reminderMinutes: body.reminder_minutes ?? null,
      });

      await supabase.from("calendar_events").insert({
        organization_id: orgId,
        user_id: user.id,
        title: finalTitle,
        description: finalDescription,
        start_at,
        end_at,
        all_day: all_day || false,
        event_type: event_type || "custom",
        related_conta_pagar_id: related_conta_pagar_id || null,
        related_conta_receber_id: related_conta_receber_id || null,
        google_event_id: googleEvent.id,
        synced_at: new Date().toISOString(),
      });

      return new Response(JSON.stringify({ success: true, google_event_id: googleEvent.id }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "delete_event") {
      const { event_id } = body;
      const { data: evt } = await supabase
        .from("calendar_events")
        .select("google_event_id")
        .eq("id", event_id)
        .eq("organization_id", orgId)
        .eq("user_id", user.id)
        .maybeSingle();

      if (evt?.google_event_id) {
        await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
      }

      await supabase.from("calendar_events").delete().eq("id", event_id).eq("organization_id", orgId);

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "sync_reminders") {
      const { data: prefs } = await supabase
        .from("gcal_sync_preferences")
        .select("*")
        .eq("organization_id", orgId)
        .maybeSingle();

      const lookaheadDays = prefs?.lookahead_days ?? 7;
      const syncPagar = prefs?.sync_contas_pagar ?? true;
      const syncReceber = prefs?.sync_contas_receber ?? true;
      const reminderMinutes: number = prefs?.reminder_minutes ?? 1440;

      const now = new Date();
      const futureDate = new Date(now.getTime() + lookaheadDays * 86400_000);
      const nowStr = now.toISOString().substring(0, 10);
      const futureStr = futureDate.toISOString().substring(0, 10);

      let allContas: any[] = [];

      if (syncPagar) {
        const { data: contasPagar } = await supabase
          .from("contas_pagar")
          .select("id, descricao, valor, data_vencimento, fornecedor, categoria, subcategoria, parcela_atual, total_parcelas, apelido, observacoes")
          .eq("organization_id", orgId)
          .eq("status", "pendente")
          .lte("data_vencimento", futureStr);

        if (contasPagar?.length) {
          allContas.push(...contasPagar.map((c: any) => ({ ...c, type: "pagar" })));
        }
      }

      if (syncReceber) {
        const { data: contasReceber } = await supabase
          .from("contas_receber")
          .select("id, descricao, valor, data_vencimento, cliente, categoria, subcategoria, parcela_atual, total_parcelas, observacoes")
          .eq("organization_id", orgId)
          .eq("status", "pendente")
          .lte("data_vencimento", futureStr);

        if (contasReceber?.length) {
          allContas.push(...contasReceber.map((c: any) => ({ ...c, type: "receber", fornecedor: c.cliente })));
        }
      }

      if (!allContas.length) {
        return new Response(JSON.stringify({ success: true, synced: 0 }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const pagarIds = allContas.filter(c => c.type === "pagar").map(c => c.id);
      const receberIds = allContas.filter(c => c.type === "receber").map(c => c.id);
      const existingIds = new Set<string>();

      if (pagarIds.length) {
        const { data: existing } = await supabase
          .from("calendar_events")
          .select("related_conta_pagar_id")
          .eq("organization_id", orgId)
          .eq("user_id", user.id)
          .in("related_conta_pagar_id", pagarIds);
        (existing || []).forEach((e: any) => existingIds.add(e.related_conta_pagar_id));
      }

      if (receberIds.length) {
        const { data: existing } = await supabase
          .from("calendar_events")
          .select("related_conta_receber_id")
          .eq("organization_id", orgId)
          .eq("user_id", user.id)
          .in("related_conta_receber_id", receberIds);
        (existing || []).forEach((e: any) => existingIds.add(e.related_conta_receber_id));
      }

      const toSync = allContas.filter(c => !existingIds.has(c.id));

      let synced = 0;
      for (const conta of toSync) {
        try {
          const title = buildRichTitle(conta);
          const desc = buildRichDescription(conta);

          const googleEvent = await createGoogleEvent(accessToken, calendarId, {
            summary: title,
            description: desc,
            start: conta.data_vencimento,
            allDay: true,
            reminderMinutes,
          });

          const insertData: Record<string, any> = {
            organization_id: orgId,
            user_id: user.id,
            title,
            description: desc,
            start_at: `${conta.data_vencimento}T09:00:00-03:00`,
            all_day: true,
            event_type: conta.type === "pagar" ? "payment_reminder" : "receivable_reminder",
            google_event_id: googleEvent.id,
            synced_at: new Date().toISOString(),
          };

          if (conta.type === "pagar") {
            insertData.related_conta_pagar_id = conta.id;
          } else {
            insertData.related_conta_receber_id = conta.id;
          }

          await supabase.from("calendar_events").insert(insertData);
          synced++;
        } catch (err) {
          console.error(`Failed to sync conta ${conta.id}:`, err);
        }
      }

      return new Response(JSON.stringify({ success: true, synced }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // Mudou o lembrete na tela? Os eventos já criados são reescritos com o novo alarme.
    if (action === "apply_reminders") {
      const { data: prefs } = await supabase
        .from("gcal_sync_preferences")
        .select("reminder_minutes")
        .eq("organization_id", orgId)
        .maybeSingle();

      const reminderMinutes: number =
        typeof body.reminder_minutes === "number" ? body.reminder_minutes : (prefs?.reminder_minutes ?? 1440);

      const { data: events } = await supabase
        .from("calendar_events")
        .select("google_event_id, all_day")
        .eq("organization_id", orgId)
        .eq("user_id", user.id)
        .not("google_event_id", "is", null);

      let updated = 0;
      for (const evt of events || []) {
        await patchGoogleEvent(accessToken, calendarId, evt.google_event_id, {
          reminders: buildReminders(reminderMinutes, evt.all_day !== false),
        });
        updated++;
      }

      return new Response(JSON.stringify({ success: true, updated }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }



    if (action === "cleanup_paid") {
      const { conta_id, table } = body;
      if (!conta_id) {
        return new Response(JSON.stringify({ error: "conta_id obrigatório" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const column = table === "contas_receber" ? "related_conta_receber_id" : "related_conta_pagar_id";
      const { data: events } = await supabase
        .from("calendar_events")
        .select("id, google_event_id")
        .eq("organization_id", orgId)
        .eq("user_id", user.id)
        .eq(column, conta_id);

      let removed = 0;
      for (const evt of events || []) {
        try {
          if (evt.google_event_id) {
            await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
          }
          await supabase.from("calendar_events").delete().eq("id", evt.id);
          removed++;
        } catch (err) {
          console.error(`cleanup_paid: failed to remove event ${evt.id}:`, err);
        }
      }

      return new Response(JSON.stringify({ success: true, removed }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "disconnect") {
      // Clean up all Google Calendar events before disconnecting
      const { data: allEvents } = await supabase
        .from("calendar_events")
        .select("id, google_event_id")
        .eq("organization_id", orgId)
        .eq("user_id", user.id);

      for (const evt of allEvents || []) {
        try {
          if (evt.google_event_id) {
            await deleteGoogleEvent(accessToken, calendarId, evt.google_event_id);
          }
          await supabase.from("calendar_events").delete().eq("id", evt.id);
        } catch (err) {
          console.error(`disconnect cleanup: failed ${evt.id}:`, err);
        }
      }

      await supabase
        .from("google_calendar_tokens")
        .delete()
        .eq("organization_id", orgId)
        .eq("user_id", user.id);

      // Preferência é do espaço: só some quando ninguém mais está conectado nele
      const { count: remaining } = await supabase
        .from("google_calendar_tokens")
        .select("id", { count: "exact", head: true })
        .eq("organization_id", orgId);

      if (!remaining) {
        await supabase
          .from("gcal_sync_preferences")
          .delete()
          .eq("organization_id", orgId);
      }

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "toggle_auto_sync") {
      const { enabled } = body;
      const { data: existingPrefs } = await supabase
        .from("gcal_sync_preferences")
        .select("id")
        .eq("organization_id", orgId)
        .maybeSingle();

      if (existingPrefs) {
        await supabase
          .from("gcal_sync_preferences")
          .update({ enabled: !!enabled, updated_at: new Date().toISOString() })
          .eq("organization_id", orgId);
      } else {
        await supabase
          .from("gcal_sync_preferences")
          .insert({ organization_id: orgId, user_id: user.id, enabled: !!enabled });
      }

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    return new Response(JSON.stringify({ error: "Ação inválida" }), {
      status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    console.error("google-calendar-sync error:", err);
    return new Response(JSON.stringify({ error: "Erro interno" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
