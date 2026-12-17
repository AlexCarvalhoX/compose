/**
 * NÚMERO FALADO POR EXTENSO — verificação de FATO, nunca decisão de valor.
 *
 * Este módulo NÃO escolhe, corrige nem normaliza valor. Ele só responde a uma
 * pergunta objetiva: "o número que a IA decidiu foi dito nesta fonte?".
 *
 * Origem (03/09/2026, trace 757bc532): o áudio dizia "gastei trinta e quatro
 * com oitenta e sete para a empresa barbearia Elite". A IA decidiu certo
 * (34,87) mas devolveu a citação já em dígitos ("34,87"). A âncora procurou
 * esses dígitos numa fala que não tem nenhum dígito, descartou o item e o turno
 * inteiro morreu em falha genérica — a despesa nunca existiu.
 *
 * Valor por extenso e valor em dígito são o MESMO fato. Conferir que
 * "trinta e quatro com oitenta e sete" é 34,87 é aritmética da própria fonte,
 * não reinterpretação semântica.
 *
 * PROIBIDO usar este módulo para DEFINIR `amount` — o valor continua sendo o
 * que a IA decidiu (guard `tests/deno/whatsapp/amount-spoken-anchor.test.ts`).
 */

const UNIT: Record<string, number> = {
  zero: 0, um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5,
  seis: 6, meia: 6, sete: 7, oito: 8, nove: 9,
}

const TEENS: Record<string, number> = {
  dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15,
  dezesseis: 16, dezasseis: 16, dezessete: 17, dezassete: 17, dezoito: 18,
  dezenove: 19, dezanove: 19,
}

const TENS: Record<string, number> = {
  vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60,
  setenta: 70, oitenta: 80, noventa: 90,
}

const HUNDREDS: Record<string, number> = {
  cem: 100, cento: 100, duzentos: 200, duzentas: 200, trezentos: 300,
  trezentas: 300, quatrocentos: 400, quatrocentas: 400, quinhentos: 500,
  quinhentas: 500, seiscentos: 600, seiscentas: 600, setecentos: 700,
  setecentas: 700, oitocentos: 800, oitocentas: 800, novecentos: 900,
  novecentas: 900,
}

const SCALE = new Set(['mil'])
/** Palavras que continuam o mesmo número falado sem serem número. */
const JOINERS = new Set(['e', 'com', 'virgula', 'reais', 'real', 'centavos', 'centavo'])
/** Onde a parte inteira pode terminar e os centavos começarem. */
const SPLITTERS = new Set(['e', 'com', 'virgula', 'reais', 'real'])

function norm(raw: string): string {
  return (raw ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

function isNumberWord(token: string): boolean {
  return token in UNIT || token in TEENS || token in TENS || token in HUNDREDS || SCALE.has(token)
}

function parseBelowThousand(tokens: string[]): number | null {
  const clean = tokens.filter((t) => !JOINERS.has(t))
  if (!clean.length) return null
  let total = 0
  for (const t of clean) {
    if (t in HUNDREDS) total += HUNDREDS[t]
    else if (t in TENS) total += TENS[t]
    else if (t in TEENS) total += TEENS[t]
    else if (t in UNIT) total += UNIT[t]
    else return null
  }
  return total < 1000 ? total : null
}

function parseInteger(tokens: string[]): number | null {
  const clean = tokens.filter((t) => !JOINERS.has(t))
  if (!clean.length) return null
  const milIndex = clean.indexOf('mil')
  if (milIndex >= 0) {
    const before = clean.slice(0, milIndex)
    const after = clean.slice(milIndex + 1)
    if (after.includes('mil')) return null
    const thousands = before.length === 0 ? 1 : parseBelowThousand(before)
    const rest = after.length === 0 ? 0 : parseBelowThousand(after)
    if (thousands == null || thousands <= 0 || rest == null) return null
    return thousands * 1000 + rest
  }
  return parseBelowThousand(clean)
}

/**
 * Todos os números que a FONTE diz por extenso. Inclui a leitura inteira do
 * trecho e as leituras com centavos ("trinta e quatro com oitenta e sete").
 */
export function spokenNumbersIn(text: string): number[] {
  const tokens = [...(text ?? '').matchAll(/[\p{L}]+/gu)].map((m) => norm(m[0]))
  const found = new Set<number>()

  let i = 0
  while (i < tokens.length) {
    if (!isNumberWord(tokens[i])) {
      i++
      continue
    }
    // Trecho maximal de número falado: palavras de número e as ligações que
    // pertencem ao mesmo valor.
    let end = i
    for (let j = i; j < tokens.length; j++) {
      if (isNumberWord(tokens[j])) end = j
      else if (JOINERS.has(tokens[j])) continue
      else break
    }
    const run = tokens.slice(i, end + 1)

    const whole = parseInteger(run)
    if (whole != null && whole > 0) found.add(whole)

    // Parte inteira + centavos: quebra em cada ligação possível.
    for (let k = 1; k < run.length - 1; k++) {
      if (!SPLITTERS.has(run[k])) continue
      const left = parseInteger(run.slice(0, k))
      const right = parseInteger(run.slice(k + 1))
      if (left == null || left <= 0) continue
      if (right == null || right <= 0 || right > 99) continue
      found.add(Number((left + right / 100).toFixed(2)))
    }

    i = end + 1
  }

  return [...found]
}

/** O número decidido pela IA foi dito por extenso nesta fonte? */
export function isAmountSpokenIn(text: string, amount: number): boolean {
  if (!Number.isFinite(amount) || amount <= 0) return false
  const target = Number(amount.toFixed(2))
  return spokenNumbersIn(text).some((n) => Math.abs(n - target) < 0.005)
}
