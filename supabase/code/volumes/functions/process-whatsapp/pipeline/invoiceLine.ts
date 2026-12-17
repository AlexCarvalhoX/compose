// deno-lint-ignore-file no-explicit-any
/**
 * I.61/I.62 — Fatos de uma linha de fatura de cartão que NÃO são dinheiro:
 * data impressa da compra e mês da fatura.
 *
 * Regra (plano mestre, Regras 3 e 9): data e mês só valem com prova literal na
 * leitura ou na fala. Sem prova, cai no padrão (hoje / mês da rajada / mês
 * atual) e loga — nunca recusa o lançamento nem cria código de recusa.
 *
 * Caso 11/12/2026 (rajada de 26 prints): 5 fotos sem mês impresso foram para
 * novembro por escolha do modelo, e 68 linhas perderam a data impressa porque
 * o modelo omitiu `date_quote` e a data virou "hoje".
 */
import { BURST_WINDOW_MS } from '../../_shared/whatsapp/burstSummary.ts'

const MONTH_TOKENS: Record<string, number> = {
  jan: 1, fev: 2, feb: 2, mar: 3, abr: 4, apr: 4, mai: 5, may: 5, jun: 6, jul: 7,
  ago: 8, aug: 8, set: 9, sep: 9, out: 10, oct: 10, nov: 11, dez: 12, dec: 12,
}
const MONTH_NAMES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const MONTH_NAMES_EN = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/** Palavra é mês? Só a abreviação de 3 letras ou o nome inteiro ("outros" não é outubro). */
function monthOfWord(word: string): number | null {
  const tok = MONTH_TOKENS[word.slice(0, 3)]
  if (!tok) return null
  if (word.length === 3 || MONTH_NAMES.includes(word) || MONTH_NAMES_EN.includes(word)) return tok
  return null
}

const norm = (v: unknown) => String(v ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim()

function inSource(quote: unknown, source: string): boolean {
  const q = norm(quote)
  return q.length >= 3 && norm(source).includes(q)
}

function validYmd(y: number, m: number, d: number): string | null {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null
  const dt = new Date(Date.UTC(y, m - 1, d, 12))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** Sem ano impresso: o ano mais recente que não passa de hoje. */
function withInferredYear(m: number, d: number, today: string): string | null {
  const ty = Number(today.slice(0, 4))
  const cand = validYmd(ty, m, d)
  if (cand && cand <= today) return cand
  return validYmd(ty - 1, m, d) ?? cand
}

/**
 * Data impressa num recorte. `allowShort` libera "dd/mm" (só para `date_quote`,
 * onde o modelo afirma que é data — em `source_quote`, "5/12" é parcela).
 */
export function parsePrintedDate(text: unknown, today: string, allowShort = false): string | null {
  const t = norm(text)
  if (!t) return null
  let m = /(?:^|[^\d])(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?!\d)/.exec(t)
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])
    return validYmd(y, Number(m[2]), Number(m[1]))
  }
  const re = /(?:^|[^\d])(\d{1,2})\s*(?:de\s+)?([a-z]+)\.?(?:\s*(?:de\s+)?(\d{4}))?/g
  for (let mm = re.exec(t); mm; mm = re.exec(t)) {
    const mo = monthOfWord(mm[2])
    if (!mo) continue
    return mm[3] ? validYmd(Number(mm[3]), mo, Number(mm[1])) : withInferredYear(mo, Number(mm[1]), today)
  }
  if (allowShort) {
    m = /(?:^|[^\d])(\d{1,2})\/(\d{1,2})(?![\d/])/.exec(t)
    if (m) return withInferredYear(Number(m[2]), Number(m[1]), today)
  }
  return null
}

/**
 * Data da compra de uma linha de fatura: a impressa (via `date_quote` ou o
 * próprio `source_quote`, ambos presentes na leitura). Sem data impressa,
 * devolve o `fallback` (já normalizado pelo resolver) e marca `printed:false`.
 */
export function resolveInvoiceLineDate(args: {
  dateQuote?: unknown
  sourceQuote?: unknown
  source: string
  today: string
  fallback?: string
}): { date: string | undefined; printed: boolean } {
  if (inSource(args.dateQuote, args.source)) {
    const d = parsePrintedDate(args.dateQuote, args.today, true)
    if (d) return { date: d, printed: true }
  }
  if (inSource(args.sourceQuote, args.source)) {
    const d = parsePrintedDate(args.sourceQuote, args.today, false)
    if (d) return { date: d, printed: true }
  }
  return { date: args.fallback, printed: false }
}

/** O recorte do mês da fatura cita AQUELE mês (nome, abreviação ou MM/AAAA)? */
export function monthQuoteProves(quote: unknown, month: string): boolean {
  const q = norm(quote)
  if (!q || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return false
  const mo = Number(month.slice(5, 7))
  const yy = month.slice(0, 4)
  if (q.includes(MONTH_NAMES[mo - 1])) return true
  for (const w of q.split(/[^a-z]+/)) {
    if (w && monthOfWord(w) === mo) return true
  }
  const mm = String(mo).padStart(2, '0')
  return new RegExp(`(^|[^\\d])0?${mo}/(${yy}|${yy.slice(2)})(?!\\d)`).test(q) ||
    new RegExp(`(^|[^\\d])${yy}-${mm}(?!\\d)`).test(q)
}

// Rótulo de fatura que transforma um recorte da imagem em prova de mês.
const INVOICE_MONTH_LABEL = /(fatura|venc|fecha|referente|competencia|mes de|considera)/
// Data de compra de uma linha não prova o mês da fatura (11/12/2026, r20:
// "14/11/2026" virou "mês provado" e 8 linhas foram para novembro).
// Fala da pessoa (userText) prova com qualquer forma; recorte só da imagem
// precisa de rótulo de fatura e não pode ser a data de uma linha.
export function isMonthProven(args: { month: string; monthQuote?: unknown; source: string; userText?: string; lineDateQuotes?: unknown[] }): boolean {
  if (!inSource(args.monthQuote, args.source) || !monthQuoteProves(args.monthQuote, args.month)) return false
  if (args.userText && inSource(args.monthQuote, args.userText)) return true
  const q = norm(args.monthQuote)
  const lineDates = (args.lineDateQuotes ?? []).map(norm).filter(Boolean)
  if (lineDates.some((d) => d === q || q.includes(d) || d.includes(q))) return false
  return INVOICE_MONTH_LABEL.test(q)
}

const FACT_KEY = 'invoice_month_proven'

/**
 * Herança do mês na rajada, decidida no COMMIT (serial por telefone), não na
 * leitura: com leitura em paralelo, a foto 1 ainda pode não ter gravado.
 * Item com mês provado grava a memória; item sem prova herda o mês provado
 * da rajada (até 2h) ou fica com o mês atual que o resolver já pôs.
 */
export async function applyBurstInvoiceMonth<T extends { invoice_month?: string; invoice_month_proven?: boolean; invoice_due_date?: string }>(
  supabase: any,
  orgId: string,
  phone: string | undefined,
  items: T[],
): Promise<T[]> {
  const invoiceItems = items.filter((it) => !!it.invoice_month)
  if (!invoiceItems.length || !supabase || !phone) return items
  const proven = invoiceItems.find((it) => it.invoice_month_proven === true)
  try {
    if (proven) {
      const nowIso = new Date().toISOString()
      await supabase.from('whatsapp_user_facts').upsert({
        organization_id: orgId, phone, fact_key: FACT_KEY, fact_value: String(proven.invoice_month),
        dimension: 'behavior', source: 'whatsapp', confidence: 1, occurrences: 1, last_seen_at: nowIso,
      }, { onConflict: 'organization_id,phone,fact_key' })
      return items.map((it) => (it.invoice_month && it.invoice_month_proven !== true
        ? { ...it, invoice_month: proven.invoice_month, invoice_due_date: undefined }
        : it))
    }
    const { data } = await supabase.from('whatsapp_user_facts')
      .select('fact_value, last_seen_at')
      .eq('organization_id', orgId).eq('phone', phone).eq('fact_key', FACT_KEY)
      .maybeSingle()
    const at = data?.last_seen_at ? Date.parse(String(data.last_seen_at)) : 0
    const month = String(data?.fact_value ?? '')
    if (at && Date.now() - at < BURST_WINDOW_MS && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      console.info('[invoice_month_inherited]', JSON.stringify({ org_id: orgId, month, items: invoiceItems.length }))
      return items.map((it) => (it.invoice_month ? { ...it, invoice_month: month, invoice_due_date: undefined } : it))
    }
    console.info('[invoice_month_unproven]', JSON.stringify({ org_id: orgId, applied: invoiceItems[0].invoice_month, items: invoiceItems.length }))
  } catch (e) {
    console.warn('[invoice_month_burst_failed]', String((e as Error)?.message ?? e))
  }
  return items
}
