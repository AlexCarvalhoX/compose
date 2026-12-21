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
  /** Data de compra (ISO) do pacote extra que zerou neste mês, quando houver. */
  addonExhaustedOn?: string | null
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
 *
 * A cortesia pode ter prazo (`units_unlimited_until`): sem data vale sem prazo;
 * passada a data, o espaço volta ao limite do plano. A conferência é feita na
 * leitura — não existe cron para "desligar" a chave.
 */
export function isPoolUnlimited(args: {
  orgUnitsUnlimited?: boolean | null
  orgUnitsUnlimitedUntil?: string | null
  unitsPool?: number | null
  now?: Date
}): boolean {
  if (args.orgUnitsUnlimited === true) {
    if (!args.orgUnitsUnlimitedUntil) return true
    const until = new Date(args.orgUnitsUnlimitedUntil).getTime()
    // Data ilegível não pode virar bloqueio de quem recebeu a cortesia.
    if (!Number.isFinite(until)) return true
    if (until > (args.now ?? new Date()).getTime()) return true
  }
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

/** Pacote extra que está sendo gasto agora (o que vence primeiro, como em `debit_units`). */
export type AddonInUse = {
  id: string
  purchased: number
  remaining: number
  purchasedAt: string | null
}

export type AddonState = {
  /** Soma dos pacotes ainda válidos (mesma leitura que `debit_units` faz). */
  liveUnits: number
  inUse: AddonInUse | null
  /** Data de compra (ISO) do último pacote que zerou no período. */
  lastExhaustedOn: string | null
}

/**
 * Faixa de aviso DO PRÓPRIO PACOTE. Nunca usar `used / effective` aqui: essa
 * conta soma plano e pacote, e num plano de 3.500 com pacote de 1.000 já bate
 * 80% depois de gastar só 100 unidades do pacote.
 */
export function addonUsageBand(args: { purchased: number; remaining: number }): 80 | null {
  const purchased = Number(args.purchased ?? 0)
  const remaining = Math.max(0, Number(args.remaining ?? 0))
  if (!(purchased > 0) || !(remaining > 0)) return null
  return (purchased - remaining) / purchased >= 0.8 ? 80 : null
}

/**
 * Retrato dos pacotes extras do espaço. `debit_units` zera `credits_remaining`
 * e MANTÉM `status = 'active'`: pacote zerado é "ativo com saldo 0".
 */
export async function readAddonState(
  supabase: any,
  orgId: string,
  period: string = currentMonthBRT(),
): Promise<AddonState> {
  const empty: AddonState = { liveUnits: 0, inUse: null, lastExhaustedOn: null }
  try {
    const { data, error } = await supabase
      .from('credit_addons')
      .select('id, credits_purchased, credits_remaining, expires_at, status, created_at, updated_at')
      .eq('organization_id', orgId)
      .eq('status', 'active')
    if (error || !Array.isArray(data)) return empty
    const now = Date.now()
    let liveUnits = 0
    let inUse: AddonInUse | null = null
    let inUseExpires = Number.POSITIVE_INFINITY
    let lastExhaustedOn: string | null = null
    let lastExhaustedAt = 0
    for (const row of data) {
      const remaining = Number(row?.credits_remaining ?? 0)
      const expires = row?.expires_at ? new Date(row.expires_at).getTime() : Number.POSITIVE_INFINITY
      if (Number.isFinite(expires) && expires <= now) continue
      if (remaining > 0) {
        liveUnits += remaining
        if (row?.id && (inUse === null || expires < inUseExpires)) {
          inUse = {
            id: String(row.id),
            purchased: Number(row?.credits_purchased ?? 0),
            remaining,
            purchasedAt: row?.created_at ?? null,
          }
          inUseExpires = expires
        }
        continue
      }
      const zeroedAt = row?.updated_at ? new Date(row.updated_at) : null
      if (!zeroedAt || Number.isNaN(zeroedAt.getTime())) continue
      if (currentMonthBRT(zeroedAt) !== period) continue
      if (zeroedAt.getTime() > lastExhaustedAt) {
        lastExhaustedAt = zeroedAt.getTime()
        lastExhaustedOn = row?.created_at ?? null
      }
    }
    return { liveUnits, inUse, lastExhaustedOn }
  } catch {
    return empty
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
      .select('units_unlimited, units_unlimited_until')
      .eq('id', orgId)
      .maybeSingle()
    if (isPoolUnlimited({ orgUnitsUnlimited: org?.units_unlimited, orgUnitsUnlimitedUntil: org?.units_unlimited_until })) {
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
    const addonState = used >= pool ? await readAddonState(supabase, orgId, period) : null
    const addonUnits = addonState?.liveUnits ?? 0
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
        addonExhaustedOn: addonState?.lastExhaustedOn ?? null,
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
  /** Pacote extra em uso quando o saldo do plano já acabou. */
  addonInUse?: AddonInUse | null
  /** Faixa de 80% do próprio pacote em uso (nunca a soma plano + pacote). */
  addonBand?: 80 | null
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
      .select('units_unlimited, units_unlimited_until')
      .eq('id', orgId)
      .maybeSingle()
    if (isPoolUnlimited({ orgUnitsUnlimited: org?.units_unlimited, orgUnitsUnlimitedUntil: org?.units_unlimited_until })) {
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
    const addonState = used >= pool * 0.8 ? await readAddonState(supabase, orgId, period) : null
    const addonUnits = addonState?.liveUnits ?? 0
    const bal = computePoolBalance({ pool, used, addonUnits })

    // Saldo do plano acabou e há pacote em uso: a faixa passa a ser a do pacote.
    const addonInUse = !bal.exhausted && used >= pool ? addonState?.inUse ?? null : null
    if (addonInUse) {
      return {
        period, pool, used, addonUnits, effective: bal.effective, pct: bal.pct,
        band: null, unlimited: false,
        addonInUse, addonBand: addonUsageBand(addonInUse),
      }
    }

    const ratio = bal.effective > 0 ? used / bal.effective : 0
    const band: 80 | 100 | null = bal.exhausted ? 100 : ratio >= 0.8 ? 80 : null

    return { period, pool, used, addonUnits, effective: bal.effective, pct: bal.pct, band, unlimited: false }
  } catch {
    return null
  }
}
