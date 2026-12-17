/**
 * Tópicos de consulta — fonte ÚNICA.
 *
 * O schema da ferramenta `query_finances`, o validador do resolver e o
 * `QueryIntentSchema` leem daqui. Lista paralela = tópico que o modelo devolve
 * e o sistema não sabe executar.
 */
export const QUERY_TOPIC_LIST = [
  'balance', 'expenses_month', 'income_month', 'budget',
  'card_invoice', 'upcoming_bills', 'category_breakdown',
  'goals', 'investments', 'help',
  'subcategories_list', 'categories_list', 'cards_list', 'recent_entries',
  'cashflow', 'month_summary', 'entries_review', 'savings_insight',
] as const

export type TurnQueryTopic = typeof QUERY_TOPIC_LIST[number]

export const QUERY_TOPICS = new Set<string>(QUERY_TOPIC_LIST)
