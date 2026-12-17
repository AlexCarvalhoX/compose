/**
 * Single source of truth for direct Google Gemini API (OpenAI-compatible) calls.
 *
 * Centralizes endpoint URLs, Bearer auth (`GEMINI_API_KEY`), model-prefix
 * normalization (`google/gemini-*` -> `gemini-*`), reasoning parameter translation
 * (`reasoning: { effort }` -> `reasoning_effort`), and streaming usage injection.
 */

import { withReasoningDefault } from './aiRequestBody.ts'

export const AI_CHAT_COMPLETIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

export const AI_EMBEDDINGS_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/embeddings'

/** Returns the configured Gemini API key (or null if missing/blank). */
export function getAiApiKey(): string | null {
  if (typeof Deno === 'undefined') return null
  const key = Deno.env.get('GEMINI_API_KEY')?.trim()
  return key && key.length > 0 ? key : null
}

/** Strips the `google/` gateway prefix so Gemini OpenAI-compat accepts the model ID. */
export function normalizeGeminiModel(model: string): string {
  return model.replace(/^google\//i, '')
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
 * 2. Strips any `google/` prefix from `model`.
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

export interface FetchAiChatOptions {
  apiKey?: string | null
  signal?: AbortSignal
  timeoutMs?: number
}

/** Executes a single POST against Gemini's OpenAI-compatible chat/completions endpoint. */
export async function fetchAiChat(
  body: Record<string, unknown>,
  opts: FetchAiChatOptions = {},
): Promise<Response> {
  const apiKey = opts.apiKey ?? getAiApiKey()
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured')
  }
  const signal = opts.signal ?? (opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined)
  return await fetch(AI_CHAT_COMPLETIONS_URL, {
    method: 'POST',
    headers: buildAiHeaders(apiKey),
    body: JSON.stringify(prepareAiChatBody(body)),
    ...(signal ? { signal } : {}),
  })
}
