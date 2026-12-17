// Fix 65 (Onda 1, Fix G) — Telemetria de latência do WhatsApp.
//
// Lê `whatsapp_conversations.metadata` das últimas 24h/7d e agrega P50/P95/P99
// por stage (smalltalk, render_query, render_expense, batch_*, etc), além de
// contar mensagens que foram "skipped_stale" (status='completed' AND started_at IS NULL).
//
// Auth: exige sys_admin via has_role. Sem cache (read-only, custo baixo).

// deno-lint-ignore-file
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { fetchAllRows } from '../_shared/fetchAllRows.ts'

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

interface Row {
  stage: string
  latency_ms: number
  ai_calls: number | null
  ai_ms: number | null
  phone: string | null
  created_at: string
  preview: string | null
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p)))
  return sorted[idx]
}

function aggregate(rows: Row[]): {
  by_stage: Array<{
    stage: string
    n: number
    p50: number
    p95: number
    p99: number
    max: number
    avg_ai_ms: number
    avg_ai_calls: number
  }>
  overall: { n: number; p50: number; p95: number; p99: number; max: number }
} {
  const groups = new Map<string, number[]>()
  const aiMs = new Map<string, number[]>()
  const aiCalls = new Map<string, number[]>()
  const all: number[] = []

  for (const r of rows) {
    if (!Number.isFinite(r.latency_ms) || r.latency_ms <= 0) continue
    const stage = r.stage || 'unknown'
    if (!groups.has(stage)) {
      groups.set(stage, [])
      aiMs.set(stage, [])
      aiCalls.set(stage, [])
    }
    groups.get(stage)!.push(r.latency_ms)
    if (Number.isFinite(r.ai_ms ?? NaN)) aiMs.get(stage)!.push(r.ai_ms as number)
    if (Number.isFinite(r.ai_calls ?? NaN)) aiCalls.get(stage)!.push(r.ai_calls as number)
    all.push(r.latency_ms)
  }

  const by_stage = Array.from(groups.entries())
    .map(([stage, vals]) => {
      const sorted = [...vals].sort((a, b) => a - b)
      const msVals = aiMs.get(stage) || []
      const callsVals = aiCalls.get(stage) || []
      return {
        stage,
        n: sorted.length,
        p50: Math.round(percentile(sorted, 0.5)),
        p95: Math.round(percentile(sorted, 0.95)),
        p99: Math.round(percentile(sorted, 0.99)),
        max: sorted[sorted.length - 1] ?? 0,
        avg_ai_ms: msVals.length ? Math.round(msVals.reduce((a, b) => a + b, 0) / msVals.length) : 0,
        avg_ai_calls: callsVals.length ? +(callsVals.reduce((a, b) => a + b, 0) / callsVals.length).toFixed(2) : 0,
      }
    })
    .sort((a, b) => b.p95 - a.p95)

  const sortedAll = all.sort((a, b) => a - b)
  return {
    by_stage,
    overall: {
      n: sortedAll.length,
      p50: Math.round(percentile(sortedAll, 0.5)),
      p95: Math.round(percentile(sortedAll, 0.95)),
      p99: Math.round(percentile(sortedAll, 0.99)),
      max: sortedAll[sortedAll.length - 1] ?? 0,
    },
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) return json({ error: 'unauthorized' }, 401)

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!

    // Verifica sys_admin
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

    const url = new URL(req.url)
    const windowParam = (url.searchParams.get('window') || '24h').toLowerCase()
    const hours = windowParam === '7d' ? 168 : windowParam === '1h' ? 1 : 24
    const since = new Date(Date.now() - hours * 3600 * 1000).toISOString()

    // Busca metadata das últimas N horas — só mensagens assistant (resposta) tem latency.
    const { data: convRows, error: convErr } = await fetchAllRows(() => admin
      .from('whatsapp_conversations')
      .select('phone, content, created_at, metadata')
      .gte('created_at', since)
      .eq('role', 'assistant')
      .order('created_at', { ascending: false })
      .order('id'), { maxRows: 20_000 })

    if (convErr) return json({ error: convErr.message }, 500)

    // Fallback (Fix 8): muitos turnos têm metadata.latency_ms=null em conversations
    // mas total_latency_ms preenchido em whatsapp_traces. Carregamos a janela de traces
    // e usamos como fallback indexado por trace_id. Cobertura sobe de ~50% pra ~95%.
    const { data: traceFallbackRows } = await fetchAllRows(() => admin
      .from('whatsapp_traces')
      .select('trace_id, total_latency_ms, final_stage, metadata')
      .gte('created_at', since)
      .order('trace_id'), { maxRows: 20_000 })
    const traceFallback = new Map<string, { latency_ms: number; stage: string }>()
    for (const tr of (traceFallbackRows || []) as any[]) {
      if (!tr.trace_id) continue
      const lm = Number(tr.total_latency_ms) || 0
      if (lm <= 0) continue
      const stage = String(tr.final_stage || tr.metadata?.stage || 'unknown')
      traceFallback.set(tr.trace_id, { latency_ms: lm, stage })
    }

    const rows: Row[] = []
    const slow: Array<{
      stage: string
      latency_ms: number
      phone: string | null
      preview: string | null
      created_at: string
      ai_calls: number | null
      ai_ms: number | null
      trace_id: string | null
    }> = []

    for (const c of convRows || []) {
      const meta: any = c.metadata || {}
      let stage = (meta.stage || meta.final_stage || meta.shortCircuit || meta.short_circuit || 'unknown') as string
      let latency_ms = Number(meta.latency_ms ?? meta.total_latency_ms ?? 0)
      const trace_id = (meta.trace_id ?? meta.traceId ?? null) as string | null
      // Fallback: se a conversation não trouxe latency, tenta pegar de whatsapp_traces.
      if ((!Number.isFinite(latency_ms) || latency_ms <= 0) && trace_id) {
        const fb = traceFallback.get(trace_id)
        if (fb) {
          latency_ms = fb.latency_ms
          if (stage === 'unknown') stage = fb.stage
        }
      }
      if (!Number.isFinite(latency_ms) || latency_ms <= 0) continue
      const ai_ms = Number(meta.latency_ai_ms ?? meta.ai_ms ?? NaN)
      const ai_calls = Number(meta.ai_calls ?? NaN)
      const row: Row = {
        stage,
        latency_ms,
        ai_ms: Number.isFinite(ai_ms) ? ai_ms : null,
        ai_calls: Number.isFinite(ai_calls) ? ai_calls : null,
        phone: c.phone,
        created_at: c.created_at,
        preview: (c.content || '').slice(0, 80),
      }
      rows.push(row)
      slow.push({ ...row, trace_id })
    }

    // Skipped stale: completados sem started_at = rescue/skip
    const { count: skippedStale } = await admin
      .from('message_queue')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'completed')
      .is('started_at', null)
      .gte('created_at', since)

    const { count: totalCompleted } = await admin
      .from('message_queue')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'completed')
      .gte('created_at', since)

    const agg = aggregate(rows)
    const phoneTail = (url.searchParams.get('phone_tail') || '').replace(/\D/g, '').slice(-4)
    let slowFiltered = slow
    if (phoneTail.length >= 2) {
      slowFiltered = slow.filter((r) => r.phone && String(r.phone).endsWith(phoneTail))
    }
    const topSlowBase = slowFiltered
      .sort((a, b) => b.latency_ms - a.latency_ms)
      .slice(0, 25)

    // Onda Zero (fechamento) — enriquece top_slow com spans_sum_ms (de
    // whatsapp_traces) e calcula unaccounted_pct = 1 - spans_sum/total.
    // P95 disso é o sinal "qualidade da instrumentação".
    const traceIds = Array.from(new Set(topSlowBase.map((r) => r.trace_id).filter(Boolean))) as string[]
    const spansSumByTrace = new Map<string, number>()
    if (traceIds.length > 0) {
      const { data: traceRows } = await admin
        .from('whatsapp_traces')
        .select('trace_id, spans, total_latency_ms')
        .in('trace_id', traceIds)
      for (const tr of (traceRows || []) as any[]) {
        const spans = Array.isArray(tr.spans) ? tr.spans : []
        const sum = spans.reduce((acc: number, s: any) => acc + (Number(s?.duration_ms) || 0), 0)
        spansSumByTrace.set(tr.trace_id, sum)
      }
    }

    const topSlow = topSlowBase.map((r) => {
      const sum = r.trace_id ? spansSumByTrace.get(r.trace_id) ?? null : null
      const unaccounted_pct = sum != null && r.latency_ms > 0
        ? Math.max(0, Math.min(100, Math.round(((r.latency_ms - sum) / r.latency_ms) * 100)))
        : null
      return { ...r, spans_sum_ms: sum, unaccounted_pct }
    }).slice(0, 15)

    // P95 do "vão" pra última janela — usado pelo audit_readiness.
    const unaccountedSorted = topSlow
      .map((r) => r.unaccounted_pct)
      .filter((v): v is number => typeof v === 'number')
      .sort((a, b) => a - b)
    const unaccounted_p95 = unaccountedSorted.length
      ? unaccountedSorted[Math.min(unaccountedSorted.length - 1, Math.floor((unaccountedSorted.length - 1) * 0.95))]
      : null

    // Alertas
    const alerts: Array<{ severity: 'warning' | 'critical'; msg: string }> = []
    for (const s of agg.by_stage) {
      if (s.stage.includes('smalltalk') && s.p95 > 15000) {
        alerts.push({ severity: 'warning', msg: `P95 smalltalk (${s.stage}) = ${(s.p95 / 1000).toFixed(1)}s (alvo: <15s)` })
      }
      if (s.stage.includes('batch') && s.p95 > 40000) {
        alerts.push({ severity: 'warning', msg: `P95 batch (${s.stage}) = ${(s.p95 / 1000).toFixed(1)}s (alvo: <40s)` })
      }
      if (s.stage.includes('expense') && s.p95 > 25000) {
        alerts.push({ severity: 'warning', msg: `P95 expense (${s.stage}) = ${(s.p95 / 1000).toFixed(1)}s (alvo: <25s)` })
      }
    }
    if (skippedStale && totalCompleted && skippedStale / totalCompleted > 0.01) {
      alerts.push({
        severity: 'critical',
        msg: `${((skippedStale / totalCompleted) * 100).toFixed(1)}% das mensagens foram skipped_stale (alvo: <1%)`,
      })
    }
    if (typeof unaccounted_p95 === 'number' && unaccounted_p95 > 20) {
      alerts.push({
        severity: 'warning',
        msg: `Vão não-contabilizado P95 = ${unaccounted_p95}% (alvo: <20%). Há latência que nenhum span explica.`,
      })
    }

    return json({
      window_hours: hours,
      generated_at: new Date().toISOString(),
      overall: agg.overall,
      by_stage: agg.by_stage,
      top_slow: topSlow,
      unaccounted_p95,
      phone_tail: phoneTail || null,
      queue: {
        completed: totalCompleted || 0,
        skipped_stale: skippedStale || 0,
        skipped_stale_pct: totalCompleted ? +((skippedStale || 0) / totalCompleted * 100).toFixed(2) : 0,
      },
      alerts,
    })
  } catch (e) {
    return json({ error: (e as Error).message }, 500)
  }
})
