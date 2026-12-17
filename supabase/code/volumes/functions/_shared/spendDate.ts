/**
 * Data do gasto — fonte única (I.58).
 * Compra no cartão vale pela data da COMPRA; o resto vale pelo vencimento.
 * Usada pela consulta por categoria do WhatsApp e pelo aviso de ritmo do recibo,
 * para que os dois números sejam o mesmo fato.
 */
export function spendDateOrFilter(start: string, endExclusive: string): string {
  return [
    `and(credit_card_id.not.is.null,data_compra.gte.${start},data_compra.lt.${endExclusive})`,
    `and(credit_card_id.is.null,data_vencimento.gte.${start},data_vencimento.lt.${endExclusive})`,
  ].join(',')
}

export function spendDateOf(r: { credit_card_id?: string | null; data_compra?: string | null; data_vencimento?: string | null }): string {
  return String((r.credit_card_id ? r.data_compra : null) ?? r.data_vencimento ?? '').slice(0, 10)
}

/** Uma compra = uma linha: parcelas da mesma série viram uma só, pelo total. */
export function groupSpendRows<T extends { id?: string; valor?: any; recurrence_group_id?: string | null; total_parcelas?: any; credit_card_id?: string | null }>(
  rows: T[],
): Array<T & { purchase_total: number; installments: number }> {
  const seen = new Map<string, T & { purchase_total: number; installments: number }>()
  for (const r of rows || []) {
    const parcelas = Number(r.total_parcelas || 0)
    // Só compra no CARTÃO vira uma linha pelo total; boleto/carnê sem cartão conta a parcela do mês.
    const isSeries = !!r.credit_card_id && !!r.recurrence_group_id && parcelas > 1
    const key = String((r.credit_card_id && r.recurrence_group_id) || (r.id ?? Math.random()))
    if (seen.has(key)) continue
    const valor = Number(r.valor || 0)
    seen.set(key, { ...r, purchase_total: isSeries ? valor * parcelas : valor, installments: isSeries ? parcelas : 1 })
  }
  return [...seen.values()]
}

/**
 * Compra feita NA SEMANA (resumo semanal): linha de fatura sem cartão e parcela
 * antiga trazida de fatura (parcela > 1 sem série) não são compras da semana —
 * a data de compra delas é a do envio da foto. Ficam só na fatura do mês.
 */
export function isWeekPurchase(r: { invoice_unlinked?: boolean | null; recurrence_group_id?: string | null; parcela_atual?: any }): boolean {
  if (r.invoice_unlinked) return false
  if (!r.recurrence_group_id && Number(r.parcela_atual || 0) > 1) return false
  return true
}

/**
 * Fatura que vence na semana vira UMA linha por cartão e vencimento, pelo
 * valor líquido (estorno desconta). Linha de fatura sem cartão vira
 * "Fatura sem cartão" — nunca uma conta avulsa por compra (caso 187 linhas).
 */
export function groupInvoiceRows(
  rows: Array<{ valor: number | string; data_vencimento: string; credit_card_id?: string | null }>,
  cardNames: Map<string, string>,
): Array<{ descricao: string; valor: number; data_vencimento: string }> {
  const groups = new Map<string, { descricao: string; valor: number; data_vencimento: string }>()
  for (const r of rows || []) {
    const card = r.credit_card_id || ''
    const key = `${card}|${r.data_vencimento}`
    const name = card ? (cardNames.get(card) ? `Fatura ${cardNames.get(card)}` : 'Fatura do cartão') : 'Fatura sem cartão'
    const g = groups.get(key) || { descricao: name, valor: 0, data_vencimento: r.data_vencimento }
    g.valor += Number(r.valor || 0)
    groups.set(key, g)
  }
  return [...groups.values()].map((g) => ({ ...g, valor: Math.round(g.valor * 100) / 100 })).filter((g) => g.valor > 0)
}
