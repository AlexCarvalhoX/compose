import { humanizeTaxonomyLabel } from '../_shared/whatsapp/textPolish.ts'

export interface InsightFact {
  text: string
  type: 'positive' | 'negative' | 'neutral' | 'warning'
}

function formatBRL(v: number): string {
  return 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export interface MonthlyInsightFactsInput {
  contasPagarCurrent: Array<{ valor?: number | string | null; categoria?: string | null; status?: string | null }>
  contasReceberCurrent: Array<{ valor?: number | string | null; categoria?: string | null; status?: string | null }>
  investments: Array<{ current_value?: number | string | null; initial_value?: number | string | null }>
  goals: Array<{ title?: string | null; target_amount?: number | string | null; current_amount?: number | string | null }>
  summaries: Array<{ period_date: string; total_despesas?: number | string | null }>
  categoryLabels?: Record<string, string>
}

export interface MonthlyInsightFactsResult {
  facts: InsightFact[]
  billsPaid: number
  billsPending: number
  billsOverdue: number
  incomeReceived: number
  incomePending: number
  totalExpenses: number
  expByCat: Record<string, number>
  topCategories: Array<[string, number]>
  sortedSummaries: Array<{ period_date: string; total_despesas?: number | string | null }>
}

function isCancelled(status: string | null | undefined): boolean {
  return String(status ?? '').trim().toLowerCase() === 'cancelado'
}

function resolveCategoryLabel(slug: string, categoryLabels?: Record<string, string>): string {
  const key = slug.trim()
  return categoryLabels?.[key] ?? categoryLabels?.[key.toLowerCase()] ?? humanizeTaxonomyLabel(key)
}

/**
 * Calcula fatos determinísticos do mês atual para `ai-insights`.
 * Exclui lançamentos com `status = 'cancelado'` em todas as somas e categorias.
 */
export function computeMonthlyInsightFacts(input: MonthlyInsightFactsInput): MonthlyInsightFactsResult {
  const contasPagarCurrent = (input.contasPagarCurrent ?? []).filter((cp) => !isCancelled(cp.status))
  const contasReceberCurrent = (input.contasReceberCurrent ?? []).filter((cr) => !isCancelled(cr.status))
  const investments = input.investments ?? []
  const goals = input.goals ?? []
  const summaries = input.summaries ?? []

  const billsPaid = contasPagarCurrent.filter((cp) => cp.status === 'pago').reduce((s, cp) => s + Number(cp.valor ?? 0), 0)
  const billsPending = contasPagarCurrent.filter((cp) => cp.status === 'pendente').reduce((s, cp) => s + Number(cp.valor ?? 0), 0)
  const billsOverdue = contasPagarCurrent.filter((cp) => cp.status === 'vencido').reduce((s, cp) => s + Number(cp.valor ?? 0), 0)
  const incomeReceived = contasReceberCurrent.filter((cr) => cr.status === 'recebido').reduce((s, cr) => s + Number(cr.valor ?? 0), 0)
  const incomePending = contasReceberCurrent.filter((cr) => cr.status === 'pendente').reduce((s, cr) => s + Number(cr.valor ?? 0), 0)

  const expByCat: Record<string, number> = {}
  for (const cp of contasPagarCurrent) {
    if (!cp.categoria) continue
    expByCat[cp.categoria] = (expByCat[cp.categoria] || 0) + Number(cp.valor ?? 0)
  }
  const totalExpenses = billsPaid + billsPending + billsOverdue
  const topCategories = Object.entries(expByCat)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .filter(([, v]) => v > 0)

  const portfolioValue = investments.reduce((s, inv) => s + Number(inv.current_value || 0), 0)
  const portfolioCost = investments.reduce((s, inv) => s + Number(inv.initial_value || 0), 0)
  const portfolioReturn = portfolioCost > 0 ? ((portfolioValue - portfolioCost) / portfolioCost) * 100 : 0

  const sortedSummaries = [...summaries].sort((a, b) => a.period_date.localeCompare(b.period_date))

  const facts: InsightFact[] = []

  if (incomeReceived > 0) {
    facts.push({ text: `Receitas recebidas este mês: ${formatBRL(incomeReceived)}.`, type: 'positive' })
  }
  if (incomePending > 0) {
    facts.push({ text: `Receitas pendentes este mês: ${formatBRL(incomePending)}.`, type: 'neutral' })
  }

  if (billsPaid > 0) {
    facts.push({ text: `Despesas pagas este mês: ${formatBRL(billsPaid)}.`, type: 'neutral' })
  }
  if (billsPending > 0) {
    facts.push({ text: `Despesas pendentes este mês: ${formatBRL(billsPending)}.`, type: 'warning' })
  }
  if (billsOverdue > 0) {
    facts.push({ text: `Despesas vencidas este mês: ${formatBRL(billsOverdue)}.`, type: 'negative' })
  }

  if (incomeReceived > 0 && billsPaid > 0) {
    const balance = incomeReceived - billsPaid
    facts.push({
      text: `Saldo efetivo do mês (recebido - pago): ${formatBRL(balance)}.`,
      type: balance >= 0 ? 'positive' : 'negative',
    })
  }

  if (topCategories.length > 0 && totalExpenses > 0) {
    const topCatText = topCategories
      .map(([cat, val]) => `${resolveCategoryLabel(cat, input.categoryLabels)}: ${formatBRL(val)} (${Math.round((val / totalExpenses) * 100)}%)`)
      .join('; ')
    facts.push({ text: `Maiores categorias de despesa este mês: ${topCatText}.`, type: 'neutral' })
  }

  if (sortedSummaries.length >= 2) {
    const latest = sortedSummaries[sortedSummaries.length - 1]
    const previous = sortedSummaries[sortedSummaries.length - 2]
    const expChange = (Number(latest.total_despesas) || 0) - (Number(previous.total_despesas) || 0)
    if (Math.abs(expChange) > 0) {
      facts.push({
        text: `Despesas ${expChange > 0 ? 'aumentaram' : 'diminuíram'} ${formatBRL(Math.abs(expChange))} em relação ao mês anterior.`,
        type: expChange > 0 ? 'negative' : 'positive',
      })
    }
  }

  if (investments.length > 0 && portfolioValue > 0) {
    facts.push({
      text: `Carteira de investimentos: ${formatBRL(portfolioValue)} (${portfolioReturn >= 0 ? '+' : ''}${portfolioReturn.toFixed(1)}% retorno). ${investments.length} ativo(s).`,
      type: portfolioReturn >= 0 ? 'positive' : 'negative',
    })
  }

  const activeGoals = goals.filter((g) => Number(g.target_amount ?? 0) > 0)
  if (activeGoals.length > 0) {
    const goalsText = activeGoals.slice(0, 2).map((g) => {
      const pct = Math.round((Number(g.current_amount ?? 0) / Number(g.target_amount ?? 1)) * 100)
      return `"${g.title}" ${pct}% concluída`
    }).join('; ')
    facts.push({ text: `Metas ativas: ${goalsText}.`, type: 'neutral' })
  }

  return {
    facts,
    billsPaid,
    billsPending,
    billsOverdue,
    incomeReceived,
    incomePending,
    totalExpenses,
    expByCat,
    topCategories,
    sortedSummaries,
  }
}
