/**
 * Fix 56.29 — Amount Grounding Guard
 *
 * IncomeIntentSchema/ExpenseIntentSchema exigem `amount: z.number().positive()`.
 * Quando a mensagem do usuário NÃO contém valor numérico, o Gemini é forçado
 * pelo schema a inventar um (ex: "freelance" → R$ 1.000 alucinados).
 *
 * Este helper detecta a alucinação ANTES da persistência, comparando o
 * `intent.amount` proposto com os números efetivamente presentes no texto
 * bruto do usuário.
 *
 * Regra: o `intent.amount` (ou o `installment_amount`, se houver parcela)
 * precisa aparecer literalmente no texto OU ser facilmente derivável de um
 * número presente (parcela × N, total / N, com tolerância de R$ 0,02).
 *
 * Sem isso, devolvemos `grounded=false` e o caller routa pra clarification.
 *
 * Determinístico, sem IA, sem rede. Espelhado em texto/áudio/imagem porque
 * o `raw_message` já vem normalizado pela transcrição/OCR upstream.
 */


/**
 * Força da evidência de valor na fala do usuário.
 *
 * - `strong` → o número proposto está lastreado (grava direto).
 * - `weak`   → há valor na fala, mas não confere com o proposto (confirma).
 * - `none`   → não há valor nenhum na fala (pergunta o valor).
 */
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

/**
 * Citação da fonte do valor (`amount_source_text`).
 *
 * A IA informa o TRECHO LITERAL da mensagem de onde tirou o `amount`
 * ("113 com 22", "R$ 45,90", "cinco e cinquenta"). O guard deixa de tentar
 * reconstruir o formato numérico e passa a apenas CONFERIR se aquele trecho
 * existe mesmo na mensagem do usuário — o que cobre qualquer forma de falar
 * e continua bloqueando alucinação (citação inexistente = evidência fraca).
 *
 * A comparação é NEUTRA DE MOEDA: `$300,78`, `R$ 300,78`, `US$300,78` e
 * `€ 300,78` colapsam no mesmo texto. Notação nunca deve invalidar lastro.
 */
const CURRENCY_MARK_RE = /(?:r\s*\$|us\s*\$|a\s*\$|c\s*\$|mx\s*\$|ars\s*\$|chf|\$|€|£|¥|₩|₹)/gi

function normalizeForCitation(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(CURRENCY_MARK_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}


/**
 * Números por extenso em pt-BR (unidades, dezenas, centenas, multiplicadores).
 * Serve só pra provar que a citação FALA de um número — a conversão continua
 * sendo do parser, não daqui.
 */
const NUMBER_WORDS = new Set([
  'zero', 'um', 'uma', 'dois', 'duas', 'tres', 'quatro', 'cinco', 'seis', 'sete',
  'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'catorze', 'quatorze', 'quinze',
  'dezesseis', 'dezessete', 'dezoito', 'dezenove', 'vinte', 'trinta', 'quarenta',
  'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa', 'cem', 'cento',
  'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos',
  'setecentos', 'oitocentos', 'novecentos', 'mil', 'milhao', 'milhoes',
  'bilhao', 'bilhoes', 'meia', 'meio',
])

/** Trecho precisa conter dígito OU número por extenso — impede citar "IPTU". */
function citationHasNumber(citation: string): boolean {
  if (/\d/.test(citation)) return true
  if (extractNumbersFromText(citation).length > 0) return true
  return normalizeForCitation(citation)
    .split(/[^a-z]+/)
    .some((tok) => tok.length > 0 && NUMBER_WORDS.has(tok))
}

export type CitationCheck =
  | { status: 'absent' }
  | { status: 'verified' }
  | { status: 'invalid' }

export type InstallmentSourceCheck =
  | { status: 'not_installment' }
  | { status: 'verified' }
  | { status: 'raw_verified' }
  | { status: 'absent' }
  | { status: 'invalid' }

/**
 * Confere a citação contra a mensagem do usuário DESTE turno.
 *
 * `extraSpaces` são representações alternativas da MESMA mensagem (texto antes
 * e depois das reescritas internas do sistema — normalizador de símbolo,
 * transcrição). Não é histórico, não é resposta da Axia, não é menu: ampliar o
 * lastro pra outros turnos enfraqueceria o guard.
 */
export function checkAmountSourceText(
  rawMessage: string | null | undefined,
  sourceText: string | null | undefined,
  extraSpaces?: Array<string | null | undefined>,
): CitationCheck {
  const citation = (sourceText ?? '').trim()
  if (!citation) return { status: 'absent' }
  const needle = normalizeForCitation(citation)
  if (!needle) return { status: 'invalid' }
  if (!citationHasNumber(citation)) return { status: 'invalid' }

  const haystacks = [rawMessage, ...(extraSpaces ?? [])]
    .map((t) => normalizeForCitation(t ?? ''))
    .filter((t) => t.length > 0)
  if (haystacks.length === 0) return { status: 'invalid' }
  if (haystacks.some((h) => h.includes(needle))) return { status: 'verified' }
  return { status: 'invalid' }
}


/**
 * Numerais por extenso aceitos como contagem de parcelas.
 * "parcelado em três vezes" precisa valer tanto quanto "3x".
 * Já normalizado sem acento (normalizeForCitation roda antes).
 */
const INSTALLMENT_WORD_FORMS: Record<number, string[]> = {
  2: ['dois', 'duas'],
  3: ['tres'],
  4: ['quatro'],
  5: ['cinco'],
  6: ['seis'],
  7: ['sete'],
  8: ['oito'],
  9: ['nove'],
  10: ['dez'],
  11: ['onze'],
  12: ['doze'],
  15: ['quinze'],
  18: ['dezoito'],
  20: ['vinte'],
  24: ['vinte e quatro'],
}

function citationHasInstallmentMarker(citation: string, installments: number): boolean {
  const normalized = normalizeForCitation(citation)
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // O numeral por extenso precisa CORRESPONDER ao `installments` extraído —
  // "três vezes" só valida installments === 3.
  const forms = [String(installments), ...(INSTALLMENT_WORD_FORMS[installments] ?? [])]
  const count = forms.map(escapeRe).join('|')
  // `x(?![\p{L}])` em vez de `x\b`: em "10x99,38" o `x` é seguido de dígito,
  // então `\b` não casa e o parcelamento colado ficava sem lastro (status absent).
  const marker = new RegExp(
    `(?:\\b(?:${count})\\s*x(?![\\p{L}])|\\b(?:${count})\\s*(?:vez(?:es)?|parcelas?|meses)\\b|\\b(?:em|de)\\s+(?:${count})\\s*(?:x(?![\\p{L}])|vez(?:es)?|parcelas?|meses)\\b)`,
    'iu',
  )

  return marker.test(normalized)
}


/**
 * Garante que `installments` veio de um trecho explícito de parcelamento.
 * O número solto dos centavos (ex.: "113 com 22") NÃO é evidência válida de
 * "22 parcelas" — precisa haver marcador como "22x", "22 vezes" ou "parcelado".
 */
export function checkInstallmentsSourceText(args: {
  rawMessage: string | null | undefined
  installments: number | null | undefined
  installmentsSourceText?: string | null
}): InstallmentSourceCheck {
  const installments = Number(args.installments ?? 0)
  if (!Number.isFinite(installments) || installments <= 1) return { status: 'not_installment' }

  const raw = (args.rawMessage ?? '').trim()
  const citation = (args.installmentsSourceText ?? '').trim()
  if (!citation) {
    if (raw && citationHasInstallmentMarker(raw, installments)) return { status: 'raw_verified' }
    return { status: 'absent' }
  }
  const haystack = normalizeForCitation(raw)
  const needle = normalizeForCitation(citation)
  if (!haystack || !needle || !haystack.includes(needle)) return { status: 'invalid' }
  if (!citationHasNumber(citation)) return { status: 'invalid' }
  if (!citationHasInstallmentMarker(citation, installments)) return { status: 'invalid' }
  return { status: 'verified' }
}


// PR 1 (Fix 30.00): aceita padrões pt-BR e en-US ambíguos.
// Regex cobre 3 formatos:
//   - pt-BR milhar+decimal:   1.500,00     (\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?)
//   - en-US milhar+decimal:   1,500.00     (\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?)
//   - decimal simples:        30.00 / 30,00 / 30
const NUMERIC_TOKEN_RE =
  /(?:R\$\s*|US\$\s*|\$\s*|€\s*)?(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?)/gi

/**
 * Parseia UM token numérico e devolve TODOS os candidatos plausíveis.
 * Casos ambíguos (só ponto ou só vírgula) geram 2 candidatos — o guard
 * aceita ancoragem por qualquer um deles, então usuários brasileiros que
 * digitam `30.00` (formato en-US por engano) não travam mais o pipeline.
 */
function parseCandidates(token: string): number[] {
  const t = token.replace(/\s/g, '')
  const hasDot = t.includes('.')
  const hasComma = t.includes(',')
  const out = new Set<number>()
  const push = (n: number) => {
    if (Number.isFinite(n) && n > 0) out.add(n)
  }

  if (hasDot && hasComma) {
    // Ambos presentes: quem vier por último é o decimal.
    const lastDot = t.lastIndexOf('.')
    const lastComma = t.lastIndexOf(',')
    if (lastComma > lastDot) {
      // pt-BR: 1.500,00 → 1500
      push(Number(t.replace(/\./g, '').replace(',', '.')))
    } else {
      // en-US: 1,500.00 → 1500
      push(Number(t.replace(/,/g, '')))
    }
  } else if (hasComma) {
    const parts = t.split(',')
    if (parts.length === 2 && parts[1].length <= 2) {
      // pt-BR decimal: 35,01 → 35.01
      push(Number(t.replace(',', '.')))
    } else if (parts.length === 2 && parts[1].length === 3) {
      // AMBÍGUO: 1,500 → en-US milhar (1500) ou pt-BR decimal (1.5)
      push(Number(t.replace(',', '')))
      push(Number(t.replace(',', '.')))
    } else {
      // en-US milhar múltiplo: 1,500,000
      push(Number(t.replace(/,/g, '')))
    }
  } else if (hasDot) {
    const parts = t.split('.')
    const last = parts[parts.length - 1]
    if (parts.length === 2 && last.length <= 2) {
      // AMBÍGUO: 30.00 → pt-BR milhar-quebrado (3000) ou en-US decimal (30)
      push(Number(t.replace('.', ''))) // pt-BR interpretation first
      push(Number(t))                    // en-US decimal
    } else if (parts.length === 2 && last.length === 3) {
      // AMBÍGUO: 1.500 → pt-BR milhar (1500) ou en-US decimal (1.5)
      push(Number(t.replace('.', '')))
      push(Number(t))
    } else {
      // pt-BR milhar múltiplo: 1.500.000
      push(Number(t.replace(/\./g, '')))
    }
  } else {
    push(Number(t))
  }
  return Array.from(out)
}

/** Extrai todos os tokens numéricos plausíveis do texto bruto. */
export function extractNumbersFromText(text: string | null | undefined): number[] {
  if (!text) return []
  const normalized = text
  const out: number[] = []
  let m: RegExpExecArray | null
  NUMERIC_TOKEN_RE.lastIndex = 0
  while ((m = NUMERIC_TOKEN_RE.exec(normalized)) !== null) {
    for (const n of parseCandidates(m[1])) out.push(n)
  }
  return out
}

/**
 * Fix 62 PR-B — Re-hidrata `intent.amount` a partir do texto bruto quando o
 * cache devolveu intent sem amount (strippado por design em intentCache.ts).
 *
 * Só injeta se o texto tem EXATAMENTE UM token numérico não-ambíguo — evita
 * chutar em "1500 previdencia / 2000 pessoal" ou "1.500" cru (que pode ser
 * decimal ou milhar).
 *
 * Retorna null quando 0 tokens, 2+ tokens ou token ambíguo.
 */
export function extractHydratableAmount(text: string | null | undefined): number | null {
  if (!text) return null
  const normalized = text
  const tokens: string[] = []
  NUMERIC_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = NUMERIC_TOKEN_RE.exec(normalized)) !== null) tokens.push(m[1])
  if (tokens.length !== 1) return null

  const t = tokens[0].replace(/\s/g, '')

  // Formatos claros com separador decimal `.dd` ou `,dd` (2 casas).
  if (/^\d{1,3}(?:[.,]\d{3})+[.,]\d{2}$/.test(t)) {
    // 1.500,00 (pt-BR) OU 1,500.00 (en-US): último separador é decimal.
    const lastDot = t.lastIndexOf('.')
    const lastComma = t.lastIndexOf(',')
    if (lastComma > lastDot) {
      return Number(t.replace(/\./g, '').replace(',', '.'))
    }
    return Number(t.replace(/,/g, ''))
  }
  if (/^\d+[.,]\d{2}$/.test(t)) {
    // 30.00 / 30,00 → 30
    return Number(t.replace(',', '.'))
  }
  if (/^\d+$/.test(t)) {
    return Number(t)
  }
  // Ambíguos (30.000, 1.500 sem sufixo dd, 1,500 sem sufixo dd): não injeta.
  return null
}

/** Texto tem número por extenso ("duzentos", "mil", "meia")? */
function textHasNumberWords(text: string): boolean {
  return normalizeForCitation(text)
    .split(/[^a-z]+/)
    .some((tok) => tok.length > 0 && NUMBER_WORDS.has(tok))
}

/**
 * Decide se o `amount` proposto pelo intent está ancorado na fala do usuário.
 *
 * A verificação acontece em ESPAÇO NUMÉRICO, não em espaço de string: notação
 * (símbolo de moeda, ponto × vírgula, espaço, caixa) nunca invalida lastro.
 *
 * Ordem:
 *   0) citação (`amountSourceText`) — literal OU por número;
 *   1) valor literal no texto;
 *   2) derivação por parcela (tolerância R$ 0,02).
 *
 * Três desfechos, via `evidence`:
 *   - `strong` → grava direto;
 *   - `weak`   → há valor na fala, mas divergente: o caller CONFIRMA (não pergunta do zero);
 *   - `none`   → não há valor nenhum: o caller pergunta o valor.
 */
export function assertAmountGrounded(args: {
  rawMessage: string | null | undefined
  amount: number
  installments?: number | null
  amountSourceText?: string | null
  /** Mesma mensagem, outra representação (pós-normalização/transcrição). */
  canonicalMessage?: string | null
}): AmountGroundingResult {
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

  // ── Passo 0 — citação da fonte do valor ────────────────────────────────
  const citation = checkAmountSourceText(raw, args.amountSourceText, [canonical])
  if (citation.status === 'verified' && targetValid) {
    return {
      grounded: true,
      found_numbers: numbers,
      matched_value: target,
      evidence: 'strong',
      reason: 'source_text_verified',
    }
  }
  // Citação que não casa como STRING ainda pode casar como NÚMERO — é o caso
  // de notação divergente ("$300,78" citado como "R$ 300,78"). Nunca é veto.
  if (citation.status === 'invalid' && targetValid) {
    const citationNumbers = extractNumbersFromText(args.amountSourceText ?? '')
    const citationMatchesTarget = citationNumbers.some((n) => Math.abs(n - target) <= tol)
    const textMatchesTarget = numbers.some((n) => Math.abs(n - target) <= tol)
    if (citationMatchesTarget && textMatchesTarget) {
      return {
        grounded: true,
        found_numbers: numbers,
        matched_value: target,
        evidence: 'strong',
        reason: 'source_text_number_match',
      }
    }
  }

  // Citação que não confere vira MOTIVO de telemetria, não veto: o desfecho
  // (confirmar × perguntar) é decidido pela evidência numérica abaixo.
  const citationFailed = citation.status === 'invalid'

  if (!targetValid) {
    return {
      grounded: false,
      found_numbers: numbers,
      evidence: numbers.length > 0 ? 'weak' : 'none',
      reason: citationFailed ? 'source_text_not_found' : 'amount_missing',
    }
  }

  if (numbers.length === 0) {
    // Sem dígito: só é "sem valor nenhum" se também não houver número por
    // extenso (áudio: "duzentos e cinquenta", "dois mil").
    const hasWords = spaces.some((t) => textHasNumberWords(t))
    return {
      grounded: false,
      found_numbers: [],
      evidence: hasWords ? 'weak' : 'none',
      reason: citationFailed || hasWords ? 'source_text_not_found' : 'no_numbers',
    }
  }

  // 1) bate direto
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

  // 2) derivável por parcela (parcela × N ou total ÷ N)
  const installments =
    args.installments && args.installments > 1 ? args.installments : null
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

  // Há valor na fala, mas não é o proposto → confirmação, nunca bloqueio seco.
  return {
    grounded: false,
    found_numbers: numbers,
    evidence: 'weak',
    reason: citationFailed ? 'source_text_not_found' : 'amount_missing',
  }

}

/**
 * Formata pergunta de clarification quando o amount não está ancorado.
 * Mantém o tom da Axia: curta, sem culpar a IA.
 */
export function buildAmountMissingQuestion(args: {
  description: string | null | undefined
  entryType: 'expense' | 'income'
  hasActiveLastEntry: boolean
}): string {
  const desc = (args.description ?? '').trim()
  const safeDesc = desc.length > 0 && desc.length <= 40 ? desc : null
  const verb = args.entryType === 'income' ? 'receber' : 'registrar'

  if (args.hasActiveLastEntry && safeDesc) {
    return `Não vi um valor na sua mensagem. Você quis _mudar a categoria do último lançamento pra *${safeDesc}*_, ou ${verb} um novo? Se for novo, me manda o valor (ex: _${safeDesc} 50_). 🧡`
  }
  if (safeDesc) {
    return `Qual valor você quer ${verb} pra *${safeDesc}*? Pode mandar só o número (ex: _${safeDesc} 50_). 🧡`
  }
  return `Não vi um valor na sua mensagem. Me manda no formato _<o quê> <valor>_ (ex: _uber 35_). 🧡`
}

/**
 * Evidência FRACA: há valor na fala, mas não é o que a IA propôs.
 *
 * Aqui perguntar "qual o valor?" seria burrice — o usuário já falou um número.
 * A Axia confirma o candidato mais provável em vez de recomeçar do zero.
 */
export function buildAmountConfirmationQuestion(args: {
  description: string | null | undefined
  entryType: 'expense' | 'income'
  candidates: number[]
}): string {
  const desc = (args.description ?? '').trim()
  const safeDesc = desc.length > 0 && desc.length <= 40 ? desc : null
  const label = args.entryType === 'income' ? 'receber' : 'registrar'
  const fmt = (n: number) =>
    n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  const uniq = Array.from(new Set(args.candidates.filter((n) => Number.isFinite(n) && n > 0)))
  if (uniq.length === 0) {
    return buildAmountMissingQuestion({
      description: args.description,
      entryType: args.entryType,
      hasActiveLastEntry: false,
    })
  }

  const alvo = safeDesc ? `*${safeDesc}*` : 'esse lançamento'
  if (uniq.length === 1) {
    return `Só pra eu não errar: o valor de ${alvo} é *R$ ${fmt(uniq[0])}*? Se for outro, me manda só o número. 🧡`
  }
  const opcoes = uniq.slice(0, 3).map((n, i) => `${['1️⃣', '2️⃣', '3️⃣'][i]} R$ ${fmt(n)}`).join('\n')
  return `Vi mais de um número na sua mensagem. Qual é o valor de ${alvo}?\n\n${opcoes}\n\nOu me manda o número certo. 🧡`
}

/**
 * Pergunta usada quando o parcelamento proposto NÃO tem fonte no texto.
 *
 * Incidente 30/07/2026: a copy antiga ecoava a alucinação ("É à vista ou em
 * *23x*?") e ainda afirmava um valor possivelmente truncado ("R$ 115,00"),
 * ensinando o erro pro usuário. A regra agora é: nunca repetir o número
 * inventado, nunca afirmar o valor como certo — pedir a confirmação do valor
 * (com o parcelamento junto, se existir) em UMA frase curta.
 */
export function buildInstallmentsUngroundedQuestion(args: {
  description: string | null | undefined
}): string {
  const desc = (args.description ?? '').trim()
  const safeDesc = desc.length > 0 && desc.length <= 40 ? desc : null
  const alvo = safeDesc ? `*${safeDesc}*` : 'esse lançamento'
  return `Fiquei na dúvida no valor de ${alvo}. Me confirma só o número — e o parcelamento, se tiver (ex: _115,23_ ou _115,23 em 3x_). 🧡`
}

