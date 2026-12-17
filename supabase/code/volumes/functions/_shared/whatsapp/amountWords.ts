export interface AmountWordsCorrection {
  from: string
  to: string
}

export interface AmountWordsResult {
  text: string
  corrections: AmountWordsCorrection[]
}

type WordToken = { value: string; norm: string; start: number; end: number }

const UNIT: Record<string, number> = {
  zero: 0,
  um: 1,
  uma: 1,
  dois: 2,
  duas: 2,
  tres: 3,
  três: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  sete: 7,
  oito: 8,
  nove: 9,
}

const TEENS: Record<string, number> = {
  dez: 10,
  onze: 11,
  doze: 12,
  treze: 13,
  quatorze: 14,
  catorze: 14,
  quinze: 15,
  dezesseis: 16,
  dezasseis: 16,
  dezessete: 17,
  dezassete: 17,
  dezoito: 18,
  dezenove: 19,
  dezanove: 19,
}

const TENS: Record<string, number> = {
  vinte: 20,
  trinta: 30,
  quarenta: 40,
  cinquenta: 50,
  cinqüenta: 50,
  sessenta: 60,
  setenta: 70,
  oitenta: 80,
  noventa: 90,
}

const HUNDREDS: Record<string, number> = {
  cem: 100,
  cento: 100,
  duzentos: 200,
  duzentas: 200,
  trezentos: 300,
  trezentas: 300,
  quatrocentos: 400,
  quatrocentas: 400,
  quinhentos: 500,
  quinhentas: 500,
  seiscentos: 600,
  seiscentas: 600,
  setecentos: 700,
  setecentas: 700,
  oitocentos: 800,
  oitocentas: 800,
  novecentos: 900,
  novecentas: 900,
}

const CONNECTOR = new Set(['e'])
const SCALE = new Set(['mil'])
const CURRENCY_WORDS = new Set(['real', 'reais', 'conto', 'contos', 'pila', 'pilas', 'pau', 'paus'])
const QUANTITY_WORDS = new Set(['pedagios', 'pedágios', 'compras', 'parcelas', 'vezes', 'itens', 'dias', 'meses'])

function norm(raw: string): string {
  return raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

function isNumberWord(token: string): boolean {
  return token in UNIT || token in TEENS || token in TENS || token in HUNDREDS || SCALE.has(token)
}

function tokenize(text: string): WordToken[] {
  return [...text.matchAll(/[\p{L}]+/gu)].map((m) => ({
    value: m[0],
    norm: norm(m[0]),
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }))
}

function parseBelowThousand(tokens: string[]): number | null {
  const clean = tokens.filter((t) => !CONNECTOR.has(t))
  if (clean.length === 0) return null
  let total = 0
  let consumed = false
  for (const t of clean) {
    if (t in HUNDREDS) {
      total += HUNDREDS[t]
      consumed = true
    } else if (t in TENS) {
      total += TENS[t]
      consumed = true
    } else if (t in TEENS) {
      total += TEENS[t]
      consumed = true
    } else if (t in UNIT) {
      total += UNIT[t]
      consumed = true
    } else {
      return null
    }
  }
  return consumed && total > 0 && total < 1000 ? total : null
}

function parseInteger(tokens: string[]): number | null {
  const clean = tokens.filter((t) => !CONNECTOR.has(t))
  if (clean.length === 0) return null
  const milIndex = clean.indexOf('mil')
  if (milIndex >= 0) {
    const before = clean.slice(0, milIndex)
    const after = clean.slice(milIndex + 1)
    const thousands = before.length === 0 ? 1 : parseBelowThousand(before)
    const rest = after.length === 0 ? 0 : parseBelowThousand(after)
    if (!thousands || rest === null) return null
    return thousands * 1000 + rest
  }
  return parseBelowThousand(clean)
}

function parseSpokenDecimal(tokens: string[]): { amount: number; text: string } | null {
  const eIndex = tokens.indexOf('e')
  if (eIndex <= 0 || eIndex >= tokens.length - 1) return null
  const left = tokens.slice(0, eIndex)
  const right = tokens.slice(eIndex + 1)
  if (left.some((t) => SCALE.has(t) || t in HUNDREDS) || right.some((t) => SCALE.has(t) || t in HUNDREDS)) return null
  const whole = parseBelowThousand(left)
  const cents = parseBelowThousand(right)
  const rightHasTens = right.some((t) => t in TENS || t in TEENS)
  if (!whole || !cents || whole > 99 || cents > 99 || !rightHasTens) return null
  return { amount: whole + cents / 100, text: `${whole},${String(cents).padStart(2, '0')}` }
}

function nextWord(tokens: WordToken[], index: number): string | null {
  return tokens[index]?.norm ?? null
}

function hasMoneyContext(args: { value: number; candidate: string[]; next: string | null; prev: string | null; isDecimal: boolean }): boolean {
  if (args.next && CURRENCY_WORDS.has(args.next)) return true
  if (args.prev && CURRENCY_WORDS.has(args.prev)) return true
  if (args.isDecimal) return !!args.next && !QUANTITY_WORDS.has(args.next)
  if (args.candidate.includes('mil') || args.candidate.some((t) => t in HUNDREDS)) return !!args.next
  if (args.value >= 20) return !!args.next && !QUANTITY_WORDS.has(args.next)
  return false
}

function formatInteger(value: number): string {
  return Number.isInteger(value) ? String(value) : String(value).replace('.', ',')
}

// Higienização de flags: normalizador é comportamento fixo (fora do caminho NLP).
function amountWordsEnabled(): boolean {
  return true
}

export function normalizeAmountWords(raw: string): AmountWordsResult {
  if (!amountWordsEnabled()) return { text: raw, corrections: [] }

  const tokens = tokenize(raw)
  const replacements: Array<{ start: number; end: number; from: string; to: string }> = []
  let i = 0
  while (i < tokens.length) {
    const first = tokens[i]
    if (!first || !isNumberWord(first.norm)) {
      i++
      continue
    }

    // Guard: multiplicador colado em dígito ("300 mil", "2,5 milhões") NÃO vira
    // número escrito — "mil" ali é sufixo do valor e o parser de valores já
    // resolve. Sem isso, "300 mil" degradava pra "300 1000" (bug áudio/OCR).
    const MULTIPLIER_WORDS = new Set(['mil', 'milhao', 'milhoes', 'milhão', 'milhões'])
    if (MULTIPLIER_WORDS.has(first.norm) && /\d(?:[.,]\d+)?\s*$/.test(raw.slice(0, first.start))) {
      i++
      continue
    }

    let best: { endIndex: number; to: string } | null = null
    const candidate: string[] = []
    for (let j = i; j < Math.min(tokens.length, i + 8); j++) {
      const t = tokens[j].norm
      if (!isNumberWord(t) && !CONNECTOR.has(t)) break
      candidate.push(t)
      if (CONNECTOR.has(candidate[candidate.length - 1])) continue

      const decimal = parseSpokenDecimal(candidate)
      const integer = parseInteger(candidate)
      const next = nextWord(tokens, j + 1)
      const prev = nextWord(tokens, i - 1)
      if (decimal && hasMoneyContext({ value: decimal.amount, candidate, next, prev, isDecimal: true })) {
        best = { endIndex: j, to: decimal.text }
      } else if (integer && hasMoneyContext({ value: integer, candidate, next, prev, isDecimal: false })) {
        best = { endIndex: j, to: formatInteger(integer) }
      }
    }

    if (best) {
      const start = tokens[i].start
      const end = tokens[best.endIndex].end
      const from = raw.slice(start, end)
      replacements.push({ start, end, from, to: best.to })
      i = best.endIndex + 1
    } else {
      i++
    }
  }

  if (replacements.length === 0) return { text: raw, corrections: [] }
  let text = raw
  for (const r of [...replacements].reverse()) {
    text = `${text.slice(0, r.start)}${r.to}${text.slice(r.end)}`
  }
  try {
    console.info('[amount_words_normalized]', JSON.stringify({
      raw: raw.slice(0, 120),
      normalized: text.slice(0, 120),
      hits_count: replacements.length,
    }))
  } catch { /* noop */ }
  return { text, corrections: replacements.map(({ from, to }) => ({ from, to })) }
}