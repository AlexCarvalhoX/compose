/**
 * agendaPushQueue.ts — agendamento, reagendamento, cancelamento e regras de
 * disparo dos avisos por push (1h e 20 min antes) para compromissos da Axia.
 *
 * Arquitetura wake-on-demand: os avisos ficam em `agenda_push_queue` e o
 * `queue_watchdog` acorda `agenda-push-worker` apenas quando existe linha
 * vencida (`fire_at <= now()`). Zero cron de relógio novo.
 */

export const AGENDA_PUSH_OFFSETS = [60, 20] as const
export type AgendaPushOffset = (typeof AGENDA_PUSH_OFFSETS)[number]

/** Atraso máximo tolerado antes de descartar como `too_late` (15 min). */
export const AGENDA_PUSH_MAX_LATE_MS = 15 * 60_000
export const AGENDA_PUSH_MAX_ATTEMPTS = 3

export interface AgendaPushSlot {
  event_id: string
  organization_id: string
  user_id: string
  offset_minutes: AgendaPushOffset
  fire_at: string
  dedup_key: string
}

/**
 * Calcula os slots futuros (60 min e 20 min antes de `startAt`), pulando
 * automaticamente qualquer aviso cujo horário já ficou no passado.
 */
export function planAgendaPushSlots(args: {
  eventId: string
  orgId: string
  userId: string
  startAt: Date
  now?: Date
}): AgendaPushSlot[] {
  const nowMs = (args.now ?? new Date()).getTime()
  const startMs = args.startAt.getTime()
  if (!Number.isFinite(startMs)) return []

  const slots: AgendaPushSlot[] = []
  for (const offset of AGENDA_PUSH_OFFSETS) {
    const fireMs = startMs - offset * 60_000
    if (fireMs <= nowMs) continue
    const fireIso = new Date(fireMs).toISOString()
    slots.push({
      event_id: args.eventId,
      organization_id: args.orgId,
      user_id: args.userId,
      offset_minutes: offset,
      fire_at: fireIso,
      dedup_key: `agenda-push:${args.eventId}:${offset}:${fireIso}`,
    })
  }
  return slots
}

export type AgendaPushItemEvaluation =
  | { action: 'send' }
  | { action: 'skip'; status: 'skipped' | 'cancelled'; reason: string }

/**
 * Avalia se um item reservado da `agenda_push_queue` deve disparar agora ou ser
 * descartado/cancelado antes de chamar `send-push`.
 */
export function evaluateAgendaPushItem(args: {
  fireAt: Date
  now: Date
  eventStatus: string | null
}): AgendaPushItemEvaluation {
  if (args.eventStatus !== 'scheduled') {
    return { action: 'skip', status: 'cancelled', reason: 'event_not_scheduled' }
  }
  const lateMs = args.now.getTime() - args.fireAt.getTime()
  if (lateMs > AGENDA_PUSH_MAX_LATE_MS) {
    return { action: 'skip', status: 'skipped', reason: 'too_late' }
  }
  return { action: 'send' }
}

/** Motivos permanentes retornados pelo `send-push` que nunca devem fazer retry. */
export function isPermanentPushSkipReason(reason?: string | null): boolean {
  const r = String(reason ?? '').trim()
  if (!r) return false
  return (
    r === 'no_tokens' ||
    r === 'user_opt_out' ||
    r === 'global_disabled' ||
    r === 'dedup' ||
    r.startsWith('category_disabled')
  )
}

/** Agenda os avisos de 1h e 20 min para um evento recém-criado. */
export async function scheduleAgendaPushes(
  supabase: any,
  args: { eventId: string; orgId: string; userId: string; startAt: Date; now?: Date },
): Promise<number> {
  const slots = planAgendaPushSlots(args)
  if (!slots.length) return 0
  try {
    const { error } = await supabase
      .from('agenda_push_queue')
      .upsert(slots, { onConflict: 'dedup_key', ignoreDuplicates: true })
    if (error) console.warn('[agenda_push_schedule_failed]', error.message)
    return error ? 0 : slots.length
  } catch (err) {
    console.warn('[agenda_push_schedule_error]', String((err as Error)?.message ?? err))
    return 0
  }
}

/** Cancela todos os avisos pendentes de um evento. */
export async function cancelAgendaPushes(supabase: any, eventId: string): Promise<void> {
  try {
    const { error } = await supabase
      .from('agenda_push_queue')
      .update({ status: 'cancelled', locked_until: null, updated_at: new Date().toISOString() })
      .eq('event_id', eventId)
      .eq('status', 'scheduled')
    if (error) console.warn('[agenda_push_cancel_failed]', error.message)
  } catch (err) {
    console.warn('[agenda_push_cancel_error]', String((err as Error)?.message ?? err))
  }
}

/** Reagenda os avisos ao remarcar: cancela os antigos e agenda os novos. */
export async function rescheduleAgendaPushes(
  supabase: any,
  args: { eventId: string; orgId: string; userId: string; startAt: Date; now?: Date },
): Promise<number> {
  await cancelAgendaPushes(supabase, args.eventId)
  return await scheduleAgendaPushes(supabase, args)
}