/**
 * flipReclassify — reclassifica categoria/subcategoria a partir da DESCRIÇÃO
 * quando o usuário faz flip de tipo (despesa ⇄ receita).
 *
 * Fix 62 — Antes disso, `entryTypeFlip` só chamava `normalizeToOrgSlug` no
 * slug antigo. Se o registro original já estava em `outros/geral` (fallback),
 * o flip preservava esse fallback no direction novo, ignorando totalmente
 * a descrição do usuário (ex.: "1000 mãe" → despesa fallback outros/geral
 * → flip pra receita → continuava outros/geral em vez de virar
 * `Recebimento Familiar` ou similar).
 *
 * Estratégia: espelhar as camadas 1→3 do `executeIncome`/`executeExpense`
 * (rule → synonym/fuzzy → AI classifier) já validadas em produção. Se todas
 * falharem, devolve `null` e o caller mantém o comportamento atual (remap
 * do slug antigo via `normalizeToOrgSlug`).
 *
 * Nunca lança — em qualquer erro/timeout devolve `null` e o flip segue.
 */

import { getOrgCategories } from '../categories.ts'
import { normalizeToOrgSlug } from '../categoryNormalization.ts'
import { lookupClassificationRule } from '../classificationLookup.ts'
import { findClosestCategoryOrSubcategory } from '../categoryFuzzyMatch.ts'
import { classifyCategoryWithAI } from '../categoryAIClassifier.ts'

export interface FlipReclassifyResult {
  categorySlug: string
  subcategorySlug: string | null
  categoryDisplay: string | null
  subcategoryDisplay: string | null
  source: 'rule' | 'synonym_fuzzy' | 'ai_classifier'
  confidence: number
}

export async function reclassifyOnFlip(args: {
  supabase: any
  organization_id: string
  description: string | null | undefined
  direction: 'expense' | 'income'
  /** PR-C4 — propagação de custo pra ai_call_log/units_debit_log. */
  trace_id?: string | null
  phone?: string | null
}): Promise<FlipReclassifyResult | null> {
  const { supabase, organization_id, direction } = args
  const description = (args.description ?? '').trim()
  if (!description) return null

  // Camada 1 — regra de classificação explícita do usuário (mesma tabela usada pra WA normal)
  try {
    const tipo = direction === 'income' ? 'receber' : 'pagar'
    const rule = await lookupClassificationRule(supabase, organization_id, description, tipo as any)
    if (rule && rule.categoria) {
      const norm = await normalizeWithCatalog(supabase, organization_id, rule.categoria, rule.subcategoria ?? null, direction)
      if (norm && !isGenericFallback(norm.categorySlug, norm.subcategorySlug)) {
        return { ...norm, source: 'rule', confidence: 0.95 }
      }
    }
  } catch (e) {
    console.warn('[flip_reclassify] rule_lookup_failed', (e as Error).message)
  }

  // Carrega catálogo do direction novo uma vez (compartilhado pelas Camadas 2 e 3)
  let orgCats: Awaited<ReturnType<typeof getOrgCategories>> | null = null
  try {
    orgCats = await getOrgCategories(supabase, organization_id)
  } catch (e) {
    console.warn('[flip_reclassify] getOrgCategories_failed', (e as Error).message)
    return null
  }
  if (!orgCats) return null

  const cats = direction === 'income' ? orgCats.incomeCategories : orgCats.expenseCategories
  const catsLite = cats.map((c) => ({ nome: c.nome, slug: c.slug }))
  const subsLite = Object.values(orgCats.subcategoriesByCategory)
    .flat()
    .filter((s: any) => {
      // Mantém apenas subs cuja categoria pai pertence ao direction certo.
      return catsLite.some((c) => c.slug === s.categoria)
    })
    .map((s: any) => ({ nome: s.nome, categoria: s.categoria, slug: s.slug }))

  // Camada 2 — synonym / fuzzy match (threshold 0.85 igual reception.ts)
  try {
    const m = findClosestCategoryOrSubcategory(description, catsLite, subsLite)
    if (m.via !== 'none' && m.score >= 0.85 && m.matched_category_slug) {
      const norm = await normalizeWithCatalog(
        supabase,
        organization_id,
        m.matched_category_slug,
        m.matched_subcategory_name ?? null,
        direction,
      )
      if (norm && !isGenericFallback(norm.categorySlug, norm.subcategorySlug)) {
        return { ...norm, source: 'synonym_fuzzy', confidence: m.score }
      }
    }
  } catch (e) {
    console.warn('[flip_reclassify] fuzzy_failed', (e as Error).message)
  }

  // Camada 3 — AI classifier (threshold 0.7 igual reception.ts)
  try {
    const aiResult = await classifyCategoryWithAI(description, organization_id, catsLite, subsLite, { supabase, phone: args.phone ?? null, trace_id: args.trace_id ?? null })
    if (aiResult && aiResult.confidence >= 0.7) {
      const matchedCat = catsLite.find((c) => c.nome.toLowerCase() === aiResult.category_name.toLowerCase())
      if (matchedCat) {
        const norm = await normalizeWithCatalog(
          supabase,
          organization_id,
          matchedCat.slug,
          aiResult.subcategory_name ?? null,
          direction,
        )
        if (norm && !isGenericFallback(norm.categorySlug, norm.subcategorySlug)) {
          return { ...norm, source: 'ai_classifier', confidence: aiResult.confidence }
        }
      }
    }
  } catch (e) {
    console.warn('[flip_reclassify] ai_classifier_failed', (e as Error).message)
  }

  return null
}

async function normalizeWithCatalog(
  supabase: any,
  organization_id: string,
  category: string | null,
  subcategory: string | null,
  direction: 'expense' | 'income',
): Promise<{ categorySlug: string; subcategorySlug: string | null; categoryDisplay: string | null; subcategoryDisplay: string | null } | null> {
  try {
    const orgCats = await getOrgCategories(supabase, organization_id)
    const norm = normalizeToOrgSlug(category, subcategory, orgCats, direction)
    if (!norm.categoria) return null
    return {
      categorySlug: norm.categoria,
      subcategorySlug: norm.subcategoria ?? null,
      categoryDisplay: norm.categoryDisplayName ?? null,
      subcategoryDisplay: norm.subcategoryDisplayName ?? null,
    }
  } catch {
    return null
  }
}

/**
 * Considera "fallback genérico" quando cai em outros/geral — nesse caso é
 * melhor devolver null e deixar o remap antigo tentar (que pode ter preservado
 * uma categoria específica original).
 */
function isGenericFallback(catSlug: string | null, subSlug: string | null): boolean {
  const c = (catSlug ?? '').toLowerCase()
  const s = (subSlug ?? '').toLowerCase()
  return c === 'outros' && (s === '' || s === 'geral' || s === null)
}
