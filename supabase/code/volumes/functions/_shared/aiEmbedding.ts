// Wrapper para gerar embeddings via Google Gemini API (OpenAI-compatible).
//
// Modelo: gemini-embedding-001 (truncado via MRL para 1536 dims + normalizado L2),
// compatível com a coluna `subcategoria_embeddings.embedding vector(1536)`.
//
// Uso:
//   const vec = await embedText("30 gasolina")
//   // → number[] normalizado de 1536 dimensões, ou null em caso de falha
//
// O caller decide o que fazer com null (fallback silencioso). Nunca lança.

import { meterAiCost } from './aiCostMeter.ts'
import {
  AI_EMBEDDINGS_URL,
  buildAiHeaders,
  getAiApiKey,
  normalizeGeminiModel,
} from './aiProvider.ts'

const DEFAULT_MODEL = 'gemini-embedding-001'
const DEFAULT_DIMS = 1536
const TIMEOUT_MS = 8000

export interface EmbedOptions {
  model?: string
  dimensions?: number
  timeoutMs?: number
  /** Quando true, loga warn em falha. Default true. */
  logErrors?: boolean
  /** Telemetria de custo (fecha o gasto órfão de embeddings). */
  supabase?: any
  organization_id?: string | null
  trace_id?: string | null
}

/** Normaliza vetor L2 para garantir cosine similarity precisa em dimensões MRL truncadas (< 3072). */
export function l2Normalize(vec: number[]): number[] {
  let normSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]
    normSq += v * v
  }
  if (normSq === 0) return vec
  const inv = 1 / Math.sqrt(normSq)
  const out = new Array<number>(vec.length)
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] * inv
  }
  return out
}

export async function embedBatch(
  texts: string[],
  opts: EmbedOptions = {},
): Promise<(number[] | null)[]> {
  const apiKey = getAiApiKey()
  if (!apiKey) {
    if (opts.logErrors !== false) {
      console.warn('[aiEmbedding] GEMINI_API_KEY missing')
    }
    return texts.map(() => null)
  }

  const cleaned = texts.map((t) => (t ?? '').trim())
  const nonEmptyIndices: number[] = []
  const inputs: string[] = []
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i]) {
      nonEmptyIndices.push(i)
      inputs.push(cleaned[i])
    }
  }
  if (inputs.length === 0) return texts.map(() => null)

  const model = normalizeGeminiModel(opts.model ?? DEFAULT_MODEL)
  const dimensions = opts.dimensions ?? DEFAULT_DIMS
  const body: Record<string, unknown> = {
    model,
    input: inputs.length === 1 ? inputs[0] : inputs,
    dimensions,
  }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? TIMEOUT_MS)
  try {
    const res = await fetch(AI_EMBEDDINGS_URL, {
      method: 'POST',
      headers: buildAiHeaders(apiKey),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    clearTimeout(timer)

    if (!res.ok) {
      if (opts.logErrors !== false) {
        const txt = await res.text().catch(() => '')
        console.warn('[aiEmbedding] non-200', res.status, txt.slice(0, 200))
      }
      return texts.map(() => null)
    }

    const json = await res.json()
    meterAiCost({
      stage: 'embedding',
      operation: 'embedding',
      model,
      data: json,
      supabase: opts.supabase,
      organization_id: opts.organization_id ?? null,
      trace_id: opts.trace_id ?? null,
    })

    const out: (number[] | null)[] = texts.map(() => null)
    const rows = Array.isArray(json?.data) ? json.data : []
    for (let j = 0; j < nonEmptyIndices.length; j++) {
      const entry = rows.find((r: any) => r?.index === j) ?? rows[j]
      const vec = entry?.embedding
      if (Array.isArray(vec) && vec.length > 0) {
        out[nonEmptyIndices[j]] = l2Normalize(vec as number[])
      }
    }
    return out
  } catch (e) {
    clearTimeout(timer)
    if (opts.logErrors !== false) {
      console.warn('[aiEmbedding] failed:', (e as Error).message)
    }
    return texts.map(() => null)
  }
}

export async function embedText(
  text: string,
  opts: EmbedOptions = {},
): Promise<number[] | null> {
  const [vec] = await embedBatch([text], opts)
  return vec ?? null
}

/**
 * Constrói o texto fonte canônico pra embedding de uma subcategoria.
 * Concatena: nome da subcategoria + categoria pai + (opcional) sinônimos.
 * Mantém em PT-BR pq o catálogo nativo é PT-BR e o usuário escreve em PT-BR.
 */
export function buildSubcategoryEmbeddingText(input: {
  subcategoria_nome: string
  categoria_nome: string
  synonyms?: string[]
}): string {
  const parts: string[] = []
  parts.push(input.subcategoria_nome)
  parts.push(`categoria: ${input.categoria_nome}`)
  if (input.synonyms && input.synonyms.length > 0) {
    parts.push(`sinônimos: ${input.synonyms.join(', ')}`)
  }
  return parts.join(' | ')
}
