/**
 * Move I.43 — relógio da agenda. A IA devolve horário LOCAL da pessoa
 * ("2026-11-20T14:00"); o código só converte para o instante real no fuso
 * do perfil e confere se é data válida e futura. Nenhuma palavra é lida aqui.
 */

export const DEFAULT_TIME_ZONE = 'America/Sao_Paulo'

export function safeTimeZone(tz?: string | null): string {
  const candidate = String(tz ?? '').trim()
  if (!candidate) return DEFAULT_TIME_ZONE
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate })
    return candidate
  } catch {
    return DEFAULT_TIME_ZONE
  }
}

function partsIn(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  })
  const map: Record<string, number> = {}
  for (const p of fmt.formatToParts(date)) if (p.type !== 'literal') map[p.type] = Number(p.value)
  return map as { year: number; month: number; day: number; hour: number; minute: number; second: number }
}

/** Offset (ms) do fuso naquele instante. */
function offsetMs(date: Date, timeZone: string): number {
  const p = partsIn(date, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

/** "AAAA-MM-DDTHH:MM" no fuso → Date (UTC). null quando não é data real. */
export function localToInstant(local: string, timeZone: string): Date | null {
  const m = LOCAL_RE.exec(String(local ?? '').trim())
  if (!m) return null
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
  const guess = Date.UTC(y, mo - 1, d, h, mi)
  // Conferência de calendário (31/02 não existe).
  const check = new Date(guess)
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null
  const tz = safeTimeZone(timeZone)
  let instant = guess - offsetMs(new Date(guess), tz)
  // Segunda passada cobre virada de horário de verão.
  instant = guess - offsetMs(new Date(instant), tz)
  return new Date(instant)
}

/** Instante → "AAAA-MM-DDTHH:MM" no fuso. */
export function instantToLocal(date: Date, timeZone: string): string {
  const p = partsIn(date, safeTimeZone(timeZone))
  const z = (n: number) => String(n).padStart(2, '0')
  return `${p.year}-${z(p.month)}-${z(p.day)}T${z(p.hour)}:${z(p.minute)}`
}

const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']
const WEEKDAYS_SHORT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb']

/** "10h" ou "10h30" no fuso informado. */
export function formatLocalTime(date: Date, timeZone: string): string {
  const p = partsIn(date, safeTimeZone(timeZone))
  return p.minute ? `${p.hour}h${String(p.minute).padStart(2, '0')}` : `${p.hour}h`
}

/** "AAAA-MM-DD" no fuso informado. */
export function localDateKey(date: Date, timeZone: string): string {
  const p = partsIn(date, safeTimeZone(timeZone))
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

/**
 * Verdadeiro somente quando o compromisso ainda vai passar pelo resumo matinal
 * das 07h BRT (dia futuro no fuso do usuário, ou hoje antes das 07h BRT).
 */
export function willAppearInMorningSummary(startAt: Date, timeZone: string, now: Date = new Date()): boolean {
  const tz = safeTimeZone(timeZone)
  const p = partsIn(startAt, tz)
  const n = partsIn(now, tz)
  const dayIndex = (x: { year: number; month: number; day: number }) => Date.UTC(x.year, x.month - 1, x.day) / 86_400_000
  const diff = dayIndex(p) - dayIndex(n)
  if (diff > 0) return true
  if (diff < 0) return false
  // Hoje: só passa no resumo matinal se o cron das 07h BRT ainda não rodou hoje.
  const nowBrt = partsIn(now, DEFAULT_TIME_ZONE)
  return nowBrt.hour < 7
}

/** "amanhã (qui, 04/12) às 10h" / "sexta (05/12) às 14h" / "hoje às 15h". */
export function spokenWhen(date: Date, timeZone: string, now: Date = new Date()): string {
  const tz = safeTimeZone(timeZone)
  const p = partsIn(date, tz)
  const n = partsIn(now, tz)
  const dayIndex = (x: { year: number; month: number; day: number }) => Date.UTC(x.year, x.month - 1, x.day) / 86_400_000
  const diff = dayIndex(p) - dayIndex(n)
  const hour = p.minute ? `${p.hour}h${String(p.minute).padStart(2, '0')}` : `${p.hour}h`
  const dm = `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}`
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
  if (diff === 0) return `hoje às ${hour}`
  if (diff === 1) return `amanhã (${WEEKDAYS_SHORT[dow]}, ${dm}) às ${hour}`
  if (diff > 1 && diff < 7) {
    return `${WEEKDAYS[dow]} (${dm}) às ${hour}`
  }
  return `${WEEKDAYS_SHORT[dow]}, ${dm} às ${hour}`
}
