/**
 * Trilha BR — re-exporta os parsers pt-BR atuais sem nenhuma alteração.
 *
 * ESTE ARQUIVO É CONGELADO. Alterações aqui exigem PR `BR-BREAKING` e
 * atualização do snapshot `.lovable/snapshots/whatsapp-pre-intl/`.
 */

export {
  assertAmountGrounded,
  extractNumbersFromText,
  extractHydratableAmount,
  buildAmountMissingQuestion,
  type AmountGroundingResult,
} from '../../../process-whatsapp/pipeline/execute/_helpers/amountGrounding.ts'

export {
  normalizeAmountWords,
  type AmountWordsResult,
  type AmountWordsCorrection,
} from '../../whatsapp/amountWords.ts'

export {
  normalizeFinancialText,
  getCanonicalCardName,
  getKnownLexicon,
  type SemanticCorrection,
  type SemanticNormalizationResult,
} from '../../whatsapp/semantic-normalizer.ts'
