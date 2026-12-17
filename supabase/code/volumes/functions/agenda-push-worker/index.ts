/**
 * agenda-push-worker — drena `agenda_push_queue` sob demanda (acordado pelo
 * `queue_watchdog` apenas quando existe aviso vencido).
 *
 * - Reserva com `claim_agenda_push_queue` (FOR UPDATE SKIP LOCKED, lease 90s).
 * - Drena até esvaziar com conferência dupla antes de dormir.
 * - Se `fire_at < now() - 15 min` → `skipped` (`too_late`).
 * - Se evento não está mais `scheduled` → `cancelled`.
 * - Chama `send-push` com `category: 'agenda'`, `skip_quiet_hours: true`,
 *   `data: { route: '/dashboard', event_id }`.
 */
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import {
  AGENDA_PUSH_MAX_ATTEMPTS,
  evaluateAgendaPushItem,
  isPermanentPushSkipReason,
  type AgendaPushOffset,
} from '../_shared/agenda/agendaPushQueue.ts'
import { formatLocalTime, safeTimeZone } from '../_shared/agenda/agendaTime.ts'
import { agendaReminderPush } from '../_shared/push/copy.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const RETRY_BACKOFF_SECS = [60, 180]

interface QueueRow {
  id: string
  event_id: string
  organization_id: string
  user_id: string
  offset_minutes: number
  fire_at: string
  dedup_key: string
  attempts: number
}

async function processBatch(supabase: any, workerId: string) {
  const now = new Date()
  const { data: claimed, error: claimErr } = await supabase.rpc('claim_agenda_push_queue', {
    p_worker: workerId,
    p_limit: 25,
    p_lease_seconds: 90,
  })
  if (claimErr) throw new Error(`claim_failed: ${claimErr.message}`)
  const rows = (claimed ?? []) as QueueRow[]

  let sent = 0
  let skipped = 0
  let cancelled = 0
  let retried = 0
  let failed = 0

  for (const row of rows) {
    const { data: ev } = await supabase
      .from('calendar_events')
      .select('id, title, start_at, status, time_zone')
      .eq('id', row.event_id)
      .maybeSingle()

    const evalResult = evaluateAgendaPushItem({
      fireAt: new Date(row.fire_at),
      now,
      eventStatus: ev?.status ?? null,
    })

    if (evalResult.action === 'skip') {
      await supabase
        .from('agenda_push_queue')
        .update({
          status: evalResult.status,
          skip_reason: evalResult.reason,
          locked_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
      if (evalResult.status === 'cancelled') cancelled++
      else skipped++
      continue
    }

    const tz = safeTimeZone(ev.time_zone)
    const timeLabel = formatLocalTime(new Date(ev.start_at), tz)
    const offset: AgendaPushOffset = row.offset_minutes === 60 ? 60 : 20
    const copy = agendaReminderPush(String(ev.title ?? ''), timeLabel, offset)

    let pushOk = false
    let pushReason: string | null = null
    try {
      const { data: pr, error: pErr } = await supabase.functions.invoke('send-push', {
        body: {
          user_id: row.user_id,
          title: copy.title,
          body: copy.body,
          category: 'agenda',
          dedup_key: row.dedup_key,
          skip_quiet_hours: true,
          data: { route: '/dashboard', event_id: row.event_id },
        },
      })
      if (pErr) {
        pushReason = pErr.message || 'invoke_error'
      } else if (pr?.ok) {
        pushOk = true
      } else {
        pushReason = String(pr?.reason ?? 'push_not_sent')
      }
    } catch (e) {
      pushReason = e instanceof Error ? e.message : String(e)
    }

    if (pushOk) {
      await supabase
        .from('agenda_push_queue')
        .update({
          status: 'sent',
          sent_at: new Date().toISOString(),
          locked_until: null,
          last_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
      sent++
      continue
    }

    if (isPermanentPushSkipReason(pushReason)) {
      await supabase
        .from('agenda_push_queue')
        .update({
          status: 'skipped',
          skip_reason: pushReason,
          locked_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
      skipped++
      continue
    }

    const nextAttempts = (row.attempts ?? 0) + 1
    if (nextAttempts >= AGENDA_PUSH_MAX_ATTEMPTS) {
      await supabase
        .from('agenda_push_queue')
        .update({
          status: 'failed',
          attempts: nextAttempts,
          last_error: (pushReason ?? 'unknown').slice(0, 300),
          locked_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
      failed++
    } else {
      const backoffSec = RETRY_BACKOFF_SECS[Math.min(nextAttempts - 1, RETRY_BACKOFF_SECS.length - 1)]
      await supabase
        .from('agenda_push_queue')
        .update({
          attempts: nextAttempts,
          last_error: (pushReason ?? 'unknown').slice(0, 300),
          locked_until: new Date(Date.now() + backoffSec * 1000).toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
      retried++
    }
  }

  return { picked: rows.length, sent, skipped, cancelled, retried, failed }
}

async function drain(supabase: any) {
  const workerId = crypto.randomUUID()
  const startedAt = Date.now()
  const BUDGET_MS = 45_000
  const total = { picked: 0, sent: 0, skipped: 0, cancelled: 0, retried: 0, failed: 0, rounds: 0, budget_exhausted: false }
  let emptyChecks = 0

  while (emptyChecks < 2) {
    if (Date.now() - startedAt > BUDGET_MS) {
      total.budget_exhausted = true
      break
    }
    const r = await processBatch(supabase, workerId)
    total.rounds++
    for (const k of ['picked', 'sent', 'skipped', 'cancelled', 'retried', 'failed'] as const) {
      total[k] += r[k]
    }
    if (r.picked === 0) {
      emptyChecks++
      if (emptyChecks < 2) await new Promise((res) => setTimeout(res, 500))
    } else {
      emptyChecks = 0
    }
  }
  return total
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  try {
    const stats = await drain(supabase)
    console.log('[agenda-push-worker]', JSON.stringify(stats))
    return new Response(JSON.stringify({ ok: true, ...stats, ts: new Date().toISOString() }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[agenda-push-worker] error:', msg)
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})