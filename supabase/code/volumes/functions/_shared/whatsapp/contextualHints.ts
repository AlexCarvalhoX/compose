/**
 * Contextual edit hint (Fix 21) — gera frase de exemplo realista usando
 * os nomes/cartões reais do batch ativo, em vez de hardcoded.
 *
 * Princípio: nunca prometer ao usuário uma capacidade fora do contexto dele.
 * Se o batch tem só 1 cartão, não sugerir "ou cancela o do Nubank" se Nubank
 * não está nos itens. Tudo gerado a partir do `items[]` real.
 *
 * NÃO interpreta intent — só formata exemplo. Invariante 0 mantido.
 */

import { isNeutralTitle } from './neutralTitle.ts'



export interface BatchHintItem {
  type?: 'expense' | 'income'
  card_name?: string | null
  description?: string | null
  amount_total?: number | null
}

function pickFirstDistinct<T>(items: T[], key: (it: T) => string | null | undefined): T | null {
  const seen = new Set<string>()
  for (const it of items) {
    const k = (key(it) || '').trim().toLowerCase()
    if (!k) continue
    if (seen.has(k)) continue
    seen.add(k)
    return it
  }
  return null
}

function pickSecondDistinct<T>(
  items: T[],
  key: (it: T) => string | null | undefined,
  firstKey: string,
): T | null {
  const seen = new Set<string>([firstKey.toLowerCase()])
  for (const it of items) {
    const k = (key(it) || '').trim().toLowerCase()
    if (!k) continue
    if (seen.has(k)) continue
    return it
  }
  return null
}

/**
 * Gera 2 linhas: "Quer ajustar?" + exemplo contextualizado com os itens reais.
 *
 * Estratégia:
 *  - Pega o 1º item com cartão distinto pra exemplo de "muda o do <cartão>".
 *  - Pega outro item (cartão ou descrição diferente) pra exemplo de "cancela ...".
 *  - Quando ambos faltam, cai num exemplo genérico mas referenciando o índice.
 */
export function buildContextualEditHint(items: BatchHintItem[], hasCards = true): string {
  // "cartão" só entra na dica quando a org tem cartão cadastrado e o lote não
  // é só de receitas (`contas_receber` não tem `credit_card_id`). Oferecer
  // edição de cartão onde não existe é prometer capacidade que o contexto não
  // entrega (Move E.1 / I.70).
  const onlyIncome = Array.isArray(items) && items.length > 0 && items.every((it) => it.type === 'income')
  const allowCards = hasCards && !onlyIncome
  const cardFields = hasCards ? (onlyIncome ? 'valor ou título' : 'valor, título ou cartão') : 'valor ou título'
  if (!items || items.length === 0) {
    return [
      `_✏️ Precisa ajustar algo? Me diz o que muda (${cardFields}) que eu confiro a alteração._`,
    ].join('\n')
  }

  // Item-alvo do exemplo de edição — preferimos um com cartão.
  const cardItem = pickFirstDistinct(items, (it) => it.card_name)
  const cardName = allowCards ? (cardItem?.card_name?.trim() || null) : null

  // Lançamento ÚNICO: número não existe pro usuário ("cancela 1" com um item
  // só) e pronome não diz o que some ("cancela esse"). A dica nomeia o próprio
  // lançamento, sem artigo masculino fixo ("o Farmácia" soava robótico).
  if (items.length === 1) {
    const name = shortName(items[0]?.description)
    if (name) {
      return `_✏️ Precisa ajustar *${name}*? Me diz o que muda (${cardFields}) ou "apaga ${name}"._`
    }
    return `_✏️ Precisa ajustar? Me diz o que muda (${cardFields}) ou "apaga esse lançamento"._`
  }

  // Constrói o exemplo. PR 7 — pra cancelamento, sempre sugerimos a sintaxe
  // numérica determinística ("cancela 1, 3 e 5") porque após o batch o
  // pipeline-v2 ativa o picker `batch_recorded` e a route `menu_numeric_multi`
  // resolve direto. Garantia: o que sugerimos é o que executamos.
  const editExample = cardName
    ? `o do ${cardName} é no outro cartão`
    : (items[0]?.description ? `muda a categoria do ${items[0].description.trim()}` : 'muda a categoria do 1')

  // Índices sempre distintos e existentes no lote (3 itens gerava "1, 3 e 3").
  const cancelExample = items.length > 3
    ? `cancela 1, 3 e ${items.length}`
    : items.length === 3 ? 'cancela 1, 2 e 3' : 'cancela 1 e 2'

  return `_✏️ Precisa ajustar? Me diz "${editExample}" ou "${cancelExample}" que eu acerto._`
}

/** Nome reconhecível do lançamento: preserva o título completo. */
function shortName(raw: string | null | undefined): string | null {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return null
  // Move I.22: rótulo de ausência não é nome. Chamar o lançamento de
  // "o Gasto sem detalhe" (e oferecer "apaga o Gasto sem detalhe") contradiz
  // o próprio recibo, que apaga esse rótulo da linha de identidade.
  if (isNeutralTitle(text)) return null

  return text
}

