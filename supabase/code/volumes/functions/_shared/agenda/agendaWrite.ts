/**
 * Move I.43 — compromisso pela Axia. A IA decide O QUE (criar, remarcar,
 * cancelar; título; horário local). O código confere fatos: data válida e
 * futura, dono e espaço do compromisso, e só diz "agendei no Google" quando o
 * Google devolve o id do evento. Banco da Axia é a fonte da verdade.
 */
import { localToInstant, safeTimeZone, spokenWhen, willAppearInMorningSummary } from './agendaTime.ts'
import { agendaReminderMinutes, loadGoogleToken, type AgendaKind } from './googleAgenda.ts'
import { syncOneToGoogle, SYNC_ROW_COLUMNS } from './googleSync.ts'
import { cancelAgendaPushes, rescheduleAgendaPushes, scheduleAgendaPushes } from './agendaPushQueue.ts'

export type AgendaOp = 'create' | 'reschedule' | 'cancel'

export interface AgendaRequest {
  op: AgendaOp
  kind: AgendaKind
  title?: string
  start_local?: string
  duration_minutes?: number
  /** Índice de <AGENDA_PROXIMA> para remarcar/cancelar. */
  target?: number
  user_quote: string
  /** Recorte literal da fala com a hora. Conferido no resolver. */
  time_quote?: string
}

export interface AgendaUpcoming {
  index: number
  id: string
  title: string
  start_at: string
  kind: AgendaKind
}

export interface AgendaContext {
  time_zone: string
  allowed: boolean
  google_connected: boolean
  /** Verdadeiro quando o usuário tem token de push ativo e não desligou lembretes. */
  push_ready?: boolean
  upcoming: AgendaUpcoming[]
  /** Relógio congelado (bancada). Ausente = agora real. */
  now_iso?: string
}

export type AgendaOutcome =
  | {
      kind: 'done'
      op: AgendaOp
      title: string
      when: string
      agenda: AgendaKind
      google: 'synced' | 'not_connected' | 'not_allowed' | 'failed'
      push_ready?: boolean
      morning_summary?: boolean
    }
  | { kind: 'rejected'; reason: 'invalid_time' | 'past_time' | 'missing_title' | 'target_not_found' }
  | { kind: 'failed' }

const AGENDA_TYPES: Record<AgendaKind, string> = { meeting: 'meeting', reminder: 'custom' }

export async function loadAgendaContext(supabase: any, orgId: string, userId: string): Promise<AgendaContext> {
  const [{ data: profile }, { data: prefs }, token, { data: rows }, { data: pushTokens }, { data: lifePrefs }] = await Promise.all([
    supabase.from('profiles').select('time_zone').eq('user_id', userId).maybeSingle(),
    supabase.from('gcal_sync_preferences').select('allow_agenda').eq('organization_id', orgId).eq('user_id', userId).maybeSingle(),
    loadGoogleToken(supabase, orgId, userId),
    supabase.from('calendar_events')
      .select('id, title, start_at, event_type')
      .eq('organization_id', orgId).eq('user_id', userId)
      .eq('source', 'axia').eq('status', 'scheduled')
      .gte('start_at', new Date().toISOString())
      .order('start_at', { ascending: true })
      .limit(10),
    supabase.from('device_tokens')
      .select('id')
      .eq('user_id', userId)
      .is('revoked_at', null)
      .limit(1),
    supabase.from('lifecycle_preferences')
      .select('push_enabled, push_reminders')
      .eq('user_id', userId)
      .maybeSingle(),
  ])
  const hasToken = Array.isArray(pushTokens) && pushTokens.length > 0
  const pushAllowed = lifePrefs?.push_enabled !== false && lifePrefs?.push_reminders !== false
  return {
    time_zone: safeTimeZone(profile?.time_zone),
    allowed: prefs?.allow_agenda === true,
    google_connected: !!token,
    push_ready: hasToken && pushAllowed,
    upcoming: (rows ?? []).map((r: any, i: number) => ({
      index: i + 1,
      id: String(r.id),
      title: String(r.title ?? ''),
      start_at: String(r.start_at),
      kind: r.event_type === 'meeting' ? 'meeting' : 'reminder',
    })),
  }
}

export function sanitizeAgendaRequests(raw: unknown): AgendaRequest[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((r: any) => {
    const op = ['create', 'reschedule', 'cancel'].includes(r?.op) ? r.op as AgendaOp : null
    if (!op) return []
    const kind: AgendaKind = r?.kind === 'meeting' ? 'meeting' : 'reminder'
    const duration = Number(r?.duration_minutes)
    const target = Number(r?.target)
    return [{
      op,
      kind,
      title: r?.title ? String(r.title).trim().slice(0, 140) : undefined,
      start_local: r?.start_local ? String(r.start_local).trim().slice(0, 16) : undefined,
      duration_minutes: Number.isFinite(duration) && duration >= 5 && duration <= 720 ? Math.round(duration) : undefined,
      target: Number.isFinite(target) && target >= 1 ? Math.floor(target) : undefined,
      user_quote: String(r?.user_quote ?? '').slice(0, 200),
      time_quote: r?.time_quote ? String(r.time_quote).slice(0, 120) : undefined,
    }]
  }).slice(0, 5)
}

export async function applyAgendaRequest(args: {
  supabase: any
  orgId: string
  userId: string
  ctx: AgendaContext
  request: AgendaRequest
  now?: Date
}): Promise<AgendaOutcome> {
  const { supabase, orgId, userId, ctx, request } = args
  const now = args.now ?? new Date()
  const tz = ctx.time_zone

  const target = request.op === 'create' ? null : ctx.upcoming.find((u) => u.index === request.target) ?? null
  if (request.op !== 'create' && !target) return { kind: 'rejected', reason: 'target_not_found' }

  let start: Date | null = null
  if (request.op !== 'cancel') {
    if (!request.start_local) return { kind: 'rejected', reason: 'invalid_time' }
    start = localToInstant(request.start_local, tz)
    if (!start) return { kind: 'rejected', reason: 'invalid_time' }
    if (start.getTime() < now.getTime() - 60_000) return { kind: 'rejected', reason: 'past_time' }
  }
  const kind: AgendaKind = target?.kind ?? request.kind
  const title = (request.title?.trim() || target?.title || '').trim()
  if (request.op === 'create' && !title) return { kind: 'rejected', reason: 'missing_title' }
  const duration = request.duration_minutes ?? (kind === 'meeting' ? 60 : 15)

  const token = ctx.allowed ? await loadGoogleToken(supabase, orgId, userId) : null
  const notSynced: 'not_connected' | 'not_allowed' = !ctx.allowed ? 'not_allowed' : 'not_connected'
  const sync = async (id: string): Promise<'synced' | 'not_connected' | 'not_allowed' | 'failed'> => {
    if (!token) return notSynced
    const { data: row } = await supabase.from('calendar_events').select(SYNC_ROW_COLUMNS).eq('id', id).maybeSingle()
    if (!row) return 'failed'
    return await syncOneToGoogle(supabase, row, { token })
  }

  try {
    const pushReady = ctx.push_ready === true
    if (request.op === 'create') {
      const end = new Date(start!.getTime() + duration * 60_000)
      const { data: row, error } = await supabase.from('calendar_events').insert({
        organization_id: orgId, user_id: userId, title, start_at: start!.toISOString(), end_at: end.toISOString(),
        all_day: false, event_type: AGENDA_TYPES[kind], source: 'axia', status: 'scheduled',
        reminder_minutes: agendaReminderMinutes(kind), time_zone: tz,
        google_sync_pending: token ? 'create' : null,
      }).select('id').single()
      if (error || !row) return { kind: 'failed' }
      await scheduleAgendaPushes(supabase, { eventId: row.id, orgId, userId, startAt: start!, now })
      const google = await sync(row.id)
      return {
        kind: 'done',
        op: 'create',
        title,
        when: spokenWhen(start!, tz, now),
        agenda: kind,
        google,
        push_ready: pushReady,
        morning_summary: willAppearInMorningSummary(start!, tz, now),
      }
    }

    const { data: current } = await supabase.from('calendar_events')
      .select('id, google_event_id, start_at, end_at')
      .eq('id', target!.id).eq('organization_id', orgId).eq('user_id', userId).maybeSingle()
    if (!current) return { kind: 'rejected', reason: 'target_not_found' }

    if (request.op === 'cancel') {
      const needsGoogle = !!(token && current.google_event_id)
      const { data: updated, error } = await supabase.from('calendar_events')
        .update({ status: 'cancelled', google_sync_pending: needsGoogle ? 'delete' : null, google_sync_attempts: 0 })
        .eq('id', current.id).select('id')
      if (error || !updated?.length) return { kind: 'failed' }
      await cancelAgendaPushes(supabase, current.id)
      const google = needsGoogle ? await sync(current.id) : notSynced
      return { kind: 'done', op: 'cancel', title, when: spokenWhen(new Date(current.start_at), tz, now), agenda: kind, google, push_ready: pushReady }
    }

    const prevDuration = current.end_at ? new Date(current.end_at).getTime() - new Date(current.start_at).getTime() : duration * 60_000
    const end = new Date(start!.getTime() + (request.duration_minutes ? duration * 60_000 : prevDuration))
    const { data: updated, error } = await supabase.from('calendar_events')
      .update({
        start_at: start!.toISOString(), end_at: end.toISOString(), title, axia_reminded_at: null, time_zone: tz,
        google_sync_pending: token ? (current.google_event_id ? 'patch' : 'create') : null, google_sync_attempts: 0,
      })
      .eq('id', current.id).select('id')
    if (error || !updated?.length) return { kind: 'failed' }
    await rescheduleAgendaPushes(supabase, { eventId: current.id, orgId, userId, startAt: start!, now })
    const google = await sync(current.id)
    return {
      kind: 'done',
      op: 'reschedule',
      title,
      when: spokenWhen(start!, tz, now),
      agenda: kind,
      google,
      push_ready: pushReady,
      morning_summary: willAppearInMorningSummary(start!, tz, now),
    }
  } catch (err) {
    console.warn('[agenda_apply_failed]', String((err as Error)?.message ?? err))
    return { kind: 'failed' }
  }
}
