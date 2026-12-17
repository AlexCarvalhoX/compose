/**
 * Tracing distribuído por mensagem.
 *
 * Cria um trace_id único, registra spans de cada estágio, persiste em whatsapp_traces.
 * Não afeta comportamento — só observa.
 */

import type { PipelineContext, PipelineStage, StageSpan, StageStatus } from '../contracts/types.ts'
import { BUILD_TAG } from '../buildTag.ts'

export function newTraceContext(args: {
  phone: string
  raw_message: string
  organization_id?: string
  /**
   * Trace ID externo (pré-alocado pelo orchestrator). Quando vier preenchido,
   * é REUTILIZADO em vez de gerar novo. Crítico pra que sendTextMessage capture
   * latency_evolution_send_ms via `globalThis.__currentTraceId` setado ANTES
   * do pipeline rodar. Sem isso, o mark vira no-op e a coluna fica NULL.
   */
  trace_id?: string
}): PipelineContext {
  return {
    trace_id: args.trace_id || crypto.randomUUID(),
    organization_id: args.organization_id,
    phone: args.phone,
    raw_message: args.raw_message,
    started_at: Date.now(),
    spans: [],
    metadata: { build_tag: BUILD_TAG },
  }
}

export async function timeStage<T>(
  ctx: PipelineContext,
  stage: PipelineStage,
  fn: () => Promise<T>,
  metadata?: Record<string, unknown>,
): Promise<T> {
  const started_at = new Date().toISOString()
  const t0 = Date.now()
  let status: StageStatus = 'success'
  let error: string | undefined
  try {
    const result = await fn()
    return result
  } catch (e) {
    status = 'error'
    error = e instanceof Error ? e.message : String(e)
    throw e
  } finally {
    const ended_at = new Date().toISOString()
    const span: StageSpan = {
      stage,
      started_at,
      ended_at,
      duration_ms: Date.now() - t0,
      status,
      error,
      metadata,
    }
    ctx.spans.push(span)
  }
}

export function markStageSkipped(ctx: PipelineContext, stage: PipelineStage, reason: string) {
  const now = new Date().toISOString()
  ctx.spans.push({
    stage,
    started_at: now,
    ended_at: now,
    duration_ms: 0,
    status: 'skipped',
    metadata: { reason },
  })
}

export async function persistTrace(
  supabase: any,
  ctx: PipelineContext,
  args: { final_status: string; final_stage?: string; error_message?: string },
): Promise<void> {
  try {
    if (!ctx) {
      console.warn('[tracing] persistTrace called with undefined ctx — skipping')
      return
    }
    const total_latency_ms = Date.now() - (ctx.started_at ?? Date.now())

    // Fix vão-vermelho — span sintético `untimed.tail` captura o gap entre a
    // soma dos spans medidos e o total real do turno. Sem isso, trabalho fora
    // de timeStage/measured (post-render, deliver fallback, alerts) ficava
    // invisível e o vão P95 ficava em ~100%. Marcar EXPLICITAMENTE como
    // "untimed" é mais honesto que omitir — aparece no painel pra ser caçado.
    try {
      const spansSum = (ctx.spans || []).reduce(
        (acc: number, s: any) => acc + (Number(s?.duration_ms) || 0),
        0,
      )
      const gap = total_latency_ms - spansSum
      if (gap > 50) {
        const nowIso = new Date().toISOString()
        ctx.spans.push({
          stage: 'deliver',
          started_at: nowIso,
          ended_at: nowIso,
          duration_ms: gap,
          status: 'success',
          metadata: { mark: 'untimed.tail', synthetic: true },
        } as StageSpan)
      }
    } catch { /* tracing nunca quebra */ }



    // Bisturi 3 (Fix 13): garantir invariante de telemetria.
    // Toda mensagem que chega aqui SEMPRE deixa rastro de:
    //   - contract_version (qual versão do contrato Gemini↔orquestrador rodou)
    //   - capability_id (qual capability foi servida — ou marker explícito de fallback)
    //   - intent_source (de onde veio a classificação: ai/fallback/legacy/static)
    // Antes desta garantia, traces saíam com tudo NULL e ficava impossível
    // saber se o deploy chegou e qual handler respondeu.
    const { INTENT_CONTRACT_VERSION } = await import('../../_shared/whatsapp/intentContract.ts')

    // Defesa: ctx.metadata pode estar undefined em short-circuits muito precoces
    // (ex: V3 lean_blocked_v3_intent_failed antes do bootstrapping de metadata).
    if (!ctx.metadata || typeof ctx.metadata !== 'object') {
      ctx.metadata = {} as Record<string, unknown>
    }
    const md = ctx.metadata as Record<string, unknown>
    if (!md.build_tag) md.build_tag = BUILD_TAG
    if (!md.contract_version) {
      md.contract_version = INTENT_CONTRACT_VERSION
    }
    if (!md.capability_id) {
      // Deriva uma capability sintética do final_stage pra nunca ficar NULL.
      // Permite query "que tipo de mensagem o sistema respondeu nas últimas 24h?".
      md.capability_id = args.final_stage
        ? `stage:${args.final_stage}`
        : `status:${args.final_status}`
    }
    if (!md.intent_source) {
      // Hierarquia: metadata.intent.source (canônico) > metadata.intent_source (legacy) > 'unknown'
      const intentBlock = (md.intent ?? {}) as Record<string, unknown>
      md.intent_source = (intentBlock.source as string | undefined)
        ?? (md.intent_source as string | undefined)
        ?? 'unknown'
    }

    // Onda Zero — UPSERT em vez de INSERT. Permite checkpoints intermediários
    // (snapshot a cada 5s do turno) e re-tentativas idempotentes em
    // re-deliveries do orchestrator. Conflict key: trace_id (índice único).
    const { error: insertErr } = await supabase.from('whatsapp_traces').upsert({
      trace_id: ctx.trace_id,
      organization_id: ctx.organization_id ?? null,
      phone: ctx.phone,
      message_preview: ctx.raw_message.slice(0, 200),
      started_at: new Date(ctx.started_at).toISOString(),
      ended_at: new Date().toISOString(),
      total_latency_ms,
      final_status: args.final_status,
      final_stage: args.final_stage,
      error_message: args.error_message,
      spans: ctx.spans,
      metadata: ctx.metadata,
    }, { onConflict: 'trace_id' })
    if (insertErr) {
      // Onda 2 — não engolir mais. Antes era catch silencioso e a tabela
      // ficava vazia sem indício do motivo. Agora deixa rastro com trace_id +
      // mensagem PG pra debug imediato no edge-function-logs.
      console.error('[persistTrace_failed]', JSON.stringify({
        trace_id: ctx.trace_id,
        final_stage: args.final_stage,
        final_status: args.final_status,
        pg_message: insertErr.message,
        pg_details: insertErr.details ?? null,
        pg_hint: insertErr.hint ?? null,
        pg_code: insertErr.code ?? null,
      }))
      // Onda Zero — fallback log-only: se o DB recusou, despeja os spans no
      // log pra serem recuperáveis via supabase analytics_query. Truncado
      // em 8KB pra não estourar o log.
      try {
        const payload = JSON.stringify({
          trace_id: ctx.trace_id,
          spans: ctx.spans,
          metadata: ctx.metadata,
        })
        console.error('[trace_persist_fallback]', payload.slice(0, 8000))
      } catch { /* noop */ }
    } else {
      console.info('[persistTrace_ok]', JSON.stringify({
        trace_id: ctx.trace_id,
        total_latency_ms,
        spans: ctx.spans.length,
        final_stage: args.final_stage,
      }))
    }
  } catch (e) {
    // Tracing nunca pode quebrar o fluxo principal — mas agora grita alto.
    console.error('[persistTrace_threw]', JSON.stringify({
      trace_id: ctx?.trace_id ?? null,
      error: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack?.slice(0, 500) : null,
    }))
  }
}
