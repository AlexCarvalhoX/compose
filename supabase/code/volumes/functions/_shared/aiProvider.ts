/**
 * Single source of truth for direct Google Gemini API calls.
 *
 * Centralizes endpoint URLs, Bearer auth (`GEMINI_API_KEY`), autonomous tiered
 * model routing with env overrides (`GEMINI_MODEL_PRIMARY`, `GEMINI_MODEL_LITE`),
 * self-healing fallback on model retirement (HTTP 404 / model unavailable only)
 * with 15-minute in-memory promotion cache, safe reasoning parameter handling,
 * streaming usage injection, and native `:generateContent` routing for
 * non-wav/mp3 `input_audio` (e.g. WhatsApp `ogg`).
 */

import { withReasoningDefault } from './aiRequestBody.ts'

export const AI_CHAT_COMPLETIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

export const AI_EMBEDDINGS_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/embeddings'

const GEMINI_NATIVE_MODELS_BASE =
  'https://generativelanguage.googleapis.com/v1beta/models'

export type AiModelTier = 'primary' | 'lite'

export const DEFAULT_PRIMARY_CHAIN: readonly string[] = [
  'gemini-3-flash-preview',
  'gemini-flash-latest',
  'gemini-3.5-flash',
]

export const DEFAULT_LITE_CHAIN: readonly string[] = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite',
]

export const DEFAULT_PRO_CHAIN: readonly string[] = [
  'gemini-3.1-pro-preview',
  'gemini-pro-latest',
  'gemini-3-flash-preview',
  'gemini-flash-latest',
]

/** Known retired Gemini models mapped directly to their replacement tier so we
 *  do not waste a 404 roundtrip on every cold isolate. */
const RETIRED_MODEL_TIER: Record<string, 'primary' | 'lite' | 'pro'> = {
  'gemini-2.5-flash-lite': 'lite',
  'gemini-2.0-flash-lite': 'lite',
  'gemini-2.5-flash': 'primary',
  'gemini-2.5-pro': 'pro',
}

const PROMOTED_TTL_MS = 15 * 60 * 1000
const PROMOTED_MODEL_CACHE = new Map<string, { model: string; expiresAt: number }>()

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

function readEnv(name: string): string | null {
  if (typeof Deno === 'undefined') return null
  const val = Deno.env.get(name)?.trim()
  return val && val.length > 0 ? val : null
}

/** Returns the configured Gemini API key (or null if missing/blank). */
export function getAiApiKey(): string | null {
  return readEnv('GEMINI_API_KEY')
}

function stripGooglePrefix(model: string): string {
  return model.trim().replace(/^google\//i, '')
}

function isProModel(strippedLower: string): boolean {
  return strippedLower.includes('pro')
}

/** Classifies a Gemini model ID into `primary` (high reasoning/WhatsApp/chat)
 *  or `lite` (cheap/fast auxiliary tasks). */
export function classifyModelTier(model: string): AiModelTier {
  const clean = stripGooglePrefix(model).toLowerCase()
  const retired = RETIRED_MODEL_TIER[clean]
  if (retired === 'lite') return 'lite'
  if (retired === 'primary' || retired === 'pro') return 'primary'
  return clean.includes('lite') ? 'lite' : 'primary'
}

function getEnvOverrideForTier(tier: AiModelTier, isPro: boolean): string | null {
  if (isPro) return null
  const raw = readEnv(tier === 'lite' ? 'GEMINI_MODEL_LITE' : 'GEMINI_MODEL_PRIMARY')
  return raw ? stripGooglePrefix(raw) : null
}

function uniqueModels(list: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (!item) continue
    const clean = stripGooglePrefix(item)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

/**
 * Resolves the ordered fallback chain for a requested model ID:
 * 1. Env override (`GEMINI_MODEL_PRIMARY` / `GEMINI_MODEL_LITE`) if set (non-pro).
 * 2. Retired models (`2.5-flash-lite`, `2.0-flash-lite`, `2.5-flash`, `2.5-pro`)
 *    skip straight to their active replacement chain.
 * 3. Active models try the requested model followed by tier fallbacks.
 * 4. If a fallback model was recently promoted in RAM (15-min TTL), it moves to
 *    position 0 so subsequent calls pay zero extra latency.
 */
export function resolveCandidateModels(rawModel: string): string[] {
  const requested = stripGooglePrefix(rawModel || DEFAULT_PRIMARY_CHAIN[0])
  const lower = requested.toLowerCase()
  const retired = RETIRED_MODEL_TIER[lower]
  const pro = retired === 'pro' || isProModel(lower)
  const tier: AiModelTier = classifyModelTier(requested)
  const envOverride = getEnvOverrideForTier(tier, pro)
  const chain = pro
    ? DEFAULT_PRO_CHAIN
    : tier === 'lite'
      ? DEFAULT_LITE_CHAIN
      : DEFAULT_PRIMARY_CHAIN

  const ordered = retired
    ? uniqueModels([envOverride, ...chain])
    : uniqueModels([envOverride, requested, ...chain])

  const cacheKey = pro ? `pro:${lower}` : `${tier}:${lower}`
  const cached = PROMOTED_MODEL_CACHE.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) {
    const idx = ordered.findIndex((m) => m.toLowerCase() === cached.model.toLowerCase())
    if (idx > 0) {
      ordered.splice(idx, 1)
      ordered.unshift(cached.model)
    }
  } else if (cached) {
    PROMOTED_MODEL_CACHE.delete(cacheKey)
  }

  return ordered
}

/** Clears the in-memory promoted-model fallback cache (for unit tests). */
export function resetModelFallbackCacheForTests(): void {
  PROMOTED_MODEL_CACHE.clear()
}

/**
 * Strips the `google/` gateway prefix and resolves the highest-priority active
 * candidate model for `model` (respecting retired mappings, env overrides, and
 * the 15-minute promotion cache).
 */
export function normalizeGeminiModel(model: string): string {
  return resolveCandidateModels(model)[0]
}

/**
 * Returns true ONLY when the HTTP response unambiguously indicates that the
 * requested model does not exist, was retired, or is unavailable on this key.
 * Never triggers fallback on payload 400s (`Invalid audio format`,
 * `thinking_budget`, `MALFORMED_FUNCTION_CALL`), 401, 402, 403, 429, or 5xx.
 */
export function isModelUnavailableResponse(status: number, bodyText: string): boolean {
  if (status === 404) return true
  if (status !== 400) return false
  const text = (bodyText || '').toLowerCase()
  if (
    text.includes('invalid audio') ||
    text.includes('thinking_budget') ||
    text.includes('thinking level') ||
    text.includes('malformed_function_call')
  ) {
    return false
  }
  return /models\/[^\s"']+.{0,80}(not found|no longer available|not supported|deprecated)|invalid model|model.{0,40}(not found|deprecated|unavailable|no longer available)/.test(text)
}

/** Standard headers for Gemini's OpenAI-compatible endpoints. */
export function buildAiHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  }
}

/** Models empirically verified to reject `reasoning_effort: "none"` /
 *  `thinkingLevel: "MINIMAL"` with HTTP 400 (`Thinking level MINIMAL is not
 *  supported for this model`). */
function modelRejectsMinimalReasoning(model: string): boolean {
  const m = model.toLowerCase()
  return m === 'gemini-flash-latest' || m.startsWith('gemini-3.8-') || m.includes('pro')
}

/**
 * Normalizes a chat-completions payload for Google Gemini's OpenAI-compatible API:
 * 1. Resolves/normalizes the model FIRST (so retired `2.5-*-lite` remapped to
 *    `3.5-flash-lite` does not get unnecessary `reasoning: { effort: 'none' }`).
 * 2. Calls `withReasoningDefault` only for the effectively sent model.
 * 3. Translates `{ reasoning: { effort } }` -> `{ reasoning_effort: effort }`.
 * 4. Drops `reasoning_effort: 'none'` for models that reject `MINIMAL` thinking.
 * 5. Adds `stream_options: { include_usage: true }` when `stream === true`.
 */
export function prepareAiChatBody<T extends Record<string, unknown>>(
  body: T,
  overrideModel?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body }

  if (typeof overrideModel === 'string' && overrideModel.trim().length > 0) {
    out.model = stripGooglePrefix(overrideModel)
  } else if (typeof out.model === 'string') {
    out.model = normalizeGeminiModel(out.model)
  }

  const withDefault = withReasoningDefault(out) as Record<string, unknown>

  if (withDefault.reasoning !== undefined) {
    const r = withDefault.reasoning as { effort?: unknown } | null
    if (withDefault.reasoning_effort === undefined && r && typeof r === 'object' && typeof r.effort === 'string') {
      withDefault.reasoning_effort = r.effort
    }
    delete withDefault.reasoning
  }

  const effectiveModel = typeof withDefault.model === 'string' ? withDefault.model : ''
  if (
    effectiveModel &&
    modelRejectsMinimalReasoning(effectiveModel) &&
    typeof withDefault.reasoning_effort === 'string' &&
    withDefault.reasoning_effort.trim().toLowerCase() === 'none'
  ) {
    delete withDefault.reasoning_effort
  }

  if (withDefault.stream === true && withDefault.stream_options === undefined) {
    withDefault.stream_options = { include_usage: true }
  }

  return withDefault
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
  // Native Gemini :generateContent rejects thinkingLevel="NONE" with HTTP 400 on
  // all tested models (and rejects MINIMAL on gemini-flash-latest). Only pass
  // valid explicit levels (MINIMAL/LOW/MEDIUM/HIGH).
  if (typeof preparedBody.reasoning_effort === 'string') {
    const effort = preparedBody.reasoning_effort.trim().toLowerCase()
    const effectiveModel = typeof preparedBody.model === 'string' ? preparedBody.model : ''
    if (
      (effort === 'minimal' && !modelRejectsMinimalReasoning(effectiveModel)) ||
      effort === 'low' ||
      effort === 'medium' ||
      effort === 'high'
    ) {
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

function withResolvedModelHeader(res: Response, resolvedModel: string): Response {
  const headers = new Headers(res.headers)
  headers.set('x-axia-resolved-model', resolvedModel)
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

/**
 * Executes a chat-completions POST against Gemini with autonomous tiered
 * fallback on model retirement (404 / model unavailable only).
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
  const rawModel = typeof body.model === 'string' && body.model.trim().length > 0
    ? body.model.trim()
    : DEFAULT_PRIMARY_CHAIN[0]
  const strippedLower = stripGooglePrefix(rawModel).toLowerCase()
  const retired = RETIRED_MODEL_TIER[strippedLower]
  const pro = retired === 'pro' || isProModel(strippedLower)
  const tier = classifyModelTier(rawModel)
  const cacheKey = pro ? `pro:${strippedLower}` : `${tier}:${strippedLower}`
  const candidates = resolveCandidateModels(rawModel)
  const useNativeAudio = needsNativeGeminiAudio(body)
  const failed: Array<{ model: string; status: number }> = []

  for (let i = 0; i < candidates.length; i++) {
    const candidateModel = candidates[i]
    const prepared = prepareAiChatBody(body, candidateModel)
    const isLast = i === candidates.length - 1

    const res = useNativeAudio
      ? await fetch(`${GEMINI_NATIVE_MODELS_BASE}/${encodeURIComponent(candidateModel)}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(toNativeGeminiAudioRequest(prepared)),
        ...(signal ? { signal } : {}),
      })
      : await fetch(AI_CHAT_COMPLETIONS_URL, {
        method: 'POST',
        headers: buildAiHeaders(apiKey),
        body: JSON.stringify(prepared),
        ...(signal ? { signal } : {}),
      })

    if (res.ok) {
      if (i > 0) {
        PROMOTED_MODEL_CACHE.set(cacheKey, {
          model: candidateModel,
          expiresAt: Date.now() + PROMOTED_TTL_MS,
        })
        console.warn(
          '[aiProvider:model_fallback]',
          JSON.stringify({ requested: rawModel, tier, failed, resolved: candidateModel }),
        )
      }

      if (useNativeAudio) {
        const nativeData = await res.json()
        const translated = fromNativeGeminiResponse(nativeData, candidateModel)
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'x-axia-resolved-model': candidateModel,
        }
        const reqId = res.headers.get('x-goog-request-id') ?? res.headers.get('x-request-id')
        if (reqId) headers['x-goog-request-id'] = reqId
        return new Response(JSON.stringify(translated), { status: 200, headers })
      }

      return withResolvedModelHeader(res, candidateModel)
    }

    const errText = await res.text()
    if (!isLast && isModelUnavailableResponse(res.status, errText)) {
      failed.push({ model: candidateModel, status: res.status })
      continue
    }

    const headers = new Headers(res.headers)
    headers.set('x-axia-resolved-model', candidateModel)
    return new Response(errText, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  throw new Error('No Gemini candidate models available')
}
