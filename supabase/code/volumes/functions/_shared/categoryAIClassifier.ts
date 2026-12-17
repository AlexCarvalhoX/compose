/**
 * categoryAIClassifier — Fix 43.5
 *
 * Fallback semântico via Lovable AI Gateway (Gemini Flash) quando fuzzy
 * + sinônimos NÃO casam um termo do usuário com nenhuma categoria/subcategoria
 * da org.
 *
 * Casos âncora:
 *   - "bike" → Lazer (sub: Esportes)
 *   - "academia" → Saúde (sub: Atividade Física)
 *   - "cabeleireiro" → Pessoal (sub: Beleza)
 *
 * Custo: ~50 tokens in + 30 out = ~1 crédito por chamada (debitado pelo
 * caller via increment_usage). Cache LRU em memória elimina chamadas
 * repetidas dentro do mesmo runtime.
 */

import { fetchAiChat, getAiApiKey } from './aiProvider.ts'

const MODEL = 'google/gemini-3-flash-preview'

// Cache LRU simples (em memória do edge worker)
const CACHE_MAX = 50
const CACHE_TTL_MS = 60 * 60 * 1000 // 1h
type CacheEntry = { value: AIClassificationResult | null; expiresAt: number }
const cache = new Map<string, CacheEntry>()

function cacheGet(key: string): AIClassificationResult | null | undefined {
  const e = cache.get(key)
  if (!e) return undefined
  if (e.expiresAt < Date.now()) {
    cache.delete(key)
    return undefined
  }
  // bump LRU
  cache.delete(key)
  cache.set(key, e)
  return e.value
}

function cacheSet(key: string, value: AIClassificationResult | null) {
  if (cache.size >= CACHE_MAX) {
    const firstKey = cache.keys().next().value
    if (firstKey) cache.delete(firstKey)
  }
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS })
}

export interface CategoryLite {
  nome: string
  slug?: string
}

export interface SubcategoryLite {
  nome: string
  categoria: string  // nome da categoria-pai
}

export interface AIClassificationResult {
  category_name: string
  subcategory_name: string | null
  confidence: number   // 0..1
  reason?: string
}

/**
 * Classifica um termo do usuário em uma categoria/subcategoria existente.
 * Retorna `null` se a IA não tiver confiança ≥ 0.6 OU se houver erro.
 */
export async function classifyCategoryWithAI(
  term: string,
  organizationId: string,
  categories: CategoryLite[],
  subcategories: SubcategoryLite[],
  telemetry?: { supabase?: any; phone?: string | null; trace_id?: string | null },
): Promise<AIClassificationResult | null> {
  const cleanTerm = (term || '').trim()
  if (!cleanTerm || cleanTerm.length < 2 || cleanTerm.length > 60) return null
  if (!categories || categories.length === 0) return null

  const cacheKey = `${organizationId}::${cleanTerm.toLowerCase()}`
  const cached = cacheGet(cacheKey)
  if (cached !== undefined) return cached

  const apiKey = getAiApiKey()
  if (!apiKey) {
    console.warn('[categoryAIClassifier] GEMINI_API_KEY missing — skipping')
    return null
  }

  // Constrói lista compacta de categorias e subcategorias (limita pra economizar tokens)
  const catList = categories.slice(0, 30).map((c) => c.nome).filter(Boolean).join(', ')
  const subByCat = new Map<string, string[]>()
  for (const s of subcategories.slice(0, 80)) {
    const arr = subByCat.get(s.categoria) || []
    arr.push(s.nome)
    subByCat.set(s.categoria, arr)
  }
  const subList = Array.from(subByCat.entries())
    .map(([cat, subs]) => `${cat} › ${subs.slice(0, 6).join(', ')}`)
    .slice(0, 20)
    .join('\n')

  const systemPrompt =
    'Você classifica termos curtos em categorias financeiras existentes. Retorne SEMPRE via tool call. ' +
    'Se o termo não encaixar em nenhuma categoria com confiança razoável, devolva confidence ≤ 0.5.'

  const userPrompt = [
    `Termo: "${cleanTerm}"`,
    '',
    `Categorias disponíveis: ${catList}`,
    '',
    `Subcategorias conhecidas:`,
    subList,
    '',
    'Em qual categoria isso encaixa melhor? Se houver subcategoria adequada, indique também. Use SOMENTE nomes que aparecem na lista acima.',
  ].join('\n')

  const tools = [{
    type: 'function',
    function: {
      name: 'classify_category',
      description: 'Retorna a categoria (e opcionalmente subcategoria) que melhor representa o termo.',
      parameters: {
        type: 'object',
        properties: {
          category_name: {
            type: 'string',
            description: 'Nome EXATO da categoria-pai (deve estar na lista). Use string vazia se nada encaixar.',
          },
          subcategory_name: {
            type: 'string',
            description: 'Nome EXATO da subcategoria, se aplicável. String vazia se não houver.',
          },
          confidence: {
            type: 'number',
            description: 'Confiança da classificação entre 0 e 1.',
          },
          reason: {
            type: 'string',
            description: 'Justificativa curta (≤ 60 chars).',
          },
        },
        required: ['category_name', 'confidence'],
        additionalProperties: false,
      },
    },
  }]

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8000)

    const resp = await fetchAiChat({
      model: MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      tools,
      tool_choice: { type: 'function', function: { name: 'classify_category' } },
    }, { apiKey, signal: controller.signal })
    clearTimeout(timeout)

    if (!resp.ok) {
      console.warn('[categoryAIClassifier] gateway error:', resp.status)
      return null
    }

    const data = await resp.json()
    // Fix 56.27 PR1.2 — instrumenta custo (logs [ai_cost] + ai_cost_daily).
    try {
      const { meterAiCost } = await import('./aiCostMeter.ts')
      meterAiCost({
        stage: 'category_classifier',
        model: MODEL,
        data,
        supabase: telemetry?.supabase,
        organization_id: organizationId,
        phone: telemetry?.phone ?? null,
        trace_id: telemetry?.trace_id ?? null,
        operation: 'category_classify',
      })
    } catch (_e) { /* noop */ }
    const toolCall = data?.choices?.[0]?.message?.tool_calls?.[0]
    const argsRaw = toolCall?.function?.arguments
    if (!argsRaw) {
      cacheSet(cacheKey, null)
      return null
    }

    let args: any
    try { args = typeof argsRaw === 'string' ? JSON.parse(argsRaw) : argsRaw } catch { return null }

    const categoryName = String(args?.category_name || '').trim()
    const subcategoryName = String(args?.subcategory_name || '').trim()
    const confidence = Number(args?.confidence || 0)

    if (!categoryName || confidence < 0.6) {
      cacheSet(cacheKey, null)
      return null
    }

    // Sanity check: a categoria devolvida tem que existir mesmo
    const catExists = categories.some((c) => c.nome.toLowerCase() === categoryName.toLowerCase())
    if (!catExists) {
      console.warn('[categoryAIClassifier] AI hallucinated category:', categoryName)
      cacheSet(cacheKey, null)
      return null
    }

    // Sanity check: se subcategoria devolvida, tem que existir e pertencer à categoria
    let validSub: string | null = null
    if (subcategoryName) {
      const subMatch = subcategories.find(
        (s) => s.nome.toLowerCase() === subcategoryName.toLowerCase()
          && s.categoria.toLowerCase() === categoryName.toLowerCase(),
      )
      validSub = subMatch ? subMatch.nome : null
    }

    const result: AIClassificationResult = {
      category_name: categories.find((c) => c.nome.toLowerCase() === categoryName.toLowerCase())!.nome,
      subcategory_name: validSub,
      confidence,
      reason: String(args?.reason || '').slice(0, 60),
    }

    cacheSet(cacheKey, result)
    console.log('[categoryAIClassifier] hit:', cleanTerm, '→', result.category_name, validSub ? `(${validSub})` : '', `conf=${confidence}`)
    return result
  } catch (e) {
    console.warn('[categoryAIClassifier] exception:', (e as Error).message)
    return null
  }
}
