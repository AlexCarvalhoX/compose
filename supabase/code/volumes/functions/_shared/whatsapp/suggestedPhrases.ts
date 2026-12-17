/**
 * Fix 34 — Helper de fonte ÚNICA pras frases que o BOT sugere ao usuário.
 *
 * REGRA DE OURO: nenhum arquivo de UI/render/alert hardcoda mais frases tipo
 * "liste as compras de X". Tudo passa por aqui — que lê do CAPABILITY_MAP.
 *
 * Vantagens:
 *   1. Adicionar/mudar frase = editar UMA capability → propaga em UI + prompt
 *      Gemini + teste guardião automaticamente.
 *   2. Toda frase sugerida tem few-shot equivalente garantido (Invariante 8 v16).
 *   3. Variações naturais ("me mostra os gastos de mercado") generalizam pelo
 *      Gemini a partir das anchors injetadas no prompt via capabilityMapRenderer.
 *
 * Interpolação suportada: `{categoria}`, `{cartao}`, `{valor}`, `{n}`, etc.
 * Use chaves curtas e snake_case-friendly. Variáveis ausentes ficam intactas.
 *
 * @see capabilityMap.ts → campo `suggested_phrases`
 * @see capabilityMapRenderer.ts → injeta no prompt do Gemini
 * @see suggested_phrases_have_intent_test.ts → teste guardião
 */

import { CAPABILITY_MAP } from './capabilityMap.ts'

/** Substitui `{var}` pelos valores fornecidos. Mantém placeholders ausentes. */
function interpolate(template: string, vars: Record<string, string | number | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (full, key) => {
    const v = vars[key]
    if (v === undefined || v === null || v === '') return full
    return String(v)
  })
}

/**
 * Retorna as frases sugeridas pra UMA capability, com vars interpoladas.
 *
 * @example
 *   getSuggestedPhrases('query.expenses_month', { categoria: 'mercado' })
 *   // → ["liste as compras de mercado", "me mostra os gastos de mercado"]
 */
export function getSuggestedPhrases(
  capabilityId: string,
  vars: Record<string, string | number | undefined> = {},
): string[] {
  const cap = CAPABILITY_MAP.find((c) => c.id === capabilityId)
  if (!cap?.suggested_phrases?.length) return []
  return cap.suggested_phrases.map((p) => interpolate(p, vars))
}

/**
 * Renderiza um footer canônico com 2-4 sugestões de frases extraídas das
 * capacidades passadas. Usado em alertas, recibos, copy de pós-registro.
 *
 * Formato: linha em itálico no padrão WhatsApp UX v15+.
 *
 * @example
 *   renderSuggestionFooter(
 *     ['query.expenses_month', 'query.category_breakdown', 'budget.suggest_limit'],
 *     { categoria: 'mercado' }
 *   )
 *   // → "_Quer "liste as compras de mercado", "compare com o mês passado" ou "sugira um limite realista pra mercado"? Fala do seu jeito._"
 */
export function renderSuggestionFooter(
  capabilityIds: string[],
  vars: Record<string, string | number | undefined> = {},
  options: { max?: number; intro?: string; outro?: string } = {},
): string {
  const max = options.max ?? 3
  const intro = options.intro ?? 'Quer'
  const outro = options.outro ?? 'Fala do seu jeito.'

  const phrases: string[] = []
  for (const id of capabilityIds) {
    const got = getSuggestedPhrases(id, vars)
    if (got.length) phrases.push(got[0]) // pega a 1ª variante de cada capability
    if (phrases.length >= max) break
  }
  if (!phrases.length) return ''

  const quoted = phrases.map((p) => `"${p}"`)
  let list: string
  if (quoted.length === 1) list = quoted[0]
  else if (quoted.length === 2) list = `${quoted[0]} ou ${quoted[1]}`
  else list = `${quoted.slice(0, -1).join(', ')} ou ${quoted[quoted.length - 1]}`

  return `_${intro} ${list}? ${outro}_`
}

/** Lista TODAS as capacidades que têm `suggested_phrases` (telemetria/debug). */
export function listCapabilitiesWithSuggestions(): Array<{ id: string; phrases: string[] }> {
  return CAPABILITY_MAP
    .filter((c) => c.suggested_phrases?.length)
    .map((c) => ({ id: c.id, phrases: c.suggested_phrases ?? [] }))
}
