/**
 * AI Guard compartilhado: kill-switch + budget + rate limit + circuit breaker + cost log.
 *
 * Uso típico:
 *   const guard = await preflight(supabase, { orgId, service: 'ai-chat', estTokens: 1500 })
 *   if (!guard.ok) return guard.fallbackResponse  // já é Response com status
 *
 *   const t0 = Date.now()
 *   try {
 *     const resp = await fetch('https://ai.gateway.lovable.dev/...', ...)
 *     if (!resp.ok) {
 *       await recordFailure(supabase, { ...guard.ctx, status: resp.status, ms: Date.now()-t0 })
 *       throw ...
 *     }
 *     const data = await resp.json()
 *     await recordSuccess(supabase, {
 *       ...guard.ctx, model, tokensIn: data.usage?.prompt_tokens, tokensOut: data.usage?.completion_tokens,
 *       ms: Date.now()-t0,
 *     })
 *   } catch (e) {
 *     await recordFailure(supabase, { ...guard.ctx, error: String(e), ms: Date.now()-t0 })
 *     throw e
 *   }
 *
 * Falha-aberta em todos os pontos de erro infra (DB indisponível NUNCA derruba a edge).
 */
import { unitsFromUsd, getUsdPerUnit } from './pricing.ts'
import { checkPoolBeforeAI } from './pool/checkPool.ts'
import { checkCostCeiling } from './financeCeiling.ts'
import { poolExhaustedPayload } from './whatsapp/copy/poolExhausted.ts'
import { currentMonthBRT } from './dateUtils.ts'
// Preço em FONTE ÚNICA (`aiPricing.ts`): PROIBIDO tabela local aqui.
import { estimateCostUsd, PRICE_VERSION, readGatewayRunId } from './aiPricing.ts'

export { estimateCostUsd, readGatewayRunId }


export interface PreflightArgs {
  orgId: string | null
  service: string             // 'ai-chat' | 'ai-insights' | 'classify-expense' | 'process-whatsapp'
  estTokens?: number
  consumeRateToken?: boolean  // default true se orgId estiver presente
  corsHeaders?: Record<string, string>
}

export interface PreflightOk {
  ok: true
  ctx: { orgId: string | null; service: string; traceId: string }
}

export interface PreflightBlock {
  ok: false
  reason: 'kill_switch' | 'rate_limit' | 'budget' | 'circuit_open' | 'pool_exhausted'
  fallbackResponse: Response
  ctx: { orgId: string | null; service: string; traceId: string }
}

export type PreflightResult = PreflightOk | PreflightBlock

const corsDefault = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function jsonResponse(payload: any, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

/**
 * Verifica kill-switch global, circuit-breaker do serviço, budget mensal e rate-limit por org.
 * Devolve uma Response pronta caso bloqueie. Nunca lança.
 */
export async function preflight(supabase: any, args: PreflightArgs): Promise<PreflightResult> {
  const cors = args.corsHeaders ?? corsDefault
  const traceId = crypto.randomUUID()
  const ctx = { orgId: args.orgId, service: args.service, traceId }

  // 1. Kill-switch global
  try {
    const { data: kill } = await supabase.from('app_settings').select('value').eq('key', 'ai_disabled').maybeSingle()
    if (kill?.value === true || kill?.value?.enabled === true) {
      return {
        ok: false,
        reason: 'kill_switch',
        ctx,
        fallbackResponse: jsonResponse(
          { error: 'ai_paused', message: 'Estamos com manutenção rápida na inteligência. Tenta de novo em alguns minutos.' },
          503, cors,
        ),
      }
    }
  } catch { /* fail-open */ }

  // 2. Circuit breaker do serviço
  try {
    const { data: open } = await supabase.rpc('is_ai_circuit_open', {
      p_service: args.service, p_open_duration_secs: 60,
    })
    if (open === true) {
      return {
        ok: false,
        reason: 'circuit_open',
        ctx,
        fallbackResponse: jsonResponse(
          { error: 'ai_unavailable', message: 'A IA está instável agora. Tenta de novo em 1 minuto.' },
          503, cors,
        ),
      }
    }
  } catch { /* fail-open */ }

  // 3. Budget mensal por org
  if (args.orgId) {
    try {
      const { data: budget } = await supabase.rpc('check_ai_budget', {
        p_org_id: args.orgId, p_est_tokens: args.estTokens ?? 1500,
      })
      if (budget && budget.ok === false) {
        return {
          ok: false,
          reason: 'budget',
          ctx,
          fallbackResponse: jsonResponse(
            { error: 'budget_exceeded', message: 'Sua organização atingiu o limite mensal de IA. Fale com o suporte ou aumente o plano.' },
            429, cors,
          ),
        }
      }
    } catch { /* fail-open */ }
  }

  // 4. Rate-limit por org (token bucket 60/min default)
  if (args.orgId && (args.consumeRateToken ?? true)) {
    try {
      const { data: rl } = await supabase.rpc('consume_rate_token', {
        p_org_id: args.orgId, p_tokens: 1,
      })
      if (rl && rl.ok === false) {
        return {
          ok: false,
          reason: 'rate_limit',
          ctx,
          fallbackResponse: jsonResponse(
            { error: 'rate_limit', message: 'Ritmo alto de mensagens. Aguarde alguns segundos e tente de novo.' },
            429, cors,
          ),
        }
      }
    } catch { /* fail-open */ }
  }

  // 5. PR-C5 — Pool esgotado (kill-switch AXIA_POOL_ENFORCEMENT, default OFF).
  if (args.orgId) {
    try {
      const gate = await checkPoolBeforeAI(supabase, args.orgId)
      if (!gate.ok) {
        return {
          ok: false,
          reason: 'pool_exhausted',
          ctx,
          fallbackResponse: jsonResponse(
            poolExhaustedPayload({ pool: gate.pool, used: gate.used, addonUnits: gate.addonUnits, addonExhaustedOn: gate.addonExhaustedOn ?? null }),
            429, cors,
          ),
        }

      }
    } catch { /* fail-open */ }
  }

  return { ok: true, ctx }
}

export interface RecordArgs {
  orgId: string | null
  service: string
  traceId: string
  model?: string
  tokensIn?: number
  tokensOut?: number
  /** Medição real: parte da entrada servida do cache do gateway. */
  tokensInCached?: number
  /** Medição real: tokens de raciocínio reportados pelo modelo. */
  tokensReasoning?: number
  /** Medição real: `X-Lovable-AIG-Run-ID` devolvido pelo gateway. */
  runId?: string | null
  ms?: number
  status?: number
  error?: string
}

export async function recordSuccess(supabase: any, args: RecordArgs): Promise<void> {
  const model = args.model ?? 'unknown'
  const tokensIn = args.tokensIn ?? 0
  const tokensOut = args.tokensOut ?? 0
  const tokensInCached = args.tokensInCached ?? 0
  const tokensReasoning = args.tokensReasoning ?? 0
  const cost = estimateCostUsd(model, tokensIn, tokensOut, tokensInCached)
  // Telemetria estruturada (paridade com meterAiCost) — abre visibilidade
  // pra todas as edges que usam o ai-guard (ai-chat, classify-expense,
  // parse-invoice-pdf, process-media, ai-insights).
  try {
    console.info('[ai_cost]', JSON.stringify({
      stage: args.service,
      operation: args.service,
      model,
      in: tokensIn,
      in_cached: tokensInCached,
      out: tokensOut,
      reasoning: tokensReasoning,
      usd: cost,
      price_version: PRICE_VERSION,
      run_id: args.runId ?? null,
      latency_ms: args.ms ?? null,
      phone: null,
      org: args.orgId ?? null,
    }))
  } catch { /* noop */ }
  try {
    const day = new Date().toISOString().slice(0, 10)
    const promises: Promise<unknown>[] = [
      supabase.rpc('record_ai_call', {
        p_trace_id: args.traceId,
        p_org_id: args.orgId,
        p_operation: args.service,
        p_model: model,
        p_tokens_in: tokensIn,
        p_tokens_out: tokensOut,
        p_tokens_in_cached: tokensInCached,
        p_tokens_reasoning: tokensReasoning,
        p_run_id: args.runId ?? null,
        p_price_version: PRICE_VERSION,
        p_est_cost_usd: cost,
        p_latency_ms: args.ms ?? 0,

        p_success: true,
        p_error: null,
      }),
      supabase.rpc('record_ai_success', { p_service: args.service }),
    ]
    if (args.orgId && (tokensIn || tokensOut)) {
      promises.push(
        supabase.rpc('bump_ai_cost_daily', {
          p_org_id: args.orgId,
          p_day: day,
          p_tokens_in: tokensIn,
          p_tokens_out: tokensOut,
          p_usd: cost,
          p_message_inc: 1,
        }),
      )
    }
    await Promise.all(promises)
    void checkCostCeiling(supabase, args.orgId)

    // PR-C3 — debita unidades do pool unificado da org (V2).
    if (args.orgId && cost > 0) {
      try {
        const usdPerUnit = await getUsdPerUnit()
        const units = unitsFromUsd(cost, usdPerUnit)
        const period = currentMonthBRT()
        await supabase.rpc('debit_units', {
          p_org_id: args.orgId,
          p_period: period,
          p_units: units,
          p_trace_id: args.traceId,
          p_operation: args.service,
          p_usd_cost: cost,
          p_model: model,
          p_tokens_in: tokensIn,
          p_tokens_out: tokensOut,
          p_source: 'ai_guard_v2',
        })
      } catch { /* swallow — debito é best-effort e nunca bloqueia */ }
    }
  } catch { /* swallow */ }
}

export async function recordFailure(supabase: any, args: RecordArgs): Promise<void> {
  try {
    await Promise.all([
      supabase.rpc('record_ai_call', {
        p_trace_id: args.traceId,
        p_org_id: args.orgId,
        p_operation: args.service,
        p_model: args.model ?? 'unknown',
        p_tokens_in: args.tokensIn ?? 0,
        p_tokens_out: args.tokensOut ?? 0,
        p_est_cost_usd: 0,
        p_latency_ms: args.ms ?? 0,
        p_success: false,
        p_error: args.error ?? (args.status ? `http_${args.status}` : 'unknown'),
      }),
      supabase.rpc('record_ai_failure', { p_service: args.service }),
    ])
  } catch { /* swallow */ }
}
