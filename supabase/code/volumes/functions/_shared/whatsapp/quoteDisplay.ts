/**
 * Citação lida da fonte NUNCA vai crua pro usuário.
 *
 * Incidente 05/08/2026: o print da Havan trazia "Sic\t\t\toob" (OCR quebrou o
 * nome do emissor em colunas) e a pergunta do cartão saiu literalmente
 * `Li *Sic        oob* nessa compra` — parece amador e ainda escreve errado o
 * nome do banco.
 *
 * Aqui só HIGIENIZAMOS o que já foi lido: nada é inventado, nada é traduzido.
 */

/** Colapsa espaços internos que o OCR inseriu no MEIO de uma palavra. */
function healBrokenWord(text: string): string {
  // "Sic   oob" → "Sicoob": fragmentos curtos e colados por espaço largo,
  // sem nenhum deles ser palavra completa (>= 4 letras) do lado esquerdo.
  return text.replace(/([A-Za-zÀ-ÿ]{1,3})\s{2,}([a-zà-ÿ]{2,})/g, '$1$2')
}

/**
 * Devolve a citação pronta pra exibição, ou `null` quando o que sobra é ruído
 * (só símbolos/dígitos) e a mensagem deve usar a abertura genérica.
 */
export function sanitizeQuoteForDisplay(raw: unknown, maxLen = 40): string | null {
  let text = String(raw ?? '')
  if (!text.trim()) return null
  text = text.replace(/[\r\n\t]+/g, ' ')
  text = healBrokenWord(text)
  text = text.replace(/\s{2,}/g, ' ').trim()
  text = text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').trim()
  if (!text) return null
  // Precisa ter letra: "509,92" ou "—" não é citação legível de cartão.
  if (!/\p{L}/u.test(text)) return null
  if (text.length > maxLen) text = `${text.slice(0, maxLen - 1).trimEnd()}…`
  return text
}
