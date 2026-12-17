/**
 * Contratos tipados para o estágio Intent.
 *
 * A IA NUNCA escreve a resposta final. Ela devolve APENAS um destes objetos.
 * O estágio Render é quem monta o texto pro usuário, usando templates fixos.
 *
 * Isso torna vazamento técnico (`print(default_api...)`, `<ctrl62>`, etc)
 * arquiteturalmente impossível: o texto final nunca passa pela IA.
 */

import { z } from 'npm:zod@3.25.76'
import { makeSafeDescriptionSchema } from './safeDescription.ts'
import { ALL_FIELD_IDS } from '../../_shared/whatsapp/fieldCatalog.ts'

const CanonicalFieldIdSchema = z.enum(ALL_FIELD_IDS as unknown as [string, ...string[]])

// Fronteira anti-vazamento estrutural da IA (tags/JSON/schema fragments)
// em campos de texto natural. Aplicada em Expense/Income/Batch/Edit por
// paridade — evita que `description`/`observation` cheguem contaminados ao
// executor e ao render. Ver contracts/safeDescription.ts.
const SafeDescription = makeSafeDescriptionSchema({ min: 1, field: 'description' })
const SafeObservation = makeSafeDescriptionSchema({ min: 1, max: 140, field: 'observation' })

// ─── Schemas Zod ──────────────────────────────────────────────────────────────

/**
 * Step 8.2 — smalltalk_prefix opcional.
 *
 * Quando o usuário mistura social + ação ("vc é burra mas anota 50 ifood",
 * "te amo, lança 200 mercado"), a IA classifica a AÇÃO (expense/income/etc)
 * e adiciona `smalltalk_prefix.subtype` indicando o tom social detectado.
 * O Render anexa uma frase curta de personalidade ANTES da confirmação,
 * sem perder a ação. Resolve o medo "ou a IA é fofa OU registra, nunca os dois".
 */
export const SmalltalkPrefixSchema = z.object({
  subtype: z.enum([
    'greeting', 'thanks', 'goodbye',
    'insult', 'flirt', 'identity', 'off_topic', 'frustration', 'compliment', 'joke_request',
  ]),
}).optional()

export const ExpenseIntentSchema = z.object({
  type: z.literal('expense'),
  amount: z.number().positive(),
  // Fix 63 — citação da fonte do valor: trecho LITERAL da mensagem de onde o
  // `amount` foi extraído ("113 com 22", "R$ 45,90", "cinco e cinquenta").
  // O guard downstream confere se o trecho existe na mensagem. Não é sugestão:
  // sem citação, a tool call é rejeitada antes do Execute (incidente 30/07).
  amount_source_text: z.string().trim().min(1),
  description: SafeDescription,
  category: z.string().optional(),
  subcategory: z.string().optional(),
  card: z.string().optional(),
  installments: z.number().int().positive().max(48).optional(),
  installments_source_text: z.string().optional(),
  date: z.string().optional(), // YYYY-MM-DD
  // PR-2 Fix #2 — composição "lançar + pago": permite registrar despesa
  // já marcada como paga numa única passada (ex: "lança ifood 35 paguei hoje").
  mark_paid_immediately: z.boolean().optional(),
  paid_at: z.string().optional(), // YYYY-MM-DD (default: hoje BRT)
  // PR-C — observação/justificativa separada da description (motivo, multa,
  // contexto, "pra quem"). Persistida em contas_pagar.observacoes e renderizada com 📝.
  observation: SafeObservation.optional(),
  unfilled_fields: z.array(z.string()).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

export const IncomeIntentSchema = z.object({
  type: z.literal('income'),
  amount: z.number().positive(),
  // Fix 63 — espelho de ExpenseIntentSchema (Invariante de paridade).
  amount_source_text: z.string().trim().min(1),
  description: SafeDescription,
  category: z.string().optional(),
  installments: z.number().int().positive().max(48).optional(),
  installments_source_text: z.string().optional(),
  date: z.string().optional(),
  // PR-2 Fix #2 — também aceita "recebi X já caiu na conta" sem clarification.
  mark_paid_immediately: z.boolean().optional(),
  paid_at: z.string().optional(),
  // PR-C — observação/justificativa (ex: "adiantamento", "13º salário").
  observation: SafeObservation.optional(),
  unfilled_fields: z.array(z.string()).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

export const BatchIntentItemSchema = z.object({
  type: z.enum(['expense', 'income']),
  amount: z.number().positive(),
  // Correção 1 (quarentena) — em LOTE, citação ausente não derruba o turno
  // inteiro: o item entra em quarentena (`quarantined`) e vira pergunta no
  // recibo. Em single (expense/income) a citação continua obrigatória.
  amount_source_text: z.string().trim().min(1).optional(),
  description: SafeDescription,
  category: z.string().optional(),
  subcategory: z.string().optional(),
  card: z.string().optional(),
  installments: z.number().int().positive().max(48).optional(),
  installments_source_text: z.string().optional(),
  date: z.string().optional(),
  mark_paid_immediately: z.boolean().optional(),
  paid_at: z.string().optional(),
  observation: SafeObservation.optional(),
  unfilled_fields: z.array(z.string()).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  /** Correção 1 — item sem citação de valor: não registra, vira pergunta. */
  quarantined: z.boolean().optional(),
  quarantine_reason: z.string().optional(),
  /** Correção 1 — parcelas descartadas por falta de citação literal. */
  installments_stripped: z.boolean().optional(),
})

/**
 * Teto de itens por lote. Áudios longos (3min+) chegam com 25-60 lançamentos:
 * o contrato antigo (24) derrubava o turno inteiro em `too_big` e o pipeline
 * caía no fallback determinístico, gravando parte silenciosamente.
 * Agora o teto é alto e o excedente é truncado com telemetria (`overflow_count`),
 * nunca invalidando o lote.
 */
export const BATCH_ITEMS_MAX = 80

export const BatchIntentSchema = z.object({
  type: z.literal('batch'),
  items: z.array(BatchIntentItemSchema).min(2).max(BATCH_ITEMS_MAX),
  /** Itens que excederam BATCH_ITEMS_MAX e foram truncados no normalize. */
  overflow_count: z.number().int().nonnegative().optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})


export const QueryIntentSchema = z.object({
  type: z.literal('query'),
  topic: z.enum([
    'balance', 'expenses_month', 'income_month', 'budget',
    'card_invoice', 'upcoming_bills', 'category_breakdown',
    'goals', 'investments', 'help',
    // Pergunta direta sobre as opções de subcategoria de uma categoria.
    // Ex.: "quais subcategorias tem em moradia?", "me lista as opções de alimentação".
    // O Render responde com a lista real do org via getOrgCategories().
    'subcategories_list',
    // Fix 19 — pergunta canônica "quais categorias tenho cadastradas?".
    // Render lista todas via getOrgCategories. Usado em fluxos edit_after_query
    // ("quero trocar a categoria do último, quais que tem?").
    'categories_list',
    // Fix 19 — pergunta canônica "quais cartões tenho cadastrados?".
    // Render mostra cartão + final + limite + fatura atual (Invariante 2).
    'cards_list',
    // Fix 19 — pergunta canônica "lista os últimos lançamentos / o que registrei hoje".
    // Render mostra top 10 mais recentes (contas_pagar + contas_receber unidos).
    'recent_entries',
    // Fluxo de caixa do mês: entradas (recebidas/a receber) vs saídas (pagas/a pagar),
    // saldo atual e saldo projetado. Ex.: "qual meu fluxo de caixa", "como tá meu caixa".
    'cashflow',
    // Resumo consolidado do mês: receitas + despesas + saldo + top 3 categorias + total
    // em faturas, num bloco só. Ex.: "como tá meu mês", "resumo do mês".
    'month_summary',
    // "me dá um feedback das anotações", "como estou indo", "avalia meus gastos".
    // Não é lista (recent_entries) nem planilha (month_summary): é leitura
    // avaliativa do que o usuário registrou, com observações verdadeiras.
    'entries_review',
    // Move I.45 — "onde posso economizar?", "como cortar gastos?": retrato
    // financeiro factual em níveis (1..4) com sugestões sobre dados reais.
    'savings_insight',
  ]),
  filters: z.record(z.unknown()).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

export const ActionIntentSchema = z.object({
  type: z.literal('action'),
  action: z.enum([
    'cancel_last', 'edit_last', 'pay_bill', 'mark_received',
    'change_category', 'change_subcategory', 'change_card', 'change_date', 'change_value', 'undo',
    'menu_choice',
    'edit_last_field',
    'edit_batch_item_field',
    'select_active_item',
    'resolve_ambiguity',
    'escalate_to_app',
    'budget_list_expenses',
    'budget_compare_months',
    'budget_suggest_limit',
    'budget_setup_daily_alert',
    'budget_cancel_daily_alert',
    // Step 8.5 — recategorização flexível com escopo NLP
    // Cobre: "muda categoria do último", "muda os 3 últimos pra alimentação",
    // "todos do nubank de hoje pra geral", "as últimas do mercado pra hortifruti".
    // Resolve candidatos pelas últimas 10 entradas + aprende silenciosamente.
    'recategorize_recent',
    // Step 8.5 — desfaz o último batch de recategorize_recent (janela 60s)
    'undo_recategorize',
    // Step 9 — recategorização múltipla numa só mensagem.
    // "categoria do inter é gastos gerais e do nubank é moradia" → 2 operações.
    // Cada operação tem o mesmo escopo de recategorize_recent (by_card/by_supplier/by_day/last_n).
    // Limite arquitetural: 5 operações por mensagem (acima disso → escalate_to_app).
    // payload.operations = [{ scope, card_hint?, supplier_hint?, day?, n?, new_category?, new_subcategory? }, ...]
    'multi_recategorize',
    // Fix 41 — edição múltipla composta de batch_draft em uma só mensagem.
    // "item 2 é alimentação, item 3 é moradia, item 4 é salário" → 3 operações
    // aplicadas em loop sequencial sobre o batch_draft. Quando o batch fica
    // 100% pronto após as edições (todos itens com categoria + subcategoria),
    // dispara commit imediato via finalizeBatchAutoRegisterHandoff.
    // Quando sobra item incompleto, mantém draft + microergunta cirúrgica.
    // Limite: 5 edições por mensagem (anti-token-burn). Acima disso → magic link.
    // payload.actions = [{ item_index: number; raw_value: string }, ...]
    'edit_batch_items_composite',
    // Fix 42 Parte B — aplica UMA categoria a TODOS os itens do batch_draft.
    // Caso real (Vinícius): "Lancar como pessoal" / "Categoria pessoal" /
    // "Lancar essas na categoria pessoal" / "Tudo pra alimentação".
    // Loop sequencial de applyBatchDraftEdit({ field: 'category', value }) por item;
    // subcategoria é resolvida individualmente pelo próprio applyBatchDraftEdit
    // (já chama autoResolveSubcategory por item internamente).
    // Quando categoria pedida não existe no catálogo da org E classification_source
    // é 'user_explicit', o handler dispara autoCreateCategoryIfMissing antes do loop.
    // payload = { category: string; classification_source: 'user_explicit' }
    'edit_batch_all_items_category',
    // PR-D — Correção pós-turno coordenado.
    // Quando o turno anterior teve ≥2 itens (foto + áudio + texto, etc) e
    // AXIA gravou snapshot em `whatsapp_conversation_state.last_coordinated_turn`,
    // o usuário pode pedir ajuste por posição ("muda o #2 pra 50") OU
    // por label parcial ("o do restaurante é pessoal").
    // payload = {
    //   target_idx?: number,             // 1-based, do snapshot
    //   target_label_hint?: string,      // fuzzy match restrito ao snapshot
    //   field: 'amount'|'description'|'category'|'subcategory'|'card'|'account'|'date'|'installments'|'installment_amount',
    //   value: string | number
    // }
    // Executor: process-whatsapp/pipeline/execute/editCoordinatedTurn.ts
    // Gate: kill switch `whatsapp.coordinated_turn_edit` (default OFF).
    'edit_coordinated_turn_item',
    // PR-D — Cancelamento (soft via status='cancelado') de UM item do último
    // turno coordenado. Mesmo target schema do edit_coordinated_turn_item.
    // payload = { target_idx?: number, target_label_hint?: string }
    'cancel_coordinated_turn_item',
    // Rodada 3 — Preferência WhatsApp: default de status de lançamento
    // ("lançar como pago" ou "deixar pendente"). Payload esperado:
    //   { direction: 'expense'|'income'|'both', value: 'pago'|'pendente' }
    // Executor: pipeline/execute/edit.ts → RPC `set_wa_status_preference`.
    'set_wa_status_preference',
  ]),
  reference: z.string().optional(),
  payload: z.record(z.unknown()).optional(),
  // Step 9 — cancelamento em lote via voz/texto.
  // "cancela os 3 últimos" → cancel_scope='last_n', count=3.
  // "apaga tudo que mandei agora" / "cancela esses lançamentos que acabei de mandar"
  //   → cancel_scope='recent_window' (usa janela curta de ~10min).
  // PR-3e Fix 1 — "cancela o 1 e o 3" (após Axia mostrar lista numerada)
  //   → cancel_scope='by_indices', indices=[1,3]. Resolve via last_topic
  //   `recent_entries.listed_entries`. Out-of-range → clarification.
  // PR-A (auditoria IA-first 2026-06-23) — "tira o 7 e o 10", "aquele do mercado",
  //   "do 1 ao 5", "todos menos o 3", "os dois últimos" — qualquer combinação de
  //   indices / ordinals / refs_textuais / range / exclude. Resolvido por
  //   `resolveCancelTargets` contra batch_items do last_menu (`batch_recorded`)
  //   ou listed_entries. Aposenta `NUMERIC_MULTI_VERB_RE` em route.ts.
  //   `cancel_scope='by_refs'` sinaliza esse modo composto; `by_indices` segue
  //   funcional como fast-path quando só vieram índices literais.
  // Quando ausente, segue o fluxo single-item legado (1 candidato → confirma sim/não).
  cancel_scope: z.enum(['last_n', 'recent_window', 'by_indices', 'by_refs']).optional(),
  count: z.number().int().positive().max(10).optional(),
  indices: z.array(z.number().int().positive().max(20)).max(20).optional(),
  // PR-A — campos compostos pro `resolveCancelTargets` IA-first
  ordinals: z.array(z.enum(['first', 'last', 'penultimate', 'antepenultimate'])).max(4).optional(),
  refs_textuais: z.array(z.string().min(1).max(40)).max(10).optional(),
  range: z.object({
    from: z.number().int().positive().max(20),
    to: z.number().int().positive().max(20),
  }).optional(),
  exclude: z.array(z.number().int().positive().max(20)).max(20).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

export const SmalltalkIntentSchema = z.object({
  type: z.literal('smalltalk'),
  // 12 subtypes — 5 originais + 7 de personalidade resiliente.
  // A IA decide o subtype; renderSmalltalk produz reply educado, com humor leve,
  // sempre convergindo pro sistema (concierge financeira). Nada quebra em
  // insulto/flerte/off-topic — o pipeline tem rota pra tudo.
  subtype: z.enum([
    'greeting', 'thanks', 'help', 'goodbye', 'unknown',
    'insult', 'flirt', 'identity', 'off_topic', 'frustration', 'compliment', 'joke_request',
  ]),
  confidence: z.number().min(0).max(1).default(0.9),
})

export const ClarificationIntentSchema = z.object({
  type: z.literal('clarification'),
  // Fix 36 — `reason` agora é tolerante. A IA, sob pressão de contexto longo
  // (batch ativo + 4 itens + alerts), às vezes esquece o campo. Antes isso
  // causava 3 retries Zod + fallback offline → "Não captei totalmente". Como
  // todos os consumidores que LEEM `reason` tratam strings genéricas, fazer
  // default não regride nada — só evita o crash.
  reason: z.string().default('unspecified'),
  suggested_questions: z.array(z.string()).max(3).default([]),
  confidence: z.number().min(0).max(1).default(0.5),
  // Fase 3 IA-first: quando a IA pergunta algo, ela DEVE declarar qual campo está esperando.
  // Permite o pipeline persistir pending_clarification e resolver a próxima resposta
  // do usuário no contexto certo (sem regex, sem handler binário).
  awaiting_field: z.string().optional(),
  field_hint: z.string().optional(),
  question_asked: z.string().optional(),
  context_label: z.string().optional(),
  // Fix 56.1 — telemetria opcional: estratégia que a IA escolheu pra microergunta.
  // NÃO afeta lógica do pipeline; só observabilidade pra medir liberdade da IA.
  // - binary_confirm: "é A ou B?"
  // - ab_choice: oferece 2 opções nomeadas
  // - anchored_open: pergunta aberta com âncora (descrição+valor do item ativo)
  // - narrow_one_thing: foca em um único campo que falta
  clarification_strategy: z
    .enum(['binary_confirm', 'ab_choice', 'anchored_open', 'narrow_one_thing'])
    .optional(),
  // Fix 56.22 — draft parcial preenchido pelo Gemini ANTES da clarification ser
  // emitida. Permite que campos já deduzidos (valor, descrição, categoria etc.)
  // sejam persistidos em pending_transaction e devolvidos como
  // <DRAFT_PARCIAL_ATIVO> no próximo turno — eliminando microperguntas isoladas.
  amount: z.number().positive().optional(),
  description: SafeDescription.optional(),
  category: z.string().optional(),
  subcategory: z.string().optional(),
  card: z.string().optional(),
  account: z.string().optional(),
  entry_type: z.enum(['expense', 'income']).optional(),
  due_date: z.string().optional(),
  installments: z.number().int().positive().optional(),
})

// Fase 3 IA-first: a IA recebe pending_clarification no prompt e devolve este intent
// quando interpreta a resposta do usuário no contexto da pergunta anterior.
// O pipeline mescla resolved_value no pending_transaction e dispara o registro.
// Plano B (Lean multi-field): `awaiting_field` agora é opcional. Stable
// continua mandando — V3 tolera ausência e (em runtime) promove pra edit_last_entry
// quando há last_entry_snapshot e o payload trouxer category/subcategory/etc.
// `resolved_value` também opcional (pode vir só nos campos shorthand abaixo).
export const ResolveClarificationIntentSchema = z.object({
  type: z.literal('resolve_clarification'),
  awaiting_field: z.string().optional(),
  resolved_value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  // Shorthand fields que a IA preenche quando entende o domínio.
  // V3 lê estes pra montar `updates` quando promove pra edit_last_entry.
  category: z.string().optional(),
  subcategory: z.string().optional(),
  amount: z.number().optional(),
  description: SafeDescription.optional(),
  card: z.string().optional(),
  account: z.string().optional(),
  due_date: z.string().optional(),
})

// Fix 56.4 — IA-first contextual edit.
// Quando há <CONTEXTO_ULTIMO_LANCAMENTO> ativo e o usuário pede uma correção
// ("211,14 é o valor da parcela", "muda o vencimento pra dia 10", "põe no Itaú"),
// o Gemini devolve este intent ao invés de `resolve_clarification` (que exigia
// pending_clarification no estado) ou `expense` (que criaria duplicata).
//
// O pipeline aplica via `applyLastEntryEdit(snapshot, field_id, new_value)`,
// que reusa o caminho de executeIntent + renderExpenseRecorded (Fix 53).
//
// `field_id` DEVE ser um id válido do FIELD_CATALOG da entidade do snapshot
// (despesa/receita). Validação é tolerante: se vier id desconhecido, o pipeline
// loga `[fix56.4] unknown_field_id` e cai no fluxo normal de clarification —
// nada quebra.
//
// `derivation_applied` é opcional e meramente declarativo (telemetria): a IA
// pode marcar "amount=installment_amount*installments" pra explicar a regra
// que ela aplicou. O pipeline aplica derivações pelo lookup no catálogo, não
// confia cegamente nesse campo.
export const EditLastEntryIntentSchema = z.object({
  type: z.literal('edit_last_entry'),
  // Single-field path (legado, usado por Stable/V2).
  field_id: CanonicalFieldIdSchema.optional(),
  new_value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  // Plano B (Lean multi-field, ADITIVO): mapa de campos pra atualizar de uma vez.
  // V3 prefere `updates` quando presente; Stable ignora e usa field_id/new_value.
  // Chaves aceitas: category | subcategory | amount | description |
  // target_billing_month (mesmas que executeEditLastEntry aceita).
  updates: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  derivation_applied: z.string().optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

export const RetargetLastEditIntentSchema = z.object({
  type: z.literal('retarget_last_edit'),
  from_field_id: CanonicalFieldIdSchema,
  to_field_id: CanonicalFieldIdSchema,
  corrected_value: z.union([z.string(), z.number(), z.boolean()]),
  reason: z.string().max(240).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
})

// ─── Step 8.4 — Axia Proativa: intents goal e budget ──────────────────────────
// A Axia precisa AGIR sobre Sonhos/Metas e Orçamentos via WhatsApp, não só
// orientar. Estes intents permitem criar/atualizar/listar metas e orçamentos
// direto do chat, fechando o ciclo "provocação → execução real no banco".

export const GoalIntentSchema = z.object({
  type: z.literal('goal'),
  // create: nova meta · add_contribution: aporte em meta existente
  // list: lista metas ativas · update_target: muda o alvo · complete: marca como concluída
  action: z.enum(['create', 'add_contribution', 'list', 'update_target', 'complete']),
  // Para create: título do sonho ("Date dos sonhos", "Geladeira nova", "Viagem Europa")
  title: z.string().optional(),
  // Para create: valor-âncora total a ser alcançado
  target_amount: z.number().positive().optional(),
  // Para create: valor inicial já guardado (vai pra goal_contributions como 1º aporte)
  initial_amount: z.number().nonnegative().optional(),
  // Para add_contribution: valor do aporte
  monthly_amount: z.number().positive().optional(),
  // Para create: prazo em meses (a partir de hoje); se omitido, deadline=null e Axia pergunta
  deadline_months: z.number().int().positive().max(360).optional(),
  // Categoria semântica da meta (alinhada com GOAL_CATEGORY_LABELS no client)
  category: z.enum(['savings','debt','investment','purchase','emergency','travel','education','health','other']).optional(),
  // Para add_contribution/update_target/complete: nome aproximado da meta-alvo
  // (ex: "date" → fuzzy match em "Date dos sonhos"). Resolvido no Execute.
  reference_goal: z.string().optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

export const BudgetIntentSchema = z.object({
  type: z.literal('budget'),
  // create/update: definir limite mensal · list: top 5 do mês · delete: remover
  action: z.enum(['create', 'update', 'list', 'delete']),
  // Categoria-alvo (slug ou label livre — Execute normaliza pra slug do org)
  category: z.string().optional(),
  subcategory: z.string().optional(),
  // Para create/update: limite em BRL
  limit_amount: z.number().positive().optional(),
  // Por enquanto só suportamos mensal (alinhado com schema da tabela budgets)
  period: z.enum(['monthly']).default('monthly'),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

/**
 * PR-3b — `consolidate_batch`
 *
 * Caso: OCR/áudio gerou um lote de N itens (ex: 6 linhas de uma fatura DAE),
 * mas era na verdade UMA transação consolidada (ex: "só tem 1 item de R$272,12
 * pra essa fatura"). Em vez de pedir pra editar item-a-item, o usuário pode
 * cancelar os N e gravar 1 numa única passada.
 *
 * Alvo dos itens a cancelar:
 *   - `target_batch_ref: 'recent_batch'` → resolve via `recent_batch_context`
 *     (TTL 10min) gravado em `whatsapp_conversation_state.menu_payload`.
 *   - `ids[]` (UUIDs reais de contas_pagar/contas_receber) → caminho explícito,
 *     usado quando a IA já tem os IDs do contexto do prompt.
 *
 * Pelo menos UM dos dois é obrigatório (validado em runtime no executor).
 */
export const ConsolidateBatchReplacementSchema = z.object({
  type: z.enum(['expense', 'income']),
  amount: z.number().positive(),
  amount_source_text: z.string().trim().min(1),
  description: SafeDescription,
  category: z.string().optional(),
  subcategory: z.string().optional(),
  card: z.string().optional(),
  installments: z.number().int().positive().max(48).optional(),
  installments_source_text: z.string().optional(),
  date: z.string().optional(),
  mark_paid_immediately: z.boolean().optional(),
  paid_at: z.string().optional(),
})

export const ConsolidateBatchIntentSchema = z.object({
  type: z.literal('consolidate_batch'),
  target_batch_ref: z.enum(['recent_batch']).optional(),
  ids: z.array(z.string().uuid()).max(24).optional(),
  replacement: ConsolidateBatchReplacementSchema,
  reason: z.string().max(200).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  smalltalk_prefix: SmalltalkPrefixSchema,
})

// União discriminada — fonte única de verdade
export const IntentSchema = z.discriminatedUnion('type', [
  ExpenseIntentSchema,
  IncomeIntentSchema,
  BatchIntentSchema,
  QueryIntentSchema,
  ActionIntentSchema,
  SmalltalkIntentSchema,
  ClarificationIntentSchema,
  ResolveClarificationIntentSchema,
  EditLastEntryIntentSchema, // Fix 56.4
  RetargetLastEditIntentSchema,
  GoalIntentSchema,
  BudgetIntentSchema,
  ConsolidateBatchIntentSchema, // PR-3b
])

export type Intent = z.infer<typeof IntentSchema>
export type ExpenseIntent = z.infer<typeof ExpenseIntentSchema>
export type IncomeIntent = z.infer<typeof IncomeIntentSchema>
export type BatchIntent = z.infer<typeof BatchIntentSchema>
export type QueryIntent = z.infer<typeof QueryIntentSchema>
export type ActionIntent = z.infer<typeof ActionIntentSchema>
export type SmalltalkIntent = z.infer<typeof SmalltalkIntentSchema>
export type ClarificationIntent = z.infer<typeof ClarificationIntentSchema>
export type ResolveClarificationIntent = z.infer<typeof ResolveClarificationIntentSchema>
export type EditLastEntryIntent = z.infer<typeof EditLastEntryIntentSchema> // Fix 56.4
export type RetargetLastEditIntent = z.infer<typeof RetargetLastEditIntentSchema>
export type GoalIntent = z.infer<typeof GoalIntentSchema>
export type BudgetIntent = z.infer<typeof BudgetIntentSchema>
export type ConsolidateBatchIntent = z.infer<typeof ConsolidateBatchIntentSchema>
export type ConsolidateBatchReplacement = z.infer<typeof ConsolidateBatchReplacementSchema>

// ─── Validação segura ─────────────────────────────────────────────────────────

export type ZodIssueLite = {
  path: string
  code: string
  message: string
  expected?: unknown
  received?: unknown
}

export type IntentValidationResult =
  | { ok: true; intent: Intent }
  | { ok: false; error: string; issues: ZodIssueLite[]; raw?: unknown; intent_unrepaired?: Intent }

// ─── Contrato de ALVO em ações de edição ──────────────────────────────────────
//
// Caso real (trace 06874df7): usuário respondeu "pode colocar em pessoal" a um
// recibo. A IA classificou `{type:'action', action:'edit_last_field'}` com
// `payload` VAZIO — passava no Zod (payload era `.optional()`), quebrava lá na
// frente no executor e o usuário recebia um tutorial genérico.
//
// Agora o contrato é explícito: ação de edição SEM alvo é saída inválida.
// A recuperação NÃO é regex — é um repair pass NLP com contexto (pipeline-v3).
export const EDIT_ACTION_MISSING_TARGET_CODE = 'edit_action_missing_target'
export const EDIT_LAST_ENTRY_MISSING_TARGET_CODE = 'edit_last_entry_missing_target'

export const EDIT_TARGET_ACTIONS = new Set<string>([
  'edit_last',
  'edit_last_field',
  'change_category',
  'change_subcategory',
  'change_card',
  'change_date',
  'change_value',
])

const EDIT_TARGET_KEYS = [
  'category', 'categoria', 'subcategory', 'subcategoria',
  'amount', 'valor', 'description', 'descricao', 'descrição',
  'card', 'cartao', 'cartão', 'credit_card_name', 'credit_card_id',
  'date', 'due_date', 'vencimento', 'data_vencimento', 'target_billing_month',
]

function hasFilledKey(source: Record<string, unknown> | null | undefined): boolean {
  if (!source || typeof source !== 'object') return false
  for (const k of EDIT_TARGET_KEYS) {
    const v = (source as Record<string, unknown>)[k]
    if (v === null || v === undefined) continue
    if (typeof v === 'string' && v.trim() === '') continue
    return true
  }
  return false
}

/**
 * Ação de edição precisa dizer O QUE mudar. Aceita o alvo na raiz
 * (schema unificado), em `payload.updates`, ou em `payload.field`+`value`.
 */
export function validateActionEditTargets(intent: Intent, rawShape?: unknown): ZodIssueLite[] {
  if ((intent as any)?.type === 'edit_last_entry') {
    const edit = intent as EditLastEntryIntent
    const hasSingle = edit.field_id !== undefined && edit.new_value !== undefined
    const hasUpdates = edit.updates !== undefined && Object.keys(edit.updates).length > 0
    if (hasSingle || hasUpdates) return []
    return [{
      path: 'field_id',
      code: EDIT_LAST_ENTRY_MISSING_TARGET_CODE,
      message: 'edit_last_entry exige field_id/new_value ou updates',
    }]
  }
  if ((intent as any)?.type !== 'action') return []
  const action = String((intent as any).action ?? '')
  if (!EDIT_TARGET_ACTIONS.has(action)) return []

  // Zod remove chaves desconhecidas: campos na RAIZ (classify_unified) só
  // existem no objeto cru. Olhamos os dois.
  const parsedRoot = intent as unknown as Record<string, unknown>
  const rawRoot = (rawShape && typeof rawShape === 'object')
    ? rawShape as Record<string, unknown>
    : parsedRoot
  const root = { ...rawRoot, ...parsedRoot }

  const payload = (root.payload && typeof root.payload === 'object')
    ? root.payload as Record<string, unknown>
    : null
  const updates = (payload?.updates && typeof payload.updates === 'object')
    ? payload.updates as Record<string, unknown>
    : null

  const field = String(payload?.field ?? payload?.target_field ?? payload?.campo ?? '').trim()
  const value = payload?.value ?? payload?.new_value ?? (payload as any)?.newValue ?? payload?.valor
  const hasFieldValue = field.length > 0 && value !== undefined && value !== null && String(value).trim() !== ''

  if (hasFilledKey(root) || hasFilledKey(payload) || hasFilledKey(updates) || hasFieldValue) return []

  return [{
    path: 'payload',
    code: EDIT_ACTION_MISSING_TARGET_CODE,
    message: `ação '${action}' exige o alvo da edição (campo + valor) no payload ou na raiz`,
    expected: 'field+value | updates | campo na raiz',
    received: payload ? 'payload sem alvo' : 'payload ausente',
  }]
}

/** True quando a ÚNICA falha do contrato é o alvo ausente da edição. */
export function isEditTargetOnlyFailure(issues: ZodIssueLite[] | undefined | null): boolean {
  if (!issues || issues.length === 0) return false
  return issues.every((i) => i.code === EDIT_ACTION_MISSING_TARGET_CODE)
}


/**
 * Pré-normalizador defensivo (Lean MAX fix — gemini-2.5-flash-lite).
 *
 * Em modo lean_max, o flash-lite consistentemente devolve smalltalk como:
 *   `{ type: 'smalltalk', smalltalk_prefix: { subtype: 'identity' }, confidence: 0.9 }`
 * em vez do contrato esperado:
 *   `{ type: 'smalltalk', subtype: 'identity', confidence: 0.9 }`
 *
 * Como `smalltalk_prefix.subtype` usa o mesmo enum de `SmalltalkIntentSchema.subtype`,
 * promover o campo aninhado pra raiz é seguro e mantém o schema estrito.
 */
const QUERY_TOPIC_ENUM = new Set<string>([
  'balance', 'expenses_month', 'income_month', 'budget',
  'card_invoice', 'upcoming_bills', 'category_breakdown',
  'goals', 'investments', 'help',
  'subcategories_list', 'categories_list', 'cards_list', 'recent_entries',
  'cashflow', 'month_summary', 'entries_review',
])

/**
 * Fonte única de sinônimos sintáticos.
 *
 * O Gemini, sob pressão de prompts longos, eventualmente emite valores válidos
 * semanticamente (gratitude/farewell/greet/edit) que o Zod rejeita porque o
 * enum só aceita o canônico (thanks/goodbye/greeting/edit_last_entry). Sem
 * este mapeamento, esses turnos disparam retry + secondary, queimando ~60s
 * de latência e 3 chamadas de IA. Aqui mapeamos sinônimos NÃO-AMBÍGUOS pra
 * forma canônica ANTES do safeParse — nada de inferência, nada de bypass.
 */
const SMALLTALK_SUBTYPE_SYNONYMS: Record<string, string> = {
  gratitude: 'thanks', grateful: 'thanks', thank_you: 'thanks', appreciation: 'thanks',
  farewell: 'goodbye', bye: 'goodbye', bye_bye: 'goodbye', goodnight: 'goodbye',
  greet: 'greeting', hello: 'greeting', hi: 'greeting', salutation: 'greeting',
}

const INTENT_TYPE_SYNONYMS: Record<string, string> = {
  edit: 'edit_last_entry',
  edit_last: 'edit_last_entry',
  register: 'expense',
  registrar: 'expense',
}

function normalizeSubtypeAlias(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const key = value.toLowerCase().trim()
  return SMALLTALK_SUBTYPE_SYNONYMS[key] ?? value
}

function normalizeIntentShape(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const r = { ...(raw as Record<string, any>) }

  // 1) Aliases de `intent.type` (não-ambíguos)
  if (typeof r.type === 'string') {
    const key = r.type.toLowerCase().trim()
    const canonical = INTENT_TYPE_SYNONYMS[key]
    if (canonical && canonical !== r.type) {
      console.info('[intent_type_alias_promoted]', JSON.stringify({ from: r.type, to: canonical }))
      r.type = canonical
    }
  }

  // 2) Sinônimos em smalltalk.subtype + smalltalk_prefix.subtype
  if (r.type === 'smalltalk' && typeof r.subtype === 'string') {
    const canonical = normalizeSubtypeAlias(r.subtype)
    if (canonical !== r.subtype) {
      console.info('[smalltalk_subtype_alias_promoted]', JSON.stringify({ from: r.subtype, to: canonical }))
      r.subtype = canonical as string
    }
  }
  if (r.smalltalk_prefix && typeof r.smalltalk_prefix === 'object') {
    const sp = { ...(r.smalltalk_prefix as Record<string, any>) }
    if (typeof sp.subtype === 'string') {
      const canonical = normalizeSubtypeAlias(sp.subtype)
      if (canonical !== sp.subtype) sp.subtype = canonical
    }
    r.smalltalk_prefix = sp
  }

  if (r.type === 'smalltalk') {
    const hasRootSubtype = typeof r.subtype === 'string' && r.subtype.length > 0
    const nestedSubtype = r.smalltalk_prefix?.subtype
    if (!hasRootSubtype && typeof nestedSubtype === 'string' && nestedSubtype.length > 0) {
      console.info('[intent_smalltalk_subtype_promoted]', JSON.stringify({
        from: 'smalltalk_prefix.subtype', value: nestedSubtype,
      }))
      return { ...r, subtype: nestedSubtype }
    }
  }

  // Lote gigante: trunca em BATCH_ITEMS_MAX em vez de invalidar o turno inteiro
  // (`too_big` derrubava o áudio longo pro fallback determinístico).
  if (r.type === 'batch' && Array.isArray(r.items) && r.items.length > BATCH_ITEMS_MAX) {
    const overflow = r.items.length - BATCH_ITEMS_MAX
    console.warn('[batch_items_truncated]', JSON.stringify({
      received: r.items.length, kept: BATCH_ITEMS_MAX, overflow_count: overflow,
    }))
    r.items = r.items.slice(0, BATCH_ITEMS_MAX)
    r.overflow_count = overflow
  }


  if (r.type === 'query') {
    const hasTopic = typeof r.topic === 'string' && r.topic.length > 0
    if (!hasTopic) {
      const aliasValues: Array<{ from: string; value: any }> = [
        { from: 'action', value: r.action },
        { from: 'kind', value: r.kind },
        { from: 'query_topic', value: r.query_topic },
        { from: 'topic_name', value: r.topic_name },
        { from: 'filters.topic', value: r.filters?.topic },
        { from: 'query.topic', value: r.query?.topic },
      ]
      for (const a of aliasValues) {
        if (typeof a.value === 'string' && QUERY_TOPIC_ENUM.has(a.value)) {
          console.info('[query_topic_alias_promoted]', JSON.stringify({ from: a.from, value: a.value }))
          return { ...r, topic: a.value }
        }
      }
    }
  }
  return r
}

export function validateIntent(raw: unknown): IntentValidationResult {
  const normalized = normalizeIntentShape(raw)
  const parsed = IntentSchema.safeParse(normalized)
  if (parsed.success) {
    const citationIssues = validateConditionalMoneyCitations(parsed.data)
    if (citationIssues.length > 0) {
      return {
        ok: false,
        error: citationIssues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; '),
        issues: citationIssues,
        raw,
      }
    }
    const editTargetIssues = validateActionEditTargets(parsed.data, normalized)
    if (editTargetIssues.length > 0) {
      return {
        ok: false,
        error: editTargetIssues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; '),
        issues: editTargetIssues,
        raw,
        // Repair pass NLP (pipeline-v3) recebe a intent como veio: o alvo some,
        // a INTENÇÃO de editar não. Sem isso o turno cairia no retry caro.
        intent_unrepaired: parsed.data,
      }
    }
    return { ok: true, intent: parsed.data }
  }
  const issues: ZodIssueLite[] = parsed.error.issues.map((i: any) => ({
    path: Array.isArray(i.path) ? i.path.join('.') : String(i.path ?? ''),
    code: String(i.code ?? 'invalid'),
    message: String(i.message ?? ''),
    expected: i.expected,
    received: i.received,
  }))
  return {
    ok: false,
    error: issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; '),
    issues,
    raw,
  }
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function validateInstallmentCitation(
  value: { installments?: number | null; installments_source_text?: string | null },
  pathPrefix: string,
): ZodIssueLite | null {
  const installments = Number(value.installments ?? 0)
  if (!Number.isFinite(installments) || installments <= 1) return null
  if (hasNonEmptyString(value.installments_source_text)) return null
  return {
    path: pathPrefix ? `${pathPrefix}.installments_source_text` : 'installments_source_text',
    code: 'custom',
    message: 'installments_source_text é obrigatório quando installments > 1',
    expected: 'non-empty string',
    received: typeof value.installments_source_text,
  }
}

/**
 * Correção 1 — quarentena por item no LOTE.
 *
 * Antes: um item sem citação derrubava o lote inteiro (all-or-nothing), o turno
 * virava `v3_ai_structural_failure` e o usuário recebia o menu genérico mesmo
 * com 20 itens perfeitamente entendidos pela IA.
 *
 * Agora:
 *  - `installments > 1` sem citação literal → parcelas descartadas (vira à
 *    vista, marcado `installments_stripped`), o item continua vivo.
 *  - sem `amount_source_text` → item marcado `quarantined`: não é registrado,
 *    vira pergunta consolidada no recibo.
 *  - falha estrutural só quando NENHUM item sobrevive.
 *
 * Single (expense/income/consolidate_batch) segue all-or-nothing: lá o
 * bloqueio é o comportamento correto (Fix 56.29 — amount grounding).
 */
function quarantineBatchItems(intent: Intent): ZodIssueLite[] {
  if (intent.type !== 'batch') return []
  let survivors = 0
  intent.items.forEach((item, index) => {
    if (validateInstallmentCitation(item, `items.${index}`)) {
      console.warn('[batch_item_installments_stripped]', JSON.stringify({
        index, installments: item.installments, description: item.description,
      }))
      delete (item as { installments?: number }).installments
      delete (item as { installments_source_text?: string }).installments_source_text
      ;(item as { installments_stripped?: boolean }).installments_stripped = true
    }
    if (!hasNonEmptyString(item.amount_source_text)) {
      console.warn('[batch_item_quarantined]', JSON.stringify({
        index, reason: 'amount_uncited', description: item.description,
      }))
      ;(item as { quarantined?: boolean }).quarantined = true
      ;(item as { quarantine_reason?: string }).quarantine_reason = 'amount_uncited'
      return
    }
    survivors += 1
  })
  if (survivors === 0) {
    return [{
      path: 'items',
      code: 'custom',
      message: 'nenhum item do lote tem citação literal de valor',
      expected: 'ao menos 1 item com amount_source_text',
      received: 'todos em quarentena',
    }]
  }
  return []
}

function validateConditionalMoneyCitations(intent: Intent): ZodIssueLite[] {
  const issues: ZodIssueLite[] = []
  if (intent.type === 'expense' || intent.type === 'income') {
    const issue = validateInstallmentCitation(intent, '')
    if (issue) issues.push(issue)
  }
  if (intent.type === 'batch') {
    issues.push(...quarantineBatchItems(intent))
  }
  if (intent.type === 'consolidate_batch') {
    const issue = validateInstallmentCitation(intent.replacement, 'replacement')
    if (issue) issues.push(issue)
  }
  return issues
}

// ─── Paridade Contrato ↔ Tool Schema (CI gate) ───────────────────────────────
// Derivados do próprio IntentSchema. Consumidos pelo teste de paridade
// (intent_contract_parity_test.ts) que falha o build se o tool JSON enviado
// ao Gemini ficar desalinhado destes enums.

function discriminatedTypes(): string[] {
  const opts = (IntentSchema as any)._def?.options ?? []
  return opts
    .map((s: any) => s?._def?.shape?.()?.type?._def?.value)
    .filter((v: unknown): v is string => typeof v === 'string')
}

export const CONTRACT_INTENT_TYPES: readonly string[] = discriminatedTypes()
export const CONTRACT_QUERY_TOPICS: readonly string[] = (QueryIntentSchema._def.shape().topic as any)._def.values
export const CONTRACT_ACTION_NAMES: readonly string[] = (ActionIntentSchema._def.shape().action as any)._def.values
export const CONTRACT_SMALLTALK_SUBTYPES: readonly string[] = (SmalltalkIntentSchema._def.shape().subtype as any)._def.values
