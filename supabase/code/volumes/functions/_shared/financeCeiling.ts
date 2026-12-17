/**
 * Aviso de custo perto do teto (monitoramento de lucro, nunca bloqueio).
 *
 * Teto do cliente = `band_red_pct` × preço mensal do plano (mesma régua da aba
 * Saúde, `src/lib/financeHealth.ts`). Custo do mês = IA registrada em
 * `ai_call_log` × câmbio × multiplicador. A parte fixa (servidor) fica fora:
 * ela depende de quantos clientes estão ativos e não é do cliente.
 *
 * Disparo: só quando uma conversa gasta IA (sem cron). Cada nível (80/100)
 * sai no máximo uma vez por mês — garantido pela chave única de
 * `finance_ceiling_alerts`, não por memória do processo.
 */
import { canonicalPlanKey, planMonthlyPrice } from './pricing.ts'
import { fetchAllRows } from './fetchAllRows.ts'
import { currentMonthBRT } from './dateUtils.ts'

export interface CeilingSettings {
  usd_brl: number
  ai_multiplier: number
  band_red_pct: number
  alert_ceiling_pct: number
}

export const DEFAULT_CEILING_SETTINGS: CeilingSettings = {
  usd_brl: 5.5,
  ai_multiplier: 2,
  band_red_pct: 60,
  alert_ceiling_pct: 80,
}

export interface CeilingEval {
  level: 0 | 80 | 100
  costBrl: number
  ceilingBrl: number
  pctOfCeiling: number
}

/** Regra pura. Plano sem preço (teste, suspenso, gratuito) nunca avisa. */
export function evaluateCeiling(planStatus: string | null, aiUsd: number, s: CeilingSettings): CeilingEval {
  const price = planMonthlyPrice(canonicalPlanKey(planStatus ?? ''))
  const costBrl = Math.round((Number(aiUsd) || 0) * s.usd_brl * s.ai_multiplier * 100) / 100
  const ceilingBrl = Math.round(price * (s.band_red_pct / 100) * 100) / 100
  if (!(ceilingBrl > 0)) return { level: 0, costBrl, ceilingBrl: 0, pctOfCeiling: 0 }
  const pct = (costBrl / ceilingBrl) * 100
  const level = pct >= 100 ? 100 : pct >= s.alert_ceiling_pct ? 80 : 0
  return { level, costBrl, ceilingBrl, pctOfCeiling: Math.round(pct) }
}

// Só evita reconsultar o banco a cada chamada da mesma conversa. A garantia
// de "uma vez por mês" é da tabela.
const lastCheck = new Map<string, number>()
const RECHECK_MS = 5 * 60 * 1000

const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

/** Fire-and-forget. Qualquer falha é engolida: nunca derruba a conversa. */
export async function checkCostCeiling(supabase: any, orgId: string | null | undefined): Promise<void> {
  try {
    if (!supabase || !orgId) return
    const now = Date.now()
    if ((lastCheck.get(orgId) ?? 0) > now - RECHECK_MS) return
    lastCheck.set(orgId, now)
    if (lastCheck.size > 500) lastCheck.clear()

    const month = currentMonthBRT()
    const since = `${month}-01T03:00:00Z`

    const [{ data: org }, { data: cfg }, { data: rows }] = await Promise.all([
      supabase.from('organizations').select('name, plan_status').eq('id', orgId).maybeSingle(),
      supabase.from('app_settings').select('value').eq('key', 'finance_settings').maybeSingle(),
      fetchAllRows(() => supabase.from('ai_call_log').select('est_cost_usd').eq('organization_id', orgId).gte('created_at', since).order('id')),
    ])
    if (!org) return
    const s: CeilingSettings = { ...DEFAULT_CEILING_SETTINGS, ...((cfg?.value as Partial<CeilingSettings>) ?? {}) }
    const usd = (rows ?? []).reduce((t: number, r: any) => t + (Number(r.est_cost_usd) || 0), 0)
    const ev = evaluateCeiling(org.plan_status, usd, s)
    if (ev.level === 0) return

    const levels = ev.level === 100 ? [80, 100] : [80]
    for (const level of levels) {
      const { data: ins, error } = await supabase.from('finance_ceiling_alerts')
        .upsert({ organization_id: orgId, month, level, cost_brl: ev.costBrl, ceiling_brl: ev.ceilingBrl },
          { onConflict: 'organization_id,month,level', ignoreDuplicates: true })
        .select('level')
      if (error || !ins?.length) continue
      // Se já estourou, avisa só o nível mais alto ainda não avisado.
      if (level === 80 && ev.level === 100) continue
      await supabase.rpc('emit_admin_notification', {
        _event_type: 'finance_ceiling',
        _entity_id: orgId,
        _title: level === 100
          ? `${org.name ?? 'Cliente'} passou do teto de custo`
          : `${org.name ?? 'Cliente'} chegou a ${ev.pctOfCeiling}% do teto de custo`,
        _body: `Plano ${canonicalPlanKey(org.plan_status ?? '')}: custo de IA no mês ${brl(ev.costBrl)} de um teto de ${brl(ev.ceilingBrl)}. Só monitoramento — nada foi bloqueado.`,
        _route: '/admin/financeiro?tab=saude',
        _priority: level === 100 ? 'high' : 'normal',
        _payload: { month, level, cost_brl: ev.costBrl, ceiling_brl: ev.ceilingBrl },
      })
    }
  } catch (e) {
    console.warn('[finance_ceiling_check_failed]', String(e))
  }
}
