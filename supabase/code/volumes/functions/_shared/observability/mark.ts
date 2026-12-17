/**
 * Onda Zero — Primitiva universal de telemetria.
 *
 * UMA chamada faz três coisas:
 *   1. Loga `[mark]` estruturado (vai pro edge-function-logs).
 *   2. Empilha um span em `ctx.spans` (vai pra `whatsapp_traces`).
 *   3. Se `latency_ms` vier setado, acumula no bucket por trace_id pra ser
 *      consumido pelo `flushTurn` (vai pra `ai_cost_turns` em colunas
 *      dedicadas: webhook_ack_ms, latency_evolution_send_ms, etc.).
 *
 * Substitui o caos atual (~240 marcadores `[xxx]` diferentes, cada um com
 * formato próprio). Não força refatoração imediata — coexiste com os antigos.
 *
 * IMPORTANTE: nunca pode lançar — observability NÃO pode quebrar o pipeline.
 */

import type { PipelineContext, StageSpan } from '../../process-whatsapp/contracts/types.ts'

// ── Accumulator por trace_id (process-local, mesmo isolate do flushTurn) ───
export type TraceAcc = {
  // Latências dedicadas (vão pra colunas específicas em ai_cost_turns)
  webhook_ack_ms?: number
  latency_evolution_send_ms?: number
  latency_supabase_queries_ms?: number
  latency_commit_ms?: number
  latency_alerts_ms?: number
  // Status HTTP capturados ao longo do turno
  evolution_attempt_count?: number
  evolution_http_status?: number
  gemini_primary_http_status?: number
  gemini_retry_http_status?: number
  gemini_secondary_http_status?: number
  // Sinais de qualidade
  zod_failed_fields?: string[]
  prompt_bytes_actual?: number
  redelivery_suspected?: boolean
  cold_boot?: boolean
  marks_count: number
  created_at: number
}

const TRACE_ACC = new Map<string, TraceAcc>()
const ACC_MAX = 200
const ACC_TTL_MS = 10 * 60 * 1000

// Onda Zero — Late-update support.
// Quando flushTurn já consumiu o accumulator e marks como `webhook.ack` ou
// `evolution.send_text.response` chegam DEPOIS (caso clássico: o send roda
// após o flush), gravamos um UPDATE direto na linha de `ai_cost_turns`.
const FLUSHED_TRACES = new Set<string>()
const FLUSHED_TTL_MS = 60_000
const FLUSHED_AT = new Map<string, number>()
let __lateUpdateSupabase: any = null
export function setMarkSupabaseClient(client: any): void {
  __lateUpdateSupabase = client
}

function pruneAcc() {
  if (TRACE_ACC.size <= ACC_MAX) return
  const now = Date.now()
  for (const [k, v] of TRACE_ACC) {
    if (now - v.created_at > ACC_TTL_MS) TRACE_ACC.delete(k)
  }
  for (const [k, ts] of FLUSHED_AT) {
    if (now - ts > FLUSHED_TTL_MS) {
      FLUSHED_AT.delete(k); FLUSHED_TRACES.delete(k)
    }
  }
}

function getAcc(trace_id: string): TraceAcc {
  let a = TRACE_ACC.get(trace_id)
  if (!a) {
    a = { marks_count: 0, created_at: Date.now() }
    TRACE_ACC.set(trace_id, a)
    pruneAcc()
  }
  return a
}

// ── Cold-boot detector ────────────────────────────────────────────────────
// O isolate Deno reseta este timestamp em cada boot. Se o primeiro turno
// chegar < 800ms após boot, marcamos cold_boot=true.
const BOOT_AT = Date.now()
let FIRST_TURN_SEEN = false
const COLD_THRESHOLD_MS = 800

export function detectColdBoot(): boolean {
  if (FIRST_TURN_SEEN) return false
  FIRST_TURN_SEEN = true
  return (Date.now() - BOOT_AT) < COLD_THRESHOLD_MS
}

// ── API canônica ──────────────────────────────────────────────────────────

export type MarkFields = {
  latency_ms?: number
  http_status?: number
  /** 'timeout' | '5xx' | 'zod' | 'ok' | 'dns' | 'parse' etc. */
  error_kind?: string
  bytes?: number
  model?: string
  attempt?: number
  [key: string]: unknown
}

/**
 * Marcador unificado. `name` segue convenção `camada.evento` ou
 * `camada.subevento.fase`. Exemplos:
 *   - `webhook.ack` { latency_ms, http_status }
 *   - `evolution.send_text.response` { latency_ms, http_status, error_kind, attempt }
 *   - `gemini.primary.response` { latency_ms, http_status, model, error_kind }
 *   - `intent.zod_validate` { error_kind, zod_fields: ['amount','description'] }
 *   - `execute.batch_auto.commit_draft` { latency_ms, items_count }
 *   - `lock.acquire` { latency_ms, contention: true }
 */
export function mark(
  ctx: PipelineContext | { trace_id?: string; spans?: StageSpan[] } | null | undefined,
  name: string,
  fields: MarkFields = {},
): void {
  try {
    const trace_id = ctx?.trace_id ?? null
    console.info('[mark]', JSON.stringify({ name, trace_id, ...fields }))

    if (ctx && Array.isArray((ctx as any).spans)) {
      const now = new Date().toISOString()
      const span: StageSpan = {
        stage: ((fields as any).stage as any) || 'deliver',
        started_at: now,
        ended_at: now,
        duration_ms: typeof fields.latency_ms === 'number' ? fields.latency_ms : 0,
        status: fields.error_kind && fields.error_kind !== 'ok' ? 'error' : 'success',
        metadata: { mark: name, ...fields },
      }
      ;(ctx as any).spans.push(span)
    }

    if (!trace_id) {
      // Detector de regressão: marks emitidos sem trace_id viram no-op e somem
      // do acc → colunas como latency_evolution_send_ms ficam NULL. Marks com
      // late-update (envio Evolution, webhook ack) são os mais sensíveis.
      if (name === 'evolution.send_text.response' || name === 'evolution.send_text' || name === 'webhook.ack') {
        console.warn('[mark_dropped_no_trace_id]', JSON.stringify({ name, fields }))
      }
      return
    }
    const a = getAcc(trace_id)
    a.marks_count += 1

    const lat = typeof fields.latency_ms === 'number' ? fields.latency_ms : null
    const status = typeof fields.http_status === 'number' ? fields.http_status : null

    switch (name) {
      case 'webhook.ack':
        if (lat != null) a.webhook_ack_ms = lat
        break
      case 'evolution.send_text.response':
      case 'evolution.send_text': {
        if (lat != null) {
          a.latency_evolution_send_ms = Math.max(a.latency_evolution_send_ms ?? 0, lat)
        }
        if (status != null) a.evolution_http_status = status
        a.evolution_attempt_count = (a.evolution_attempt_count ?? 0) + 1
        break
      }
      case 'gemini.primary.response':
        if (status != null) a.gemini_primary_http_status = status
        break
      case 'gemini.retry.response':
        if (status != null) a.gemini_retry_http_status = status
        break
      case 'gemini.secondary.response':
        if (status != null) a.gemini_secondary_http_status = status
        break
      case 'intent.zod_validate':
        if (Array.isArray((fields as any).zod_fields)) {
          a.zod_failed_fields = (fields as any).zod_fields as string[]
        }
        break
      case 'intent.prompt_build':
        if (typeof fields.bytes === 'number') a.prompt_bytes_actual = fields.bytes
        break
      case 'execute.batch_auto.commit_draft':
      case 'execute.commit':
        if (lat != null) a.latency_commit_ms = (a.latency_commit_ms ?? 0) + lat
        break
      case 'execute.batch_auto.aggregate_alerts':
      case 'execute.alerts':
        if (lat != null) a.latency_alerts_ms = (a.latency_alerts_ms ?? 0) + lat
        break
      case 'supabase.query':
        if (lat != null) {
          a.latency_supabase_queries_ms = (a.latency_supabase_queries_ms ?? 0) + lat
        }
        break
      case 'webhook.redelivery_detected':
        a.redelivery_suspected = true
        break
      case 'boot.detect':
        a.cold_boot = !!fields.cold_boot
        break
    }

    // Late-update: se o turno já foi consolidado em ai_cost_turns e este mark
    // carrega informação que normalmente fica NULL (porque chega após o
    // flushTurn), grava direto via UPDATE fire-and-forget. Sem isso, métricas
    // de envio final permanecem perdidas no agregado.
    if (__lateUpdateSupabase && FLUSHED_TRACES.has(trace_id)) {
      const patch: Record<string, unknown> = {}
      if (name === 'webhook.ack' && lat != null) patch.webhook_ack_ms = lat
      if ((name === 'evolution.send_text.response' || name === 'evolution.send_text') && lat != null) {
        patch.latency_evolution_send_ms = lat
      }
      if ((name === 'evolution.send_text.response' || name === 'evolution.send_text') && status != null) {
        patch.evolution_http_status = status
      }
      if (Object.keys(patch).length > 0) {
        try {
          // Fix vão-vermelho — usa EdgeRuntime.waitUntil quando disponível
          // pra garantir que o UPDATE complete antes do isolate morrer.
          // Sem isso, a Response retornava e o fire-and-forget era abortado,
          // deixando latency_evolution_send_ms NULL em ~100% dos turnos.
          const p = __lateUpdateSupabase
            .from('ai_cost_turns')
            .update(patch)
            .eq('trace_id', trace_id)
            .then(() => {}, () => {})
          const er = (globalThis as any).EdgeRuntime
          if (er?.waitUntil) er.waitUntil(p)
        } catch { /* noop */ }
      }
    }
  } catch {
    /* observability nunca pode quebrar */
  }
}

/**
 * Mede e marca em uma só primitiva. Use em volta de fetch, query, etc.
 */
export async function measured<T>(
  ctx: PipelineContext | null,
  name: string,
  fn: () => Promise<T>,
  extraFields: (result: T | undefined, error: Error | null) => MarkFields = () => ({}),
): Promise<T> {
  const t0 = Date.now()
  let result: T | undefined
  let error: Error | null = null
  try {
    result = await fn()
    return result
  } catch (e) {
    error = e as Error
    throw e
  } finally {
    const latency_ms = Date.now() - t0
    mark(ctx, name, {
      latency_ms,
      ...(error ? { error_kind: error.message?.includes('timeout') ? 'timeout' : 'exception' } : {}),
      ...extraFields(result, error),
    })
  }
}

/**
 * Lê e remove o accumulator de um trace_id. Chamado pelo flushTurn pra
 * popular as colunas dedicadas em ai_cost_turns.
 */
export function consumeTraceAcc(trace_id: string): TraceAcc | null {
  const a = TRACE_ACC.get(trace_id)
  if (!a) return null
  TRACE_ACC.delete(trace_id)
  // Marca como "já consolidado": marks subsequentes (webhook.ack /
  // evolution.send_text.response) farão UPDATE direto via late-update.
  FLUSHED_TRACES.add(trace_id)
  FLUSHED_AT.set(trace_id, Date.now())
  return a
}

/**
 * Lê SEM remover — pra checkpoint intermediário.
 */
export function peekTraceAcc(trace_id: string): TraceAcc | null {
  return TRACE_ACC.get(trace_id) ?? null
}

// Expõe o módulo no globalThis pra que `flushTurn` (que mora num arquivo
// genérico sem visibilidade direta deste path) consiga consumir o acc sem
// import circular. Truque mínimo, único callsite.
try {
  ;(globalThis as any).__obsMarkModule = { consumeTraceAcc, peekTraceAcc }
} catch { /* noop */ }
