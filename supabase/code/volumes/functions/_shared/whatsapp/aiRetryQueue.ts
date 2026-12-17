/**
 * Fix 50 — Fila de retry quando o Gemini realmente falhar (timeout/5xx persistente).
 *
 * NÃO é fallback determinístico. NÃO adivinha intent. Só guarda a mensagem original
 * pra reprocessar quando o Gemini voltar. Backoff exponencial: 30s → 2min → 10min → 1h → 4h → 12h.
 * Expira em 24h.
 *
 * Diferença vs `whatsapp_pending_retry`:
 * - whatsapp_pending_retry: retry inline 3s no canonical-router (Fix 46) — eventos curtos.
 * - whatsapp_pending_ai_retry (este): retry assíncrono via cron, pra quando IA tá fora.
 */

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'

export interface EnqueueAiRetryInput {
  supabase: SupabaseClient
  phone: string
  organization_id: string | null
  original_message: string
  message_type?: 'text' | 'audio' | 'image' | 'document'
  media_id?: string | null
  payload?: Record<string, unknown>
  last_error: string
}

const BACKOFF_MINUTES = [0.5, 2, 10, 60, 240, 720] // 30s, 2min, 10min, 1h, 4h, 12h

/**
 * Calcula o próximo retry com base no número de tentativas.
 * attempts=0 (primeira inserção) → 30s a partir de agora.
 */
export function nextRetryAt(attempts: number): Date {
  const minutes = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)]
  return new Date(Date.now() + minutes * 60_000)
}

/**
 * Enfileira mensagem pra reprocessamento quando IA falhar de verdade.
 * Idempotente por (phone, original_message) na janela de 5min — evita duplicação
 * se o mesmo evento for entregue múltiplas vezes pelo gateway WhatsApp.
 */
export async function enqueueAiRetry(input: EnqueueAiRetryInput): Promise<{ ok: boolean; id?: string; deduped?: boolean; error?: string }> {
  try {
    // Dedup curto: já enfileirou esta mesma mensagem pro mesmo telefone nos últimos 5min?
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString()
    const { data: existing } = await input.supabase
      .from('whatsapp_pending_ai_retry')
      .select('id')
      .eq('phone', input.phone)
      .eq('original_message', input.original_message)
      .eq('status', 'pending')
      .gte('created_at', fiveMinAgo)
      .limit(1)
      .maybeSingle()

    if (existing?.id) {
      console.log('[ai_retry_queued]', JSON.stringify({ deduped: true, id: existing.id, phone: input.phone.slice(-4) }))
      return { ok: true, id: existing.id, deduped: true }
    }

    const firstRetryAt = nextRetryAt(0)
    const { data, error } = await input.supabase
      .from('whatsapp_pending_ai_retry')
      .insert({
        phone: input.phone,
        organization_id: input.organization_id,
        original_message: input.original_message,
        message_type: input.message_type ?? 'text',
        media_id: input.media_id ?? null,
        payload: input.payload ?? {},
        attempts: 0,
        next_retry_at: firstRetryAt.toISOString(),
        last_error: input.last_error.slice(0, 500),
        status: 'pending',
      })
      .select('id')
      .single()

    if (error) {
      console.error('[ai_retry_queued]', JSON.stringify({ ok: false, error: error.message }))
      return { ok: false, error: error.message }
    }

    console.log('[ai_retry_queued]', JSON.stringify({
      ok: true,
      id: data.id,
      phone: input.phone.slice(-4),
      message_type: input.message_type ?? 'text',
      reason: input.last_error.slice(0, 80),
    }))

    // Event-driven dispatch — não esperamos o cron pra rodar.
    // Agendamos um invoke do retry-pending-ai-intents exatamente quando o
    // backoff vencer (firstRetryAt + 2s de folga). Cron vira só safety net.
    scheduleImmediateDispatch(input.supabase, firstRetryAt, data.id, input.phone)

    return { ok: true, id: data.id }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[ai_retry_queued]', JSON.stringify({ ok: false, error: msg }))
    return { ok: false, error: msg }
  }
}

/**
 * Agenda um invoke único do `retry-pending-ai-intents` no momento em que o
 * próximo retry vence. Usa `EdgeRuntime.waitUntil` pra manter o timer vivo
 * mesmo depois do request HTTP retornar. Falhas aqui são silenciosas — o cron
 * de safety net (a cada 30min) captura linhas que escaparem.
 */
export function scheduleImmediateDispatch(
  supabase: SupabaseClient,
  fireAt: Date,
  queueId: string,
  phone: string,
): void {
  const delayMs = Math.max(2_000, fireAt.getTime() - Date.now() + 2_000)
  // Cap em 15min — timers muito longos são entregues ao cron de safety net.
  if (delayMs > 15 * 60_000) {
    console.log('[retry_trigger]', JSON.stringify({
      source: 'event_driven_skipped_long_delay',
      queue_id: queueId,
      delay_ms: delayMs,
    }))
    return
  }

  const dispatch = new Promise<void>((resolve) => {
    setTimeout(async () => {
      try {
        const { error } = await supabase.functions.invoke('retry-pending-ai-intents', {
          body: { trigger: 'event_driven', queue_id: queueId },
        })
        console.log('[retry_trigger]', JSON.stringify({
          source: 'event_driven',
          queue_id: queueId,
          phone: phone.slice(-4),
          ok: !error,
          error: error?.message,
        }))
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        console.warn('[retry_trigger]', JSON.stringify({
          source: 'event_driven',
          queue_id: queueId,
          ok: false,
          error: msg,
        }))
      }
      resolve()
    }, delayMs)
  })

  try {
    const er = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime
    er?.waitUntil?.(dispatch)
  } catch {
    // EdgeRuntime indisponível (testes locais) — promessa segue mesmo sem keep-alive.
  }
}

/**
 * Heurística: a falha do intent justifica enfileiramento?
 * Sim quando IA realmente falhou (timeout/5xx/circuit aberto).
 * NÃO quando foi só low_confidence ou clarification legítima — esses casos
 * o Render lida normalmente.
 */
export function shouldEnqueueAiRetry(intentSource: string, intentError: string | undefined, dominantReason: string | undefined): boolean {
  if (intentSource !== 'failed' && intentSource !== 'deterministic_fallback') return false
  const reason = (dominantReason ?? intentError ?? '').toLowerCase()
  return (
    reason.includes('timeout') ||
    reason.includes('5xx') ||
    reason.includes('429') ||
    reason.includes('circuit_open') ||
    reason.includes('gateway_') ||
    reason.includes('all_paths_failed')
  )
}
