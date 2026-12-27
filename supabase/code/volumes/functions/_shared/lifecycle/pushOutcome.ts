/**
 * Classifica o retorno HTTP 200 de `send-push` para o `lifecycle-orchestrator`.
 *
 * `send-push` sempre responde HTTP 200 mesmo quando pula o envio (`{ ok: false, reason: 'no_tokens' }`).
 * Sem esta classificação, o orquestrador tratava o objeto `{ ok: false }` como verdade (`sent`)
 * e cancelava os canais-irmãos de fallback (`whatsapp`/`email`) com `sibling_already_delivered`.
 */

export interface PushDispatchOutcome {
  status: 'sent' | 'skipped_optout' | 'skipped_dedupe' | 'failed'
  decision: 'sent' | 'skipped_optout' | 'skipped_dedupe' | 'failed'
  gate: 'delivery' | 'opt_out'
  reason?: string
}

export function classifyPushDispatchResult(
  res: { ok?: boolean; reason?: string } | null | undefined,
): PushDispatchOutcome {
  if (res && res.ok === true) {
    return { status: 'sent', decision: 'sent', gate: 'delivery' }
  }
  if (!res) {
    return { status: 'failed', decision: 'failed', gate: 'delivery', reason: 'push_send_failed' }
  }

  const rawReason = String(res.reason || '').trim()
  if (
    rawReason === 'user_opt_out' ||
    rawReason === 'global_disabled' ||
    rawReason.startsWith('category_disabled:')
  ) {
    return {
      status: 'skipped_optout',
      decision: 'skipped_optout',
      gate: 'opt_out',
      reason: `push_${rawReason}`,
    }
  }

  if (
    rawReason === 'no_tokens' ||
    rawReason === 'quiet_hours' ||
    rawReason === 'dedup' ||
    rawReason === 'daily_cap' ||
    rawReason === 'weekly_cap' ||
    rawReason.endsWith('_cap')
  ) {
    return {
      status: 'skipped_dedupe',
      decision: 'skipped_dedupe',
      gate: 'delivery',
      reason: `push_${rawReason}`,
    }
  }

  return {
    status: 'failed',
    decision: 'failed',
    gate: 'delivery',
    reason: rawReason ? `push_${rawReason}` : 'push_send_failed',
  }
}
