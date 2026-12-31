/**
 * MAPA DE CAPACIDADES (Capability Map) — Gemini ↔ Sistema
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Fonte ÚNICA de verdade do que o sistema sabe executar via WhatsApp.
 *
 * - Gemini consulta como referência única ao decidir o que devolver.
 * - Pipeline usa como contrato de execução (findCapabilityForIntent).
 * - Validador de boot impede drift entre este mapa e os enums dos contratos.
 *
 * Cada entrada descreve UMA capacidade: gatilhos, payload, regras de
 * comportamento e o que o backend executa. Cobre 4 famílias:
 *
 *   1. Operações financeiras (registro, edição, cancelamento)
 *   2. Consultas (saldo, faturas, capability_question)
 *   3. Metas e Orçamentos (Axia Proativa)
 *   4. Personalidade resiliente (smalltalk: greeting, flerte, insulto, etc.)
 *
 * Quando adicionar capacidade nova:
 *   1. Adicione a entrada aqui.
 *   2. Garanta que `intent_action` (se houver) está no enum do contrato.
 *   3. Garanta que o handler em pipeline/execute.ts existe.
 *   4. Rode `deno test process-whatsapp/capability_map_test.ts`.
 */

import type { Intent } from '../../process-whatsapp/contracts/intent.ts'

export type CapabilityCategory =
  | 'finance'
  | 'edit'
  | 'cancel'
  | 'query'
  | 'goal'
  | 'budget'
  | 'social'
  | 'escalation'
  | 'resolution'
  | 'preferences'
  | 'media'
  | 'app_only'

/**
 * Onde a capacidade VIVE. É isso que o prompt usa pra separar
 * "eu faço aqui pelo WhatsApp" de "isso é no app" — sem lista paralela
 * escrita à mão (que desincroniza).
 */
export type CapabilitySurface = 'whatsapp' | 'app_only' | 'both'

export interface Capability {
  /** ID único e estável (snake_case com namespace por família). */
  id: string
  category: CapabilityCategory
  /** Onde vive. Ausente = 'whatsapp' (compatibilidade). */
  surface?: CapabilitySurface
  /** URL canônica quando a capacidade exige (ou permite) o app. */
  app_url?: string
  /** Atalho real por WhatsApp quando existir — o que a Axia pode oferecer. */
  whatsapp_shortcut?: string
  /** Tipo de intent que essa capacidade produz. Ausente em `app_only`. */
  intent_type?: Intent['type']

  /** Quando type='action', qual valor de `action`. */
  intent_action?: string
  /** Quando type='smalltalk', qual subtype. */
  intent_subtype?: string
  /** Quando type='query', qual topic. */
  intent_topic?: string
  /** Frases reais (PT-BR) que disparam essa capacidade. */
  trigger_examples: string[]
  /** Campos obrigatórios na resposta do Gemini. */
  required_payload: string[]
  /** Campos opcionais. */
  optional_payload: string[]
  /** Regras de comportamento (DEVE/NÃO DEVE) — em PT-BR, imperativo. */
  behavior_rules: string[]
  /** O que o backend executa quando recebe essa intent. (1 linha) */
  system_executes: string
  /** Quando a capacidade exige escalonamento pro app (Magic Link). */
  escalation_rule?: string
  /**
   * Fix 34 — Frases que o BOT sugere ao usuário (em footers, alertas, recibos).
   * Usado pra:
   *   (a) auto-injeção no prompt do Gemini via capabilityMapRenderer
   *   (b) blindagem do Invariante 8 via suggested_phrases_have_intent_test
   *   (c) fonte única — quem renderiza UI importa daqui (sem hardcode)
   *
   * Suporte a interpolação: use `{categoria}`, `{cartao}`, `{valor}` etc;
   * `getSuggestedPhrases()` substitui pelas variáveis reais.
   *
   * Toda frase aqui DEVE ter few-shot equivalente em `intent-prompt.ts`.
   * O `nlp_self_feeding_test` valida bidirecional.
   */
  suggested_phrases?: string[]
  /**
   * Fix 34 — Estratégia quando Gemini retorna `confidence < 0.6`:
   *
   *   - `clarify_first`: SEMPRE pergunta antes de agir.
   *     Use em ações destrutivas/irreversíveis (cancel, delete, edit_card).
   *
   *   - `try_with_undo`: executa a ação E oferece "desfazer" no recibo.
   *     Use em ações reversíveis com baixo custo (register, edit categoria).
   *
   *   - `ask_micro`: micro-pergunta única e específica do domínio.
   *     Use em consultas/budget/goal onde clarificar é cheap e não há risco.
   *
   * Quando ausente, default = `ask_micro` (mais conservador).
   * O `lowConfidenceResolver` consome esse campo.
   */
  low_confidence_strategy?: 'clarify_first' | 'try_with_undo' | 'ask_micro'
}


// ────────────────────────────────────────────────────────────────────────────
// FINANCE (8) — registro de lançamentos
// ────────────────────────────────────────────────────────────────────────────

const FINANCE: Capability[] = [
  {
    id: 'finance.expense_record',
    category: 'finance',
    intent_type: 'expense',
    trigger_examples: [
      'gastei 50 no ifood',
      'paguei 1200 de aluguel',
      '350 mercado nubank',
      'almoço 35 hoje',
    ],
    required_payload: ['amount', 'description'],
    optional_payload: ['category', 'subcategory', 'card', 'installments', 'date'],
    behavior_rules: [
      'category SEMPRE preenchida (mínimo "Outros") quando inferível.',
      'card SEMPRE preenchida quando o texto bate com <CARTÕES_DO_ORG>.',
      'NUNCA gere clarification se valor + descrição existem — registre com confidence baixa se incerto.',
      'date no formato YYYY-MM-DD; ausente = hoje (regra de datas no prompt).',
    ],
    system_executes: 'Insere em contas_pagar, atualiza last_entry, devolve card de confirmação.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'finance.expense_installments',
    category: 'finance',
    intent_type: 'expense',
    trigger_examples: [
      'comprei celular 4500 em 10x no inter',
      'parcelei sofá em 12 vezes 2400',
      'tv 3000 em 6x cartão',
    ],
    required_payload: ['amount', 'description', 'installments'],
    optional_payload: ['category', 'card', 'date'],
    behavior_rules: [
      'amount = valor TOTAL da compra (não por parcela), salvo se usuário disser "parcela de X".',
      'installments entre 2 e 48.',
      'Se texto disser "parcela de X em N vezes" → amount = X * N (regra de parcelamento).',
    ],
    system_executes: 'Insere N linhas em contas_pagar com numero_parcela 1..N e billing_month sequencial.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'finance.income_record',
    category: 'finance',
    intent_type: 'income',
    trigger_examples: [
      'recebi 5000 de salário',
      'entrou 800 freelance',
      'caiu 1200 do cliente',
    ],
    required_payload: ['amount', 'description'],
    optional_payload: ['category', 'date'],
    behavior_rules: [
      'Verbos "recebi", "entrou", "caiu", "ganhei" → income (nunca expense).',
      'category default = "Outros" se não inferível.',
    ],
    system_executes: 'Insere em contas_receber, atualiza last_entry.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'finance.batch_record',
    category: 'finance',
    intent_type: 'batch',
    trigger_examples: [
      'lança: 50 ifood, 30 uber, 200 farmácia',
      'gastei hoje: 80 mercado, 25 padaria, 15 estacionamento',
      'recebi 3000 salário e paguei 500 aluguel',
    ],
    required_payload: ['items'],
    optional_payload: [],
    behavior_rules: [
      'items entre 2 e 24.',
      'Cada item segue regras de expense/income individual.',
      'NUNCA invente itens que não estão no texto (regras B1-B4 de ancoragem).',
      'Se 3+ itens com baixa confidence → backend escala pra revisão.',
    ],
    system_executes: 'Insere todos os items, devolve resumo + Magic Link de revisão se needs_review.',
    escalation_rule: 'Batch com 3+ itens ambíguos → review session via Magic Link.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'finance.consolidate_batch',
    category: 'finance',
    intent_type: 'consolidate_batch',
    trigger_examples: [
      'na verdade era 1 conta só de 272',
      'apaga esses 6, era 1 pagamento de 89',
    ],
    required_payload: ['replacement'],
    optional_payload: ['target_batch_ref', 'ids', 'reason'],
    behavior_rules: [
      'Só dispare com <CONTEXTO_LOTE_RECENTE> ativo ou IDs do contexto.',
      'replacement = expense/income real do texto; nunca soma dos cancelados.',
      'Se faltar valor/descrição do substituto → clarification.',
    ],
    system_executes: 'Cancela N itens do lote (audit) e grava 1 via executor canônico.',
    low_confidence_strategy: 'clarify_first',
  },
]

// ────────────────────────────────────────────────────────────────────────────
// EDIT (5) — edição de lançamentos existentes
// ────────────────────────────────────────────────────────────────────────────

const EDIT: Capability[] = [
  {
    id: 'edit.last_field',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'edit_last_field',
    trigger_examples: [
      'muda a categoria pra alimentação',
      'na verdade é 80 reais, não 50',
      'troca o cartão pro inter',
      'aquele gasto era do dia 20',
      'altera categoria e subcategoria',
    ],
    required_payload: ['payload.field', 'payload.value'],
    optional_payload: [],
    behavior_rules: [
      'SÓ use se <LANCAMENTO_ATIVO> existir no contexto.',
      'field ∈ {category, subcategory, amount, date, card, description}.',
      'Se valor ambíguo ("muda categoria" sem novo valor) → clarification awaiting_field=last_entry_<field>.',
      'Se 3+ campos pedidos na mesma mensagem → escalate_to_app.',
    ],
    system_executes: 'UPDATE no last_entry_id, devolve diff Antes→Depois.',
    escalation_rule: '2 tentativas falhadas OU 3+ campos juntos → Magic Link pro app.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'edit.batch_item_field',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'edit_batch_item_field',
    trigger_examples: [
      'no segundo item troca pra mercado',
      'o terceiro era 80',
      'item 1 categoria alimentação',
    ],
    required_payload: ['payload.item_index', 'payload.field', 'payload.value'],
    optional_payload: [],
    behavior_rules: [
      'SÓ use durante <CONTEXTO_BATCH_ATIVO>.',
      'item_index é 1-based (humano).',
      'Fix 32 Parte A: aplica DIRETO no draft pra campos safe (category, subcategory, amount_total, installments, description, cancel) — sem Magic Link. Campos pesados (card, due_date, billing_month) seguem escalando.',
      'Se usuário pedir 3+ edições → escalate_to_app com Magic Link de revisão.',
    ],
    system_executes: 'UPDATE no item N do batch ativo, atualiza preview.',
    escalation_rule: '3+ edições no mesmo batch → review session.',
    low_confidence_strategy: 'try_with_undo',
    suggested_phrases: [
      'item {n} é {categoria}',
      'muda o do {cartao} pra {valor}',
      'tira o {posicao}',
    ],
  },
  {
    id: 'edit.batch_items_composite',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'edit_batch_items_composite',
    trigger_examples: [
      'item 2 é alimentação, item 3 é moradia, item 4 é salário',
      '#2 alimentação delivery, #3 moradia aluguel',
      'muda item 2 pra X e item 3 pra Y',
    ],
    required_payload: ['payload.actions'],
    optional_payload: [],
    behavior_rules: [
      'SÓ use durante <CONTEXTO_BATCH_ATIVO>.',
      'Fix 41 — Concierge Direto: aplica edições em LOOP sequencial via applyBatchDraftEdit.',
      'item_index é 0-based no payload (já convertido pelo parser).',
      'Limite arquitetural: 5 edições por mensagem. Acima disso → magic link.',
      'Após o loop, se TODOS os itens do batch ficaram prontos (categoria + subcategoria), comita imediatamente via finalizeBatchAutoRegisterHandoff.',
      'Se sobrou item incompleto, mantém draft e dispara microergunta cirúrgica do primeiro pendente.',
    ],
    system_executes: 'Loop applyBatchDraftEdit + commit imediato (se 100% pronto) + magic link condicional.',
    escalation_rule: 'Batch ≥6 itens OU item incompleto após edits → magic link na resposta.',
    low_confidence_strategy: 'try_with_undo',
    suggested_phrases: [
      'item {n1} é {x}, item {n2} é {y}',
      '#{n1} {x}, #{n2} {y}',
    ],
  },
  {
    id: 'edit.batch_all_items_category',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'edit_batch_all_items_category',
    trigger_examples: [
      'tudo pra alimentação',
      'categoria pessoal',
    ],
    required_payload: ['payload.category'],
    optional_payload: ['payload.classification_source'],
    behavior_rules: [
      'SÓ use com batch_draft ativo.',
      'Fix 42B: aplica MESMA categoria a TODOS itens (loop).',
    ],
    system_executes: 'Loop applyBatchDraftEdit + auto-create se user_explicit.',
    escalation_rule: 'N/A',
    low_confidence_strategy: 'try_with_undo',
    suggested_phrases: ['tudo pra {categoria}'],
  },
  {
    id: 'edit.recategorize_recent',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'recategorize_recent',
    trigger_examples: [
      'muda categoria do último pra alimentação',
      'os 3 últimos são moradia',
      'todos do nubank de hoje pra geral',
      'as últimas do mercado pra hortifruti',
    ],
    required_payload: ['payload.scope', 'payload.new_category'],
    optional_payload: ['payload.new_subcategory', 'payload.card_hint', 'payload.supplier_hint', 'payload.day', 'payload.n'],
    behavior_rules: [
      'scope ∈ {last_one, last_n, by_card, by_supplier, by_day}.',
      'Resolve candidatos nas últimas 10 entradas.',
      'Aprende silenciosamente (atualiza classification_rules).',
    ],
    system_executes: 'Bulk UPDATE em contas_pagar/receber, devolve resumo "X transações reclassificadas".',
    low_confidence_strategy: 'try_with_undo',
    suggested_phrases: [
      'substitua a categoria de {categoria}',
      'muda essas compras pra {nova_categoria}',
    ],
  },
  {
    id: 'edit.multi_recategorize',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'multi_recategorize',
    trigger_examples: [
      'categoria do inter é gastos gerais e do nubank é moradia',
      'os do mercado pra alimentação e os do uber pra transporte',
    ],
    required_payload: ['payload.operations'],
    optional_payload: [],
    behavior_rules: [
      'operations: array de até 5 operações com mesmo schema de recategorize_recent.',
      'Mais de 5 operações → escalate_to_app.',
    ],
    system_executes: 'Executa N operações sequenciais, resumo agregado.',
    escalation_rule: '6+ operações → Magic Link.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'edit.undo_recategorize',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'undo_recategorize',
    trigger_examples: [
      'desfaz essa última',
      'volta a categoria',
      'cancela essa reclassificação',
    ],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'SÓ funciona até 60s após o último recategorize_recent/multi_recategorize.',
      'Fora dessa janela → resposta "não consigo desfazer mais, edita manualmente".',
    ],
    system_executes: 'Reverte o último batch de reclassificação registrado.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'edit.last_alias',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'edit_last',
    trigger_examples: ['edita o último', 'altera aquele último'],
    required_payload: ['action'],
    optional_payload: ['payload'],
    behavior_rules: ['Alias legacy de edit.last_field; prefira edit_last_field quando souber o campo.'],
    system_executes: 'Roteia pro mesmo handler de edit_last_field.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'edit.change_category',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'change_category',
    trigger_examples: ['muda categoria do último pra X', 'troca pra alimentação', 'lança como lazer'],
    required_payload: ['action', 'payload.new_value'],
    optional_payload: ['payload.target_field'],
    behavior_rules: ['target_field="subcategoria" se usuário disse "subcategoria" explicitamente; senão omita.'],
    system_executes: 'UPDATE categoria/subcategoria do last_entry + aprende regra.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'edit.change_card',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'change_card',
    trigger_examples: ['troca o cartão pro nubank', 'foi no inter', 'muda pro xp'],
    required_payload: ['action', 'payload.new_value'],
    optional_payload: [],
    behavior_rules: ['Use quando há last_entry e usuário menciona outro cartão.'],
    system_executes: 'UPDATE cartao_id do last_entry, recalcula billing_month.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'edit.undo_generic',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'undo',
    trigger_examples: ['desfaz', 'volta', 'cancela isso'],
    required_payload: ['action'],
    optional_payload: [],
    behavior_rules: ['Genérico: tenta desfazer o último estado mutável (registro, edição ou reclassificação).'],
    system_executes: 'Roteia pra cancel_last ou undo_recategorize conforme contexto.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'edit.select_active_item',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'select_active_item',
    trigger_examples: ['o segundo', 'aquele do nubank', 'o de transporte'],
    required_payload: ['action'],
    optional_payload: ['reference', 'payload.hint'],
    behavior_rules: ['SÓ use durante <CONTEXTO_BATCH_ATIVO> ou ambiguidade entre múltiplos candidatos.'],
    system_executes: 'Marca item N como ativo no estado da conversa.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'edit.resolve_ambiguity',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'resolve_ambiguity',
    trigger_examples: ['é descrição', 'é categoria mesmo', 'é total'],
    required_payload: ['action', 'payload'],
    optional_payload: [],
    behavior_rules: ['Use pra resolver ambiguidades ativas (descrição vs categoria, total vs parcela).'],
    system_executes: 'Aplica resolução no campo ambíguo do estado ativo.',
  },
  {
    id: 'edit.change_subcategory',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'change_subcategory',
    trigger_examples: ['põe em hortifruti', 'a subcategoria é gás', 'isso é clt'],
    required_payload: ['action', 'payload.new_value'],
    optional_payload: [],
    behavior_rules: ['Use quando o usuário nomeia a SUBcategoria (L2) do last_entry.'],
    system_executes: 'UPDATE subcategoria do last_entry + aprende regra.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'edit.change_date',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'change_date',
    trigger_examples: ['foi ontem', 'muda pro dia 10', 'vence dia 25'],
    required_payload: ['action', 'payload.new_value'],
    optional_payload: ['payload.target_field'],
    behavior_rules: ['target_field distingue data de compra de data de vencimento; na dúvida, pergunte.'],
    system_executes: 'UPDATE data do last_entry (compra ou vencimento) e recalcula fatura se houver cartão.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'edit.change_value',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'change_value',
    trigger_examples: ['na verdade foi 45', 'corrige pra 120,90', 'é total esse valor'],
    required_payload: ['action', 'payload.new_value'],
    optional_payload: ['payload.amount_mode'],
    behavior_rules: ['Valor precisa aparecer na fala do usuário — nunca invente amount.'],
    system_executes: 'UPDATE valor do last_entry (total ou parcela) e repropaga a série quando existir.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'edit.coordinated_turn_item',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'edit_coordinated_turn_item',
    trigger_examples: ['o segundo é 30', 'no primeiro troca pra transporte'],
    required_payload: ['action', 'payload'],
    optional_payload: ['reference'],
    behavior_rules: ['SÓ use quando há um turno coordenado ativo com vários itens registrados no mesmo turno.'],
    system_executes: 'Aplica edição no item indicado do turno coordenado.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'edit.cancel_coordinated_turn_item',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'cancel_coordinated_turn_item',
    trigger_examples: ['apaga o segundo', 'tira o terceiro item'],
    required_payload: ['action', 'payload'],
    optional_payload: ['reference'],
    behavior_rules: ['SÓ use com turno coordenado ativo; fora disso, prefira cancel_last.'],
    system_executes: 'Cancela apenas o item indicado do turno coordenado.',
    low_confidence_strategy: 'ask_micro',
  },
]


// ────────────────────────────────────────────────────────────────────────────
// PAYMENT (2) — pay_bill / mark_received
// ────────────────────────────────────────────────────────────────────────────

const PAYMENT: Capability[] = [
  {
    id: 'payment.pay_bill',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'pay_bill',
    trigger_examples: ['paguei o aluguel', 'quitei a fatura nubank', 'marca como pago'],
    required_payload: ['action'],
    optional_payload: ['reference', 'payload.amount', 'payload.date'],
    behavior_rules: ['Use quando usuário sinaliza pagamento de conta JÁ existente.', 'Se conta não identificada → clarification.'],
    system_executes: 'UPDATE status="pago" + data_pagamento na conta_pagar referenciada.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'payment.mark_received',
    category: 'edit',
    intent_type: 'action',
    intent_action: 'mark_received',
    trigger_examples: ['recebi aquele freela', 'caiu o salário', 'marca como recebido'],
    required_payload: ['action'],
    optional_payload: ['reference', 'payload.amount', 'payload.date'],
    behavior_rules: ['Use quando usuário sinaliza recebimento de receita JÁ existente.'],
    system_executes: 'UPDATE status="recebido" + data_recebimento na conta_receber.',
    low_confidence_strategy: 'clarify_first',
  },
]


const CANCEL: Capability[] = [
  {
    id: 'cancel.last_single',
    category: 'cancel',
    intent_type: 'action',
    intent_action: 'cancel_last',
    trigger_examples: [
      'cancela o último',
      'apaga aquele',
      'desfaz isso',
    ],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'SÓ use se <LANCAMENTO_ATIVO> existir OU houver dup_pending_target válido.',
      'NÃO inclua cancel_scope (single-item legado).',
      'Fix 32 Parte B: se payload.use_pending_target=true E menu_payload.dup_pending_target válido (TTL 5min), cancela por ID direto sem perguntar — resolve "cancela esse lançamento" após dup-alert.',
    ],
    system_executes: 'UPDATE status="cancelado" no last_entry_id, pede confirmação sim/não.',
    low_confidence_strategy: 'clarify_first',
    suggested_phrases: [
      'cancela esse lançamento',
      'apaga aquele último',
    ],
  },
  {
    id: 'cancel.last_n',
    category: 'cancel',
    intent_type: 'action',
    intent_action: 'cancel_last',
    trigger_examples: [
      'cancela os 3 últimos',
      'apaga as 5 últimas despesas',
      'desfaz os 2 anteriores',
    ],
    required_payload: ['cancel_scope', 'count'],
    optional_payload: [],
    behavior_rules: [
      'cancel_scope="last_n", count entre 1 e 10.',
      'Pede confirmação antes de executar.',
    ],
    system_executes: 'UPDATE status="cancelado" nas N últimas entradas do user.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'cancel.recent_window',
    category: 'cancel',
    intent_type: 'action',
    intent_action: 'cancel_last',
    trigger_examples: [
      'apaga tudo que mandei agora',
      'cancela esses lançamentos que acabei de mandar',
      'desfaz tudo dos últimos minutos',
    ],
    required_payload: ['cancel_scope'],
    optional_payload: [],
    behavior_rules: [
      'cancel_scope="recent_window" (janela de 10min).',
      'count opcional (default = todos da janela).',
      'Pede confirmação antes de executar.',
    ],
    system_executes: 'UPDATE status="cancelado" em entradas dos últimos 10min.',
    low_confidence_strategy: 'clarify_first',
  },
]

// ────────────────────────────────────────────────────────────────────────────
// QUERY (10) — consultas de dados + capability questions
// ────────────────────────────────────────────────────────────────────────────

const QUERY: Capability[] = [
  {
    id: 'query.balance',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'balance',
    trigger_examples: ['qual meu saldo', 'quanto tenho', 'sobrou quanto'],
    required_payload: ['topic'],
    optional_payload: ['filters'],
    behavior_rules: ['topic="balance".'],
    system_executes: 'Calcula receitas - despesas do mês, devolve resumo.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.expenses_month',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'expenses_month',
    trigger_examples: [
      'quanto gastei esse mês',
      'meus gastos de abril',
      'despesas do mês',
      'liste as compras de alimentação',
      'me mostra os gastos de mercado',
    ],
    required_payload: ['topic'],
    optional_payload: ['filters'],
    behavior_rules: [
      'topic="expenses_month"; filters.month opcional (YYYY-MM).',
      'filters.category opcional — quando usuário pede "compras de X" ou "gastos de Y", preencha com slug.',
      'Quando vier de footer de alerta de orçamento (sem categoria explícita), use last_budget_category do contexto ativo.',
    ],
    system_executes: 'Soma contas_pagar do mês, devolve total + top 3 categorias (ou lista filtrada se filters.category).',
    suggested_phrases: [
      'liste as compras de {categoria}',
      'me mostra os gastos de {categoria}',
    ],
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.income_month',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'income_month',
    trigger_examples: ['quanto recebi', 'receitas do mês', 'entradas de abril'],
    required_payload: ['topic'],
    optional_payload: ['filters'],
    behavior_rules: ['topic="income_month".'],
    system_executes: 'Soma contas_receber do mês, devolve total.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.budget',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'budget',
    trigger_examples: ['como tá meu orçamento', 'estourei algum limite', 'budget de alimentação'],
    required_payload: ['topic'],
    optional_payload: ['filters'],
    behavior_rules: ['topic="budget"; filters.category opcional.'],
    system_executes: 'Lê budgets do mês, calcula % usado, sinaliza estourados.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.card_invoice',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'card_invoice',
    trigger_examples: ['fatura do nubank', 'quanto tá o inter', 'fatura aberta cartão'],
    required_payload: ['topic'],
    optional_payload: ['filters'],
    behavior_rules: ['topic="card_invoice"; filters.card_name quando especificado.'],
    system_executes: 'Soma despesas do cartão no billing_month aberto.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.upcoming_bills',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'upcoming_bills',
    trigger_examples: ['o que vence essa semana', 'próximos boletos', 'contas pra pagar'],
    required_payload: ['topic'],
    optional_payload: ['filters'],
    behavior_rules: ['topic="upcoming_bills"; filters.days_ahead default 7.'],
    system_executes: 'Lista contas_pagar pendentes nos próximos N dias.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.category_breakdown',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'category_breakdown',
    trigger_examples: [
      'gastos por categoria',
      'onde mais gastei',
      'top categorias',
      'compare com o mês passado',
      'tô gastando mais que mês passado em alimentação',
    ],
    required_payload: ['topic'],
    optional_payload: ['filters'],
    behavior_rules: [
      'topic="category_breakdown".',
      'filters.compare="previous_month" quando o pedido é comparativo ("compare com o mês passado").',
      'filters.category opcional — pode vir do contexto ativo (last_budget_category).',
    ],
    system_executes: 'Agrupa despesas por categoria do mês; quando filters.compare, agrega 2 meses lado a lado.',
    suggested_phrases: [
      'compare com o mês passado',
    ],
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.goals',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'goals',
    trigger_examples: ['como tão meus sonhos', 'progresso das metas', 'minhas metas'],
    required_payload: ['topic'],
    optional_payload: [],
    behavior_rules: ['topic="goals".'],
    system_executes: 'Lista goals ativas com % alcançado.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.investments',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'investments',
    trigger_examples: ['como tão meus investimentos', 'carteira', 'rentabilidade'],
    required_payload: ['topic'],
    optional_payload: [],
    behavior_rules: ['topic="investments".'],
    system_executes: 'Resumo da carteira: total, variação, top ativos.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.capability_question',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'help',
    trigger_examples: [
      'vc consegue importar fatura?',
      'você consegue analisar o pdf da minha fatura?',
      'dá pra mandar pdf?',
      'você lê pdf?',
      'aceita comprovante em pdf?',
      'tem alerta de orçamento?',
      'vc paga boleto pra mim?',
      'consegue mandar pix?',
      'vc entende áudio?',
      'o que tu pode fazer',
      'me explica tuas funções',
      'quais são suas capacidades',
    ],
    required_payload: ['topic', 'filters.capability_question'],
    optional_payload: [],
    behavior_rules: [
      'SEMPRE topic="help" + filters.capability_question="<frase original do usuário>".',
      'NUNCA classifique como smalltalk.help (esse é só pra "ajuda", "menu", "comandos").',
      'NUNCA gere clarification — responda mesmo se não souber a capacidade exata.',
      'Correção 5 — "você consegue…", "dá pra mandar…", "aceita…", "você lê…" é PERGUNTA DE CAPACIDADE, nunca consulta de dado. "você consegue analisar o pdf da minha fatura?" é capability_question, NÃO query.card_invoice.',
    ],
    system_executes: 'Render casa a pergunta com catálogo dinâmico CAPABILITY_MAP, devolve resposta contextual ou panorama categorizado.',
    suggested_phrases: [
      'o que tu pode fazer',
      'me explica tuas funções',
    ],
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'ingest.pdf_document',
    category: 'finance',
    intent_type: 'expense',
    trigger_examples: [
      'manda o pdf da fatura',
      'pdf do boleto',
      'anexo em pdf da conta de luz',
    ],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'Aceito PDF: leio o documento, extraio o TOTAL e registro como um lançamento único (não item a item).',
      'Se a pergunta for "você consegue ler PDF?", responda que sim e peça o arquivo — nunca consulte fatura no banco.',
    ],
    system_executes: 'Ingest de PDF (unpdf + IA) extrai total do documento e registra lançamento consolidado.',
    suggested_phrases: ['manda o pdf aqui que eu leio o total'],
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'query.subcategories_list',
    category: 'query',
    intent_type: 'query',
    intent_topic: 'subcategories_list',
    trigger_examples: [
      'quais subcategorias tem em moradia?',
      'me lista as opções de alimentação',
      'não sei quais subcategorias existem',
      'quero mudar pra moradia mas não sei a subcategoria',
      'altera categoria e subcategoria, quais são as opções?',
    ],
    required_payload: ['topic'],
    optional_payload: ['filters.category'],
    behavior_rules: [
      'SEMPRE topic="subcategories_list".',
      'Se o usuário citou uma categoria (Moradia, Alimentação, etc.), preencha filters.category com o nome ou slug.',
      'Se o usuário NÃO citou categoria mas existe contexto ativo com categoria, omita filters.category — Render usa o contexto.',
      'NUNCA gere clarification só porque a subcategoria está incerta — devolva subcategories_list e deixe o sistema listar as opções reais.',
      'Pode coexistir com edição: se a frase for "muda pra moradia, mas quais subcategorias tem?", PRIORIZE subcategories_list (filters.category="moradia"). O Render vai aplicar a categoria E listar subcategorias num único turno.',
    ],
    system_executes: 'Render carrega subcategorias reais do org via getOrgCategories() e devolve lista numerada + persiste pending_clarification para a próxima mensagem escolher a subcategoria.',
    low_confidence_strategy: 'ask_micro',
  },
]

const GOAL: Capability[] = [
  {
    id: 'goal.create',
    category: 'goal',
    intent_type: 'goal',
    intent_action: 'create',
    trigger_examples: [
      'quero juntar 5000 pra viagem em 6 meses',
      'meta nova: geladeira 3000',
      'sonho de comprar carro 50000',
    ],
    required_payload: ['action', 'title', 'target_amount'],
    optional_payload: ['initial_amount', 'deadline_months', 'category'],
    behavior_rules: [
      'action="create".',
      'category ∈ {savings, debt, investment, purchase, emergency, travel, education, health, other}.',
      'Se prazo omisso → deadline_months ausente, Axia pergunta depois.',
    ],
    system_executes: 'INSERT em goals + 1ª contribution se initial_amount, devolve card.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'goal.add_contribution',
    category: 'goal',
    intent_type: 'goal',
    intent_action: 'add_contribution',
    trigger_examples: [
      'guardei 200 pra viagem',
      'aporte de 500 no carro',
      'mais 100 no fundo de emergência',
    ],
    required_payload: ['action', 'monthly_amount'],
    optional_payload: ['reference_goal'],
    behavior_rules: [
      'action="add_contribution".',
      'reference_goal = nome aproximado da meta (fuzzy match no Execute).',
    ],
    system_executes: 'INSERT em goal_contributions, atualiza saldo da meta.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'goal.list',
    category: 'goal',
    intent_type: 'goal',
    intent_action: 'list',
    trigger_examples: ['lista minhas metas', 'meus sonhos', 'quais metas tenho'],
    required_payload: ['action'],
    optional_payload: [],
    behavior_rules: ['action="list".'],
    system_executes: 'SELECT goals ativas + % alcançado.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'goal.update_target',
    category: 'goal',
    intent_type: 'goal',
    intent_action: 'update_target',
    trigger_examples: [
      'aumenta a meta da viagem pra 8000',
      'muda valor do carro pra 60000',
    ],
    required_payload: ['action', 'target_amount', 'reference_goal'],
    optional_payload: [],
    behavior_rules: ['action="update_target".'],
    system_executes: 'UPDATE goals.target_amount.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'goal.complete',
    category: 'goal',
    intent_type: 'goal',
    intent_action: 'complete',
    trigger_examples: [
      'consegui a viagem',
      'meta do carro completa',
      'já realizei o sonho',
    ],
    required_payload: ['action', 'reference_goal'],
    optional_payload: [],
    behavior_rules: ['action="complete".'],
    system_executes: 'UPDATE goals.status="completed", dispara celebration.',
    low_confidence_strategy: 'clarify_first',
  },
]

// ────────────────────────────────────────────────────────────────────────────
// BUDGET (4)
// ────────────────────────────────────────────────────────────────────────────

const BUDGET: Capability[] = [
  {
    id: 'budget.create',
    category: 'budget',
    intent_type: 'budget',
    intent_action: 'create',
    trigger_examples: [
      'limite de 800 em alimentação',
      'orçamento 500 pra lazer',
      'cria budget transporte 300',
    ],
    required_payload: ['action', 'category', 'limit_amount'],
    optional_payload: ['subcategory', 'period'],
    behavior_rules: ['action="create"; period default "monthly".'],
    system_executes: 'INSERT em budgets.',
    low_confidence_strategy: 'try_with_undo',
  },
  {
    id: 'budget.update',
    category: 'budget',
    intent_type: 'budget',
    intent_action: 'update',
    trigger_examples: [
      'muda limite de alimentação pra 1000',
      'aumenta orçamento de lazer',
    ],
    required_payload: ['action', 'category', 'limit_amount'],
    optional_payload: ['subcategory'],
    behavior_rules: ['action="update".'],
    system_executes: 'UPDATE budgets.limit_amount.',
    low_confidence_strategy: 'clarify_first',
    suggested_phrases: [
      'muda o orçamento de {categoria} pra R$ {valor}',
    ],
  },
  {
    id: 'budget.list',
    category: 'budget',
    intent_type: 'budget',
    intent_action: 'list',
    trigger_examples: ['quais meus orçamentos', 'lista budgets', 'meus limites'],
    required_payload: ['action'],
    optional_payload: [],
    behavior_rules: ['action="list".'],
    system_executes: 'SELECT top 5 budgets do mês com % usado.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'budget.delete',
    category: 'budget',
    intent_type: 'budget',
    intent_action: 'delete',
    trigger_examples: ['remove orçamento de lazer', 'apaga budget transporte'],
    required_payload: ['action', 'category'],
    optional_payload: ['subcategory'],
    behavior_rules: ['action="delete".'],
    system_executes: 'DELETE em budgets.',
    low_confidence_strategy: 'clarify_first',
  },
  {
    id: 'budget.list_expenses',
    category: 'budget',
    intent_type: 'action',
    intent_action: 'budget_list_expenses',
    trigger_examples: ['lista gastos do orçamento de alimentação', 'o que comeu meu budget de lazer'],
    required_payload: ['action'],
    optional_payload: ['payload.category'],
    behavior_rules: ['Lista despesas que compõem o orçamento atual.'],
    system_executes: 'SELECT despesas do mês na categoria do budget.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'budget.compare_months',
    category: 'budget',
    intent_type: 'action',
    intent_action: 'budget_compare_months',
    trigger_examples: ['compara orçamento desse mês com o passado', 'evolução do budget'],
    required_payload: ['action'],
    optional_payload: ['payload.category', 'payload.months'],
    behavior_rules: ['Compara consumo do orçamento entre N meses.'],
    system_executes: 'Agrega despesas por mês, devolve série temporal.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'budget.suggest_limit',
    category: 'budget',
    intent_type: 'action',
    intent_action: 'budget_suggest_limit',
    trigger_examples: ['quanto devia ser o limite de alimentação', 'sugere um budget'],
    required_payload: ['action'],
    optional_payload: ['payload.category'],
    behavior_rules: ['Sugere limite baseado no histórico dos últimos 3 meses.'],
    system_executes: 'Calcula média/p75 dos últimos 3 meses, devolve sugestão.',
    low_confidence_strategy: 'ask_micro',
    suggested_phrases: [
      'sugira um limite realista pra {categoria}',
      'quanto devia ser o limite de {categoria}',
    ],
  },
  {
    id: 'budget.setup_daily_alert',
    category: 'budget',
    intent_type: 'action',
    intent_action: 'budget_setup_daily_alert',
    trigger_examples: ['me avisa todo dia o orçamento', 'ativa alerta diário de budget'],
    required_payload: ['action'],
    optional_payload: ['payload.category', 'payload.threshold_pct'],
    behavior_rules: ['Cria preferência de alerta diário em budget_alerts.'],
    system_executes: 'INSERT/UPDATE em budget_daily_alerts.',
    low_confidence_strategy: 'try_with_undo',
    suggested_phrases: [
      'manda alerta todo dia do gasto de {categoria}',
      'ative alerta diário pra {categoria}',
      'me avisa todo dia o orçamento',
    ],
  },
  {
    id: 'budget.cancel_daily_alert',
    category: 'budget',
    intent_type: 'action',
    intent_action: 'budget_cancel_daily_alert',
    trigger_examples: ['cancela alerta diário', 'para de me avisar todo dia'],
    required_payload: ['action'],
    optional_payload: ['payload.category'],
    behavior_rules: ['Desativa alerta diário existente.'],
    system_executes: 'DELETE em budget_daily_alerts.',
    low_confidence_strategy: 'clarify_first',
  },
  // ──────────────────────────────────────────────────────────────────────────
  // Rodada 3 — Preferências de comportamento do WhatsApp
  // ──────────────────────────────────────────────────────────────────────────
  {
    id: 'preferences.set_wa_status_default',
    category: 'preferences',
    intent_type: 'action',
    intent_action: 'set_wa_status_preference',
    trigger_examples: [
      'lança como pago por padrão',
      'quando eu mandar despesa, já registra como paga',
      'sempre deixa pendente',
      'a partir de agora, receita entra como recebida',
      'volta pra pendente nas despesas',
      'muda o padrão pra pago',
    ],
    required_payload: ['direction', 'value'],
    optional_payload: [],
    behavior_rules: [
      'direction ∈ {expense, income, both}; value ∈ {pago, pendente}.',
      'Se o usuário só disser "lança como pago" sem citar despesa/receita, assume direction="both".',
      'Se pedir para "voltar a perguntar toda vez", explique que não existe essa 3ª opção — o padrão de fábrica é pendente e a preferência controla só o estado inicial.',
    ],
    system_executes: 'RPC public.set_wa_status_preference(direction, value, "whatsapp", message_id) — dispara trigger de auditoria user_preference_history.',
    low_confidence_strategy: 'clarify_first',
    suggested_phrases: [
      'quero que despesas entrem como {pago|pendente} por padrão',
      'sempre lança receita como {recebida|pendente}',
      'muda o padrão pra {pago|pendente}',
    ],
  },
]

// ────────────────────────────────────────────────────────────────────────────
// SOCIAL (12) — Personalidade resiliente
// ────────────────────────────────────────────────────────────────────────────

const SOCIAL: Capability[] = [
  {
    id: 'social.greeting',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'greeting',
    trigger_examples: ['oi', 'bom dia', 'eai axia', 'salve'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="greeting".'],
    system_executes: 'renderSmalltalk devolve cumprimento + 1 sugestão de uso.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.thanks',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'thanks',
    trigger_examples: ['valeu', 'obrigado', 'tmj'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="thanks".'],
    system_executes: 'Resposta curta de reconhecimento.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.goodbye',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'goodbye',
    trigger_examples: ['tchau', 'até mais', 'falou'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="goodbye".'],
    system_executes: 'Despedida educada.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.help',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'help',
    trigger_examples: ['ajuda', 'menu', 'o que vc faz', 'comandos'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: [
      'subtype="help" SÓ pra pedidos genéricos de ajuda/menu.',
      'Pergunta específica ("vc faz X?") → use query.capability_question.',
    ],
    system_executes: 'Devolve mini-tutorial de uso.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.insult',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'insult',
    trigger_examples: ['vc é burra', 'merda de bot', 'vai se ferrar', 'inútil'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: [
      'subtype="insult".',
      'Se MISTURA insulto + ação ("vc é burra mas anota 50 ifood") → use type da ação real + smalltalk_prefix.subtype="insult".',
      'NUNCA recuse a ação por causa do insulto.',
    ],
    system_executes: 'renderSmalltalkPersonality devolve resposta firme/educada; boundaryGuard conta consecutivos (3 → cooldown).',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.flirt',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'flirt',
    trigger_examples: ['vc é gostosa', 'queria te conhecer', 'casa comigo', 'manda nudes'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: [
      'subtype="flirt".',
      'Se MISTURA flerte + ação ("vc é linda anota 80 ifood") → use type da ação real + smalltalk_prefix.subtype="flirt".',
      'NUNCA recuse a ação por causa do flerte.',
    ],
    system_executes: 'Resposta com humor leve, redireciona pro propósito (concierge financeira).',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.identity',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'identity',
    trigger_examples: ['quem é vc', 'vc é humana?', 'é IA mesmo?'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="identity".'],
    system_executes: 'Apresentação curta: "sou a Axia, sua concierge financeira".',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.off_topic',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'off_topic',
    trigger_examples: ['quem ganhou o jogo', 'qual a previsão do tempo', 'me conta uma fofoca'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="off_topic".'],
    system_executes: 'Reconhece + redireciona pro escopo financeiro.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.frustration',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'frustration',
    trigger_examples: ['tô puta', 'que saco', 'tá quebrado', 'isso não funciona'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="frustration".'],
    system_executes: 'Empatia + oferece ajuda específica ou Magic Link de suporte.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.compliment',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'compliment',
    trigger_examples: ['vc é foda', 'curti muito', 'parabéns pelo app'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="compliment".'],
    system_executes: 'Agradece + convida a explorar mais.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.joke_request',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'joke_request',
    trigger_examples: ['conta uma piada', 'me faz rir', 'tem humor?'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="joke_request".'],
    system_executes: 'Piada curta com tema financeiro, redireciona pro propósito.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'social.unknown',
    category: 'social',
    intent_type: 'smalltalk',
    intent_subtype: 'unknown',
    trigger_examples: ['?????', 'aaaa', 'oi sumida'],
    required_payload: ['subtype'],
    optional_payload: [],
    behavior_rules: ['subtype="unknown" — fallback quando não encaixa em outros.'],
    system_executes: 'Pede esclarecimento + sugere 2-3 ações comuns.',
    low_confidence_strategy: 'ask_micro',
  },
]

// ────────────────────────────────────────────────────────────────────────────
// ESCALATION (1) — saída pro app
// ────────────────────────────────────────────────────────────────────────────

const ESCALATION: Capability[] = [
  {
    id: 'escalation.to_app',
    category: 'escalation',
    intent_type: 'action',
    intent_action: 'escalate_to_app',
    trigger_examples: [
      'preciso editar várias coisas de uma vez',
      'quero mexer em tudo isso no app',
      'me manda o link da revisão',
    ],
    required_payload: ['action'],
    optional_payload: ['reference', 'payload.reason'],
    behavior_rules: [
      'Use quando complexidade > 1 mensagem de WhatsApp (3+ campos OU 6+ operações OU revisão visual necessária).',
      'reference = id do entry/batch alvo se houver.',
    ],
    system_executes: 'Cria whatsapp_review_session, devolve Magic Link assinado.',
    escalation_rule: 'Esta É a capacidade de escalonamento — terminal.',
    low_confidence_strategy: 'ask_micro',
  },
]

// ────────────────────────────────────────────────────────────────────────────
// RESOLUTION (2) — respostas a microperguntas
// ────────────────────────────────────────────────────────────────────────────

const RESOLUTION: Capability[] = [
  {
    id: 'resolution.clarification',
    category: 'resolution',
    intent_type: 'resolve_clarification',
    trigger_examples: [
      '(em resposta a "qual categoria?") → "alimentação"',
      '(em resposta a "qual cartão?") → "nubank"',
      '(em resposta a "qual valor?") → "80"',
    ],
    required_payload: ['awaiting_field', 'resolved_value'],
    optional_payload: [],
    behavior_rules: [
      'SÓ use quando há <PENDING_CLARIFICATION> ativo no contexto.',
      'awaiting_field copia o valor do pending.',
      'resolved_value é a interpretação da resposta do usuário no contexto da pergunta.',
      'Se resposta não bater com o awaiting_field (ex: usuário troca de assunto) → use o type apropriado da nova mensagem.',
    ],
    system_executes: 'Mescla resolved_value no pending_transaction OU dispara edit_last_field se awaiting_field=last_entry_*.',
    low_confidence_strategy: 'ask_micro',
  },
  {
    id: 'resolution.menu_choice',
    category: 'resolution',
    intent_type: 'action',
    intent_action: 'menu_choice',
    trigger_examples: [
      '(em resposta a menu numérico) → "1"',
      '(em resposta a menu) → "a"',
    ],
    required_payload: ['action', 'reference'],
    optional_payload: [],
    behavior_rules: [
      'SÓ use quando <ULTIMO_MENU> ativo.',
      'reference = chave da opção escolhida.',
      'Menu numérico é fallback raro — prefira NLP livre quando possível.',
    ],
    system_executes: 'Despacha pra ação registrada no menu.',
    low_confidence_strategy: 'ask_micro',
  },
]

// ────────────────────────────────────────────────────────────────────────────
// MEDIA (3) — ingestão de mídia crua (one-pass, sem transcrição prévia)
// ────────────────────────────────────────────────────────────────────────────

const MEDIA: Capability[] = [
  {
    id: 'media.audio_message',
    category: 'media',
    surface: 'whatsapp',
    trigger_examples: [
      '(áudio) "paguei o mercado 230 e a farmácia 56"',
      '(áudio longo com vários lançamentos seguidos)',
    ],
    required_payload: ['reading', 'items'],
    optional_payload: ['coverage_complete', 'coverage_note'],
    behavior_rules: [
      'Áudio entra CRU no mesmo turno — nunca é transcrito antes de classificar.',
      'Transcreva integralmente em "reading" e extraia TODOS os valores citados.',
    ],
    system_executes: 'Resolve o turno numa passada e grava os lançamentos do áudio.',
    whatsapp_shortcut: 'mande o áudio direto, com quantos lançamentos quiser',
  },
  {
    id: 'media.image_receipt',
    category: 'media',
    surface: 'whatsapp',
    trigger_examples: [
      '(foto de cupom fiscal da farmácia)',
      '(print de notificação de compra no cartão)',
    ],
    required_payload: ['reading', 'document'],
    optional_payload: ['purchase', 'items'],
    behavior_rules: [
      'Cupom fiscal / NFC-e = UM lançamento com o TOTAL; linhas de produto viram observação.',
      'Extrato bancário é a exceção: cada linha é um pagamento distinto.',
    ],
    system_executes: 'Lê a imagem, ancora o total e grava a compra.',
    whatsapp_shortcut: 'manda a foto do cupom ou o print da compra',
  },
  {
    id: 'media.pdf_invoice',
    category: 'media',
    surface: 'whatsapp',
    trigger_examples: [
      '(PDF da fatura do cartão)',
      '(PDF de extrato bancário)',
    ],
    required_payload: ['document'],
    optional_payload: [],
    behavior_rules: [
      'Fatura de cartão em PDF é lida aqui mesmo, sem precisar do app.',
      'Extrato completo com muitas linhas escala pro app com Magic Link de revisão.',
    ],
    system_executes: 'Faz parse do PDF em memória e propõe os lançamentos.',
    whatsapp_shortcut: 'me manda o PDF da fatura',
  },
]

// ────────────────────────────────────────────────────────────────────────────
// APP_ONLY (13) — o que NÃO é executado por WhatsApp.
// Existe pra Axia saber acolher e direcionar com o link certo, em vez de
// improvisar "não consigo". Cada entrada tem link canônico e, quando existe,
// o atalho real por WhatsApp.
// ────────────────────────────────────────────────────────────────────────────

const APP_ONLY: Capability[] = [
  {
    id: 'app_only.create_category',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/configuracoes?tab=categorias&novo=1',
    whatsapp_shortcut: 'mande o lançamento já com a categoria ("120 mercado") — eu crio na hora e reutilizo',
    trigger_examples: ['crie uma categoria mercado', 'quero uma categoria nova pra pets', 'adiciona subcategoria delivery'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'Criar categoria SOLTA (sem lançamento) é no app.',
      'Categoria dentro de um lançamento continua sendo criada automaticamente aqui — não redirecione nesse caso.',
    ],
    system_executes: 'Nada é gravado — a Axia acolhe, ensina o atalho e manda o link.',
  },
  {
    id: 'app_only.balance_adjust',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/transacoes',
    trigger_examples: ['meu saldo está errado', 'quero acertar o saldo pra 1200'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Acerto de saldo não é lançamento — tem botão dedicado no app.'],
    system_executes: 'Redireciona com acolhimento; nada é gravado.',
  },
  {
    id: 'app_only.delete_account_or_card',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/meus-cartoes',
    trigger_examples: ['apaga meu cartão nubank', 'quero excluir a conta do banco'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Apagar conta/cartão mexe em lançamentos antigos — confirmação é na tela.'],
    system_executes: 'Redireciona com acolhimento; nada é apagado.',
  },
  {
    id: 'app_only.manage_recurrences',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/transacoes',
    trigger_examples: ['muda minha conta fixa de luz', 'quero alterar a recorrência do aluguel'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Recorrência exige escolher "só essa" ou "toda a série" — isso é no app.'],
    system_executes: 'Redireciona com acolhimento.',
  },
  {
    id: 'app_only.import_data',
    category: 'app_only',
    surface: 'both',
    app_url: 'app-axia.com.br/transacoes',
    whatsapp_shortcut: 'fatura de cartão em PDF eu leio aqui mesmo',
    trigger_examples: ['quero importar meu extrato', 'como subo uma planilha?'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Importação de extrato tem revisão linha a linha — é no app.'],
    system_executes: 'Redireciona; PDF de fatura continua sendo lido pelo WhatsApp.',
  },
  {
    id: 'app_only.export_reports',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/configuracoes?tab=armazenamento',
    trigger_examples: ['me manda o relatório em pdf', 'quero exportar meus gastos'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Relatório completo em PDF é gerado no app.'],
    system_executes: 'Redireciona com acolhimento.',
  },
  {
    id: 'app_only.manage_subscription_plan',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/upgrade',
    trigger_examples: ['quanto custa a axia?', 'quero cancelar minha assinatura', 'como compro mais créditos?'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'Plano, pagamento, créditos extras e cancelamento ficam no app.',
      'Nunca prometa desconto, reembolso ou prazo que você não conhece.',
    ],
    system_executes: 'Redireciona com copy sensível ao estado da assinatura.',
  },
  {
    id: 'app_only.manage_team_members',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/meu-time',
    trigger_examples: ['quero adicionar minha esposa', 'convidar um membro pra empresa'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Convite precisa de email e permissão — é no app.'],
    system_executes: 'Redireciona com acolhimento.',
  },
  {
    id: 'app_only.connect_integrations',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/configuracoes?tab=google-agenda',
    trigger_examples: ['conecta meu google agenda', 'quero integrar o calendário'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Google Calendar e integrações exigem login — é no app.'],
    system_executes: 'Redireciona com acolhimento.',
  },
  {
    id: 'app_only.phone_verification',
    category: 'app_only',
    surface: 'both',
    app_url: 'app-axia.com.br/configuracoes?tab=acesso',
    whatsapp_shortcut: 'o código de 6 dígitos chega aqui no WhatsApp',
    trigger_examples: ['como vinculo meu whats com o app?', 'não recebi o código', 'quero confirmar meu número'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'A Axia NUNCA altera telefone, email ou vínculo de identidade por aqui.',
      'O pedido do código parte do app; o código chega pelo WhatsApp.',
    ],
    system_executes: 'Explica o caminho e manda o link; nenhum dado sensível é alterado.',
  },
  {
    id: 'app_only.password_reset',
    category: 'app_only',
    surface: 'both',
    app_url: 'app-axia.com.br/auth?login=phone',
    whatsapp_shortcut: 'dá pra receber o código de redefinição aqui pelo WhatsApp',
    trigger_examples: ['esqueci minha senha', 'não lembro o email que usei pra entrar'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Redefinição de senha começa na tela de login — por email ou por WhatsApp.'],
    system_executes: 'Explica as duas rotas e manda o link de login por telefone.',
  },
  {
    id: 'app_only.reminders_and_summaries',
    category: 'app_only',
    surface: 'both',
    app_url: 'app-axia.com.br/configuracoes?tab=notificacoes',
    whatsapp_shortcut: 'os lembretes e o resumo chegam aqui no WhatsApp automaticamente',
    trigger_examples: ['quero receber lembrete das contas', 'muda o horário do resumo semanal'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'Horários disponíveis são só 07h, 12h e 19h (BRT) — nunca ofereça outro.',
      'A ativação e o horário se escolhem no app; a entrega é aqui.',
    ],
    system_executes: 'Redireciona pra aba de mensagens da Axia em Configurações.',
  },
  {
    id: 'app_only.mark_as_paid_or_received',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/contas-pagar',
    trigger_examples: ['marca essa conta como paga', 'já recebi aquele valor, dá baixa', 'quitei o cartão'],
    required_payload: [],
    optional_payload: [],
    behavior_rules: ['Baixa de conta/fatura exige data e conta de origem — é no app.'],
    system_executes: 'Redireciona com acolhimento; nada é atualizado.',
  },
  {
    // P0 05/08/2026 (trace 40b15b2d): "Corrigindo vou paga sábado" virou um
    // lançamento novo "pago em 10/08/2024". Mudar data de algo que já existe
    // mexe em fatura, saldo e série de parcelas — é decisão de tela.
    id: 'app_only.change_due_or_payment_date',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/contas-pagar',
    trigger_examples: [
      'vou pagar sábado',
      'adia o aluguel pra sexta',
      'joga essa conta pro mês que vem',
      'muda o vencimento pro dia 25',
    ],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'Mudar data de vencimento ou de pagamento de lançamento EXISTENTE é no app.',
      'Data em lançamento NOVO continua sendo registrada aqui normalmente — não redirecione nesse caso.',
      'Nunca crie um lançamento novo quando o pedido é adiar/antecipar algo que já existe.',
    ],
    system_executes: 'Redireciona com acolhimento; nenhuma data é alterada.',
  },
  {
    id: 'app_only.export_report_pdf',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/transacoes',
    whatsapp_shortcut: 'peça o relatório aqui no WhatsApp que eu mando o link seguro com o botão PDF lá dentro',
    trigger_examples: [
      'manda o relatório em pdf',
      'cadê o arquivo pdf?',
      'exportar extrato em pdf',
    ],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'A Axia não envia arquivo PDF anexado diretamente no WhatsApp.',
      'Quando a pessoa pedir arquivo/exportação em PDF, explique com calma que o botão PDF fica dentro do link seguro do relatório (que ela pode pedir aqui mesmo) ou na tela de Transações.',
    ],
    system_executes: 'Acolhe e explica que o PDF é gerado dentro do link seguro do relatório; nenhum arquivo é anexado.',
  },
  {
    // 10/08/2026 (trace 5ecd996d): "Paguei em dinheiro à vista" morreu em
    // `empty_edit_changes` porque o modelo inventou o campo `payment_method`.
    // O produto mapeia gasto, receita e fatura de cartão — meio de pagamento
    // e conta bancária não existem, e não vão virar campo.
    id: 'app_only.payment_method_not_tracked',
    category: 'app_only',
    surface: 'app_only',
    app_url: 'app-axia.com.br/transacoes',
    trigger_examples: [
      'paguei em dinheiro',
      'foi no pix',
      'debitou da conta do Itaú',
      'transferi da poupança pra corrente',
    ],
    required_payload: [],
    optional_payload: [],
    behavior_rules: [
      'Meio de pagamento, conta bancária e transferência entre contas não são registrados.',
      'Aproveite o que o sistema entende na mesma frase: "à vista" = 1 parcela; cartão citado = cartão.',
      'Acolha o que foi dito e explique em uma linha o que a Axia mapeia hoje — nunca invente campo.',
    ],
    system_executes: 'Acolhe e direciona; nada de meio de pagamento é gravado.',
  },
]


// ────────────────────────────────────────────────────────────────────────────
// MAPA COMPLETO (export)
// ────────────────────────────────────────────────────────────────────────────

export const CAPABILITY_MAP: ReadonlyArray<Capability> = Object.freeze([
  ...FINANCE,
  ...EDIT,
  ...PAYMENT,
  ...CANCEL,
  ...QUERY,
  ...GOAL,
  ...BUDGET,
  ...SOCIAL,
  ...ESCALATION,
  ...RESOLUTION,
  ...MEDIA,
  ...APP_ONLY,
])

/** Onde a capacidade vive, com default explícito. */
export function capabilitySurface(c: Capability): CapabilitySurface {
  return c.surface ?? 'whatsapp'
}


export const CAPABILITY_VERSION = '2026-08-06.1-date-and-settlement-app-only'

// ────────────────────────────────────────────────────────────────────────────
// Helpers de lookup
// ────────────────────────────────────────────────────────────────────────────

/**
 * Encontra a Capability que descreve uma intent recebida do Gemini.
 * Retorna undefined se nenhuma bater (drift / intent inválida).
 */
export function findCapabilityForIntent(intent: Intent): Capability | undefined {
  switch (intent.type) {
    case 'expense':
      // Diferencia parcelado de single
      if ('installments' in intent && intent.installments && intent.installments > 1) {
        return CAPABILITY_MAP.find((c) => c.id === 'finance.expense_installments')
      }
      return CAPABILITY_MAP.find((c) => c.id === 'finance.expense_record')
    case 'income':
      return CAPABILITY_MAP.find((c) => c.id === 'finance.income_record')
    case 'batch':
      return CAPABILITY_MAP.find((c) => c.id === 'finance.batch_record')
    case 'consolidate_batch':
      return CAPABILITY_MAP.find((c) => c.id === 'finance.consolidate_batch')
    case 'action': {
      const a = intent as Extract<Intent, { type: 'action' }>
      // cancel_last com escopo → diferencia 3 capacidades
      if (a.action === 'cancel_last') {
        if (a.cancel_scope === 'last_n') return CAPABILITY_MAP.find((c) => c.id === 'cancel.last_n')
        if (a.cancel_scope === 'recent_window') return CAPABILITY_MAP.find((c) => c.id === 'cancel.recent_window')
        return CAPABILITY_MAP.find((c) => c.id === 'cancel.last_single')
      }
      return CAPABILITY_MAP.find((c) => c.intent_type === 'action' && c.intent_action === a.action)
    }
    case 'query': {
      const q = intent as Extract<Intent, { type: 'query' }>
      // help + capability_question é diferente de smalltalk.help
      if (q.topic === 'help' && q.filters && (q.filters as any).capability_question) {
        return CAPABILITY_MAP.find((c) => c.id === 'query.capability_question')
      }
      return CAPABILITY_MAP.find((c) => c.intent_type === 'query' && c.intent_topic === q.topic)
    }
    case 'goal': {
      const g = intent as Extract<Intent, { type: 'goal' }>
      return CAPABILITY_MAP.find((c) => c.intent_type === 'goal' && c.intent_action === g.action)
    }
    case 'budget': {
      const b = intent as Extract<Intent, { type: 'budget' }>
      return CAPABILITY_MAP.find((c) => c.intent_type === 'budget' && c.intent_action === b.action)
    }
    case 'smalltalk': {
      const s = intent as Extract<Intent, { type: 'smalltalk' }>
      return CAPABILITY_MAP.find((c) => c.intent_type === 'smalltalk' && c.intent_subtype === s.subtype)
    }
    case 'clarification':
      // Clarification não é ação executável — é micropergunta da IA. Sem capability.
      return undefined
    case 'resolve_clarification':
      return CAPABILITY_MAP.find((c) => c.id === 'resolution.clarification')
    default:
      return undefined
  }
}

/** Retorna todas as capacidades de uma família. */
export function capabilitiesByCategory(category: CapabilityCategory): Capability[] {
  return CAPABILITY_MAP.filter((c) => c.category === category)
}
