import { CARD_LEXICON, FINANCE_TERM_LEXICON, RAW_REPLACEMENTS } from './domain-lexicon.ts'
import { findCardMatch, findFinanceTermMatch, normalizeToken } from './fuzzy-finance.ts'
import { getCatalogTokens } from './fieldCatalog.ts'

// Fix 56.4 — termos do FIELD_CATALOG são vocabulário canônico do sistema.
// Não devem ser "corrigidos" para outros termos financeiros pelo fuzzy match.
const CATALOG_PROTECTED_TOKENS = getCatalogTokens()
function isProtectedCatalogToken(bare: string): boolean {
  return CATALOG_PROTECTED_TOKENS.has(normalizeToken(bare))
}
export interface SemanticCorrection {
  from: string
  to: string
  confidence: number
  reason: 'raw_replacement' | 'card_alias' | 'finance_term' | 'installments' | 'amount_words' | 'currency_symbol'
}

export interface SemanticNormalizationResult {
  text: string
  corrections: SemanticCorrection[]
  low_confidence_terms: string[]
}

/**
 * T2 (Fix 35): Verbos imperativos / palavras de comando que JAMAIS podem
 * sofrer "correção semântica" para termos financeiros.
 *
 * Sem essa whitelist, o fuzzy match podia trocar `cancela` → `parcela`
 * (Levenshtein=2, confidence 0.71) e destruir completamente a intent do
 * usuário. Esses verbos são tokens de ação — nunca substantivos financeiros.
 *
 * Tokens comparados em forma normalizada (sem acento, lowercase).
 */
const PROTECTED_ACTION_VERBS = new Set<string>([
  // Cancelar / desfazer
  'cancela', 'cancelar', 'cancele', 'cancelo', 'desfaz', 'desfazer', 'desfaca', 'reverte', 'reverter', 'estorna', 'estornar',
  // Excluir / deletar
  'exclui', 'excluir', 'exclua', 'deleta', 'deletar', 'delete', 'apaga', 'apagar', 'apague', 'remove', 'remover', 'remova',
  // Editar / mudar
  'edita', 'editar', 'edite', 'altera', 'alterar', 'altere', 'troca', 'trocar', 'troque', 'muda', 'mudar', 'mude', 'substitui', 'substituir', 'substitua',
  // Listar / mostrar
  'lista', 'listar', 'liste', 'mostra', 'mostrar', 'mostre', 'exibe', 'exibir', 'exiba',
  // Pronomes/artigos curtos comuns em comandos (preservados pelo length>=3 mas garantia extra)
  'esse', 'essa', 'esses', 'essas', 'isso',
])

function isProtectedActionVerb(bare: string): boolean {
  return PROTECTED_ACTION_VERBS.has(normalizeToken(bare))
}

/**
 * Correção 4 — substantivos comuns de compra que colidem por Levenshtein com
 * termos financeiros e JAMAIS podem ser "corrigidos".
 *
 * Caso real (24/07): `panelas` → `parcelas` (confiança 0.75) gravou
 * "De parcelas para casa · R$ 572" em vez de "Panelas para casa".
 * Distância 1 do termo financeiro, mas semanticamente é um produto.
 */
const PROTECTED_COMMON_NOUNS = new Set<string>([
  'panela', 'panelas', 'parcela', 'parcelas',
  'canela', 'canelas', 'janela', 'janelas', 'tigela', 'tigelas',
  'faca', 'facas', 'taca', 'tacas', 'capa', 'capas',
  'fralda', 'fraldas', 'salada', 'saladas', 'calca', 'calcas',
  'pasta', 'pastas', 'cesta', 'cestas', 'festa', 'festas',
  'boleto', 'boletos', 'bolo', 'bolos', 'bola', 'bolas',
  'carne', 'carnes', 'carne moida',
  'conta', 'contas', 'cinta', 'cintas',
  'porta', 'portas', 'torta', 'tortas', 'horta', 'hortas',
  'vela', 'velas', 'tela', 'telas', 'sela', 'selas',
  'mala', 'malas', 'sala', 'salas', 'sacola', 'sacolas',
])

function isProtectedCommonNoun(bare: string): boolean {
  return PROTECTED_COMMON_NOUNS.has(normalizeToken(bare))
}


function preserveWordShape(original: string, canonical: string): string {
  if (original.toUpperCase() === original) return canonical.toUpperCase()
  if (original[0] && original[0] === original[0].toUpperCase()) {
    return canonical.charAt(0).toUpperCase() + canonical.slice(1)
  }
  return canonical
}

// NLP-first: valor e parcelamento NÃO são normalizados aqui. Quem interpreta
// dinheiro é o modelo (one-pass), com citação literal em `amount_source_text` /
// `installments_source_text`. Ver docs/whatsapp-nlp-first-blueprint.md.

/**
 * Normalização de SÍMBOLO de moeda — NÃO de valor.
 *
 * Brasileiro escreve dinheiro de N jeitos: "R$300", "$300", "US$ 300", "300,00".
 * O símbolo `$` solto (sem o R) desestabilizava o classificador: "Dízimo $300"
 * era lido como sinal de correção em vez de despesa. Aqui só canonizamos o
 * SÍMBOLO para `R$ ` e garantimos espaço antes do número.
 *
 * Invariante NLP-first preservada: os DÍGITOS não são tocados, reordenados
 * nem interpretados — quem lê valor continua sendo o modelo, e o guard de
 * grounding (`amount` precisa aparecer no raw_message) continua casando.
 */
function normalizeCurrencySymbols(text: string, corrections: SemanticCorrection[]): string {
  // Gate de locale: só a trilha BR canoniza `$` como `R$`. Usuário fora do
  // Brasil escreve em dólar/euro e não pode ter a moeda reescrita.
  let locale = 'pt-BR'
  try {
    locale = String((globalThis as Record<string, unknown>).__axiaCurrentLocale ?? 'pt-BR')
  } catch { /* fail-safe: mantém BR */ }
  if (locale !== 'pt-BR') return text

  return text.replace(/(?:R\s*\$|US\s*\$|\$)\s*(?=\d)/gi, (match) => {
    const replacement = 'R$ '
    if (match !== replacement) {
      corrections.push({ from: match, to: replacement, confidence: 0.99, reason: 'currency_symbol' })
    }
    return replacement
  })
}

function replaceKnownPatterns(text: string, corrections: SemanticCorrection[]): string {
  let current = text
  for (const entry of RAW_REPLACEMENTS) {
    current = current.replace(entry.pattern, (match, ...args) => {
      const replacement = entry.replacement.replace('$1', args[0] ?? '')
      if (match !== replacement) {
        corrections.push({ from: match, to: replacement, confidence: 0.99, reason: 'raw_replacement' })
      }
      return replacement
    })
  }
  return current
}

function replaceLexiconWords(text: string, corrections: SemanticCorrection[], lowConfidenceTerms: string[]): string {
  return text.replace(/\b[^\s]+\b/g, (token) => {
    const bare = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    if (!bare || bare.length < 3) return token

    // T2 (Fix 35): verbos imperativos NUNCA são "corrigidos" para termos financeiros.
    // Defesa em profundidade contra falsos positivos como cancela→parcela.
    if (isProtectedActionVerb(bare)) {
      console.info('[semantic_correction_blocked]', JSON.stringify({
        word: bare,
        reason: 'protected_action_verb',
      }))
      return token
    }

    // Fix 56.4 — protege tokens do FIELD_CATALOG (parcela, fatura, vencimento,
    // categoria, etc) contra "correção" para outros termos financeiros.
    if (isProtectedCatalogToken(bare)) {
      return token
    }

    // Correção 4 — substantivo comum de compra nunca vira termo financeiro
    // (panelas ≠ parcelas). Colisão de Levenshtein não é sinônimo.
    if (isProtectedCommonNoun(bare)) {
      console.info('[semantic_correction_blocked]', JSON.stringify({
        word: bare,
        reason: 'protected_common_noun',
      }))
      return token
    }

    const leading = token.slice(0, token.indexOf(bare))
    const trailing = token.slice(token.indexOf(bare) + bare.length)

    const term = findFinanceTermMatch(bare)
    if (term && normalizeToken(bare) !== normalizeToken(term.canonical)) {
      corrections.push({ from: bare, to: term.canonical, confidence: term.confidence, reason: 'finance_term' })
      if (term.confidence < 0.8) lowConfidenceTerms.push(bare)
      return `${leading}${preserveWordShape(bare, term.canonical)}${trailing}`
    }

    const card = findCardMatch(bare)
    if (card && normalizeToken(bare) !== normalizeToken(card.canonical)) {
      corrections.push({ from: bare, to: card.canonical, confidence: card.confidence, reason: 'card_alias' })
      if (card.confidence < 0.8) lowConfidenceTerms.push(bare)
      return `${leading}${preserveWordShape(bare, card.canonical)}${trailing}`
    }

    return token
  })
}

export function normalizeFinancialText(raw: string): SemanticNormalizationResult {
  const corrections: SemanticCorrection[] = []
  const lowConfidenceTerms: string[] = []
  let text = (raw || '').trim()
  text = normalizeCurrencySymbols(text, corrections)
  text = replaceKnownPatterns(text, corrections)
  text = replaceLexiconWords(text, corrections, lowConfidenceTerms)
  text = text.replace(/\s{2,}/g, ' ').trim()

  return {
    text,
    corrections,
    low_confidence_terms: [...new Set(lowConfidenceTerms)],
  }
}

export function getCanonicalCardName(raw: string): { card: string | null; confidence: number } {
  const match = findCardMatch(raw)
  return { card: match?.canonical ?? null, confidence: match?.confidence ?? 0 }
}

export function getKnownLexicon() {
  return {
    cards: CARD_LEXICON,
    terms: FINANCE_TERM_LEXICON,
  }
}