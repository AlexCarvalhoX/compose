/**
 * Move I.22 — o rótulo de AUSÊNCIA de objeto tem UMA definição.
 *
 * "Gasto sem detalhe" / "Recebimento sem detalhe" não é identidade: é a marca
 * de que a fonte não nomeou objeto (plano mestre, Move I.13). Quando cada
 * camada decide isso por conta própria, o sistema se contradiz na mesma
 * mensagem — o recibo apagava o rótulo da L1 enquanto a dica de ajuste o
 * imprimia como se fosse o nome ("apaga o Gasto sem detalhe", 26/08/2026).
 */

const NEUTRAL_TITLE_RX = /^(gasto|recebimento|lançamento|lancamento)\s+sem\s+detalhe$/i

export const NEUTRAL_TITLE_EXPENSE = 'Gasto sem detalhe'
export const NEUTRAL_TITLE_INCOME = 'Recebimento sem detalhe'

/** Verdadeiro quando a descrição é o rótulo de ausência, não um objeto dito. */
export function isNeutralTitle(description: string | null | undefined): boolean {
  return NEUTRAL_TITLE_RX.test(String(description ?? '').trim())
}

/**
 * Verdadeiro quando a classificação também não achou casa própria — L1
 * genérica ou L2 ausente/genérica. Só nesse estado a dica educativa de
 * "sem detalhe" fala a verdade sobre o destino do lançamento.
 */
export function isGenericClassification(
  category: string | null | undefined,
  subcategory?: string | null,
): boolean {
  const cat = String(category ?? '').trim().toLowerCase()
  if (!cat) return true
  if (!/^outros?$|^outras?$/.test(cat)) return false
  const sub = String(subcategory ?? '').trim().toLowerCase()
  return !sub || /sem detalhe|sem categoria|sem subcategoria|^geral$|^outros?$/.test(sub)
}
