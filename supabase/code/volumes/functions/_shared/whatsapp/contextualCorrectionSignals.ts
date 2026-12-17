/**
 * Detector de SINAIS DE CORREÇÃO contextual ao último lançamento.
 *
 * Não classifica. Não decide ação. Só responde: "esta mensagem TEM CARA
 * de ser uma correção do último lançamento ativo?". Resposta vai pra:
 *   - guarda anti-Fix-51 (impede sintetizar novo expense)
 *   - trilho prioritário de edição contextual (microclarificação específica)
 *
 * Filosofia:
 * - Determinístico, sem IA, sem rede.
 * - Conservador: só dispara quando há sinais fortes.
 * - Idempotente: input → output sem efeito colateral.
 *
 * Sinais considerados:
 *   1) Verbo/expressão de correção/ajuste ("muda", "troca", "corrige", "altera",
 *      "ajusta", "edita", "era", "não é", "deveria", "esqueci", "na verdade").
 *   2) Termos de parcelamento ("parcela", "parcelas", "Nx", "em N vezes",
 *      "valor da parcela", "cada parcela", "por parcela", "à vista", "total").
 *   3) Termo de tipo/categoria/cartão ("categoria", "subcategoria", "no cartão",
 *      "cartão Inter", "valor", "descrição").
 *   4) Match numérico forte com o valor do último lançamento (mesmo número exato).
 *
 * O caller decide o que fazer com cada sinal.
 */

export interface ContextualCorrectionSignals {
  hasCorrectionVerb: boolean
  mentionsInstallments: boolean
  mentionsInstallmentValueClaim: boolean      // "é o valor da parcela", "valor de cada parcela"
  mentionsTotalValueClaim: boolean            // "é o valor total", "no total", "à vista"
  mentionsFieldKeyword: boolean               // categoria/subcategoria/cartão/descrição/valor
  matchesLastEntryAmount: boolean
  detectedInstallmentsTotal: number | null    // ex: "21x" → 21
  /** Verdadeiro quando QUALQUER sinal estrutural de correção contextual existe. */
  isLikelyContextualCorrection: boolean
}

interface DetectArgs {
  text: string
  lastEntryAmount?: number | null
}

const VERB_PATTERNS = [
  /\b(muda|mude|mudar|troca|troque|trocar|altera|altere|alterar|corrige|corrigir|ajusta|ajuste|ajustar|edita|edite|editar|recategoriza|recategorizar|atualiza|atualize|atualizar|remove|remover)\b/i,
  /\b(era|n[ãa]o\s+é|n[ãa]o\s+era|deveria|devia|esqueci|na\s+verdade|isso\s+(é|era))\b/i,
]

const INSTALLMENT_KEYWORDS = /\b(parcel[ae]s?|parcelad[oa]s?|à\s+vista|a\s+vista)\b/i
const INSTALLMENT_FORMAT = /\b(\d{1,3})\s*(?:x|vezes|parcelas)\b/i
const INSTALLMENT_VALUE_CLAIM =
  /\b(valor\s+(?:da|de\s+cada|por)\s+parcela|cada\s+parcela|por\s+parcela|por\s+m[êe]s|valor\s+da\s+presta[cç][ãa]o)\b/i
const TOTAL_VALUE_CLAIM =
  /\b(valor\s+total|no\s+total|total\s+da\s+compra|à\s+vista|a\s+vista|cheio|inteiro)\b/i
const FIELD_KEYWORDS =
  /\b(categoria|subcategoria|cart[ãa]o|descri[cç][ãa]o|valor|conta|forma\s+de\s+pagamento)\b/i

export function detectContextualCorrectionSignals(
  args: DetectArgs,
): ContextualCorrectionSignals {
  const text = (args.text ?? '').trim()
  const empty: ContextualCorrectionSignals = {
    hasCorrectionVerb: false,
    mentionsInstallments: false,
    mentionsInstallmentValueClaim: false,
    mentionsTotalValueClaim: false,
    mentionsFieldKeyword: false,
    matchesLastEntryAmount: false,
    detectedInstallmentsTotal: null,
    isLikelyContextualCorrection: false,
  }
  if (!text) return empty

  const hasCorrectionVerb = VERB_PATTERNS.some((re) => re.test(text))

  const installmentFmtMatch = text.match(INSTALLMENT_FORMAT)
  const detectedInstallmentsTotal = installmentFmtMatch
    ? Math.max(0, Math.min(999, parseInt(installmentFmtMatch[1], 10)))
    : null

  const mentionsInstallments =
    INSTALLMENT_KEYWORDS.test(text) || !!installmentFmtMatch
  const mentionsInstallmentValueClaim = INSTALLMENT_VALUE_CLAIM.test(text)
  const mentionsTotalValueClaim = TOTAL_VALUE_CLAIM.test(text)
  const mentionsFieldKeyword = FIELD_KEYWORDS.test(text)

  let matchesLastEntryAmount = false
  if (typeof args.lastEntryAmount === 'number' && Number.isFinite(args.lastEntryAmount) && args.lastEntryAmount > 0) {
    const target = Number(args.lastEntryAmount)
    const numericMatches = text.match(/\d{1,6}(?:[.,]\d{1,2})?/g) ?? []
    for (const raw of numericMatches) {
      const n = Number(raw.replace(/\./g, '').replace(',', '.'))
      if (!Number.isFinite(n)) continue
      // tolerância de centavos
      if (Math.abs(n - target) <= 0.05) {
        matchesLastEntryAmount = true
        break
      }
    }
  }

  const isLikelyContextualCorrection =
    // verbo de correção isolado já é forte
    hasCorrectionVerb ||
    // claim explícito sobre parcela vs total é correção quase sempre
    mentionsInstallmentValueClaim ||
    mentionsTotalValueClaim ||
    // formato de parcelamento curto + valor coincidente é correção
    (mentionsInstallments && matchesLastEntryAmount) ||
    // referência explícita ao campo + valor do último item
    (mentionsFieldKeyword && matchesLastEntryAmount)

  return {
    hasCorrectionVerb,
    mentionsInstallments,
    mentionsInstallmentValueClaim,
    mentionsTotalValueClaim,
    mentionsFieldKeyword,
    matchesLastEntryAmount,
    detectedInstallmentsTotal,
    isLikelyContextualCorrection,
  }
}

/**
 * Fix 56.1 — sinais FRACOS de correção. Conservador.
 *
 * Detecta intenção genérica de "tem algo errado, ajusta isso aí" SEM dizer o
 * que é. Usado APENAS como rede de segurança quando:
 *   1) há um <LANCAMENTO_ATIVO> vivo (TTL 10min)
 *   2) o Gemini devolveu clarification GENÉRICA (value_only, partial_*)
 *   3) o texto é curto e tem essa cara de "tá errado, conserta"
 *
 * Quando os 3 batem, o pipeline TROCA o template genérico por um cirúrgico
 * ancorado no item ativo. NÃO substitui a decisão da IA — só melhora a copy
 * da pergunta nos casos onde a IA admitiu que não sabe.
 *
 * Padrões cobertos:
 *   - "tá errado", "isso tá errado", "errado", "não é assim"
 *   - "ajusta isso", "ajusta aí", "corrige aí", "conserta isso"
 *   - "muda essa porcaria", "muda isso aí", "troca aí"
 *   - "não foi assim", "não era pra ser assim"
 *
 * NÃO inclui: verbos com objeto claro ("muda categoria", "troca valor") —
 * esses já são pegos por hasCorrectionVerb + mentionsFieldKeyword e fluem
 * pelo trilho de edição direto.
 */
const WEAK_CORRECTION_PATTERNS = [
  /\b(t[áa]\s+errad[oa]|errad[oa]|n[ãa]o\s+(é|foi|era)\s+assim|n[ãa]o\s+era\s+isso)\b/i,
  /\b(ajusta|corrige|conserta|arruma|muda|troca|altera)\s+(isso|aí|essa|esse|esses|essas|aqui)\b/i,
  /\b(essa|esse)\s+(porcaria|coisa|m[eé]rda|treco|bagulho)\b/i,
  /\b(refaz|refaça|refazer|tira|tirar|remove|removeu)\s+(isso|aí|essa|esse)\b/i,
]

export function hasWeakCorrectionSignal(text: string): boolean {
  if (!text) return false
  const t = text.trim()
  if (t.length === 0 || t.length > 80) return false
  return WEAK_CORRECTION_PATTERNS.some((re) => re.test(t))
}
