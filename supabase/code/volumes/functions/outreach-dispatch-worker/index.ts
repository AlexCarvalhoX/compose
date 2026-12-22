import { sendAppEmail } from '../_shared/appEmail.ts'
// Dispatch worker do módulo Outreach — event-driven.
// - Kicks diretos via supabase.functions.invoke (enroll, kill_switch ON, resposta, manual).
// - Cron guardião a cada 15min só passa se app_settings.outreach_next_wakeup_at <= now().
// - Ao fim, re-agenda ele mesmo escrevendo o próximo wakeup (ou null pra dormir).


import { createClient } from "npm:@supabase/supabase-js@2.95.3";
import { buildEvolutionEndpoint, getEvolutionOrigin } from "../_shared/evolutionUrl.ts";
import { requireCronAuth } from "../_shared/cronAuth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface Enrollment {
  id: string;
  contact_id: string;
  sequence_id: string;
  status: string;
  current_step_ordem: number;
  next_send_at: string | null;
}

const ACK_TIMEOUT_MS = 30 * 60_000;
const SILENCE_BLOCK_SIZE = 3;
/** Marca das inscrições que voltaram pra fila porque a entrega não foi confirmada. */
const REPAIR_REASON = "reprocessado_jid_corrigido";
/** Reenvio de falha sai em lote pequeno, com respiro longo entre as mensagens. */
const REPAIR_BATCH = 2;
const REPAIR_GAP_MS = 180_000;

// ---------------------------------------------------------------------------
// Anti-bloqueio: reputação antes de volume.
// ---------------------------------------------------------------------------
/** Piso absoluto entre duas mensagens do MESMO número, acima de qualquer meta. */
const MIN_GAP_MINUTES = 8;
/** Jitter só pra cima: o relógio nunca fica perfeito e nunca acelera. */
const JITTER_UP_MAX = 0.45;
/** Atraso humano (ms) sorteado antes de cada envio. */
const HUMAN_DELAY_MAX_MS = 25_000;
/** Margem no fim da janela: nada dispara nos últimos minutos. */
const WINDOW_TAIL_MINUTES = 10;
/** Deslocamento máximo (min) da primeira mensagem após a abertura da janela. */
const WINDOW_OPEN_JITTER_MIN = 40;
/** Teto duro do chip, mesmo maduro. */
const HARD_DAILY_CAP = 120;
/** Curva de aquecimento: teto/dia por semana desde `warmup_iniciado_em`. */
const WARMUP_STEPS = [20, 40, 60, 80];
/** Nos primeiros dias o teto também vale por hora. */
const WARMUP_HOURLY_DAYS = 3;
/** Freio de qualidade: taxa de falha do dia que pausa o chip. */
const FAILURE_RATE_PAUSE = 0.2;
const FAILURE_MIN_SAMPLE = 10;

interface Sequence {
  id: string;
  nome: string;
  status: string;
  janela_inicio_hora: number;
  janela_fim_hora: number;
  dias_semana: number[];
  throttle_msgs_por_hora: number;
  /** Teto de mensagens enviadas por dia (BRT) nesta régua. */
  max_envios_por_dia: number;
  /** 'automatico' = worker dispara sozinho; 'manual' = só depois de liberar o dia no painel. */
  modo_disparo: "automatico" | "manual";
  intervalo_min_minutos: number;
  intervalo_max_minutos: number;
  /** Data (BRT) em que o admin liberou o disparo do dia (modo manual). */
  liberacao_manual_em: string | null;
  /** Pausa de almoço (12h–14h BRT) — janela mais humana. */
  pausa_almoco: boolean;
}



interface Contact {
  id: string;
  nome: string | null;
  telefone: string | null;
  email: string | null;
  status: string;
}

function renderTemplate(tpl: string, contact: Contact): string {
  const nome = (contact.nome || "").trim();
  const primeiro = nome.split(/\s+/)[0] || "";
  return tpl.replaceAll("{{nome}}", nome).replaceAll("{{primeiro_nome}}", primeiro);
}

// BRT (UTC-3) helpers
function brtParts(d: Date) {
  const brt = new Date(d.getTime() - 3 * 3600_000);
  return { h: brt.getUTCHours(), m: brt.getUTCMinutes(), dow: brt.getUTCDay() === 0 ? 7 : brt.getUTCDay(), y: brt.getUTCFullYear(), mo: brt.getUTCMonth(), d: brt.getUTCDate() };
}

/** Data BRT no formato YYYY-MM-DD (usada pelo teto diário e pela liberação manual). */
function brtDateKey(d: Date = new Date()): string {
  const p = brtParts(d);
  return `${p.y}-${String(p.mo + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Início do dia BRT em ISO/UTC — janela de contagem do teto diário. */
function brtDayStartIso(d: Date = new Date()): string {
  const p = brtParts(d);
  return new Date(Date.UTC(p.y, p.mo, p.d, 3, 0, 0)).toISOString();
}

/** Minutos úteis restantes da janela de hoje, já descontando almoço e margem final. */
function usableMinutesLeft(seq: Sequence, at: Date = new Date()): number {
  const p = brtParts(at);
  const nowMin = p.h * 60 + p.m;
  const endMin = seq.janela_fim_hora * 60 - WINDOW_TAIL_MINUTES;
  if (nowMin >= endMin) return 0;
  let left = endMin - nowMin;
  if (seq.pausa_almoco !== false) {
    // Desconta a interseção com 12h–14h ainda por vir.
    const lunchStart = 12 * 60, lunchEnd = 14 * 60;
    const overlap = Math.max(0, Math.min(endMin, lunchEnd) - Math.max(nowMin, lunchStart));
    left -= overlap;
  }
  return Math.max(0, left);
}

/**
 * Espaçamento (minutos) até o próximo envio da régua.
 *
 * REGRA ANTI-BLOQUEIO: o ritmo NUNCA é comprimido pela meta. O piso é
 * `max(intervalo_min, MIN_GAP_MINUTES)` e o jitter só soma. Se a meta do dia
 * não cabe na janela com esse piso, é a meta que cede — o excedente fica
 * pra amanhã.
 */
function pacingMinutes(seq: Sequence, _remainingSends: number, at: Date = new Date()): number {
  const floor = Math.max(MIN_GAP_MINUTES, seq.intervalo_min_minutos ?? 25);
  const ceil = Math.max(floor, seq.intervalo_max_minutos ?? 75);
  const base = floor + Math.random() * (ceil - floor);
  const jitter = base * (Math.random() * JITTER_UP_MAX);
  return Math.max(floor, Math.round(base + jitter));
}

/** Quantos envios ainda cabem hoje respeitando o piso de ritmo. */
function sendsThatFitToday(seq: Sequence, at: Date = new Date()): number {
  const floor = Math.max(MIN_GAP_MINUTES, seq.intervalo_min_minutos ?? 25);
  return Math.max(0, Math.floor(usableMinutesLeft(seq, at) / floor) + 1);
}

/** Teto efetivo do chip hoje: menor entre o cap configurado e a curva de aquecimento. */
function warmupCap(waNumber: any): { cap: number; semana: number; emAquecimento: boolean } {
  const configured = Math.min(HARD_DAILY_CAP, waNumber?.warmup_cap_diario ?? 20);
  const iniciado = waNumber?.warmup_iniciado_em ? new Date(waNumber.warmup_iniciado_em) : null;
  if (!iniciado || Number.isNaN(iniciado.getTime())) {
    // Sem aquecimento registrado o chip é tratado como novo — degrau 1.
    return { cap: Math.min(configured, WARMUP_STEPS[0]), semana: 1, emAquecimento: true };
  }
  const dias = Math.floor((Date.now() - iniciado.getTime()) / 86_400_000) + 1;
  const semana = Math.max(1, Math.ceil(dias / 7));
  if (semana > WARMUP_STEPS.length) return { cap: configured, semana, emAquecimento: false };
  return { cap: Math.min(configured, WARMUP_STEPS[semana - 1]), semana, emAquecimento: true };
}

/** Dias desde o início do aquecimento (1 = primeiro dia). */
function warmupDay(waNumber: any): number {
  const iniciado = waNumber?.warmup_iniciado_em ? new Date(waNumber.warmup_iniciado_em) : null;
  if (!iniciado || Number.isNaN(iniciado.getTime())) return 1;
  return Math.floor((Date.now() - iniciado.getTime()) / 86_400_000) + 1;
}


/** Destino que a Evolution entende: só dígitos com DDI, sem `+` e sem máscara. */
function toEvolutionNumber(raw: string | null | undefined): string | null {
  const digits = (raw || "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  if (digits.startsWith("55")) {
    const local = digits.slice(2);
    if (local.length === 10) return `55${local.slice(0, 2)}9${local.slice(2)}`;
    if (local.length === 11) return `55${local}`;
    return digits;
  }
  return digits;
}

/** Variações que o WhatsApp brasileiro pode registrar para o mesmo celular. */
function evolutionNumberCandidates(raw: string | null | undefined): string[] {
  const primary = toEvolutionNumber(raw);
  if (!primary) return [];
  const candidates = [primary];
  if (primary.startsWith("55")) {
    const local = primary.slice(2);
    if (local.length === 11 && local[2] === "9") candidates.push(`55${local.slice(0, 2)}${local.slice(3)}`);
    if (local.length === 10) candidates.push(`55${local.slice(0, 2)}9${local.slice(2)}`);
  }
  return [...new Set(candidates)];
}

/** Falha permanente = não adianta tentar de novo (número não existe / inválido). */
function isPermanentFailure(err: string | null): boolean {
  if (!err) return false;
  return /"exists"\s*:\s*false|number_not_on_whatsapp|invalid_number|numero_invalido/i.test(err);
}



function isInsideWindow(seq: Sequence, at: Date = new Date()): boolean {
  const p = brtParts(at);
  if (!seq.dias_semana.includes(p.dow)) return false;
  const nowMin = p.h * 60 + p.m;
  if (nowMin < seq.janela_inicio_hora * 60) return false;
  // Margem no fim: nada dispara nos últimos minutos da janela.
  if (nowMin >= seq.janela_fim_hora * 60 - WINDOW_TAIL_MINUTES) return false;
  // Pausa de almoço: 12h–14h BRT fora do ar.
  if (seq.pausa_almoco !== false && nowMin >= 12 * 60 && nowMin < 14 * 60) return false;
  return true;
}


// Próximo instante (UTC ISO) em que a régua estará dentro da janela, a partir de `at`.
// A abertura ganha deslocamento aleatório: a primeira mensagem do dia nunca sai em ponto.
function nextWindowStart(seq: Sequence, at: Date): Date {
  const openJitterMs = Math.floor(Math.random() * WINDOW_OPEN_JITTER_MIN) * 60_000;
  // Varre até 8 dias à frente.
  for (let i = 0; i < 8; i++) {
    const candidate = new Date(at.getTime() + i * 24 * 3600_000);
    const p = brtParts(candidate);
    if (!seq.dias_semana.includes(p.dow)) continue;
    const nowMin = p.h * 60 + p.m;
    if (i === 0 && nowMin < seq.janela_inicio_hora * 60) {
      // hoje ainda antes da janela
      const brtStart = new Date(Date.UTC(p.y, p.mo, p.d, seq.janela_inicio_hora + 3, 0, 0));
      return new Date(brtStart.getTime() + openJitterMs);
    }
    // hoje, mas dentro da pausa de almoço: volta às 14h.
    if (i === 0 && seq.pausa_almoco !== false && nowMin >= 12 * 60 && nowMin < 14 * 60) {
      const back = new Date(Date.UTC(p.y, p.mo, p.d, 14 + 3, 0, 0));
      return new Date(back.getTime() + Math.floor(Math.random() * 15) * 60_000);
    }
    if (i === 0 && nowMin >= seq.janela_fim_hora * 60 - WINDOW_TAIL_MINUTES) continue; // hoje já passou
    if (i > 0) {
      const brtStart = new Date(Date.UTC(p.y, p.mo, p.d, seq.janela_inicio_hora + 3, 0, 0));
      return new Date(brtStart.getTime() + openJitterMs);
    }
    // dentro da janela agora
    return at;
  }
  // fallback: 24h depois
  return new Date(at.getTime() + 24 * 3600_000);
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const unauthorized = await requireCronAuth(req, corsHeaders);
  if (unauthorized) return unauthorized;


  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const heartbeat = async (result: Record<string, unknown>) => {
    await supabase.from("app_settings").upsert(
      { key: "outreach_worker_last_run", value: { at: new Date().toISOString(), ...result } },
      { onConflict: "key" },
    );
  };

  const writeWakeup = async (at: string | null, reason: string) => {
    await supabase.from("app_settings").upsert(
      { key: "outreach_next_wakeup_at", value: { at, reason, updated_at: new Date().toISOString() } },
      { onConflict: "key" },
    );
  };

  let trigger = "unknown";
  /** Envio dirigido a UMA inscrição ("Enviar agora" no painel). */
  let targetEnrollmentId: string | null = null;
  try {
    const body = await req.json().catch(() => ({} as any));
    trigger = String(body?.trigger || body?.source || "manual");
    const target = body?.enrollment_id;
    if (typeof target === "string" && target.length > 10) targetEnrollmentId = target;
  } catch { /* noop */ }

  try {
    // Gate adaptativo: se veio do cron guardião e ainda não é hora, sai imediato.
    if (trigger === "cron") {
      const { data: wk } = await supabase.from("app_settings").select("value").eq("key", "outreach_next_wakeup_at").maybeSingle();
      const at = (wk?.value as any)?.at as string | null | undefined;
      if (at && new Date(at).getTime() > Date.now()) {
        await heartbeat({ trigger, skipped: "not_yet", next_wakeup_at: at });
        return new Response(JSON.stringify({ skipped: "not_yet", next_wakeup_at: at }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      if (at === null) {
        // dormindo — só acorda com kick. Guardião reafirma dormência.
        await heartbeat({ trigger, skipped: "sleeping" });
        return new Response(JSON.stringify({ skipped: "sleeping" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
    }

    // 1) Kill switch
    const { data: killRow } = await supabase.from("app_settings").select("value").eq("key", "outreach_dispatch_enabled").maybeSingle();
    const enabled = Boolean(killRow?.value);
    if (!enabled) {
      await writeWakeup(null, "kill_switch_off");
      await heartbeat({ trigger, skipped: "kill_switch_off" });
      return new Response(JSON.stringify({ skipped: "kill_switch_off" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // 2) Números conectados
    let numbersQuery = supabase.from("outreach_numbers").select("*");
    numbersQuery = trigger === "manual_canary"
      ? numbersQuery.in("status", ["conectado", "pausado"])
      : numbersQuery.eq("status", "conectado");
    const { data: nums } = await numbersQuery;
    const hasWaNumber = (nums || []).length > 0;
    const waNumber = hasWaNumber ? nums![0] : null;

    // 2.1) Pausa automática do chip (freio de qualidade). Enquanto durar, ninguém envia.
    if (waNumber?.pausado_ate && trigger !== "manual_canary") {
      const until = new Date(waNumber.pausado_ate);
      if (until.getTime() > Date.now()) {
        await writeWakeup(until.toISOString(), "numero_pausado");
        await heartbeat({ trigger, skipped: "numero_pausado", motivo: waNumber.motivo_pausa, ate: waNumber.pausado_ate });
        return new Response(JSON.stringify({ skipped: "numero_pausado", motivo: waNumber.motivo_pausa }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      // Pausa vencida: limpa e segue.
      await supabase.from("outreach_numbers").update({ pausado_ate: null, motivo_pausa: null }).eq("id", waNumber.id);
      waNumber.pausado_ate = null;
    }


    // Circuit breaker: uma sequência de mensagens aceitas sem ACK não pode
    // continuar consumindo contatos. O canário explícito é a única exceção.
    // Só olha a janela recente: mensagem antiga (anterior ao rastreio de ACK)
    // nunca vai receber confirmação e não pode travar o canal para sempre.
    if (waNumber && trigger !== "manual_canary") {
      const ackDeadline = new Date(Date.now() - ACK_TIMEOUT_MS).toISOString();
      const circuitWindowStart = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
      const { data: unconfirmed } = await supabase
        .from("outreach_message_log")
        .select("id")
        .eq("canal", "whatsapp")
        .eq("direction", "outbound")
        .eq("status", "enviado")
        .is("delivered_at", null)
        .gte("created_at", circuitWindowStart)
        .lte("created_at", ackDeadline)
        .order("created_at", { ascending: false })
        .limit(SILENCE_BLOCK_SIZE);

      if ((unconfirmed?.length || 0) >= SILENCE_BLOCK_SIZE) {
        await supabase.from("outreach_numbers").update({ status: "pausado" }).eq("id", waNumber.id);
        await writeWakeup(null, "delivery_circuit_open");
        await heartbeat({ trigger, skipped: "delivery_circuit_open", unconfirmed: unconfirmed?.length || 0 });
        return new Response(JSON.stringify({ skipped: "delivery_circuit_open" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // A coluna local pode estar antiga. Só consome a fila com a sessão realmente aberta.
    if (waNumber?.evolution_instance) {
      const evoUrl = Deno.env.get("OUTREACH_EVOLUTION_URL");
      const evoKey = Deno.env.get("OUTREACH_EVOLUTION_API_KEY");
      const origin = evoUrl ? getEvolutionOrigin(evoUrl) : null;
      if (!origin || !evoKey) {
        await heartbeat({ trigger, skipped: "evolution_not_configured" });
        return new Response(JSON.stringify({ skipped: "evolution_not_configured" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const stateResp = await fetch(`${origin}/instance/connectionState/${encodeURIComponent(waNumber.evolution_instance)}`, {
        headers: { apikey: evoKey, "Content-Type": "application/json" },
      });
      const stateBody = await stateResp.json().catch(() => ({}));
      const state = stateBody?.instance?.state ?? stateBody?.state ?? "unknown";
      if (!stateResp.ok || state !== "open") {
        await supabase.from("outreach_numbers").update({ status: "desconectado" }).eq("id", waNumber.id);
        const retryAt = new Date(Date.now() + 5 * 60_000).toISOString();
        await writeWakeup(retryAt, "whatsapp_not_open");
        await heartbeat({ trigger, skipped: "whatsapp_not_open", state, next_wakeup_at: retryAt });
        return new Response(JSON.stringify({ skipped: "whatsapp_not_open", state }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      // `open` sozinho não prova que a instância pertence ao chip cadastrado.
      // A Evolution expõe owner/number em formatos diferentes entre versões.
      const expectedOwner = String(waNumber.telefone || "").replace(/\D/g, "");
      const reportedOwner = String(
        stateBody?.instance?.ownerJid ?? stateBody?.instance?.owner ??
        stateBody?.instance?.number ?? stateBody?.ownerJid ?? stateBody?.owner ?? "",
      ).replace(/\D/g, "");
      if (expectedOwner && reportedOwner && !reportedOwner.startsWith(expectedOwner) && !expectedOwner.startsWith(reportedOwner)) {
        await supabase.from("outreach_numbers").update({ status: "pausado" }).eq("id", waNumber.id);
        await writeWakeup(null, "instance_owner_mismatch");
        await heartbeat({ trigger, skipped: "instance_owner_mismatch" });
        return new Response(JSON.stringify({ skipped: "instance_owner_mismatch" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Garante que a instância comercial assina o aviso de status.
      // Sem MESSAGES_UPDATE não existe confirmação de entrega — só "aceito".
      try {
        const dayKey = brtDateKey();
        const publicSupabaseUrl = (Deno.env.get("PUBLIC_SUPABASE_URL") || Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
        const hookUrl = `${publicSupabaseUrl}/functions/v1/receive-outreach-whatsapp`;
        const secret = Deno.env.get("WHATSAPP_OUTREACH_SECRET") || "";
        if (!secret) {
          await supabase.from("outreach_numbers").update({ status: "pausado" }).eq("id", waNumber.id);
          await writeWakeup(null, "webhook_secret_missing");
          await heartbeat({ trigger, skipped: "webhook_secret_missing" });
          return new Response(JSON.stringify({ skipped: "webhook_secret_missing" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const hasHeaderSecret = (headers: unknown): boolean => {
          if (!headers || typeof headers !== "object") return false;
          return Object.entries(headers as Record<string, unknown>).some(
            ([k, v]) => k.toLowerCase() === "x-outreach-secret" && typeof v === "string" && v.length > 0,
          );
        };

        const readWebhook = async () => {
          const verifyResp = await fetch(`${origin}/webhook/find/${encodeURIComponent(waNumber.evolution_instance)}`, {
            headers: { apikey: evoKey, "Content-Type": "application/json" },
          });
          const verifyBody = await verifyResp.json().catch(() => ({}));
          const configured = verifyBody?.webhook ?? verifyBody;
          const configuredUrl = String(configured?.url || "");
          const configuredEvents = Array.isArray(configured?.events) ? configured.events.map(String) : [];
          const verified = verifyResp.ok
            && configuredUrl.includes("receive-outreach-whatsapp")
            && !/secret=/i.test(configuredUrl)
            && hasHeaderSecret(configured?.headers)
            && configuredEvents.includes("MESSAGES_UPSERT")
            && configuredEvents.includes("MESSAGES_UPDATE");
          return { verified, status: verifyResp.status };
        };

        let verification = await readWebhook();
        if (!verification.verified) {
          const resp = await fetch(`${origin}/webhook/set/${encodeURIComponent(waNumber.evolution_instance)}`, {
            method: "POST",
            headers: { apikey: evoKey, "Content-Type": "application/json" },
            body: JSON.stringify({
              webhook: {
                enabled: true,
                url: hookUrl,
                headers: { "x-outreach-secret": secret },
                byEvents: false,
                base64: false,
                events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE"],
              },
            }),
          });
          const setBody = await resp.json().catch(() => ({}));
          verification = resp.ok ? await readWebhook() : { verified: false, status: resp.status };
          if (verification.verified) {
            await supabase.from("app_settings").upsert(
              { key: "outreach_webhook_events_day", value: dayKey }, { onConflict: "key" },
            );
          } else {
            await supabase.from("outreach_numbers").update({ status: "pausado" }).eq("id", waNumber.id);
            await writeWakeup(null, "webhook_not_verified");
            await heartbeat({ trigger, skipped: "webhook_not_verified" });
            return new Response(JSON.stringify({ skipped: "webhook_not_verified" }), {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          console.log("[outreach_webhook_ensure]", JSON.stringify({ ok: resp.ok, verified: verification.verified, status: resp.status, shape: Object.keys(setBody || {}) }));
        }
      } catch (e) {
        console.error("[outreach_webhook_ensure] falhou:", (e as any)?.message);
        await supabase.from("outreach_numbers").update({ status: "pausado" }).eq("id", waNumber.id);
        await writeWakeup(null, "webhook_check_failed");
        await heartbeat({ trigger, skipped: "webhook_check_failed" });
        return new Response(JSON.stringify({ skipped: "webhook_check_failed" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }


    const nowIso = new Date().toISOString();
    const forceIgnoreWindow = trigger === "manual_force" || trigger === "manual_canary";
    const todayKey = brtDateKey();
    const dayStartIso = brtDayStartIso();

    // Teto absoluto do chip: soma leads novos + follow-ups do dia.
    // FONTE DE VERDADE = outreach_message_log do dia (BRT). A coluna enviados_hoje
    // é só cache; se ela travar (reset não persistido), o log manda e o chip não fica mudo.
    let numberSentToday = waNumber?.enviados_hoje || 0;
    // Teto efetivo = menor entre o cap configurado e o degrau de aquecimento.
    const warm = warmupCap(waNumber);
    const numberCap = warm.cap;
    const hourlyCap = warmupDay(waNumber) <= WARMUP_HOURLY_DAYS ? (waNumber?.max_por_hora ?? 4) : null;
    let numberSentThisHour = 0;
    if (waNumber) {
      // Conta TODO envio real do dia. Com o ACK funcionando a mensagem vira
      // "entregue"/"lido" em segundos — contar só "enviado" zeraria a proteção.
      const { count: realSentToday } = await supabase
        .from("outreach_message_log")
        .select("*", { count: "exact", head: true })
        .eq("canal", "whatsapp")
        .eq("direction", "outbound")
        .in("status", ["enviado", "entregue", "lido"])
        .gte("created_at", dayStartIso);

      const real = realSentToday || 0;
      if (numberSentToday !== real || waNumber.reset_contador_em !== todayKey) {
        console.log(`[outreach] contador do chip reconciliado: coluna=${numberSentToday} log=${real} dia=${todayKey}`);
        numberSentToday = real;
        await supabase.from("outreach_numbers")
          .update({ enviados_hoje: real, reset_contador_em: todayKey })
          .eq("id", waNumber.id);
      }

      if (hourlyCap) {
        const hourAgo = new Date(Date.now() - 3600_000).toISOString();
        const { count: lastHour } = await supabase
          .from("outreach_message_log")
          .select("*", { count: "exact", head: true })
          .eq("canal", "whatsapp")
          .eq("direction", "outbound")
          .in("status", ["enviado", "entregue", "lido"])
          .gte("created_at", hourAgo);
        numberSentThisHour = lastHour || 0;
      }

      // Freio de qualidade: taxa de falha alta hoje pausa o chip por 24h.
      // Foi exatamente o padrão (centenas de tentativas 100% falhas) que queimou o número.
      if (trigger !== "manual_canary") {
        const { count: falhasHoje } = await supabase
          .from("outreach_message_log")
          .select("*", { count: "exact", head: true })
          .eq("canal", "whatsapp")
          .eq("direction", "outbound")
          .eq("status", "falha")
          .gte("created_at", dayStartIso);
        const falhas = falhasHoje || 0;
        const tentativas = falhas + numberSentToday;
        if (tentativas >= FAILURE_MIN_SAMPLE && falhas / tentativas >= FAILURE_RATE_PAUSE) {
          const ate = new Date(Date.now() + 24 * 3600_000).toISOString();
          const motivo = `taxa de falha ${(falhas / tentativas * 100).toFixed(0)}% em ${tentativas} tentativas hoje`;
          await supabase.from("outreach_numbers")
            .update({ pausado_ate: ate, motivo_pausa: motivo })
            .eq("id", waNumber.id);
          await writeWakeup(ate, "taxa_de_falha_alta");
          try {
            await supabase.rpc("emit_admin_notification", {
              _event_type: "outreach_number_paused",
              _entity_id: waNumber.id,
              _title: "Número de disparo pausado automaticamente",
              _body: `A régua parou sozinha: ${motivo}. Revise a base antes de retomar — é assim que um chip é bloqueado.`,
              _route: "/admin/outreach",
              _priority: "high",
              _payload: { falhas, tentativas },
            });
          } catch (e) {
            console.error("[outreach_pause_notify] falhou:", (e as any)?.message);
          }

          await heartbeat({ trigger, skipped: "taxa_de_falha_alta", falhas, tentativas });
          return new Response(JSON.stringify({ skipped: "taxa_de_falha_alta", falhas, tentativas }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }
    }



    // 3) Buscar enrollments prontos pra enviar.
    //
    // RODÍZIO ENTRE RÉGUAS: buscar "as N mais atrasadas do sistema" fazia uma régua
    // com backlog (ex.: centenas agendadas desde 03/08) monopolizar o número — régua
    // nova ou de teste nunca chegava perto da vez. Agora cada régua ativa contribui
    // com suas candidatas, e a ordem de atendimento gira a cada acordada.
    let enrollments: Enrollment[] = [];

    if (targetEnrollmentId) {
      const { data: one } = await supabase
        .from("outreach_enrollments")
        .select("*")
        .eq("id", targetEnrollmentId)
        .eq("status", "agendado")
        .maybeSingle();
      if (one) enrollments = [one as Enrollment];
    } else {
      const { data: activeSeqs } = await supabase
        .from("outreach_sequences")
        .select("id")
        .eq("status", "ativa")
        .order("created_at", { ascending: true });
      const seqIdsAtivas = (activeSeqs || []).map((s: any) => s.id as string);

      const { data: cursorRow } = await supabase.from("app_settings")
        .select("value").eq("key", "outreach_last_sequence_id").maybeSingle();
      const lastSeqId = (cursorRow?.value as any)?.id ?? null;
      const cursorIdx = lastSeqId ? seqIdsAtivas.indexOf(lastSeqId) : -1;
      const rotated = cursorIdx >= 0
        ? [...seqIdsAtivas.slice(cursorIdx + 1), ...seqIdsAtivas.slice(0, cursorIdx + 1)]
        : seqIdsAtivas;

      // Reenvio de mensagem que comprovadamente não chegou vem antes de tudo:
      // não é contato novo, é dívida com quem já estava na régua.
      const { data: repairRows } = await supabase
        .from("outreach_enrollments")
        .select("*")
        .eq("status", "agendado")
        .eq("last_skip_reason", REPAIR_REASON)
        .lte("next_send_at", nowIso)
        .order("current_step_ordem", { ascending: false })
        .order("next_send_at", { ascending: true })
        .limit(8);
      if (repairRows?.length) enrollments.push(...(repairRows as Enrollment[]));

      for (const seqId of rotated) {
        const { data: rows } = await supabase
          .from("outreach_enrollments")
          .select("*")
          .eq("status", "agendado")
          .eq("sequence_id", seqId)
          .lte("next_send_at", nowIso)
          .order("current_step_ordem", { ascending: false })
          .order("next_send_at", { ascending: true })
          .limit(4);
        if (rows?.length) {
          const novos = (rows as Enrollment[]).filter((r) => !enrollments.some((e) => e.id === r.id));
          enrollments.push(...novos);
        }
      }

    }

    /** Ids que voltaram pra fila por entrega não confirmada — não perdem a marca. */
    const repairIds = new Set(
      enrollments.filter((e) => (e as any).last_skip_reason === REPAIR_REASON).map((e) => e.id),
    );

    /** Marca por que a inscrição não saiu — a tela mostra isso em vez de silêncio. */
    const noteSkip = async (enrollmentId: string, reason: string) => {
      // Reenvio de falha mantém a marca: perder isso é perder a prioridade da dívida.
      if (repairIds.has(enrollmentId)) return;
      await supabase.from("outreach_enrollments")
        .update({ last_skip_reason: reason, last_skip_at: new Date().toISOString() })
        .eq("id", enrollmentId);
    };



    let sent = 0;
    let sentNew = 0;
    let sentFollowUp = 0;
    let skippedNoNumber = 0;
    let skippedSuppressed = 0;
    let skippedOutOfWindow = 0;
    let skippedDailyCap = 0;
    let skippedNumberCap = 0;
    let skippedHourlyCap = 0;
    let skippedDestinoInvalido = 0;
    let skippedManualHold = 0;
    let skippedPacing = 0;
    let failedPermanent = 0;
    let failedRetry = 0;
    let failedGaveUp = 0;

    const errors: any[] = [];

    // Estado por régua nesta execução: teto diário restante e espaçamento.
    const seqCache = new Map<string, Sequence | null>();
    const remainingToday = new Map<string, number>();
    const sentThisRun = new Set<string>();
    /** Menor espaçamento entre as réguas que enviaram agora — vira o próximo wakeup. */
    let pacingWakeupMs = Number.POSITIVE_INFINITY;
    const runStartedAt = Date.now();
    /** Há reenvio de falha na fila? Nesse caso a acordada manda um lote pequeno. */
    const hasRepairBacklog = enrollments.some((e) => (e as any).last_skip_reason === REPAIR_REASON);
    const sendBudget = hasRepairBacklog ? REPAIR_BATCH : 1;
    const runBudgetMs = hasRepairBacklog ? 150_000 : 20_000;


    for (const enr of enrollments) {
      if (sent >= sendBudget || Date.now() - runStartedAt > runBudgetMs) break;
      const forcedOne = targetEnrollmentId === enr.id;
      const isRepair = (enr as any).last_skip_reason === REPAIR_REASON;
      // Espaço entre mensagens do mesmo lote — nunca sair em rajada.
      if (sent > 0) await new Promise((r) => setTimeout(r, REPAIR_GAP_MS));
      let seq = seqCache.get(enr.sequence_id);
      if (seq === undefined) {
        const { data } = await supabase.from("outreach_sequences").select("*").eq("id", enr.sequence_id).maybeSingle();
        seq = (data as Sequence | null) ?? null;
        seqCache.set(enr.sequence_id, seq);
      }
      if (!seq || seq.status !== "ativa") { await noteSkip(enr.id, "regua_inativa"); continue; }
      if (!forceIgnoreWindow && !forcedOne && !isInsideWindow(seq)) {
        skippedOutOfWindow++;
        await noteSkip(enr.id, "fora_da_janela");
        continue;
      }

      // Modo manual: só dispara se o admin liberou o dia de hoje (ou forçou na mão).
      // Reenvio de falha já foi autorizado quando a mensagem original saiu.
      if (seq.modo_disparo === "manual" && !forceIgnoreWindow && !forcedOne && !isRepair && seq.liberacao_manual_em !== todayKey) {
        skippedManualHold++;
        await noteSkip(enr.id, "aguardando_liberacao_manual");
        continue;
      }

      // Follow-up = contato que já recebeu a primeira mensagem.
      const isFollowUp = enr.current_step_ordem >= 1;

      // Teto absoluto do chip vale pra todo mundo (lead novo e follow-up).
      if (waNumber && numberSentToday >= numberCap) {
        skippedNumberCap++;
        await noteSkip(enr.id, "teto_do_numero_no_dia");
        continue;
      }

      // Teto por hora nos primeiros dias de aquecimento.
      if (waNumber && hourlyCap && numberSentThisHour >= hourlyCap) {
        skippedHourlyCap++;
        await noteSkip(enr.id, "teto_do_numero_na_hora");
        continue;
      }

      // Teto diário da régua conta SÓ lead novo (1ª mensagem).
      // Follow-up sai sempre no dia marcado, sem consumir as vagas.
      if (!isFollowUp && !forcedOne) {
        if (!remainingToday.has(seq.id)) {
          const { count } = await supabase
            .from("outreach_message_log")
            .select("*", { count: "exact", head: true })
            .eq("sequence_id", seq.id)
            .eq("direction", "outbound")
            .in("status", ["enviado", "entregue", "lido"])
            .eq("step_ordem", 1)
            .gte("created_at", dayStartIso);

          const jaSaiu = count || 0;
          const metaConfigurada = seq.max_envios_por_dia ?? 10;
          // A meta CEDE ao ritmo: só sobra o que cabe na janela com o piso de espaçamento.
          const cabeHoje = jaSaiu + sendsThatFitToday(seq);
          const metaEfetiva = Math.min(metaConfigurada, cabeHoje);
          if (metaEfetiva < metaConfigurada) {
            console.log(`[outreach] meta do dia cedeu ao ritmo: régua=${seq.nome} meta=${metaConfigurada} cabe=${metaEfetiva}`);
          }

          remainingToday.set(seq.id, Math.max(0, metaEfetiva - jaSaiu));
        }
        if ((remainingToday.get(seq.id) || 0) <= 0) {
          skippedDailyCap++;
          await noteSkip(enr.id, "teto_de_leads_novos_no_dia");
          continue;
        }

        // Espaçamento: 1 lead novo por régua por acordada — exceto reenvio de falha.
        if (sentThisRun.has(seq.id) && !isRepair) {
          skippedPacing++;
          await noteSkip(enr.id, "aguardando_vez_na_fila");
          continue;
        }
      }






      const { data: contact } = await supabase.from("outreach_contacts").select("*").eq("id", enr.contact_id).maybeSingle();
      if (!contact) continue;
      if (["respondeu", "convertido", "opt_out", "queimado"].includes(contact.status)) {
        await supabase.from("outreach_enrollments").update({ status: "pausado_resposta" }).eq("id", enr.id);
        continue;
      }
      // Higiene: destino já provado inválido nunca volta pra fila (cada tentativa
      // num número inexistente é um voto contra a reputação do chip).
      if ((contact as any).destino_invalido) {
        skippedDestinoInvalido++;
        await supabase.from("outreach_enrollments")
          .update({ status: "concluido_sem_resposta", finished_at: nowIso, last_skip_reason: "destino_invalido", last_skip_at: nowIso })
          .eq("id", enr.id);
        continue;
      }


      const nextOrdem = enr.current_step_ordem + 1;
      const { data: step } = await supabase.from("outreach_sequence_steps").select("*").eq("sequence_id", enr.sequence_id).eq("ordem", nextOrdem).maybeSingle();
      if (!step) {
        await supabase.from("outreach_enrollments").update({ status: "concluido_sem_resposta", finished_at: nowIso }).eq("id", enr.id);
        await supabase.from("outreach_contacts").update({ status: "sem_resposta" }).eq("id", contact.id);
        continue;
      }

      const suppKey = step.canal === "whatsapp" ? contact.telefone : contact.email;
      if (!suppKey) { skippedSuppressed++; continue; }
      const suppCol = step.canal === "whatsapp" ? "telefone" : "email";
      const { data: supp } = await supabase.from("outreach_suppression").select("id").eq(suppCol, suppKey).maybeSingle();
      if (supp) {
        skippedSuppressed++;
        await supabase.from("outreach_enrollments").update({ status: "opt_out", finished_at: nowIso }).eq("id", enr.id);
        continue;
      }


      // Claim atômico: duas acordadas concorrentes nunca podem enviar a mesma etapa.
      const { data: claimed } = await supabase.from("outreach_enrollments")
        .update({ status: "em_execucao" })
        .eq("id", enr.id)
        .eq("status", "agendado")
        .select("id")
        .maybeSingle();
      if (!claimed) continue;

      // Reconcilia uma etapa já aceita caso uma execução anterior tenha caído após o envio.
      const { data: alreadySent } = await supabase.from("outreach_message_log")
        .select("id")
        .eq("enrollment_id", enr.id)
        .eq("step_ordem", nextOrdem)
        .eq("direction", "outbound")
        .in("status", ["enviado", "entregue", "lido"])
        .maybeSingle();
      if (alreadySent) {
        await supabase.from("outreach_enrollments").update({
          status: "agendado", current_step_ordem: nextOrdem, last_sent_step_ordem: nextOrdem,
          last_skip_reason: "etapa_ja_enviada", last_skip_at: nowIso,
        }).eq("id", enr.id);

        continue;
      }

      // Variação de texto: mensagem idêntica em série é impressão digital de robô.
      const variantes: string[] = Array.isArray((step as any).variantes)
        ? ((step as any).variantes as string[]).filter((v) => typeof v === "string" && v.trim().length > 0)
        : [];
      const pool = [step.template_corpo, ...variantes];
      const escolhido = pool[Math.floor(Math.random() * pool.length)] || step.template_corpo;
      const body = renderTemplate(escolhido, contact as Contact);

      let providerId: string | null = null;
      let sendError: string | null = null;
      let destino: string | null = null;

      if (step.canal === "whatsapp") {
        if (!hasWaNumber || !waNumber) { skippedNoNumber++; continue; }
        try {
          const evoUrl = Deno.env.get("OUTREACH_EVOLUTION_URL");
          const evoKey = Deno.env.get("OUTREACH_EVOLUTION_API_KEY");
          if (evoUrl && evoKey && waNumber.evolution_instance) {
            const origin = getEvolutionOrigin(evoUrl);
            const sendUrl = buildEvolutionEndpoint(evoUrl, "message/sendText", waNumber.evolution_instance);
            const candidates = evolutionNumberCandidates(contact.telefone);
            if (!sendUrl || !origin) {
              sendError = "invalid_evolution_url";
            } else if (candidates.length === 0) {
              sendError = "invalid_number";
            } else {
              // O provedor é a autoridade sobre o destino real. No Brasil o JID
              // válido pode ser o formato legado (sem o nono dígito); enviar para
              // o número canônico nesse caso gera id e nenhuma entrega.
              destino = candidates[0];
              const checkUrl = `${origin}/chat/whatsappNumbers/${encodeURIComponent(waNumber.evolution_instance)}`;
              const checkResp = await fetch(checkUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json", "apikey": evoKey },
                body: JSON.stringify({ numbers: candidates }),
              });
              const list = await checkResp.json().catch(() => null);
              const hit = Array.isArray(list) ? list.find((item: any) => item?.exists === true) : null;
              if (hit?.jid) {
                destino = String(hit.jid);
                await supabase.from("outreach_contacts").update({ jid: destino }).eq("id", contact.id);
              } else if (Array.isArray(list) && list.length > 0 && list.every((item: any) => item?.exists === false)) {
                sendError = JSON.stringify({ number_not_on_whatsapp: true, exists: false, numero: destino });
                await supabase.from("outreach_contacts").update({ destino_invalido: true }).eq("id", contact.id);
              }

              if (!sendError && destino) {
                // Atraso humano: ninguém responde no milissegundo seguinte à checagem.
                const humano = Math.floor(Math.random() * HUMAN_DELAY_MAX_MS);
                if (humano > 0) await new Promise((r) => setTimeout(r, humano));
                const resp = await fetch(sendUrl, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "apikey": evoKey },
                  body: JSON.stringify({ number: destino, text: body, delay: 1200 + Math.floor(Math.random() * 2500) }),
                });
                const j = await resp.json().catch(() => ({}));
                if (!resp.ok) sendError = JSON.stringify(j).slice(0, 500);

                else {
                  providerId = j?.key?.id ?? j?.message?.key?.id ?? null;
                  if (!providerId) sendError = "provider_accepted_without_message_id";
                }
              }
            }
          } else {
            sendError = "evolution_not_configured";
          }
        } catch (e: any) { sendError = e.message; }
      } else if (step.canal === "email") {

        try {
          const emailResp = await sendAppEmail({
              templateName: "outreach-generic",
              recipientEmail: contact.email,
              idempotencyKey: `outreach-${enr.id}-${step.ordem}`,
              templateData: { subject: step.email_assunto || step.template_titulo, body, primeiro_nome: (contact.nome || "").split(/\s+/)[0] },
            });
          if (!emailResp.sent) sendError = emailResp.reason === 'send_failed' ? emailResp.error : 'recipient_suppressed';
        } catch (e: any) { sendError = e.message; }
      }

      const { error: logInsertError } = await supabase.from("outreach_message_log").insert({
        contact_id: contact.id,
        enrollment_id: enr.id,
        sequence_id: enr.sequence_id,
        step_ordem: step.ordem,
        canal: step.canal,
        direction: "outbound",
        status: sendError ? "falha" : "enviado",
        from_addr: step.canal === "whatsapp" ? waNumber?.telefone : "outreach@app-axia.com.br",
        to_addr: step.canal === "whatsapp" ? (destino || contact.telefone) : contact.email,
        subject: step.email_assunto,
        body,
        provider_message_id: providerId,
        error_message: sendError,
        sent_at: sendError ? null : nowIso,
      });

      if (logInsertError && !sendError) {
        sendError = `log_insert_failed:${logInsertError.message}`;
      }

      if (sendError) {
        errors.push({ enrollment: enr.id, error: sendError });
        if (isPermanentFailure(sendError)) {
          // Número não existe no WhatsApp: sai da fila de vez.
          failedPermanent++;
          await supabase.from("outreach_enrollments")
            .update({ status: "concluido_sem_resposta", finished_at: nowIso, next_send_at: null })
            .eq("id", enr.id);
          await supabase.from("outreach_contacts").update({ status: "queimado", destino_invalido: true }).eq("id", contact.id);
        } else {
          // Falha momentânea: espera antes de tentar de novo, com teto de 3 tentativas.
          const tentativas = ((enr as any).tentativas || 0) + 1;
          if (tentativas >= 3) {
            failedGaveUp++;
            await supabase.from("outreach_enrollments")
              .update({ status: "concluido_sem_resposta", finished_at: nowIso, next_send_at: null, tentativas })
              .eq("id", enr.id);
          } else {
            const backoffMin = tentativas === 1 ? 5 : 15;
            failedRetry++;
            await supabase.from("outreach_enrollments")
              .update({ status: "agendado", tentativas, next_send_at: new Date(Date.now() + backoffMin * 60_000).toISOString() })
              .eq("id", enr.id);
          }
        }
        continue;
      }

      sent++;
      // Cursor do rodízio: a próxima acordada começa pela régua seguinte a esta.
      await supabase.from("app_settings").upsert(
        { key: "outreach_last_sequence_id", value: { id: seq.id, at: nowIso } },
        { onConflict: "key" },
      );
      if (isFollowUp) {
        sentFollowUp++;
      } else {
        sentNew++;
        sentThisRun.add(seq.id);
        const restam = Math.max(0, (remainingToday.get(seq.id) || 1) - 1);
        remainingToday.set(seq.id, restam);
        // O ritmo é ditado só pelos leads novos que faltam; follow-up entra por cima.
      }
      const remainingLeads = remainingToday.get(seq.id) ?? seq.max_envios_por_dia ?? 1;
      pacingWakeupMs = Math.min(pacingWakeupMs, Date.now() + pacingMinutes(seq, remainingLeads) * 60_000);

      if (step.canal === "whatsapp" && waNumber) {
        numberSentToday++;
        numberSentThisHour++;
        // Primeiro envio do chip marca o início do aquecimento.
        if (!waNumber.warmup_iniciado_em) {
          waNumber.warmup_iniciado_em = new Date().toISOString();
          await supabase.from("outreach_numbers")
            .update({ warmup_iniciado_em: waNumber.warmup_iniciado_em })
            .eq("id", waNumber.id);
        }
        await supabase.from("outreach_numbers")
          .update({ enviados_hoje: numberSentToday, reset_contador_em: todayKey })
          .eq("id", waNumber.id);
      }

      // HTTP 2xx significa somente "aceito pelo provedor". O webhook de ACK é
      // quem confirma a entrega e avança a régua. Até lá, preserva a etapa.
      await supabase.from("outreach_enrollments").update({
        status: "em_execucao", next_send_at: null, tentativas: 0,
        last_skip_reason: "aguardando_confirmacao_entrega", last_skip_at: nowIso,
      }).eq("id", enr.id);
    }

    // 4) Calcular próximo wakeup: min entre next_send_at pendentes, ajustado à janela horária da régua.
    const { data: pending } = await supabase
      .from("outreach_enrollments")
      .select("next_send_at, sequence_id")
      .eq("status", "agendado")
      .not("next_send_at", "is", null)
      .order("next_send_at", { ascending: true })
      .limit(20);

    let nextWakeupIso: string | null = null;
    if (pending && pending.length > 0) {
      const seqIds = [...new Set(pending.map((p: any) => p.sequence_id))];
      const { data: seqs } = await supabase.from("outreach_sequences").select("*").in("id", seqIds).eq("status", "ativa");
      const seqMap = new Map((seqs || []).map((s: any) => [s.id, s as Sequence]));
      let best = Number.POSITIVE_INFINITY;
      for (const row of pending as any[]) {
        const seq = seqMap.get(row.sequence_id);
        if (!seq) continue;
        const scheduled = new Date(row.next_send_at);
        // Se scheduled cai fora da janela, empurra pra próximo início de janela.
        const effective = isInsideWindow(seq, scheduled) ? scheduled : nextWindowStart(seq, scheduled > new Date() ? scheduled : new Date());
        if (effective.getTime() < best) best = effective.getTime();
      }
      if (Number.isFinite(best)) nextWakeupIso = new Date(best).toISOString();
    }

    // 4.1) Ritmo: se enviamos agora, o próximo wakeup respeita o espaçamento aleatório da régua.
    if (Number.isFinite(pacingWakeupMs)) {
      const base = nextWakeupIso ? new Date(nextWakeupIso).getTime() : pacingWakeupMs;
      nextWakeupIso = new Date(Math.max(base, pacingWakeupMs)).toISOString();
    } else if (sent === 0 && (skippedDailyCap > 0 || skippedNumberCap > 0)) {
      // Teto do dia (régua ou chip) batido: só volta na próxima janela (amanhã),
      // sem ficar batendo de 15 em 15min.
      let earliest = Number.POSITIVE_INFINITY;
      for (const seq of seqCache.values()) {
        if (!seq) continue;
        earliest = Math.min(earliest, nextWindowStart(seq, new Date(Date.now() + 24 * 3600_000)).getTime());
      }
      if (Number.isFinite(earliest)) nextWakeupIso = new Date(earliest).toISOString();
    }

    // 4.2) Enquanto houver reenvio de falha pendente, volta em 5 minutos:
    // é dívida com contato que já estava na régua, não prospecção nova.
    if (sent > 0 && skippedNumberCap === 0) {
      const { count: repairLeft } = await supabase
        .from("outreach_enrollments")
        .select("*", { count: "exact", head: true })
        .eq("status", "agendado")
        .eq("last_skip_reason", REPAIR_REASON);
      if ((repairLeft || 0) > 0) {
        const soon = Date.now() + 5 * 60_000;
        const base = nextWakeupIso ? new Date(nextWakeupIso).getTime() : soon;
        nextWakeupIso = new Date(Math.min(base, soon)).toISOString();
      }
    }

    await writeWakeup(nextWakeupIso, nextWakeupIso ? "next_pending" : "no_pending");


    const stats = {
      trigger,
      processed: enrollments?.length || 0,
      sent,
      sentNew,
      sentFollowUp,
      skippedNoNumber,
      skippedSuppressed,
      skippedOutOfWindow,
      skippedDailyCap,
      skippedNumberCap,
      skippedHourlyCap,
      skippedDestinoInvalido,
      warmup_semana: warm.semana,
      warmup_em_aquecimento: warm.emAquecimento,
      hourly_cap: hourlyCap,
      skippedManualHold,
      skippedPacing,
      failedPermanent,
      failedRetry,
      failedGaveUp,

      wa_connected: hasWaNumber,
      number_sent_today: numberSentToday,
      number_cap: numberCap,
      next_wakeup_at: nextWakeupIso,
    };


    // Sonda de silêncio: se um bloco de mensagens saiu na última hora e nenhuma
    // foi confirmada como entregue, o número provavelmente está silenciado.
    // Um aviso por dia — sem painel novo, sem KPI em tela.
    try {
      const sinceIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const { data: recent } = await supabase
        .from("outreach_message_log")
        .select("delivered_at")
        .eq("direction", "outbound")
        .gte("created_at", sinceIso);
      const total = recent?.length || 0;
      const delivered = (recent || []).filter((r: any) => r.delivered_at).length;
      if (total >= 5 && delivered === 0) {
        const dayKey = new Date().toISOString().slice(0, 10);
        const { data: flag } = await supabase.from("app_settings").select("value")
          .eq("key", "outreach_silence_alert_day").maybeSingle();
        if (flag?.value !== dayKey) {
          await supabase.from("app_settings").upsert(
            { key: "outreach_silence_alert_day", value: dayKey }, { onConflict: "key" },
          );
          await supabase.rpc("emit_admin_notification", {
            _event_type: "outreach_silence",
            _entity_id: dayKey,
            _title: "Disparos sem confirmação de entrega",
            _body: `${total} mensagens saíram na última hora e nenhuma foi confirmada como entregue. Vale pausar a fila antes de queimar mais contatos.`,
            _route: "/admin/outreach",
            _priority: "high",
            _payload: { total, delivered },
          });
        }
      }
    } catch (e) {
      console.error("[outreach_silence_probe] falhou:", (e as any)?.message);
    }

    await heartbeat({ ...stats, errors: errors.length });
    return new Response(JSON.stringify({ ...stats, errors }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });



  } catch (e: any) {
    console.error("[outreach-dispatch-worker] fatal:", e);
    await heartbeat({ trigger, error: e.message });
    return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
});
