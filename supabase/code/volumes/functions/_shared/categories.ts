// Shared helper to load org categories/subcategories from DB.
// Used by process-whatsapp and classify-expense to inject dynamic categories
// into AI prompts/tool enums (no hardcoded lists).

import { formatColdStartDictionaryBlock } from './whatsapp/coldStartDictionary.ts'

export interface OrgCategory {
  slug: string;
  nome: string;
  tipo: string;
  is_native: boolean;
}

export interface OrgSubcategory {
  slug: string;
  nome: string;
  categoria: string; // parent category slug
  is_native: boolean;
}

export interface OrgCategoriesPayload {
  expenseCategories: OrgCategory[];
  incomeCategories: OrgCategory[];
  subcategoriesByCategory: Record<string, OrgSubcategory[]>;
  expenseSlugs: string[];
  incomeSlugs: string[];
  allSubSlugs: string[];
}

/**
 * Loads all categories and subcategories visible to the org
 * (native + custom), grouped and ready to inject in AI prompts.
 */
export async function getOrgCategories(
  supabase: any,
  orgId: string
): Promise<OrgCategoriesPayload> {
  const empty: OrgCategoriesPayload = {
    expenseCategories: [],
    incomeCategories: [],
    subcategoriesByCategory: {},
    expenseSlugs: [],
    incomeSlugs: [],
    allSubSlugs: [],
  };

  if (!orgId) return empty;

  try {
    const [catsRes, subsRes] = await Promise.all([
      supabase.rpc('get_categories_for_org', { p_org_id: orgId }),
      supabase.rpc('get_subcategories_for_org', { p_org_id: orgId }),
    ]);

    const cats: OrgCategory[] = (catsRes.data || []).map((c: any) => ({
      slug: c.slug || c.nome.toLowerCase(),
      nome: c.nome,
      tipo: c.tipo,
      is_native: c.is_native,
    }));

    const subs: OrgSubcategory[] = (subsRes.data || []).map((s: any) => ({
      slug: s.slug || s.nome.toLowerCase(),
      nome: s.nome,
      categoria: s.categoria,
      is_native: s.is_native,
    }));

    const expenseCategories = cats.filter(c => c.tipo === 'pagar' || c.tipo === 'ambos');
    const incomeCategories = cats.filter(c => c.tipo === 'receber' || c.tipo === 'ambos');

    const subcategoriesByCategory: Record<string, OrgSubcategory[]> = {};
    for (const s of subs) {
      if (!subcategoriesByCategory[s.categoria]) subcategoriesByCategory[s.categoria] = [];
      subcategoriesByCategory[s.categoria].push(s);
    }

    return {
      expenseCategories,
      incomeCategories,
      subcategoriesByCategory,
      expenseSlugs: expenseCategories.map(c => c.slug),
      incomeSlugs: incomeCategories.map(c => c.slug),
      allSubSlugs: Array.from(new Set(subs.map(s => s.nome))),
    };
  } catch (e) {
    console.error('getOrgCategories failed:', e);
    return empty;
  }
}

/**
 * Builds a compact text block to inject into the AI system prompt.
 * Format: "alimentacao(restaurante,supermercado), transporte(uber,combustivel)"
 */
export function formatCategoriesPromptBlock(payload: OrgCategoriesPayload): string {
  if (payload.expenseCategories.length === 0 && payload.incomeCategories.length === 0) {
    return '';
  }

  const expenseLines = payload.expenseCategories.map(c => {
    const subs = (payload.subcategoriesByCategory[c.slug] || []).map(s => s.nome).slice(0, 8);
    return subs.length > 0 ? `${c.slug}(${subs.join(',')})` : c.slug;
  });

  const incomeLines = payload.incomeCategories.map(c => {
    const subs = (payload.subcategoriesByCategory[c.slug] || []).map(s => s.nome).slice(0, 6);
    return subs.length > 0 ? `${c.slug}(${subs.join(',')})` : c.slug;
  });

  let block = '\n[Categorias do usuário]\n';
  if (expenseLines.length > 0) block += `Despesas: ${expenseLines.join(', ')}\n`;
  if (incomeLines.length > 0) block += `Receitas: ${incomeLines.join(', ')}\n`;
  return block;
}

/**
 * Builds the rich org context block for the IA prompt:
 * <CATEGORIAS_DO_ORG> with NOMES (display labels) — NOT slugs — that the AI returns.
 * The Execute stage normalizes back to slug. Returning labels (PT-BR) is more
 * natural for the AI and matches what the user sees in the UI.
 *
 * Format:
 *   Despesa: Alimentação(Restaurante,Supermercado), Transporte(Uber,Gasolina), Outros
 *   Receita: Salário, Freelance, Vendas(Produto,Serviço), Outros
 */
export function formatOrgCategoriesBlock(payload: OrgCategoriesPayload): string {
  if (payload.expenseCategories.length === 0 && payload.incomeCategories.length === 0) {
    return '';
  }

  const expenseLines = payload.expenseCategories.map(c => {
    const subs = (payload.subcategoriesByCategory[c.slug] || []).map(s => s.nome).slice(0, 8);
    return subs.length > 0 ? `${c.nome}(${subs.join(',')})` : c.nome;
  });

  const incomeLines = payload.incomeCategories.map(c => {
    const subs = (payload.subcategoriesByCategory[c.slug] || []).map(s => s.nome).slice(0, 6);
    return subs.length > 0 ? `${c.nome}(${subs.join(',')})` : c.nome;
  });

  let block = '\n<CATEGORIAS_DO_ORG>\n';
  if (expenseLines.length > 0) block += `Despesa: ${expenseLines.join(', ')}\n`;
  if (incomeLines.length > 0) block += `Receita: ${incomeLines.join(', ')}\n`;
  block += '</CATEGORIAS_DO_ORG>\n';
  block += 'USE EXATAMENTE um dos nomes acima no campo "category" (case-insensitive). NUNCA invente nome fora dessa lista. Se a mensagem não tiver pista categorial clara, devolva "Outros" (sempre presente). Para "subcategory", use APENAS uma da lista entre parênteses da categoria escolhida.';
  return block;
}

// ════════════════════════════════════════════════════════════════════════════
// Fix 56.27 — Catálogo enxuto Top-N contextual (Opção B)
// ════════════════════════════════════════════════════════════════════════════
//
// Substitui `formatOrgCategoriesBlock` no estágio Intent. Em vez de injetar
// a árvore inteira (categoria + todas subcategorias × aliases), envia:
//   - L1 (todas as categorias): poucas, baratas, dão a "lista de partida"
//     completa pra Gemini decidir.
//   - L2 (subcategorias): só as RELEVANTES por contexto:
//       * mencionadas no texto (substring/unaccent no slug),
//       * top-N do org nos últimos 60d (RPC get_org_top_subcategories),
//       * do last_entry_snapshot (continuidade conversacional).
//
// Categorização permanece 100% ancorada ao banco — se Gemini devolver slug
// fora da lista, executeIntent resolve via subcategoryAutoResolve contra o
// catálogo completo. Se não casar, microergunta natural (Fix 45).

function unaccentLower(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export interface SlimCategoriesOpts {
  /** Texto cru do usuário (já normalizado) para filtrar L1 mencionadas. */
  userText?: string | null;
  /** Top-N subcategorias mais usadas (vindas de get_org_top_subcategories). */
  topSubs?: Array<{ categoria: string; subcategoria: string }>;
  /** Subcategorias da última entrada (last_entry_snapshot). */
  contextSubs?: Array<{ categoria: string; subcategoria: string }>;
  /**
   * Subcategorias semanticamente próximas ao texto do usuário (pgvector).
   * Entram com prioridade ALTA — antes do top-uso — pra garantir que termos
   * de cauda longa (ex: "gasolina" em org nova) sempre tragam o par canônico.
   */
  semanticSubs?: Array<{ categoria: string; subcategoria: string }>;
  /** Limite duro de pares L2 no prompt. */
  maxL2Pairs?: number;
  /**
   * Quando true, anexa o bloco `<DICIONARIO_COLDSTART>` ao prompt.
   * Só liga pra orgs com <50 transações (`isColdStartOrg`).
   */
  coldStart?: boolean;
}

export function formatOrgCategoriesBlockSlim(
  payload: OrgCategoriesPayload,
  opts: SlimCategoriesOpts = {},
): string {
  if (
    payload.expenseCategories.length === 0 &&
    payload.incomeCategories.length === 0
  ) {
    return '';
  }

  const hasSemantic = (opts.semanticSubs?.length ?? 0) > 0;
  // Cap adaptativo: quando há sinal semântico de cauda longa, abre +20 pares
  // pra não atropelar o top-uso histórico do usuário.
  const baseMax = opts.maxL2Pairs ?? 40;
  const maxL2 = hasSemantic ? baseMax + 20 : baseMax;
  const text = unaccentLower(opts.userText ?? '');

  // L1: sempre todas (são poucas — ~20-40 slugs no pior caso).
  const expL1 = payload.expenseCategories.map((c) => c.slug);
  const incL1 = payload.incomeCategories.map((c) => c.slug);

  // Decide quais L1 são "relevantes pra incluir L2 detalhada".
  // Critérios: mencionada no texto, ou tem subs nas listas top/context.
  const mentionedL1 = new Set<string>();
  for (const slug of [...expL1, ...incL1]) {
    if (slug && text.includes(slug)) mentionedL1.add(slug);
  }
  const toMap = (
    arr?: Array<{ categoria: string; subcategoria: string }>,
  ): Map<string, Set<string>> => {
    const m = new Map<string, Set<string>>();
    for (const t of arr ?? []) {
      if (!t?.categoria || !t?.subcategoria) continue;
      if (!m.has(t.categoria)) m.set(t.categoria, new Set());
      m.get(t.categoria)!.add(t.subcategoria);
    }
    return m;
  };
  const ctxByCat = toMap(opts.contextSubs);
  const semByCat = toMap(opts.semanticSubs);
  const topByCat = toMap(opts.topSubs);

  // Monta pares "cat>sub" com prioridade:
  //   1) contexto (last_entry) — continuidade conversacional
  //   2) semântico (embedding) — termo de cauda longa
  //   3) categoria L1 mencionada literal — fallback textual antigo
  //   4) top-uso histórico — preferência do usuário
  const pairs: string[] = [];
  const seen = new Set<string>();
  const push = (cat: string, sub: string) => {
    const slugCat = unaccentLower(cat).replace(/\s+/g, '_');
    const slugSub = unaccentLower(sub).replace(/\s+/g, '_');
    const key = `${slugCat}>${slugSub}`;
    if (seen.has(key)) return;
    if (pairs.length >= maxL2) return;
    seen.add(key);
    pairs.push(key);
  };

  for (const [cat, subs] of ctxByCat) for (const s of subs) push(cat, s);
  for (const [cat, subs] of semByCat) for (const s of subs) push(cat, s);
  for (const slug of mentionedL1) {
    const subs = payload.subcategoriesByCategory[slug] ?? [];
    for (const s of subs) push(slug, s.slug || s.nome);
  }
  for (const [cat, subs] of topByCat) for (const s of subs) push(cat, s);

  let block = '\n<CATEGORIAS_DO_ORG>\n';
  if (expL1.length) block += `L1_despesa: ${expL1.join(',')}\n`;
  if (incL1.length) block += `L1_receita: ${incL1.join(',')}\n`;
  if (pairs.length) block += `L2_relevantes:\n  ${pairs.join('\n  ')}\n`;
  block += '</CATEGORIAS_DO_ORG>\n';
  block +=
    'USE um dos slugs L1 acima em "category" (case-insensitive). Para "subcategory", prefira um slug da lista L2_relevantes; se a mensagem indicar uma subcategoria fora da lista, devolva o nome em minúsculas e o sistema resolve contra o catálogo completo do usuário. NUNCA invente categoria L1 fora da lista — se não houver match claro, use "outros". ATENÇÃO SEMÂNTICA: combustível líquido pra veículo (gasolina, etanol, diesel, álcool, abastecer, posto) é SEMPRE Transporte/Veículo, NUNCA Moradia. Gás de cozinha/botijão/P13/P45 é Moradia. Gás natural canalizado é Moradia. Não confunda essas famílias só porque compartilham a palavra "gás".';

  // Cold-start dictionary — anexado apenas pra orgs com <50 transações.
  if (opts.coldStart) {
    try {
      const dictBlock = formatColdStartDictionaryBlock()
      if (dictBlock) block += dictBlock
    } catch { /* noop */ }
  }
  return block;
}

/**
 * Carrega top-N subcategorias usadas pela org nos últimos 60d.
 * Cache em memória do edge runtime (TTL 1h por org). Falha silenciosa.
 */
const _topSubsCache = new Map<string, { at: number; data: Array<{ categoria: string; subcategoria: string }> }>();
const TOP_SUBS_TTL_MS = 60 * 60 * 1000;

export async function getOrgTopSubcategories(
  supabase: any,
  orgId: string,
  limit = 20,
): Promise<Array<{ categoria: string; subcategoria: string }>> {
  if (!orgId) return [];
  const key = `${orgId}:${limit}`;
  const hit = _topSubsCache.get(key);
  if (hit && Date.now() - hit.at < TOP_SUBS_TTL_MS) return hit.data;
  try {
    const { data } = await supabase.rpc('get_org_top_subcategories', {
      p_org_id: orgId,
      p_limit: limit,
    });
    const rows = Array.isArray(data) ? data : [];
    const mapped = rows
      .map((r: any) => ({ categoria: String(r?.categoria ?? ''), subcategoria: String(r?.subcategoria ?? '') }))
      .filter((r: any) => r.categoria && r.subcategoria);
    _topSubsCache.set(key, { at: Date.now(), data: mapped });
    return mapped;
  } catch (_e) {
    return [];
  }
}
