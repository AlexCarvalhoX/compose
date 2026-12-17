import type { OrgCategoriesPayload, OrgCategory, OrgSubcategory } from './categories.ts'

type Direction = 'expense' | 'income'

function normalizeLabel(value: string | null | undefined) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function findCategoryMatch(label: string | null | undefined, categories: OrgCategory[]) {
  const target = normalizeLabel(label)
  if (!target) return null
  const exact = categories.find((category) => {
    const nome = normalizeLabel(category.nome)
    const slug = normalizeLabel(category.slug)
    return nome === target || slug === target
  })
  if (exact) return exact

  return categories.find((category) => {
    const nome = normalizeLabel(category.nome)
    const slug = normalizeLabel(category.slug)
    return nome.includes(target) || target.includes(nome) || slug.includes(target) || target.includes(slug)
  }) ?? null
}

function findSubcategoryMatch(label: string | null | undefined, subcategories: OrgSubcategory[]) {
  const target = normalizeLabel(label)
  if (!target) return null
  const exact = subcategories.find((subcategory) => {
    const nome = normalizeLabel(subcategory.nome)
    const slug = normalizeLabel(subcategory.slug)
    return nome === target || slug === target
  })
  if (exact) return exact

  return subcategories.find((subcategory) => {
    const nome = normalizeLabel(subcategory.nome)
    const slug = normalizeLabel(subcategory.slug)
    return nome.includes(target) || target.includes(nome) || slug.includes(target) || target.includes(slug)
  }) ?? null
}

export function normalizeToOrgSlug(
  catLabel: string | null | undefined,
  subLabel: string | null | undefined,
  orgCats: OrgCategoriesPayload,
  direction: Direction,
): {
  categoria: string | null
  subcategoria: string | null
  matched: boolean
  usedFallback: boolean
  categoryMatched: boolean
  subcategoryMatched: boolean
  categoryDisplayName: string | null
  subcategoryDisplayName: string | null
} {
  const pool = direction === 'expense' ? orgCats.expenseCategories : orgCats.incomeCategories
  if (!catLabel) {
    return {
      categoria: null,
      subcategoria: null,
      matched: false,
      usedFallback: false,
      categoryMatched: false,
      subcategoryMatched: false,
      categoryDisplayName: null,
      subcategoryDisplayName: null,
    }
  }

  const matchedCat = findCategoryMatch(catLabel, pool)
  if (!matchedCat) {
    const fallback = findCategoryMatch('outros', pool) ?? pool[0] ?? null
    return {
      categoria: fallback?.slug ?? null,
      subcategoria: null,
      matched: false,
      usedFallback: !!fallback,
      categoryMatched: false,
      subcategoryMatched: false,
      categoryDisplayName: fallback?.nome ?? null,
      subcategoryDisplayName: null,
    }
  }

  const subList = orgCats.subcategoriesByCategory[matchedCat.slug] || []
  let matchedSub = findSubcategoryMatch(subLabel, subList)
  const categoryMatched = true
  const subcategoryMatched = !subLabel || !!matchedSub

  return {
    categoria: matchedCat.slug,
    subcategoria: matchedSub?.slug ?? null,
    matched: categoryMatched && subcategoryMatched,
    usedFallback: false,
    categoryMatched,
    subcategoryMatched,
    categoryDisplayName: matchedCat.nome,
    subcategoryDisplayName: matchedSub?.nome ?? null,
  }
}