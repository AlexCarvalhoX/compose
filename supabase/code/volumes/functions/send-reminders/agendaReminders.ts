/**
 * Move I.43 (revisado) — resumo matinal de compromissos no WhatsApp.
 *
 * - Roda SOMENTE no horário da manhã (07h BRT), dentro de `send-reminders`
 *   (sem cron novo), enviando o apanhado "Seus compromissos de hoje".
 * - Não dispara nos horários de meio-dia nem noite; alertas na hora certa
 *   (1h e 20 min antes) saem por push via `agenda_push_queue` + `agenda-push-worker`.
 * - Não envia push aqui (evita duplicidade com a fila de push).
 * - Respeita elegibilidade do espaço e pausa de lembretes no WhatsApp.
 */
import { buildEvolutionEndpoint } from '../_shared/evolutionUrl.ts'
import { formatLocalTime, localDateKey, safeTimeZone } from '../_shared/agenda/agendaTime.ts'
import { resolveMessageEligibility } from '../_shared/lifecycle/eligibility.ts'
import { phoneVariantsForLookup } from '../_shared/phoneNormalize.ts'

export const MORNING_SUMMARY_HOUR_BRT = 7

interface Row {
  id: string
  organization_id: string
  user_id: string
  title: string
  start_at: string
  event_type: string
  time_zone: string | null
}

export function renderAgendaMorningSummary(args: { items: Row[]; tz: string; name?: string | null }): string {
  const line = (r: Row) => {
    const icon = r.event_type === 'meeting' ? '🗓️' : '📌'
    const time = formatLocalTime(new Date(r.start_at), args.tz)
    return `${icon} *${r.title}* · às ${time}`
  }
  const firstName = args.name?.trim().split(/\s+/)[0]
  const header = firstName
    ? `Bom dia, ${firstName}! Seus compromissos de hoje:`
    : 'Bom dia! Seus compromissos de hoje:'
  const out: string[] = [header, '', ...args.items.map(line), '', '_Quer mudar algum? É só dizer, tipo "passa pras 16h"._']
  return out.join('\n')
}

export async function runAgendaReminders(supabase: any, now: Date = new Date()): Promise<{ users: number; whatsapp: number; push: number }> {
  const hourBRT = (now.getUTCHours() - 3 + 24) % 24
  if (hourBRT !== MORNING_SUMMARY_HOUR_BRT) {
    return { users: 0, whatsapp: 0, push: 0 }
  }

  // Janela larga em UTC (agora até +28h) para cobrir qualquer fuso do usuário;
  // o filtro exato por "hoje" acontece no fuso do perfil.
  const windowEnd = new Date(now.getTime() + 28 * 3_600_000)

  const { data: rows, error } = await supabase
    .from('calendar_events')
    .select('id, organization_id, user_id, title, start_at, event_type, time_zone')
    .eq('source', 'axia')
    .eq('status', 'scheduled')
    .is('axia_reminded_at', null)
    .gte('start_at', now.toISOString())
    .lt('start_at', windowEnd.toISOString())
    .order('start_at', { ascending: true })
    .limit(500)
  if (error || !rows?.length) return { users: 0, whatsapp: 0, push: 0 }

  const byUser = new Map<string, Row[]>()
  for (const r of rows as Row[]) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r])

  const evolutionUrl = Deno.env.get('EVOLUTION_API_URL')
  const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
  let whatsapp = 0

  for (const [userId, list] of byUser) {
    const { data: prof } = await supabase.from('profiles')
      .select('full_name, phone_normalized, phone, time_zone').eq('user_id', userId).maybeSingle()
    const tz = safeTimeZone(prof?.time_zone ?? list[0].time_zone)
    const todayKey = localDateKey(now, tz)
    const todayItems = list.filter((r) => localDateKey(new Date(r.start_at), tz) === todayKey)
    if (!todayItems.length) continue

    // Respeita elegibilidade (espaço ativo) e pausa de lembretes do WhatsApp por org.
    const eligibleItems: Row[] = []
    const orgDecision = new Map<string, boolean>()
    for (const item of todayItems) {
      let allowed = orgDecision.get(item.organization_id)
      if (allowed === undefined) {
        const [elig, { data: remPref }] = await Promise.all([
          resolveMessageEligibility({ supabase, organizationId: item.organization_id, category: 'operational' }),
          supabase.from('whatsapp_reminder_preferences').select('enabled').eq('organization_id', item.organization_id).maybeSingle(),
        ])
        allowed = elig.eligible && remPref?.enabled !== false
        orgDecision.set(item.organization_id, allowed)
      }
      if (allowed) eligibleItems.push(item)
    }
    if (!eligibleItems.length) continue

    const text = renderAgendaMorningSummary({ items: eligibleItems, tz, name: prof?.full_name })
    const phone = prof?.phone_normalized || prof?.phone || null
    let delivered = false

    if (phone && evolutionUrl && evolutionKey) {
      const { canonical, legacy } = phoneVariantsForLookup(phone)
      const phoneVariants = Array.from(new Set([phone, canonical, ...legacy].filter(Boolean)))
      const { data: lastMsg } = await supabase.from('message_queue').select('instance_name')
        .in('phone', phoneVariants).not('instance_name', 'is', null).order('created_at', { ascending: false }).limit(1)
      const instance = lastMsg?.[0]?.instance_name
      const url = instance ? buildEvolutionEndpoint(evolutionUrl, 'message/sendText', instance) : null
      if (url) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', apikey: evolutionKey },
            body: JSON.stringify({ number: phone, text }),
            signal: AbortSignal.timeout(15_000),
          })
          if (res.ok) { whatsapp++; delivered = true }
          else console.warn('[agenda-reminders] whatsapp_failed', res.status)
        } catch (e) { console.warn('[agenda-reminders] whatsapp_error', (e as Error).message) }
      }
    }

    // Só marca avisado quando o resumo matinal no WhatsApp entregou de fato.
    if (delivered) {
      await supabase.from('calendar_events').update({ axia_reminded_at: now.toISOString() }).in('id', eligibleItems.map((r) => r.id))
    }
  }
  return { users: byUser.size, whatsapp, push: 0 }
}
