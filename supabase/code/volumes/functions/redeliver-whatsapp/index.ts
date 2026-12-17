import { sendTextWithQuoteFallback, type OutboundQuote } from '../_shared/whatsapp/outboundQuote.ts'
// Fix 11: worker que reprocessa pendências de delivery quando a Evolution API volta.
// Roda via cron (1 em 1 min) ou via invocação manual do admin.
//
// - Pega até 20 pendências com next_retry_at <= now() e status='pending'
// - Faz health-check da instance UMA vez (cache 30s) — se DOWN, reagenda todas pra +60s
// - Tenta enviar; sucesso → status='delivered', delivered_at=now(); falha → backoff
// - TTL: se created_at > 1h, marca status='expired' (vira DLQ)
// - Bonus: detecta mensagens '__processing__' do user com >60s sem resposta assistant
//   posterior e envia mensagem de recuperação ("recebi, mas o canal travou — manda de novo?")

import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { maskPhone } from '../_shared/logMask.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { deliverSeparateNoticesInOrder } from '../_shared/whatsapp/separateNotice.ts'
import { checkAlreadySentInEvolution, decideRedelivery, isAmbiguousDeliveryError } from '../_shared/whatsapp/deliverySafety.ts'
import { phoneVariantsForLookup } from '../_shared/phoneNormalize.ts'
import { isReactionsEnabled } from '../_shared/whatsapp/sendReaction.ts'
import { ackRedeliveredMessages } from '../_shared/whatsapp/redeliverAck.ts'
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const EVOLUTION_API_URL = Deno.env.get('EVOLUTION_API_URL')
const EVOLUTION_API_KEY = Deno.env.get('EVOLUTION_API_KEY')

const RETRY_BACKOFF_SECS = [30, 90, 300, 900]
const MAX_ATTEMPTS = 4
const ORPHAN_PROCESSING_THRESHOLD_MS = 90_000 // 90s

interface PendingRow {
  id: string
  phone: string
  organization_id: string | null
  instance: string | null
  content: string
  media_type: string
  metadata: any
  attempts: number
  source: string
  created_at: string
  expires_at: string
  last_error?: string | null
}

const healthCache = new Map<string, { ok: boolean; ts: number }>()
const HEALTH_TTL_MS = 30_000

async function isInstanceHealthy(instance: string): Promise<boolean> {
  if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) return false
  const cached = healthCache.get(instance)
  if (cached && Date.now() - cached.ts < HEALTH_TTL_MS) return cached.ok

  try {
    const baseUrl = new URL(EVOLUTION_API_URL).origin
    const resp = await fetch(`${baseUrl}/instance/connectionState/${instance}`, {
      headers: { apikey: EVOLUTION_API_KEY },
      signal: AbortSignal.timeout(3_000),
    })
    if (!resp.ok) {
      await resp.text().catch(() => {})
      healthCache.set(instance, { ok: false, ts: Date.now() })
      return false
    }
    const data = await resp.json().catch(() => null)
    const state = data?.instance?.state || data?.state || ''
    const ok = state === 'open' || state === 'connected'
    healthCache.set(instance, { ok, ts: Date.now() })
    return ok
  } catch {
    healthCache.set(instance, { ok: false, ts: Date.now() })
    return false
  }
}

async function sendText(instance: string, phone: string, text: string, quote?: OutboundQuote): Promise<{ ok: boolean; reason?: string }> {
  if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) return { ok: false, reason: 'missing_config' }
  try {
    const baseUrl = new URL(EVOLUTION_API_URL).origin
    const cleanNumber = phone.replace('@s.whatsapp.net', '')
    const resp = await sendTextWithQuoteFallback(`${baseUrl}/message/sendText/${instance}`,
      { 'Content-Type': 'application/json', apikey: EVOLUTION_API_KEY }, cleanNumber, text, quote)
    if (!resp.ok) {
      const errText = await resp.text()
      return { ok: false, reason: `http_${resp.status}_${errText.slice(0, 80)}` }
    }
    await resp.text()
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: msg.includes('dns') ? 'dns_failure' : msg.includes('timeout') ? 'timeout' : 'network_error' }
  }
}

/**
 * Drena até esvaziar: reserva com prazo (SKIP LOCKED), faz, conclui; fila vazia
 * é conferida duas vezes antes de dormir; perto do limite de tempo, para e a
 * campainha/vigia retomam (reserva vencida volta sozinha).
 */
async function processPending(supabase: any) {
  const workerId = crypto.randomUUID()
  const startedAt = Date.now()
  const BUDGET_MS = 45_000
  const total = { picked: 0, delivered: 0, expired: 0, rescheduled: 0, still_failing: 0, dlq_inserted: 0, rounds: 0, budget_exhausted: false }
  let emptyChecks = 0
  while (emptyChecks < 2) {
    if (Date.now() - startedAt > BUDGET_MS) { total.budget_exhausted = true; break }
    const r = await processBatch(supabase, workerId)
    total.rounds++
    for (const k of ['picked','delivered','expired','rescheduled','still_failing','dlq_inserted'] as const) total[k] += (r as any)[k]
    if (r.picked === 0) { emptyChecks++; if (emptyChecks < 2) await new Promise((res) => setTimeout(res, 500)) }
    else emptyChecks = 0
  }
  return total
}

async function processBatch(supabase: any, workerId: string) {
  const now = new Date()
  const { data: pending, error: claimErr } = await supabase.rpc('claim_pending_deliveries', { p_worker: workerId, p_limit: 20, p_lease_seconds: 90 })
  if (claimErr) throw new Error(`claim_failed: ${claimErr.message}`)
  const rows = (pending ?? []) as PendingRow[]
  let delivered = 0
  let expired = 0
  let rescheduled = 0
  let stillFailing = 0

  let dlqInserted = 0

  for (const row of rows) {
    // TTL
    if (new Date(row.expires_at).getTime() < now.getTime()) {
      await supabase.from('whatsapp_pending_deliveries')
        .update({ status: 'expired', last_error: 'ttl_exceeded', locked_until: null })
        .eq('id', row.id)
      await pushToDlq(supabase, row, 'ttl_exceeded')
      console.warn('[redelivery_expired]', JSON.stringify({ id: row.id, phone: maskPhone(row.phone), attempts: row.attempts, last_error: row.last_error }))
      dlqInserted++
      expired++
      continue
    }

    const instance = row.instance ?? 'axia-bot-ok'
    const healthy = await isInstanceHealthy(instance)
    if (!healthy) {
      // Reagenda em 60s sem incrementar attempts (não foi culpa dessa tentativa)
      await supabase.from('whatsapp_pending_deliveries')
        .update({
          next_retry_at: new Date(Date.now() + 60_000).toISOString(),
          last_error: 'evolution_down',
          locked_until: null,
        })
        .eq('id', row.id)
      console.info('[redelivery_stuck_evolution_down]', JSON.stringify({ id: row.id, phone: maskPhone(row.phone), attempts: row.attempts }))
      rescheduled++
      continue
    }

    // Proteção anti-duplicação (incidente 03/12/2026):
    // 1) Verifica se já há entrega confirmada no banco (cobrindo 12 vs 13 dígitos)
    const { canonical, legacy } = phoneVariantsForLookup(row.phone)
    const phoneVariants = Array.from(new Set([row.phone, row.phone.replace('@s.whatsapp.net', ''), canonical, ...legacy].filter(Boolean)))
    const createdMs = new Date(row.created_at).getTime()
    const dbCutoffIso = new Date(createdMs - 120_000).toISOString()
    const { data: existingDelivered } = await supabase
      .from('whatsapp_conversations')
      .select('id, message_id')
      .in('phone', phoneVariants)
      .eq('role', 'assistant')
      .eq('content', row.content)
      .eq('delivered', true)
      .gte('created_at', dbCutoffIso)
      .limit(1)
      .maybeSingle()
    const alreadyDeliveredInDb = Boolean(existingDelivered?.id)

    // 2) Quando a falha inicial foi ambígua (ex.: timeout), consulta a Evolution
    //    antes de reenviar para confirmar se o 1º POST já chegou no WhatsApp.
    const initialError = (row.metadata && typeof row.metadata === 'object' ? (row.metadata as any).delivery_error : null) ?? null
    let evolutionCheck: 'already_sent' | 'not_found' | 'unknown' = 'unknown'
    if (!alreadyDeliveredInDb && (isAmbiguousDeliveryError(initialError) || isAmbiguousDeliveryError(row.last_error))) {
      evolutionCheck = await checkAlreadySentInEvolution({
        evolutionUrl: EVOLUTION_API_URL,
        evolutionKey: EVOLUTION_API_KEY,
        instance,
        phone: maskPhone(row.phone),
        text: row.content,
        sinceMs: createdMs,
      })
    }

    const decision = decideRedelivery({
      initialError,
      lastError: row.last_error,
      evolutionCheck,
      alreadyDeliveredInDb,
    })
    if (decision.action === 'skip') {
      await supabase.from('whatsapp_pending_deliveries')
        .update({
          status: decision.markDelivered ? 'delivered' : 'expired',
          delivered_at: decision.markDelivered ? new Date().toISOString() : null,
          last_error: decision.reason,
          locked_until: null,
        })
        .eq('id', row.id)
      if (decision.markDelivered) {
        await supabase.from('whatsapp_conversations')
          .update({ delivered: true })
          .in('phone', phoneVariants)
          .eq('content', row.content)
          .eq('role', 'assistant')
        ackRedeliveredMessages({
          instance,
          phone: maskPhone(row.phone),
          metadata: row.metadata,
          isReactionsEnabled,
        }).catch(() => {})
        delivered++
      } else {
        expired++
      }
      console.info('[redelivery_dedup_skipped]', JSON.stringify({
        id: row.id,
        phone: maskPhone(row.phone),
        reason: decision.reason,
        initial_error: initialError,
        evolution_check: evolutionCheck,
      }))
      continue
    }

    const send = await sendText(instance, row.phone, row.content, row.metadata?.outbound_quote)
    if (send.ok) {
      await supabase.from('whatsapp_pending_deliveries')
        .update({ status: 'delivered', delivered_at: new Date().toISOString(), locked_until: null })
        .eq('id', row.id)
      // Atualiza a conversation original pra refletir delivered=true
      await supabase.from('whatsapp_conversations')
        .update({ delivered: true })
        .eq('phone', row.phone)
        .eq('content', row.content)
        .eq('role', 'assistant')
      ackRedeliveredMessages({
        instance,
        phone: maskPhone(row.phone),
        metadata: row.metadata,
        isReactionsEnabled,
      }).catch(() => {})
      console.info('[redelivery_drained]', JSON.stringify({ id: row.id, phone: maskPhone(row.phone), attempts: row.attempts }))
      delivered++

      // Move I.46 — se o recibo reentregue tinha aviso de ação separado, envia
      // agora (ordem garantida após o recibo) para nunca perder o pedido.
      const pendingNotices = Array.isArray(row.metadata?.separate_notices)
        ? (row.metadata.separate_notices as string[])
        : []
      if (pendingNotices.length > 0 && row.metadata?.action !== 'separate_action_notice') {
        const sepResults = await deliverSeparateNoticesInOrder({
          primaryDelivered: true,
          primaryReply: row.content,
          notices: pendingNotices,
          send: (text) => sendText(instance, row.phone, text),
        })
        for (const item of sepResults) {
          const noticeMeta = {
            action: 'separate_action_notice',
            capability_id: 'whatsapp:separate_action_notice',
            source: 'redeliver-whatsapp',
            parent_delivery_id: row.id,
            trace_id: row.metadata?.trace_id ?? null,
            instance,
            delivered: item.delivered,
            ...(item.delivered ? {} : { delivery_error: item.failureReason ?? 'delivery_failed' }),
          }
          await supabase.from('whatsapp_conversations').insert({
            phone: maskPhone(row.phone),
            organization_id: row.organization_id,
            role: 'assistant',
            content: item.text,
            media_type: 'text',
            metadata: noticeMeta,
            delivered: item.delivered,
          })
          if (!item.delivered) {
            const retryAt = new Date(Date.now() + RETRY_BACKOFF_SECS[0] * 1000).toISOString()
            const expAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
            await supabase.from('whatsapp_pending_deliveries').insert({
              phone: maskPhone(row.phone),
              organization_id: row.organization_id,
              instance,
              content: item.text,
              media_type: 'text',
              metadata: noticeMeta,
              status: 'pending',
              attempts: 0,
              next_retry_at: retryAt,
              expires_at: expAt,
              last_error: item.failureReason ?? 'delivery_failed',
              source: 'delivery_retry',
            })
          }
        }
      }
    } else {
      const nextAttempts = (row.attempts ?? 0) + 1
      if (nextAttempts >= MAX_ATTEMPTS) {
        await supabase.from('whatsapp_pending_deliveries')
          .update({ status: 'failed', attempts: nextAttempts, last_error: send.reason, locked_until: null })
          .eq('id', row.id)
        await pushToDlq(supabase, { ...row, attempts: nextAttempts, last_error: send.reason ?? null }, 'delivery_exhausted')
        console.error('[redelivery_dlq]', JSON.stringify({ id: row.id, phone: maskPhone(row.phone), attempts: nextAttempts, last_error: send.reason }))
        dlqInserted++
      } else {
        const idx = Math.min(nextAttempts, RETRY_BACKOFF_SECS.length - 1)
        await supabase.from('whatsapp_pending_deliveries')
          .update({
            attempts: nextAttempts,
            next_retry_at: new Date(Date.now() + RETRY_BACKOFF_SECS[idx] * 1000).toISOString(),
            last_error: send.reason,
            locked_until: null,
          })
          .eq('id', row.id)
      }
      stillFailing++
    }
  }

  return { picked: rows.length, delivered, expired, rescheduled, still_failing: stillFailing, dlq_inserted: dlqInserted }
}

async function pushToDlq(supabase: any, row: PendingRow, reason: string) {
  try {
    await supabase.from('whatsapp_dlq').insert({
      organization_id: row.organization_id,
      phone: maskPhone(row.phone),
      raw_payload: {
        source: 'redeliver-whatsapp',
        pending_delivery_id: row.id,
        instance: row.instance,
        media_type: row.media_type,
        content: row.content,
        metadata: row.metadata,
        created_at: row.created_at,
      },
      failure_reason: reason,
      failure_stage: 'delivery',
      attempts: row.attempts ?? 0,
    })
  } catch (err) {
    console.error('[redelivery_dlq_insert_failed]', err instanceof Error ? err.message : String(err))
  }
}

/**
 * Recupera mensagens '__processing__' órfãs: o user mandou algo, marcamos como
 * placeholder, e nenhuma resposta assistant chegou em >90s. Manda mensagem
 * de recuperação e marca o placeholder como 'processing_abandoned'.
 */
async function recoverOrphanProcessing(supabase: any) {
  const cutoff = new Date(Date.now() - ORPHAN_PROCESSING_THRESHOLD_MS).toISOString()
  const { data: orphans } = await supabase
    .from('whatsapp_conversations')
    .select('id, phone, organization_id, created_at, metadata')
    .eq('content', '__processing__')
    .eq('role', 'user')
    .lt('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(10)

  let recovered = 0
  let suppressed_recent = 0
  for (const o of (orphans ?? [])) {
    // Olha se já houve resposta assistant posterior — se sim, só marca como resolved
    const { data: laterAssistant } = await supabase
      .from('whatsapp_conversations')
      .select('id')
      .eq('phone', o.phone)
      .eq('role', 'assistant')
      .gt('created_at', o.created_at)
      .limit(1)
      .maybeSingle()

    if (laterAssistant?.id) {
      await supabase.from('whatsapp_conversations')
        .update({ content: '[processed_late]', metadata: { ...(o.metadata ?? {}), recovered: 'late_assistant' } })
        .eq('id', o.id)
      continue
    }

    // Fase 3 — Camada extra: se houve QUALQUER resposta assistant nos últimos
    // 5min pra esse phone (mesmo antes do orphan.created_at, pode ser pipeline
    // recuperado de outro turno), suprime a recovery pra não duplicar.
    const recentCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString()
    const { data: recentAssistant } = await supabase
      .from('whatsapp_conversations')
      .select('id, created_at')
      .eq('phone', o.phone)
      .eq('role', 'assistant')
      .gte('created_at', recentCutoff)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (recentAssistant?.id) {
      console.info('[orphan_recovery_suppressed_recent_assistant]', JSON.stringify({
        orphan_id: o.id,
        phone: o.phone,
        recent_assistant_at: recentAssistant.created_at,
      }))
      await supabase.from('whatsapp_conversations')
        .update({ content: '[processed_recent]', metadata: { ...(o.metadata ?? {}), recovered: 'recent_assistant_5min' } })
        .eq('id', o.id)
      suppressed_recent++
      continue
    }

    // PR-B: pipeline pode estar processando ou ter acabado de processar
    // esse phone via queue-worker. Antes de mandar "canal travou", checa
    // message_queue por jobs do mesmo phone com created_at próximo ao orphan
    // que estejam em processing OU completed com sucesso (sem stale-skip).
    // Se sim, suprime a recovery — o user JÁ recebeu ou está prestes a receber
    // a resposta real, mandar "canal travou" só confunde.
    const orphanCreatedMs = new Date(o.created_at).getTime()
    const queueWindowFrom = new Date(orphanCreatedMs - 10_000).toISOString()
    const queueWindowTo = new Date(orphanCreatedMs + 120_000).toISOString()
    const { data: recentQueueJobs } = await supabase
      .from('message_queue')
      .select('id, status, error_message, completed_at, result')
      .eq('phone', o.phone)
      .gte('created_at', queueWindowFrom)
      .lte('created_at', queueWindowTo)
      .limit(5)
    const pipelineActive = (recentQueueJobs || []).some((j: any) => {
      if (j.status === 'processing') return true
      if (j.status === 'pending') return true
      if (j.status === 'completed') {
        // completed sem ser stale-skip = pipeline respondeu de verdade
        const isStaleSkip = j.error_message === 'skipped_stale_too_old_or_superseded'
        const isCoalesced = j.error_message === 'coalesced_quiet_window'
        if (!isStaleSkip && !isCoalesced) return true
      }
      return false
    })
    if (pipelineActive) {
      console.info('[orphan_recovery_suppressed_pipeline_active]', JSON.stringify({
        orphan_id: o.id,
        phone: o.phone,
        queue_jobs: (recentQueueJobs || []).map((j: any) => ({ id: j.id, status: j.status, error: j.error_message })),
      }))
      await supabase.from('whatsapp_conversations')
        .update({
          content: '[processed_pipeline_active]',
          metadata: { ...(o.metadata ?? {}), recovered: 'pipeline_active_in_queue' },
        })
        .eq('id', o.id)
      suppressed_recent++
      continue
    }


    const instance = (o.metadata?.instance as string) || 'axia-bot-ok'
    const recoveryMsg = '👀 Recebi sua mensagem mas o canal travou um instante. Pode mandar de novo, por favor?'
    const send = await sendText(instance, o.phone, recoveryMsg)
    await supabase.from('whatsapp_conversations')
      .update({
        content: '[processing_abandoned]',
        metadata: { ...(o.metadata ?? {}), recovered: send.ok ? 'recovery_sent' : 'recovery_failed', recovery_error: send.reason ?? null },
      })
      .eq('id', o.id)

    if (send.ok) {
      await supabase.from('whatsapp_conversations').insert({
        phone: o.phone,
        organization_id: o.organization_id,
        role: 'assistant',
        content: recoveryMsg,
        media_type: 'text',
        delivered: true,
        metadata: { action: 'orphan_recovery', source: 'redeliver-whatsapp', contract_version: '2026-04-25-v4-delivery-resilience' },
      })
      recovered++
    }
  }
  return { orphans_checked: (orphans ?? []).length, recovered, suppressed_recent }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

  try {
    const [pendingResult, orphanResult] = await Promise.all([
      processPending(supabase),
      recoverOrphanProcessing(supabase),
    ])
    const result = { ok: true, pending: pendingResult, orphan: orphanResult, ts: new Date().toISOString() }
    console.log('[redeliver-whatsapp]', JSON.stringify(result))
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[redeliver-whatsapp] error:', msg)
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
