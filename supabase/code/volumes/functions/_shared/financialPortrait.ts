// deno-lint-ignore-file no-explicit-any
/**
 * Retrato financeiro factual — fonte ÚNICA para conselho de economia no
 * WhatsApp (`savings_insight`) e no Assistente web (`ai-chat`).
 *
 * Só calcula fatos reais do banco (via `fetchAllRows`, nunca trunca em 1.000).
 * Nenhuma decisão de texto criativo nem lista de palavras mágicas: agrupa
 * categorias, compara meses anteriores, ordena dívidas parceladas pelo menor
 * saldo restante (estratégia Snowball da DebtPayoffCalculator), projeta ganho
 * em metas ativas e determina o nível real de dados da pessoa (0 a 4).
 */

import { todayBRT, currentMonthBRT } from './dateUtils.ts'
import { fetchAllRows } from './fetchAllRows.ts'
import { normalizeCategoriaSlug } from './categorySlug.ts'

export type PortraitLevel = 0 | 1 | 2 | 3 | 4

export interface PortraitCategory {
  slug: string
  label: string
  total: number
  count: number
  pct_of_expenses: number
  pct_of_income: number | null
  prev_months_avg: number | null
  delta_vs_avg_pct: number | null
}

export interface PortraitCommitment {
  description: string
  category: string
  monthly_amount: number
  remaining_installments: number
  remaining_balance: number
  is_series: boolean
}

export interface PortraitGroupedItem {
  description: string
  amount: number
  pct_of_expenses: number
  category_label: string
  reason: 'multi_term_high_share' | 'generic_category_high_share'
}

export interface PortraitBudget {
  category: string
  subcategory: string | null
  limit: number
  spent: number
  pct_used: number
  over_amount: number
  over_pct: number
  over_text: string | null
  status: 'ok' | 'atencao' | 'estourado'
}

export interface PortraitGoal {
  title: string
  target_amount: number
  current_amount: number
  remaining_amount: number
  pct_done: number
  deadline: string | null
  needed_monthly_for_deadline: number | null
  suggested_cut_monthly: number | null
  months_saved_with_cut: number | null
}

export interface FinancialPortrait {
  month: string
  today: string
  level: PortraitLevel
  level_reason: string
  has_history: boolean
  history_months_count: number
  has_goals_or_budgets: boolean
  expenses: {
    total_month: number
    paid_month: number
    pending_month: number
    count_month: number
    prev_months_avg: number | null
    delta_vs_avg_pct: number | null
  }
  income: {
    current_month_recorded: number
    avg_3m_recorded: number | null
    declared_monthly: number | null
    effective_monthly: number | null
    source: 'recorded' | 'avg_3m' | 'declared' | 'none'
  }
  balance_vs_income: {
    commitment_pct: number | null
    remaining_after_expenses: number | null
    fixed_commitment_pct: number | null
  }
  rule_50_30_20_ref: {
    essentials_50: number
    lifestyle_30: number
    savings_20: number
  } | null
  top_categories: PortraitCategory[]
  rising_categories: PortraitCategory[]
  commitments: {
    count: number
    monthly_total: number
    items: PortraitCommitment[]
    snowball_first_target: PortraitCommitment | null
  }
  grouped_or_generic_items: PortraitGroupedItem[]
  budgets: PortraitBudget[]
  goals: PortraitGoal[]
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function num(v: unknown): number {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

function formatBRLPlain(v: number): string {
  return `R$ ${Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function shiftMonth(yyyyMm: string, delta: number): string {
  const [y, m] = yyyyMm.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 + delta, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function wordCount(text: string): number {
  return String(text ?? '')
    .trim()
    .split(/[\s,;/+-]+/)
    .filter((w) => w.length >= 2).length
}

export const DECLARED_INCOME_FACT_KEY = 'declared_monthly_income'

/** Persiste a renda mensal declarada pela pessoa em `whatsapp_user_facts`. */
export async function saveDeclaredMonthlyIncome(
  supabase: any,
  organizationId: string,
  phone: string | null | undefined,
  amount: number,
): Promise<boolean> {
  if (!supabase || !organizationId || !Number.isFinite(amount) || amount <= 0) return false
  const safePhone = String(phone ?? '').trim() || `org:${organizationId}`
  const nowIso = new Date().toISOString()
  try {
    const { error } = await supabase.from('whatsapp_user_facts').upsert({
      organization_id: organizationId,
      phone: safePhone,
      fact_key: DECLARED_INCOME_FACT_KEY,
      fact_value: String(round2(amount)),
      dimension: 'income',
      source: 'whatsapp',
      confidence: 1,
      occurrences: 1,
      last_seen_at: nowIso,
    }, { onConflict: 'organization_id,phone,fact_key' })
    if (error) {
      console.warn('[declared_income_save_failed]', JSON.stringify({ organizationId, error: error.message }))
      return false
    }
    return true
  } catch (e) {
    console.warn('[declared_income_save_failed]', String((e as Error)?.message ?? e))
    return false
  }
}

/** Lê a renda mensal declarada mais recente da organização/telefone. */
export async function loadDeclaredMonthlyIncome(
  supabase: any,
  organizationId: string,
  phone?: string | null,
): Promise<number | null> {
  if (!supabase || !organizationId) return null
  try {
    let q = supabase
      .from('whatsapp_user_facts')
      .select('fact_value, last_seen_at')
      .eq('organization_id', organizationId)
      .eq('fact_key', DECLARED_INCOME_FACT_KEY)
      .order('last_seen_at', { ascending: false })
      .limit(1)
    if (phone && String(phone).trim()) {
      q = q.eq('phone', String(phone).trim())
    }
    const { data, error } = await q
    if (error || !Array.isArray(data) || data.length === 0) {
      // Fallback sem filtro de phone (ex.: consulta vinda do assistente web).
      if (phone) return await loadDeclaredMonthlyIncome(supabase, organizationId, null)
      return null
    }
    const v = Number(data[0]?.fact_value)
    return Number.isFinite(v) && v > 0 ? round2(v) : null
  } catch {
    return null
  }
}

/**
 * Função pura: transforma os registros já lidos do banco em retrato financeiro.
 * Exportada para testes determinísticos de cada nível (0..4).
 */
export function computeFinancialPortrait(input: {
  month: string
  today: string
  categoryLabels: Record<string, string>
  subcategoryLabels?: Record<string, string>
  expensesWindow: Array<{
    descricao?: string | null
    valor?: number | null
    categoria?: string | null
    subcategoria?: string | null
    status?: string | null
    data_vencimento?: string | null
    recurrence_group_id?: string | null
    parcela_atual?: number | null
    total_parcelas?: number | null
    credit_card_id?: string | null
  }>
  futureSeriesRows: Array<{
    descricao?: string | null
    valor?: number | null
    categoria?: string | null
    status?: string | null
    recurrence_group_id?: string | null
    parcela_atual?: number | null
    total_parcelas?: number | null
  }>
  incomesWindow: Array<{
    valor?: number | null
    status?: string | null
    data_recebimento?: string | null
  }>
  budgets: Array<{
    category?: string | null
    subcategoria?: string | null
    combined_categories?: Array<string | { category?: string | null; subcategoria?: string | null }> | null
    monthly_limit?: number | null
  }>
  goals: Array<{
    title?: string | null
    target_amount?: number | null
    current_amount?: number | null
    deadline?: string | null
  }>
  declaredMonthlyIncome: number | null
}): FinancialPortrait {
  const { month, today, categoryLabels } = input
  const subcategoryLabels = input.subcategoryLabels ?? {}
  const humanLabel = (slug: string) =>
    categoryLabels[slug]
      ?? (slug ? slug.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : 'Outros')
  const humanSubLabel = (slug: string) =>
    subcategoryLabels[slug]
      ?? (slug ? slug.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : '')

  const prevMonths = [shiftMonth(month, -1), shiftMonth(month, -2), shiftMonth(month, -3)]
  const monthOf = (d: string | null | undefined) => String(d ?? '').slice(0, 7)

  const currentExpenses = input.expensesWindow.filter((r) => monthOf(r.data_vencimento) === month)
  const totalMonth = round2(currentExpenses.reduce((s, r) => s + num(r.valor), 0))
  const paidMonth = round2(currentExpenses.filter((r) => r.status === 'pago').reduce((s, r) => s + num(r.valor), 0))
  const pendingMonth = round2(totalMonth - paidMonth)

  // Histórico dos 3 meses anteriores (só conta meses que realmente tiveram gasto).
  const prevTotalsByMonth = new Map<string, number>()
  const prevCatByMonth = new Map<string, Map<string, number>>()
  for (const r of input.expensesWindow) {
    const m = monthOf(r.data_vencimento)
    if (!prevMonths.includes(m)) continue
    const v = num(r.valor)
    if (v <= 0) continue
    prevTotalsByMonth.set(m, round2((prevTotalsByMonth.get(m) ?? 0) + v))
    const slug = normalizeCategoriaSlug(r.categoria) ?? 'outros'
    if (!prevCatByMonth.has(slug)) prevCatByMonth.set(slug, new Map())
    const cm = prevCatByMonth.get(slug)!
    cm.set(m, round2((cm.get(m) ?? 0) + v))
  }
  const activePrevMonths = [...prevTotalsByMonth.keys()]
  const historyMonthsCount = activePrevMonths.length
  const hasHistory = historyMonthsCount >= 1
  const prevExpensesAvg = hasHistory
    ? round2([...prevTotalsByMonth.values()].reduce((a, b) => a + b, 0) / historyMonthsCount)
    : null
  const expensesDeltaPct = prevExpensesAvg && prevExpensesAvg > 0 && totalMonth > 0
    ? Math.round(((totalMonth - prevExpensesAvg) / prevExpensesAvg) * 100)
    : null

  // Entradas: mês corrente, média dos 3 anteriores, e renda declarada.
  const currentIncomeRecorded = round2(
    input.incomesWindow
      .filter((r) => monthOf(r.data_recebimento) === month)
      .reduce((s, r) => s + num(r.valor), 0),
  )
  const prevIncByMonth = new Map<string, number>()
  for (const r of input.incomesWindow) {
    const m = monthOf(r.data_recebimento)
    if (!prevMonths.includes(m)) continue
    const v = num(r.valor)
    if (v <= 0) continue
    prevIncByMonth.set(m, round2((prevIncByMonth.get(m) ?? 0) + v))
  }
  const avg3mIncome = prevIncByMonth.size > 0
    ? round2([...prevIncByMonth.values()].reduce((a, b) => a + b, 0) / prevIncByMonth.size)
    : null

  const declared = input.declaredMonthlyIncome && input.declaredMonthlyIncome > 0
    ? round2(input.declaredMonthlyIncome)
    : null

  let effectiveIncome: number | null = null
  let incomeSource: 'recorded' | 'avg_3m' | 'declared' | 'none' = 'none'
  if (currentIncomeRecorded > 0) {
    effectiveIncome = currentIncomeRecorded
    incomeSource = 'recorded'
  } else if (declared !== null) {
    effectiveIncome = declared
    incomeSource = 'declared'
  } else if (avg3mIncome !== null && avg3mIncome > 0) {
    effectiveIncome = avg3mIncome
    incomeSource = 'avg_3m'
  }

  // Categorias do mês + comparação com média anterior.
  const byCat = new Map<string, { total: number; count: number }>()
  const byCatSub = new Map<string, number>()
  for (const r of currentExpenses) {
    const slug = normalizeCategoriaSlug(r.categoria) ?? 'outros'
    const cur = byCat.get(slug) ?? { total: 0, count: 0 }
    cur.total = round2(cur.total + num(r.valor))
    cur.count += 1
    byCat.set(slug, cur)
    const subSlug = normalizeCategoriaSlug(r.subcategoria)
    if (subSlug) {
      const key = `${slug}::${subSlug}`
      byCatSub.set(key, round2((byCatSub.get(key) ?? 0) + num(r.valor)))
    }
  }
  const allCategories: PortraitCategory[] = [...byCat.entries()]
    .sort((a, b) => b[1].total - a[1].total)
    .map(([slug, info]) => {
      const prevMap = prevCatByMonth.get(slug)
      const prevAvg = hasHistory && prevMap && prevMap.size > 0
        ? round2([...prevMap.values()].reduce((a, b) => a + b, 0) / historyMonthsCount)
        : null
      const deltaPct = prevAvg && prevAvg > 0
        ? Math.round(((info.total - prevAvg) / prevAvg) * 100)
        : null
      return {
        slug,
        label: humanLabel(slug),
        total: info.total,
        count: info.count,
        pct_of_expenses: totalMonth > 0 ? Math.round((info.total / totalMonth) * 100) : 0,
        pct_of_income: effectiveIncome && effectiveIncome > 0
          ? Math.round((info.total / effectiveIncome) * 100)
          : null,
        prev_months_avg: prevAvg,
        delta_vs_avg_pct: deltaPct,
      }
    })

  const topCategories = allCategories.slice(0, 5)
  const risingCategories = allCategories
    .filter((c) => c.delta_vs_avg_pct !== null && c.delta_vs_avg_pct >= 20 && c.total >= 50)
    .sort((a, b) => (b.delta_vs_avg_pct ?? 0) - (a.delta_vs_avg_pct ?? 0))
    .slice(0, 3)

  // Compromissos fixos e dívidas: séries parceladas em aberto + itens da categoria financeiro do mês.
  const seriesMap = new Map<string, PortraitCommitment>()
  for (const r of input.futureSeriesRows) {
    const gid = String(r.recurrence_group_id ?? '').trim()
    if (!gid) continue
    const v = num(r.valor)
    if (v <= 0) continue
    const cur = seriesMap.get(gid) ?? {
      description: String(r.descricao ?? 'Parcelamento').trim(),
      category: humanLabel(String(r.categoria || 'financeiro').toLowerCase()),
      monthly_amount: round2(v),
      remaining_installments: 0,
      remaining_balance: 0,
      is_series: true,
    }
    cur.remaining_installments += 1
    cur.remaining_balance = round2(cur.remaining_balance + v)
    seriesMap.set(gid, cur)
  }
  const seriesGroupIds = new Set(seriesMap.keys())
  const singleFinancialCommitments: PortraitCommitment[] = currentExpenses
    .filter((r) => {
      const gid = String(r.recurrence_group_id ?? '').trim()
      if (gid && seriesGroupIds.has(gid)) return false
      const cat = String(r.categoria || '').toLowerCase()
      const sub = String(r.subcategoria || '').toLowerCase()
      return cat === 'financeiro' || sub.includes('emprestimo') || sub.includes('fatura') || sub.includes('financiamento') || sub.includes('consorcio')
    })
    .map((r) => {
      const v = round2(num(r.valor))
      return {
        description: String(r.descricao ?? 'Compromisso').trim(),
        category: humanLabel(String(r.categoria || 'financeiro').toLowerCase()),
        monthly_amount: v,
        remaining_installments: 1,
        remaining_balance: v,
        is_series: false,
      }
    })
    .filter((c) => c.monthly_amount > 0)

  const allCommitments = [...seriesMap.values(), ...singleFinancialCommitments]
    .sort((a, b) => a.remaining_balance - b.remaining_balance) // Snowball: menor saldo primeiro
  const commitmentsMonthlyTotal = round2(allCommitments.reduce((s, c) => s + c.monthly_amount, 0))
  const snowballFirstTarget = allCommitments.find((c) => c.remaining_balance > 0) ?? null

  // Itens agrupados ou genéricos que escondem onde cortar (ex.: 1 item com 4+ palavras e >=25% dos gastos).
  const groupedOrGeneric: PortraitGroupedItem[] = []
  for (const r of currentExpenses) {
    const v = num(r.valor)
    if (v <= 0 || totalMonth <= 0) continue
    const share = Math.round((v / totalMonth) * 100)
    const desc = String(r.descricao ?? '').trim()
    const catSlug = String(r.categoria || 'outros').toLowerCase()
    const subSlug = String(r.subcategoria || '').toLowerCase()
    const isGeneric = catSlug === 'outros' || subSlug === 'geral' || subSlug === 'outros'
    if (share >= 25 && wordCount(desc) >= 4) {
      groupedOrGeneric.push({
        description: desc,
        amount: round2(v),
        pct_of_expenses: share,
        category_label: humanLabel(catSlug),
        reason: 'multi_term_high_share',
      })
    } else if (share >= 25 && isGeneric) {
      groupedOrGeneric.push({
        description: desc || 'Sem detalhe',
        amount: round2(v),
        pct_of_expenses: share,
        category_label: humanLabel(catSlug),
        reason: 'generic_category_high_share',
      })
    }
  }
  groupedOrGeneric.sort((a, b) => b.amount - a.amount)

  // Orçamentos do mês (suporta categoria simples, subcategoria e categorias combinadas;
  // normaliza slug/acento como Orcamentos.tsx e entrega over_amount/over_text prontos).
  const budgets: PortraitBudget[] = input.budgets
    .map((b) => {
      const limit = round2(num(b.monthly_limit))
      const combined = Array.isArray(b.combined_categories) && b.combined_categories.length > 0
        ? b.combined_categories
        : null

      let spent = 0
      let label = ''
      let subLabelOut: string | null = null

      if (combined) {
        const seen = new Set<string>()
        const parts: string[] = []
        for (const item of combined) {
          const rawCat = typeof item === 'string' ? item : item?.category
          const rawSub = typeof item === 'string' ? null : item?.subcategoria
          const cSlug = normalizeCategoriaSlug(rawCat)
          if (!cSlug) continue
          const sSlug = normalizeCategoriaSlug(rawSub)
          const dedupKey = sSlug ? `${cSlug}::${sSlug}` : cSlug
          if (seen.has(dedupKey)) continue
          seen.add(dedupKey)
          spent = round2(spent + (sSlug ? (byCatSub.get(dedupKey) ?? 0) : (byCat.get(cSlug)?.total ?? 0)))
          const partName = sSlug ? `${humanLabel(cSlug)} › ${humanSubLabel(sSlug)}` : humanLabel(cSlug)
          parts.push(partName)
        }
        label = parts.length > 0 ? parts.join(' + ') : humanLabel(normalizeCategoriaSlug(b.category) ?? 'outros')
      } else {
        const catSlug = normalizeCategoriaSlug(b.category) ?? ''
        const subSlug = normalizeCategoriaSlug(b.subcategoria)
        if (subSlug) {
          spent = round2(byCatSub.get(`${catSlug}::${subSlug}`) ?? 0)
          subLabelOut = humanSubLabel(subSlug)
          label = `${humanLabel(catSlug)} › ${subLabelOut}`
        } else {
          spent = round2(byCat.get(catSlug)?.total ?? 0)
          label = humanLabel(catSlug)
        }
      }

      const pct = limit > 0 ? Math.round((spent / limit) * 100) : 0
      const overAmount = spent > limit ? round2(spent - limit) : 0
      const overPct = overAmount > 0 && limit > 0 ? Math.round((overAmount / limit) * 100) : 0
      const overText = overAmount > 0 ? `passou ${formatBRLPlain(overAmount)}` : null
      const status: 'ok' | 'atencao' | 'estourado' = spent > limit || pct >= 100
        ? 'estourado'
        : pct >= 80
        ? 'atencao'
        : 'ok'
      return {
        category: label,
        subcategory: subLabelOut,
        limit,
        spent,
        pct_used: pct,
        over_amount: overAmount,
        over_pct: overPct,
        over_text: overText,
        status,
      }
    })
    .filter((b) => b.limit > 0)
    .sort((a, b) => b.pct_used - a.pct_used)

  // Metas ativas + impacto de um corte realista (15% da maior categoria não-financeira, mínimo R$ 50).
  const variableTop = topCategories.find((c) => c.slug !== 'financeiro' && c.total >= 200)
  const suggestedCut = variableTop ? Math.max(50, Math.round((variableTop.total * 0.15) / 10) * 10) : null
  const goals: PortraitGoal[] = input.goals
    .map((g) => {
      const target = round2(num(g.target_amount))
      const current = round2(num(g.current_amount))
      const remaining = round2(Math.max(0, target - current))
      const deadline = typeof g.deadline === 'string' && /^\d{4}-\d{2}-\d{2}/.test(g.deadline)
        ? g.deadline.slice(0, 10)
        : null
      let neededMonthly: number | null = null
      let monthsLeft: number | null = null
      if (remaining > 0 && deadline) {
        const [ty, tm] = today.split('-').map(Number)
        const [dy, dm] = deadline.split('-').map(Number)
        const diffM = (dy - ty) * 12 + (dm - tm)
        if (diffM >= 1) {
          monthsLeft = diffM
          neededMonthly = round2(remaining / monthsLeft)
        }
      }
      let monthsSaved: number | null = null
      if (remaining > 0 && monthsLeft && neededMonthly && neededMonthly > 0 && suggestedCut && suggestedCut > 0) {
        const baseMonths = monthsLeft
        const fasterMonths = Math.ceil(remaining / (neededMonthly + suggestedCut))
        const diff = baseMonths - fasterMonths
        if (diff >= 1) monthsSaved = diff
      }
      return {
        title: String(g.title ?? 'Meta').trim(),
        target_amount: target,
        current_amount: current,
        remaining_amount: remaining,
        pct_done: target > 0 ? Math.min(100, Math.round((current / target) * 100)) : 0,
        deadline,
        needed_monthly_for_deadline: neededMonthly,
        suggested_cut_monthly: monthsSaved ? suggestedCut : null,
        months_saved_with_cut: monthsSaved,
      }
    })
    .filter((g) => g.target_amount > 0)
    .slice(0, 5)

  const hasGoalsOrBudgets = goals.length > 0 || budgets.length > 0

  // Nível real de dados (0..4).
  let level: PortraitLevel = 0
  let levelReason = 'sem_gastos_no_mes'
  if (currentExpenses.length === 0 || totalMonth <= 0) {
    level = 0
    levelReason = 'sem_gastos_no_mes'
  } else if (effectiveIncome === null) {
    level = 1
    levelReason = 'so_gastos_sem_renda'
  } else if (hasGoalsOrBudgets) {
    level = 4
    levelReason = hasHistory ? 'completo_renda_historico_metas_orcamentos' : 'renda_com_metas_ou_orcamentos'
  } else if (hasHistory) {
    level = 3
    levelReason = 'renda_com_historico_mensal'
  } else {
    level = 2
    levelReason = 'gastos_e_renda_mes_atual'
  }

  const commitmentPct = effectiveIncome && effectiveIncome > 0
    ? Math.round((totalMonth / effectiveIncome) * 100)
    : null
  const remainingAfterExpenses = effectiveIncome !== null ? round2(effectiveIncome - totalMonth) : null
  const fixedCommitmentPct = effectiveIncome && effectiveIncome > 0 && commitmentsMonthlyTotal > 0
    ? Math.round((commitmentsMonthlyTotal / effectiveIncome) * 100)
    : null

  return {
    month,
    today,
    level,
    level_reason: levelReason,
    has_history: hasHistory,
    history_months_count: historyMonthsCount,
    has_goals_or_budgets: hasGoalsOrBudgets,
    expenses: {
      total_month: totalMonth,
      paid_month: paidMonth,
      pending_month: pendingMonth,
      count_month: currentExpenses.length,
      prev_months_avg: prevExpensesAvg,
      delta_vs_avg_pct: expensesDeltaPct,
    },
    income: {
      current_month_recorded: currentIncomeRecorded,
      avg_3m_recorded: avg3mIncome,
      declared_monthly: declared,
      effective_monthly: effectiveIncome,
      source: incomeSource,
    },
    balance_vs_income: {
      commitment_pct: commitmentPct,
      remaining_after_expenses: remainingAfterExpenses,
      fixed_commitment_pct: fixedCommitmentPct,
    },
    rule_50_30_20_ref: effectiveIncome && effectiveIncome > 0
      ? {
        essentials_50: round2(effectiveIncome * 0.5),
        lifestyle_30: round2(effectiveIncome * 0.3),
        savings_20: round2(effectiveIncome * 0.2),
      }
      : null,
    top_categories: topCategories,
    rising_categories: risingCategories,
    commitments: {
      count: allCommitments.length,
      monthly_total: commitmentsMonthlyTotal,
      items: allCommitments.slice(0, 6),
      snowball_first_target: snowballFirstTarget,
    },
    grouped_or_generic_items: groupedOrGeneric.slice(0, 3),
    budgets: budgets.slice(0, 6),
    goals,
  }
}

/** Carrega do banco (via `fetchAllRows`) e monta o retrato financeiro da org. */
export async function buildFinancialPortrait(
  supabase: any,
  organizationId: string,
  options?: { phone?: string | null; month?: string | null },
): Promise<FinancialPortrait> {
  const today = todayBRT()
  const month = options?.month && /^\d{4}-\d{2}$/.test(options.month)
    ? options.month
    : currentMonthBRT()
  const start4m = `${shiftMonth(month, -3)}-01`
  const nextMonthStart = `${shiftMonth(month, 1)}-01`
  const monthStart = `${month}-01`

  const [
    expensesWindowRes,
    futureSeriesRes,
    incomesWindowRes,
    budgetsRes,
    goalsRes,
    catsRes,
    subsRes,
    declaredMonthlyIncome,
  ] = await Promise.all([
    fetchAllRows<any>(() =>
      supabase
        .from('contas_pagar')
        .select('descricao, valor, categoria, subcategoria, status, data_vencimento, recurrence_group_id, parcela_atual, total_parcelas, credit_card_id')
        .eq('organization_id', organizationId)
        .neq('status', 'cancelado')
        .gte('data_vencimento', start4m)
        .lt('data_vencimento', nextMonthStart)
        .order('id', { ascending: true }),
    ),
    fetchAllRows<any>(() =>
      supabase
        .from('contas_pagar')
        .select('descricao, valor, categoria, status, recurrence_group_id, parcela_atual, total_parcelas')
        .eq('organization_id', organizationId)
        .neq('status', 'cancelado')
        .neq('status', 'pago')
        .not('recurrence_group_id', 'is', null)
        .gt('total_parcelas', 1)
        .gte('data_vencimento', monthStart)
        .order('id', { ascending: true }),
    ),
    fetchAllRows<any>(() =>
      supabase
        .from('contas_receber')
        .select('valor, status, data_recebimento')
        .eq('organization_id', organizationId)
        .neq('status', 'cancelado')
        .gte('data_recebimento', start4m)
        .lt('data_recebimento', nextMonthStart)
        .order('id', { ascending: true }),
    ),
    supabase
      .from('budgets')
      .select('category, subcategoria, combined_categories, monthly_limit')
      .eq('organization_id', organizationId)
      .eq('month_year', month),
    supabase
      .from('goals')
      .select('title, target_amount, current_amount, deadline')
      .eq('organization_id', organizationId)
      .eq('is_completed', false)
      .limit(10),
    supabase.rpc('get_categories_for_org', { p_org_id: organizationId }),
    supabase
      .from('subcategorias')
      .select('slug, nome')
      .or(`organization_id.eq.${organizationId},organization_id.is.null`)
      .limit(500),
    loadDeclaredMonthlyIncome(supabase, organizationId, options?.phone ?? null),
  ])

  if (expensesWindowRes.error) throw new Error(`query_failed:savings_insight:expenses:${expensesWindowRes.error.message}`)
  if (futureSeriesRes.error) throw new Error(`query_failed:savings_insight:series:${futureSeriesRes.error.message}`)
  if (incomesWindowRes.error) throw new Error(`query_failed:savings_insight:incomes:${incomesWindowRes.error.message}`)
  if (budgetsRes.error) throw new Error(`query_failed:savings_insight:budgets:${budgetsRes.error.message}`)
  if (goalsRes.error) throw new Error(`query_failed:savings_insight:goals:${goalsRes.error.message}`)

  const categoryLabels: Record<string, string> = {}
  for (const c of (catsRes.data ?? []) as Array<{ slug?: string; nome?: string }>) {
    const slug = normalizeCategoriaSlug(c?.slug)
    if (slug && c?.nome) categoryLabels[slug] = String(c.nome)
  }
  const subcategoryLabels: Record<string, string> = {}
  for (const s of (subsRes?.data ?? []) as Array<{ slug?: string; nome?: string }>) {
    const slug = normalizeCategoriaSlug(s?.slug)
    if (slug && s?.nome) subcategoryLabels[slug] = String(s.nome)
  }

  return computeFinancialPortrait({
    month,
    today,
    categoryLabels,
    subcategoryLabels,
    expensesWindow: expensesWindowRes.data,
    futureSeriesRows: futureSeriesRes.data,
    incomesWindow: incomesWindowRes.data,
    budgets: budgetsRes.data ?? [],
    goals: goalsRes.data ?? [],
    declaredMonthlyIncome,
  })
}

/** Fallback determinístico limpo (usado quando nível=0 ou se a redação da IA falhar). */
export function renderPortraitFallback(
  portrait: FinancialPortrait,
  formatMoney: (v: number) => string = (v) =>
    formatBRLPlain(v),
): string {
  if (portrait.level === 0) {
    return [
      'Ainda não tenho gastos seus anotados neste mês para analisar onde dá pra economizar.',
      '',
      'Manda seus primeiros gastos (e, se quiser, quanto entra por mês) que eu monto um mapa real pra você.',
    ].join('\n')
  }

  const lines: string[] = []
  const top = portrait.top_categories[0]
  const grouped = portrait.grouped_or_generic_items[0]

  if (portrait.level === 1) {
    lines.push('Seu mês até agora 👇')
    lines.push('')
    lines.push(`💸 Saiu até agora: *${formatMoney(portrait.expenses.total_month)}*`)
    lines.push('')
    const actions: string[] = []
    if (grouped) {
      actions.push(`*${grouped.description}* — *${formatMoney(grouped.amount)}* (${grouped.pct_of_expenses}% num lançamento só; separar mostra onde cortar)`)
    } else if (top) {
      actions.push(`*${top.label}* — *${formatMoney(top.total)}* (${top.pct_of_expenses}% dos gastos)`)
    }
    if (portrait.commitments.count > 0) {
      actions.push(`*${portrait.commitments.count} compromissos* somando *${formatMoney(portrait.commitments.monthly_total)}/mês*`)
    }
    if (actions.length > 0) {
      lines.push('Onde mexer primeiro:')
      actions.slice(0, 2).forEach((a, i) => lines.push(`${i + 1}. ${a}`))
    }
    lines.push('')
    lines.push('Sem saber quanto entra por mês, ainda não dá pra calcular quanto sobra. *Quanto entra por mês pra você?*')
    return lines.join('\n')
  }

  const inc = portrait.income.effective_monthly ?? 0
  const rem = portrait.balance_vs_income.remaining_after_expenses ?? round2(inc - portrait.expenses.total_month)
  lines.push('Seu mês até agora 👇')
  lines.push('')
  lines.push(`💰 Entrou: *${formatMoney(inc)}*`)
  lines.push(`💸 Saiu: *${formatMoney(portrait.expenses.total_month)}*`)
  lines.push(rem >= 0 ? `🟢 Sobram: *${formatMoney(rem)}*` : `🔴 Faltam: *${formatMoney(Math.abs(rem))}*`)
  lines.push('')

  const actions: string[] = []
  const overBudget = portrait.budgets.find((b) => b.over_amount > 0)
  if (overBudget) {
    actions.push(`*${overBudget.category}* — *${formatMoney(overBudget.spent)}* (teto ${formatMoney(overBudget.limit)}, ${overBudget.over_text})`)
  }
  if (portrait.rising_categories.length > 0 && actions.length < 2) {
    const r = portrait.rising_categories[0]
    actions.push(`*${r.label}* — *${formatMoney(r.total)}* (${r.delta_vs_avg_pct}% acima da sua média)`)
  }
  if (actions.length < 2 && portrait.commitments.snowball_first_target) {
    const t = portrait.commitments.snowball_first_target
    actions.push(`Quitar *${t.description}* (faltam *${formatMoney(t.remaining_balance)}*) libera *${formatMoney(t.monthly_amount)}/mês*`)
  }
  if (actions.length < 2 && top && !overBudget) {
    actions.push(`*${top.label}* — *${formatMoney(top.total)}* (${top.pct_of_income ?? top.pct_of_expenses}% da renda)`)
  }
  if (actions.length < 2 && grouped) {
    actions.push(`*${grouped.description}* — *${formatMoney(grouped.amount)}* (mistura itens; separar revela cortes)`)
  }

  if (actions.length > 0) {
    lines.push('Onde mexer primeiro:')
    actions.slice(0, 2).forEach((a, i) => lines.push(`${i + 1}. ${a}`))
  }

  if (portrait.goals.length > 0) {
    const g = portrait.goals[0]
    lines.push('')
    if (g.suggested_cut_monthly && g.months_saved_with_cut) {
      lines.push(`🎯 Separando *${formatMoney(g.suggested_cut_monthly)}/mês*, *${g.title}* chega *${g.months_saved_with_cut} ${g.months_saved_with_cut === 1 ? 'mês' : 'meses'} antes*.`)
    } else {
      lines.push(`🎯 *${g.title}*: faltam *${formatMoney(g.remaining_amount)}* (${g.pct_done}% concluído).`)
    }
  }

  lines.push('')
  const focusName = overBudget?.category ?? portrait.rising_categories[0]?.label ?? top?.label
  lines.push(
    focusName
      ? `Quer ver os gastos de ${focusName} item a item?`
      : 'Quer abrir os lançamentos que mais pesaram este mês?',
  )
  return lines.join('\n')
}