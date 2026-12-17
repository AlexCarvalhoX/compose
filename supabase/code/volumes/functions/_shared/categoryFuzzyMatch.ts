/**
 * Fuzzy match de categorias para o pipeline NLP-first.
 *
 * Quando a IA devolve `new_category: "gastos gerais"` ou `"casa"` e essa
 * categoria não existe no org do usuário, este helper:
 *   1) tenta um sinônimo PT-BR conhecido ("casa" → "moradia");
 *   2) calcula Levenshtein normalizado contra os nomes do org;
 *   3) devolve a melhor sugestão + score (0..1) pra UX decidir.
 *
 * Filosofia: NUNCA aceita silenciosamente uma categoria desconhecida.
 * O caller (execute.ts) usa este resultado pra:
 *   - aplicar direto se score ≥ 0.85 (muito alto);
 *   - perguntar ao usuário se 0.55 ≤ score < 0.85 ("achei similar X, ok?");
 *   - oferecer criar nova se score < 0.55.
 */

import { flagNumber } from './flags/registry.ts'

export interface CategoryMatch {
  /** Score normalizado 0..1 (1.0 = match exato). */
  score: number
  /** Nome canônico no org (display label). */
  matched_name: string
  /** Slug correspondente. */
  matched_slug: string
  /** Como chegou nesse match: 'exact' | 'synonym' | 'fuzzy' | 'none'. */
  via: 'exact' | 'synonym' | 'fuzzy' | 'none'
}

/**
 * Sinônimos PT-BR coloquiais → slug nativo.
 * Cobertura: vocabulário de WhatsApp brasileiro real.
 * Mantenha valores em SLUG (lowercase, sem acento, sem espaço).
 */
const SYNONYM_MAP: Record<string, string> = {
  // Moradia
  'casa': 'moradia',
  'aluguel': 'moradia',
  'condominio': 'moradia',
  'condomínio': 'moradia',
  'iptu': 'moradia',
  'luz': 'moradia',
  'agua': 'moradia',
  'água': 'moradia',
  'gas': 'moradia',
  'gás': 'moradia',
  'energia': 'moradia',
  'internet': 'moradia',
  // Alimentação
  'comida': 'alimentacao',
  'mercado': 'alimentacao',
  'supermercado': 'alimentacao',
  'feira': 'alimentacao',
  'hortifruti': 'alimentacao',
  'padaria': 'alimentacao',
  'restaurante': 'alimentacao',
  'lanche': 'alimentacao',
  'ifood': 'alimentacao',
  'delivery': 'alimentacao',
  // Transporte
  'uber': 'transporte',
  'taxi': 'transporte',
  'táxi': 'transporte',
  '99': 'transporte',
  'gasolina': 'transporte',
  'combustivel': 'transporte',
  'combustível': 'transporte',
  'estacionamento': 'transporte',
  'pedagio': 'transporte',
  'pedágio': 'transporte',
  'onibus': 'transporte',
  'ônibus': 'transporte',
  'metro': 'transporte',
  'metrô': 'transporte',
  // Saúde
  'farmacia': 'saude',
  'farmácia': 'saude',
  'remedio': 'saude',
  'remédio': 'saude',
  'medico': 'saude',
  'médico': 'saude',
  'consulta': 'saude',
  'plano de saude': 'saude',
  // Lazer
  'cinema': 'lazer',
  'show': 'lazer',
  'bar': 'lazer',
  'balada': 'lazer',
  'festa': 'lazer',
  'viagem': 'lazer',
  'hotel': 'lazer',
  'streaming': 'lazer',
  'netflix': 'lazer',
  'spotify': 'lazer',
  // Esporte / atividade física → lazer (cobre "bike", "futebol", "surf", "sport")
  'bike': 'lazer',
  'bicicleta': 'lazer',
  'ciclismo': 'lazer',
  'pedal': 'lazer',
  'pedalada': 'lazer',
  'mtb': 'lazer',
  'speed': 'lazer',
  'sport': 'lazer',
  'sports': 'lazer',
  'esporte': 'lazer',
  'esportes': 'lazer',
  'futebol': 'lazer',
  'surf': 'lazer',
  'corrida': 'lazer',
  'natacao': 'lazer',
  'natação': 'lazer',
  'jogo': 'lazer',
  'jogos': 'lazer',
  'tenis': 'lazer',
  'tênis': 'lazer',
  // Saúde física e mental
  'academia': 'saude',
  'gym': 'saude',
  'musculacao': 'saude',
  'musculação': 'saude',
  'crossfit': 'saude',
  'pilates': 'saude',
  'yoga': 'saude',
  'psicologo': 'saude',
  'psicóloga': 'saude',
  'psicologa': 'saude',
  'psicólogo': 'saude',
  'terapia': 'saude',
  'psiquiatra': 'saude',
  'dentista': 'saude',
  // Cuidados pessoais
  'cabeleireiro': 'pessoal',
  'manicure': 'pessoal',
  'salao': 'pessoal',
  'salão': 'pessoal',
  'barbeiro': 'pessoal',
  'estetica': 'pessoal',
  'estética': 'pessoal',
  'spa': 'pessoal',
  // Pets
  'veterinario': 'pets',
  'veterinário': 'pets',
  'racao': 'pets',
  'ração': 'pets',
  'pet': 'pets',
  'pets': 'pets',
  // Educação
  'escola': 'educacao',
  'faculdade': 'educacao',
  'curso': 'educacao',
  'livro': 'educacao',
  // Receitas/Trabalho
  'trabalho': 'salario',
  'servico': 'freelance',
  'serviço': 'freelance',
  'projeto': 'freelance',
  // Outros (fallback semântico)
  'gastos gerais': 'outros',
  'geral': 'outros',
  'diversos': 'outros',
  'miudezas': 'outros',
  'imprevistos': 'outros',
  // Receitas
  'salario': 'salario',
  'salário': 'salario',
  'pagamento': 'salario',
  'freela': 'freelance',
  'freelance': 'freelance',
  'freelancer': 'freelance',
  'venda': 'vendas',
  'vendas': 'vendas',
}

/** Normaliza para comparação: lowercase, sem acento, espaços colapsados. */
export function normalizeForMatch(input: string): string {
  return (input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Levenshtein distance clássica (iterative, O(n*m)). */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const prev = new Array(b.length + 1)
  const curr = new Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]
  }
  return prev[b.length]
}

/** Score normalizado: 1 - distance/maxLen. */
function similarity(a: string, b: string): number {
  if (!a && !b) return 1
  if (!a || !b) return 0
  const dist = levenshtein(a, b)
  return 1 - dist / Math.max(a.length, b.length)
}

export interface OrgCategoryLite {
  slug: string
  nome: string
}

/**
 * Acha a melhor categoria do org pra um termo livre do usuário.
 *
 * Ordem:
 *   1. Match EXATO (case-insensitive, sem acento) com nome ou slug → score 1.0
 *   2. Sinônimo conhecido (SYNONYM_MAP[normalized] → slug) → score 0.95
 *   3. Substring containment (termo curto dentro de nome longo OU vice-versa) → score 0.88
 *   4. Levenshtein ≥ 0.65 → score = sim
 *   5. Nada → via='none'
 */
export function findClosestCategory(
  requested: string,
  orgCategories: OrgCategoryLite[],
): CategoryMatch {
  const normRequested = normalizeForMatch(requested)
  if (!normRequested || orgCategories.length === 0) {
    return { score: 0, matched_name: '', matched_slug: '', via: 'none' }
  }

  // 1. Exato
  for (const c of orgCategories) {
    if (
      normalizeForMatch(c.nome) === normRequested ||
      normalizeForMatch(c.slug) === normRequested
    ) {
      return { score: 1, matched_name: c.nome, matched_slug: c.slug, via: 'exact' }
    }
  }

  // 2. Sinônimo
  const synonymSlug = SYNONYM_MAP[normRequested]
  if (synonymSlug) {
    const hit = orgCategories.find((c) => normalizeForMatch(c.slug) === synonymSlug)
    if (hit) {
      return { score: 0.95, matched_name: hit.nome, matched_slug: hit.slug, via: 'synonym' }
    }
  }

  // 3. Substring (mas só se o termo tiver ≥ 4 chars pra evitar false positives com "abc")
  if (normRequested.length >= 4) {
    for (const c of orgCategories) {
      const normName = normalizeForMatch(c.nome)
      if (normName.includes(normRequested) || normRequested.includes(normName)) {
        return { score: 0.88, matched_name: c.nome, matched_slug: c.slug, via: 'fuzzy' }
      }
    }
  }

  // 4. Levenshtein
  let best: CategoryMatch = { score: 0, matched_name: '', matched_slug: '', via: 'none' }
  for (const c of orgCategories) {
    const sim = Math.max(
      similarity(normRequested, normalizeForMatch(c.nome)),
      similarity(normRequested, normalizeForMatch(c.slug)),
    )
    if (sim > best.score) {
      best = { score: sim, matched_name: c.nome, matched_slug: c.slug, via: 'fuzzy' }
    }
  }

  // Threshold mínimo 0.65 — abaixo disso, NÃO é match confiável.
  if (best.score < 0.65) {
    return { score: best.score, matched_name: '', matched_slug: '', via: 'none' }
  }

  return best
}

/** Limiar acima do qual o sistema aplica direto sem perguntar. */
export const AUTO_APPLY_THRESHOLD = 0.85

/** Limiar mínimo pra oferecer ao usuário ("achei algo parecido?"). */
export const SUGGEST_THRESHOLD = 0.55

// ─── Fix 43.5 — Match estendido com SUBCATEGORIAS ────────────────────────────

export interface OrgSubcategoryLite {
  /** Nome da subcategoria (display). */
  nome: string
  /** Nome da categoria-pai (não slug). */
  categoria: string
  /** Slug opcional. */
  slug?: string
}

export interface CategoryOrSubcategoryMatch {
  score: number
  /** Nome canônico da categoria-pai. */
  matched_category_name: string
  matched_category_slug: string
  /** Nome da subcategoria, se o match foi nela. Null caso contrário. */
  matched_subcategory_name: string | null
  via: 'exact_category' | 'exact_subcategory' | 'synonym' | 'subcategory_substring' | 'subcategory_fuzzy' | 'category_fuzzy' | 'none'
}

/**
 * Acha a melhor categoria OU subcategoria do org pra um termo livre.
 * Espelha findClosestCategory mas inclui subcategorias na busca.
 *
 * Ordem:
 *   1. Categoria-pai exata
 *   2. Subcategoria exata → retorna { category, subcategory }
 *   3. Sinônimo direto
 *   4. Substring em subcategoria (≥ 4 chars)
 *   5. Levenshtein em subcategorias (≥ 0.7)
 *   6. Levenshtein em categorias (≥ 0.65)
 */
export function findClosestCategoryOrSubcategory(
  requested: string,
  orgCategories: OrgCategoryLite[],
  orgSubcategories: OrgSubcategoryLite[],
): CategoryOrSubcategoryMatch {
  const normRequested = normalizeForMatch(requested)
  const empty: CategoryOrSubcategoryMatch = {
    score: 0,
    matched_category_name: '',
    matched_category_slug: '',
    matched_subcategory_name: null,
    via: 'none',
  }
  if (!normRequested || orgCategories.length === 0) return empty

  // 1. Categoria-pai EXATA
  for (const c of orgCategories) {
    if (normalizeForMatch(c.nome) === normRequested || normalizeForMatch(c.slug) === normRequested) {
      return {
        score: 1,
        matched_category_name: c.nome,
        matched_category_slug: c.slug,
        matched_subcategory_name: null,
        via: 'exact_category',
      }
    }
  }

  // 2. Subcategoria EXATA (devolve category-pai junto)
  for (const s of orgSubcategories) {
    if (normalizeForMatch(s.nome) === normRequested) {
      const parent = orgCategories.find(
        (c) => normalizeForMatch(c.nome) === normalizeForMatch(s.categoria),
      )
      if (parent) {
        return {
          score: 0.98,
          matched_category_name: parent.nome,
          matched_category_slug: parent.slug,
          matched_subcategory_name: s.nome,
          via: 'exact_subcategory',
        }
      }
    }
  }

  // 3. Sinônimo (cobre "bike" → lazer). Fix 43.7: se a categoria-pai apontada
  // pelo sinônimo tiver subcategorias e alguma delas for próxima do termo
  // original, prefere a subcategoria — a folha é mais específica que o pai e
  // representa a "verdade do usuário" (ex.: "bike" sob Lazer encontra Bicicleta).
  const synonymSlug = SYNONYM_MAP[normRequested]
  if (synonymSlug) {
    const hit = orgCategories.find((c) => normalizeForMatch(c.slug) === synonymSlug)
    if (hit) {
      const childSubs = orgSubcategories.filter(
        (s) => normalizeForMatch(s.categoria) === normalizeForMatch(hit.nome),
      )
      if (childSubs.length > 0) {
        let bestChild: { score: number; sub: OrgSubcategoryLite | null } = { score: 0, sub: null }
        for (const s of childSubs) {
          const normSub = normalizeForMatch(s.nome)
          // boost por containment (ex.: "bike" ⊂ "bicicleta" não casa por chars,
          // mas casa por inicial; cobre via similarity também)
          const sim = Math.max(
            similarity(normRequested, normSub),
            normSub.startsWith(normRequested.slice(0, 3)) ? 0.55 : 0,
          )
          if (sim > bestChild.score) bestChild = { score: sim, sub: s }
        }
        // Fix (Casa Ferragem → Moradia › Gás): threshold 0.4 era frouxo,
        // subs curtas (Gás, Luz) sequestravam qualquer descrição. Sobe pra 0.65
        // (ajustável via AXIA_SYNONYM_SUB_THRESHOLD). Se sub não passa, retorna
        // só categoria — caller (reception) cai no AI classifier / clarification.
        const SUB_THRESHOLD = (() => {
          try {
            return flagNumber('AXIA_SYNONYM_SUB_THRESHOLD')
          } catch {
            return 0.65
          }
        })()
        if (bestChild.sub && bestChild.score >= SUB_THRESHOLD) {
          return {
            score: 0.95,
            matched_category_name: hit.nome,
            matched_category_slug: hit.slug,
            matched_subcategory_name: bestChild.sub.nome,
            via: 'synonym',
          }
        }
      }
      return {
        score: 0.95,
        matched_category_name: hit.nome,
        matched_category_slug: hit.slug,
        matched_subcategory_name: null,
        via: 'synonym',
      }
    }
  }

  // 4. Substring em subcategoria
  // IA-first guard: exige AMBOS os lados com ≥4 chars para evitar
  // colisões como "gas" (Moradia › Gás, 3 chars) absorvendo "gasolina"
  // (Transporte › Combustível). Sem isso, qualquer subcategoria curta
  // sequestra descrições parecidas e bloqueia a classificação semântica.
  if (normRequested.length >= 4) {
    for (const s of orgSubcategories) {
      const normSub = normalizeForMatch(s.nome)
      if (normSub.length < 4) continue
      if (normSub.includes(normRequested) || normRequested.includes(normSub)) {
        const parent = orgCategories.find(
          (c) => normalizeForMatch(c.nome) === normalizeForMatch(s.categoria),
        )
        if (parent) {
          return {
            score: 0.88,
            matched_category_name: parent.nome,
            matched_category_slug: parent.slug,
            matched_subcategory_name: s.nome,
            via: 'subcategory_substring',
          }
        }
      }
    }
  }


  // 5. Levenshtein em subcategorias
  let bestSub: { score: number; sub: OrgSubcategoryLite | null } = { score: 0, sub: null }
  for (const s of orgSubcategories) {
    const sim = similarity(normRequested, normalizeForMatch(s.nome))
    if (sim > bestSub.score) bestSub = { score: sim, sub: s }
  }
  if (bestSub.sub && bestSub.score >= 0.7) {
    const parent = orgCategories.find(
      (c) => normalizeForMatch(c.nome) === normalizeForMatch(bestSub.sub!.categoria),
    )
    if (parent) {
      return {
        score: bestSub.score,
        matched_category_name: parent.nome,
        matched_category_slug: parent.slug,
        matched_subcategory_name: bestSub.sub.nome,
        via: 'subcategory_fuzzy',
      }
    }
  }

  // 6. Levenshtein em categorias
  let bestCat: { score: number; cat: OrgCategoryLite | null } = { score: 0, cat: null }
  for (const c of orgCategories) {
    const sim = Math.max(
      similarity(normRequested, normalizeForMatch(c.nome)),
      similarity(normRequested, normalizeForMatch(c.slug)),
    )
    if (sim > bestCat.score) bestCat = { score: sim, cat: c }
  }
  if (bestCat.cat && bestCat.score >= 0.65) {
    return {
      score: bestCat.score,
      matched_category_name: bestCat.cat.nome,
      matched_category_slug: bestCat.cat.slug,
      matched_subcategory_name: null,
      via: 'category_fuzzy',
    }
  }

  // Fix 43.15 — Não devolver score "qualificado" sem nome canônico.
  // Se ninguém atingiu os thresholds internos (0.7 sub / 0.65 cat), o melhor
  // score bruto não representa um match utilizável e fazia o caller (edit.ts)
  // construir mensagens "Recategorizar pra **?" com nome vazio.
  return { ...empty, score: 0 }
}
