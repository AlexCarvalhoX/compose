// Webhook do número comercial (Evolution isolada axia-outreach-01).
// Marca contato como respondeu, pausa a régua, popula Inbox.
// verify_jwt = false (público, protegido por payload/instance).

import "https://deno.land/x/xhr@0.1.0/mod.ts";
import { createClient } from "npm:@supabase/supabase-js@2.95.3";
import { safeEqual } from "../_shared/safeEqual.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  // Shared-secret obrigatório (Evolution envia via query string ou header).
  const OUTREACH_SECRET = Deno.env.get("WHATSAPP_OUTREACH_SECRET") || "";
  const url = new URL(req.url);
  const provided = url.searchParams.get("secret") || req.headers.get("x-outreach-secret") || "";
  if (!safeEqual(provided, OUTREACH_SECRET)) {
    console.warn("[outreach_webhook_rejected]", JSON.stringify({ configured: OUTREACH_SECRET.length > 0, has_secret: provided.length > 0 }));
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);


  try {
    const payload = await req.json();
    // Evolution payload esperado (compatível com API padrão):
    // { event: 'messages.upsert', instance: 'axia-outreach-01', data: { key: { remoteJid, fromMe, id }, message: { conversation, extendedTextMessage }, ... } }
    const event = payload?.event;
    const instance = payload?.instance;
    const data = payload?.data;
    // Evolution manda ora 'messages.update', ora 'MESSAGES_UPDATE'.
    const eventKey = String(event ?? "").toLowerCase().replace(/_/g, ".");

    // --- Confirmação de entrega/leitura (ack do provedor) ---
    // A mensagem já foi gravada como 'enviado' no disparo; aqui só carimbamos
    // o que o WhatsApp confirmou. Nunca rebaixa um status já mais avançado.
    if (eventKey === "messages.update" || eventKey === "send.message.update" || eventKey === "messages.ack") {

      const expectedInstance = await supabase.from("outreach_numbers")
        .select("evolution_instance").eq("evolution_instance", instance).maybeSingle();
      if (!expectedInstance.data) {
        return new Response(JSON.stringify({ ignored: true, reason: "instancia_nao_autorizada" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const updates = Array.isArray(data) ? data : [data ?? payload];
      const results: Array<Record<string, unknown>> = [];
      for (const update of updates) {
        const keyId = update?.key?.id ?? update?.keyId ?? update?.update?.key?.id ?? payload?.keyId ?? null;
        const rawStatus = String(update?.status ?? update?.update?.status ?? "").toUpperCase();
        if (!keyId || !rawStatus) { results.push({ ignored: "ack_sem_id_ou_status" }); continue; }

        const RANK: Record<string, number> = { agendado: 0, enviado: 1, entregue: 2, lido: 3 };
        let target: "entregue" | "lido" | null = null;
        if (["DELIVERY_ACK", "DELIVERED", "3"].includes(rawStatus)) target = "entregue";
        if (["READ", "PLAYED", "4", "5"].includes(rawStatus)) target = "lido";
        if (!target) { results.push({ ignored: "status_sem_entrega", status: rawStatus }); continue; }

        const { data: row } = await supabase.from("outreach_message_log")
          .select("id, status, delivered_at, read_at, enrollment_id, step_ordem, contact_id, sequence_id")
          .eq("provider_message_id", keyId).eq("direction", "outbound").maybeSingle();
        if (!row) { results.push({ ignored: "mensagem_desconhecida", keyId }); continue; }

        const nowAck = new Date().toISOString();
        const patch: Record<string, unknown> = {};
        if ((RANK[row.status] ?? 0) < RANK[target]) patch.status = target;
        if (!row.delivered_at) patch.delivered_at = nowAck;
        if (target === "lido" && !row.read_at) patch.read_at = nowAck;
        if (Object.keys(patch).length > 0) await supabase.from("outreach_message_log").update(patch).eq("id", row.id);

        // A entrega real, e não o HTTP 2xx, confirma e avança a régua.
        if (row.enrollment_id && !row.delivered_at) {
          const nextOrdem = Number(row.step_ordem || 0);
          const { data: nextStep } = await supabase.from("outreach_sequence_steps")
            .select("delay_horas").eq("sequence_id", row.sequence_id).eq("ordem", nextOrdem + 1).maybeSingle();
          if (nextStep) {
            await supabase.from("outreach_enrollments").update({
              status: "agendado", current_step_ordem: nextOrdem, last_sent_step_ordem: nextOrdem,
              last_sent_at: nowAck, next_send_at: new Date(Date.now() + nextStep.delay_horas * 3600_000).toISOString(),
              last_skip_reason: null, last_skip_at: null,
            }).eq("id", row.enrollment_id).eq("status", "em_execucao");
          } else {
            await supabase.from("outreach_enrollments").update({
              status: "concluido_sem_resposta", finished_at: nowAck, current_step_ordem: nextOrdem,
              last_sent_step_ordem: nextOrdem, last_sent_at: nowAck, next_send_at: null,
              last_skip_reason: null, last_skip_at: null,
            }).eq("id", row.enrollment_id).eq("status", "em_execucao");
          }
          if (row.contact_id) await supabase.from("outreach_contacts")
            .update({ last_message_at: nowAck, status: "em_regua" }).eq("id", row.contact_id);
        }
        console.log("[outreach_ack]", JSON.stringify({ keyId, from: row.status, to: target, instance }));
        results.push({ ok: true, keyId, ack: target });
      }
      return new Response(JSON.stringify({ ok: true, results }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (eventKey !== "messages.upsert" || data?.key?.fromMe) {
      return new Response(JSON.stringify({ ignored: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }


    const remoteJid: string = data?.key?.remoteJid || "";
    const rawDigits = remoteJid.replace(/\D/g, "");
    const phone = "+" + rawDigits.replace(/^55(\d+)$/, "55$1");
    const providerId = data?.key?.id || null;
    const body = data?.message?.conversation || data?.message?.extendedTextMessage?.text || "(mídia)";

    // Normalize to the same canonical form used by outreach_contacts.telefone_normalizado
    const { data: normalizedPhone } = await supabase.rpc("normalize_phone_br", { phone: rawDigits });

    // Localizar contato pelo telefone normalizado (best-effort — pode existir múltiplos)
    const { data: contacts } = await supabase
      .from("outreach_contacts")
      .select("*")
      .eq("telefone_normalizado", normalizedPhone)
      .limit(5);
    if (!contacts || contacts.length === 0) {
      // Log órfão
      try {
        await supabase.from("outreach_message_log").insert({
          contact_id: null as any, canal: "whatsapp", direction: "inbound", status: "recebido",
          from_addr: phone, body, provider_message_id: providerId, metadata: { orphan: true, instance },
        } as any);
      } catch { /* ignore */ }
      return new Response(JSON.stringify({ orphan: true, phone }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const nowIso = new Date().toISOString();

    for (const c of contacts) {
      // Grava mensagem inbound
      await supabase.from("outreach_message_log").insert({
        contact_id: c.id, canal: "whatsapp", direction: "inbound", status: "recebido",
        from_addr: phone, body, provider_message_id: providerId,
      });
      // Marca contato como respondeu (sem sobrepor convertido/opt_out)
      if (!["convertido", "opt_out"].includes(c.status)) {
        await supabase.from("outreach_contacts").update({ status: "respondeu", last_reply_at: nowIso }).eq("id", c.id);
      }
      // Pausa enrollments ativos
      await supabase.from("outreach_enrollments").update({ status: "pausado_resposta", pause_reason: "resposta_recebida" })
        .eq("contact_id", c.id).in("status", ["agendado", "em_execucao"]);
    }

    // Kick worker pra recalcular o próximo wakeup (contatos pausados podem ter mudado o horizonte).
    if (contacts.length > 0) {
      supabase.functions.invoke("outreach-dispatch-worker", { body: { trigger: "response" } }).catch(() => {});
    }

    return new Response(JSON.stringify({ ok: true, matched: contacts.length }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (e: any) {
    console.error("[receive-outreach-whatsapp] error:", e);
    return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
});
