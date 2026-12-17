/**
 * retry-pending-ai-intents — cron de 1 em 1 minuto.
 *
 * Reprocessa mensagens enfileiradas em `whatsapp_pending_ai_retry` chamando
 * o `process-whatsapp` novamente. Quando a IA voltar e classificar com sucesso,
 * a mensagem é resolvida e o usuário recebe o recibo normal (com prefixo de "tive um soluço").
 *
 * Backoff exponencial pré-calculado em next_retry_at.
 * Expira após 24h (expires_at) → admin alert + mensagem honesta ao usuário.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { nextRetryAt, scheduleImmediateDispatch } from '../_shared/whatsapp/aiRetryQueue.ts'

import { requireCronAuth } from '../_shared/cronAuth.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const PROCESS_WHATSAPP_URL = `${SUPABASE_URL}/functions/v1/process-whatsapp`

async function resolveQueueKeyId(supabase: any, item: PendingItem): Promise<string | null> {
  const fromPayload = (item.payload?.api_key_id || item.payload?.x_queue_key_id || item.payload?.queue_key_id) as string | undefined
  if (fromPayload) return fromPayload
  if (!item.organization_id) return null
  const { data } = await supabase
    .from('api_keys')
    .select('id')
    .eq('organization_id', item.organization_id)
    .eq('is_active', true)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  return data?.id ?? null
}

interface PendingItem {
  id: string
  phone: string
  organization_id: string | null
  original_message: string
  message_type: string
  media_id: string | null
  payload: Record<string, unknown>
  attempts: number
  max_attempts: number
  expires_at: string
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  // Telemetria do gatilho — auditável (event_driven vs cron vs self_reschedule).
  let triggerSource: 'event_driven' | 'cron' | 'self_reschedule' | 'unknown' = 'unknown'
  try {
    const body = await req.clone().json().catch(() => null) as { trigger?: string } | null
    if (body?.trigger === 'event_driven') triggerSource = 'event_driven'
    else if (body?.trigger === 'self_reschedule') triggerSource = 'self_reschedule'
    else triggerSource = 'cron'
  } catch {
    triggerSource = 'cron'
  }
  console.log('[retry_trigger]', JSON.stringify({ source: triggerSource, fired_at: new Date().toISOString() }))

  const startedAt = Date.now()
  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  })

  try {
    // 1. Expira itens vencidos (>24h sem resolução)
    const nowIso = new Date().toISOString()
    const { data: expiredItems } = await supabase
      .from('whatsapp_pending_ai_retry')
      .update({ status: 'expired' })
      .eq('status', 'pending')
      .lt('expires_at', nowIso)
      .select('id, phone')

    if (expiredItems && expiredItems.length > 0) {
      console.warn('[ai_retry_expired]', JSON.stringify({
        count: expiredItems.length,
        phones: expiredItems.map((i: any) => i.phone.slice(-4)),
      }))
    }

    // 2. Pega até 20 itens prontos pra retry
    const { data: items, error: fetchError } = await supabase
      .from('whatsapp_pending_ai_retry')
      .select('id, phone, organization_id, original_message, message_type, media_id, payload, attempts, max_attempts, expires_at')
      .eq('status', 'pending')
      .lte('next_retry_at', nowIso)
      .order('next_retry_at', { ascending: true })
      .limit(20)

    if (fetchError) {
      console.error('[ai_retry_cron_error]', fetchError.message)
      return new Response(JSON.stringify({ ok: false, error: fetchError.message }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (!items || items.length === 0) {
      return new Response(JSON.stringify({ ok: true, processed: 0, expired: expiredItems?.length ?? 0 }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    console.log('[ai_retry_cron_run]', JSON.stringify({ to_process: items.length, expired: expiredItems?.length ?? 0 }))

    let resolved = 0
    let failedAgain = 0

    for (const item of items as PendingItem[]) {
      try {
        // ── Suppression: já houve resposta do assistant ≤5min p/ esse telefone?
        // Quando a falha original era bug do parser (ex.: "Could not extract
        // phone number") e o deploy corrige, todos os retries antigos disparam
        // de uma vez — cada um cria nova review session e manda mensagem
        // duplicada. Aborta cedo aqui se já respondemos. Fail-open: erro de DB
        // segue o fluxo antigo.
        try {
          const { hasRecentFinalAssistantReply } = await import('../_shared/whatsapp/aiFailureCoordinator.ts')
          const recent = await hasRecentFinalAssistantReply(supabase, item.phone, 300)
          if (recent) {
            await supabase
              .from('whatsapp_pending_ai_retry')
              .update({
                status: 'resolved',
                resolved_at: new Date().toISOString(),
                last_error: 'suppressed_recent_assistant_reply',
              })
              .eq('id', item.id)
            console.log('[ai_retry_suppressed_recent_assistant]', JSON.stringify({
              id: item.id,
              phone_tail: item.phone.slice(-4),
              attempts: item.attempts,
            }))
            resolved++
            continue
          }
        } catch (_e) { /* fail-open — segue o retry normalmente */ }

        // Marca como em processamento (otimista) e incrementa attempts
        await supabase
          .from('whatsapp_pending_ai_retry')
          .update({ attempts: item.attempts + 1 })
          .eq('id', item.id)


        const queueKeyId = await resolveQueueKeyId(supabase, item)
        if (!queueKeyId) {
          await supabase
            .from('whatsapp_pending_ai_retry')
            .update({
              next_retry_at: nextRetryAt(item.attempts + 1).toISOString(),
              last_error: 'missing_queue_key_id_for_internal_retry',
            })
            .eq('id', item.id)
          failedAgain++
          continue
        }

        // Chama process-whatsapp com a mensagem original + flag de retry.
        // Importante: process-whatsapp exige x-api-key. Para chamadas internas,
        // usa o mesmo bypass auditável do queue-worker.
        const resp = await fetch(PROCESS_WHATSAPP_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': '__queue_bypass__',
            'x-queue-mode': 'true',
            'x-queue-key-id': queueKeyId,
            'Authorization': `Bearer ${SERVICE_ROLE_KEY}`,
            'x-ai-retry-attempt': String(item.attempts + 1),
          },
          body: JSON.stringify({
            phone: item.phone,
            organization_id: item.organization_id,
            text: item.original_message,
            message_type: item.message_type,
            media_id: item.media_id,
            ...item.payload,
            __ai_retry: true, // marcador para o pipeline saber que é retry
          }),
        })

        const respBody = await resp.text().catch(() => '')

        if (resp.ok) {
          // Sucesso — marca como resolved
          await supabase
            .from('whatsapp_pending_ai_retry')
            .update({ status: 'resolved', resolved_at: new Date().toISOString() })
            .eq('id', item.id)
          console.log('[ai_retry_resolved]', JSON.stringify({
            id: item.id,
            phone: item.phone.slice(-4),
            attempts: item.attempts + 1,
          }))
          resolved++
        } else {
          // Falhou de novo — reagenda ou expira se atingiu max_attempts
          if (item.attempts + 1 >= item.max_attempts) {
            await supabase
              .from('whatsapp_pending_ai_retry')
              .update({ status: 'expired', last_error: `max_attempts: ${respBody.slice(0, 200)}` })
              .eq('id', item.id)
            console.warn('[ai_retry_max_attempts]', JSON.stringify({ id: item.id, phone: item.phone.slice(-4) }))
          } else {
            await supabase
              .from('whatsapp_pending_ai_retry')
              .update({
                next_retry_at: nextRetryAt(item.attempts + 1).toISOString(),
                last_error: respBody.slice(0, 200) || `http_${resp.status}`,
              })
              .eq('id', item.id)
          }
          failedAgain++
        }
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e)
        await supabase
          .from('whatsapp_pending_ai_retry')
          .update({
            next_retry_at: nextRetryAt(item.attempts + 1).toISOString(),
            last_error: errMsg.slice(0, 200),
          })
          .eq('id', item.id)
        console.error('[ai_retry_item_error]', JSON.stringify({ id: item.id, error: errMsg }))
        failedAgain++
      }
    }

    // Auto-reagendamento: se alguma linha foi reagendada para o futuro próximo
    // (≤15min), dispara um invoke event-driven exatamente na hora. Cadeia
    // 30s→2min→10min se sustenta sem precisar do cron de safety net.
    try {
      const inFifteenMin = new Date(Date.now() + 15 * 60_000).toISOString()
      const { data: nextItems } = await supabase
        .from('whatsapp_pending_ai_retry')
        .select('id, phone, next_retry_at')
        .eq('status', 'pending')
        .gt('next_retry_at', new Date().toISOString())
        .lte('next_retry_at', inFifteenMin)
        .order('next_retry_at', { ascending: true })
        .limit(1)
      const head = nextItems?.[0]
      if (head) {
        scheduleImmediateDispatch(
          supabase,
          new Date(head.next_retry_at as string),
          head.id as string,
          head.phone as string,
        )
        console.log('[retry_trigger]', JSON.stringify({
          source: 'self_reschedule_armed',
          queue_id: head.id,
          fires_at: head.next_retry_at,
        }))
      }
    } catch (e) {
      console.warn('[retry_self_reschedule_error]', e instanceof Error ? e.message : String(e))
    }

    return new Response(JSON.stringify({
      ok: true,
      trigger: triggerSource,
      processed: items.length,
      resolved,
      failed_again: failedAgain,
      expired: expiredItems?.length ?? 0,
      duration_ms: Date.now() - startedAt,
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e)
    console.error('[ai_retry_cron_fatal]', errMsg)
    return new Response(JSON.stringify({ ok: false, error: errMsg }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
