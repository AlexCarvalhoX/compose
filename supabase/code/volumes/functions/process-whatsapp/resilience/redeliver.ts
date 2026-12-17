/**
 * Helpers para a fila de re-delivery.
 *
 * Quando sendTextMessage falha (Evolution API down), persistimos a mensagem
 * em `whatsapp_pending_deliveries` com next_retry_at = now()+30s.
 * O cron `redeliver-whatsapp` reprocessa a cada 1min, com backoff exponencial.
 * TTL de 1h: depois disso a entry expira e nunca é entregue (vira DLQ).
 */

export interface PendingDeliveryInput {
  phone: string
  organization_id?: string | null
  instance?: string | null
  content: string
  media_type?: string
  metadata?: Record<string, unknown>
  last_error: string
  source?: 'delivery_retry' | 'orphan_processing'
}

const RETRY_BACKOFF_SECS = [30, 90, 300, 900] // 30s, 1.5min, 5min, 15min

export async function persistPendingDelivery(
  supabase: any,
  input: PendingDeliveryInput,
): Promise<void> {
  try {
    await supabase.from('whatsapp_pending_deliveries').insert({
      phone: input.phone,
      organization_id: input.organization_id ?? null,
      instance: input.instance ?? null,
      content: input.content,
      media_type: input.media_type ?? 'text',
      metadata: input.metadata ?? {},
      last_error: input.last_error.slice(0, 500),
      source: input.source ?? 'delivery_retry',
      next_retry_at: new Date(Date.now() + RETRY_BACKOFF_SECS[0] * 1000).toISOString(),
    })
    console.warn('[pending_delivery_queued]', JSON.stringify({
      phone: input.phone,
      reason: input.last_error.slice(0, 100),
      source: input.source ?? 'delivery_retry',
    }))
  } catch (e) {
    // Falha aqui = última linha de defesa caiu. Log alto pra alertar.
    console.error('[pending_delivery_persist_failed]', e instanceof Error ? e.message : e)
  }
}

export function nextBackoffDate(attempts: number): Date {
  const idx = Math.min(attempts, RETRY_BACKOFF_SECS.length - 1)
  return new Date(Date.now() + RETRY_BACKOFF_SECS[idx] * 1000)
}
