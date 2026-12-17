/**
 * Detector determinístico de "teto global de gastos do mês".
 *
 * Resolve o problema dos screenshots de 12/06/2026: o usuário pediu várias
 * variações de "limita meus gastos esse mês em R$X" / "me avise quando os
 * gastos de junho atingirem R$X" e o sistema respondeu errado em 3 caminhos:
 *
 *   1. clarification — "não consegui entender, que tal tentar assim..."
 *   2. budget_setup_daily_alert por categoria (reaproveitando contexto)
 *   3. dump gigante do catálogo de categorias ("alimentacao / educacao / ...")
 *
 * O contrato com o usuário é: teto global do mês é **fluxo do app** (tela
 * Orçamento, modelo 50/30/20). No WhatsApp só fazemos orçamento POR CATEGORIA.
 *
 * Esta função é usada em duas portas:
 *  - `pipeline/fallback-parser.ts` — quando a IA cai (modo offline).
 *  - `pipeline-v2.ts` / `pipeline-v3.ts` — pré-rota antes da IA, para nunca
 *    deixar a Axia alucinar dump de categorias mesmo com IA disponível.
 *
 * É propositadamente conservador: só dispara quando o texto tem **verbo de
 * teto/alerta + valor + escopo global SEM categoria explícita**.
 */

// Categorias canônicas Axia + sinônimos comuns. Se qualquer um aparecer,
// NÃO é teto global — é orçamento por categoria (rota WhatsApp normal).
const CATEGORY_TOKENS = [
  'alimenta', 'mercado', 'restaurante', 'ifood', 'delivery', 'lanche',
  'educa', 'curso', 'faculdade', 'escola',
  'financeiro', 'taxa', 'juros',
  'freela', 'freelance',
  'hospedagem', 'hotel', 'airbnb',
  'imposto', 'darf', 'irpf',
  'investiment', 'aporte', 'cdb', 'tesouro', 'fundo',
  'lazer', 'cinema', 'show', 'viagem',
  'material', 'papelaria',
  'moradia', 'aluguel', 'condom', 'iptu', 'luz', 'energia', 'agua', 'gás', 'gas',
  'pessoal', 'beleza', 'cabelo',
  'recebiment', 'receita', 'salar',
  'saude', 'saúde', 'medic', 'farmac', 'remedio',
  'seguro',
  'servic',
  'transporte', 'uber', '99 ', 'taxi', 'táxi', 'gasolina', 'combust', 'metro', 'metrô', 'onibus', 'ônibus',
  'veicul', 'carro', 'moto', 'oficina',
  'vendas',
  'vestuari', 'roupa', 'tenis', 'tênis', 'shein',
  // categorias custom muito comuns
  'pets', 'pet ', 'cachorro', 'gato',
]

// Sinais de escopo global do mês.
const GLOBAL_SCOPE_RE =
  /\b(meus\s+gastos|gastos?\s+(?:mensa(?:l|is)|do\s+m[êe]s|desse\s+m[êe]s|deste\s+m[êe]s|de\s+(?:janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro))|gastos?\s+gerais|gasto\s+(?:mensa(?:l|is)|geral|total)|limite\s+(?:de\s+)?gasto(?:s)?\s+(?:mensa(?:l|is)|geral|total|do\s+m[êe]s|desse\s+m[êe]s)|limites?\s+de\s+gasto(?:s)?|teto\s+(?:geral|do\s+m[êe]s|mensal|global)?|or[çc]amento\s+(?:do\s+m[êe]s|mensal|geral|global)|todas?\s+as\s+categorias|m[êe]s\s+inteiro|nesse\s+m[êe]s|neste\s+m[êe]s|esse\s+m[êe]s|este\s+m[êe]s|por\s+m[êe]s)\b/i

// Verbos de teto/limite/alerta.
const CAP_VERB_RE =
  /\b(limit[aeiou]\w*|defini[rt]?\s+limit|alterar?\s+limit|teto|m[áa]ximo|no\s+m[áa]ximo|n[ãa]o\s+(?:podem?|posso|deve|devem)\s+passar|n[ãa]o\s+passar?\s+de|n[ãa]o\s+ultrapassa\w*|fica[rt]?\s+(?:em|no\s+m[áa]ximo)|at[ée]\s+r?\$?|gastar\s+no\s+m[áa]ximo|controlar?\s+(?:os\s+)?gastos|me\s+avis[ae]\s+(?:se|quando)\s+(?:eu\s+)?(?:cheg\w*|ating\w*|estiv\w*|pass\w*|ultrapass\w*))\b/i

const ALERT_INTRO_RE = /\bme\s+avis[ae]\s+(?:se|quando)\b/i
const ALERT_THRESHOLD_RE = /\b(ating\w*|cheg\w*|pass\w*|ultrapass\w*)\b/i

// Valor monetário (R$, "600", "5k", "6 mil", "1.000,00").
const AMOUNT_RE =
  /(?:r\$\s*)?\d{1,3}(?:[.\s]\d{3})*(?:,\d{1,2})?\b|\br\$\s*\d+\b|\b\d{2,}\s*(?:k|mil)\b|\b\d{2,}\b/i

export interface GlobalBudgetCapDetection {
  matched: boolean
  /** Conjunto de evidências disparadas, útil pra telemetria. */
  signals: {
    has_global_scope: boolean
    has_cap_verb: boolean
    has_amount: boolean
    has_category_mention: boolean
  }
}

/**
 * Retorna true quando o texto é claramente um pedido de teto global do mês
 * (gestão de orçamento que SÓ existe no app).
 *
 * Princípio: precisa de **verbo de teto + (escopo global OU sem categoria)
 * + valor**. Se há categoria explícita, devolve `matched=false` pra o
 * sistema processar como `type=budget` por categoria.
 */
export function detectGlobalBudgetCap(text: string): GlobalBudgetCapDetection {
  const t = (text || '').toLowerCase()
  const normalized = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const has_global_scope = GLOBAL_SCOPE_RE.test(t) || GLOBAL_SCOPE_RE.test(normalized)
  const has_cap_verb =
    CAP_VERB_RE.test(t)
    || CAP_VERB_RE.test(normalized)
    || ((ALERT_INTRO_RE.test(t) || ALERT_INTRO_RE.test(normalized))
      && (ALERT_THRESHOLD_RE.test(t) || ALERT_THRESHOLD_RE.test(normalized)))
  const has_amount = AMOUNT_RE.test(t) || AMOUNT_RE.test(normalized)
  const has_category_mention = CATEGORY_TOKENS.some((tok) => {
    const safe = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (tok.length <= 4 || /\s/.test(tok)) {
      return new RegExp(`(^|[^a-z])${safe}([^a-z]|$)`, 'i').test(normalized)
    }
    return normalized.includes(tok)
  })

  // Decisão de produto (12/06/2026): qualquer pedido de teto/limite de gasto,
  // com OU sem categoria, é fluxo exclusivo do app. O WhatsApp NÃO promete
  // mais "limita vestuário em 350" — usuário foi redirecionado pro app pra
  // evitar que "Limita vestuário em 450" seja interpretado como uma despesa
  // de R$ 450 em Vestuário (regressão real observada em produção).
  //
  // Mantemos `has_category_mention` no signals só pra telemetria/observabilidade.

  // Regra primária: verbo de teto + valor + escopo global do mês.
  const primary = has_cap_verb && has_amount && has_global_scope

  // Regra secundária: verbo de teto + valor em frase curta (≤120 chars).
  // Cobre "limita meus gastos em 600", "põe um teto de 5k", "no máximo 2000",
  // e agora também "limita vestuário em 450", "teto de saúde 800", etc.
  const isShort = normalized.trim().length <= 120
  const secondary = has_cap_verb && has_amount && isShort

  return {
    matched: primary || secondary,
    signals: { has_global_scope, has_cap_verb, has_amount, has_category_mention },
  }
}
