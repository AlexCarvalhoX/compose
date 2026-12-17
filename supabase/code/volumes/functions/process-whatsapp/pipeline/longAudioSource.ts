import { logAiFailure, meterAiCost } from '../../_shared/aiCostMeter.ts'
import { fetchAiChat, getAiApiKey } from '../../_shared/aiProvider.ts'
import { parseAudioDataUri } from './audioPayload.ts'
import { base64ToBytes } from './audioSegments.ts'

const OPENAI_STT_URL = 'https://api.openai.com/v1/audio/transcriptions'
/**
 * Quem escuta é um modelo de TRANSCRIÇÃO, não um modelo de chat.
 *
 * P0 10/08/2026 (trace 06937dee): um áudio de 1,67s dizendo "Paguei em
 * dinheiro, à vista" voltou como "cinco com dez." e virou um lançamento de
 * R$ 5,10 que nunca existiu. A escuta primária era chat multimodal com um
 * prompt cheio de dinheiro — alucinar número não é falha nem resposta vazia,
 * é "sucesso". Portas invertidas: STT dedicado (quando OPENAI_API_KEY está
 * configurada) primeiro, Gemini multimodal com prompt literal puro em seguida.
 */
const TRANSCRIPT_MODEL = 'gpt-4o-mini-transcribe'
/** Porta principal quando não há OPENAI_API_KEY (ou fallback se STT dedicado falhar). */
const FALLBACK_CHAT_MODEL = 'google/gemini-2.5-flash-lite'
const TRANSCRIPT_VERSION = 'long-audio-source-v2'

/**
 * Escutar é o ÚNICO trabalho desta chamada. Nada de catálogo, contrato ou
 * classificação: ouvir e classificar na mesma passada era o que fazia "treze
 * com trinta e quatro" virar 13,23 em áudio curto.
 */
const TRANSCRIBE_PROMPT = 'Transcreva integralmente este áudio em português, na ordem exata. '
  + 'Escreva exatamente o que foi dito, palavra por palavra, inclusive números '
  + 'falados por extenso ("treze com trinta e quatro"), que NUNCA viram dígito. '
  + 'Não resuma, não classifique, não interprete, não corrija e não omita '
  + 'repetições. Se não houver fala audível, responda com texto vazio. '
  + 'Responda somente com a transcrição literal.'

/**
 * Orçamento de saída proporcional à duração real: áudio de 2 segundos não
 * precisa do teto de 6000 tokens que um áudio de 4 minutos exige.
 */
function transcriptOutputBudget(durationSeconds: number): number {
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 120
  return Math.min(6000, Math.max(256, Math.ceil(seconds * 25)))
}

/**
 * Viés de VOCABULÁRIO, nunca instrução: só nomes próprios que a organização já
 * registrou. Sem valor, sem categoria, sem cartão, sem verbo — a escuta não
 * pode saber que existe dinheiro em jogo.
 *
 * P0 19/08/2026 (trace a39f6dbc): áudio de 4,3s "Mercado quarenta reais" voltou
 * como "Ação Mercado quarenta reais" — sem `language`, sem `temperature` e sem
 * viés, um ruído inicial vira a palavra mais provável do vazio.
 */
export function buildVocabularyBias(names: string[]): string {
  const clean = names
    .map((name) => String(name ?? '').trim())
    .filter((name) => name.length >= 3 && !/\d/.test(name))
  const unique = Array.from(new Set(clean)).slice(0, 40)
  return unique.join(', ')
}

async function transcribeWithDedicatedStt(args: {
  key: string
  mediaDataUri: string
  phone: string | null
  organizationId: string
  supabase: any
  traceId: string | null
  durationSeconds?: number
  vocabularyBias?: string
}): Promise<{ transcript: string; tokensIn: number; tokensOut: number } | null> {
  const payload = parseAudioDataUri(args.mediaDataUri)
  if (!payload) return null
  const bytes = base64ToBytes(payload.data)
  if (!bytes) return null
  const form = new FormData()
  form.append('model', TRANSCRIPT_MODEL)
  const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: `audio/${payload.format}` })
  form.append('file', blob, `audio.${payload.format}`)
  // Determinismo: idioma declarado e decodificação sem amostragem. O mesmo
  // áudio tem de voltar sempre igual.
  form.append('language', 'pt')
  form.append('temperature', '0')
  form.append('response_format', 'json')
  if (args.vocabularyBias) form.append('prompt', args.vocabularyBias)
  const response = await fetch(OPENAI_STT_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${args.key}` },
    signal: AbortSignal.timeout(90_000),
    body: form,
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    logAiFailure({
      supabase: args.supabase, trace_id: args.traceId, organization_id: args.organizationId,
      model: TRANSCRIPT_MODEL, operation: 'canonical_audio_transcript_stt',
      status: response.status, error: detail.slice(0, 200),
    })
    throw new Error(`stt_http_${response.status}:${detail.slice(0, 200)}`)
  }
  const data = await response.json()
  const transcript = String(data?.text ?? '').trim()
  if (!transcript) return null
  const tokensIn = Number(data?.usage?.input_tokens ?? 0)
  const tokensOut = Number(data?.usage?.output_tokens ?? 0)
  const sttSeconds = Number(data?.usage?.seconds ?? 0) || Number(args.durationSeconds ?? 0) || 0
  meterAiCost({
    stage: 'audio_transcript',
    model: TRANSCRIPT_MODEL,
    data: { usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, seconds: sttSeconds || undefined } },
    phone: args.phone,
    organization_id: args.organizationId,
    supabase: args.supabase,
    trace_id: args.traceId,
    operation: 'canonical_audio_transcript_stt',
    duration_seconds: sttSeconds || undefined,
  })
  return { transcript, tokensIn, tokensOut }
}

export interface CanonicalAudioSource {
  artifactTurnId: string
  transcript: string
  cacheHit: boolean
  model: string
  tokensIn: number
  tokensOut: number
}

async function mediaHash(dataUri: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(dataUri))
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function audioBlock(dataUri: string) {
  const [, data = ''] = dataUri.split(',')
  const mime = dataUri.match(/^data:audio\/([^;,]+)/i)?.[1]?.toLowerCase() ?? 'ogg'
  const format = mime.includes('webm') ? 'webm'
    : mime.includes('mpeg') || mime.includes('mp3') ? 'mp3'
    : mime.includes('mp4') || mime.includes('m4a') ? 'm4a'
    : mime.includes('wav') ? 'wav'
    : mime.includes('flac') ? 'flac'
    : mime.includes('aac') ? 'aac'
    : 'ogg'
  return { type: 'input_audio', input_audio: { data, format } }
}

export async function loadOrCreateCanonicalAudioSource(args: {
  supabase: any
  organizationId: string
  phone: string | null
  traceId: string | null
  mediaDataUri: string
  durationSeconds: number
  /** Nomes próprios já registrados pela org — viés de grafia, nunca instrução. */
  knownNames?: string[]
}): Promise<CanonicalAudioSource> {
  const hash = await mediaHash(args.mediaDataUri)
  const artifactTurnId = `audio-source:${TRANSCRIPT_VERSION}:${args.organizationId}:${hash}`
  const { data: cached } = await args.supabase
    .from('whatsapp_turn_artifacts')
    .select('transcript, transcript_model, tokens_in, tokens_out, extracted')
    .eq('turn_id', artifactTurnId)
    .eq('organization_id', args.organizationId)
    .maybeSingle()

  const cachedTranscript = String(cached?.transcript ?? '').trim()
  const cachedState = String(cached?.extracted?.source_state ?? '')
  if (cachedTranscript && ['transcribed', 'mapping', 'resolved'].includes(cachedState)) {
    console.info('[long_audio_source_cache_hit]', JSON.stringify({
      trace_id: args.traceId,
      media_hash: hash.slice(0, 16),
      transcript_chars: cachedTranscript.length,
      source_state: cachedState,
    }))
    return {
      artifactTurnId,
      transcript: cachedTranscript,
      cacheHit: true,
      model: String(cached?.transcript_model ?? TRANSCRIPT_MODEL),
      // Uso histórico pertence ao turno que criou a fonte. Reuso custa zero
      // tokens de leitura e não pode debitar créditos outra vez.
      tokensIn: 0,
      tokensOut: 0,
    }
  }

  await args.supabase.from('whatsapp_turn_artifacts').upsert({
    turn_id: artifactTurnId,
    trace_id: null,
    organization_id: args.organizationId,
    phone: args.phone ?? '',
    source: 'audio',
    raw_text: '',
    transcript: null,
    transcript_source: 'canonical_dedicated_stt',
    transcript_model: TRANSCRIPT_MODEL,
    extracted: {
      source_state: 'transcribing',
      transcript_version: TRANSCRIPT_VERSION,
      media_hash: hash,
      duration_seconds: args.durationSeconds,
    },
    unfilled_fields: [],
    entry_refs: [],
    model: TRANSCRIPT_MODEL,
  }, { onConflict: 'turn_id' })

  const geminiKey = getAiApiKey()
  if (!geminiKey) throw new Error('missing_api_key')
  const openaiKey = Deno.env.get('OPENAI_API_KEY')?.trim() || ''

  let transcript = ''
  let tokensIn = 0
  let tokensOut = 0
  let usedModel = openaiKey ? TRANSCRIPT_MODEL : FALLBACK_CHAT_MODEL
  let sttError: string | null = null

  // Porta primária opcional (OpenAI STT dedicado) só quando OPENAI_API_KEY existe.
  // Sem ela, vai direto para Gemini multimodal com prompt literal puro (sem
  // registrar erro falso de STT).
  const vocabularyBias = buildVocabularyBias(args.knownNames ?? [])
  if (openaiKey) {
    const primary = await transcribeWithDedicatedStt({
      key: openaiKey,
      mediaDataUri: args.mediaDataUri,
      phone: args.phone,
      organizationId: args.organizationId,
      supabase: args.supabase,
      traceId: args.traceId,
      durationSeconds: args.durationSeconds,
      vocabularyBias: vocabularyBias || undefined,
    }).catch((error) => {
      sttError = `stt_primary:${(error as Error).message}`
      return null
    })

    if (primary?.transcript) {
      transcript = primary.transcript
      tokensIn = primary.tokensIn
      tokensOut = primary.tokensOut
    } else if (!sttError) {
      sttError = 'stt_primary_empty'
    }
  }

  // Gemini multimodal literal (sem catálogo/dinheiro no prompt).
  if (!transcript) {
    if (openaiKey && sttError) {
      console.warn('[canonical_audio_stt_failed]', JSON.stringify({
        trace_id: args.traceId, error: sttError, duration_seconds: args.durationSeconds,
      }))
    }
    const promptText = vocabularyBias
      ? `${TRANSCRIBE_PROMPT}\nNomes próprios conhecidos para grafia (use somente se ouvir): ${vocabularyBias}`
      : TRANSCRIBE_PROMPT
    const response = await fetchAiChat({
      model: FALLBACK_CHAT_MODEL,
      temperature: 0,
      messages: [{
        role: 'user',
        content: [
          audioBlock(args.mediaDataUri),
          { type: 'text', text: promptText },
        ],
      }],
      max_tokens: transcriptOutputBudget(args.durationSeconds),
      reasoning: { effort: 'none' },
    }, { apiKey: geminiKey, timeoutMs: 90_000 }).catch((error) => {
      console.error('[canonical_audio_fallback_failed]', JSON.stringify({
        trace_id: args.traceId, error: (error as Error).message,
      }))
      logAiFailure({
        supabase: args.supabase, trace_id: args.traceId, organization_id: args.organizationId,
        model: FALLBACK_CHAT_MODEL, operation: 'canonical_audio_transcript_chat_fallback',
        error: (error as Error).message,
      })
      return null
    })
    if (response && response.ok) {
      const data = await response.json().catch(() => null)
      const fallbackText = String(data?.choices?.[0]?.message?.content ?? '').trim()
      if (fallbackText) {
        transcript = fallbackText
        usedModel = FALLBACK_CHAT_MODEL
        tokensIn = Number(data?.usage?.prompt_tokens ?? 0)
        tokensOut = Number(data?.usage?.completion_tokens ?? 0)
        meterAiCost({
          stage: 'audio_transcript', model: FALLBACK_CHAT_MODEL, data,
          phone: args.phone, organization_id: args.organizationId,
          supabase: args.supabase, trace_id: args.traceId,
          operation: 'canonical_audio_transcript_chat_fallback',
        })
      }
    } else if (response) {
      const detail = await response.text().catch(() => '')
      console.error('[canonical_audio_fallback_http]', JSON.stringify({
        trace_id: args.traceId, status: response.status, detail: detail.slice(0, 200),
      }))
      logAiFailure({
        supabase: args.supabase, trace_id: args.traceId, organization_id: args.organizationId,
        model: FALLBACK_CHAT_MODEL, operation: 'canonical_audio_transcript_chat_fallback',
        status: response.status, error: detail.slice(0, 200),
      })
    }
  }

  if (!transcript) {
    await args.supabase.from('whatsapp_turn_artifacts').update({
      extracted: {
        source_state: 'failed', transcript_version: TRANSCRIPT_VERSION,
        media_hash: hash, duration_seconds: args.durationSeconds,
        error: sttError ?? 'transcription_empty',
      },
    }).eq('turn_id', artifactTurnId).eq('organization_id', args.organizationId)
    throw new Error(sttError ?? 'canonical_transcription_empty')
  }

  const { error: persistError } = await args.supabase.from('whatsapp_turn_artifacts').update({
    raw_text: transcript,
    transcript,
    transcript_model: usedModel,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    extracted: {
      source_state: 'transcribed', transcript_version: TRANSCRIPT_VERSION,
      media_hash: hash, duration_seconds: args.durationSeconds,
      transcript_chars: transcript.length,
      transcript_model: usedModel,
    },
  }).eq('turn_id', artifactTurnId).eq('organization_id', args.organizationId)
  if (persistError) throw new Error(`canonical_transcript_persist_failed:${persistError.message}`)

  console.info('[canonical_audio_source_persisted]', JSON.stringify({
    trace_id: args.traceId,
    media_hash: hash.slice(0, 16),
    duration_seconds: args.durationSeconds,
    short_audio: args.durationSeconds > 0 && args.durationSeconds <= 120,
    transcript_chars: transcript.length,
    model: usedModel,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    vocabulary_bias_names: vocabularyBias ? vocabularyBias.split(', ').length : 0,
  }))

  // Observação pura: escuta curta e telegráfica é onde a palavra fantasma
  // aparece. Não muda decisão nenhuma — alimenta a bancada de provas.
  const words = transcript.split(/\s+/).filter(Boolean).length
  if (args.durationSeconds > 0 && args.durationSeconds <= 8 && words <= 5) {
    console.warn('[audio_transcript_low_confidence]', JSON.stringify({
      trace_id: args.traceId,
      duration_seconds: args.durationSeconds,
      words,
      model: usedModel,
      fallback_used: usedModel !== TRANSCRIPT_MODEL,
    }))
  }
  return { artifactTurnId, transcript, cacheHit: false, model: usedModel, tokensIn, tokensOut }
}

export async function markCanonicalAudioMapped(args: {
  supabase: any
  organizationId: string
  artifactTurnId: string
  plan: unknown
  itemsSpoken: number
}): Promise<void> {
  const { data } = await args.supabase
    .from('whatsapp_turn_artifacts')
    .select('extracted')
    .eq('turn_id', args.artifactTurnId)
    .eq('organization_id', args.organizationId)
    .maybeSingle()
  await args.supabase.from('whatsapp_turn_artifacts').update({
    items_expected: args.itemsSpoken,
    extracted: {
      ...(data?.extracted ?? {}),
      source_state: 'resolved',
      plan_version: 'resolve-turn-v1',
      plan: args.plan,
      items_spoken: args.itemsSpoken,
    },
  }).eq('turn_id', args.artifactTurnId).eq('organization_id', args.organizationId)
}