/**
 * FIELD CATALOG — Fonte ÚNICA dos campos editáveis do sistema (Fix 56.4)
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Por que existe:
 *   O Gemini já tem (a) o MAPA_DE_CAPACIDADES (o que o sistema FAZ) e
 *   (b) o CONTEXTO_ULTIMO_LANCAMENTO (o que aconteceu por último). Faltava
 *   um terceiro pilar: o que o sistema GUARDA — o vocabulário dos campos.
 *
 *   Sem esse vocabulário, "211,14 é o valor da parcela" caía em retry Zod
 *   porque a IA tentava `resolve_clarification` sem saber qual `awaiting_field`
 *   declarar. Com o catálogo, a IA tem nomes canônicos, apelidos, regras de
 *   derivação e exemplos — e decide sozinha o que extrair/editar.
 *
 * Princípio:
 *   - Declarativo: cada campo aparece UMA vez aqui e é referenciado por todo
 *     o pipeline.
 *   - Token-eficiente: 3 a 4 KB no prompt completo (alias-lite).
 *   - Aditivo: nada do prompt antigo é removido. O catálogo só soma vocabulário.
 *   - Free-form-friendly: o Gemini continua livre; nós só damos as palavras.
 */

export const FIELD_CATALOG_VERSION = '1.0.0'

export type FieldEntity =
  | 'expense'
  | 'income'
  | 'goal'
  | 'budget'
  | 'meeting'
  | 'card_invoice'

export type FieldValueType =
  | 'currency'
  | 'integer'
  | 'date'
  | 'month'
  | 'string'
  | 'enum'
  | 'reference'
  | 'duration'

export type FieldEditableIn = 'creation' | 'correction' | 'both'

export interface FieldDefinition {
  /** Nome canônico — ÚNICO por entidade. Aparece no prompt e em telemetria. */
  id: string
  /** Em qual entidade vive. */
  entity: FieldEntity
  /** Tipo lógico do valor. Guia a coerção pós-IA. */
  value_type: FieldValueType
  /** Quando esse campo pode ser editado. */
  editable_in: FieldEditableIn
  /** Apelidos naturais do PT-BR. Ordem importa: 1º é o mais idiomático. */
  aliases: string[]
  /**
   * Frase em PT-BR pra IA entender o que esse campo significa. Curto,
   * imperativo, com a regra de derivação se houver.
   */
  description_for_ai: string
  /**
   * Regras de derivação que mudam OUTROS campos quando esse muda. Cada item
   * é uma frase que o pipeline imprime no prompt e o `applyLastEntryEdit`
   * sabe executar (lookup por id). Ex: "amount = installment_amount × installments".
   */
  derivations?: string[]
  /** Frases reais que o usuário usa — golden set pro Gemini. */
  examples_user_says: string[]
  /** Quando true, o campo é obrigatório no recibo final. */
  required?: boolean
}

// ────────────────────────────────────────────────────────────────────────────
// EXPENSE / INCOME (compartilham 90% dos campos)
// ────────────────────────────────────────────────────────────────────────────

const EXPENSE_FIELDS: FieldDefinition[] = [
  {
    id: 'description',
    entity: 'expense',
    value_type: 'string',
    editable_in: 'both',
    required: true,
    aliases: ['descrição', 'descricao', 'título', 'titulo', 'nome', 'item', 'compra', 'gasto', 'do que', 'o que foi'],
    description_for_ai:
      'Texto livre que identifica a transação. Quando o usuário corrige ("era ifood não uber"), substitua sem mexer no resto.',
    examples_user_says: [
      'muda a descrição pra ifood',
      'isso foi mercado livre não amazon',
      'troca o nome pra uber pool',
    ],
  },
  {
    id: 'amount',
    entity: 'expense',
    value_type: 'currency',
    editable_in: 'both',
    required: true,
    aliases: ['valor', 'valor total', 'preço', 'preco', 'custou', 'custo', 'total', 'quanto'],
    description_for_ai:
      'Valor TOTAL da despesa em BRL. Em compras parceladas, é a soma das parcelas (amount = installment_amount × installments). Quando o usuário diz só "valor" sem qualificar e a compra é parcelada, prefira interpretar como amount total; se ele disser "valor da parcela", use installment_amount.',
    examples_user_says: ['muda pra 35', 'era 200 e não 211', 'o total é 4400'],
  },
  {
    id: 'installment_amount',
    entity: 'expense',
    value_type: 'currency',
    editable_in: 'both',
    aliases: [
      'valor da parcela',
      'valor parcelado',
      'cada parcela',
      'a parcela é',
      'a parcela ficou',
      'parcela de',
    ],
    description_for_ai:
      'Valor de UMA parcela individual. Quando o usuário diz "a parcela é X", recalcule amount = X × installments. Não confunda com amount.',
    derivations: ['amount = installment_amount × installments'],
    examples_user_says: [
      '211,14 é o valor da parcela',
      'a parcela ficou em 35',
      'cada parcela é 100',
    ],
  },
  {
    id: 'installments',
    entity: 'expense',
    value_type: 'integer',
    editable_in: 'both',
    aliases: [
      'parcelas', 'em x vezes', 'parcelado em', 'dividido em',
      'é o total mas em', 'esse valor é o total',
    ],
    description_for_ai:
      'Quantidade total de parcelas (1 = à vista). ESCOPO: só é alvo de EDIÇÃO quando existe <CONTEXTO_ULTIMO_LANCAMENTO> ativo; numa mensagem nova, parcelamento é atributo do lançamento sendo criado, não correção. Quando o usuário diz "esse valor é o total, foi em Nx" ou "parcelado em N", o valor TOTAL não muda — o sistema recalcula automaticamente installment_amount = amount / installments e cria as parcelas faltantes (compra 1× vira Nx). Use SEMPRE field=installments, NUNCA amount_mode.',
    derivations: ['installment_amount = amount / installments', 'cria parcelas 2..N em contas_pagar'],
    examples_user_says: [
      'muda pra 21x',
      'são 12 parcelas',
      'parcela em 6',
      'esse valor é o total, mas foi feito em 12x',
      'foi parcelado em 10',
    ],
  },
  {
    id: 'purchase_date',
    entity: 'expense',
    value_type: 'date',
    editable_in: 'both',
    aliases: ['data da compra', 'data de compra', 'comprei em', 'foi em', 'no dia'],
    description_for_ai:
      'Data em que a compra foi feita (YYYY-MM-DD). Em cartão de crédito, recalcula billing_month via janela do cartão. Default: hoje.',
    derivations: ['billing_month = calcularFaturaPorData(purchase_date, card)'],
    examples_user_says: ['foi ontem', 'comprei dia 15', 'isso foi em março'],
  },
  {
    id: 'due_date',
    entity: 'expense',
    value_type: 'date',
    editable_in: 'both',
    aliases: ['vencimento', 'vence', 'data de vencimento', 'pra pagar dia', 'vence em'],
    description_for_ai:
      'Data em que a despesa precisa ser paga (YYYY-MM-DD). Em cartão de crédito é a data de vencimento da fatura — geralmente derivada de billing_month.',
    examples_user_says: ['muda o vencimento pra dia 10', 'vence dia 5', 'pra pagar em 15/02'],
  },
  {
    id: 'payment_date',
    entity: 'expense',
    value_type: 'date',
    editable_in: 'correction',
    aliases: ['paguei em', 'data do pagamento', 'data de pagamento', 'quitei em'],
    description_for_ai:
      'Quando a despesa foi efetivamente paga. Marca status=pago.',
    examples_user_says: ['paguei hoje', 'paguei ontem', 'quitei dia 3'],
  },
  {
    id: 'card',
    entity: 'expense',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['cartão', 'cartao', 'no cartão', 'pelo cartão', 'no nubank', 'no itaú'],
    description_for_ai:
      'Nome/apelido do cartão de crédito usado. Bate contra <CARTÕES_DO_ORG>. Quando muda, recalcula billing_month.',
    derivations: ['billing_month = calcularFaturaPorData(purchase_date, card)'],
    examples_user_says: ['põe no itaú', 'foi no nubank', 'troca pro inter'],
  },
  {
    id: 'account',
    entity: 'expense',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['conta', 'banco', 'na conta', 'pelo banco', 'pix do', 'débito do'],
    description_for_ai:
      'Conta bancária (não cartão de crédito). Usado em despesas pagas por PIX/débito. Mutuamente exclusivo com card.',
    examples_user_says: ['paguei pelo pix do itaú', 'débito do bradesco', 'na conta do santander'],
  },
  {
    id: 'category',
    entity: 'expense',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['categoria', 'classifica como', 'categoriza como', 'é da categoria'],
    description_for_ai:
      'Categoria L1 (Alimentação, Moradia, Transporte, etc). Slug normalizado. Não invente — pegue da lista do org.',
    examples_user_says: ['categoria mercado', 'isso é alimentação', 'classifica como transporte'],
  },
  {
    id: 'subcategory',
    entity: 'expense',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['subcategoria', 'sub', 'tipo', 'detalhe da categoria'],
    description_for_ai:
      'Subcategoria L2 dentro da categoria L1. Ex: Alimentação > Mercado, Transporte > Uber.',
    examples_user_says: ['subcategoria mercado', 'tipo uber', 'sub é hortifruti'],
  },
  {
    id: 'billing_month',
    entity: 'expense',
    value_type: 'month',
    editable_in: 'both',
    aliases: [
      'fatura',
      'fatura de',
      'mês da fatura',
      'mes da fatura',
      'pra fatura de',
      'na fatura de',
      'joga pra fatura',
      'competência',
      'competencia',
    ],
    description_for_ai:
      'Mês de competência da fatura do cartão (YYYY-MM). Pode ser editado SEM mudar purchase_date — útil pra ajustar fatura sem alterar a data real da compra.',
    examples_user_says: [
      'joga pra fatura de janeiro',
      'isso é fatura de fevereiro',
      'muda pra fatura de março',
    ],
  },
  {
    id: 'recurrence',
    entity: 'expense',
    value_type: 'enum',
    editable_in: 'creation',
    aliases: ['recorrente', 'todo mês', 'mensal', 'fixa', 'fixo'],
    description_for_ai:
      'Marca se é despesa recorrente (mensal). Não confundir com installments (parcelado é finito; recorrente é infinito).',
    examples_user_says: ['é todo mês', 'transforma em mensal', 'fixa essa'],
  },
  {
    id: 'notes',
    entity: 'expense',
    value_type: 'string',
    editable_in: 'both',
    aliases: ['observação', 'observacao', 'obs', 'nota', 'comentário', 'comentario'],
    description_for_ai: 'Anotação livre opcional. Não afeta cálculos.',
    examples_user_says: ['adiciona obs viagem trabalho', 'nota: reembolsável'],
  },
]

const INCOME_FIELDS: FieldDefinition[] = [
  {
    id: 'description',
    entity: 'income',
    value_type: 'string',
    editable_in: 'both',
    required: true,
    aliases: ['descrição', 'descricao', 'título', 'titulo', 'nome', 'fonte', 'origem'],
    description_for_ai: 'Texto que identifica a receita.',
    examples_user_says: ['era salário', 'muda pra freelance'],
  },
  {
    id: 'amount',
    entity: 'income',
    value_type: 'currency',
    editable_in: 'both',
    required: true,
    aliases: ['valor', 'valor total', 'recebi', 'entrou', 'caiu'],
    description_for_ai: 'Valor TOTAL da receita em BRL.',
    examples_user_says: ['muda pra 5000', 'foi 3500'],
  },
  {
    id: 'category',
    entity: 'income',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['categoria', 'tipo'],
    description_for_ai: 'Categoria da receita (Salário, Freelance, Investimentos...).',
    examples_user_says: ['categoria salário', 'tipo freelance'],
  },
  {
    id: 'date',
    entity: 'income',
    value_type: 'date',
    editable_in: 'both',
    aliases: ['data', 'recebi em', 'caiu em', 'no dia'],
    description_for_ai: 'Data do recebimento (YYYY-MM-DD).',
    examples_user_says: ['recebi ontem', 'caiu dia 5'],
  },
  {
    id: 'account',
    entity: 'income',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['conta', 'banco', 'caiu no'],
    description_for_ai: 'Conta onde a receita entrou.',
    examples_user_says: ['caiu no itaú', 'na conta do nubank'],
  },
]

// ────────────────────────────────────────────────────────────────────────────
// GOAL (Sonhos / Metas)
// ────────────────────────────────────────────────────────────────────────────

const GOAL_FIELDS: FieldDefinition[] = [
  {
    id: 'title',
    entity: 'goal',
    value_type: 'string',
    editable_in: 'both',
    required: true,
    aliases: ['nome do sonho', 'sonho', 'meta', 'título', 'titulo'],
    description_for_ai: 'Nome do sonho/meta. Ex: "Viagem Europa", "Geladeira nova".',
    examples_user_says: ['cria meta viagem', 'muda nome pra geladeira'],
  },
  {
    id: 'target_amount',
    entity: 'goal',
    value_type: 'currency',
    editable_in: 'both',
    required: true,
    aliases: ['valor da meta', 'preciso juntar', 'alvo', 'valor final', 'valor total'],
    description_for_ai: 'Valor TOTAL a ser alcançado (âncora). Ex: 15000 pra viagem.',
    examples_user_says: ['preciso juntar 15 mil', 'alvo é 20000'],
  },
  {
    id: 'initial_amount',
    entity: 'goal',
    value_type: 'currency',
    editable_in: 'creation',
    aliases: ['já tenho', 'ja tenho', 'inicial', 'guardado'],
    description_for_ai: 'Valor já guardado no momento da criação. Vira 1º aporte.',
    examples_user_says: ['já tenho 2 mil', 'inicial 500'],
  },
  {
    id: 'monthly_amount',
    entity: 'goal',
    value_type: 'currency',
    editable_in: 'correction',
    aliases: ['aporte', 'mensal', 'todo mês guardo', 'consigo guardar', 'consigo poupar'],
    description_for_ai: 'Quanto o usuário aporta por mês. Define ritmo da meta.',
    examples_user_says: ['guardo 500 por mês', 'aporte de 1000'],
  },
  {
    id: 'deadline_months',
    entity: 'goal',
    value_type: 'integer',
    editable_in: 'both',
    aliases: ['prazo', 'em quantos meses', 'até quando', 'meses', 'pra daqui'],
    description_for_ai: 'Prazo em meses a partir de hoje pra atingir a meta.',
    examples_user_says: ['em 12 meses', 'pra daqui a 1 ano', 'prazo 6 meses'],
  },
  {
    id: 'category',
    entity: 'goal',
    value_type: 'enum',
    editable_in: 'both',
    aliases: ['categoria', 'tipo'],
    description_for_ai:
      'Categoria semântica: savings, debt, investment, purchase, emergency, travel, education, health, other.',
    examples_user_says: ['categoria viagem', 'tipo emergência'],
  },
]

// ────────────────────────────────────────────────────────────────────────────
// BUDGET (Orçamentos)
// ────────────────────────────────────────────────────────────────────────────

const BUDGET_FIELDS: FieldDefinition[] = [
  {
    id: 'category',
    entity: 'budget',
    value_type: 'reference',
    editable_in: 'both',
    required: true,
    aliases: ['categoria', 'pra categoria', 'em'],
    description_for_ai: 'Categoria L1 do orçamento.',
    examples_user_says: ['orçamento de mercado', 'limite em alimentação'],
  },
  {
    id: 'subcategory',
    entity: 'budget',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['subcategoria', 'sub'],
    description_for_ai: 'Subcategoria L2 (opcional). Quando ausente, orçamento é por L1.',
    examples_user_says: ['só pra hortifruti', 'sub uber'],
  },
  {
    id: 'limit_amount',
    entity: 'budget',
    value_type: 'currency',
    editable_in: 'both',
    required: true,
    aliases: ['limite', 'teto', 'máximo', 'maximo', 'no máximo', 'até'],
    description_for_ai: 'Limite mensal em BRL.',
    examples_user_says: ['limite 800', 'no máximo 1500', 'teto 2000'],
  },
  {
    id: 'period',
    entity: 'budget',
    value_type: 'enum',
    editable_in: 'creation',
    aliases: ['periodicidade', 'mensal'],
    description_for_ai: 'Período. Hoje só monthly é suportado.',
    examples_user_says: ['mensal'],
  },
]

// ────────────────────────────────────────────────────────────────────────────
// MEETING / EVENT (Google Calendar — declarativo agora, integração futura)
// ────────────────────────────────────────────────────────────────────────────

const MEETING_FIELDS: FieldDefinition[] = [
  {
    id: 'meeting_title',
    entity: 'meeting',
    value_type: 'string',
    editable_in: 'both',
    required: true,
    aliases: ['reunião', 'reuniao', 'evento', 'compromisso', 'título da reunião'],
    description_for_ai: 'Título da reunião/compromisso.',
    examples_user_says: ['reunião com cliente', 'evento aniversário'],
  },
  {
    id: 'meeting_datetime',
    entity: 'meeting',
    value_type: 'date',
    editable_in: 'both',
    required: true,
    aliases: ['data', 'horário', 'horario', 'quando', 'às', 'as', 'dia'],
    description_for_ai:
      'Data e hora do evento (ISO 8601 com hora). Aceita "sexta às 15", "amanhã 14h".',
    examples_user_says: ['sexta às 15', 'amanhã 10h', 'dia 20 às 14:30'],
  },
  {
    id: 'meeting_duration',
    entity: 'meeting',
    value_type: 'duration',
    editable_in: 'both',
    aliases: ['duração', 'duracao', 'duração de', 'até', 'por', 'horas'],
    description_for_ai: 'Duração em minutos. Default: 60.',
    examples_user_says: ['1 hora', '30 min', 'duração 2h'],
  },
  {
    id: 'meeting_attendees',
    entity: 'meeting',
    value_type: 'string',
    editable_in: 'both',
    aliases: ['com', 'participantes', 'convidados'],
    description_for_ai: 'Lista de participantes (texto livre por enquanto).',
    examples_user_says: ['com a maria', 'convida joão e ana'],
  },
  {
    id: 'meeting_location',
    entity: 'meeting',
    value_type: 'string',
    editable_in: 'both',
    aliases: ['local', 'lugar', 'onde', 'no', 'em'],
    description_for_ai: 'Local físico ou link de videoconferência.',
    examples_user_says: ['no escritório', 'meet link', 'lugar starbucks'],
  },
  {
    id: 'meeting_notes',
    entity: 'meeting',
    value_type: 'string',
    editable_in: 'both',
    aliases: ['nota', 'observação', 'observacao', 'obs', 'pauta'],
    description_for_ai: 'Anotações ou pauta da reunião.',
    examples_user_says: ['pauta: revisão Q1', 'obs: levar laptop'],
  },
]

// ────────────────────────────────────────────────────────────────────────────
// CARD INVOICE (Fatura — campo agregador)
// ────────────────────────────────────────────────────────────────────────────

const CARD_INVOICE_FIELDS: FieldDefinition[] = [
  {
    id: 'card_name',
    entity: 'card_invoice',
    value_type: 'reference',
    editable_in: 'both',
    aliases: ['cartão', 'cartao', 'do cartão'],
    description_for_ai: 'Nome do cartão dono da fatura.',
    examples_user_says: ['fatura do nubank', 'cartão itaú'],
  },
  {
    id: 'billing_month',
    entity: 'card_invoice',
    value_type: 'month',
    editable_in: 'both',
    aliases: ['mês da fatura', 'mes da fatura', 'fatura de', 'competência'],
    description_for_ai: 'Mês de competência da fatura (YYYY-MM).',
    examples_user_says: ['fatura de janeiro', 'competência fevereiro'],
  },
  {
    id: 'invoice_total',
    entity: 'card_invoice',
    value_type: 'currency',
    editable_in: 'correction',
    aliases: ['total da fatura', 'valor da fatura', 'fechou em'],
    description_for_ai: 'Total fechado da fatura em BRL.',
    examples_user_says: ['fatura fechou em 4500', 'total 3200'],
  },
]

// ────────────────────────────────────────────────────────────────────────────
// CATÁLOGO COMPLETO + HELPERS
// ────────────────────────────────────────────────────────────────────────────

export const FIELD_CATALOG: FieldDefinition[] = [
  ...EXPENSE_FIELDS,
  ...INCOME_FIELDS,
  ...GOAL_FIELDS,
  ...BUDGET_FIELDS,
  ...MEETING_FIELDS,
  ...CARD_INVOICE_FIELDS,
]

/** Lista plana de todos os field_id válidos (pra validação Zod). */
export const ALL_FIELD_IDS: ReadonlyArray<string> = Array.from(
  new Set(FIELD_CATALOG.map((f) => f.id)),
)

/** Lookup por (entity, id). Determinístico, O(1) após cache. */
const _byEntityId = new Map<string, FieldDefinition>()
for (const f of FIELD_CATALOG) {
  _byEntityId.set(`${f.entity}:${f.id}`, f)
}
export function getField(entity: FieldEntity, id: string): FieldDefinition | undefined {
  return _byEntityId.get(`${entity}:${id}`)
}

/** Devolve todos os campos de uma entidade. */
export function getFieldsForEntity(entity: FieldEntity): FieldDefinition[] {
  return FIELD_CATALOG.filter((f) => f.entity === entity)
}

/**
 * Match por alias — usado pelo pipeline pra inferir field_id quando o Gemini
 * devolve `resolve_clarification` sem `awaiting_field`. Faz NFD-normalize +
 * lowercase + busca substring de cada alias. Determinístico, sem regex pesada.
 *
 * Devolve o PRIMEIRO match (alias mais específico/longo vence porque ordenamos
 * por tamanho decrescente). Restringe ao escopo de uma entidade pra reduzir
 * ambiguidade entre, ex: `category` (expense) e `category` (goal).
 */
function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
}

interface AliasIndexEntry {
  fieldId: string
  alias: string
  aliasNorm: string
}

const _aliasIndex = new Map<FieldEntity, AliasIndexEntry[]>()
for (const f of FIELD_CATALOG) {
  const arr = _aliasIndex.get(f.entity) ?? []
  for (const alias of f.aliases) {
    arr.push({ fieldId: f.id, alias, aliasNorm: normalize(alias) })
  }
  _aliasIndex.set(f.entity, arr)
}
// Sort: alias mais longo primeiro (match mais específico vence).
for (const arr of _aliasIndex.values()) {
  arr.sort((a, b) => b.aliasNorm.length - a.aliasNorm.length)
}

export function findFieldByAlias(
  text: string,
  entity: FieldEntity,
): { field_id: string; matched_alias: string } | null {
  const norm = normalize(text)
  const list = _aliasIndex.get(entity) ?? []
  for (const entry of list) {
    if (norm.includes(entry.aliasNorm)) {
      return { field_id: entry.fieldId, matched_alias: entry.alias }
    }
  }
  return null
}

/**
 * Devolve o conjunto único de tokens (palavras únicas) que aparecem em qualquer
 * alias do catálogo. Usado pelo `semantic-normalizer` pra evitar pluralização
 * de termos do vocabulário (ex: "parcela" não vira "parcelas").
 */
const _aliasTokens = new Set<string>()
for (const f of FIELD_CATALOG) {
  for (const alias of f.aliases) {
    for (const tok of normalize(alias).split(/\s+/)) {
      if (tok.length >= 4) _aliasTokens.add(tok)
    }
  }
}
export function getCatalogTokens(): ReadonlySet<string> {
  return _aliasTokens
}
