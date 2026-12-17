/**
 * Move I.43 — espelho de um compromisso da Axia no Google Agenda de QUEM
 * mandou a mensagem. Usa a permissão que já existe (calendar.events).
 * O alarme no minuto exato é do próprio Google.
 */

export interface GoogleTokenRow {
  id: string
  access_token: string
  refresh_token: string
  expires_at: string
  calendar_id: string | null
}

export type AgendaKind = 'meeting' | 'reminder'

/** Reunião avisa 15 min antes; lembrete avisa na hora. */
export function agendaReminderMinutes(kind: AgendaKind): number {
  return kind === 'meeting' ? 15 : 0
}

async function freshAccessToken(supabase: any, row: GoogleTokenRow): Promise<string> {
  if (new Date(row.expires_at).getTime() > Date.now() + 120_000) return row.access_token
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: Deno.env.get('GOOGLE_CALENDAR_CLIENT_ID') ?? '',
      client_secret: Deno.env.get('GOOGLE_CALENDAR_CLIENT_SECRET') ?? '',
      refresh_token: row.refresh_token,
      grant_type: 'refresh_token',
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.access_token) throw new Error(`google_token_refresh_failed:${res.status}`)
  const expires = new Date(Date.now() + (data.expires_in ?? 3600) * 1000).toISOString()
  await supabase.from('google_calendar_tokens').update({ access_token: data.access_token, expires_at: expires }).eq('id', row.id)
  return data.access_token
}

function eventBody(e: { title: string; start: Date; end: Date; timeZone: string; kind: AgendaKind }) {
  const prefix = e.kind === 'meeting' ? '🗓️' : '📌'
  return {
    summary: `${prefix} ${e.title}`,
    description: 'Agendado pela Axia no WhatsApp.',
    start: { dateTime: e.start.toISOString(), timeZone: e.timeZone },
    end: { dateTime: e.end.toISOString(), timeZone: e.timeZone },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: agendaReminderMinutes(e.kind) }] },
  }
}

export async function loadGoogleToken(supabase: any, orgId: string, userId: string): Promise<GoogleTokenRow | null> {
  const { data } = await supabase
    .from('google_calendar_tokens')
    .select('id, access_token, refresh_token, expires_at, calendar_id')
    .eq('organization_id', orgId)
    .eq('user_id', userId)
    .maybeSingle()
  return data ?? null
}

async function call(supabase: any, row: GoogleTokenRow, method: string, path: string, body?: unknown): Promise<any> {
  const token = await freshAccessToken(supabase, row)
  const cal = encodeURIComponent(row.calendar_id || 'primary')
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${cal}/events${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (method === 'DELETE' && (res.status === 404 || res.status === 410)) return null
  if (!res.ok) throw new Error(`google_${method.toLowerCase()}_failed:${res.status}:${(await res.text()).slice(0, 200)}`)
  return method === 'DELETE' ? null : await res.json()
}

export const googleAgenda = {
  insert: (s: any, row: GoogleTokenRow, e: Parameters<typeof eventBody>[0]) => call(s, row, 'POST', '', eventBody(e)) as Promise<{ id: string }>,
  patch: (s: any, row: GoogleTokenRow, id: string, e: Parameters<typeof eventBody>[0]) => call(s, row, 'PATCH', `/${encodeURIComponent(id)}`, eventBody(e)),
  remove: (s: any, row: GoogleTokenRow, id: string) => call(s, row, 'DELETE', `/${encodeURIComponent(id)}`),
}
