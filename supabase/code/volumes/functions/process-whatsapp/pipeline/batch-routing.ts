import type { BatchParseResult } from './batch-multimodal-parser.ts'
import type { BatchDraftItem } from '../contracts/batch-draft.ts'

export type BatchReviewReason = 'batch_size' | 'ambiguity' | 'edit_intent' | 'missing_mapping' | 'low_confidence' | 'mixed_risk'

const EDIT_INTENT_PATTERN = /\b(altera|alterar|corrige|corrigir|edita|editar|muda|mudar|ajusta|ajustar|revisa|revisar|troca|trocar)\b/gi
// Confidence-first: 0.70 é o piso real. Acima disso registramos direto e oferecemos ajuste em NLP.
const LOW_CONFIDENCE_THRESHOLD = 0.70
// TETO DE LEITURA NO CHAT (regra de UX única, igual pra áudio, imagem e texto).
// Até MAX_BATCH_SIZE_BEFORE_REVIEW itens o recibo inteiro sai no WhatsApp — o cliente lê tudo lá.
// A partir de MAX_BATCH_SIZE_BEFORE_REVIEW + 1, registramos TUDO primeiro (registerFirst em
// batch-native.ts) e mandamos o Magic Link só como tela de conferência/edição.
// Não é salvaguarda de OCR nem gatilho de fragilidade: fragilidade real continua tendo gatilho
// próprio (low_confidence/missing_mapping/mixed_risk), independente do tamanho.
// Edição de lote tem regra própria (BATCH_EDIT_ESCALATION_SIZE), que vive na frente Edit.
const MAX_BATCH_SIZE_BEFORE_REVIEW = 20
// Volume de texto colado — só telemetria de flood, não altera roteamento.
const TEXT_HIGH_VOLUME_FLAG_AT = 12
// Acima desse tamanho, qualquer edição vai direto pro Magic Link (impraticável editar inline).
// FRENTE EDIT — não muda. Continua 4.
export const BATCH_EDIT_ESCALATION_SIZE = 4
// Se o usuário tentar editar em NLP e a IA não conseguir mapear N vezes, escala pro Magic Link
export const NLP_EDIT_FAIL_ESCALATION_THRESHOLD = 2

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

export function looksLikeCollapsedBatchDescription(description: string | null | undefined): boolean {
  if (!description) return false
  const text = description.toLowerCase()
  const amountSignals = countMatches(text, /\b\d+(?:[.,]\d+)?\s*(?:k|mil|milh[aã]o|milh[oõ]es)?\b/gi)
  const cardSignals = countMatches(text, /\b(nubank|inter|ita[uú]|bradesco|santander|c6|caixa|bb|digio)\b/gi)
  const flowSignals = countMatches(text, /\b(recebi|recebido|pix recebido|entrada|ganhei|paguei|comprei|gastei)\b/gi)
  const lineBreaks = countMatches(text, /\n+/g)
  return lineBreaks >= 1 || amountSignals >= 2 || (amountSignals >= 1 && (cardSignals + flowSignals) >= 2)
}

/**
 * Confidence-first: confiança real só é "baixa" se há sinal *combinado* de fragilidade.
 * Apenas confidence numérica baixa sem outros sintomas é só assumption — não bloqueia.
 *
 * Sinais que tornam a confiança realmente baixa:
 *  - confidence < threshold E (descrição vazia OU sem cartão em credit_card OU categoria genérica + descrição vaga)
 */
export function hasRealLowConfidence(item: BatchDraftItem): boolean {
  const conf = item.confidence ?? 1
  if (conf >= LOW_CONFIDENCE_THRESHOLD) return false

  const descMissing = !item.description?.trim()
  const isGenericExpense = item.type === 'expense' && (!item.category || item.category === 'outros')
  const isGenericIncome = item.type === 'income' && (!item.category || item.category === 'receita')
  const isGeneric = isGenericExpense || isGenericIncome
  const cardContextMissing = item.type === 'expense' && item.payment_context === 'credit_card' && !item.card_name && !item.credit_card_id

  // Confidence baixa sozinha não é gatilho — precisa estar combinada com outro sinal real.
  return descMissing || cardContextMissing || (isGeneric && (descMissing || conf < 0.55))
}

/**
 * Detecta se a única "assumption" do item é o fato do parser ter assumido o número como reais.
 * Esse caso NÃO deve disparar review — é uma assunção informativa, não uma incerteza real.
 */
function hasOnlyAmountAssumption(item: BatchDraftItem): boolean {
  if (!item.assumptions?.length) return false
  return item.assumptions.every((a) => /^Assumi\s+R?\$?\s*[\d.,]+\s+como/i.test(a))
}

export function assessBatchReviewNeed(args: {
  parsedBatch: BatchParseResult
  rawText?: string | null
  normalizedText?: string | null
  aiAction?: string | null
  aiTransactions?: unknown[] | null
  aiDescription?: string | null
}): { requiresReview: boolean; reason: BatchReviewReason | null; riskFlags: string[] } {
  const text = `${args.normalizedText || ''}\n${args.rawText || ''}`.trim().toLowerCase()
  const riskFlags = new Set<string>()
  const itemCount = args.parsedBatch.items.length
  const editIntent = EDIT_INTENT_PATTERN.test(text)
  if (editIntent) riskFlags.add('edit_intent')
  if (!args.parsedBatch.ok) riskFlags.add('parser_not_ok')

  let realLowConfidenceCount = 0
  let missingMappingWithFragilityCount = 0
  let missingCardMappingCount = 0
  const typeSet = new Set<string>()

  for (const item of args.parsedBatch.items) {
    typeSet.add(item.type)
    if (hasRealLowConfidence(item)) realLowConfidenceCount += 1

    const isGenericCategory = !item.category
      || (item.type === 'expense' && item.category === 'outros')
      || (item.type === 'income' && item.category === 'receita')
    const descMissing = !item.description?.trim()

    // missing_mapping só vira gatilho se categoria genérica E descrição vazia
    // (categoria "outros" com descrição "uber" + valor + cartão é OK pra registrar direto).
    if (isGenericCategory && descMissing) {
      missingMappingWithFragilityCount += 1
    }
    if (item.type === 'expense' && item.payment_context === 'credit_card' && !item.card_name && !item.credit_card_id) {
      riskFlags.add('missing_card_mapping')
      missingCardMappingCount += 1
    }
    if (descMissing) riskFlags.add('missing_description')
    if (hasOnlyAmountAssumption(item)) riskFlags.add('amount_assumption_only')
  }

  if (realLowConfidenceCount > 0) riskFlags.add('low_confidence_real')
  if (missingMappingWithFragilityCount > 0) riskFlags.add('missing_mapping')
  if (typeSet.size > 1 && realLowConfidenceCount > 0) riskFlags.add('mixed_types_low_confidence')
  // collapsed_description só sinaliza pra lotes 4+ — em lote pequeno é normal.
  if (looksLikeCollapsedBatchDescription(args.aiDescription) && itemCount >= 4) riskFlags.add('collapsed_description')

  // edit_intent: usuário pediu pra editar — sempre vira review.
  if (editIntent) return { requiresReview: true, reason: 'edit_intent', riskFlags: Array.from(riskFlags) }

  // Teto único de leitura no chat: até 20 itens o recibo sai inteiro no WhatsApp.
  // 21+ → registra tudo (registerFirst) e manda o Magic Link de conferência.
  // Vale igual pra áudio, imagem e texto — mesmo lote, mesmo comportamento.
  const batchSource = args.parsedBatch.source
  if (batchSource === 'text' && itemCount >= TEXT_HIGH_VOLUME_FLAG_AT) {
    // Telemetria: texto grande colado. Útil pra auditar abuso/flood. Não altera roteamento.
    riskFlags.add('text_high_volume')
  }
  if (itemCount > MAX_BATCH_SIZE_BEFORE_REVIEW) {
    return { requiresReview: true, reason: 'batch_size', riskFlags: Array.from(riskFlags) }
  }

  // missing_mapping com fragilidade real (descrição vazia em todos esses casos).
  if (missingMappingWithFragilityCount > 0) {
    return { requiresReview: true, reason: 'missing_mapping', riskFlags: Array.from(riskFlags) }
  }

  // low_confidence: só dispara quando a confiança baixa vem combinada com outro sinal real.
  if (realLowConfidenceCount > 0) return { requiresReview: true, reason: 'low_confidence', riskFlags: Array.from(riskFlags) }

  // mixed_risk: cartão de crédito sem nome em lote misto.
  if (missingCardMappingCount > 0 && itemCount > 1) {
    return { requiresReview: true, reason: 'mixed_risk', riskFlags: Array.from(riskFlags) }
  }
  if (riskFlags.has('mixed_types_low_confidence')) {
    return { requiresReview: true, reason: 'mixed_risk', riskFlags: Array.from(riskFlags) }
  }
  if (riskFlags.has('collapsed_description') && itemCount > 1) {
    return { requiresReview: true, reason: 'ambiguity', riskFlags: Array.from(riskFlags) }
  }
  return { requiresReview: false, reason: null, riskFlags: Array.from(riskFlags) }
}

export function shouldPromoteBatchDraft(args: {
  parsedBatch: BatchParseResult
  aiAction?: string | null
  aiTransactions?: unknown[] | null
  aiDescription?: string | null
  rawText?: string | null
  normalizedText?: string | null
}): boolean {
  return assessBatchReviewNeed(args).requiresReview
}
