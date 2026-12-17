import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { fetchAllRows } from '../_shared/fetchAllRows.ts'

/**
 * Monitor SLO do WhatsApp + IA. Roda 2x/dia via pg_cron (ritmo econômico 29/07).
 * As janelas de leitura são de 12h justamente porque o cron não é mais de 5min:
 * com janela curta o monitor perderia DLQ/backlog acontecidos entre execuções.
 * Cria notificações para sys_admin quando:
 *  - p95 latência > 3s nas últimas 24h
 *  - taxa de erro > 2%
 *  - DLQ recebeu novos itens
 *  - Org consumiu >= 80% do budget mensal de IA (já alertado pela RPC; aqui só agrega)
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const alerts: { title: string; message: string; type: string }[] = []

  // Limites ajustáveis sem deploy (app_settings). Fail-safe: usa defaults.
  const thresholds = {
    p95_ms: 3000,
    error_pct: 2,
    stage_baseline_factor: 2,
    stage_min_samples: 20,
    stage_error_pct: 10,
  }
  try {
    const { data: cfg } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', 'whatsapp_slo_thresholds')
      .maybeSingle()
    const v = (cfg?.value ?? {}) as Record<string, unknown>
    for (const k of Object.keys(thresholds) as Array<keyof typeof thresholds>) {
      const n = Number(v[k])
      if (Number.isFinite(n) && n > 0) thresholds[k] = n
    }
  } catch { /* sem config → defaults */ }

  // 1. SLO da última 24h
  //
  // ATENÇÃO (Onda de observabilidade 29/07): os nomes abaixo são os das COLUNAS
  // REAIS de `v_whatsapp_slo_24h` — `total_traces` e `error_rate_pct`. Antes o
  // código lia `total_messages`/`error_pct` (inexistentes), então total virava 0
  // e NENHUM alerta de latência/erro disparava. Guard em slo_view_contract_test.ts.
  try {
    const { data: slo } = await supabase.from('v_whatsapp_slo_24h').select('*').maybeSingle()
    if (slo) {
      const p95 = Number(slo.p95_ms || 0)
      const errPct = Number(slo.error_rate_pct || 0)
      const total = Number(slo.total_traces || 0)
      if (total > 10 && p95 > thresholds.p95_ms) {
        alerts.push({
          title: 'WhatsApp lento ⚠️',
          message: `p95 está em ${p95}ms (limite ${thresholds.p95_ms}ms) nas últimas 24h. Verifique gateway IA.`,
          type: 'warning',
        })
      }
      if (total > 50 && errPct > thresholds.error_pct) {
        alerts.push({
          title: 'WhatsApp com erros 🚨',
          message: `Taxa de erro está em ${errPct}% (limite ${thresholds.error_pct}%) nas últimas 24h. Total: ${total}.`,
          type: 'error',
        })
      }
      console.log(`📊 SLO 24h: total=${total} p95=${p95}ms err=${errPct}%`)
    }
  } catch (e) {
    console.error('SLO read error:', e)
  }

  // 1.1 Anomalia RELATIVA por etapa — compara as últimas 6h com a mediana das
  // 24h anteriores da MESMA etapa. Pega degradação que o limite fixo não pega
  // (ex.: `intent` que sai de 900ms pra 2.4s sem estourar 3s no p95 geral).
  try {
    const now = Date.now()
    const recentCut = new Date(now - 6 * 60 * 60 * 1000).toISOString()
    const baseCut = new Date(now - 30 * 60 * 60 * 1000).toISOString()
    const { data: rows } = await fetchAllRows(() => supabase
      .from('whatsapp_pipeline_metrics')
      .select('bucket, stage, p95_ms, total_count, error_count')
      .gte('bucket', baseCut)
      .order('bucket', { ascending: false })
      .order('id'), { maxRows: 20_000 })

    const recent = new Map<string, { p95: number[]; total: number; errors: number }>()
    const baseline = new Map<string, number[]>()
    for (const r of rows ?? []) {
      const stage = String((r as any).stage || 'unknown')
      const p95 = Number((r as any).p95_ms || 0)
      const isRecent = String((r as any).bucket) >= recentCut
      if (isRecent) {
        const cur = recent.get(stage) ?? { p95: [], total: 0, errors: 0 }
        if (p95 > 0) cur.p95.push(p95)
        cur.total += Number((r as any).total_count || 0)
        cur.errors += Number((r as any).error_count || 0)
        recent.set(stage, cur)
      } else if (p95 > 0) {
        baseline.set(stage, [...(baseline.get(stage) ?? []), p95])
      }
    }
    const median = (xs: number[]) => {
      if (!xs.length) return 0
      const s = [...xs].sort((a, b) => a - b)
      return s[Math.floor(s.length / 2)]
    }

    for (const [stage, cur] of recent) {
      if (cur.total < thresholds.stage_min_samples) continue

      const curP95 = median(cur.p95)
      const baseP95 = median(baseline.get(stage) ?? [])
      if (baseP95 > 0 && curP95 > baseP95 * thresholds.stage_baseline_factor && curP95 > 500) {
        alerts.push({
          title: `WhatsApp: etapa "${stage}" degradou 📈`,
          message:
            `A etapa *${stage}* está em ${curP95}ms de p95 nas últimas 6h, ` +
            `contra ${baseP95}ms de referência nas 24h anteriores ` +
            `(${(curP95 / baseP95).toFixed(1)}x mais lenta). ` +
            `Veja /admin/whatsapp → aba Pipeline.`,
          type: 'warning',
        })
      }

      const errPct = cur.total > 0 ? (cur.errors / cur.total) * 100 : 0
      if (errPct > thresholds.stage_error_pct) {
        alerts.push({
          title: `WhatsApp: falhas na etapa "${stage}" 🚨`,
          message:
            `A etapa *${stage}* falhou em ${errPct.toFixed(1)}% das ${cur.total} execuções das últimas 6h ` +
            `(limite ${thresholds.stage_error_pct}%). Veja /admin/whatsapp → aba Pipeline.`,
          type: 'error',
        })
      }
    }
    console.log(`📈 anomalia por etapa: ${recent.size} etapa(s) avaliada(s)`)
  } catch (e) {
    console.error('Stage anomaly read error:', e)
  }

  // 1.2 Schema de tool rejeitado — 400 no classificador primário.
  //
  // Incidente 01/08/2026: um union type em `corrected_value` fazia o Google
  // devolver 400 para TODOS os turnos. Primary e retry usam as mesmas tools,
  // então os dois morriam juntos e o secondary (OpenAI) salvava a resposta —
  // a falha ficou invisível, só aparecendo como custo ~5x e +3s de latência.
  // Janela de 12h porque o cron roda 2x/dia.
  try {
    const since = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString()
    const { data: turns } = await fetchAllRows(() => supabase
      .from('ai_cost_turns')
      .select('gemini_primary_http_status')
      .gte('created_at', since)
      .not('gemini_primary_http_status', 'is', null)
      .order('id'), { maxRows: 20_000 })
    const total = turns?.length ?? 0
    const rejected = (turns ?? []).filter((t: any) => Number(t.gemini_primary_http_status) === 400).length
    const pct = total > 0 ? (rejected / total) * 100 : 0
    // Piso de 5 turnos: em 12h o volume real fica na casa de 6-30 turnos, então
    // um piso de 20 deixaria o incidente de 01/08 passar sem alerta nenhum
    // (foram 6 turnos, 100% em 400). Auditado contra ai_cost_turns.
    if (total >= 5 && pct > 5) {
      alerts.push({
        title: 'IA: classificador primário rejeitado 🚨',
        message:
          `${pct.toFixed(1)}% dos turnos (${rejected}/${total}) receberam HTTP 400 no modelo primário nas últimas 12h. ` +
          `Provável schema de tool inválido — o turno segue funcionando pelo fallback, mas ~5x mais caro e mais lento. ` +
          `Procure o log [intent_schema_rejected] em process-whatsapp.`,
        type: 'error',
      })
    }
    console.log(`🧪 primary 400 rate: ${rejected}/${total} (${pct.toFixed(1)}%)`)
  } catch (e) {
    console.error('Primary 400 rate read error:', e)
  }

  // 2. DLQ — qualquer item nas últimas 5min é alerta
  try {
    const { data: dlqItems } = await supabase
      .from('whatsapp_dlq')
      .select('id', { count: 'exact', head: false })
      .gte('created_at', new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString())
      .limit(20)
    if (dlqItems && dlqItems.length > 0) {
      alerts.push({
        title: 'DLQ recebeu mensagens 💀',
        message: `${dlqItems.length} mensagem(s) caíram na fila morta nas últimas 12h. Verifique /admin/whatsapp.`,
        type: 'error',
      })
    }
  } catch { /* table may not exist yet — silent */ }

  // 2.1 Backlog de redelivery — pending_deliveries presas há > 15min
  try {
    const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString()
    const { data: backlog, count } = await supabase
      .from('whatsapp_pending_deliveries')
      .select('id, phone, attempts, last_error, created_at', { count: 'exact' })
      .eq('status', 'pending')
      .lt('created_at', cutoff)
      .limit(50)
    const total = count ?? (backlog?.length ?? 0)
    if (total >= 10) {
      const sample = (backlog ?? []).slice(0, 3).map((b: any) => `${b.phone} (${b.last_error || 'unknown'})`).join(', ')
      alerts.push({
        title: 'WhatsApp: backlog de entrega 📮',
        message: `${total} resposta(s) presas em whatsapp_pending_deliveries há > 15min. Verifique redeliver-whatsapp e Evolution API. Amostra: ${sample}`,
        type: 'error',
      })
      console.warn('[slo_redelivery_backlog]', JSON.stringify({ total, sample }))
    }
  } catch (e) {
    console.error('Redelivery backlog read error:', e)
  }

  // 2.5 Gaps de Intent — alerta quando ≥3 ocorrências em ≥2 telefones nas últimas 24h
  try {
    const { data: gaps } = await supabase
      .from('v_whatsapp_intent_gaps_24h')
      .select('gap_reason, attempted_intent, occurrences, unique_phones, recent_samples')
      .gte('occurrences', 3)
      .gte('unique_phones', 2)
      .limit(5)
    if (gaps && gaps.length > 0) {
      const summary = gaps
        .map((g: any) => `• ${g.gap_reason} (${g.attempted_intent || 'none'}): ${g.occurrences}x em ${g.unique_phones} usuários`)
        .join('\n')
      const sample = gaps[0]?.recent_samples?.[0] || ''
      alerts.push({
        title: 'WhatsApp: lacuna de intent recorrente 🧩',
        message: `${gaps.length} comando(s) que o assistente não entende estão se repetindo:\n${summary}\n\nExemplo: "${sample}"\n\nVerifique /admin/whatsapp → aba Gaps de Intent.`,
        type: 'warning',
      })
    }
  } catch { /* view may not exist yet — silent */ }

  // 3. Orgs com >60% do budget mensal — só lista no log (RPC já notifica individualmente)
  try {
    const { data: budgets } = await supabase
      .from('org_ai_budget')
      .select('organization_id, tokens_used, monthly_token_cap, cost_used_usd')
      .gt('tokens_used', 0)
    const overBudget = (budgets || []).filter((b: any) =>
      b.monthly_token_cap > 0 && (b.tokens_used / b.monthly_token_cap) >= 0.6
    )
    if (overBudget.length > 0) {
      console.log(`💰 ${overBudget.length} orgs no top de consumo IA (>60% budget):`,
        overBudget.map((b: any) => `${b.organization_id}: ${b.tokens_used}/${b.monthly_token_cap}`).join(', '))
    }

  } catch (e) {
    console.error('Budget read error:', e)
  }

  // 4. Disparar notifications
  if (alerts.length > 0) {
    try {
      const { data: admins } = await supabase
        .from('user_roles')
        .select('user_id')
        .eq('role', 'sys_admin')

      if (admins && admins.length > 0) {
        const rows: any[] = []
        for (const a of alerts) {
          for (const ad of admins) {
            rows.push({
              user_id: ad.user_id,
              organization_id: null,
              title: a.title,
              message: a.message,
              type: a.type,
              metadata: { source: 'monitor-whatsapp-slo', ts: new Date().toISOString() },
            })
          }
        }
        await supabase.from('notifications').insert(rows)
        console.log(`📬 Sent ${rows.length} alert notifications to sys_admins`)
      }
    } catch (e) {
      console.error('Notification insert error:', e)
    }
  }

  return new Response(JSON.stringify({ ok: true, alerts: alerts.length }), {
    status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
})
