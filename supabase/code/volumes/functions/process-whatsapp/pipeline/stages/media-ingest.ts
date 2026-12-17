/**
 * STAGE 0 — MEDIA-INGEST (caminho único)
 * ============================================================================
 * Roda ANTES do gate quando `source ∈ {audio,image}`. Sua única função é
 * VALIDAR o payload de mídia e deixá-lo intacto para a ÚNICA chamada de IA do
 * turno (`turnResolver`).
 *
 *   ┌──────────────────────────────┬──────────────────────────────────────────┐
 *   │ Caso                         │ Ação                                     │
 *   ├──────────────────────────────┼──────────────────────────────────────────┤
 *   │ source === 'text'            │ no-op (return null)                       │
 *   │ mídia com payload válido     │ preserva mídia crua, segue pro resolver    │
 *   │ payload ausente + transcript │ usa o transcript como texto canônico       │
 *   │ payload ilegível             │ reply honesto (nada é gravado)             │
 *   └──────────────────────────────┴──────────────────────────────────────────┘
 *
 * NÃO EXISTE MAIS: transcrição prévia, OCR intermediário, extrator multimodal
 * legado (`extractMultimodal` / operação `multimodal_image`), passthrough pro
 * V2, perfis de custo (`stable`/`lean`/`lean_max`) ou kill switch de rota.
 * Uma mídia = uma chamada de IA = um registro em `ai_call_log`.
 */

import { parseAudioDataUri } from '../audioPayload.ts'

/**
 * Tipo estrutural mínimo do contexto do turno — evita import circular.
 * Os campos são mutáveis intencionalmente: o stage marca a origem real da
 * mídia enquanto o resto do pipeline segue com texto-sentinela.
 */
export interface MediaIngestCtx {
  source: 'text' | 'audio' | 'image'
  effectiveText: string
  trace: { trace_id: string; metadata: Record<string, unknown> }
  input: {
    supabase: any
    phone: string
    organization_id?: string
    media_data_uri?: string
    media_transcription?: string
    message_text?: string
  }
}

export type MediaIngestResult =
  | null
  | {
    kind: 'reply'
    text: string
    shortCircuit: string
    meta?: Record<string, unknown>
    pending?: {
      question_asked: string
      awaiting_field: string
      field_hint?: string
      pending_transaction?: Record<string, unknown>
      context_label?: string
      asked_at: string
      attempt: number
    }
  }
  | { kind: 'passthrough'; reason: string; meta?: Record<string, unknown> }

const HONEST_REPLY_AUDIO =
  '🎙️ Não consegui processar esse áudio agora. Pode me mandar por texto o que você quer registrar?'
const HONEST_REPLY_IMAGE =
  '📸 Não consegui ler essa imagem. Pode me descrever em texto o lançamento (descrição + valor)?'

/**
 * Texto-sentinela do turno de voz sem legenda. O conteúdo real está no áudio
 * anexado; o resolver é instruído a ignorar o marcador e ouvir a mídia.
 */
export const AUDIO_PLACEHOLDER_TEXT = '(áudio em anexo)'
/** Sentinela equivalente pra imagem. */
export const IMAGE_PLACEHOLDER_TEXT = '(imagem em anexo)'

function honestReply(source: 'audio' | 'image'): string {
  return source === 'audio' ? HONEST_REPLY_AUDIO : HONEST_REPLY_IMAGE
}

export async function stageMediaIngest(ctx: MediaIngestCtx): Promise<MediaIngestResult> {
  // Texto puro: nada a fazer.
  if (ctx.source !== 'audio' && ctx.source !== 'image') return null

  const originalSource = ctx.source
  const payload = ctx.input.media_data_uri
  const upstreamTranscript = (ctx.input.media_transcription || '').trim()

  // Sem payload: só existe caminho honesto se o orquestrador já trouxe texto
  // canônico (reentrega de fila). Nunca se paga IA duas vezes por isso.
  if (!payload) {
    if (upstreamTranscript.length >= 2) {
      ctx.source = 'text'
      ctx.effectiveText = (ctx.input.message_text || '').trim() || upstreamTranscript
      ctx.trace.metadata.message_type = 'text'
      ctx.trace.metadata.original_media_source = originalSource
      ctx.trace.metadata.media_ingest = {
        source: originalSource,
        provided_by: 'upstream_transcript',
        transcript_len: upstreamTranscript.length,
      }
      console.info('[media_ingest_upstream_transcript]', JSON.stringify({
        trace_id: ctx.trace.trace_id,
        source: originalSource,
        transcript_len: upstreamTranscript.length,
      }))
      return null
    }
    return {
      kind: 'reply',
      text: honestReply(originalSource),
      shortCircuit: 'media_resolver_missing_payload',
      meta: { media_blocked_reason: 'missing_payload' },
    }
  }

  if (originalSource === 'audio' && !parseAudioDataUri(payload)) {
    return {
      kind: 'reply',
      text: honestReply('audio'),
      shortCircuit: 'media_resolver_audio_unparseable',
      meta: { media_blocked_reason: 'audio_dataUri_unparseable' },
    }
  }

  // Mídia crua preservada: o resolver é quem ouve/lê. Aqui só marcamos a
  // origem real e damos ao pipeline um texto-sentinela.
  ctx.trace.metadata.original_media_source = originalSource
  ctx.source = 'text'
  ctx.effectiveText = (ctx.input.message_text || '').trim()
    || (originalSource === 'audio' ? AUDIO_PLACEHOLDER_TEXT : IMAGE_PLACEHOLDER_TEXT)
  ctx.trace.metadata.media_ingest = {
    source: originalSource,
    provided_by: 'turn_resolver_direct',
    payload_chars: payload.length,
    effective_text_source: (ctx.input.message_text || '').trim() ? 'message_text' : 'media_placeholder',
  }
  console.info('[media_direct_to_turn_resolver]', JSON.stringify({
    trace_id: ctx.trace.trace_id,
    source: originalSource,
    payload_chars: payload.length,
  }))
  return null
}
