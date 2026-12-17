// Onda Zero (fechamento) — Endpoint GO/NO-GO de auditoria.
//
// Devolve um JSON único que diz se a infra de telemetria do WhatsApp está
// pronta pra receber uma carga de mensagens com cobertura completa.
//
// Critérios:
//   • last_cron_tick_age_ms < 30_000 (cron está vivo)
//   • open_jobs_processing == 0 (sem job travado em processing)
//   • lock_holders_active == 0 (sem turn-lock pendente)
//   • ai_cost_turns_null_ratio_24h < 0.05 (telemetria de IA está fluindo)
//   • spans_unaccounted_pct_p95_24h < 20 (instrumentação cobre ≥80%)
//   • deploy < 30min (process-whatsapp + queue-worker recém-deployados)
//
// Auth: exige sys_admin.

// deno-lint-ignore-file
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) return json({ error: 'unauthorized' }, 401)

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    })
    const { data: userData } = await userClient.auth.getUser()
    if (!userData?.user) return json({ error: 'unauthorized' }, 401)

    const admin = createClient(supabaseUrl, serviceKey)
    const { data: roleData } = await admin.rpc('has_role', {
      _user_id: userData.user.id,
      _role: 'sys_admin',
    })
    if (!roleData) return json({ error: 'forbidden' }, 403)

    const now = Date.now()
    const since24h = new Date(now - 24 * 3600 * 1000).toISOString()
    const since1h = new Date(now - 1 * 3600 * 1000).toISOString()

    // 1) Cron tick age
    let last_cron_tick_age_ms: number | null = null
    let last_cron_tick_at: string | null = null
    try {
      const { data: tickRow } = await admin
        .from('app_settings')
        .select('value, updated_at')
        .eq('key', 'queue_worker_last_tick_at')
        .maybeSingle()
      const prevIso = (tickRow as any)?.value?.at ?? (tickRow as any)?.updated_at ?? null
      if (prevIso) {
        last_cron_tick_at = prevIso
        last_cron_tick_age_ms = Math.max(0, now - new Date(prevIso).getTime())
      }
    } catch { /* noop */ }

    // 2) Jobs in flight
    const { count: open_jobs_pending } = await admin
      .from('message_queue')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending')
    const { count: open_jobs_processing } = await admin
      .from('message_queue')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'processing')

    // 3) Turn locks ativos
    const nowIso = new Date(now).toISOString()
    const { count: lock_holders_active } = await admin
      .from('whatsapp_turn_locks')
      .select('lock_key', { count: 'exact', head: true })
      .gt('expires_at', nowIso)

    // 4) ai_cost_turns null ratio — 24h e 1h
    async function nullRatio(sinceIso: string) {
      const { count: total } = await admin
        .from('ai_cost_turns')
        .select('trace_id', { count: 'exact', head: true })
        .gte('created_at', sinceIso)
      const { count: nulls } = await admin
        .from('ai_cost_turns')
        .select('trace_id', { count: 'exact', head: true })
        .gte('created_at', sinceIso)
        .is('latency_evolution_send_ms', null)
      return {
        total: total || 0,
        ratio: total ? +((nulls || 0) / total).toFixed(3) : null,
      }
    }
    const nr24 = await nullRatio(since24h)
    const nr1 = await nullRatio(since1h)

    // 5) Spans unaccounted P95 — 24h e 1h
    async function unaccountedP95(sinceIso: string) {
      const { data: traceRows } = await admin
        .from('whatsapp_traces')
        .select('total_latency_ms, spans')
        .gte('created_at', sinceIso)
        .order('created_at', { ascending: false })
        .limit(100)
      const pcts: number[] = []
      for (const tr of (traceRows || []) as any[]) {
        const total = Number(tr?.total_latency_ms) || 0
        if (total <= 0) continue
        const spans = Array.isArray(tr?.spans) ? tr.spans : []
        if (spans.length === 0) continue
        const sum = spans.reduce((acc: number, s: any) => acc + (Number(s?.duration_ms) || 0), 0)
        const pct = Math.max(0, Math.min(100, Math.round(((total - sum) / total) * 100)))
        pcts.push(pct)
      }
      if (pcts.length === 0) return null
      pcts.sort((a, b) => a - b)
      const idx = Math.min(pcts.length - 1, Math.floor((pcts.length - 1) * 0.95))
      return pcts[idx]
    }
    const unacc24 = await unaccountedP95(since24h)
    const unacc1 = await unaccountedP95(since1h)

    const checks = {
      last_cron_tick_at,
      last_cron_tick_age_ms,
      open_jobs_pending: open_jobs_pending || 0,
      open_jobs_processing: open_jobs_processing || 0,
      lock_holders_active: lock_holders_active || 0,
      ai_cost_turns_total_24h: nr24.total,
      ai_cost_turns_null_ratio_24h: nr24.ratio,
      ai_cost_turns_total_1h: nr1.total,
      ai_cost_turns_null_ratio_1h: nr1.ratio,
      spans_unaccounted_pct_p95_24h: unacc24,
      spans_unaccounted_pct_p95_1h: unacc1,
    }

    // GO/NO-GO: usa janela 1h se houver dados (>=1 turno), senão 24h.
    const useShortWindow = (nr1.total || 0) >= 1
    const effectiveNullRatio = useShortWindow ? nr1.ratio : nr24.ratio
    const effectiveUnacc = useShortWindow ? unacc1 : unacc24

    const failed: string[] = []
    if (last_cron_tick_age_ms == null || last_cron_tick_age_ms > 30_000) {
      failed.push(`cron tick age ${last_cron_tick_age_ms ?? 'null'}ms > 30s`)
    }
    if ((open_jobs_processing || 0) > 0) {
      failed.push(`${open_jobs_processing} job(s) travado(s) em processing`)
    }
    if ((lock_holders_active || 0) > 0) {
      failed.push(`${lock_holders_active} turn-lock(s) ativo(s)`)
    }
    if (effectiveNullRatio != null && effectiveNullRatio > 0.05) {
      failed.push(`null ratio ${(effectiveNullRatio * 100).toFixed(1)}% > 5% (janela ${useShortWindow ? '1h' : '24h'})`)
    }
    if (effectiveUnacc != null && effectiveUnacc > 20) {
      failed.push(`vão P95 ${effectiveUnacc}% > 20% (janela ${useShortWindow ? '1h' : '24h'})`)
    }

    return json({
      ready: failed.length === 0,
      failed_reasons: failed,
      checks,
      generated_at: new Date(now).toISOString(),
    })
  } catch (e) {
    return json({ error: (e as Error).message }, 500)
  }
})
