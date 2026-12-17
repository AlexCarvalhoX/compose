export type QueueStaleDecision = {
  skip: boolean
  reason:
    | 'scheduled_batch_follow_up_within_grace'
    | 'stale_too_old_or_superseded'
    | 'confirmation_grace_active'
    | 'large_batch_grace_active'
    | 'media_identity_required'
    | null
}

type QueueLikeJob = {
  created_at?: string | null
  raw_payload?: Record<string, unknown> | null
  message_type?: string | null
}

// ─── PR-A: detecta texto curto de confirmação ─────────────────────────────
// Quando o pipeline pediu "sim/não" e o user responde "sim", a fila não pode
// descartar essa mensagem como stale só porque é curta e tem algo mais novo
// logo depois — ela É a resposta da pergunta.
const CONFIRMATION_TOKENS = new Set([
  'sim', 's', 'yes', 'y', 'ok', 'okay', 'beleza', 'blz', 'positivo',
  'confirma', 'confirmo', 'confirmar', 'confirmado', 'pode', 'manda',
  'vai', 'segue', 'segura', 'isso', 'certo', 'correto',
  'não', 'nao', 'n', 'no', 'negativo', 'cancela', 'cancelar', 'para',
])

export function isConfirmationToken(rawText: string | null | undefined): boolean {
  const t = (rawText || '').trim().toLowerCase().replace(/[.!?]+$/g, '').trim()
  if (!t) return false
  if (t.length > 24) return false
  if (CONFIRMATION_TOKENS.has(t)) return true
  const firstWord = t.split(/\s+/)[0]
  return CONFIRMATION_TOKENS.has(firstWord)
}

function extractJobText(job: QueueLikeJob): string {
  const rawPayload = job.raw_payload as any
  const conv = rawPayload?.data?.message?.conversation
  const ext = rawPayload?.data?.message?.extendedTextMessage?.text
  return typeof conv === 'string' && conv.length > 0
    ? conv
    : (typeof ext === 'string' ? ext : '')
}

function isLargeBatchText(job: QueueLikeJob): boolean {
  if ((job.message_type || 'text') !== 'text') return false
  const t = extractJobText(job)
  if (!t) return false
  if (t.length >= 300) return true
  const lines = t.split(/\r?\n/).filter((l) => l.trim().length > 0)
  return lines.length >= 5
}

export function shouldSkipQueueJobAsStale(args: {
  job: QueueLikeJob
  latestForPhone?: string | null
  nowMs: number
  staleThresholdMs: number
  absoluteStaleMs: number
  batchFollowUpGraceMs?: number
  // PR-A: chamador informa se há contexto de confirmação ativo para o phone.
  // Quando true + texto curto típico de confirmação, isenta de stale.
  hasPendingConfirmation?: boolean
  // PR-C: deadline estendido para batches grandes / mídia.
  largeBatchGraceMs?: number
}): QueueStaleDecision {
  const createdAt = args.job.created_at ? new Date(args.job.created_at).getTime() : Number.NaN
  const latestAt = args.latestForPhone ? new Date(args.latestForPhone).getTime() : Number.NaN
  const ageMs = Number.isNaN(createdAt) ? Number.POSITIVE_INFINITY : args.nowMs - createdAt
  const hasNewer = !Number.isNaN(latestAt) && !Number.isNaN(createdAt) && latestAt > createdAt

  const rawPayload = args.job.raw_payload && typeof args.job.raw_payload === 'object'
    ? args.job.raw_payload
    : null
  const isBatchFollowUp = (rawPayload as any)?.internal_trigger === 'batch_follow_up'
  const followUpKind = (rawPayload as any)?.follow_up_kind
  const triggerAtRaw = typeof (rawPayload as any)?.trigger_at === 'string'
    ? (rawPayload as any).trigger_at
    : null
  const triggerAtMs = triggerAtRaw ? new Date(triggerAtRaw).getTime() : Number.NaN
  const graceMs = args.batchFollowUpGraceMs ?? 60_000

  if (isBatchFollowUp && (followUpKind === 'notice' || followUpKind === 'auto_confirm') && !Number.isNaN(triggerAtMs) && args.nowMs <= triggerAtMs + graceMs) {
    return { skip: false, reason: 'scheduled_batch_follow_up_within_grace' }
  }

  // PR-A: confirmação curta + contexto pendente → janela 180s, ignora hasNewer.
  const CONFIRMATION_GRACE_MS = 180_000
  if (
    args.hasPendingConfirmation === true &&
    isConfirmationToken(extractJobText(args.job)) &&
    ageMs <= CONFIRMATION_GRACE_MS
  ) {
    return { skip: false, reason: 'confirmation_grace_active' }
  }

  // Mídia é identidade-forte: áudio/imagem distintos não podem virar stale só
  // porque outro job do mesmo telefone respondeu. O worker fará rescue/turn-lock;
  // dedup real acontece por message_id/media_url, nunca por idade/resposta alheia.
  const isMedia = args.job.message_type === 'audio' || args.job.message_type === 'image'
  if (isMedia) {
    return { skip: false, reason: 'media_identity_required' }
  }

  // PR-C: batch grande → janela 180s desde que mensagem mais nova
  // não esteja MUITO à frente (>30s).
  const LARGE_BATCH_GRACE_MS = args.largeBatchGraceMs ?? 180_000
  if (isLargeBatchText(args.job) && ageMs <= LARGE_BATCH_GRACE_MS) {
    const newerByMs = !Number.isNaN(latestAt) && !Number.isNaN(createdAt) ? latestAt - createdAt : 0
    if (newerByMs < 30_000) {
      return { skip: false, reason: 'large_batch_grace_active' }
    }
  }

  const tooOldAbsolute = ageMs > args.absoluteStaleMs
  const supersededAndOld = ageMs > args.staleThresholdMs && hasNewer

  if (tooOldAbsolute || supersededAndOld) {
    return { skip: true, reason: 'stale_too_old_or_superseded' }
  }

  return { skip: false, reason: null }
}
