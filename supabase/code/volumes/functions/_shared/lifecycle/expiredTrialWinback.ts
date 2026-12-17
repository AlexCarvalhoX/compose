/**
 * Regras puras da onda de reengajamento para espaços cujo teste já encerrou
 * (`expired_trial_winback`).
 *
 * - Fila 1 (com lançamentos reais, `entriesCount > 0`) sai toda antes da Fila 2.
 * - Fila 2 (`entriesCount === 0`) só começa quando não há mais pendentes na Fila 1.
 * - Cap diário entre 15 e 20 (padrão 18), escalonado entre 09h e 18h BRT.
 * - Chave idempotente única por organização (`winback-v1:<orgId>`).
 */

export const WINBACK_DAILY_CAP = 18
export const WINBACK_START_HOUR_BRT = 9
export const WINBACK_END_HOUR_BRT = 18
export const WINBACK_STEP_MINUTES = 30
export const WINBACK_SETTING_KEY = 'expired_trial_winback_enabled'

const BRT_OFFSET_MS = 3 * 3600_000
const MINUTE_MS = 60_000

export type WinbackQueue = 'fila_1_com_historico' | 'fila_2_sem_historico'

export interface WinbackCandidate {
  userId: string
  organizationId: string
  entriesCount: number
  createdAt: string
  payload: Record<string, unknown>
}

export interface ScheduledWinbackCandidate<T extends WinbackCandidate = WinbackCandidate> {
  candidate: T
  queue: WinbackQueue
  scheduledFor: string
}

/** Chave de idempotência única por organização para esta onda. */
export function winbackPeriodKey(organizationId: string): string {
  return `winback-v1:${organizationId}`
}

/** Lê a flag `expired_trial_winback_enabled` de `app_settings` (fail-closed: default false). */
export function isWinbackFlagEnabled(raw: unknown): boolean {
  if (raw === true) return true
  if (typeof raw === 'string') return raw.trim().toLowerCase() === 'true'
  if (raw && typeof raw === 'object' && 'enabled' in (raw as Record<string, unknown>)) {
    return (raw as Record<string, unknown>).enabled === true
  }
  return false
}

/**
 * Calcula os slots BRT [09:00, 18:00) do dia de `now`.
 * Se `now` já passou das 09:00 BRT, começa em `now + 2min` respeitando o teto das 18:00 BRT.
 */
function buildDailyWindowSlots(now: Date, count: number): string[] {
  const brtNow = new Date(now.getTime() - BRT_OFFSET_MS)
  const y = brtNow.getUTCFullYear()
  const m = brtNow.getUTCMonth()
  const d = brtNow.getUTCDate()

  // 09:00 BRT = 12:00 UTC; 18:00 BRT = 21:00 UTC
  const windowStartUtc = Date.UTC(y, m, d, WINBACK_START_HOUR_BRT + 3, 0, 0, 0)
  const windowEndUtc = Date.UTC(y, m, d, WINBACK_END_HOUR_BRT + 3, 0, 0, 0)
  const firstSlotUtc = Math.max(windowStartUtc, now.getTime() + 2 * MINUTE_MS)

  const slots: string[] = []
  for (let i = 0; i < count; i++) {
    const slotMs = firstSlotUtc + i * WINBACK_STEP_MINUTES * MINUTE_MS
    if (slotMs >= windowEndUtc) break
    slots.push(new Date(slotMs).toISOString())
  }
  return slots
}

/**
 * Seleciona o lote diário respeitando:
 *  1. Fila 1 (com lançamentos) primeiro, ordenada por mais lançamentos e depois mais recente.
 *  2. Fila 2 (sem lançamentos) só entra quando não resta ninguém na Fila 1.
 *  3. Máximo `cap` por dia e somente dentro da janela 09h–18h BRT.
 */
export function selectExpiredTrialWinbackBatch<T extends WinbackCandidate>(
  candidates: T[],
  now: Date = new Date(),
  cap: number = WINBACK_DAILY_CAP,
): Array<ScheduledWinbackCandidate<T>> {
  if (!candidates.length || cap <= 0) return []

  const byCreatedDesc = (a: T, b: T) =>
    new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()

  const fila1 = candidates
    .filter((c) => c.entriesCount > 0)
    .sort((a, b) => (b.entriesCount - a.entriesCount) || byCreatedDesc(a, b))

  const fila2 = candidates
    .filter((c) => c.entriesCount <= 0)
    .sort(byCreatedDesc)

  const queue: WinbackQueue = fila1.length > 0 ? 'fila_1_com_historico' : 'fila_2_sem_historico'
  const pool = fila1.length > 0 ? fila1 : fila2
  const picked = pool.slice(0, cap)
  const slots = buildDailyWindowSlots(now, picked.length)

  return slots.map((scheduledFor, idx) => ({
    candidate: picked[idx],
    queue,
    scheduledFor,
  }))
}