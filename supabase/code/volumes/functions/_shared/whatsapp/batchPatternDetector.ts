/**
 * PR-C — Strong Batch Pattern Detector (multi-linha texto)
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Espelho do `detectStrongExpensePattern` (Fix 56.27) mas para LOTE.
 *
 * Caso real (Falha 3 do print do Elcio, 22/06/2026):
 *   user envia 9 linhas tipo "100 reais de gasolina / 150 crock barbeiro / ..."
 *   IA classifier vê smalltalk → free-chat → "Não captei totalmente"
 *
 * Esta função é usada nos guards anti-leak de V2 (smalltalk + freechat) e
 * num pre-stage opcional do V3 pra recuperar batches que escaparam do
 * classifier ou do batchAiParse.
 *
 * Garantias:
 * - NUNCA matcheia se ≥30% das linhas têm verbo de query/cancelamento.
 * - Threshold default: ≥3 linhas com (valor, descrição) → batch_strong.
 * - 2 linhas → batch_weak (caller decide se aceita).
 * - Conector "porque/pois" divide linha em 2 sub-itens.
 *
 * Pure function. Sem I/O, sem deps externas.
 */

const QUERY_VERB_RX =
  /\b(list[ae]r?|mostr[ae]|exib[ae]|compar[ae]r?|qual|quanto|quais|sugir[ae]|sugere|sugerir|me\s+mostra|me\s+diga|me\s+diz|saldo|fatura|or[çc]amento|meta|sonho)\b/i

const CANCEL_RX =
  /^\s*(cancel(?:a|ar|e)?|apag(?:a|ar|ue)?|remov(?:e|er)?|delet(?:a|ar|e)?|exclu(?:i|ir|a)?)\b/i

// Conectores que dividem uma linha em 2 sub-itens.
// Ex.: "Gastei 2867 aluguel porque teve multa de 260" → 2 itens.
const SPLIT_CONNECTORS_RX = /\s+(porque|por\s+que|pois|j[áa]\s+que|sendo|incluindo|mais|e\s+também)\s+/i

const STOPWORDS_RX =
  /^(de|da|do|no|na|em|um|uma|para|pra|com|por|que|como|isso|aqui|ali|mais|menos|reais?|conto|pila|pau|paus|essa|esse|aquela|aquele|fatura|conta|cartao|cartão|teve|tinha|foi|tem|ter|o|a|os|as|meu|minha|meus|minhas|seu|sua)$/i

export interface BatchItem {
  amount: number
  description: string
  raw_line: string
  // PR-C — campos opcionais propagados desde BatchDraftItem (AI parser) até
  // batchAutoRegister. Permite preservar observation, categoria já resolvida
  // pela IA, parcelas, cartão e roteamento income/expense.
  type?: 'expense' | 'income'
  observation?: string | null
  category?: string | null
  subcategory?: string | null
  installments?: number | null
  amount_source_text?: string | null
  installments_source_text?: string | null
  /** Parcelamento removido pelo guard — precisa virar aviso ao usuário. */
  installments_unconfirmed?: boolean | null
  /** Fix 66 — item visto por só uma das leituras do áudio. */
  needs_confirmation?: boolean | null

  card_name?: string | null
  confidence?: number | null
}

export interface StrongBatchDetection {
  matched: boolean
  strength?: 'strong' | 'weak'
  items?: BatchItem[]
  reason?: string
  total_lines?: number
  amount_lines?: number
}

/**
 * Tenta extrair (amount, description) de uma string.
 * Aceita "100 reais de gasolina", "150 crock barbeiro", "R$ 85 conta de água",
 * "1.500,00 mercado", "ração 92". Devolve null se não casar.
 */
function parseLineItem(line: string): BatchItem | null {
  const clean = line.trim()
  if (clean.length < 4) return null

  // Match primeiro número plausível (10 a 9_999_999). Aceita 1500, 1.500, 1.500,00, 100,50.
  // Captura grupos: [full, integer-part, decimal-part?]
  const numRx = /(?:r\$\s*)?(\d{1,3}(?:[.\s]\d{3})*(?:[.,]\d{2})?|\d{2,})/i
  const m = clean.match(numRx)
  if (!m) return null

  const numStr = m[1]
  // Normaliza pt-BR pra Number: remove separadores de milhar, troca vírgula por ponto.
  const normalized = numStr
    .replace(/\./g, '_')      // 1.500 → 1_500
    .replace(/,/g, '.')       // 1_500,00 → 1_500.00
    .replace(/_/g, '')        // 1_500.00 → 1500.00
  const amount = Number(normalized)
  if (!Number.isFinite(amount) || amount < 10 || amount > 9_999_999) return null

  // Descrição = tudo que sobra (antes + depois do número), removendo "reais"/"R$".
  const before = clean.slice(0, m.index ?? 0).trim()
  const after = clean.slice((m.index ?? 0) + m[0].length).trim()
  const descRaw = `${before} ${after}`.replace(/\b(reais?|r\$)\b/gi, ' ').trim()
  const descTokens = descRaw
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((t) => t.length >= 2 && !STOPWORDS_RX.test(t))

  if (descTokens.length === 0) return null
  const description = descTokens.join(' ').slice(0, 80)
  return { amount, description, raw_line: clean }
}

/**
 * Detecta lote multi-linha. Caller decide threshold:
 *   strength === 'strong' (≥3 itens) → seguro pra auto-route
 *   strength === 'weak'   (2 itens)  → pedir confirmação
 */
export function detectStrongBatchPattern(args: {
  text: string
  minStrong?: number
  minWeak?: number
}): StrongBatchDetection {
  const minStrong = args.minStrong ?? 3
  const minWeak = args.minWeak ?? 2
  const text = (args.text ?? '').trim()
  if (!text) return { matched: false, reason: 'empty' }

  // Quebra por novas linhas E por conectores ("porque/pois").
  const rawLines = text
    .split(/\r?\n+/)
    .flatMap((l) => l.split(SPLIT_CONNECTORS_RX).map((p, i, arr) => (i % 2 === 0 ? p : ''))) // mantém só os pedaços, descarta o conector capturado
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  if (rawLines.length === 0) return { matched: false, reason: 'no_lines' }

  // Bloqueio se predominantemente query/cancel
  let queryHits = 0
  for (const l of rawLines) {
    if (QUERY_VERB_RX.test(l) || CANCEL_RX.test(l)) queryHits++
  }
  if (queryHits / rawLines.length >= 0.3) {
    return { matched: false, reason: 'too_many_query_or_cancel_lines', total_lines: rawLines.length }
  }

  const items: BatchItem[] = []
  for (const l of rawLines) {
    const it = parseLineItem(l)
    if (it) items.push(it)
  }

  if (items.length >= minStrong) {
    return {
      matched: true,
      strength: 'strong',
      items,
      total_lines: rawLines.length,
      amount_lines: items.length,
    }
  }
  if (items.length >= minWeak) {
    return {
      matched: true,
      strength: 'weak',
      items,
      total_lines: rawLines.length,
      amount_lines: items.length,
    }
  }
  return {
    matched: false,
    reason: `insufficient_items_${items.length}`,
    total_lines: rawLines.length,
    amount_lines: items.length,
  }
}
