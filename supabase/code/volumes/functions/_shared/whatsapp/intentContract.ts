/**
 * INTENT CONTRACT LOCK — Fonte ÚNICA de verdade do contrato Gemini ↔ Orquestrador.
 *
 * @see docs/whatsapp-ux-standard.md (documento canônico de UX do WhatsApp).
 *      Toda mudança aqui exige bump de INTENT_CONTRACT_VERSION + entrada
 *      no Changelog desse doc — `ux_doc_freshness_test.ts` valida.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * PARA QUE SERVE
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Toda capacidade que a Axia oferece via WhatsApp atravessa SEIS camadas:
 *
 *   1. Schema Zod              (contracts/intent.ts)        → enum/literal
 *   2. Tool JSON-schema        (prompts/intent-prompt.ts)   → enum no tool call
 *   3. Texto do prompt         (prompts/intent-prompt.ts)   → instrução p/ Gemini
 *   4. Capability Map          (capabilityMap.ts)           → comportamento canônico
 *   5. Execute handler         (pipeline/execute.ts)        → escreve no banco
 *   6. Render handler          (pipeline/render.ts)         → resposta ao usuário
 *
 * Quando UMA dessas camadas fica desalinhada das outras, o sintoma é sempre o
 * mesmo: "a IA classificou certo, mas o sistema respondeu nada / errado".
 * Foi exatamente o que aconteceu em Fix 7 (parser), Fix 8 (subcategorias_list
 * declarada mas sem handler) e em vários episódios anteriores.
 *
 * Este arquivo declara explicitamente, capacidade a capacidade, em quais
 * camadas ela DEVE estar. O `contract_lock_test.ts` valida que TODAS as
 * camadas estão alinhadas em todo build. Drift = build vermelho.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * COMO ADICIONAR UMA CAPACIDADE NOVA
 * ════════════════════════════════════════════════════════════════════════════
 *
 *   1. Adicione a entrada em `INTENT_CONTRACT` abaixo.
 *   2. `bumpa` a `INTENT_CONTRACT_VERSION` (semver-like com data).
 *   3. Rode `deno test process-whatsapp/contract_lock_test.ts` — o teste
 *      vai apontar EXATAMENTE quais camadas faltam.
 *   4. Vá em cada arquivo apontado, adicione a peça que falta.
 *   5. Rode o teste de novo. Quando passar, está fechado ponta a ponta.
 *
 * ════════════════════════════════════════════════════════════════════════════
 */

export const INTENT_CONTRACT_VERSION = '2026-07-14-v23-locale-isolation'

/**
 * Fix 24 — Taxonomia formal (3 frentes × domínios × subdomínios).
 *
 * Cada capability vive em EXATAMENTE um nó da árvore. Os campos novos
 * `front`, `domain`, `subdomain` são validados pelo `taxonomy_tree_test.ts`
 * — toda capability tem que declará-los explicitamente.
 *
 * @see docs/whatsapp-taxonomy.md
 */

/** As 3 frentes-mãe do sistema. */
export type IntentFront = 'reception' | 'edit' | 'interaction'

/** Domínios canônicos. */
export type IntentDomain = 'financial' | 'goal' | 'budget' | 'query' | 'social' | 'system'

/** Subdomínios — granularidade fina. */
export type IntentSubdomain =
  | 'expense_single' | 'expense_card_single'
  | 'expense_batch' | 'expense_card_batch'
  | 'income_single' | 'income_batch'
  | 'category_op' | 'value_op' | 'date_op' | 'card_op'
  | 'cancel_op' | 'free_text_op'
  | 'consult' | 'list_catalog' | 'help'
  | 'goal_lifecycle' | 'budget_lifecycle'
  | 'smalltalk' | 'capability_question'

/**
 * Cada camada referenciada por uma capacidade.
 * O test interpreta esses tokens com `rg` e/ou inspeção do schema Zod.
 */
export interface CapabilityContract {
  /** ID estável e único, idêntico ao `id` em capabilityMap.ts. */
  id: string
  /** Tipo do intent (literal do union discriminado). */
  intent_type:
    | 'expense' | 'income' | 'batch' | 'query' | 'action'
    | 'smalltalk' | 'clarification' | 'resolve_clarification'
    | 'goal' | 'budget'
  /** Discriminador secundário, quando aplicável (action.action, query.topic, smalltalk.subtype, goal.action, budget.action). */
  discriminator?: {
    field: 'action' | 'topic' | 'subtype'
    value: string
  }
  /**
   * Fix 24 — Frente-mãe da árvore taxonômica.
   * Determina em qual arquivo `execute/{front}.ts` o handler vive.
   */
  front: IntentFront
  /** Fix 24 — Domínio dentro da frente. */
  domain: IntentDomain
  /** Fix 24 — Subdomínio (granularidade fina). */
  subdomain: IntentSubdomain
  /** Em qual variant da tool esse intent pode aparecer (intent-prompt.ts). */
  tool_variants: Array<'finance' | 'action' | 'query' | 'social' | 'general'>
  /** Se precisa de handler dedicado em executeQuery/executeAction/etc. */
  requires_execute_handler: boolean
  /** Se precisa de handler dedicado em renderQueryResult/renderActionDone/etc. */
  requires_render_handler: boolean
  /**
   * Token literal que o test procura no source dos handlers (com `rg`).
   * Ex.: `case 'subcategories_list':` → token = `case 'subcategories_list'`.
   * Permite detectar quando alguém adicionou a capacidade mas esqueceu o switch case.
   */
  execute_marker?: string
  render_marker?: string
  /**
   * Fix 10: marcador de invariante. Capacidades que TERMINAM com uma pergunta
   * pro usuário (clarification, escolha de subcategoria, edit menu, batch review)
   * DEVEM persistir `menu_state` via `recordLastMenu` no caminho de render.
   * Caso contrário a próxima resposta do usuário cai como "mensagem solta" e o
   * pipeline ignora o contexto. `pipeline_persistence_test.ts` valida.
   */
  produces_question?: boolean
  /** Notas livres pra documentar dependências/edge cases. */
  notes?: string
}

export const INTENT_CONTRACT: readonly CapabilityContract[] = [
  // ─── FRENTE 1: RECEPÇÃO (Operações financeiras) ─────────────────────────
  {
    id: 'finance.expense_register',
    intent_type: 'expense',
    front: 'reception', domain: 'financial', subdomain: 'expense_single',
    tool_variants: ['finance', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "case 'expense'",
    render_marker: "kind === 'expense_recorded'",
  },
  {
    id: 'finance.income_register',
    intent_type: 'income',
    front: 'reception', domain: 'financial', subdomain: 'income_single',
    tool_variants: ['finance', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "case 'income'",
    render_marker: "kind === 'income_recorded'",
  },
  {
    id: 'finance.batch_register',
    intent_type: 'batch',
    front: 'reception', domain: 'financial', subdomain: 'expense_batch',
    tool_variants: ['finance', 'general'],
    requires_execute_handler: false, // batch hoje devolve 'unsupported' no executeIntent (passthrough p/ legacy)
    requires_render_handler: true,
    render_marker: "batch_recorded",
  },

  // ─── FRENTE 3: INTERAÇÃO — Sub-frente CONSULTA ──────────────────────────
  {
    id: 'query.balance',
    intent_type: 'query',
    discriminator: { field: 'topic', value: 'balance' },
    front: 'interaction', domain: 'query', subdomain: 'consult',
    tool_variants: ['query', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "case 'balance'",
    render_marker: "case 'balance'",
  },
  {
    id: 'query.expenses_month',
    intent_type: 'query',
    discriminator: { field: 'topic', value: 'expenses_month' },
    front: 'interaction', domain: 'query', subdomain: 'consult',
    tool_variants: ['query', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "case 'expenses_month'",
    render_marker: "case 'expenses_month'",
  },
  {
    id: 'query.upcoming_bills',
    intent_type: 'query',
    discriminator: { field: 'topic', value: 'upcoming_bills' },
    front: 'interaction', domain: 'query', subdomain: 'consult',
    tool_variants: ['query', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "case 'upcoming_bills'",
    render_marker: "case 'upcoming_bills'",
  },
  {
    id: 'query.budget',
    intent_type: 'query',
    discriminator: { field: 'topic', value: 'budget' },
    front: 'interaction', domain: 'query', subdomain: 'consult',
    tool_variants: ['query', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "case 'budget'",
    render_marker: "case 'budget'",
  },
  {
    id: 'query.help',
    intent_type: 'query',
    discriminator: { field: 'topic', value: 'help' },
    front: 'interaction', domain: 'query', subdomain: 'help',
    tool_variants: ['query', 'general'],
    requires_execute_handler: false, // help é só Render — não consulta banco
    requires_render_handler: true,
    render_marker: "case 'help'",
  },
  {
    id: 'query.subcategories_list',
    intent_type: 'query',
    discriminator: { field: 'topic', value: 'subcategories_list' },
    front: 'interaction', domain: 'query', subdomain: 'list_catalog',
    tool_variants: ['query', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "case 'subcategories_list'",
    render_marker: "case 'subcategories_list'",
    produces_question: true,
    notes:
      'Lista subcategorias reais do org. Suporta: (a) categoria explícita em filters.category, ' +
      '(b) categoria inferida do last_entry, (c) mistura edição+dúvida ("muda pra moradia mas quais subcategorias?") — ' +
      'aplica a categoria E lista subcategorias num único turno, persistindo pending_clarification + menu_state.',
  },

  // ─── FRENTE 2: EDIÇÃO (Ações sobre lançamentos existentes) ──────────────
  {
    id: 'action.cancel_last',
    intent_type: 'action',
    discriminator: { field: 'action', value: 'cancel_last' },
    front: 'edit', domain: 'financial', subdomain: 'cancel_op',
    tool_variants: ['action', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "intent.action === 'cancel_last'",
    render_marker: "args.action === 'cancel_last'",
  },
  {
    id: 'action.change_category',
    intent_type: 'action',
    discriminator: { field: 'action', value: 'change_category' },
    front: 'edit', domain: 'financial', subdomain: 'category_op',
    tool_variants: ['action', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "intent.action === 'change_category'",
    render_marker: "args.action === 'change_category'",
    produces_question: true,
    notes: 'Quando new_value não vem, abre menu de categorias → pergunta. Render DEVE persistir menu_state.',
  },
  {
    id: 'action.edit_last_field',
    intent_type: 'action',
    discriminator: { field: 'action', value: 'edit_last_field' },
    front: 'edit', domain: 'financial', subdomain: 'free_text_op',
    tool_variants: ['action', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "intent.action === 'edit_last_field'",
    render_marker: "args.action === 'edit_last_field'",
    produces_question: true,
    notes: 'Quando o campo é ambíguo, abre menu → render DEVE persistir menu_state.',
  },
  {
    id: 'action.recategorize_recent',
    intent_type: 'action',
    discriminator: { field: 'action', value: 'recategorize_recent' },
    front: 'edit', domain: 'financial', subdomain: 'category_op',
    tool_variants: ['action', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "'recategorize_recent'",
    render_marker: "args.action === 'recategorize_recent'",
  },
  {
    id: 'action.undo_recategorize',
    intent_type: 'action',
    discriminator: { field: 'action', value: 'undo_recategorize' },
    front: 'edit', domain: 'financial', subdomain: 'cancel_op',
    tool_variants: ['action', 'general'],
    requires_execute_handler: true,
    requires_render_handler: true,
    execute_marker: "'undo_recategorize'",
    render_marker: "args.action === 'undo_recategorize'",
  },

  // ─── FRENTE 3: INTERAÇÃO — Sub-frente PERSONALIDADE (smalltalk) ─────────
  // Smalltalk é resolvido inteiro em render (sem execute handler).
  {
    id: 'social.greeting',
    intent_type: 'smalltalk',
    discriminator: { field: 'subtype', value: 'greeting' },
    front: 'interaction', domain: 'social', subdomain: 'smalltalk',
    tool_variants: ['social', 'general'],
    requires_execute_handler: false,
    requires_render_handler: true,
    render_marker: "'greeting'",
  },
  {
    id: 'social.insult',
    intent_type: 'smalltalk',
    discriminator: { field: 'subtype', value: 'insult' },
    front: 'interaction', domain: 'social', subdomain: 'smalltalk',
    tool_variants: ['social', 'general'],
    requires_execute_handler: false,
    requires_render_handler: true,
    render_marker: "'insult'",
  },
  {
    id: 'social.flirt',
    intent_type: 'smalltalk',
    discriminator: { field: 'subtype', value: 'flirt' },
    front: 'interaction', domain: 'social', subdomain: 'smalltalk',
    tool_variants: ['social', 'general'],
    requires_execute_handler: false,
    requires_render_handler: true,
    render_marker: "'flirt'",
  },
  {
    id: 'social.identity',
    intent_type: 'smalltalk',
    discriminator: { field: 'subtype', value: 'identity' },
    front: 'interaction', domain: 'social', subdomain: 'capability_question',
    tool_variants: ['social', 'general'],
    requires_execute_handler: false,
    requires_render_handler: true,
    render_marker: "'identity'",
    notes: 'Fix 23/Invariante 10 — perguntas sobre quem/o quê/de onde a Axia é. Cobre origem/criador/natureza.',
  },
] as const

/**
 * Procura o contrato de uma capacidade pelo seu ID.
 */
export function getContract(id: string): CapabilityContract | undefined {
  return INTENT_CONTRACT.find((c) => c.id === id)
}

/**
 * Lista todas capacidades que dependem de uma camada específica.
 * Útil em validators e em logs de drift.
 */
export function contractsByLayer(layer: 'execute' | 'render'): CapabilityContract[] {
  return INTENT_CONTRACT.filter((c) =>
    layer === 'execute' ? c.requires_execute_handler : c.requires_render_handler,
  )
}
