/**
 * Single source of truth for direct Google Gemini API calls.
 *
 * Centralizes endpoint URLs, Bearer auth (`GEMINI_API_KEY`), model-prefix
 * normalization (`google/gemini-*` -> `gemini-*`, retired `2.5` -> `3.5-flash-lite`),
 * reasoning parameter translation (`reasoning: { effort }` -> `reasoning_effort`),
 * streaming usage injection, and native `:generateContent` routing for non-wav/mp3
 * `input_audio` (e.g. WhatsApp `ogg`).
 */

import { withReasoningDefault } from './aiRequestBody.ts'

export const AI_CHAT_COMPLETIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

export const AI_EMBEDDINGS_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/embeddings'

const GEMINI_NATIVE_MODELS_BASE =
  'https://generativelanguage.googleapis.com/v1beta/models'

const RETIRED_MODEL_MAP: Record<string, string> = {
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-2.5-flash': 'gemini-3.5-flash-lite',
}

const AUDIO_FORMAT_TO_MIME: Record<string, string> = {
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  oga: 'audio/ogg',
  webm: 'audio/webm',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  mp3: 'audio/mpeg',
  mpeg: 'audio/mpeg',
  mpga: 'audio/mpeg',
  wav: 'audio/wav',
}

/** Returns the configured Gemini API key (or null if missing/blank). */
export function getAiApiKey(): string | null {
  if (typeof Deno === 'undefined') return null
  const key = Deno.env.get('GEMINI_API_KEY')?.trim()
  return key && key.length > 0 ? key : null
}

/**
 * Strips the `google/` gateway prefix so Gemini accepts the model ID, and maps
 * retired `gemini-2.5-flash` / `gemini-2.5-flash-lite` to `gemini-3.5-flash-lite`.
 */
export function normalizeGeminiModel(model: string): string {
  const stripped = model.replace(/^google\//i, '')
  return RETIRED_MODEL_MAP[stripped.toLowerCase()] ?? stripped
}

/** Standard headers for Gemini's OpenAI-compatible endpoints. */
export function buildAiHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  }
}

/**
 * Normalizes a chat-completions payload for Google Gemini's OpenAI-compatible API:
 * 1. Ensures `gemini-2.5-*-lite` declares reasoning via `withReasoningDefault`.
 * 2. Strips any `google/` prefix and remaps retired `2.5` models.
 * 3. Translates `{ reasoning: { effort } }` -> `{ reasoning_effort: effort }`.
 * 4. Adds `stream_options: { include_usage: true }` when `stream === true`.
 */
export function prepareAiChatBody<T extends Record<string, unknown>>(body: T): Record<string, unknown> {
  const withDefault = withReasoningDefault(body) as Record<string, unknown>
  const out: Record<string, unknown> = { ...withDefault }

  if (typeof out.model === 'string') {
    out.model = normalizeGeminiModel(out.model)
  }

  if (out.reasoning !== undefined) {
    const r = out.reasoning as { effort?: unknown } | null
    if (out.reasoning_effort === undefined && r && typeof r === 'object' && typeof r.effort === 'string') {
      out.reasoning_effort = r.effort
    }
    delete out.reasoning
  }

  if (out.stream === true && out.stream_options === undefined) {
    out.stream_options = { include_usage: true }
  }

  return out
}

/**
 * Returns true only for non-streaming requests that include an `input_audio`
 * part whose format is not `wav` or `mp3` (e.g. WhatsApp `ogg`), which Gemini's
 * OpenAI-compatible endpoint rejects with HTTP 400.
 */
export function needsNativeGeminiAudio(body: Record<string, unknown>): boolean {
  if (body.stream === true || !Array.isArray(body.messages)) return false
  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object') continue
    const content = (msg as Record<string, unknown>).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      if (p.type === 'input_audio' && p.input_audio && typeof p.input_audio === 'object') {
        const fmt = String((p.input_audio as Record<string, unknown>).format ?? '').trim().toLowerCase()
        if (fmt !== 'wav' && fmt !== 'mp3') return true
      }
    }
  }
  return false
}

function parseInlineDataUrl(rawUrl: string): { mimeType: string; data: string } | null {
  if (!rawUrl.startsWith('data:')) return null
  const comma = rawUrl.indexOf(',')
  if (comma < 0) return null
  const meta = rawUrl.slice(5, comma)
  if (!meta.toLowerCase().includes(';base64')) return null
  const mimeType = meta.split(';')[0].trim() || 'application/octet-stream'
  const data = rawUrl.slice(comma + 1).trim()
  if (!data) return null
  return { mimeType, data }
}

/** Converts a prepared OpenAI-style chat body into a native Gemini `:generateContent` payload. */
export function toNativeGeminiAudioRequest(preparedBody: Record<string, unknown>): Record<string, unknown> {
  const systemParts: Array<Record<string, unknown>> = []
  const contents: Array<Record<string, unknown>> = []
  const messages = Array.isArray(preparedBody.messages) ? preparedBody.messages : []

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const msg = rawMsg as Record<string, unknown>
    const role = String(msg.role ?? 'user')
    const content = msg.content

    if (role === 'system') {
      if (typeof content === 'string' && content.length > 0) {
        systemParts.push({ text: content })
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text') {
            const text = String((part as Record<string, unknown>).text ?? '')
            if (text) systemParts.push({ text })
          }
        }
      }
      continue
    }

    const parts: Array<Record<string, unknown>> = []
    if (typeof content === 'string') {
      if (content.length > 0) parts.push({ text: content })
    } else if (Array.isArray(content)) {
      for (const rawPart of content) {
        if (!rawPart || typeof rawPart !== 'object') continue
        const part = rawPart as Record<string, unknown>
        if (part.type === 'text') {
          parts.push({ text: String(part.text ?? '') })
        } else if (part.type === 'input_audio' && part.input_audio && typeof part.input_audio === 'object') {
          const audio = part.input_audio as Record<string, unknown>
          const fmt = String(audio.format ?? 'ogg').trim().toLowerCase()
          const mimeType = AUDIO_FORMAT_TO_MIME[fmt] ?? 'audio/ogg'
          const data = String(audio.data ?? '').trim()
          if (data) parts.push({ inlineData: { mimeType, data } })
        } else if (part.type === 'image_url' && part.image_url && typeof part.image_url === 'object') {
          const url = String((part.image_url as Record<string, unknown>).url ?? '')
          const inline = parseInlineDataUrl(url)
          if (inline) parts.push({ inlineData: inline })
        }
      }
    }

    if (parts.length > 0) {
      contents.push({
        role: role === 'assistant' ? 'model' : 'user',
        parts,
      })
    }
  }

  const out: Record<string, unknown> = { contents }
  if (systemParts.length > 0) {
    out.systemInstruction = { parts: systemParts }
  }

  if (Array.isArray(preparedBody.tools) && preparedBody.tools.length > 0) {
    const functionDeclarations = preparedBody.tools
      .map((rawTool) => {
        if (!rawTool || typeof rawTool !== 'object') return null
        const fn = (rawTool as Record<string, unknown>).function as Record<string, unknown> | undefined
        if (!fn || typeof fn.name !== 'string') return null
        const decl: Record<string, unknown> = { name: fn.name }
        if (typeof fn.description === 'string') decl.description = fn.description
        if (fn.parameters && typeof fn.parameters === 'object') {
          decl.parametersJsonSchema = fn.parameters
        }
        return decl
      })
      .filter((x): x is Record<string, unknown> => x !== null)
    if (functionDeclarations.length > 0) {
      out.tools = [{ functionDeclarations }]
    }
  }

  const toolChoice = preparedBody.tool_choice
  if (toolChoice === 'required') {
    out.toolConfig = { functionCallingConfig: { mode: 'ANY' } }
  } else if (toolChoice === 'none') {
    out.toolConfig = { functionCallingConfig: { mode: 'NONE' } }
  } else if (toolChoice === 'auto') {
    out.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
  } else if (toolChoice && typeof toolChoice === 'object') {
    const fn = (toolChoice as Record<string, unknown>).function as Record<string, unknown> | undefined
    if (fn && typeof fn.name === 'string') {
      out.toolConfig = {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [fn.name] },
      }
    }
  }

  const generationConfig: Record<string, unknown> = {}
  if (typeof preparedBody.max_tokens === 'number') {
    generationConfig.maxOutputTokens = preparedBody.max_tokens
  }
  if (typeof preparedBody.temperature === 'number') {
    generationConfig.temperature = preparedBody.temperature
  }
  if (typeof preparedBody.reasoning_effort === 'string') {
    const effort = preparedBody.reasoning_effort.trim().toLowerCase()
    if (effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high') {
      generationConfig.thinkingConfig = { thinkingLevel: effort.toUpperCase() }
    }
  }
  if (Object.keys(generationConfig).length > 0) {
    out.generationConfig = generationConfig
  }

  return out
}

/** Converts a native Gemini `:generateContent` response back into OpenAI chat-completions shape. */
export function fromNativeGeminiResponse(nativeData: any, model: string): Record<string, unknown> {
  const candidate = nativeData?.candidates?.[0] ?? {}
  const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []
  const textChunks: string[] = []
  const toolCalls: Array<Record<string, unknown>> = []

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    if (typeof part.text === 'string' && part.thought !== true) {
      textChunks.push(part.text)
    }
    if (part.functionCall && typeof part.functionCall === 'object') {
      const fc = part.functionCall
      const tc: Record<string, unknown> = {
        id: fc.id ? String(fc.id) : `call_${toolCalls.length + 1}`,
        type: 'function',
        function: {
          name: String(fc.name ?? ''),
          arguments: typeof fc.args === 'string' ? fc.args : JSON.stringify(fc.args ?? {}),
        },
      }
      if (part.thoughtSignature) {
        tc.extra_content = { google: { thought_signature: part.thoughtSignature } }
      }
      toolCalls.push(tc)
    }
  }

  const nativeFinish = String(candidate?.finishReason ?? '').toUpperCase()
  const finishReason = nativeFinish === 'MAX_TOKENS'
    ? 'length'
    : nativeFinish === 'MALFORMED_FUNCTION_CALL'
      ? 'malformed_function_call'
      : nativeFinish === 'STOP'
        ? (toolCalls.length > 0 ? 'tool_calls' : 'stop')
        : (nativeFinish ? nativeFinish.toLowerCase() : (toolCalls.length > 0 ? 'tool_calls' : 'stop'))

  const um = nativeData?.usageMetadata ?? {}
  const promptTokens = Number(um.promptTokenCount ?? 0) || 0
  const completionTokens = Number(um.candidatesTokenCount ?? 0) || 0
  const totalTokens = Number(um.totalTokenCount ?? (promptTokens + completionTokens)) || 0
  const cachedTokens = Number(um.cachedContentTokenCount ?? 0) || 0
  const reasoningTokens = Number(um.thoughtsTokenCount ?? 0) || 0

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: textChunks.length > 0 ? textChunks.join('') : null,
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls
  }

  return {
    id: nativeData?.responseId ?? undefined,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
        ...(nativeFinish ? { native_finish_reason: nativeFinish } : {}),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      prompt_tokens_details: { cached_tokens: cachedTokens },
      completion_tokens_details: { reasoning_tokens: reasoningTokens },
    },
  }
}

export interface FetchAiChatOptions {
  apiKey?: string | null
  signal?: AbortSignal
  timeoutMs?: number
}

/**
 * Executes a single chat-completions POST against Gemini.
 * Non-streaming requests with non-wav/mp3 `input_audio` (e.g. WhatsApp `ogg`)
 * route automatically to Gemini's native `:generateContent` API using
 * `x-goog-api-key` header and return an OpenAI-compatible JSON Response.
 */
export async function fetchAiChat(
  body: Record<string, unknown>,
  opts: FetchAiChatOptions = {},
): Promise<Response> {
  const apiKey = opts.apiKey ?? getAiApiKey()
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured')
  }
  const signal = opts.signal ?? (opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined)
  const prepared = prepareAiChatBody(body)

  if (needsNativeGeminiAudio(prepared)) {
    const model = typeof prepared.model === 'string' && prepared.model
      ? prepared.model
      : 'gemini-3-flash-preview'
    const nativeUrl = `${GEMINI_NATIVE_MODELS_BASE}/${encodeURIComponent(model)}:generateContent`
    const res = await fetch(nativeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(toNativeGeminiAudioRequest(prepared)),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) return res
    const nativeData = await res.json()
    const translated = fromNativeGeminiResponse(nativeData, model)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    const reqId = res.headers.get('x-goog-request-id') ?? res.headers.get('x-request-id')
    if (reqId) headers['x-goog-request-id'] = reqId
    return new Response(JSON.stringify(translated), { status: 200, headers })
  }

  return await fetch(AI_CHAT_COMPLETIONS_URL, {
    method: 'POST',
    headers: buildAiHeaders(apiKey),
    body: JSON.stringify(prepared),
    ...(signal ? { signal } : {}),
  })
}
