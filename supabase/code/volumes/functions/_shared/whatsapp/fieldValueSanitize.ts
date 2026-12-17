/**
 * Higienização de valores de campo vindos da IA / do usuário.
 *
 * Contexto: quando o usuário separa vários pedidos numa mensagem só
 * ("muda categoria pra Alimentação\ troca cartão pro Nubank\ vence dia 25"),
 * o delimitador pode grudar no valor extraído ("Alimentação\"). Sem limpeza,
 * o termo não casa com o catálogo e a pergunta devolvida ao usuário exibe o
 * lixo de pontuação.
 *
 * Regra: só pontuação de BORDA é removida. Nada no miolo do termo é tocado
 * (preserva "Casa & Jardim", "Saúde/Bem-estar" digitado de propósito é raro e
 * a borda é o único ponto de vazamento observado).
 */

const EDGE_PUNCT = /^[\s\\/|;~,.:+•·\-–—"'`´“”‘’(){}\[\]]+|[\s\\/|;~,.:+•·\-–—"'`´“”‘’(){}\[\]]+$/g

export function sanitizeFieldValue(input: string | null | undefined): string {
  if (input === null || input === undefined) return ''
  return String(input).replace(EDGE_PUNCT, '').trim()
}

/** Delimitadores que separam múltiplos pedidos dentro da mesma mensagem. */
export const MULTI_REQUEST_DELIMITERS = ['\\', '/', ';', '|', '+', '\n'] as const
