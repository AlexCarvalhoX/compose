/**
 * subcategoryAIClassifier — Fix 43.10 (Invariante 11)
 *
 * Quando classification_rules + token-match falham em resolver a subcategoria
 * dentro de uma categoria já confirmada (ex.: "RV SPORT" em Lazer sem nenhuma
 * sub que case), pergunta à IA Gemini Flash:
 *   - Existe sub na lista da org que cabe? → retorna ela (is_new=false).
 *   - Nenhuma cabe? → sugere uma sub NOVA de 1-2 palavras (is_new=true).
 *
 * Cache LRU em memória elimina chamadas repetidas.
 * Custo: ~50 in + 30 out ≈ 1 crédito (debitado pelo caller).
 */

import { fetchAiChat, getAiApiKey } from '../aiProvider.ts'

const MODEL = 'google/gemini-3-flash-preview'

const CACHE_MAX = 50
const CACHE_TTL_MS = 60 * 60 * 1000
type CacheEntry = { value: SubAIResult | null; expiresAt: number }
const cache = new Map<string, CacheEntry>()

function cacheGet(key: string): SubAIResult | null | undefined {
  const e = cache.get(key)
  if (!e) return undefined
  if (e.expiresAt < Date.now()) { cache.delete(key); return undefined }
  cache.delete(key); cache.set(key, e); return e.value
}
function cacheSet(key: string, value: SubAIResult | null) {
  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next().value
    if (first) cache.delete(first)
  }
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS })
}

export interface SubAIResult {
  subcategory_name: string
  is_new: boolean
  confidence: number
  reason?: string
}

/**
 * Classifica uma descrição numa subcategoria existente da categoria, OU sugere
 * uma sub NOVA quando nada existente cabe. Retorna null se confidence < 0.7.
 */
export async function classifySubcategoryWithAI(
  description: string,
  categoryName: string,
  existingSubs: string[],
  organizationId: string,
  telemetry?: { supabase?: any; phone?: string | null; trace_id?: string | null },
): Promise<SubAIResult | null> {
  const desc = (description || '').trim()
  const cat = (categoryName || '').trim()
  if (!desc || !cat || desc.length < 2 || desc.length > 120) return null

  const cacheKey = `${organizationId}::${cat.toLowerCase()}::${desc.toLowerCase()}`
  const cached = cacheGet(cacheKey)
  if (cached !== undefined) return cached

  const apiKey = getAiApiKey()
  if (!apiKey) {
    console.warn('[subcategoryAIClassifier] GEMINI_API_KEY missing — skipping')
    return null
  }

  const subList = (existingSubs || []).slice(0, 30).filter(Boolean).join(', ') || '(nenhuma cadastrada)'

  const systemPrompt =
    'Você classifica descrições de gastos em SUBCATEGORIAS dentro de uma categoria pai. ' +
    'Regras: (1) Se uma das subs existentes cabe, retorne-a com is_new=false. ' +
    '(2) Se NENHUMA cabe, sugira UMA sub nova de 1-2 palavras genéricas e reusáveis ' +
    '(ex.: "Esportes", "Petshop", "Ferramentas", "Streaming"). NÃO use marcas nem ' +
    'nomes de estabelecimentos. (3) confidence ≤ 0.6 se estiver em dúvida.'

  const userPrompt = [
    `Descrição: "${desc}"`,
    `Categoria pai: ${cat}`,
    `Subcategorias existentes nessa categoria: ${subList}`,
    '',
    'Em qual subcategoria isso encaixa? Use uma da lista (is_new=false) ou sugira uma nova genérica (is_new=true).',
  ].join('\n')

  const tools = [{
    type: 'function',
    function: {
      name: 'classify_subcategory',
      description: 'Devolve a subcategoria escolhida (existente) ou uma sugestão nova.',
      parameters: {
        type: 'object',
        properties: {
          subcategory_name: { type: 'string', description: 'Nome da subcategoria (existente exata, ou sugestão de 1-2 palavras).' },
          is_new: { type: 'boolean', description: 'true se for sub nova; false se já existe na lista.' },
          confidence: { type: 'number', description: '0..1' },
          reason: { type: 'string', description: 'Justificativa curta (≤ 60 chars).' },
        },
        required: ['subcategory_name', 'is_new', 'confidence'],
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
      tool_choice: { type: 'function', function: { name: 'classify_subcategory' } },
    }, { apiKey, signal: controller.signal })
    clearTimeout(timeout)

    if (!resp.ok) {
      console.warn('[subcategoryAIClassifier] gateway error:', resp.status)
      return null
    }

    const data = await resp.json()
    // Fix 56.27 PR1.2 — instrumenta custo (logs [ai_cost] + ai_cost_daily).
    try {
      const { meterAiCost } = await import('../aiCostMeter.ts')
      meterAiCost({
        stage: 'subcategory_classifier',
        model: MODEL,
        data,
        supabase: telemetry?.supabase,
        organization_id: organizationId,
        phone: telemetry?.phone ?? null,
        trace_id: telemetry?.trace_id ?? null,
        operation: 'subcategory_classify',
      })
    } catch (_e) { /* noop */ }
    const argsRaw = data?.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments
    if (!argsRaw) { cacheSet(cacheKey, null); return null }

    let args: any
    try { args = typeof argsRaw === 'string' ? JSON.parse(argsRaw) : argsRaw } catch { return null }

    const subName = String(args?.subcategory_name || '').trim()
    const isNew = Boolean(args?.is_new)
    const confidence = Number(args?.confidence || 0)
    if (!subName || confidence < 0.7) { cacheSet(cacheKey, null); return null }
    if (subName.length < 2 || subName.length > 32) { cacheSet(cacheKey, null); return null }

    // Sanity: se is_new=false, sub tem que estar na lista (case-insensitive).
    if (!isNew) {
      const exists = (existingSubs || []).some((s) => s.toLowerCase() === subName.toLowerCase())
      if (!exists) {
        console.warn('[subcategoryAIClassifier] hallucinated existing sub:', subName)
        cacheSet(cacheKey, null)
        return null
      }
    }

    const result: SubAIResult = {
      subcategory_name: subName,
      is_new: isNew,
      confidence,
      reason: String(args?.reason || '').slice(0, 60),
    }
    cacheSet(cacheKey, result)
    console.log('[subcategoryAIClassifier] hit:', desc, '→', subName, isNew ? '(NEW)' : '(existing)', `conf=${confidence}`)
    return result
  } catch (e) {
    console.warn('[subcategoryAIClassifier] exception:', (e as Error).message)
    return null
  }
}
