import { fetchAllRows } from '../fetchAllRows.ts'
import { groupSpendRows } from '../spendDate.ts'
/**
 * Fonte única de ATIVIDADE do usuário para o ciclo de vida.
 *
 * Lançamento existe em três lugares: `transactions` (caixa de entrada antiga),
 * `contas_pagar` e `contas_receber` (onde o WhatsApp e o painel gravam).
 * Contar só uma tabela fazia o robô achar que quem lança pelo WhatsApp
 * "nunca lançou nada" (tour/sonho/inatividade/sequência mudos).
 *
 * Regras:
 *  - Cancelado não conta.
 *  - Dia é o de Brasília (UTC-3 fixo).
 *  - Erro de consulta NUNCA vira zero: devolve `null` e o detector não envia (I.26).
 *
 * Guard: tests/deno/lifecycle/lifecycle-activity-and-copy.test.ts
 */

const DAY_MS = 86400_000

export interface ActivityEntry {
  created_at: string
  amount: number
  category: string | null
  kind: 'expense' | 'income'
  has_media: boolean
  id?: string
  recurrence_group_id?: string | null
  total_parcelas?: number | null
  credit_card_id?: string | null
}

/** Dia BRT (YYYY-MM-DD) de um instante ISO. */
export function brtDayKey(iso: string | number | Date): string {
  const t = new Date(iso).getTime() - 3 * 3600_000
  return new Date(t).toISOString().slice(0, 10)
}

/**
 * Lê os lançamentos do usuário desde `sinceIso` nas três origens.
 * `null` = alguma consulta falhou (o chamador não deve enviar nada).
 */
export async function loadUserEntries(
  supabase: any,
  userId: string,
  sinceIso: string,
  organizationId?: string,
): Promise<ActivityEntry[] | null> {
  const scoped = (query: any) => organizationId ? query.eq('organization_id', organizationId) : query
  const [tx, cp, cr] = await Promise.all([
    fetchAllRows(() => scoped(supabase.from('transactions')
      .select('id, created_at, amount, category, type, status, image_url, audio_url')
      .eq('user_id', userId).gte('created_at', sinceIso).order('id'))),
    fetchAllRows(() => scoped(supabase.from('contas_pagar')
      .select('id, created_at, valor, categoria, status, comprovante_url, recurrence_group_id, total_parcelas, credit_card_id')
      .eq('user_id', userId).gte('created_at', sinceIso).order('id'))),
    fetchAllRows(() => scoped(supabase.from('contas_receber')
      .select('id, created_at, valor, categoria, status, comprovante_url')
      .eq('user_id', userId).gte('created_at', sinceIso).order('id'))),
  ])
  if (tx.error || cp.error || cr.error) {
    console.warn('[lifecycle/activity] read failed', tx.error?.message, cp.error?.message, cr.error?.message)
    return null
  }
  const out: ActivityEntry[] = []
  for (const r of tx.data || []) {
    if (r.status === 'cancelado' || r.status === 'rejected') continue
    out.push({
      id: `transactions:${r.id}`, created_at: r.created_at, amount: Number(r.amount || 0), category: r.category ?? null,
      kind: r.type === 'income' ? 'income' : 'expense',
      has_media: !!(r.image_url || r.audio_url),
    })
  }
  for (const r of cp.data || []) {
    if (r.status === 'cancelado') continue
    out.push({ id: `contas_pagar:${r.id}`, recurrence_group_id: r.recurrence_group_id, total_parcelas: r.total_parcelas, credit_card_id: r.credit_card_id, created_at: r.created_at, amount: Number(r.valor || 0), category: r.categoria ?? null, kind: 'expense', has_media: !!r.comprovante_url })
  }
  for (const r of cr.data || []) {
    if (r.status === 'cancelado') continue
    out.push({ id: `contas_receber:${r.id}`, created_at: r.created_at, amount: Number(r.valor || 0), category: r.categoria ?? null, kind: 'income', has_media: !!r.comprovante_url })
  }
  out.sort((a, b) => b.created_at.localeCompare(a.created_at))
  return out
}

/** Último lançamento (qualquer origem). `undefined` = nunca lançou; `null` = erro. */
export async function lastEntryAt(supabase: any, userId: string, organizationId?: string): Promise<string | undefined | null> {
  const q = (t: string) => {
    let query = supabase.from(t).select('created_at').eq('user_id', userId)
    if (organizationId) query = query.eq('organization_id', organizationId)
    return query.neq('status', 'cancelado').order('created_at', { ascending: false }).limit(1)
  }
  const [tx, cp, cr] = await Promise.all([q('transactions'), q('contas_pagar'), q('contas_receber')])
  if (tx.error || cp.error || cr.error) return null
  const all = [tx.data?.[0], cp.data?.[0], cr.data?.[0]].filter(Boolean).map((r: any) => r.created_at as string)
  if (!all.length) return undefined
  return all.sort().at(-1)
}

/** Último lançamento com valor e categoria (fato para a mensagem de retomada). null = erro. */
export async function lastEntryFacts(supabase: any, userId: string, organizationId?: string): Promise<{ created_at: string; amount: number; category: string | null } | undefined | null> {
  const q = (t: string, catCol: string, amt: string) => {
    let query = supabase.from(t).select(`created_at, ${amt}, ${catCol}`).eq('user_id', userId)
    if (organizationId) query = query.eq('organization_id', organizationId)
    return query.neq('status', 'cancelado').order('created_at', { ascending: false }).limit(1)
  }
  const [tx, cp] = await Promise.all([q('transactions', 'category', 'amount'), q('contas_pagar', 'categoria', 'valor')])
  if (tx.error || cp.error) return null
  const rows = [
    tx.data?.[0] && { created_at: tx.data[0].created_at, amount: Number(tx.data[0].amount) || 0, category: tx.data[0].category ?? null },
    cp.data?.[0] && { created_at: cp.data[0].created_at, amount: Number(cp.data[0].valor) || 0, category: cp.data[0].categoria ?? null },
  ].filter(Boolean) as { created_at: string; amount: number; category: string | null }[]
  if (!rows.length) return undefined
  return rows.sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1)
}

/** Sequência de dias BRT consecutivos com lançamento terminando hoje ou ontem. */
export function streakDays(entries: ActivityEntry[], now: number = Date.now()): number {
  const days = new Set(entries.map((e) => brtDayKey(e.created_at)))
  let cursor = now
  if (!days.has(brtDayKey(cursor))) cursor -= DAY_MS // hoje ainda pode estar em aberto
  let n = 0
  while (days.has(brtDayKey(cursor)) && n < 400) { n++; cursor -= DAY_MS }
  return n
}

export interface WeekSummary {
  total_expense: number
  entries_count: number
  purchases_count: number
  refunds_count: number
  income_count: number
  categories_count: number
  top_category: string | null
  biggest_amount: number
  biggest_category: string | null
}

export function summarize(entries: ActivityEntry[]): WeekSummary {
  const expenses = entries.filter((e) => e.kind === 'expense')
  const grouped = [
    ...groupSpendRows(expenses.filter((e) => e.amount > 0).map((e, i) => ({ ...e, id: e.id ?? `entry:${i}`, valor: e.amount }))),
    ...expenses.filter((e) => e.amount < 0).map((e) => ({ ...e, purchase_total: e.amount })),
  ]
  const exp = grouped.filter((e) => e.purchase_total > 0)
  const byCat = new Map<string, number>()
  let biggest: ActivityEntry | null = null
  for (const e of grouped) {
    const c = e.category || 'outros'
    byCat.set(c, (byCat.get(c) || 0) + e.purchase_total)
    if (e.purchase_total > 0 && (!biggest || e.purchase_total > biggest.amount)) biggest = { ...e, amount: e.purchase_total }
  }
  const top = [...byCat.entries()].sort((a, b) => b[1] - a[1])[0]
  return {
    total_expense: Math.round(grouped.reduce((s, e) => s + e.purchase_total, 0) * 100) / 100,
    entries_count: entries.length,
    purchases_count: exp.length,
    refunds_count: expenses.filter((e) => e.amount < 0).length,
    income_count: entries.filter((e) => e.kind === 'income' && e.amount > 0).length,
    categories_count: byCat.size,
    top_category: top?.[0] ?? null,
    biggest_amount: biggest?.amount ?? 0,
    biggest_category: biggest?.category ?? null,
  }
}

/**
 * Microvitória sem orçamento: semana atual vs média das 4 anteriores
 * (só despesa). Exige histórico real (≥2 semanas anteriores com gasto) e
 * melhora ≥10%. `null` = não há vitória honesta para contar.
 */
export function weekOverAverage(entries: ActivityEntry[], now: number = Date.now()):
  { spent: number; average: number; savings: number } | null {
  const weekTotals = [0, 0, 0, 0, 0]
  for (const e of entries) {
    if (e.kind !== 'expense') continue
    const age = now - new Date(e.created_at).getTime()
    const w = Math.floor(age / (7 * DAY_MS))
    if (w >= 0 && w < 5) weekTotals[w] += e.amount
  }
  const prev = weekTotals.slice(1).filter((v) => v > 0)
  if (prev.length < 2 || weekTotals[0] <= 0) return null
  const average = prev.reduce((s, v) => s + v, 0) / prev.length
  const savings = average - weekTotals[0]
  if (savings < average * 0.1) return null
  return { spent: Math.round(weekTotals[0] * 100) / 100, average: Math.round(average * 100) / 100, savings: Math.round(savings * 100) / 100 }
}
