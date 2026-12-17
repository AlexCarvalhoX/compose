/**
 * Fix 56.25 — AI cost meter (telemetria estruturada).
 *
 * Não persiste em banco; loga `[ai_cost]` estruturado, que sobe pros logs
 * de edge function e fica grep-able via analytics_query. Permite responder
 * "quanto a Axia gastou hoje, por turno, por estágio" sem migration.
 *
 * PR-C3 — Também debita unidades do pool unificado da org via `debit_units`.
 *
 * Preço: fonte ÚNICA em `_shared/aiPricing.ts` (com `PRICE_VERSION` e taxa
 * de entrada cacheada). PROIBIDO tabela de preço local aqui.
 */
import { unitsFromUsd, getUsdPerUnit } from './pricing.ts'
import { checkCostCeiling } from './financeCeiling.ts'
import { currentMonthBRT } from './dateUtils.ts'
import {
  PRICE_VERSION,
  FALLBACK_MIN_USD,
  sttDurationFallbackUsd,
  priceUsd,
  extractUsage,
  readGatewayRunId,
} from './aiPricing.ts'

export { readGatewayRunId }



// ── Etapa 3 — Acumulador por turno ──────────────────────────────────────────
// Cada chamada `meterAiCost` que vier com `trace_id` empilha um stage no
// bucket. `flushTurn` consolida e grava 1 linha em `ai_cost_turns`.
// Map é process-local (edge function isolate) — flush deve ser chamado no
// finalize do mesmo invoke. Limpeza automática: 100 traces ou 5min.
type StageEntry = {
  stage: string
  model: string
  in: number
  /** Tokens de entrada servidos do cache do gateway (mais baratos). */
  in_cached?: number
  out: number
  usd: number | null
  /** `X-Lovable-AIG-Run-ID` da chamada — conciliação com o gateway. */
  run_id?: string | null
  latency_ms?: number | null
  ts: number
}
export type TurnCostSummary = {
  trace_id: string
  organization_id: string | null
  phone: string | null
  stages: StageEntry[]
  tokens_in_total: number
  tokens_out_total: number
  usd_total: number
  ai_calls_total: number
  retry_reasons: string[]
}
type TurnBucket = {
  organization_id: string | null
  phone: string | null
  stages: StageEntry[]
  retry_reasons: string[]
  created_at: number
  category_signals?: Record<string, unknown> | null
}
const TURN_BUCKETS = new Map<string, TurnBucket>()
const TURN_MAX = 100
const TURN_TTL_MS = 5 * 60 * 1000

export function getTurnCostSummary(trace_id: string | null | undefined): TurnCostSummary | null {
  if (!trace_id) return null
  const b = TURN_BUCKETS.get(trace_id)
  if (!b) return null
  const tokens_in_total = b.stages.reduce((a, s) => a + (s.in || 0), 0)
  const tokens_out_total = b.stages.reduce((a, s) => a + (s.out || 0), 0)
  const usd_total = Number(b.stages.reduce((a, s) => a + (s.usd ?? 0), 0).toFixed(6))
  return {
    trace_id,
    organization_id: b.organization_id,
    phone: b.phone,
    stages: b.stages,
    tokens_in_total,
    tokens_out_total,
    usd_total,
    ai_calls_total: b.stages.length,
    retry_reasons: b.retry_reasons,
  }
}

function pruneBuckets() {
  if (TURN_BUCKETS.size <= TURN_MAX) return
  const now = Date.now()
  for (const [k, v] of TURN_BUCKETS) {
    if (now - v.created_at > TURN_TTL_MS) TURN_BUCKETS.delete(k)
  }
}

export function recordRetryReason(trace_id: string | null | undefined, reason: string): void {
  if (!trace_id) return
  const b = TURN_BUCKETS.get(trace_id)
  if (b) b.retry_reasons.push(reason)
}

/**
 * Cold-start Telemetry — anexa o snapshot de sinais de categorização ao bucket
 * do turno. Consumido por `flushTurn` e gravado em `ai_cost_turns.category_signals`.
 * Fire-and-forget; cria bucket vazio se ainda não existir (intent.ts roda antes
 * de qualquer chamada de `meterAiCost`).
 */
export function recordCategorySignals(
  trace_id: string | null | undefined,
  signals: Record<string, unknown> | null | undefined,
): void {
  if (!trace_id || !signals) return
  let b = TURN_BUCKETS.get(trace_id)
  if (!b) {
    b = {
      organization_id: null,
      phone: null,
      stages: [],
      retry_reasons: [],
      created_at: Date.now(),
      category_signals: null,
    }
    TURN_BUCKETS.set(trace_id, b)
    pruneBuckets()
  }
  b.category_signals = signals
}

/**
 * Extrai `usage` de qualquer resposta no formato OpenAI/Lovable Gateway e loga.
 * Falha silenciosa — nunca pode quebrar o pipeline.
 */
export function meterAiCost(args: {
  stage: string
  model: string
  data: any
  phone?: string | null
  organization_id?: string | null
  supabase?: any
  trace_id?: string | null
  /** OBRIGATÓRIO — classifica o tipo de operação para a auditoria de custo
   *  (`ai_call_log.operation`). Sem isso a chamada vira gasto órfão e não dá
   *  pra dizer quem consumiu. Ex.: 'stt_audio', 'ocr_image', 'chat_text',
   *  'insights', 'pdf_extract', 'ocr_receipt', 'transaction_classify'. */
  operation: string
  /** Medição real: identificador que o gateway devolveu no header
   *  `X-Lovable-AIG-Run-ID`. É o que permite conciliar app × gateway.
   *  Use `readGatewayRunId(res)` no callsite. */
  run_id?: string | null
  /** Medição real: latência da chamada HTTP (ms). */
  latency_ms?: number | null
  /** Duração real do áudio (segundos) — garante fallback proporcional em STT quando o gateway omite `usage`. */
  duration_seconds?: number | null
}): void {
  try {
    const u = extractUsage(args.data)
    const inTok = u.tokens_in
    const outTok = u.tokens_out
    const cachedTok = u.tokens_in_cached
    const reasoning = u.tokens_reasoning
    let cost = priceUsd(args.model, inTok, outTok, cachedTok)
    // Fallback: modelo conhecido sem `usage` no response (típico de STT).
    // Prioriza duração real (`usage.seconds` ou `duration_seconds`) para cobrar proporcionalmente.
    const usageSeconds = Number(args.data?.usage?.seconds ?? 0) || 0
    const effectiveSeconds = usageSeconds > 0 ? usageSeconds : Number(args.duration_seconds ?? 0) || 0
    if (cost == null || cost === 0) {
      const byDuration = sttDurationFallbackUsd(args.model, effectiveSeconds)
      if (byDuration != null) cost = byDuration
    }
    const fallbackUsd = FALLBACK_MIN_USD[args.model]
    if ((cost == null || cost === 0) && fallbackUsd != null) {
      cost = fallbackUsd
    }
    const hasSomething = inTok || outTok || cost
    // Early return apenas se NADA foi extraído nem estimado.
    if (!hasSomething) return
    console.info('[ai_cost]', JSON.stringify({
      stage: args.stage,
      model: args.model,
      operation: args.operation ?? null,
      in: inTok,
      in_cached: cachedTok,
      out: outTok,
      reasoning,
      usd: cost == null ? null : Number(cost.toFixed(6)),
      price_version: PRICE_VERSION,
      run_id: args.run_id ?? null,
      latency_ms: args.latency_ms ?? null,
      phone: args.phone ?? null,
      org: args.organization_id ?? null,
    }))
    // Fix 56.27 — agregado diário (fire-and-forget; falha silenciosa).
    // REGRA CANÔNICA: só persiste quando há `trace_id` (Pipeline V3).
    // Sem trace_id, a chamada vem do caminho V2 (`ai-guard.recordSuccess`)
    // que já popula `ai_cost_daily` + `ai_call_log` via RPC. Persistir aqui
    // dobraria a contagem em `ai-insights`/`ocr-receipt` (que chamam ambos).
    // Ver `mem://architecture/ai-cost-telemetry-single-source`.
    if (args.trace_id && args.supabase && args.organization_id && (inTok || outTok || (cost ?? 0) > 0)) {
      const day = new Date().toISOString().slice(0, 10)
      args.supabase.rpc('bump_ai_cost_daily', {
        p_org_id: args.organization_id,
        p_day: day,
        p_tokens_in: inTok,
        p_tokens_out: outTok,
        p_usd: cost ?? 0,
        p_message_inc: 1,
      }).then(() => {}, () => {})
      // PR-C3 — debita unidades do pool unificado da org (V3).
      const effectiveCost = cost ?? 0
      if (effectiveCost > 0) {
        getUsdPerUnit().then((usdPerUnit) => {
          const units = unitsFromUsd(effectiveCost, usdPerUnit)
          const period = currentMonthBRT()
          args.supabase.rpc('debit_units', {
            p_org_id: args.organization_id,
            p_period: period,
            p_units: units,
            p_trace_id: args.trace_id,
            p_operation: args.operation ?? args.stage,
            p_usd_cost: effectiveCost,
            p_model: args.model,
            p_tokens_in: inTok,
            p_tokens_out: outTok,
            p_source: 'meter_ai_cost_v3',
          }).then(() => {}, () => {})
        }, () => {})
      }
    }
    // Cost audit fix — fecha leak do `ai_call_log` no Pipeline V3.
    // Insere sempre que houver tokens OU custo estimado (Fase B).
    if (args.trace_id && args.supabase && (inTok || outTok || (cost ?? 0) > 0)) {
      args.supabase.from('ai_call_log').insert({
        trace_id: args.trace_id,
        organization_id: args.organization_id ?? null,
        model: args.model,
        // `stage` como fallback: sem isso a linha entra com operation NULL e
        // vira chamada órfã na auditoria de custo (não dá pra saber quem gastou).
        operation: args.operation ?? args.stage ?? null,
        tokens_in: inTok,
        tokens_in_cached: cachedTok,
        tokens_reasoning: reasoning,
        tokens_out: outTok,
        est_cost_usd: cost ?? 0,
        price_version: PRICE_VERSION,
        run_id: args.run_id ?? null,
        latency_ms: args.latency_ms ?? null,
        success: true,
      }).then(() => { void checkCostCeiling(args.supabase, args.organization_id) }, () => {})
    }


    // Etapa 3 — acumula no bucket do turno (se houver trace_id).
    if (args.trace_id) {
      let b = TURN_BUCKETS.get(args.trace_id)
      if (!b) {
        b = {
          organization_id: args.organization_id ?? null,
          phone: args.phone ?? null,
          stages: [],
          retry_reasons: [],
          created_at: Date.now(),
        }
        TURN_BUCKETS.set(args.trace_id, b)
        pruneBuckets()
      }
      b.stages.push({
        stage: args.stage,
        model: args.model,
        in: inTok,
        in_cached: cachedTok,
        out: outTok,
        usd: cost == null ? null : Number(cost.toFixed(6)),
        run_id: args.run_id ?? null,
        latency_ms: args.latency_ms ?? null,
        ts: Date.now(),
      })
    }

  } catch (_e) {
    /* noop */
  }
}

/**
 * Etapa 3 — Consolida o bucket do turno e grava 1 linha em `ai_cost_turns`.
 * Fire-and-forget; nunca quebra o pipeline. Limpa o bucket após flush.
 */
export function flushTurn(args: {
  supabase: any
  trace_id: string
  pipeline: string
  media_type: string
  intent_type?: string | null
  short_circuit_stage?: string | null
  latency_total_ms?: number | null
  latency_ai_ms?: number | null
  /** Breakdown opcional vindo de ctx.spans — habilita análise por stage. */
  latency_normalize_ms?: number | null
  latency_route_ms?: number | null
  latency_intent_ms?: number | null
  latency_execute_ms?: number | null
  latency_render_ms?: number | null
  retry_count?: number | null
  delegated_from_v3?: boolean
  organization_id?: string | null
  phone?: string | null
  /** 'stable' | 'lean' — comparativo para o painel admin (Frente B). */
  cost_mode?: string | null
  /** true quando intent veio de `intent_cache_hot` (sem chamar IA). */
  cache_hit?: boolean
}): void {
  try {
    const b = TURN_BUCKETS.get(args.trace_id)
    const stages = b?.stages ?? []
    const tokens_in_total = stages.reduce((a, s) => a + (s.in || 0), 0)
    const tokens_out_total = stages.reduce((a, s) => a + (s.out || 0), 0)
    const tokens_in_cached_total = stages.reduce((a, s) => a + (s.in_cached || 0), 0)
    const usd_total = stages.reduce((a, s) => a + (s.usd ?? 0), 0)
    const ai_calls_total = stages.length
    const retry_reasons = b?.retry_reasons ?? []

    // Onda Zero — consome o accumulator de `mark()` pra popular colunas
    // dedicadas de observabilidade. Importa via globalThis pra evitar ciclo.
    let obsAcc: any = null
    try {
      // deno-lint-ignore no-explicit-any
      const mod: any = (globalThis as any).__obsMarkModule
      if (mod?.consumeTraceAcc) obsAcc = mod.consumeTraceAcc(args.trace_id)
    } catch { /* noop */ }

    const row = {
      organization_id: args.organization_id ?? b?.organization_id ?? null,
      phone: args.phone ?? b?.phone ?? null,
      trace_id: args.trace_id,
      pipeline: args.pipeline,
      media_type: args.media_type,
      intent_type: args.intent_type ?? null,
      short_circuit_stage: args.short_circuit_stage ?? null,
      stages,
      tokens_in_total,
      tokens_out_total,
      usd_total: Number(usd_total.toFixed(6)),
      ai_calls_total,
      latency_total_ms: args.latency_total_ms ?? null,
      latency_ai_ms: args.latency_ai_ms ?? null,
      latency_normalize_ms: args.latency_normalize_ms ?? null,
      latency_route_ms: args.latency_route_ms ?? null,
      latency_intent_ms: args.latency_intent_ms ?? null,
      latency_execute_ms: args.latency_execute_ms ?? null,
      latency_render_ms: args.latency_render_ms ?? null,
      retry_count: args.retry_count ?? Math.max(0, retry_reasons.length),
      retry_reasons,
      delegated_from_v3: !!args.delegated_from_v3,
      // Frente B — comparativo Estável × Enxuto.
      cost_mode: args.cost_mode ?? null,
      cache_hit: !!args.cache_hit,
      model_primary: stages[0]?.model ?? null,
      tokens_in_cached_total,
      price_version: PRICE_VERSION,

      // Onda Zero — colunas novas vindas do mark() accumulator.
      webhook_ack_ms:               obsAcc?.webhook_ack_ms ?? null,
      latency_evolution_send_ms:    obsAcc?.latency_evolution_send_ms ?? null,
      latency_supabase_queries_ms:  obsAcc?.latency_supabase_queries_ms ?? null,
      latency_commit_ms:            obsAcc?.latency_commit_ms ?? null,
      latency_alerts_ms:            obsAcc?.latency_alerts_ms ?? null,
      cold_boot:                    obsAcc?.cold_boot ?? null,
      evolution_attempt_count:      obsAcc?.evolution_attempt_count ?? null,
      evolution_http_status:        obsAcc?.evolution_http_status ?? null,
      gemini_primary_http_status:   obsAcc?.gemini_primary_http_status ?? null,
      gemini_retry_http_status:     obsAcc?.gemini_retry_http_status ?? null,
      gemini_secondary_http_status: obsAcc?.gemini_secondary_http_status ?? null,
      zod_failed_fields:            obsAcc?.zod_failed_fields ?? null,
      prompt_bytes_actual:          obsAcc?.prompt_bytes_actual ?? null,
      redelivery_suspected:         obsAcc?.redelivery_suspected ?? null,

      // Cold-start telemetry — snapshot da decisão de categorização do turno.
      category_signals:             b?.category_signals ?? null,
    }
    console.info('[turn_cost]', JSON.stringify({
      trace_id: args.trace_id,
      pipeline: args.pipeline,
      media_type: args.media_type,
      ai_calls: ai_calls_total,
      tokens_in: tokens_in_total,
      tokens_out: tokens_out_total,
      usd: row.usd_total,
      retry_reasons,
    }))
    if (args.supabase) {
      // Frente 3 — quando cost_mode vem null/undefined NÃO sobrescreve linha
      // existente: remove a chave do upsert pra preservar o valor anterior.
      const upsertRow: any = { ...row }
      if (upsertRow.cost_mode == null) delete upsertRow.cost_mode
      args.supabase
        .from('ai_cost_turns')
        .upsert(upsertRow, { onConflict: 'trace_id' })
        .then(() => {}, (_e: unknown) => {})
      // Frente 5 — marca chamadas em ai_call_log como consolidadas neste turno.
      // O que sobrar com consolidated_in_turn=false é leak (custo fora do painel).
      args.supabase
        .from('ai_call_log')
        .update({ consolidated_in_turn: true })
        .eq('trace_id', args.trace_id)
        .then(() => {}, (_e: unknown) => {})
    }
    TURN_BUCKETS.delete(args.trace_id)
  } catch (_e) {
    /* noop */
  }
}

/**
 * Fix 56.27 — Trace cost summary at pipeline end.
 * Loga `[trace_cost_total]` consolidado para observabilidade por mensagem.
 */
export function logTraceCostTotal(args: {
  trace_id: string
  organization_id?: string | null
  phone?: string | null
  stages: Array<{ stage: string; model: string; in: number; out: number; usd: number | null }>
}): void {
  try {
    const totalIn = args.stages.reduce((a, s) => a + (s.in || 0), 0)
    const totalOut = args.stages.reduce((a, s) => a + (s.out || 0), 0)
    const totalUsd = args.stages.reduce((a, s) => a + (s.usd ?? 0), 0)
    console.info('[trace_cost_total]', JSON.stringify({
      trace_id: args.trace_id,
      org: args.organization_id ?? null,
      phone: args.phone ?? null,
      tokens_in: totalIn,
      tokens_out: totalOut,
      usd: Number(totalUsd.toFixed(6)),
      stages: args.stages.length,
    }))
  } catch (_e) { /* noop */ }
}


/**
 * Registra uma chamada de IA que FALHOU (gateway fora, sem crédito, tempo
 * esgotado). É o que o vigia do banco (`ai_gateway_watch`) lê para avisar o
 * administrador que a IA caiu — chamada que falha sem registro é queda
 * invisível. Com `status` HTTP o erro sai no formato canônico `http_<status>:`.
 * Nunca lança e nunca cobra.
 */
export function logAiFailure(args: {
  supabase: any
  trace_id?: string | null
  organization_id?: string | null
  model: string
  operation: string
  status?: number | null
  error: string
  latency_ms?: number | null
}): void {
  if (!args.supabase) return
  const error = args.status ? `http_${args.status}:${args.error}` : args.error
  try {
    args.supabase.from('ai_call_log').insert({
      trace_id: args.trace_id ?? null,
      organization_id: args.organization_id ?? null,
      model: args.model,
      operation: args.operation,
      tokens_in: 0,
      tokens_out: 0,
      est_cost_usd: 0,
      latency_ms: args.latency_ms ?? null,
      success: false,
      error_message: error.slice(0, 500),
    }).then(() => {}, () => {})
  } catch { /* nunca derruba o chamador */ }
}
