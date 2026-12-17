/**
 * Resolução de categoria livre → slug + display da org.
 * Usado por `interaction.ts` (executeBudget) e potencialmente por edit.
 */

import { getOrgCategories } from '../../../../_shared/categories.ts'

export async function resolveCategoryToOrgSlug(
  supabase: any,
  organization_id: string,
  raw: string,
): Promise<{ slug: string; display: string } | null> {
  if (!raw) return null
  try {
    const orgCats = await getOrgCategories(supabase, organization_id)
    const all = [...orgCats.expenseCategories, ...orgCats.incomeCategories]
    const lower = raw.toLowerCase().trim()
    const exact = all.find(c => c.slug === lower || c.nome.toLowerCase() === lower)
    if (exact) return { slug: exact.slug, display: exact.nome }
    const partial = all.find(c => c.slug.includes(lower) || c.nome.toLowerCase().includes(lower))
    if (partial) return { slug: partial.slug, display: partial.nome }
  } catch (_e) { /* fallthrough */ }
  return { slug: raw.toLowerCase(), display: raw.charAt(0).toUpperCase() + raw.slice(1) }
}
