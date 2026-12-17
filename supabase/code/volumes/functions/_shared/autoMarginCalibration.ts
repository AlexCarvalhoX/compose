// deno-lint-ignore-file no-explicit-any
/**
 * Calibração diária de câmbio (1 unidade = R$ 0,005 de custo real de IA)
 * e sugestão mensal de saldos por margem real.
 *
 * Regras:
 * - Roda DENTRO do `lifecycle-scheduler` existente (zero cron novo).
 * - Preços de modelos continuam na tabela oficial `_shared/aiPricing.ts`
 *   (não buscamos preços em sites externos para não depender de terceiros).
 * - Nunca reduz saldo de clientes automaticamente: grava sugestões para
 *   revisão e clique manual do administrador (`plan_units_suggestions`).
 */
import { currentMonthBRT, todayBRT } from './dateUtils.ts'

export const UNIT_COST_BRL = 0.005 // 200 unidades = R$ 1,00 de custo real de IA
const MIN_USD_BRL = 3.5
const MAX_USD_BRL = 10.0
const MAX_DAILY_DELTA_PCT = 0.15
const MIN_USD_PER_UNIT = 0.0002
const MAX_USD_PER_UNIT = 0.003

export function validateUsdBrlRate(candidate: number, previous?: number | null): boolean {
  if (!Number.isFinite(candidate)) return false
  if (candidate < MIN_USD_BRL || candidate > MAX_USD_BRL) return false
  if (previous && Number.isFinite(previous) && previous > 0) {
    const delta = Math.abs(candidate - previous) / previous
    if (delta > MAX_DAILY_DELTA_PCT) return false
  }
  return true
}

export function computeAnchoredUsdPerUnit(
  usdBrl: number,
  aiMultiplier: number,
  unitCostBrl: number = UNIT_COST_BRL,
): number {
  const rate = Number.isFinite(usdBrl) && usdBrl > 0 ? usdBrl : 5.59
  const mult = Number.isFinite(aiMultiplier) && aiMultiplier > 0 ? aiMultiplier : 1.5
  const raw = unitCostBrl / (rate * mult)
  const clamped = Math.min(MAX_USD_PER_UNIT, Math.max(MIN_USD_PER_UNIT, raw))
  return Number(clamped.toFixed(6))
}

async function fetchLiveUsdBrl(): Promise<{ rate: number; source: string } | null> {
  const providers: Array<{ name: string; url: string; extract: (d: any) => number }> = [
    {
      name: 'awesomeapi',
      url: 'https://economia.awesomeapi.com.br/json/last/USD-BRL',
      extract: (d) => Number(d?.USDBRL?.bid),
    },
    {
      name: 'open_er_api',
      url: 'https://open.er-api.com/v6/latest/USD',
      extract: (d) => Number(d?.rates?.BRL),
    },
    {
      name: 'frankfurter',
      url: 'https://api.frankfurter.app/latest?from=USD&to=BRL',
      extract: (d) => Number(d?.rates?.BRL),
    },
  ]

  for (const p of providers) {
    try {
      const resp = await fetch(p.url, { signal: AbortSignal.timeout(6000) })
      if (!resp.ok) continue
      const data = await resp.json()
      const rate = p.extract(data)
      if (Number.isFinite(rate) && rate >= MIN_USD_BRL && rate <= MAX_USD_BRL) {
        return { rate: Number(rate.toFixed(4)), source: p.name }
      }
    } catch {
      /* tenta próximo provedor */
    }
  }
  return null
}

export async function runDailyCurrencyAndUnitCalibration(supabase: any): Promise<{
  usd_brl: number
  ai_multiplier: number
  usd_per_unit: number
  source: string
  updated: boolean
}> {
  const { data: finRow } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', 'finance_settings')
    .maybeSingle()

  const fin = (finRow?.value && typeof finRow.value === 'object') ? finRow.value : {}
  const prevUsd = Number(fin.usd_brl ?? 5.59) || 5.59
  const aiMultiplier = Number(fin.ai_multiplier ?? 1.5) || 1.5
  const unitCostBrl = Number(fin.unit_cost_brl ?? UNIT_COST_BRL) || UNIT_COST_BRL

  const live = await fetchLiveUsdBrl()
  let usdBrl = prevUsd
  let source = 'cached'
  let updated = false

  if (live && validateUsdBrlRate(live.rate, prevUsd)) {
    usdBrl = live.rate
    source = live.source
    updated = true
  }

  const usdPerUnit = computeAnchoredUsdPerUnit(usdBrl, aiMultiplier, unitCostBrl)
  const today = todayBRT()

  await supabase.from('app_settings').upsert([
    {
      key: 'finance_settings',
      value: { ...fin, usd_brl: usdBrl, ai_multiplier: aiMultiplier, unit_cost_brl: unitCostBrl, fx_updated_at: today, fx_source: source },
      updated_at: new Date().toISOString(),
    },
    {
      key: 'pricing.brl_per_usd',
      value: { value: usdBrl, updated_reason: `Câmbio diário (${source} ${today})` },
      updated_at: new Date().toISOString(),
    },
    {
      key: 'pricing.usd_per_unit',
      value: { value: usdPerUnit, updated_reason: `Ancorado R$ ${unitCostBrl.toFixed(3)} / (${usdBrl} × ${aiMultiplier})` },
      updated_at: new Date().toISOString(),
    },
  ], { onConflict: 'key' })

  return { usd_brl: usdBrl, ai_multiplier: aiMultiplier, usd_per_unit: usdPerUnit, source, updated }
}

export interface MarginPlanRow {
  plan_key: string
  active_orgs: number
  units_pool: number
  avg_units_used: number
  max_units_used: number
  orgs_over_100_pct: number
  net_revenue_brl: number
  ai_cost_brl: number
  ai_cost_pct: number | null
  margin_pct: number | null
}

export interface UnitsSuggestion {
  plan_key: string
  current_units_pool: number
  suggested_units_pool: number
  risk_level: 'ok' | 'attention' | 'risk'
  rationale: string
}

const PAID_KEYS = new Set([
  'pessoal', 'pessoal_plus', 'casal', 'casal_plus', 'empresarial', 'empresarial_plus',
])

function roundStep100(n: number): number {
  return Math.max(500, Math.round(n / 100) * 100)
}

/**
 * Calcula a sugestão mensal de saldo por plano (função pura):
 * - Meta de custo médio de IA na base: ~20% da receita líquida (faixa saudável ≤ 30%).
 * - Pior cliente individual (100% usado): teto ≤ 45% da receita líquida média do plano.
 * - Nunca recomenda cortes bruscos (> 25% num mês).
 */
export function computeMonthlyPlanUnitsSuggestions(rows: MarginPlanRow[]): UnitsSuggestion[] {
  const out: UnitsSuggestion[] = []
  for (const r of rows) {
    if (!PAID_KEYS.has(r.plan_key)) continue
    const curPool = Number(r.units_pool || 0)
    if (curPool <= 0) continue
    const active = Number(r.active_orgs || 0)
    const netRev = Number(r.net_revenue_brl || 0)
    const aiCostPct = r.ai_cost_pct != null ? Number(r.ai_cost_pct) : null

    let risk: 'ok' | 'attention' | 'risk' = 'ok'
    let suggested = curPool
    let rationale = 'Margem dentro da faixa saudável (custo de IA ≤ 20% da receita líquida).'

    if (aiCostPct != null && aiCostPct > 30) {
      risk = 'risk'
      const netPerOrg = active > 0 ? netRev / active : 0
      const capByWorstCase = netPerOrg > 0 ? roundStep100((netPerOrg * 0.45) / UNIT_COST_BRL) : curPool
      suggested = Math.max(roundStep100(curPool * 0.75), Math.min(curPool, capByWorstCase))
      rationale = `Custo de IA em ${aiCostPct.toFixed(1)}% da receita líquida (acima da faixa de 30%). Revisar saldo para proteger margem.`
    } else if (aiCostPct != null && aiCostPct > 20) {
      risk = 'attention'
      rationale = `Custo de IA em ${aiCostPct.toFixed(1)}% da receita líquida (atenção: entre 20% e 30%). Monitorar antes de mexer no saldo.`
    } else if (Number(r.orgs_over_100_pct || 0) > 0 && (aiCostPct == null || aiCostPct < 15)) {
      risk = 'attention'
      const netPerOrg = active > 0 ? netRev / active : 0
      const maxSafe = netPerOrg > 0 ? roundStep100((netPerOrg * 0.40) / UNIT_COST_BRL) : curPool
      if (maxSafe > curPool) {
        suggested = Math.min(maxSafe, roundStep100(curPool * 1.15))
        rationale = `Margem folgada (${aiCostPct != null ? aiCostPct.toFixed(1) + '% em IA' : 'sem estouro'}) com ${r.orgs_over_100_pct} cliente(s) batendo 100%. Há espaço para subir o saldo.`
      }
    }

    out.push({
      plan_key: r.plan_key,
      current_units_pool: curPool,
      suggested_units_pool: suggested,
      risk_level: risk,
      rationale,
    })
  }
  return out
}

function previousMonthBRT(): string {
  const cur = currentMonthBRT() // YYYY-MM
  const [y, m] = cur.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 2, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

export async function runMonthlyMarginSuggestions(
  supabase: any,
  opts: { force?: boolean; period?: string } = {},
): Promise<{ skipped?: boolean; period: string; suggestions: number; alerts: number }> {
  const today = todayBRT() // YYYY-MM-DD
  const day = Number(today.slice(8, 10))
  const period = opts.period ?? (day === 1 ? previousMonthBRT() : currentMonthBRT())
  if (!opts.force && day !== 1) {
    return { skipped: true, period, suggestions: 0, alerts: 0 }
  }

  const { data: rows, error } = await supabase.rpc('admin_ai_pool_margin_report', { p_period: period })
  if (error || !Array.isArray(rows)) {
    console.warn('[margin_calibration] report failed:', error?.message)
    return { period, suggestions: 0, alerts: 0 }
  }

  const suggestions = computeMonthlyPlanUnitsSuggestions(rows as MarginPlanRow[])
  const rowByPlan = new Map((rows as MarginPlanRow[]).map((r) => [r.plan_key, r]))
  let alerts = 0

  for (const s of suggestions) {
    const r = rowByPlan.get(s.plan_key)
    if (!r) continue
    await supabase.from('plan_units_suggestions').upsert({
      period,
      plan_key: s.plan_key,
      current_units_pool: s.current_units_pool,
      suggested_units_pool: s.suggested_units_pool,
      active_orgs: Number(r.active_orgs || 0),
      avg_units_used: Number(r.avg_units_used || 0),
      max_units_used: Number(r.max_units_used || 0),
      net_revenue_brl: Number(r.net_revenue_brl || 0),
      ai_cost_brl: Number(r.ai_cost_brl || 0),
      ai_cost_pct: r.ai_cost_pct,
      margin_pct: r.margin_pct,
      risk_level: s.risk_level,
      rationale: s.rationale,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'period,plan_key' })

    if (s.risk_level === 'risk') {
      alerts++
      await supabase.rpc('emit_admin_notification', {
        p_kind: 'margin_risk_alert',
        p_severity: 'warning',
        p_title: `Margem de IA em alerta no plano ${s.plan_key}`,
        p_body: `${s.rationale} Sugestão pronta em /admin/observabilidade (nada foi alterado automaticamente).`,
        p_dedup_key: `margin_risk:${period}:${s.plan_key}`,
        p_metadata: { period, plan_key: s.plan_key, suggested_units_pool: s.suggested_units_pool, ai_cost_pct: r.ai_cost_pct },
      }).then(() => {}, () => {})
    }
  }

  return { period, suggestions: suggestions.length, alerts }
}