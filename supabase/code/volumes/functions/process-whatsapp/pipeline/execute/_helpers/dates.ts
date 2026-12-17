/**
 * Helpers de data — compartilhados entre as 3 frentes.
 * America/Sao_Paulo offset-aware (UTC-3, sem DST porque BR aboliu).
 */

export function todayISO(): string {
  const d = new Date()
  const localMs = d.getTime() - 3 * 60 * 60 * 1000
  return new Date(localMs).toISOString().slice(0, 10)
}

export function addMonths(yyyymmdd: string, n: number): string {
  const [y, m, d] = yyyymmdd.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1 + n, d))
  return date.toISOString().slice(0, 10)
}

export function currentMonthYYYYMMDD(): string {
  const t = todayISO()
  return t.slice(0, 7) + '-01'
}

/**
 * Soft validation: detecta datas suspeitas mas NÃO sobrescreve.
 * A IA tem a palavra final — se errar, vemos no painel de auditoria.
 *
 * Janela razoável: -30 dias (passado recente) até +24 meses (parcelado longo).
 */
export function validateDateSoft(dateStr: string | undefined, raw_message?: string): {
  dateStr: string
  anomaly?: { kind: 'past_too_old' | 'future_too_far' | 'invalid_format'; monthsDiff?: number; original: string | null }
} {
  const today = todayISO()
  if (!dateStr) return { dateStr: today }
  const parsed = new Date(dateStr + 'T12:00:00Z')
  if (isNaN(parsed.getTime())) {
    console.warn('[anomaly][date] invalid format', { dateStr, raw: raw_message })
    return { dateStr: today, anomaly: { kind: 'invalid_format', original: dateStr } }
  }
  const todayDate = new Date(today + 'T12:00:00Z')
  const daysDiff = Math.floor((todayDate.getTime() - parsed.getTime()) / 86400000)
  const monthsDiff =
    (todayDate.getUTCFullYear() - parsed.getUTCFullYear()) * 12 +
    (todayDate.getUTCMonth() - parsed.getUTCMonth())
  if (daysDiff > 30) {
    console.warn('[anomaly][date] AI returned suspect past date — keeping it (no override)', {
      dateStr, today, daysDiff, monthsDiff, raw: raw_message,
    })
    return { dateStr, anomaly: { kind: 'past_too_old', monthsDiff, original: dateStr } }
  }
  if (monthsDiff < -24) {
    console.warn('[anomaly][date] AI returned suspect future date — keeping it (no override)', {
      dateStr, today, monthsDiff, raw: raw_message,
    })
    return { dateStr, anomaly: { kind: 'future_too_far', monthsDiff, original: dateStr } }
  }
  return { dateStr }
}

/**
 * Parse a BR-formatted date hint vindo do multimodal (`date_hint`) para `YYYY-MM-DD`.
 *
 * Aceita:
 *   - "26/04"        → ano corrente BRT (com lógica anti-virada de ano:
 *                      se DD/MM > hoje + 60 dias, assume ano anterior)
 *   - "26/04/2026"   → ano explícito
 *   - "26/04/26"     → ano 2-dígitos (assume 20XX)
 *   - "2026-04-26"   → já normalizado (passthrough)
 *
 * Retorna `null` se o hint não casa nenhum padrão — Recepção cai no `todayISO()`.
 */
export function parseBRDateHint(hint: string | null | undefined): string | null {
  if (!hint || typeof hint !== 'string') return null
  const s = hint.trim()
  if (!s) return null

  // Already YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (isoMatch) return s

  // DD/MM/YYYY ou DD/MM/YY ou DD/MM
  const brMatch = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/)
  if (!brMatch) return null

  const dd = parseInt(brMatch[1], 10)
  const mm = parseInt(brMatch[2], 10)
  let yyyy: number

  if (brMatch[3]) {
    const yPart = parseInt(brMatch[3], 10)
    yyyy = yPart < 100 ? 2000 + yPart : yPart
  } else {
    // Ano implícito: usa ano corrente BRT, mas se a data ficar muito no futuro
    // (>60 dias adiante), assume ano anterior (notificação de compra antiga).
    const today = todayISO()
    const [ty, tm, td] = today.split('-').map(Number)
    yyyy = ty
    const candidateMs = Date.UTC(yyyy, mm - 1, dd)
    const todayMs = Date.UTC(ty, tm - 1, td)
    if (candidateMs - todayMs > 60 * 86400000) yyyy = ty - 1
  }

  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${yyyy}-${pad(mm)}-${pad(dd)}`
}


/**
 * Move I.11b — o recorte que o plano pediu é o recorte consultado.
 * Fonte única de janela para TODOS os tópicos de período. Só obedece os
 * campos estruturados do plano (period/from/to/month); nunca lê texto.
 * Sem recorte → mês corrente (comportamento histórico).
 */
export type QueryWindow = {
  start: string
  endExclusive: string
  month: string
  period: 'day' | 'range' | 'month'
  label: string
}

const MONTH_NAMES = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro']

function nextDay(iso: string): string {
  return new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + 1))
    .toISOString().slice(0, 10)
}
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`

export function resolveQueryWindow(filters: Record<string, unknown> | undefined, today: string = todayISO()): QueryWindow {
  const f = filters ?? {}
  const iso = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null)
  const period = String(f.period ?? '').toLowerCase().trim()
  let from = iso(f.from)
  let to = iso(f.to)
  if (period === 'day') {
    from = from ?? to ?? today
    to = from
  }
  if (from || to) {
    const s = from ?? to!
    let e = to ?? from!
    if (e < s) e = s
    const single = s === e
    return {
      start: s,
      endExclusive: nextDay(e),
      month: s.slice(0, 7),
      period: single ? 'day' : 'range',
      label: single ? (s === today ? `hoje · ${ddmm(s)}` : ddmm(s)) : `${ddmm(s)} a ${ddmm(e)}`,
    }
  }
  const month = /^\d{4}-\d{2}$/.test(String(f.month ?? '')) ? String(f.month) : today.slice(0, 7)
  const [y, m] = month.split('-').map(Number)
  const nm = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
  const yearSuffix = String(y) !== today.slice(0, 4) ? `/${y}` : ''
  return {
    start: `${month}-01`,
    endExclusive: `${nm}-01`,
    month,
    period: 'month',
    label: `${MONTH_NAMES[m - 1] ?? 'este mês'}${yearSuffix}`,
  }
}
