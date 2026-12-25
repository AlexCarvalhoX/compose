import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { maskPhone } from '../_shared/logMask.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { shouldSkipQueueJobAsStale, isConfirmationToken } from '../_shared/queue-follow-up-timing.ts'
import { awaitsCompanion, evaluateQuietWindow, isQuietWindowEnabled, loadQuietWindowParams } from '../_shared/whatsapp/quietWindow.ts'
import { acquireTurnLock, releaseTurnLock, isTurnLockEnabled } from '../_shared/whatsapp/turnLock.ts'
import { ackReceived, ackThinking, ackDone, isReactionsEnabled, closeInstantAck } from '../_shared/whatsapp/sendReaction.ts'
import { preserveQuoteContext } from './quoteContext.ts'
import { mark as observeMark } from '../_shared/observability/mark.ts'
import { closeMergedPlaceholders } from './mergedPlaceholder.ts'
import { BURST_WINDOW_MS, burstFirstNotice } from '../_shared/whatsapp/burstSummary.ts'
import { CONSENT_MEDIA_BUCKET } from '../_shared/whatsapp/consentMedia.ts'


// ─── Fix 64: greeting/smalltalk de UMA palavra não é fragmento ─────────────
// Lista derivada de cumprimentos e perguntas naturais em PT-BR. Quando o
// texto bate aqui, a fila NÃO defere — entrega direto pro pipeline pra que
// o handler de lead novo / smalltalk responda comercialmente.
const GREETING_SINGLE_WORDS = new Set([
  'oi', 'ola', 'olá', 'opa', 'eai', 'eaí', 'salve', 'hey', 'hi', 'hello',
  'alo', 'alô', 'oie', 'tudo', 'beleza', 'blz', 'bao', 'bão', 'fala',
  'oii', 'oiee', 'helo', 'oioi', 'yo', 'axia',
])
const QUESTION_STARTERS = new Set([
  'quem', 'qual', 'quais', 'quanto', 'quantos', 'quanta', 'quantas',
  'como', 'onde', 'quando', 'porque', 'por', 'pq', 'oque', 'que',
])

// Citação preservada na fusão de rajada — ver `quoteContext.ts`.


/**

 * Retorna true SOMENTE quando uma palavra solta faz sentido coalescer com
 * fragmento financeiro seguinte (ex: "mercado" depois de "21,48"). Greetings,
 * perguntas e exclamações nunca coalescem — viram turno completo.
 */
export function isCoalesceableSingleWord(rawText: string): boolean {
  const t = (rawText || '').trim().toLowerCase()
  if (!t) return true
  // Pontuação de pergunta/exclamação => turno completo
  if (/[?!]/.test(t)) return false
  // Remove pontuação leve pra comparar (vírgula, ponto, emoji-like)
  const bare = t.replace(/[.,;:…]+$/g, '').trim()
  if (!bare) return true
  if (GREETING_SINGLE_WORDS.has(bare)) return false
  if (QUESTION_STARTERS.has(bare)) return false
  // Emoji-only não é fragmento financeiro
  if (/^[\p{Extended_Pictographic}\s]+$/u.test(bare)) return false
  return true
}


function interpretProcessWhatsappResult(responseOk: boolean, result: any) {
  if (!responseOk) {
    return {
      shouldComplete: false,
      error: result?.error || `HTTP ${result?.status_code ?? 'error'}`,
      processingSuccess: false,
      deliverySuccess: false,
      retryable: result?.retryable === true,
    }
  }

  const processingSuccess = result?.processing_success === true || result?.success === true
  if (!processingSuccess) {
    return {
      shouldComplete: false,
      error: result?.error || 'processing_failed_without_error',
      processingSuccess: false,
      deliverySuccess: false,
      retryable: result?.retryable === true,
    }
  }

  return {
    shouldComplete: true,
    error: null,
    processingSuccess: true,
    deliverySuccess: result?.delivery_success === true,
    retryable: false,
  }
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

/**
 * Regra 5 do plano mestre: falha é visível. Turno que esgotou as tentativas
 * recebe uma fala honesta — nunca ausência de resposta.
 */
const PERMANENT_FAILURE_TEXT =
  'Tive um problema técnico aqui e não consegui concluir essa. 🧡 Pode mandar de novo?'

async function notifyPermanentFailure(job: any): Promise<void> {
  const phone = String(job?.phone || '').trim()
  const instance = job?.raw_payload?.instance || job?.raw_payload?.data?.instance
  const evolutionUrl = Deno.env.get('EVOLUTION_API_URL')
  const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
  if (!phone || !instance || !evolutionUrl || !evolutionKey) {
    console.warn('[permanent_failure_notice_skipped]', JSON.stringify({
      job_id: job?.id ?? null,
      has_phone: !!phone,
      has_instance: !!instance,
    }))
    return
  }
  const base = evolutionUrl.replace(/\/+$/, '')
  const res = await fetch(`${base}/message/sendText/${instance}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: evolutionKey },
    body: JSON.stringify({ number: phone, text: PERMANENT_FAILURE_TEXT }),
  })
  console.log('[permanent_failure_notice]', JSON.stringify({
    job_id: job?.id ?? null,
    ok: res.ok,
    http_status: res.status,
  }))
}



/** I.60 — aviso imediato da rajada, direto pela Evolution (sem esperar a leitura). */
async function sendBurstFirstNotice(job: any, count: number): Promise<boolean> {
  const phone = String(job?.phone || '').trim()
  const instance = job?.raw_payload?.instance || job?.raw_payload?.data?.instance
  const evolutionUrl = Deno.env.get('EVOLUTION_API_URL')
  const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
  if (!phone || !instance || !evolutionUrl || !evolutionKey) return false
  try {
    const res = await fetch(`${evolutionUrl.replace(/\/+$/, '')}/message/sendText/${instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: evolutionKey },
      body: JSON.stringify({ number: phone, text: burstFirstNotice(count) }),
    })
    console.log('[burst_first_notice_early]', JSON.stringify({ job_id: job?.id ?? null, ok: res.ok, count }))
    return res.ok
  } catch (e) {
    console.warn('[burst_first_notice_early_failed]', String((e as Error)?.message ?? e))
    return false
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const unauthorized = await requireCronAuth(req, corsHeaders)
  if (unauthorized) return unauthorized


  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  // Sharding: ?shard=0&total=4 distribui jobs por hash(phone) % total
  const url = new URL(req.url)
  const shardIndex = Math.max(0, parseInt(url.searchParams.get('shard') || '0', 10) || 0)
  const shardTotal = Math.max(1, parseInt(url.searchParams.get('total') || '1', 10) || 1)

  // Hash determinístico simples (FNV-1a 32-bit) — bate com qualquer linguagem
  const hashPhone = (phone: string): number => {
    let h = 0x811c9dc5
    for (let i = 0; i < phone.length; i++) {
      h ^= phone.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return h >>> 0
  }

  // Telemetria de origem do despertar (PR event-driven)
  let wakeSource = 'unknown'
  // Profundidade da corrente de auto-reconvocação — lida aqui e usada no fim
  // para não encadear rodadas indefinidamente.
  let chainDepth = 0
  try {
    const body = req.method === 'POST' ? await req.clone().json().catch(() => ({})) : {}
    chainDepth = Number((body as any)?.chain_depth ?? 0) || 0
    const trigger = (body as any)?.trigger ?? null
    if (trigger === 'pg_net_insert') wakeSource = 'trigger'
    else if (trigger === 'self_reinvoke_for_deferred' || trigger === 'self_reinvoke_for_pending') wakeSource = 'self_defer'
    else if (trigger === 'orphan_rescue' || trigger === 'safety-net-guarded') wakeSource = 'safety_net'
    else if (trigger) wakeSource = String(trigger)
    console.log('[woken_by]', JSON.stringify({ source: wakeSource, raw_trigger: trigger }))
  } catch (_e) { /* never fail on telemetry */ }

  try {
    const now = new Date().toISOString()
    // Fix duplicação — Worker lock 180s alinhado ao timeout do fetch abaixo.
    // Antes (90s) o worker liberava o job pra retry enquanto process-whatsapp
    // ainda estava vivo, gravando lançamentos. Agora cobre lotes grandes.
    const lockUntil = new Date(Date.now() + 180_000).toISOString()
    const staleStartedAt = new Date(Date.now() - 200_000).toISOString() // 200s stale threshold (alinhado ao lock 180s)

    // ─── Onda Zero (fechamento) — Cron tick heartbeat ──────────────────────
    // Mede o intervalo entre ticks do worker (gap = "quanto tempo o cron ficou
    // dormindo"). Se >30s, a fila acumula latência mesmo com jobs prontos pra
    // serem processados. Vai pra result.queue_worker.cron_tick_age_ms e pra
    // audit_readiness.last_cron_tick_age_ms.
    // ─── Guarda de trabalho (custo de IO) ──────────────────────────────────
    // Fila vazia é o caso comum: decide ANTES de qualquer escrita (skill
    // custo-de-servidor: "existe algum?" = limit(1), nunca contagem exata).
    {
      const { data: openRows } = await supabase
        .from('message_queue')
        .select('id')
        .in('status', ['pending', 'processing'])
        .limit(1)
      if (!openRows || openRows.length === 0) {
        return new Response(
          JSON.stringify({ ok: true, skipped: 'empty_queue', wake_source: wakeSource }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        )
      }
    }

    // Tique só com trabalho, e gravado no máximo a cada 5 min (evita WAL à toa).
    let __cronTickAgeMs: number | null = null
    try {
      const { data: tickRow } = await supabase
        .from('app_settings')
        .select('value, updated_at')
        .eq('key', 'queue_worker_last_tick_at')
        .maybeSingle()
      const prevIso = (tickRow as any)?.value?.at ?? (tickRow as any)?.updated_at ?? null
      const prevMs = prevIso ? new Date(prevIso).getTime() : NaN
      if (Number.isFinite(prevMs)) __cronTickAgeMs = Math.max(0, Date.now() - prevMs)
      if (__cronTickAgeMs === null || __cronTickAgeMs > 300_000) {
        await supabase
          .from('app_settings')
          .upsert(
            { key: 'queue_worker_last_tick_at', value: { at: now } },
            { onConflict: 'key' },
          )
      }
    } catch (_e) { /* never fail tick on telemetry */ }

    // Devolver reservas vencidas é papel do vigia (queue_watchdog, SQL 1x/min).
    // O robô só repete isso quando acordado pelo vigia/rede de segurança.
    if (wakeSource === 'watchdog' || wakeSource === 'safety_net' || wakeSource === 'unknown') {
      const { error: recoverExpiredErr } = await supabase
        .from('message_queue')
        .update({ status: 'pending', locked_until: null, started_at: null })
        .eq('status', 'processing')
        .is('completed_at', null)
        .lt('locked_until', now)
      if (recoverExpiredErr) console.error('⚠️ Failed recovering expired-lock jobs:', recoverExpiredErr.message)

      const { error: recoverOrphanErr } = await supabase
        .from('message_queue')
        .update({ status: 'pending', locked_until: null, started_at: null })
        .eq('status', 'processing')
        .is('completed_at', null)
        .is('locked_until', null)
        .or(`started_at.is.null,started_at.lt.${staleStartedAt}`)
      if (recoverOrphanErr) console.error('⚠️ Failed recovering orphan jobs:', recoverOrphanErr.message)
    }

    // 3) Select eligible pending jobs (do not depend on update(...).select())
    const { data: candidates, error: candidateErr } = await supabase
      .from('message_queue')
      .select('*')
      .eq('status', 'pending')
      .or(`locked_until.is.null,locked_until.lt.${now}`)
      .order('created_at', { ascending: true })
      .limit(20)

    if (candidateErr) {
      console.error('❌ Failed selecting candidates:', candidateErr.message)
      return new Response(JSON.stringify({ error: candidateErr.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const eligibleCandidates = (candidates || [])
      .filter((job) => (job.attempts || 0) < (job.max_attempts || 3))
      .filter((job) => shardTotal === 1 || (hashPhone(String(job.phone || '')) % shardTotal) === shardIndex)

    // 3.5) Detect stale jobs:
    //   (a) older than 90s AND there's a newer pending/processing job from same phone, OR
    //   (b) absolute age > 120s — smalltalk fica irrelevante depois disso, melhor silêncio que resposta tardia.
    const STALE_THRESHOLD_MS = 90_000
    const ABSOLUTE_STALE_MS = 120_000
    const nowMs = Date.now()
    const staleIds: string[] = []
    const staleJobs: any[] = []
    const freshCandidates = [] as typeof eligibleCandidates
    // Hoisted pra ficar visível no quiet_window/coalesce (Fix P1).
    const phonesWithPendingConfirmation = new Set<string>()
    // Move I.70: janela curta (5 min) de pergunta aberta / menu ativo — só ela
    // pula quietWindow/coalesce para respostas curtas ("é gasto novo", "novo",
    // "5000", "2"), sem nunca atrapalhar turnos normais ("Parcela telefone").
    const phonesAwaitingDirectReply = new Set<string>()

    if (eligibleCandidates.length > 0) {
      // Fetch latest created_at per phone for the candidate phones
      const phonesInBatch = Array.from(new Set(eligibleCandidates.map((j) => String(j.phone || ''))))
      const { data: latestPerPhone } = await supabase
        .from('message_queue')
        .select('phone, created_at')
        .in('phone', phonesInBatch)
        .in('status', ['pending', 'processing'])
        .is('completed_at', null)
        .order('created_at', { ascending: false })

      const latestByPhone = new Map<string, string>()
      for (const row of latestPerPhone || []) {
        if (!latestByPhone.has(row.phone)) latestByPhone.set(row.phone, row.created_at)
      }

      // PR-A: para cada phone do batch, descobre se há contexto de confirmação
      // ativo (menu aguardando "sim/não" OU coordinated turn pendente OU
      // last_entry_snapshot recente). Quando há, confirmações curtas ganham
      // janela de 180s e ignoram superseded — não podem ser dropadas.
      // (declarada acima — hoisted pra quiet_window/coalesce)
      try {
        const nowIso = new Date().toISOString()
        const recentTurnCutoff = new Date(nowMs - 5 * 60_000).toISOString()
        const fiveMinCutoffMs = nowMs - 5 * 60_000
        const { data: stateRows } = await supabase
          .from('whatsapp_conversation_state')
          .select('phone, menu_state, menu_payload, expires_at, updated_at, last_coordinated_turn_at, active_provocation')
          .in('phone', phonesInBatch)
        for (const row of (stateRows || []) as any[]) {
          const notExpired = row.expires_at ? row.expires_at > nowIso : false
          const hasMenu = !!row.menu_state || (row.menu_payload && Object.keys(row.menu_payload).length > 0)
          const hasCoord = row.last_coordinated_turn_at && row.last_coordinated_turn_at >= recentTurnCutoff
          const hasProvocation = row.active_provocation && Object.keys(row.active_provocation).length > 0
          if ((notExpired && (hasMenu || hasProvocation)) || hasCoord) {
            phonesWithPendingConfirmation.add(String(row.phone))
          }
          // Menu fresco (<5 min): resposta direta pula quiet window.
          const freshMenuState = Boolean(row.menu_state) && String(row.updated_at ?? '') >= recentTurnCutoff
          const payloadObj = row.menu_payload && typeof row.menu_payload === 'object' ? row.menu_payload as Record<string, any> : {}
          const freshPayloadSlot = Object.entries(payloadObj).some(([key, val]) => {
            if (key === 'force_dedup_bypass' || !val || typeof val !== 'object') return false
            const ts = Date.parse(String(val.created_at ?? val.asked_at ?? ''))
            return Number.isFinite(ts) && ts >= fiveMinCutoffMs
          })
          if (notExpired && (freshMenuState || freshPayloadSlot)) {
            phonesAwaitingDirectReply.add(String(row.phone))
          }
        }
      } catch (e) {
        console.warn('[pending_confirmation_lookup_failed]', String((e as Error)?.message || e))
      }

      // Fix P1/P0-2: ALSO detecta pending_clarification em whatsapp_conversations.
      // É onde V2/V3 gravam confirm_batch_cancel (via pending_clarification_to_persist),
      // e o `whatsapp_conversation_state` não cobre esse caso. Sem isso, o quiet/
      // coalesce não sabem que "sim" é uma resposta esperada e deferem 1s+.
      try {
        const askedCutoff = new Date(nowMs - 10 * 60_000).toISOString()
        const { data: convRows } = await supabase
          .from('whatsapp_conversations')
          .select('phone, metadata, created_at')
          .in('phone', phonesInBatch)
          .eq('role', 'assistant')
          .eq('media_type', 'text')
          .gte('created_at', askedCutoff)
          .order('created_at', { ascending: false })
          .limit(50)
        const seenPhones = new Set<string>()
        for (const row of (convRows || []) as any[]) {
          const p = String(row.phone || '')
          if (seenPhones.has(p)) continue
          seenPhones.add(p)
          const meta = row.metadata || {}
          const pc = meta.pending_clarification
          if (meta.action === 'ask_clarification' && pc && pc.awaiting_field && pc.asked_at) {
            const ageMs = nowMs - new Date(pc.asked_at).getTime()
            if (ageMs >= 0 && ageMs <= 10 * 60_000) {
              phonesWithPendingConfirmation.add(p)
              if (ageMs <= 5 * 60_000) phonesAwaitingDirectReply.add(p)
            }
          }
        }
      } catch (e) {
        console.warn('[pending_clarification_lookup_failed]', String((e as Error)?.message || e))
      }

      // Move I.70: detecta <PERGUNTA_ABERTA> do pipeline unificado (ex.:
      // same_amount_edit_clarification, plan_amount_unanchored, ask_clarification)
      // em `whatsapp_turn_memory` — só o último turno do telefone conta.
      try {
        const memCutoff = new Date(nowMs - 5 * 60_000).toISOString()
        const { data: memRows } = await supabase
          .from('whatsapp_turn_memory')
          .select('phone, action, created_at')
          .in('phone', phonesInBatch)
          .gte('created_at', memCutoff)
          .order('created_at', { ascending: false })
          .limit(50)
        const seenMemPhones = new Set<string>()
        for (const row of (memRows || []) as any[]) {
          const p = String(row.phone || '')
          if (!p || seenMemPhones.has(p)) continue
          seenMemPhones.add(p)
          if (row.action === 'perguntar') {
            phonesWithPendingConfirmation.add(p)
            phonesAwaitingDirectReply.add(p)
          }
        }
      } catch (e) {
        console.warn('[turn_memory_open_question_lookup_failed]', String((e as Error)?.message || e))
      }


      for (const job of eligibleCandidates) {
        const phoneStr = String(job.phone || '')
        const latestForPhone = latestByPhone.get(phoneStr)
        const hasPendingConfirmation = phonesWithPendingConfirmation.has(phoneStr)
        const staleDecision = shouldSkipQueueJobAsStale({
          job,
          latestForPhone,
          nowMs,
          staleThresholdMs: STALE_THRESHOLD_MS,
          absoluteStaleMs: ABSOLUTE_STALE_MS,
          batchFollowUpGraceMs: 60_000,
          hasPendingConfirmation,
        })
        if (staleDecision.reason === 'scheduled_batch_follow_up_within_grace') {
          console.log('[batch_follow_up_bypass_applied]', JSON.stringify({
            job_id: job.id,
            phone: job.phone,
            message_type: job.message_type,
            follow_up_kind: job.raw_payload?.follow_up_kind ?? null,
            trigger_at: job.raw_payload?.trigger_at ?? null,
          }))
        }
        if (staleDecision.reason === 'confirmation_grace_active') {
          console.log('[confirmation_shortcircuit_applied]', JSON.stringify({
            job_id: job.id,
            phone: job.phone,
            message_type: job.message_type,
            age_ms: nowMs - new Date(job.created_at).getTime(),
          }))
        }
        if (staleDecision.reason === 'large_batch_grace_active') {
          console.log('[large_batch_grace_applied]', JSON.stringify({
            job_id: job.id,
            phone: job.phone,
            message_type: job.message_type,
            age_ms: nowMs - new Date(job.created_at).getTime(),
          }))
        }
        if (staleDecision.reason === 'media_identity_required') {
          console.log('[media_stale_bypass_identity_required]', JSON.stringify({
            job_id: job.id,
            phone: job.phone,
            message_type: job.message_type,
            age_ms: nowMs - new Date(job.created_at).getTime(),
          }))
        }
        // Mensagem real do usuário nunca expira sem processamento. Em rajadas,
        // esperar é aceitável; converter dinheiro/mídia em completed por idade não é.
        // A expiração fica restrita a gatilhos internos do sistema.
        const isUserInbound = job.message_type !== 'system'
        if (staleDecision.skip && !isUserInbound) {
          console.log('[queue_candidate_skipped_stale]', JSON.stringify({
            job_id: job.id,
            phone: job.phone,
            message_type: job.message_type,
            reason: staleDecision.reason,
          }))
          staleIds.push(job.id)
          staleJobs.push(job)
        } else {
          console.log('[queue_candidate_kept_fresh]', JSON.stringify({
            job_id: job.id,
            phone: job.phone,
            message_type: job.message_type,
            follow_up_kind: job.raw_payload?.follow_up_kind ?? null,
            grace_reason: staleDecision.reason,
          }))
          freshCandidates.push(job)
        }
      }

      if (staleIds.length > 0) {
        // ─── Fix 64: rescue antes do drop silencioso ───────────────────────
        // Antes de matar o job como stale, checa se o telefone ficou no
        // vácuo (zero resposta da Axia desde o created_at). Se ficou, tenta
        // uma última entrega síncrona — melhor uma resposta atrasada que o
        // silêncio comercial. Caso já tenha sido respondido (ex: mensagem
        // mais nova substituiu), drop silencioso continua correto.
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!
        for (const job of staleJobs) {
          const phone = String(job.phone || '')
          if (!phone || !job.raw_payload) continue
          try {
            const { data: priorAssistant } = await supabase
              .from('whatsapp_conversations')
              .select('id')
              .eq('phone', phone)
              .eq('role', 'assistant')
              .gte('created_at', job.created_at)
              .limit(1)
            if (priorAssistant && priorAssistant.length > 0) {
              console.log('[stale_drop_already_replied]', JSON.stringify({ job_id: job.id, phone: maskPhone(phone) }))
              // Onda Zero — auditoria: este job não é "perda silenciosa", a
              // resposta foi entregue por outro caminho (job mais novo /
              // recovery). Registra explicitamente pra dashboard não ficar
              // contraditório.
              await supabase
                .from('message_queue')
                .update({
                  status: 'completed',
                  completed_at: new Date().toISOString(),
                  locked_until: null,
                  error_message: 'stale_after_late_recovery',
                  result: {
                    skipped: true,
                    reason: 'stale_after_late_recovery',
                    delivery_success: true,
                    completed_via: 'late_recovery_by_newer_job',
                    queue_wait_ms: nowMs - new Date(job.created_at).getTime(),
                  },
                })
                .eq('id', job.id)
              continue
            }
            console.log('[stale_rescue_attempted]', JSON.stringify({
              job_id: job.id,
              phone: maskPhone(phone),
              message_type: job.message_type,
              age_ms: nowMs - new Date(job.created_at).getTime(),
            }))
            // Síncrono, com timeout curto — se falhar segue pro drop normal.
            await fetch(`${supabaseUrl}/functions/v1/process-whatsapp`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
                'x-api-key': '__queue_bypass__',
                'x-queue-mode': 'true',
                'x-queue-key-id': String(job.api_key_id || ''),
                'x-stale-rescue': '1',
              },
              body: JSON.stringify(job.raw_payload),
              signal: AbortSignal.timeout(15_000),
            }).catch((e) => {
              console.warn('[stale_rescue_failed]', JSON.stringify({ job_id: job.id, phone: maskPhone(phone), error: String(e?.message || e) }))
            })
          } catch (e) {
            console.warn('[stale_rescue_check_failed]', JSON.stringify({ job_id: job.id, phone: maskPhone(phone), error: String((e as Error)?.message || e) }))
          }
        }

        console.log(`🗑️ Marking ${staleIds.length} stale job(s) as skipped (>120s absolute or >90s with newer message)`)
        await supabase
          .from('message_queue')
          .update({
            status: 'completed',
            completed_at: new Date().toISOString(),
            locked_until: null,
            error_message: 'skipped_stale_too_old_or_superseded',
            result: { skipped: true, reason: 'stale_too_old_or_superseded', completed_via: 'stale_dropped' },
          })
          .in('id', staleIds)
      }
    }

    // ─── PR-A: Quiet Window Universal ─────────────────────────────────────
    // Antes do coalesce-de-texto legado, avalia se o telefone está em
    // turbulência (rajada de mensagens em <800ms). Switch lido de
    // `app_settings.whatsapp.quiet_window` (default ON) — env
    // `AXIA_QUIET_WINDOW=off` força desligar.
    const quietEnabled = await isQuietWindowEnabled()
    const quietConfig = { enabled: quietEnabled, ...loadQuietWindowParams(Deno.env) }
    const quietDeferredIds = new Set<string>()
    const quietDroppedIds = new Set<string>()
    let minQuietRemainingMs: number | null = null
    if (quietConfig.enabled) {
      const freshCountByPhone = new Map<string, number>()
      for (const job of freshCandidates) {
        const p = String(job.phone || '')
        freshCountByPhone.set(p, (freshCountByPhone.get(p) ?? 0) + 1)
      }
      const byPhoneQuiet = new Map<string, typeof freshCandidates>()
      for (const job of freshCandidates) {
        const phone = String(job.phone || '')
        // Fix P1 + Move I.70: pula quiet_window e coalesce legado quando:
        //   1) replay forçado pela escolha 2️⃣ (não espera outra mensagem);
        //   2) há pending_confirmation e texto é token curto (sim/não/ok);
        //   3) há pergunta aberta/menu fresco (<5 min) e chegou 1 texto solto
        //      ("é gasto novo", "novo", "ajustar", "5000", "2").
        const hasPending = phonesWithPendingConfirmation.has(phone)
        const jobText = (job.text_content || job.raw_payload?.text || job.caption || '').toString()
        const isForceReplay = job.raw_payload?.force_dedup_bypass === true
        const isConfirmReply = hasPending && isConfirmationToken(jobText)
        const isDirectReply = phonesAwaitingDirectReply.has(phone)
          && (freshCountByPhone.get(phone) ?? 0) === 1
          && job.message_type === 'text'
        if (isForceReplay || isConfirmReply || isDirectReply) {
          ;(job as any).__skip_text_coalesce = true
          console.log('[quiet_window_bypass_confirmation]', JSON.stringify({
            job_id: job.id,
            phone,
            reason: isForceReplay ? 'force_dedup_bypass' : (isConfirmReply ? 'confirmation_token' : 'direct_reply'),
            preview: jobText.slice(0, 20),
          }))
          continue
        }
        const arr = byPhoneQuiet.get(phone) || []
        arr.push(job)
        byPhoneQuiet.set(phone, arr)
      }
      for (const [phone, jobs] of byPhoneQuiet.entries()) {
        const decision = evaluateQuietWindow(jobs, nowMs, quietConfig)
        if (decision.action === 'defer') {
          const targetWaitMs = awaitsCompanion(jobs)
            ? Math.max(quietConfig.quietWindowMs, quietConfig.maxTurnWaitMs)
            : quietConfig.quietWindowMs
          const remMs = Math.max(250, Math.min(1500, targetWaitMs - decision.oldestAgeMs + 60))
          minQuietRemainingMs = minQuietRemainingMs === null ? remMs : Math.min(minQuietRemainingMs, remMs)
          console.log('[quiet_window_defer]', JSON.stringify({
            phone,
            oldest_age_ms: decision.oldestAgeMs,
            target_wait_ms: targetWaitMs,
            pending: decision.jobIds.length,
          }))
          for (const id of decision.jobIds) quietDeferredIds.add(id)
        } else if (decision.action === 'flush' && decision.mergedIds.length > 0) {
          // Fix engolimento: quando há kinds mistos (text+audio+image) ou
          // alguma msg é pergunta/comando independente, NÃO mergear — cada
          // job vira seu próprio turno (fan-out). Engolir pra um turno só
          // = perda silenciosa de resposta pro usuário.
          if (decision.shouldFanOut) {
            console.log('[quiet_window_fan_out]', JSON.stringify({
              phone,
              winner_id: decision.winnerId,
              fan_out_count: 1 + decision.mergedIds.length,
              reason: decision.reason,
            }))
            // Marca cada job pra pular o coalesce-de-texto legado abaixo,
            // garantindo que cada mensagem vire seu próprio turno completo.
            for (const j of jobs) {
              ;(j as any).__skip_text_coalesce = true
            }
            continue
          }
          console.log('[quiet_window_flush]', JSON.stringify({
            phone,
            winner_id: decision.winnerId,
            turn_size: decision.turnInputs.length,
            reason: decision.reason,
          }))
          // Persiste turn_inputs[] no winner pro pipeline consumir
          const winner = jobs.find((j) => j.id === decision.winnerId)
          if (winner) {
            // INVARIANTE DE DINHEIRO: nenhum texto pode ser descartado no
            // coalesce. O turno vencedor CARREGA o texto de todas as
            // mensagens da janela — se o pipeline só ler o texto do winner,
            // ainda assim nada se perde.
            const combinedText = decision.turnInputs
              .map((ti) => (ti.text || '').trim())
              .filter(Boolean)
              .join('\n')
            const winnerMsgId = winner.raw_payload?.data?.key?.id || winner.message_id || null
            const mergedMsgIds = Array.from(new Set([
              ...(Array.isArray(winner.raw_payload?.merged_message_ids) ? winner.raw_payload.merged_message_ids : []),
              ...jobs
                .filter((j) => j.id !== winner.id && !j.raw_payload?.data?.message?.albumMessage)
                .map((j) => j.raw_payload?.data?.key?.id || j.message_id)
                .filter((id): id is string => typeof id === 'string' && !!id && id !== winnerMsgId),
            ]))
            const rawPayload: any = {
              ...(winner.raw_payload ?? {}),
              turn_inputs: decision.turnInputs,
              turn_size: decision.turnInputs.length,
              turn_reason: decision.reason,
              ...(mergedMsgIds.length ? { merged_message_ids: mergedMsgIds } : {}),
            }
            if (combinedText) {
              rawPayload.data = { ...(rawPayload.data ?? {}) }
              rawPayload.data.message = { ...(rawPayload.data.message ?? {}) }
              const mediaKey = ['imageMessage', 'documentMessage']
                .find((k) => rawPayload.data.message[k])
              if (mediaKey) {
                // Comprovante + texto: o texto da janela vira a LEGENDA da
                // mídia vencedora — mesma raiz de "imagem com legenda".
                rawPayload.data.message[mediaKey] = {
                  ...rawPayload.data.message[mediaKey],
                  caption: combinedText,
                }
              } else {
                rawPayload.data.message.conversation = combinedText
              }
              if (rawPayload.data.message.extendedTextMessage?.text) {
                rawPayload.data.message.extendedTextMessage = {
                  ...rawPayload.data.message.extendedTextMessage,
                  text: combinedText,
                }
              }
              if (typeof rawPayload.text === 'string') rawPayload.text = combinedText
              if (typeof rawPayload.caption === 'string' || mediaKey) rawPayload.caption = combinedText
              winner.message_text = combinedText
            }
            winner.raw_payload = rawPayload
            preserveQuoteContext(winner, jobs)

            const update: Record<string, unknown> = { raw_payload: winner.raw_payload }
            // Coluna REAL de `message_queue` é `text_content`. `message_text`
            // é campo só de memória (winner) — escrever esse nome fazia o
            // PostgREST rejeitar o UPDATE inteiro, inclusive o raw_payload.
            if (combinedText) update.text_content = combinedText
            const { data: winnerRows, error: winnerErr } = await supabase
              .from('message_queue')
              .update(update)
              .eq('id', winner.id)
              .eq('status', 'pending')
              .select('id')
            // Só encerra os coalescidos quando o vencedor REALMENTE ficou com
            // o conteúdo deles. Sem essa prova, cada job segue sozinho — nunca
            // se apaga mensagem que ninguém leu.
            if (winnerErr) {
              // Erro de escrita de verdade: isso precisa acordar alguém.
              console.warn('[quiet_window_merge_not_persisted]', JSON.stringify({
                winner_id: winner.id, error: winnerErr.message,
              }))
              observeMark(null, 'queue.quiet_window_merge_failed', {
                winner_id: winner.id,
                error_kind: 'write_rejected',
                error: winnerErr.message.slice(0, 200),
              })
              continue
            }
            if (!winnerRows || winnerRows.length === 0) {
              // Move Q.2 — vencedor já saiu de `pending`: outro ciclo assumiu
              // este turno. Não houve perda; a fusão anterior já valeu. Fato
              // informativo, nunca anomalia de etapa.
              console.log('[quiet_window_already_claimed]', JSON.stringify({
                winner_id: winner.id, merged: decision.mergedIds.length,
              }))
              observeMark(null, 'queue.quiet_window_already_claimed', {
                winner_id: winner.id,
                merged: decision.mergedIds.length,
              })
              // Mesmo assim os coalescidos precisam FECHAR — mensagem já lida
              // não pode continuar pendente e virar um segundo turno.
            } else {
              console.log('[quiet_window_merged_text]', JSON.stringify({
                winner_id: winner.id,
                inputs: decision.turnInputs.length,
                chars: combinedText.length,
              }))
            }

          }

          // Marca os demais como coalesced (completed silencioso)
          for (const id of decision.mergedIds) quietDroppedIds.add(id)
          await supabase
            .from('message_queue')
            .update({
              status: 'completed',
              completed_at: new Date().toISOString(),
              locked_until: null,
              error_message: 'coalesced_quiet_window',
              result: { skipped: true, reason: 'coalesced_quiet_window', merged_into: decision.winnerId },
            })
            .in('id', decision.mergedIds)
            .eq('status', 'pending')
          await closeMergedPlaceholders(supabase, decision.mergedIds, decision.winnerId)
        }
      }
    }

    // Remove jobs deferidos/dropados pelo quiet window do pool de candidatos
    const candidatesAfterQuiet = freshCandidates.filter(
      (j) => !quietDeferredIds.has(j.id) && !quietDroppedIds.has(j.id),
    )
    // reatribui pro fluxo legado abaixo (mantém nome original)
    freshCandidates.length = 0
    freshCandidates.push(...candidatesAfterQuiet)

    // ─── Text-fragment coalescing (legado, mantido) ────────────────────────

    // Consecutive short text messages from same phone (e.g. "21,48" then
    // "Mercado") must become a single turn. Sem isso eram processadas como
    // dois turnos isolados e a segunda caía no free-chat ("Esse caminho
    // ainda não tem render dedicado"). Áudio puro já tem debounce; texto não.
    const COALESCE_WINDOW_MS = 4_000
    const COALESCE_MERGE_WINDOW_MS = 8_000
    const COALESCE_HARD_CAP_MS = 8_000

    const getJobText = (job: any): string => {
      const conv = job?.raw_payload?.data?.message?.conversation
      const extended = job?.raw_payload?.data?.message?.extendedTextMessage?.text
      return typeof conv === 'string' && conv.length > 0
        ? conv
        : (typeof extended === 'string' ? extended : '')
    }

    const isFragmentaryText = (text: string): boolean => {
      const t = (text || '').trim()
      if (!t) return true
      // Fix 65 (Onda 2, Fix D) — menu numérico ("1", "2", "1️⃣") NUNCA é fragmento.
      // Antes caía em "uma palavra só" → coalesceableSingleWord, era deferido,
      // o segundo fragmento nunca chegava, e o stale guard matava silenciosamente.
      if (/^\s*[1-9]\d?\s*$/.test(t)) return false
      if (/^\s*[1-9]️⃣\s*$/.test(t)) return false
      // Apenas valor monetário: "21,48", "R$ 21,48", "1.000,50"
      if (/^\s*r?\$?\s*[\d][\d.,]*\s*$/i.test(t)) return true
      const words = t.split(/\s+/).filter(Boolean)
      if (words.length > 1) return false
      // Uma palavra só: NÃO é fragmento se for greeting/smalltalk/pergunta.
      // Lead novo que manda só "Olá" precisa responder na hora — deferir +
      // dropar no stale = vácuo comercial (Fix 64).
      return isCoalesceableSingleWord(t)
    }


    const setJobText = (job: any, newText: string) => {
      if (!job.raw_payload) job.raw_payload = {}
      if (!job.raw_payload.data) job.raw_payload.data = {}
      if (!job.raw_payload.data.message) job.raw_payload.data.message = {}
      job.raw_payload.data.message.conversation = newText
      if (job.raw_payload.data.message.extendedTextMessage?.text) {
        job.raw_payload.data.message.extendedTextMessage.text = newText
      }
    }




    const byPhoneCoalesce = new Map<string, typeof freshCandidates>()
    for (const job of freshCandidates) {
      const phone = String(job.phone || '')
      const arr = byPhoneCoalesce.get(phone) || []
      arr.push(job)
      byPhoneCoalesce.set(phone, arr)
    }

    const coalesceMergeUpdates: Array<{ winnerId: string; mergedIds: string[]; combinedText: string; winnerJob: any }> = []
    const deferredJobIds = new Set<string>()
    /**
     * Trabalho que ficou para trás nesta rodada e PRECISA de outra rodada já:
     * - `samePhone`: rajada do mesmo telefone (um turno por vez, por contrato).
     * - `turnLock`: devolvido porque o turno anterior ainda estava aberto.
     * Enquanto isso não alimentava a auto-reconvocação, o único gatilho era o
     * cron de 2min — e a espera chegou a 127s (auditoria 19/08/2026).
     */
    const leftBehindIds = { samePhone: new Set<string>(), turnLock: new Set<string>() }
    const droppedJobIds = new Set<string>()

    for (const [phone, jobsForPhone] of byPhoneCoalesce.entries()) {
      const textJobs = jobsForPhone
        .filter((j) => j.message_type === 'text' && !(j as any).__skip_text_coalesce)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())

      if (textJobs.length === 0) continue

      const newest = textJobs[textJobs.length - 1]
      const newestAgeMs = nowMs - new Date(newest.created_at).getTime()
      const newestText = getJobText(newest)
      const newestIsFragment = isFragmentaryText(newestText)

      // Fix P1: se há pending_confirmation ativa E texto é confirmation token,
      // pula coalesce inteiro — confirmação NUNCA é fragmento esperando complemento.
      if (phonesWithPendingConfirmation.has(phone) && isConfirmationToken(newestText)) {
        console.log('[coalesce_skip_confirmation]', JSON.stringify({
          job_id: newest.id, phone, preview: newestText.slice(0, 20),
        }))
        continue
      }

      // CASE A: single fragmentary text, very fresh → defer pro próximo tick
      // pra dar tempo do usuário mandar o complemento.
      // Trava 1: nunca deferir se já passou do hard cap (defesa contra cair em stale).
      // Trava 2: nunca deferir mais de 1 vez (contador em raw_payload.coalesce_defer_count).
      if (textJobs.length === 1) {
        const priorDeferCount = Number(newest.raw_payload?.coalesce_defer_count ?? 0)
        if (
          newestIsFragment &&
          newestAgeMs < COALESCE_WINDOW_MS &&
          newestAgeMs < COALESCE_HARD_CAP_MS &&
          priorDeferCount < 1
        ) {
          console.log('[coalesce_defer]', JSON.stringify({
            job_id: newest.id,
            phone,
            age_ms: newestAgeMs,
            text_len: newestText.length,
            prior_defer_count: priorDeferCount,
            reason: 'fragmentary_text_within_window',
          }))
          deferredJobIds.add(newest.id)
          // Persiste contador pra próxima rodada não deferir de novo.
          newest.raw_payload = {
            ...(newest.raw_payload ?? {}),
            coalesce_defer_count: priorDeferCount + 1,
          }
          await supabase
            .from('message_queue')
            .update({ raw_payload: newest.raw_payload })
            .eq('id', newest.id)
            .eq('status', 'pending')
        } else if (newestIsFragment && (newestAgeMs >= COALESCE_HARD_CAP_MS || priorDeferCount >= 1)) {
          console.log('[coalesce_defer_skipped]', JSON.stringify({
            job_id: newest.id,
            phone,
            age_ms: newestAgeMs,
            prior_defer_count: priorDeferCount,
            reason: newestAgeMs >= COALESCE_HARD_CAP_MS ? 'hard_cap_reached' : 'already_deferred_once',
          }))
        }
        continue
      }

      // CASE B: ≥2 text jobs no mesmo phone. Se o mais novo ainda está dentro
      // da janela (e o mais antigo não passou do hard cap), defer pra próximo
      // tick — talvez venha um terceiro fragmento.
      const oldest = textJobs[0]
      const oldestAgeMs = nowMs - new Date(oldest.created_at).getTime()
      const merged = textJobs.filter((j) => {
        const span = new Date(j.created_at).getTime() - new Date(oldest.created_at).getTime()
        return span <= COALESCE_MERGE_WINDOW_MS
      })

      if (newestAgeMs < COALESCE_WINDOW_MS && oldestAgeMs < COALESCE_HARD_CAP_MS) {
        console.log('[coalesce_defer]', JSON.stringify({
          phone,
          waiting_for: 'newer_fragment_to_settle',
          oldest_age_ms: oldestAgeMs,
          newest_age_ms: newestAgeMs,
          pending_count: merged.length,
        }))
        for (const j of merged) deferredJobIds.add(j.id)
        continue
      }

      if (merged.length < 2) continue

      const combinedText = merged.map((j) => (getJobText(j) || '').trim()).filter(Boolean).join(' ')
      setJobText(oldest, combinedText)
      preserveQuoteContext(oldest, merged)
      const oldestMsgId = oldest.raw_payload?.data?.key?.id || oldest.message_id || null
      const coalescedMsgIds = Array.from(new Set([
        ...(Array.isArray(oldest.raw_payload?.merged_message_ids) ? oldest.raw_payload.merged_message_ids : []),
        ...merged
          .slice(1)
          .filter((j) => !j.raw_payload?.data?.message?.albumMessage)
          .map((j) => j.raw_payload?.data?.key?.id || j.message_id)
          .filter((id): id is string => typeof id === 'string' && !!id && id !== oldestMsgId),
      ]))
      if (coalescedMsgIds.length) {
        oldest.raw_payload = { ...(oldest.raw_payload ?? {}), merged_message_ids: coalescedMsgIds }
      }


      const mergedIds = merged.slice(1).map((j) => j.id)
      for (const id of mergedIds) droppedJobIds.add(id)

      coalesceMergeUpdates.push({ winnerId: oldest.id, mergedIds, combinedText, winnerJob: oldest })

      console.log('[coalesce_merged]', JSON.stringify({
        winner_id: oldest.id,
        merged_ids: mergedIds,
        phone,
        combined_text_len: combinedText.length,
        parts: merged.length,
      }))
    }

    for (const update of coalesceMergeUpdates) {
      await supabase
        .from('message_queue')
        .update({ raw_payload: update.winnerJob.raw_payload })
        .eq('id', update.winnerId)
        .eq('status', 'pending')

      if (update.mergedIds.length > 0) {
        await supabase
          .from('message_queue')
          .update({
            status: 'completed',
            completed_at: new Date().toISOString(),
            locked_until: null,
            error_message: 'coalesced_text_fragment',
            result: { skipped: true, reason: 'coalesced_text_fragment', merged_into: update.winnerId },
          })
          .in('id', update.mergedIds)
          .eq('status', 'pending')
        await closeMergedPlaceholders(supabase, update.mergedIds, update.winnerId)
      }
    }

    const candidatesAfterCoalesce = freshCandidates.filter(
      (j) => !deferredJobIds.has(j.id) && !droppedJobIds.has(j.id),
    )

    const isSystemFollowUp = (job: { message_type?: string | null; raw_payload?: Record<string, unknown> | null }) =>
      job.message_type === 'system' && job.raw_payload?.internal_trigger === 'batch_follow_up'

    const comparePriority = (a: any, b: any) => {
      const aIsSystem = isSystemFollowUp(a)
      const bIsSystem = isSystemFollowUp(b)
      if (aIsSystem !== bIsSystem) return aIsSystem ? 1 : -1

      // Fix order-of-burst: FIFO por created_at (oldest wins). Antes era LIFO
      // (newer first) — em rajada de 8 msgs, o "oi tudo bem" (último) era
      // processado primeiro e o lote de 10 (primeiro) ficava por último,
      // criando inversão de ordem visível pro usuário.
      const aCreated = a.created_at ? new Date(a.created_at).getTime() : 0
      const bCreated = b.created_at ? new Date(b.created_at).getTime() : 0
      return aCreated - bCreated
    }

    const freshByPhone = new Map<string, typeof freshCandidates>()
    for (const job of candidatesAfterCoalesce) {
      const phone = String(job.phone || '')
      const current = freshByPhone.get(phone) || []
      current.push(job)
      freshByPhone.set(phone, current)
    }

    // ─── FIFO absoluto por telefone ───────────────────────────────────────
    // A seleção acima só enxerga jobs SEM backoff. Quando a msg mais antiga
    // do telefone está em `locked_until` (defer de turn-lock, 3s), a msg
    // seguinte virava "a mais antiga visível" e passava na frente — a
    // conversa chegava fora de ordem (19/08/2026, 51997804800: rajada de
    // áudio respondida embaralhada). Aqui o telefone inteiro espera: se
    // existe pendente MAIS ANTIGO fora do conjunto elegível, ninguém anda.
    // IMPORTANTE: só job VIVO segura telefone. Job que esgotou tentativas
    // (`attempts >= max_attempts`) nunca mais roda — se ele contasse como "o
    // mais antigo", o telefone ficaria travado pra sempre (19/08/2026,
    // ...4800: 4 zumbis de 11 e 13/08 seguravam toda mensagem nova).
    if (freshByPhone.size > 0) {
      const phones = Array.from(freshByPhone.keys()).filter(Boolean)
      const { data: allPendingForPhones } = await supabase
        .from('message_queue')
        .select('id, phone, created_at, attempts, max_attempts')
        .eq('status', 'pending')
        .in('phone', phones)
        .order('created_at', { ascending: true })
      const oldestPendingByPhone = new Map<string, { id: string; created_at: string }>()
      for (const row of allPendingForPhones || []) {
        const phone = String(row.phone || '')
        const attempts = Number((row as any).attempts || 0)
        const maxAttempts = Number((row as any).max_attempts || 3)
        if (attempts >= maxAttempts) continue // zumbi: não bloqueia ninguém
        if (!oldestPendingByPhone.has(phone)) oldestPendingByPhone.set(phone, row as any)
      }

      for (const [phone, jobsForPhone] of Array.from(freshByPhone.entries())) {
        const oldestPending = oldestPendingByPhone.get(phone)
        if (!oldestPending) continue
        const eligibleIds = new Set(jobsForPhone.map((j: any) => j.id))
        if (eligibleIds.has(oldestPending.id)) continue
        console.log('[queue_fifo_gate_phone_waiting]', JSON.stringify({
          phone_tail: phone.slice(-4),
          blocking_job_id: oldestPending.id,
          blocking_created_at: oldestPending.created_at,
          held_back: jobsForPhone.length,
        }))
        for (const j of jobsForPhone) leftBehindIds.samePhone.add(j.id)
        freshByPhone.delete(phone)
      }
    }



    const filteredJobs = Array.from(freshByPhone.entries())
      .map(([phone, jobsForPhone]) => {
        const sorted = [...jobsForPhone].sort(comparePriority)
        const winner = sorted[0]
        console.log('[queue_phone_winner_selected]', JSON.stringify({
          phone: maskPhone(phone),
          winner_job_id: winner.id,
          winner_message_type: winner.message_type,
          winner_follow_up_kind: winner.raw_payload?.follow_up_kind ?? null,
          candidates: sorted.map((job) => ({
            job_id: job.id,
            message_type: job.message_type,
            follow_up_kind: job.raw_payload?.follow_up_kind ?? null,
            created_at: job.created_at,
          })),
        }))
        for (const skipped of sorted.slice(1)) {
          leftBehindIds.samePhone.add(skipped.id)
          console.log('[queue_candidate_skipped_same_phone]', JSON.stringify({
            phone: maskPhone(phone),
            kept_job_id: winner.id,
            skipped_job_id: skipped.id,
            skipped_message_type: skipped.message_type,
            skipped_follow_up_kind: skipped.raw_payload?.follow_up_kind ?? null,
          }))
          if (skipped.message_type === 'audio' || skipped.message_type === 'image') {
            console.log('[queue_media_pending_next_tick]', JSON.stringify({
              phone,
              kept_job_id: winner.id,
              pending_job_id: skipped.id,
              pending_message_type: skipped.message_type,
              pending_message_id: skipped.message_id ?? null,
            }))
          }
        }
        return winner
      })
      .sort((a, b) => {
        const aCreated = a.created_at ? new Date(a.created_at).getTime() : 0
        const bCreated = b.created_at ? new Date(b.created_at).getTime() : 0
        return aCreated - bCreated
      })
      .slice(0, 5)

    for (const job of filteredJobs) {
      console.log('[queue_candidate_selected]', JSON.stringify({
        job_id: job.id,
        phone: job.phone,
        message_type: job.message_type,
        follow_up_kind: job.raw_payload?.follow_up_kind ?? null,
      }))
    }

    // Espera zero: quem ficou para trás nesta rodada não espera o vigia.
    //
    // Três origens de trabalho pendente, cada uma com o seu tempo natural:
    //   - janela quiet/coalesce  → 1.5s (deixa a janela estabilizar)
    //   - rajada do mesmo telefone → 300ms (o lock do telefone acabou de cair)
    //   - lock de turno ocupado    → 3.2s (o backoff do próprio job é 3s)
    // UMA rotina, chamada nas DUAS saídas da rodada (Move I.21e, 03/11/2026):
    // a saída cedo "No eligible jobs" pulava o reagendamento e a mensagem
    // segurada pela janela de silêncio esperava o vigia de 1 min (foto 62 s).
    // O encadeamento é FIFO por telefone e limitado (CHAIN_MAX); a janela de
    // silêncio tem teto próprio, então nada fica preso nem gira sem fim.
    const scheduleNextRound = async (exitPoint: 'early_no_eligible' | 'end_of_round') => {
      const deferredCount = deferredJobIds.size + quietDeferredIds.size
      let backlogReady = 0
      if (exitPoint === 'end_of_round') {
        // Drenar até esvaziar: confere se chegou trabalho de OUTRA pessoa.
        try {
          const { data: readyRows } = await supabase
            .from('message_queue')
            .select('id')
            .eq('status', 'pending')
            .or(`locked_until.is.null,locked_until.lt.${new Date().toISOString()}`)
            .limit(1)
          backlogReady = readyRows?.length ?? 0
        } catch (_e) { /* vigia retoma */ }
      }
      const pendingNow = deferredCount + leftBehindIds.samePhone.size + leftBehindIds.turnLock.size + backlogReady
      const CHAIN_MAX = 12
      if (pendingNow > 0 && chainDepth < CHAIN_MAX) {
        const delayMs = leftBehindIds.samePhone.size > 0 || backlogReady > 0
          ? 300
          : deferredCount > 0
          ? (deferredJobIds.size === 0 && minQuietRemainingMs !== null ? minQuietRemainingMs : 1500)
          : 3200
        try {
          const supabaseUrl = Deno.env.get('SUPABASE_URL')!
          const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
          // A cadeia PRECISA sobreviver ao retorno da resposta (waitUntil).
          const chainTask = (async () => {
            await new Promise((r) => setTimeout(r, delayMs))
            await fetch(`${supabaseUrl}/functions/v1/queue-worker`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${serviceKey}` },
              body: JSON.stringify({
                trigger: 'self_reinvoke_for_pending',
                exit_point: exitPoint,
                deferred: deferredCount,
                same_phone: leftBehindIds.samePhone.size,
                turn_lock: leftBehindIds.turnLock.size,
                backlog_ready: backlogReady,
                chain_depth: chainDepth + 1,
              }),
              signal: AbortSignal.timeout(2000),
            }).catch(() => {})
          })()
          try {
            ;(globalThis as any).EdgeRuntime?.waitUntil?.(chainTask)
          } catch (_e) { /* runtime sem waitUntil: o timer segue no isolate */ }
          console.log('[worker_self_reinvoke_scheduled]', JSON.stringify({
            exit_point: exitPoint,
            deferred: deferredCount,
            same_phone: leftBehindIds.samePhone.size,
            turn_lock: leftBehindIds.turnLock.size,
            chain_depth: chainDepth + 1,
            delay_ms: delayMs,
          }))
        } catch (_e) { /* fire-and-forget */ }
      } else if (pendingNow > 0) {
        console.log('[worker_self_reinvoke_capped]', JSON.stringify({ pending: pendingNow, chain_depth: chainDepth }))
      }
    }

    if (filteredJobs.length === 0) {
      await scheduleNextRound('early_no_eligible')
      return new Response(JSON.stringify({ success: true, processed: 0, shard: `${shardIndex}/${shardTotal}`, skipped_stale: staleIds.length, message: 'No eligible jobs' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const candidateIds = filteredJobs.map((job) => job.id)

    // Onda Zero — telemetria de claim atomic.
    const { mark: __qmark } = await import('../_shared/observability/mark.ts').catch(() => ({ mark: (() => {}) as any }))
    __qmark(null, 'queue.poll', {
      msgs_found: filteredJobs.length,
      shard: `${shardIndex}/${shardTotal}`,
    })
    const __claimT0 = Date.now()

    // 4) Claim jobs atomically by id while still pending
    const { error: claimErr } = await supabase
      .from('message_queue')
      .update({
        status: 'processing',
        locked_until: lockUntil,
        started_at: now,
      })
      .in('id', candidateIds)
      .eq('status', 'pending')

    __qmark(null, 'queue.claim', {
      latency_ms: Date.now() - __claimT0,
      candidates: candidateIds.length,
      claimed: !claimErr,
      ...(claimErr ? { error_kind: 'db_error' } : {}),
    })

    if (claimErr) {
      console.error('❌ Failed claiming jobs:', claimErr.message)
      return new Response(JSON.stringify({ error: claimErr.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // 5) Re-read only successfully claimed rows from this run
    const { data: jobs, error: claimedErr } = await supabase
      .from('message_queue')
      .select('*')
      .in('id', candidateIds)
      .eq('status', 'processing')
      .eq('started_at', now)
      .order('created_at', { ascending: true })

    if (claimedErr) {
      console.error('❌ Failed reading claimed jobs:', claimedErr.message)
      return new Response(JSON.stringify({ error: claimedErr.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (!jobs || jobs.length === 0) {
      return new Response(JSON.stringify({ success: true, processed: 0, message: 'No jobs claimed' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    console.log(`🔧 Queue worker claimed ${jobs.length} jobs`)
    let processed = 0
    let failed = 0

    const __workerBatchSize = jobs.length
    for (const job of jobs) {
      const currentAttempts = (job.attempts || 0) + 1
      // PR-E: lock state visível ao finally do loop
      let turnLockHeld = false
      let turnLockHolderId: string | null = null
      let __lockContentionMs = 0
      let __concurrentJobsPhone: number | null = null
      // Conta jobs do MESMO telefone ainda em processing (excluindo o atual).
      // Sinaliza contention real de fila (causa raiz comum de queue_wait > 30s).
      if (job.phone) {
        try {
          const { count } = await supabase
            .from('message_queue')
            .select('id', { count: 'exact', head: true })
            .eq('phone', job.phone)
            .eq('status', 'processing')
            .neq('id', job.id)
          __concurrentJobsPhone = count ?? 0
        } catch { __concurrentJobsPhone = null }
      }


      // Increment attempts immediately before processing (persisted)
      await supabase
        .from('message_queue')
        .update({ attempts: currentAttempts })
        .eq('id', job.id)
        .eq('status', 'processing')

      try {
        console.log(`📨 Processing job ${job.id}: phone=${maskPhone(job.phone)}, type=${job.message_type}`)

        // Strong dedup by message_id: skip if another job with same message_id was already
        // completed in the last 10 minutes (prevents Evolution webhook duplicates and
        // re-processing of the same physical message via different jobs).
        if (job.message_id) {
          const dedupSince = new Date(Date.now() - 600_000).toISOString()
          const { data: dupRows } = await supabase
            .from('message_queue')
            .select('id')
            .eq('message_id', job.message_id)
            .eq('status', 'completed')
            .gte('completed_at', dedupSince)
            .neq('id', job.id)
            .limit(1)

          if (dupRows && dupRows.length > 0) {
            console.log(`♻️ Job ${job.id} skipped: duplicate message_id=${job.message_id} (already completed by job ${dupRows[0].id})`)
            await supabase
              .from('message_queue')
              .update({
                status: 'completed',
                completed_at: new Date().toISOString(),
                locked_until: null,
                error_message: 'skipped_duplicate_message_id',
                result: { skipped: true, reason: 'duplicate_message_id', original_job: dupRows[0].id },
              })
              .eq('id', job.id)
            processed++
            continue
          }
        }

        // Idempotency check (post-fix): só pula se ESTE job já foi tentado antes
        // (currentAttempts > 1) E há um assistant reply mais novo que sua criação.
        // Isso significa: a tentativa anterior crashou DEPOIS de salvar a resposta
        // mas ANTES de marcar `completed` — pular evita resposta dupla no retry.
        //
        // Bug anterior: o check disparava em qualquer job do mesmo phone com reply
        // posterior, silenciando 3 de 4 mensagens distintas enviadas em rajada.
        // Agora rajadas reais (mensagens diferentes, primeiro attempt) seguem o fluxo
        // normal — cada mensagem ganha sua resposta.
        if (currentAttempts > 1 && job.phone && job.created_at) {
          try {
            const isMediaJob = job.message_type === 'audio' || job.message_type === 'image'
            const query = supabase
                .from('whatsapp_conversations')
                .select('id, created_at, message_id')
                .eq('phone', job.phone)
                .eq('role', 'assistant')
                .gt('created_at', job.created_at)
                .order('created_at', { ascending: true })
                .limit(1)
            const { data: priorReply } = isMediaJob && job.message_id
              ? await query.eq('message_id', job.message_id).maybeSingle()
              : isMediaJob
                ? { data: null } as any
                : await query.maybeSingle()

            if (priorReply) {
              const ageMs = Date.now() - new Date(priorReply.created_at).getTime()
              console.log(`[idempotent_skip] job=${job.id} phone=***${String(job.phone).slice(-4)} message_id=${job.message_id ?? 'n/a'} prior_assistant_at=${priorReply.created_at} age_ms=${ageMs} attempts=${currentAttempts}`)
              await supabase
                .from('message_queue')
                .update({
                  status: 'completed',
                  completed_at: new Date().toISOString(),
                  locked_until: null,
                  error_message: 'idempotent_skip:already_replied_on_retry',
                  result: { skipped: true, reason: 'already_replied_on_retry', prior_assistant_id: priorReply.id, prior_assistant_at: priorReply.created_at, attempt: currentAttempts },
                })
                .eq('id', job.id)
              processed++
              continue
            }
          } catch (idemErr) {
            // Non-fatal: if check fails, fall through to normal processing
            console.warn(`[idempotent_skip_check_failed] job=${job.id} err=${(idemErr as Error)?.message}`)
          }
        }

        // Get the API key for this job
        const { data: keyData, error: keyErr } = await supabase
          .from('api_keys')
          .select('id, is_active')
          .eq('id', job.api_key_id)
          .maybeSingle()

        if (keyErr) {
          throw new Error(`API key lookup failed: ${keyErr.message}`)
        }

        if (!keyData || !keyData.is_active) {
          throw new Error('API key not found or inactive')
        }

        // ─── PR-E: Turn-Lock ──────────────────────────────────────────────
        // Antes de invocar process-whatsapp, tenta adquirir o lock por phone.
        // Se outro turno está em processamento (≤25s), defere este job em vez
        // de iniciar pipeline paralelo. Fire-and-forget ackReceived (👀)
        // pra o usuário ver que a Axia "pegou a bola".
        // (turnLockHeld já declarado no topo do loop, visível pelo finally)
        if (await isTurnLockEnabled() && job.phone && job.organization_id) {
          const __lockT0 = Date.now()
          const lock = await acquireTurnLock(job.phone, job.organization_id)
          const __lockMs = Date.now() - __lockT0
          __qmark(null, 'lock.acquire', {
            latency_ms: __lockMs,
            acquired: !!lock.acquired,
            contention: !lock.acquired && (lock as any).reason === 'busy',
            holder_age_ms: (lock as any).ageMs ?? null,
          })
          if (!lock.acquired && (lock as any).reason === 'busy') {
            __lockContentionMs += __lockMs
            console.log('[turn_lock_busy]', JSON.stringify({
              phone_tail: String(job.phone).slice(-4),
              job_id: job.id,
              age_ms: (lock as any).ageMs,
              active_turn_id: (lock as any).activeTurnId,
            }))

            // Best-effort: reage 👀 (respeita seu próprio kill switch internamente).
            try {
              const instance = job?.raw_payload?.instance || job?.raw_payload?.data?.instance
              const messageId = job?.raw_payload?.data?.key?.id || job?.message_id
              const fromMe = !!job?.raw_payload?.data?.key?.fromMe
              if (instance && messageId && !job?.raw_payload?.data?.message?.albumMessage) {
                await ackReceived({ instance, phone: job.phone, messageId, fromMe })
              }
            } catch (_e) { /* fire-and-forget */ }
            // Devolve o job pra fila com pequeno backoff (3s) — sem incrementar attempts.
            await supabase
              .from('message_queue')
              .update({
                status: 'pending',
                started_at: null,
                attempts: Math.max(0, currentAttempts - 1), // desfaz o increment anterior
                locked_until: new Date(Date.now() + 3_000).toISOString(),
                error_message: 'deferred_turn_lock_busy',
              })
              .eq('id', job.id)
            leftBehindIds.turnLock.add(job.id)
            __qmark(null, 'queue.quiet_window_defer', {
              reason: 'turn_lock_busy',
              job_id: job.id,
            })
            // NÃO conta como processed; outro tick (pg_cron 10s) reprocessa.
            continue
          }
          if (lock.acquired) {
            turnLockHeld = true
            turnLockHolderId = lock.turnId
            console.log('[turn_lock_acquired]', JSON.stringify({
              phone_tail: String(job.phone).slice(-4),
              turn_id: (lock as any).turnId,
            }))
            // PR-C/PR-E — Reage ⏳ (estou pensando). Fire-and-forget;
            // helper respeita seu próprio kill switch internamente.
            try {
              if (await isReactionsEnabled()) {
                const instance = job?.raw_payload?.instance || job?.raw_payload?.data?.instance
                const messageId = job?.raw_payload?.data?.key?.id || job?.message_id
                const fromMe = !!job?.raw_payload?.data?.key?.fromMe
                // Envelope de álbum não é mensagem do usuário: sem ⏳ próprio.
                if (instance && messageId && !job?.raw_payload?.data?.message?.albumMessage) {
                  ackThinking({ instance, phone: job.phone, messageId, fromMe }).catch(() => {})
                }
              }
            } catch (_e) { /* fire-and-forget */ }
          }
        }

        // Call process-whatsapp with queue-mode header
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!
        const maxAttemptsForJob = job.max_attempts || 3
        // Onda Zero — mede explicitamente o tempo de fila (espera) e o tempo
        // gasto chamando process-whatsapp pra que a auditoria saiba separar
        // "esperou pra começar" de "demorou processando".
        const queueWaitMs = job.created_at
          ? Math.max(0, Date.now() - new Date(job.created_at).getTime())
          : null
        const __workerT0 = Date.now()
        let replayPayload = job.raw_payload
        if (job.message_id && (job.message_type === 'audio' || job.message_type === 'image')) {
          const { data: held } = await supabase.from('whatsapp_consent_holds').select('media_path')
            .eq('phone', job.phone).eq('message_id', job.message_id).eq('queue_id', job.id).maybeSingle()
          if (held && !held.media_path) throw new Error('consent_media_unavailable')
          if (held?.media_path) {
            const { data: file, error: mediaError } = await supabase.storage.from(CONSENT_MEDIA_BUCKET).download(held.media_path)
            if (mediaError || !file) throw new Error('consent_media_unavailable')
            const buffer = new Uint8Array(await file.arrayBuffer())
            let binary = ''
            for (let i = 0; i < buffer.length; i += 8192) binary += String.fromCharCode(...buffer.subarray(i, i + 8192))
            replayPayload = { ...job.raw_payload, media_data_uri: `data:${file.type};base64,${btoa(binary)}`, consent_media_replay: true }
          }
        }
        // I.60 — Uma rajada, uma resposta: avisa o process-whatsapp se ainda há
        // mídias do MESMO telefone na fila (retém o recibo) ou se esta mídia
        // fecha uma rajada já retida (vira resumo). Leitura única, sem timer.
        let burstMorePending = false
        let burstContinuation = false
        let burstNoticeSent = false
        if (job.message_type === 'image' || job.message_type === 'audio') {
          try {
            const { count: pendingMedia } = await supabase.from('message_queue')
              .select('id', { count: 'exact', head: true })
              .eq('phone', job.phone).neq('id', job.id)
              .in('message_type', ['image', 'audio']).in('status', ['pending', 'processing'])
            burstMorePending = (pendingMedia ?? 0) > 0
            const { count: held } = await supabase.from('message_queue')
              .select('id', { count: 'exact', head: true })
              .eq('phone', job.phone).eq('status', 'completed')
              .gte('completed_at', new Date(Date.now() - BURST_WINDOW_MS).toISOString())
              .eq('result->>action', 'media_burst_held')
            if (!burstMorePending) burstContinuation = (held ?? 0) > 0
            // Aviso NA HORA: a primeira mídia de uma rajada avisa antes da
            // leitura (que leva ~40s por foto), dizendo quantas chegaram.
            if (burstMorePending && (held ?? 0) === 0) {
              burstNoticeSent = await sendBurstFirstNotice(job, (pendingMedia ?? 0) + 1)
            }
          } catch (e) { console.warn('[burst_probe_failed]', String((e as Error)?.message ?? e)) }
        }
        replayPayload = { ...replayPayload, burst_more_pending: burstMorePending, burst_continuation: burstContinuation, burst_notice_sent: burstNoticeSent }
        const response = await fetch(`${supabaseUrl}/functions/v1/process-whatsapp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': '__queue_bypass__', // Placeholder — key validated via x-queue-key-id
            'x-queue-mode': 'true',
            'x-queue-key-id': job.api_key_id,
            'x-queue-attempt': String(currentAttempts),
            'x-queue-max-attempts': String(maxAttemptsForJob),
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          },
          body: JSON.stringify({ ...replayPayload, created_at: job.created_at }),
          // Fix duplicação — timeout 180s alinhado ao lockUntil. Lotes grandes
          // (10+ itens) podem legitimamente passar de 60s; antes o worker
          // desistia e disparava retry concorrente, duplicando tudo.
          signal: AbortSignal.timeout(180_000),
        })

        const result = await response.json().catch(() => ({ error: 'Invalid response' }))
        const workerProcessingMs = Date.now() - __workerT0

        const interpreted = interpretProcessWhatsappResult(response.ok, result)

        if (interpreted.shouldComplete) {
          await supabase
            .from('message_queue')
            .update({
              status: 'completed',
              completed_at: new Date().toISOString(),
              locked_until: null,
              result: {
                ...result,
                queue_worker: {
                  processing_success: interpreted.processingSuccess,
                  delivery_success: interpreted.deliverySuccess,
                  completed_via: interpreted.deliverySuccess ? 'delivered_immediately' : 'delivery_deferred',
                  // Onda Zero — telemetria explícita p/ auditoria de fila.
                  queue_wait_ms: queueWaitMs,
                  worker_processing_ms: workerProcessingMs,
                  trace_id: (result && (result.trace_id || result.traceId)) || null,
                  http_status: response.status,
                  worker_batch_size: __workerBatchSize,
                  concurrent_jobs_phone: __concurrentJobsPhone,
                  lock_contention_ms: __lockContentionMs,
                  cron_tick_age_ms: __cronTickAgeMs,
                  woken_by: wakeSource,
                },
              },
              error_message: null,
            })
            .eq('id', job.id)

          processed++
          console.log(`✅ Job ${job.id} completed in ${workerProcessingMs}ms (queue_wait=${queueWaitMs}ms batch=${__workerBatchSize} concurrent_phone=${__concurrentJobsPhone} lock_contention=${__lockContentionMs}ms): action=${result.action || 'unknown'} delivery_success=${interpreted.deliverySuccess}`)


          // PR-C/PR-E — Reage ✅ (concluído). Fire-and-forget; só dispara se
          // a entrega ao usuário também deu certo, evitando ack falsa quando
          // o WhatsApp engasgou no envio do texto.
          try {
            // Move I.55: o ✅ segue a regra do ⏳ (sempre), com o remoteJid
            // original (contas @lid/9º dígito davam 404 sem ele).
            // Move I.67: turno que terminou em aviso de falha não recebe ✅;
            // só some o ⏳ (inclusive nas mensagens fundidas).
            const turnFailed = result?.turn_outcome === 'failed'
            const ackOutcome: 'done' | 'failed' = turnFailed ? 'failed' : 'done'
            if (interpreted.deliverySuccess || turnFailed) {
              const instance = job?.raw_payload?.instance || job?.raw_payload?.data?.instance
              const messageId = job?.raw_payload?.data?.key?.id || job?.message_id
              const fromMe = !!job?.raw_payload?.data?.key?.fromMe
              const remoteJid = job?.raw_payload?.data?.key?.remoteJid || undefined
              if (instance && messageId && !job?.raw_payload?.data?.message?.albumMessage) {
                closeInstantAck({ instance, phone: job.phone, messageId, fromMe, remoteJid }, ackOutcome).catch(() => {})
              }
              const mergedIds: string[] = Array.isArray(job?.raw_payload?.merged_message_ids)
                ? job.raw_payload.merged_message_ids
                : []
              if (instance && mergedIds.length > 0) {
                for (const mergedId of mergedIds) {
                  if (mergedId && mergedId !== messageId) {
                    closeInstantAck({ instance, phone: job.phone, messageId: mergedId, fromMe, remoteJid }, ackOutcome).catch(() => {})
                  }
                }
              }
            }
          } catch (_e) { /* fire-and-forget */ }
        } else {
          throw new Error(interpreted.error || result.error || `HTTP ${response.status}`)
        }
      } catch (jobErr) {
        const errMsg = jobErr instanceof Error ? jobErr.message : 'Unknown error'
        // Falha transitória do gateway/cobertura não pode encerrar um lançamento
        // financeiro após só três tentativas durante uma rajada.
        const maxAttempts = jobErr instanceof Error && /resolver_|coverage_|gateway_|timeout/i.test(jobErr.message)
          ? Math.max(job.max_attempts || 3, 8)
          : (job.max_attempts || 3)
        const newStatus = currentAttempts >= maxAttempts ? 'failed' : 'pending'
        const retryDelay = Math.pow(2, currentAttempts) * 5000 // 10s, 20s, 40s...

        console.error(`❌ Job ${job.id} failed (attempt ${currentAttempts}/${maxAttempts}): ${errMsg}`)

        await supabase
          .from('message_queue')
          .update({
            status: newStatus,
            error_message: errMsg,
            started_at: null,
            // O teto ampliado precisa ficar NO JOB: o seletor filtra por
            // `attempts < max_attempts` e, sem isso, o job virava zumbi
            // (pending 3/3, nunca retentado, nunca falho, nunca respondido).
            max_attempts: maxAttempts,
            locked_until: newStatus === 'pending'
              ? new Date(Date.now() + retryDelay).toISOString()
              : null,
            ...(newStatus === 'failed' ? { completed_at: new Date().toISOString() } : {}),
          })
          .eq('id', job.id)

        failed++

        if (newStatus === 'failed') {
          console.error(`💀 Job ${job.id} permanently failed after ${maxAttempts} attempts`)
          // Falha é visível: turno esgotado nunca termina em silêncio.
          await notifyPermanentFailure(job).catch(() => {})
          // Move I.55: turno esgotado tira o ⏳ (sem ✅ falso).
          try {
            const instance = job?.raw_payload?.instance || job?.raw_payload?.data?.instance
            const messageId = job?.raw_payload?.data?.key?.id || job?.message_id
            if (instance && messageId) {
              closeInstantAck({
                instance, phone: job.phone, messageId,
                fromMe: !!job?.raw_payload?.data?.key?.fromMe,
                remoteJid: job?.raw_payload?.data?.key?.remoteJid || undefined,
              }, 'failed').catch(() => {})
            }
          } catch (_e) { /* fire-and-forget */ }
        }

      } finally {
        // PR-E: libera o turn-lock se foi adquirido neste loop, independente
        // de sucesso/falha. Fire-and-forget (helper já loga warning interno).
        if (turnLockHeld && turnLockHolderId && job.phone) {
          const __relT0 = Date.now()
          try {
            await releaseTurnLock(job.phone, turnLockHolderId)
            console.log('[turn_lock_released]', JSON.stringify({
              phone_tail: String(job.phone).slice(-4),
              job_id: job.id,
            }))
            __qmark(null, 'lock.release', { latency_ms: Date.now() - __relT0 })
          } catch (_e) {
            __qmark(null, 'lock.release', {
              latency_ms: Date.now() - __relT0,
              error_kind: 'exception',
            })
            /* fire-and-forget */
          }
        }
        // Onda Zero — finaliza o turno na fila com outcome canônico.
        __qmark(null, 'queue.complete', {
          job_id: job.id,
          phone: job.phone ?? null,
        })
      }
    }



    // 6) Undelivered assistant retry — DISABLED.
    // The previous heuristic re-sent assistant messages flagged as delivered=false within 30 min,
    // but Evolution ACKs are unreliable and this generated phantom duplicate messages
    // (e.g. "obrigado" → "tchau" twice spaced by minutes). If a message truly fails to send,
    // the user will simply ask again — far less harmful than spamming duplicates.

    const deferredCount = deferredJobIds.size + quietDeferredIds.size
    await scheduleNextRound('end_of_round')

    console.log(`🏁 Queue worker done: shard=${shardIndex}/${shardTotal}, processed=${processed}, failed=${failed}, skipped_stale=${staleIds.length}, deferred=${deferredCount}`)
    return new Response(JSON.stringify({ success: true, processed, failed, skipped_stale: staleIds.length, deferred: deferredCount, shard: `${shardIndex}/${shardTotal}` }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    console.error('❌ Queue worker error:', e)
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : 'Unknown error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
