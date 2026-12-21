/**
 * Fonte ÚNICA de preço de IA (USD por 1M tokens).
 *
 * Regra: PROIBIDO tabela de preço solta em callsite (`aiCostMeter`,
 * `ai-guard`, edge function). Toda estimativa de custo passa por aqui, com
 * `PRICE_VERSION` gravado junto do número — sem versão, o valor no painel é
 * um chute sem data de validade.
 *
 * `cached` é a taxa da entrada CACHEADA (prompt prefix reaproveitado pelo
 * gateway). Ignorar isso inflava o custo da Axia, cujo prompt é grande e
 * cacheável. Quando o modelo não publica taxa de cache, usamos 25% da
 * entrada (padrão da família Gemini/OpenAI).
 */

/** Versão da tabela — bump SEMPRE que um preço mudar. Vai pro banco. */
export const PRICE_VERSION = '2026-12-21-direct-gemini'

export type ModelPrice = {
  /** USD por 1M tokens de entrada "fresca". */
  in: number
  /** USD por 1M tokens de saída. */
  out: number
  /** USD por 1M tokens de entrada servidos do cache. */
  cached?: number
}

export const MODEL_PRICING: Record<string, ModelPrice> = {
  'google/gemini-2.5-pro': { in: 1.25, out: 10.0, cached: 0.3125 },
  'google/gemini-2.5-flash': { in: 0.3, out: 2.5, cached: 0.075 },
  'google/gemini-2.5-flash-lite': { in: 0.1, out: 0.4, cached: 0.025 },
  'google/gemini-3-flash-preview': { in: 0.5, out: 3.0, cached: 0.05 },
  'google/gemini-3.1-flash-lite': { in: 0.25, out: 1.5, cached: 0.025 },
  'google/gemini-3.1-pro-preview': { in: 3.5, out: 14.0, cached: 0.875 },
  // Tarifas oficiais Google Gemini Developer API (ai.google.dev) — dez/2026.
  'google/gemini-3.5-flash-lite': { in: 0.3, out: 2.5, cached: 0.03 },
  'google/gemini-flash-lite-latest': { in: 0.3, out: 2.5, cached: 0.03 },
  'google/gemini-3.5-flash': { in: 0.75, out: 3.75, cached: 0.075 },
  'google/gemini-3.6-flash': { in: 0.75, out: 3.75, cached: 0.075 },
  'google/gemini-3.8-flash': { in: 0.75, out: 3.75, cached: 0.075 },
  'google/gemini-flash-latest': { in: 0.75, out: 3.75, cached: 0.075 },
  'google/gemini-pro-latest': { in: 3.5, out: 14.0, cached: 0.875 },
  'openai/gpt-5-nano': { in: 0.4, out: 1.6, cached: 0.1 },
  'openai/gpt-5.4-nano': { in: 0.14, out: 0.56, cached: 0.035 },
  'openai/gpt-5-mini': { in: 1.5, out: 6.0, cached: 0.375 },
  'openai/gpt-5': { in: 10.0, out: 30.0, cached: 2.5 },
  'openai/gpt-5.2': { in: 12.0, out: 36.0, cached: 3.0 },
  // STT (áudio) — preço em "equivalente de token de texto" (USD/1M tokens).
  'openai/gpt-4o-mini-transcribe': { in: 3.0, out: 10.0 },
  'openai/gpt-4o-transcribe': { in: 6.0, out: 10.0 },
  // Embeddings (busca semântica de subcategorias) — USD/1M tokens de entrada.
  'gemini-embedding-001': { in: 0.15, out: 0 },
  'google/gemini-embedding-001': { in: 0.15, out: 0 },
  'openai/text-embedding-3-small': { in: 0.02, out: 0 },
  'openai/text-embedding-3-large': { in: 0.13, out: 0 },
}

/** Resolve preço aceitando tanto `'google/gemini-*'` quanto `'gemini-*'`. */
export function lookupModelPrice(model: string): ModelPrice | undefined {
  return (
    MODEL_PRICING[model] ??
    MODEL_PRICING[`google/${model}`] ??
    MODEL_PRICING[model.replace(/^google\//i, '')]
  )
}

/** Custo mínimo (USD) quando o modelo é conhecido mas a resposta não trouxe
 *  `usage` (típico de STT). Evita registrar US$ 0 numa chamada que existiu. */
export const FALLBACK_MIN_USD: Record<string, number> = {
  'openai/gpt-4o-mini-transcribe': 0.009,
  'openai/gpt-4o-transcribe': 0.024,
}

/** Taxa USD/minuto usada quando o STT omite `usage`, garantindo cobrança
 *  proporcional à duração real (áudio de 4 min pesa muito mais que 30 s). */
export const STT_USD_PER_MINUTE: Record<string, { perMin: number; minUsd: number }> = {
  'openai/gpt-4o-mini-transcribe': { perMin: 0.003, minUsd: 0.003 },
  'openai/gpt-4o-transcribe': { perMin: 0.006, minUsd: 0.006 },
}

export function sttDurationFallbackUsd(model: string, durationSeconds: number | null | undefined): number | null {
  const rate = STT_USD_PER_MINUTE[model]
  if (!rate) return null
  const secs = Number(durationSeconds)
  if (!Number.isFinite(secs) || secs <= 0) return null
  return Number(Math.max(rate.minUsd, (secs / 60) * rate.perMin).toFixed(6))
}

/** Taxa de cache assumida quando o modelo não declara uma. */
const DEFAULT_CACHE_RATIO = 0.25

export function cachedRate(p: ModelPrice): number {
  return p.cached ?? p.in * DEFAULT_CACHE_RATIO
}

/**
 * Custo real da chamada. `tokensInCached` é subtraído da entrada fresca e
 * cobrado na taxa de cache. Retorna `null` quando o modelo é desconhecido —
 * o chamador decide se aplica fallback.
 */
export function priceUsd(
  model: string,
  tokensIn: number,
  tokensOut: number,
  tokensInCached = 0,
): number | null {
  const p = lookupModelPrice(model)
  if (!p) return null
  const cached = Math.max(0, Math.min(tokensInCached || 0, tokensIn || 0))
  const fresh = Math.max(0, (tokensIn || 0) - cached)
  return (fresh * p.in + cached * cachedRate(p) + (tokensOut || 0) * p.out) / 1_000_000
}

/** Compat com o caminho V2 (`ai-guard`): agora separa entrada de saída em vez
 *  de aplicar uma taxa única sobre a soma. */
export function estimateCostUsd(
  model: string,
  tokensIn = 0,
  tokensOut = 0,
  tokensInCached = 0,
): number {
  const exact = priceUsd(model, tokensIn, tokensOut, tokensInCached)
  if (exact != null) return Number(exact.toFixed(6))
  const fallback = FALLBACK_MIN_USD[model]
  if (fallback != null) return fallback
  // Modelo desconhecido: taxa conservadora única (US$ 1/1M) só pra não zerar.
  return Number((((tokensIn + tokensOut) / 1_000_000) * 1.0).toFixed(6))
}

/** Extrai tokens de uma resposta OpenAI/Lovable Gateway, incluindo cache e
 *  raciocínio — campos que o medidor antigo descartava. */
export function extractUsage(data: any): {
  tokens_in: number
  tokens_out: number
  tokens_in_cached: number
  tokens_reasoning: number
} {
  const usage = data?.usage ?? data?.choices?.[0]?.usage ?? {}
  const tokens_in = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0
  const tokens_out = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0
  const tokens_in_cached = Number(
    usage.prompt_tokens_details?.cached_tokens
      ?? usage.input_tokens_details?.cached_tokens
      ?? usage.cached_tokens
      ?? 0,
  ) || 0
  const tokens_reasoning = Number(
    usage.completion_tokens_details?.reasoning_tokens
      ?? usage.output_tokens_details?.reasoning_tokens
      ?? 0,
  ) || 0
  return { tokens_in, tokens_out, tokens_in_cached, tokens_reasoning }
}

/** Lê o identificador de execução que o gateway devolve — é ele que permite
 *  cruzar "o que o app achou que gastou" com "o que o gateway registrou". */
export function readGatewayRunId(res: { headers?: { get?: (k: string) => string | null } } | null | undefined): string | null {
  try {
    return res?.headers?.get?.('x-goog-request-id')
      ?? res?.headers?.get?.('x-request-id')
      ?? res?.headers?.get?.('X-Lovable-AIG-Run-ID')
      ?? res?.headers?.get?.('x-lovable-aig-run-id')
      ?? null
  } catch {
    return null
  }
}
