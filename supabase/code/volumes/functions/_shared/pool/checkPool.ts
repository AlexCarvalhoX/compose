/**
 * PR-C5 — Copy Vermelho unificada (pool esgotado).
 *
 * Consulta `usage_counters(units_used, units_pool)` para a org+período atual
 * e devolve se o pool foi esgotado. Fail-open em qualquer erro de infra —
 * pool exhaustion NUNCA pode virar 500 no pipeline.
 *
 * Régua (alinhada com `debit_units`):
 *   - pool efetivo = `units_pool` + add-ons VIVOS (`credit_addons.credits_remaining`
 *     com `expires_at` no futuro). O portão precisa enxergar o que o débito
 *     enxerga; senão o add-on de R$ 9,90 é vendido e não desbloqueia nada.
 *   - `units_pool < 0` significa ILIMITADO (cortesia/org interna) — nunca bloqueia.
 *   - `units_pool = 0` significa "plano sem pool configurado" — também não bloqueia.
 *
 * Kill-switch: `AXIA_POOL_ENFORCEMENT` (default ON — desligar apenas em emergência).
 *
 * Uso:
 *   const gate = await checkPoolBeforeAI(supabase, orgId)
 *   if (!gate.ok) return renderPoolExhausted(gate)
 */

import { flagEnabled } from '../flags/registry.ts'
import { currentMonthBRT } from '../dateUtils.ts'

export type PoolCheckOk = {
  ok: true
  enforced: boolean
  pool: number
  used: number
  remaining: number
  addonUnits?: number
  unlimited?: boolean
}

export type PoolCheckBlock = {
  ok: false
  reason: 'pool_exhausted'
  pool: number
  used: number
  remaining: number   // sempre ≤ 0 aqui
  overdraft: number   // = -remaining
  addonUnits: number
}

export type PoolCheckResult = PoolCheckOk | PoolCheckBlock

const OPEN_RESULT: PoolCheckOk = {
  ok: true,
  enforced: false,
  pool: 0,
  used: 0,
  remaining: 0,
}

export function poolEnforcementEnabled(): boolean {
  return flagEnabled('AXIA_POOL_ENFORCEMENT')
}

/**
 * Fonte única de isenção de pool (usada pelo portão E pelos avisos).
 * Só isenta espaços explicitamente marcados como ilimitados (`units_unlimited`
 * ou `units_pool < 0`). Trial grátis e cupons nunca entram aqui.
 */
export function isPoolUnlimited(args: {
  orgUnitsUnlimited?: boolean | null
  unitsPool?: number | null
}): boolean {
  if (args.orgUnitsUnlimited === true) return true
  if (args.unitsPool != null && Number(args.unitsPool) < 0) return true
  return false
}

/**
 * Fonte única do saldo restante e da porcentagem usada (alinha com `debit_units`).
 *
 * Como `debit_units` soma o excedente em `usage_counters.units_used` E subtrai
 * o mesmo valor de `credit_addons.credits_remaining`, fazer `pool + addon - used`
 * descontava o pacote extra DUAS vezes. A conta correta é:
 *   - `remaining = max(0, pool - used) + addonUnits`
 *   - `effective = used + remaining` (só bate 100% quando `remaining === 0`).
 */
export function computePoolBalance(args: {
  pool: number
  used: number
  addonUnits?: number
}): { remaining: number; effective: number; pct: number; exhausted: boolean } {
  const pool = Math.max(0, Number(args.pool ?? 0))
  const used = Math.max(0, Number(args.used ?? 0))
  const addon = Math.max(0, Number(args.addonUnits ?? 0))
  const remaining = Math.max(0, pool - used) + addon
  const effective = used + remaining
  const exhausted = pool > 0 && remaining <= 0
  const pct = effective > 0
    ? Math.min(100, Math.round((used / effective) * 100))
    : (exhausted ? 100 : 0)
  return { remaining, effective, pct, exhausted }
}

/** Soma dos add-ons ainda válidos (mesma leitura que `debit_units` faz). */
async function liveAddonUnits(supabase: any, orgId: string): Promise<number> {
  try {
    const { data, error } = await supabase
      .from('credit_addons')
      .select('credits_remaining, expires_at, status')
      .eq('organization_id', orgId)
      .eq('status', 'active')
    if (error || !Array.isArray(data)) return 0
    const now = Date.now()
    return data.reduce((sum: number, row: any) => {
      const remaining = Number(row?.credits_remaining ?? 0)
      if (!(remaining > 0)) return sum

      const expires = row?.expires_at ? new Date(row.expires_at).getTime() : Number.POSITIVE_INFINITY
      if (Number.isFinite(expires) && expires <= now) return sum
      return sum + remaining
    }, 0)
  } catch {
    return 0
  }
}

export async function checkPoolBeforeAI(
  supabase: any,
  orgId: string | null | undefined,
  opts?: { period?: string },
): Promise<PoolCheckResult> {
  // Sem org = sem enforcement possível (call público, health-check, etc).
  if (!orgId) return OPEN_RESULT
  // Kill-switch: se desligado explicitamente, retorna ok sem tocar no DB.
  if (!poolEnforcementEnabled()) return OPEN_RESULT

  try {
    const period = opts?.period ?? currentMonthBRT()

    // Cortesia/org interna: nunca bloqueia (o consumo continua sendo medido).
    const { data: org } = await supabase
      .from('organizations')
      .select('units_unlimited')
      .eq('id', orgId)
      .maybeSingle()
    if (isPoolUnlimited({ orgUnitsUnlimited: org?.units_unlimited })) {
      return { ok: true, enforced: true, pool: -1, used: 0, remaining: Number.MAX_SAFE_INTEGER, unlimited: true }
    }

    const { data, error } = await supabase
      .from('usage_counters')
      .select('units_used, units_pool')
      .eq('organization_id', orgId)
      .eq('period', period)
      .maybeSingle()

    if (error) return OPEN_RESULT
    const pool = Number(data?.units_pool ?? 0)
    const used = Number(data?.units_used ?? 0)

    // pool < 0 = ilimitado (marcação manual no contador). pool = 0 = plano sem pool definido.
    if (isPoolUnlimited({ unitsPool: pool })) {
      return { ok: true, enforced: true, pool, used, remaining: Number.MAX_SAFE_INTEGER, unlimited: true }
    }
    if (pool === 0) return { ok: true, enforced: true, pool, used, remaining: 0 }


    // Add-on vivo faz parte do pool efetivo — o portão precisa aceitar o que vendemos.
    const addonUnits = used >= pool ? await liveAddonUnits(supabase, orgId) : 0
    const bal = computePoolBalance({ pool, used, addonUnits })

    if (bal.exhausted) {
      const overdraft = Math.max(0, used - pool)
      console.info('[pool_exhausted]', JSON.stringify({
        org: orgId, period, pool, used, addonUnits, overdraft,
      }))
      return {
        ok: false,
        reason: 'pool_exhausted',
        pool,
        used,
        remaining: 0,
        overdraft,
        addonUnits,
      }
    }

    return { ok: true, enforced: true, pool, used, remaining: bal.remaining, addonUnits }
  } catch {
    // Fail-open — infra flaky não pode travar a IA.
    return OPEN_RESULT
  }
}

export type PoolUsageSnapshot = {
  period: string
  pool: number
  used: number
  addonUnits: number
  effective: number
  pct: number
  band: 80 | 100 | null
  unlimited: boolean
}

/**
 * Leitura factual do consumo do pool (independente de `AXIA_POOL_ENFORCEMENT`).
 * Usada para avisos informativos de 80% e 100% sob cadência durável.
 * Fail-open: retorna `null` em qualquer erro de banco.
 */
export async function readPoolUsageSnapshot(
  supabase: any,
  orgId: string | null | undefined,
  opts?: { period?: string },
): Promise<PoolUsageSnapshot | null> {
  if (!supabase || !orgId) return null
  try {
    const period = opts?.period ?? currentMonthBRT()

    const { data: org } = await supabase
      .from('organizations')
      .select('units_unlimited')
      .eq('id', orgId)
      .maybeSingle()
    if (isPoolUnlimited({ orgUnitsUnlimited: org?.units_unlimited })) {
      return { period, pool: -1, used: 0, addonUnits: 0, effective: -1, pct: 0, band: null, unlimited: true }
    }

    const { data, error } = await supabase
      .from('usage_counters')
      .select('units_used, units_pool')
      .eq('organization_id', orgId)
      .eq('period', period)
      .maybeSingle()

    if (error || !data) return null
    const pool = Number(data.units_pool ?? 0)
    const used = Number(data.units_used ?? 0)
    if (isPoolUnlimited({ unitsPool: pool })) {
      return { period, pool, used, addonUnits: 0, effective: -1, pct: 0, band: null, unlimited: true }
    }
    if (pool === 0 || used <= 0) {
      return { period, pool, used, addonUnits: 0, effective: pool, pct: 0, band: null, unlimited: false }
    }

    // Só consulta add-ons quando o uso já se aproxima da primeira faixa (80%).
    const addonUnits = used >= pool * 0.8 ? await liveAddonUnits(supabase, orgId) : 0
    const bal = computePoolBalance({ pool, used, addonUnits })
    const ratio = bal.effective > 0 ? used / bal.effective : 0
    const band: 80 | 100 | null = bal.exhausted ? 100 : ratio >= 0.8 ? 80 : null

    return { period, pool, used, addonUnits, effective: bal.effective, pct: bal.pct, band, unlimited: false }
  } catch {
    return null
  }
}
