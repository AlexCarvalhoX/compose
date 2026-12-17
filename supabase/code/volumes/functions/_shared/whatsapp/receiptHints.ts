/**
 * receiptHints — SINGLE SOURCE OF TRUTH pra copy de hints pós-recibo.
 *
 * Padrão aprovado pelo usuário (voz Axia):
 *  • 1 linha, itálico, começando com emoji semântico do tipo do aviso:
 *      💡  escolha automática que a Axia fez (informativo, acolhedor)
 *      ⚠️  precisa atenção do usuário (categoria fraca, cartão ambíguo)
 *      ✏️  convite pra editar (recibo normal, sem inferência)
 *  • Fórmula: `{emoji} {o que fiz, curto}. {como corrigir com 1-2 exemplos entre aspas}.`
 *  • Máximo 2 exemplos, sempre entre aspas retas.
 *  • Vocabulário do dicionário executável: "coloca em X", "põe em X",
 *    "troca pro X", "muda pra X", "isso é X", "cancela esse".
 *
 * INVARIANTE: toda frase entre aspas nos helpers abaixo é uma sugestão
 * garantidamente executável pelo pipeline (edit_last_entry, change_category,
 * cancel_last). Ver invariants/receipt_hints_executable_test.ts.
 *
 * NÃO adicione exemplos "quilométricos" como "muda a categoria para
 * alimentação" — o padrão é curto (`"põe em alimentação"`).
 */

// Pool de exemplos rotativos por categoria — tira o "cheiro robô" sem
// quebrar a invariante executável (todos batem em change_category).
const CATEGORY_EXAMPLES: Record<string, [string, string]> = {
  alimentacao: ['padaria', 'mercado'],
  alimentação: ['padaria', 'mercado'],
  transporte: ['combustível', 'uber'],
  moradia: ['aluguel', 'condomínio'],
  saude: ['farmácia', 'consulta'],
  saúde: ['farmácia', 'consulta'],
  lazer: ['streaming', 'cinema'],
  educacao: ['curso', 'livro'],
  educação: ['curso', 'livro'],
  trabalho: ['freela', 'clt'],
  salario: ['clt', 'freela'],
  salário: ['clt', 'freela'],
}

function normalizeCatKey(cat: string | null | undefined): string {
  return (cat ?? '').toString().trim().toLowerCase()
}

function pickExamples(cat?: string | null): [string, string] {
  const key = normalizeCatKey(cat)
  return CATEGORY_EXAMPLES[key] ?? ['beleza', 'lazer']
}

/**
 * Recibo padrão, sem inferência: convite curto a ajustar.
 * Usar quando: categoria veio de regra explícita ou IA com confiança alta.
 */
export function hintOpenAdjust(): string {
  return '_✏️ Quer ajustar? Me diz "põe em lazer", "troca pro Nubank" ou "cancela esse"._'
}

/**
 * Recibo padrão pra receita — mesma voz, exemplos coerentes com fluxo income.
 */
export function hintOpenAdjustIncome(): string {
  return '_✏️ Quer ajustar? Me diz "põe em freela", "muda o valor pra 5500" ou "cancela esse"._'
}

/**
 * Categoria foi inferida (synonym ou IA baixa confiança).
 * `source` só muda o verbo: 'ai_classifier' → "estimei pelo nome"; resto → "usei minha melhor sugestão".
 */
export function hintInferredCategory(source?: string | null): string {
  const verb = source === 'ai_classifier'
    ? 'Estimei pelo nome'
    : 'Usei minha melhor sugestão'
  return `_💡 ${verb} pra categoria. Se for outra, me diz "põe em saúde" ou "isso é trabalho"._`
}

/**
 * Categoria forte, mas sem subcategoria (ou sub genérica "Geral").
 * Convite pra detalhar, com exemplos coerentes à categoria.
 */
export function hintGenericSubcategory(categoryDisplay: string | null | undefined): string {
  const cat = (categoryDisplay ?? '').trim() || 'essa categoria'
  const [ex1, ex2] = pickExamples(categoryDisplay)
  return `_💡 Categorizei como *${cat}* sem detalhar a subcategoria. Se quiser, me diz "põe em ${ex1}" ou "isso é ${ex2}"._`
}

/**
 * Fallback quando caiu em "Outros" (categoria fraca).
 * Tom mais atento (⚠️) porque a Axia admite não ter batido o martelo.
 */
export function hintCategoryFallbackOutros(subDisplay?: string | null): string {
  // Fix 56.37 — nunca aninhar `_italic_` dentro de `*bold*` (WhatsApp quebra a formatação).
  // Sentinels como "_sem subcategoria definida_" ou textos com "sem categoria/sem sub"
  // caem no ramo genérico, que já é honesto sem sub.
  const raw = (subDisplay ?? '').trim()
  const isSentinel = raw.startsWith('_') || raw.endsWith('_') || /sem\s+(categoria|sub)/i.test(raw)
  const sub = raw && !isSentinel ? raw : null
  if (sub) {
    return `_⚠️ Categorizei como *Outros › ${sub}* — se preferir outra, me diz "põe em alimentação" ou "isso é lazer"._`
  }
  return '_⚠️ Não bati o martelo na categoria — deixei em *Outros* sem subcategoria. Me diz a certa: "põe em alimentação" ou "isso é lazer". Eu aprendo na hora._'
}

/**
 * Subcategoria veio do "mais usado" nessa categoria (fallback estatístico).
 */
export function hintSubcategoryMostUsedFallback(): string {
  return '_💡 Usei sua subcategoria mais frequente aqui. Se for outra, me diz "põe em beleza" ou "isso é lazer"._'
}

/**
 * Confirmação pós-edição (ex.: parcelas ajustadas). Segue mesma voz.
 */
export function hintOpenAdjustAfterEdit(): string {
  return '_✏️ Quer ajustar mais alguma coisa? Me diz "põe em lazer" ou "cancela esse"._'
}

/**
 * Bandeira ≠ cartão (auditoria 30/07).
 *
 * Cupom fiscal imprime "MASTERCARD"/"VISA" — isso é a BANDEIRA, não diz qual
 * cartão seu foi usado. Nesse caso o lançamento fica SEM cartão vinculado e a
 * Axia precisa dizer isso na cara, oferecendo os candidatos pra vincular.
 */
export function hintBrandOnlyNoCard(
  brand: string | null | undefined,
  candidates: Array<{ name: string; last_four_digits: string | null }>,
): string {
  const b = (brand ?? '').trim() || 'a bandeira'
  const opts = (candidates ?? [])
    .slice(0, 3)
    .map((c) => `*${c.name}*${c.last_four_digits ? ` (final ${c.last_four_digits})` : ''}`)
  if (opts.length === 0) {
    return `_⚠️ O comprovante só mostra a bandeira *${b}* — isso não diz qual cartão foi. Lancei *sem cartão*. Me diz o cartão e eu vinculo._`
  }
  return `_⚠️ O comprovante só mostra a bandeira *${b}* — isso não diz qual cartão foi. Lancei *sem cartão*. Foi ${opts.join(' ou ')}? Me diz "troca pro ${(candidates[0]?.name ?? 'Nubank')}"._`
}

