/**
 * Helpers de matching fuzzy de categorias — usados em executeQuery (interaction)
 * e potencialmente em executeAction (edit) para auto-resolver categorias livres.
 */

export const stripAccents = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')

export const norm = (s: string) =>
  stripAccents(String(s || '').toLowerCase().trim())

/** Sinônimos populares → canonical (compare contra category names normalizados). */
export const CATEGORY_SYNONYMS: Record<string, string[]> = {
  alimentacao: ['comida', 'comidas', 'alimento', 'alimentos', 'rango', 'janta', 'almoco', 'cafe', 'food'],
  restaurante: ['restaurantes', 'rango', 'ifood', 'delivery'],
  mercado: ['supermercado', 'feira', 'compras de mes'],
  transporte: ['uber', '99', 'taxi', 'gasolina', 'combustivel', 'onibus', 'metro', 'transporte publico'],
  saude: ['saude', 'remedio', 'remedios', 'farmacia', 'medico', 'plano de saude'],
  lazer: ['diversao', 'cinema', 'show', 'festa', 'bar', 'balada', 'rolê', 'role'],
  educacao: ['curso', 'cursos', 'faculdade', 'escola', 'livro', 'livros'],
  moradia: ['casa', 'aluguel', 'condominio', 'agua', 'luz', 'energia', 'internet'],
  assinaturas: ['netflix', 'spotify', 'streaming', 'assinatura'],
  pets: ['pet', 'cachorro', 'gato', 'racao'],
  compras: ['roupa', 'roupas', 'sapato', 'sapatos', 'eletronico', 'eletronicos'],
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
  for (let i = 0; i <= a.length; i++) dp[i][0] = i
  for (let j = 0; j <= b.length; j++) dp[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  return dp[a.length][b.length]
}

export interface FuzzyCandidate {
  category: string
  score: number
  reason: 'exact' | 'substring' | 'synonym' | 'levenshtein'
}

export function findCategoryCandidates(target: string, available: string[]): FuzzyCandidate[] {
  const t = norm(target)
  if (!t) return []
  const out: FuzzyCandidate[] = []

  for (const cat of available) {
    const c = norm(cat)
    if (c === t) {
      out.push({ category: cat, score: 100, reason: 'exact' })
      continue
    }
    if (c.includes(t) || t.includes(c)) {
      out.push({ category: cat, score: 80, reason: 'substring' })
      continue
    }
    for (const [canonical, syns] of Object.entries(CATEGORY_SYNONYMS)) {
      if (syns.includes(t) && c.includes(canonical)) {
        out.push({ category: cat, score: 70, reason: 'synonym' })
      }
    }
    const dist = levenshtein(c, t)
    const maxLen = Math.max(c.length, t.length)
    if (dist > 0 && dist <= 2 && maxLen >= 4) {
      out.push({ category: cat, score: 60 - dist * 5, reason: 'levenshtein' })
    }
  }

  const map = new Map<string, FuzzyCandidate>()
  for (const c of out) {
    const cur = map.get(c.category)
    if (!cur || c.score > cur.score) map.set(c.category, c)
  }
  return Array.from(map.values()).sort((a, b) => b.score - a.score)
}
