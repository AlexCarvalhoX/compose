/**
 * Move I.43b — a Axia é a verdade; o Google é cópia que sempre alcança.
 * Toda mudança grava `google_sync_pending` junto com o fato. Esta função
 * copia UM compromisso para o Google e só limpa a marca com resposta OK.
 * Usada no turno (na hora) e pela reposição nos horários 07/12/19.
 */
import { googleAgenda, loadGoogleToken, type AgendaKind } from './googleAgenda.ts'

export const MAX_GOOGLE_SYNC_ATTEMPTS = 5

export interface SyncRow {
  id: string; organization_id: string; user_id: string; title: string
  start_at: string; end_at: string | null; time_zone: string | null
  event_type: string; google_event_id: string | null
  google_sync_pending: 'create' | 'patch' | 'delete' | null
  google_sync_attempts: number
}

export type SyncResult = 'synced' | 'not_connected' | 'failed'

const kindOf = (t: string): AgendaKind => (t === 'meeting' ? 'meeting' : 'reminder')

/** `deps` permite trocar o Google nos testes. */
export async function syncOneToGoogle(
  supabase: any, row: SyncRow,
  deps: { google?: typeof googleAgenda; token?: any } = {},
): Promise<SyncResult> {
  if (!row.google_sync_pending) return 'synced'
  const g = deps.google ?? googleAgenda
  const token = deps.token !== undefined ? deps.token : await loadGoogleToken(supabase, row.organization_id, row.user_id)
  if (!token) {
    // Sem Google conectado: nada a copiar; a Axia segue avisando.
    await supabase.from('calendar_events').update({ google_sync_pending: null, google_sync_attempts: 0 }).eq('id', row.id)
    return 'not_connected'
  }
  const start = new Date(row.start_at)
  const end = row.end_at ? new Date(row.end_at) : new Date(start.getTime() + 15 * 60_000)
  const body = { title: row.title, start, end, timeZone: row.time_zone || 'America/Sao_Paulo', kind: kindOf(row.event_type) }
  try {
    let googleId = row.google_event_id
    if (row.google_sync_pending === 'delete') {
      if (googleId) await g.remove(supabase, token, googleId) // 404/410 já contam como removido
    } else if (googleId) {
      try { await g.patch(supabase, token, googleId, body) }
      catch (err) {
        // Sumiu do Google: cria de novo.
        if (!/_failed:(404|410):/.test(String((err as Error)?.message))) throw err
        googleId = (await g.insert(supabase, token, body)).id
      }
    } else {
      googleId = (await g.insert(supabase, token, body)).id
    }
    await supabase.from('calendar_events').update({
      google_event_id: googleId, google_sync_pending: null, google_sync_attempts: 0,
      synced_at: new Date().toISOString(), sync_error: null,
    }).eq('id', row.id)
    return 'synced'
  } catch (err) {
    await supabase.from('calendar_events').update({
      google_sync_attempts: (row.google_sync_attempts ?? 0) + 1,
      sync_error: String((err as Error)?.message ?? err).slice(0, 300),
    }).eq('id', row.id)
    return 'failed'
  }
}

export const SYNC_ROW_COLUMNS = 'id, organization_id, user_id, title, start_at, end_at, time_zone, event_type, google_event_id, google_sync_pending, google_sync_attempts'
