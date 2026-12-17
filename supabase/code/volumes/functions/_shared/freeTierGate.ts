// Portão do plano Gratuito para funções de IA.
// - Para `assistant` e `receipt`, libera a amostra mensal no app (50 un/mês por
//   padrão, lido do snapshot `gratuito`) desde que haja sinal humano anti-abuso
//   (≥ 3 lançamentos manuais no espaço OU telefone verificado no perfil).
// - Compara `units_used` direto contra o teto do snapshot `gratuito` (nunca
//   confia no `units_pool` antigo de quem expirou no meio do mês).
// - Quando bloqueia, responde 200 com `free_limit_reached:<recurso>` e o app abre o convite.
import { currentMonthBRT } from './dateUtils.ts'

export const FREE_SAMPLE_FEATURES = new Set(['assistant', 'receipt'])
export const FREE_SAMPLE_MIN_ENTRIES = 3
export const FREE_SAMPLE_DEFAULT_POOL = 50

// deno-lint-ignore no-explicit-any
type Client = { from: (t: string) => any; rpc: (fn: string, args: any) => any }

async function readFreeSampleCap(svc: Client): Promise<number> {
  try {
    const { data } = await svc
      .from('plan_price_snapshots')
      .select('units_pool')
      .eq('plan_key', 'gratuito')
      .eq('billing_period', 'monthly')
      .eq('is_current', true)
      .maybeSingle()
    const pool = Number(data?.units_pool ?? 0)
    return pool > 0 ? pool : FREE_SAMPLE_DEFAULT_POOL
  } catch {
    return FREE_SAMPLE_DEFAULT_POOL
  }
}

async function hasHumanProofForFreeSample(svc: Client, userId: string, orgId: string): Promise<boolean> {
  try {
    const { data: prof } = await svc
      .from('profiles')
      .select('phone_verified_at')
      .eq('user_id', userId)
      .maybeSingle()
    if (prof?.phone_verified_at) return true

    const [payRes, recRes] = await Promise.all([
      svc.from('contas_pagar').select('id', { count: 'exact', head: true })
        .eq('organization_id', orgId).neq('status', 'cancelado'),
      svc.from('contas_receber').select('id', { count: 'exact', head: true })
        .eq('organization_id', orgId).neq('status', 'cancelado'),
    ])
    const total = Number(payRes?.count ?? 0) + Number(recRes?.count ?? 0)
    return total >= FREE_SAMPLE_MIN_ENTRIES
  } catch {
    return false
  }
}

export async function assertNotFreeTier(
  svc: Client,
  userId: string,
  corsHeaders: Record<string, string>,
  feature: string,
  opts: { silent?: boolean; orgId?: string | null } = {},
): Promise<Response | null> {
  try {
    let orgId = opts.orgId ?? null
    if (!orgId) {
      const { data } = await svc.from('profiles').select('organization_id').eq('user_id', userId).maybeSingle()
      orgId = data?.organization_id ?? null
    }
    if (!orgId) return null
    const { data: isFree } = await svc.rpc('org_is_free', { _org_id: orgId })
    if (!isFree) return null

    // Amostra mensal segura no app para Assistente e foto de comprovante
    if (!opts.silent && FREE_SAMPLE_FEATURES.has(feature)) {
      const [humanOk, freeCap, counterRes] = await Promise.all([
        hasHumanProofForFreeSample(svc, userId, orgId),
        readFreeSampleCap(svc),
        svc.from('usage_counters')
          .select('units_used')
          .eq('organization_id', orgId)
          .eq('period', currentMonthBRT())
          .maybeSingle(),
      ])
      const used = Number(counterRes?.data?.units_used ?? 0)
      if (humanOk && used < freeCap) {
        return null
      }
      const error = `free_limit_reached:${feature}`
      return new Response(JSON.stringify({
        error,
        free_tier: true,
        free_sample_requires_entries: !humanOk,
        free_sample_exhausted: humanOk && used >= freeCap,
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const error = opts.silent ? 'free_tier' : `free_limit_reached:${feature}`
    return new Response(JSON.stringify({ error, free_tier: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch {
    return null // infra falhou: não derruba a função; o pool/plano seguem valendo
  }
}
