/**
 * Trilha INTL — parsers para usuários internacionais.
 *
 * Regras principais:
 * - Símbolos de moeda (`$`, `€`, `£`, `¥`, `CHF`, `kr`) são extraídos e mapeados
 *   para o código ISO 4217 correspondente.
 * - Formato numérico en-US (`1,234.56`) é interpretado como milhar/decimal en-US.
 * - Formato numérico europeu (`1.234,56`) é interpretado como milhar/decimal europeu.
 * - Valor por extenso em inglês/espanhol ("one hundred euros", "cien euros") é
 *   reconhecido — a conversão para número é feita por Gemini upstream; este
 *   parser recebe o texto já transcrito e ancorado.
 * - NUNCA converte para BRL. O `currency` é extraído junto com o valor.
 */

import {
  normalizeAmountWords as normalizeAmountWordsBr,
  type AmountWordsResult,
} from '../../whatsapp/amountWords.ts'

export type AmountEvidence = 'strong' | 'weak' | 'none'

export interface AmountGroundingResult {
  grounded: boolean
  found_numbers: number[]
  matched_value?: number
  evidence: AmountEvidence
  reason:
    | 'no_text'
    | 'no_numbers'
    | 'amount_in_text'
    | 'derivable'
    | 'amount_missing'
    | 'source_text_verified'
    | 'source_text_number_match'
    | 'source_text_not_found'
}


export interface CurrencyAmount {
  amount: number
  currency: string
}

const CURRENCY_SYMBOLS: Array<{ symbol: string; code: string; aliases?: string[] }> = [
  { symbol: 'R$', code: 'BRL' },
  { symbol: 'US$', code: 'USD', aliases: ['USD', '$'] },
  { symbol: '$', code: 'USD' },
  { symbol: '€', code: 'EUR', aliases: ['EUR', 'euro', 'euros'] },
  { symbol: '£', code: 'GBP', aliases: ['GBP', 'pound', 'pounds'] },
  { symbol: '¥', code: 'JPY', aliases: ['JPY', 'yen'] },
  { symbol: 'CHF', code: 'CHF', aliases: ['franc', 'francs'] },
  { symbol: 'A$', code: 'AUD' },
  { symbol: 'C$', code: 'CAD' },
  { symbol: 'kr', code: 'SEK', aliases: ['SEK', 'NOK', 'DKK'] },
  { symbol: '₩', code: 'KRW' },
  { symbol: '₹', code: 'INR' },
  { symbol: 'MX$', code: 'MXN' },
  { symbol: 'ARS$', code: 'ARS' },
]

const ALLOWED_CURRENCIES = new Set([
  'BRL', 'USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'SEK', 'NOK', 'DKK',
  'KRW', 'INR', 'MXN', 'ARS', 'CLP', 'COP', 'PEN', 'UYU', 'ZAR', 'NZD', 'SGD',
])

export function extractCurrencyFromText(text: string | null | undefined, defaultCurrency = 'BRL'): string {
  if (!text) return defaultCurrency
  const lower = text.toLowerCase()

  // Ordem: símbolos literais primeiro (evita '$' comendo 'R$' por causa de overlap).
  for (const entry of CURRENCY_SYMBOLS) {
    if (text.includes(entry.symbol)) return entry.code
  }
  for (const entry of CURRENCY_SYMBOLS) {
    for (const alias of entry.aliases ?? []) {
      const re = new RegExp(`\\b${alias}\\b`, 'i')
      if (re.test(lower)) return entry.code
    }
  }
  return defaultCurrency
}

/**
 * Parseia um token numérico internacional, respeitando separadores.
 * Preferência: se houver vírgula e ponto, quem aparecer por último é decimal.
 */
function parseIntlToken(token: string): number | null {
  const t = token.replace(/\s/g, '').replace(/[A-Za-z$€£¥]/g, '')
  if (!t) return null

  const hasDot = t.includes('.')
  const hasComma = t.includes(',')

  if (hasDot && hasComma) {
    const lastDot = t.lastIndexOf('.')
    const lastComma = t.lastIndexOf(',')
    if (lastComma > lastDot) {
      // europeu: 1.234,56 → 1234.56
      return Number(t.replace(/\./g, '').replace(',', '.'))
    }
    // en-US: 1,234.56 → 1234.56
    return Number(t.replace(/,/g, ''))
  }

  if (hasComma) {
    const parts = t.split(',')
    const last = parts[parts.length - 1]
    if (parts.length === 2 && last.length <= 2) {
      // decimal europeu: 35,01 → 35.01
      return Number(t.replace(',', '.'))
    }
    // en-US milhar: 1,500 → 1500
    return Number(t.replace(/,/g, ''))
  }

  if (hasDot) {
    const parts = t.split('.')
    const last = parts[parts.length - 1]
    if (parts.length === 2 && last.length <= 2) {
      // en-US decimal: 35.01 → 35.01
      return Number(t)
    }
    // europeu milhar: 1.500 → 1500
    return Number(t.replace(/\./g, ''))
  }

  return Number(t)
}

const NUMERIC_TOKEN_RE =
  /(?:R\$\s*|US\$\s*|\$\s*|€\s*|£\s*|¥\s*|CHF\s*|A\$\s*|C\$\s*|MX\$\s*|ARS\$\s*|kr\s*)?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/gi

export function extractNumbersFromText(text: string | null | undefined): number[] {
  if (!text) return []
  const out = new Set<number>()
  NUMERIC_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = NUMERIC_TOKEN_RE.exec(text)) !== null) {
    const n = parseIntlToken(m[1])
    if (n && Number.isFinite(n) && n > 0) out.add(n)
  }
  return Array.from(out)
}

export function extractAmountAndCurrency(
  text: string | null | undefined,
  defaultCurrency = 'BRL'
): CurrencyAmount | null {
  if (!text) return null
  const numbers = extractNumbersFromText(text)
  if (numbers.length === 0) return null
  const currency = extractCurrencyFromText(text, defaultCurrency)
  return { amount: numbers[0], currency }
}

/** Espelho INTL do passo 0 (citação da fonte do valor) da trilha BR. */
function normalizeForCitationIntl(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/(?:r\s*\$|us\s*\$|a\s*\$|c\s*\$|chf|\$|€|£|¥|₩|₹)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function assertAmountGrounded(args: {
  rawMessage: string | null | undefined
  amount: number
  installments?: number | null
  amountSourceText?: string | null
  canonicalMessage?: string | null
}): AmountGroundingResult {
  // Paridade com a trilha BR: verificação em ESPAÇO NUMÉRICO, neutra de moeda.
  // Notação (US$, €, ponto x vírgula) nunca invalida lastro; citação divergente
  // vira evidência FRACA (confirma), nunca veto.
  const raw = (args.rawMessage ?? '').trim()
  const canonical = (args.canonicalMessage ?? '').trim()
  const spaces = Array.from(new Set([raw, canonical].filter((t) => t.length > 0)))
  if (spaces.length === 0) {
    return { grounded: false, found_numbers: [], evidence: 'none', reason: 'no_text' }
  }

  const numbers = Array.from(new Set(spaces.flatMap((t) => extractNumbersFromText(t))))
  const target = Number(args.amount)
  const targetValid = Number.isFinite(target) && target > 0
  const tol = 0.02

  const citation = (args.amountSourceText ?? '').trim()
  if (citation && targetValid) {
    const needle = normalizeForCitationIntl(citation)
    const hasNumber = /\d/.test(citation) || extractNumbersFromText(citation).length > 0
    const literal = needle.length > 0 && hasNumber &&
      spaces.some((t) => normalizeForCitationIntl(t).includes(needle))
    if (literal) {
      return {
        grounded: true,
        found_numbers: numbers,
        matched_value: target,
        evidence: 'strong',
        reason: 'source_text_verified',
      }
    }
    const citationMatches = extractNumbersFromText(citation).some((n) => Math.abs(n - target) <= tol)
    const textMatches = numbers.some((n) => Math.abs(n - target) <= tol)
    if (citationMatches && textMatches) {
      return {
        grounded: true,
        found_numbers: numbers,
        matched_value: target,
        evidence: 'strong',
        reason: 'source_text_number_match',
      }
    }
  }

  if (!targetValid) {
    return {
      grounded: false,
      found_numbers: numbers,
      evidence: numbers.length > 0 ? 'weak' : 'none',
      reason: 'amount_missing',
    }
  }

  if (numbers.length === 0) {
    return { grounded: false, found_numbers: [], evidence: 'none', reason: 'no_numbers' }
  }

  for (const n of numbers) {
    if (Math.abs(n - target) <= tol) {
      return {
        grounded: true,
        found_numbers: numbers,
        matched_value: n,
        evidence: 'strong',
        reason: 'amount_in_text',
      }
    }
  }

  const installments = args.installments && args.installments > 1 ? args.installments : null
  if (installments) {
    for (const n of numbers) {
      const total = n * installments
      const per = n / installments
      if (Math.abs(total - target) <= tol || Math.abs(per - target) <= tol) {
        return {
          grounded: true,
          found_numbers: numbers,
          matched_value: n,
          evidence: 'strong',
          reason: 'derivable',
        }
      }
    }
  }

  return { grounded: false, found_numbers: numbers, evidence: 'weak', reason: 'amount_missing' }
}

export function extractHydratableAmount(text: string | null | undefined): number | null {
  if (!text) return null
  const tokens: string[] = []
  NUMERIC_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = NUMERIC_TOKEN_RE.exec(text)) !== null) tokens.push(m[1])
  if (tokens.length !== 1) return null
  return parseIntlToken(tokens[0])
}

export function normalizeAmountWords(raw: string): AmountWordsResult {
  // INTL reutiliza o normalizador pt-BR como base segura; em inglês os valores
  // por extenso já devem ter sido convertidos por Gemini upstream.
  return normalizeAmountWordsBr(raw)
}

export function normalizeFinancialText(raw: string) {
  // INTL mantém o normalizador BR como base para marcas/termos brasileiras.
  // O prompt internacional cuida de vocabulário EU/US antes de chegar aqui.
  return { text: raw, corrections: [], low_confidence_terms: [] }
}

export function getCanonicalCardName(raw: string): { card: string | null; confidence: number } {
  return { card: null, confidence: 0 }
}

export function getKnownLexicon() {
  return { cards: [], terms: [] }
}

export function buildAmountMissingQuestion(args: {
  description: string | null | undefined
  entryType: 'expense' | 'income'
  hasActiveLastEntry: boolean
}): string {
  const desc = (args.description ?? '').trim()
  const safeDesc = desc.length > 0 && desc.length <= 40 ? desc : null
  const verb = args.entryType === 'income' ? 'receber' : 'registrar'

  if (args.hasActiveLastEntry && safeDesc) {
    return `Não vi um valor na sua mensagem. Você quis _mudar a categoria do último lançamento pra *${safeDesc}*_ _, ou ${verb} um novo? Se for novo, me manda o valor (ex: _${safeDesc} 50_). 🧡`
  }
  if (safeDesc) {
    return `Qual valor você quer ${verb} pra *${safeDesc}*? Pode mandar só o número (ex: _${safeDesc} 50_). 🧡`
  }
  return `Não vi um valor na sua mensagem. Me manda no formato _<o quê> <valor> <moeda>_ (ex: _uber 35 dollars_). 🧡`
}

export function validateCurrency(code: string | null | undefined): string | null {
  if (!code) return null
  const upper = code.toUpperCase()
  return ALLOWED_CURRENCIES.has(upper) ? upper : null
}
