/**
 * Move I.43b — reposição: nos horários 07/12/19 (dentro de send-reminders,
 * sem rotina nova) reenvia ao Google o que ficou marcado. Sai na hora se
 * não houver nada. Na 5ª falha, avisa a pessoa UMA vez e para.
 */
import { MAX_GOOGLE_SYNC_ATTEMPTS, SYNC_ROW_COLUMNS, syncOneToGoogle, type SyncRow } from '../_shared/agenda/googleSync.ts'
import { googleGaveUpNotice } from '../_shared/agenda/agendaCopy.ts'

export async function drainAgendaGoogleSync(
  supabase: any,
  notify: (userId: string, text: string) => Promise<void>,
  deps: Parameters<typeof syncOneToGoogle>[2] = {},
): Promise<{ tried: number; synced: number; gaveUp: number }> {
  const { data: rows } = await supabase.from('calendar_events')
    .select(SYNC_ROW_COLUMNS)
    .not('google_sync_pending', 'is', null)
    .lt('google_sync_attempts', MAX_GOOGLE_SYNC_ATTEMPTS)
    .limit(200)
  if (!rows?.length) return { tried: 0, synced: 0, gaveUp: 0 }
  let synced = 0, gaveUp = 0
  for (const row of rows as SyncRow[]) {
    const r = await syncOneToGoogle(supabase, row, deps)
    if (r === 'synced') synced++
    else if (r === 'failed' && row.google_sync_attempts + 1 >= MAX_GOOGLE_SYNC_ATTEMPTS) {
      gaveUp++
      try { await notify(row.user_id, googleGaveUpNotice(row.title)) } catch (e) { console.warn('[agenda-google-sync] notify_failed', (e as Error).message) }
    }
  }
  return { tried: rows.length, synced, gaveUp }
}
