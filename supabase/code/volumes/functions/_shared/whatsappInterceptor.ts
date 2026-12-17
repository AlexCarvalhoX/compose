/**
 * Interceptor de comandos numéricos do WhatsApp.
 *
 * Roda ANTES da IA. Determinístico, sem custo de token.
 * Lê estado da tabela `whatsapp_conversation_state`, processa comandos
 * `[1]/[2]/[3]/[4]/[1.1]/[1.2]/[1.3]/[S]/[N]/[A-E]/[0]/desfaz`.
 *
 * Janela de 2 horas. Confirmação visual obrigatória antes de qualquer ação.
 */

import {
  parseNumericCommand,
  parseYesNo,
  parseLetterChoice,
  formatEntryPreview,
  formatLastEntriesList,
  formatBRL,
  formatBillingMonth,
  formatRelativeDate,
  formatFullDate,
  formatEditMenu,
  formatEditDiff,
  type EditPatch,
  editWindowExpiredMessage,
  getRandomError,
  formatRuleConflictPrompt,
  formatClassificationLabel,
  formatImageContextResolutionMessage,
  formatPendingBatchGuidance,
  messages,
} from './messages.ts'
import { resolveCardDueDate } from './cardDueDate.ts'
import {
  buildCategoryMenu,
  buildSubcategoryMenu,
  loadCandidates,
  findFuzzyMatch,
  createCustomCategory,
  createCustomSubcategory,
  looksLikeOptionsQuery,
  type CategoryOption,
} from './categoryMenuBuilder.ts'
import { learnClassificationRule } from './learnClassificationRule.ts'
import type { BatchDraft, BatchDraftField } from '../process-whatsapp/contracts/batch-draft.ts'
import {
  coerceBatchDraft,
  updateBatchDraftSelection,
  applyBatchDraftFieldUpdate,
  renderBatchDraftPreview,
  renderBatchDraftItemPicker,
  renderBatchDraftFieldPicker,
  renderBatchDraftFieldPrompt,
} from '../process-whatsapp/pipeline/batch-review.ts'
import { enrichBatchDraftForPreview } from '../process-whatsapp/pipeline/batch-draft-enrichment.ts'

const WINDOW_MS = 2 * 60 * 60 * 1000 // 2 horas
const UNDO_WINDOW_MS = 10 * 60 * 1000 // 10 min para `desfaz`

export type MenuState =
  | 'awaiting_root_confirm'      // mostrou preview do último, esperando S/N
  | 'edit_submenu'               // mostrou menu vertical [1]..[9], esperando escolha
  | 'awaiting_value'             // esperando novo valor numérico
  | 'awaiting_description'       // esperando nova descrição
  | 'awaiting_date'              // esperando nova data (DD/MM, dia X, hoje, amanhã)
  | 'awaiting_billing_month_choice'
  | 'awaiting_installments'      // esperando número de parcelas
  | 'confirm_installments'       // mostrou preview "vai virar Nx", esperando S/N
  | 'awaiting_free_edit'         // esperando texto livre pra IA interpretar
  | 'confirm_free_edit'          // mostrou diff do patch IA, esperando S/N
  | 'awaiting_category'          // [legacy] esperando nome livre de categoria
  | 'awaiting_subcategory'       // [legacy] esperando nome livre de subcategoria
  | 'choosing_category'          // mostrou lista numerada de categorias [1-8/9/0]
  | 'choosing_subcategory'       // mostrou lista numerada de subcategorias [1-8/9/0]
  | 'awaiting_new_cat_name'      // [0] foi escolhido, esperando nome da nova categoria
  | 'awaiting_new_sub_name'      // [0] foi escolhido, esperando nome da nova subcategoria
  | 'confirm_create_cat'         // mostrou "Criar X? S/N"
  | 'confirm_create_sub'         // mostrou "Criar X? S/N"
  | 'choosing_entry'             // mostrou A-E, esperando seleção
  | 'cancel_confirm'             // confirmando cancelamento [S]/[N]
  | 'undo_window'                // pós-cancelamento, aceitando "desfaz" 10min
  | 'confirm_rule_update'        // mostrou conflito de regra ("antes era X, agora Y?"), esperando S/N
  | 'awaiting_batch_confirm'
  | 'awaiting_batch_item_pick'
  | 'awaiting_batch_field_pick'
  | 'awaiting_batch_field_value'
  | 'awaiting_image_context_resolution'

export interface ConversationState {
  phone: string
  organization_id: string
  last_entry_id: string | null
  last_entry_table: string | null
  last_entry_snapshot: any
  menu_state: MenuState | null
  menu_payload: any
  expires_at: string
  updated_at: string
}

export interface PendingBatchMetadata {
  batch_preview_sent_at?: string | null
  batch_auto_confirm_at?: string | null
  batch_auto_confirm_not_before_at?: string | null
  batch_auto_confirm_scheduled_for?: string | null
  batch_auto_confirmed_at?: string | null
  batch_resolution_policy?: 'auto_confirm_after_1m' | null
  batch_auto_confirm_job_name?: string | null
  batch_auto_confirm_action_id?: string | null
}

export interface InterceptResult {
  handled: boolean
  reply?: string
  newState?: Partial<ConversationState> | null  // null = clear state
  action?: string
  payload?: Record<string, unknown>
}

interface ImageContextResolutionPayload {
  resolution_kind?: 'resume_previous_adjustment' | 'treat_as_new_financial_input' | 'ask_disambiguation' | 'generic_visual_context' | 'post_creation_followup'
  entry_description?: string | null
  entry_amount?: number | null
  entry_id?: string | null
  entry_table?: 'contas_pagar' | 'contas_receber' | null
  category_name?: string | null
}

const BATCH_FIELD_BY_OPTION: Record<number, BatchDraftField> = {
  1: 'amount_total',
  2: 'card_name',
  3: 'installments',
  4: 'due_date',
  5: 'category',
  6: 'subcategory',
  7: 'description',
  8: 'type',
}

function readBatchDraftFromState(state: ConversationState | null): BatchDraft | null {
  return coerceBatchDraft(state?.menu_payload?.batch_draft)
}

export function shouldAutoCommitPendingBatch(state: ConversationState | null, text: string): boolean {
  void state
  void text
  return false
}

export function getPendingBatchMetadata(state: ConversationState | null): PendingBatchMetadata {
  const payload = (state?.menu_payload && typeof state.menu_payload === 'object') ? state.menu_payload : {}
  return {
    batch_preview_sent_at: payload.batch_preview_sent_at ?? null,
    batch_auto_confirm_at: payload.batch_auto_confirm_at ?? null,
    batch_auto_confirm_not_before_at: payload.batch_auto_confirm_not_before_at ?? null,
    batch_auto_confirm_scheduled_for: payload.batch_auto_confirm_scheduled_for ?? null,
    batch_auto_confirmed_at: payload.batch_auto_confirmed_at ?? null,
    batch_resolution_policy: payload.batch_resolution_policy ?? null,
    batch_auto_confirm_job_name: payload.batch_auto_confirm_job_name ?? null,
    batch_auto_confirm_action_id: payload.batch_auto_confirm_action_id ?? null,
  }
}

// ─── State helpers ────────────────────────────────────────────────────────────

export async function readState(supabase: any, phone: string): Promise<ConversationState | null> {
  const { data } = await supabase
    .from('whatsapp_conversation_state')
    .select('*')
    .eq('phone', phone)
    .maybeSingle()
  if (!data) return null
  if (new Date(data.expires_at).getTime() < Date.now()) return null
  return data as ConversationState
}

/**
 * Chaves do `menu_payload` que sobrevivem a writes que não as mencionam
 * explicitamente. Servem de "memória curta" cross-turn pra:
 *   - `recent_batch_context`  → lote já gravado, janela de 10min pra correção em
 *                                linguagem natural ("o do nubank é alimentação",
 *                                "cancela o 7, 4, 3 e 10"). Sem ela, o classifier
 *                                IA não recebe `<CONTEXTO_LOTE_RECENTE>` no prompt.
 *   - `last_topic*`            → janela de 5min pra "e o de transporte?".
 *   - `last_recategorization_batch` → janela curta pra "desfaz isso".
 *   - `active_budget`          → contexto NLP-first de orçamento ativo (30min).
 *
 * Antes deste guard, qualquer `writeState({ menu_payload: { ...something } })`
 * (e há ~30 callsites assim) sobrescrevia o objeto inteiro e apagava o contexto
 * — fazendo turnos seguintes perderem a âncora do lote, do tópico, do orçamento.
 * Os helpers dedicados (`recordLastEntry`, `recordLastMenu`, `recordLastTopic`,
 * `recordRecentBatchContext`) já mergeavam manualmente, mas qualquer write direto
 * pulava. Agora o merge é responsabilidade do `writeState` — se o caller quiser
 * limpar uma chave específica, basta passá-la explicitamente (ex.:
 * `menu_payload: { ...payload, recent_batch_context: null }`).
 */
const PROTECTED_MENU_PAYLOAD_KEYS = [
  'recent_batch_context',
  'last_topic',
  'last_topic_at',
  'last_topic_context',
  'last_recategorization_batch',
  'active_budget',
  'last_edit',
  'pending_edit',
  // Aviso de espera (interim). Sem proteção, qualquer writeState do turno
  // apagava o carimbo e a rajada seguinte recebia de novo a copy inicial
  // ("Recebi seu áudio!" 3x no mesmo minuto).
  'last_interim_at',
  'last_interim_kind',
  'last_interim_followup_sent',
] as const

/**
 * Perguntas numeradas do WhatsApp. Só UMA pode estar viva por conversa.
 *
 * Incidente 12/08/2026 (trace c8be15a1): o `menu_payload` tinha `card_choice`
 * (14:21, "qual cartão do Posto Terra Max?") e `edit_field_choice` (14:53,
 * "onde coloco Assinatura TV?") ao mesmo tempo. O usuário respondeu "1" para a
 * pergunta que estava na tela e o número foi entregue à pergunta velha — que
 * ainda por cima apontava para um lançamento já apagado.
 *
 * Perguntar é ato exclusivo: gravar uma pergunta MATA a anterior por
 * construção, não por disciplina de callsite.
 */
export const QUESTION_SLOT_KEYS = ['card_choice', 'subcategory_choice', 'edit_field_choice', 'status_decision', 'possible_duplicate', 'invoice_choice'] as const
export type QuestionSlotKey = typeof QUESTION_SLOT_KEYS[number]

/** Grava a pergunta viva, apagando qualquer outra pergunta numerada. */
export async function writePendingQuestion(
  supabase: any,
  phone: string,
  organizationId: string,
  key: QuestionSlotKey,
  slot: unknown,
): Promise<void> {
  const state = await readState(supabase, phone)
  const payload = (state?.menu_payload && typeof state.menu_payload === 'object')
    ? { ...state.menu_payload as Record<string, unknown> }
    : {}
  // I.62 — rajada aberta: a pergunta "fatura ou compra?" já foi (ou será)
  // mostrada no fim; perguntas de fotos retidas (cujo recibo nem sai) não a apagam.
  const inv = payload.invoice_choice as { burst_open?: boolean; created_at?: string } | undefined
  if (key !== 'invoice_choice' && inv?.burst_open === true
    && Date.now() - new Date(String(inv.created_at ?? '')).getTime() < 2 * 60 * 60_000) {
    console.info('[pending_question_deferred_by_burst]', JSON.stringify({ kept: 'invoice_choice', skipped: key }))
    return
  }
  const replaced: string[] = []
  for (const k of QUESTION_SLOT_KEYS) {
    if (k !== key && payload[k] !== undefined && payload[k] !== null) replaced.push(k)
    delete payload[k]
  }
  payload[key] = slot
  if (replaced.length) {
    console.info('[pending_question_replaced]', JSON.stringify({ kept: key, dropped: replaced }))
  }
  await writeState(supabase, phone, organizationId, { menu_payload: payload })
}



export async function writeState(
  supabase: any,
  phone: string,
  organization_id: string,
  patch: Partial<ConversationState>,
): Promise<void> {
  const expires_at = new Date(Date.now() + WINDOW_MS).toISOString()

  // Se o patch toca `menu_payload`, preserva chaves protegidas que o caller
  // não mencionou explicitamente. Caller pode forçar limpeza setando a chave
  // como `null`/`undefined` no próprio patch (key existe no objeto novo).
  let finalPatch = patch
  if (Object.prototype.hasOwnProperty.call(patch, 'menu_payload')) {
    const nextPayload = (patch.menu_payload && typeof patch.menu_payload === 'object')
      ? patch.menu_payload as Record<string, unknown>
      : {}
    const missingProtected = PROTECTED_MENU_PAYLOAD_KEYS.filter(
      (key) => !Object.prototype.hasOwnProperty.call(nextPayload, key),
    )
    if (missingProtected.length > 0) {
      try {
        const { data: existing } = await supabase
          .from('whatsapp_conversation_state')
          .select('menu_payload')
          .eq('phone', phone)
          .maybeSingle()
        const existingPayload = (existing?.menu_payload && typeof existing.menu_payload === 'object')
          ? existing.menu_payload as Record<string, unknown>
          : null
        if (existingPayload) {
          const merged: Record<string, unknown> = { ...nextPayload }
          let preservedCount = 0
          for (const key of missingProtected) {
            if (existingPayload[key] !== undefined) {
              merged[key] = existingPayload[key]
              preservedCount++
            }
          }
          if (preservedCount > 0) {
            finalPatch = { ...patch, menu_payload: merged }
            console.info('[menu_payload_protected_merged]', JSON.stringify({
              phone: phone.slice(-4),
              preserved_keys: PROTECTED_MENU_PAYLOAD_KEYS.filter((k) => merged[k] !== undefined && existingPayload[k] === merged[k]),
            }))
          }
        }
      } catch (mergeErr) {
        // Best-effort: se a leitura falhar, segue o write original (legado).
        console.warn('[menu_payload_merge_failed]', mergeErr instanceof Error ? mergeErr.message : String(mergeErr))
      }
    }
  }

  await supabase
    .from('whatsapp_conversation_state')
    .upsert({
      phone,
      organization_id,
      expires_at,
      ...finalPatch,
    }, { onConflict: 'phone' })
}

export async function clearMenuOnly(supabase: any, phone: string): Promise<void> {
  // Preserva chaves protegidas mesmo no clear (mesma filosofia do writeState).
  // Antes apagava tudo com `menu_payload: {}`, derrubando recent_batch_context
  // e quebrando "cancela 7,4,3 e 10" depois de um lote.
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const existingPayload = (existing?.menu_payload && typeof existing.menu_payload === 'object')
    ? existing.menu_payload as Record<string, unknown>
    : {}
  const preserved: Record<string, unknown> = {}
  for (const key of PROTECTED_MENU_PAYLOAD_KEYS) {
    if (existingPayload[key] !== undefined) preserved[key] = existingPayload[key]
  }
  await supabase
    .from('whatsapp_conversation_state')
    .update({ menu_state: null, menu_payload: preserved })
    .eq('phone', phone)
}

export async function clearState(supabase: any, phone: string): Promise<void> {
  await supabase
    .from('whatsapp_conversation_state')
    .delete()
    .eq('phone', phone)
}

/**
 * Atualiza o estado após um registro/edição bem-sucedido.
 * Chamado ao final do fluxo principal de IA.
 */
export async function recordLastEntry(
  supabase: any,
  phone: string,
  organization_id: string,
  entry: { id: string; table: 'contas_pagar' | 'contas_receber'; snapshot: any },
): Promise<void> {
  // Fix 43.4 — Preserva chaves NÃO-interativas do menu_payload (last_recategorization_batch,
  // last_topic, recent_batch_context). Antes apagávamos tudo com `menu_payload: {}`,
  // o que quebrava a janela de "desfaz isso" e o contexto de tópico recente.
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const existingPayload = (existing?.menu_payload && typeof existing.menu_payload === 'object')
    ? existing.menu_payload as Record<string, unknown>
    : {}
  const preserved: Record<string, unknown> = {}
  for (const key of ['last_recategorization_batch', 'last_topic', 'last_topic_at', 'last_topic_context', 'recent_batch_context', 'last_edit']) {
    if (existingPayload[key] !== undefined) preserved[key] = existingPayload[key]
  }

  // Garante created_at no snapshot pra TTL do recentSinglePreroute funcionar
  const snapshotWithTs = {
    ...(entry.snapshot || {}),
    created_at: (entry.snapshot && entry.snapshot.created_at) || new Date().toISOString(),
  }

  await writeState(supabase, phone, organization_id, {
    last_entry_id: entry.id,
    last_entry_table: entry.table,
    last_entry_snapshot: snapshotWithTs,
    menu_state: null,
    menu_payload: preserved,
  })
}

export async function recordLastEdit(
  supabase: any,
  phone: string,
  organization_id: string,
  edit: {
    operation_id: string
    entry_id: string
    table: 'contas_pagar' | 'contas_receber'
    field_id: string
    previous_value: unknown
    new_value: unknown
    user_phrase: string
    applied_at: string
  },
): Promise<void> {
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const payload = existing?.menu_payload && typeof existing.menu_payload === 'object'
    ? existing.menu_payload as Record<string, unknown>
    : {}
  await writeState(supabase, phone, organization_id, {
    menu_payload: { ...payload, last_edit: edit },
  })
}

/**
 * `recordPendingEdit` — memória da EDIÇÃO CONTESTADA (auditoria 31/07/2026).
 *
 * Quando a Axia tenta editar e a escrita NÃO acontece (no-op de valor, update
 * vazio, alvo sumido), o valor que o usuário disse se perdia e o turno seguinte
 * ("Título") virava smalltalk. Aqui guardamos a tentativa — campo alvo,
 * valor pretendido, frase original e motivo — para que a IA do próximo turno
 * receba esse contexto e possa fazer o retarget semanticamente.
 *
 * Passar `null` limpa a memória (edição resolvida).
 */
export async function recordPendingEdit(
  supabase: any,
  phone: string,
  organization_id: string,
  edit: {
    entry_id: string
    table: 'contas_pagar' | 'contas_receber'
    attempted_field_id: string
    attempted_value: unknown
    user_phrase: string
    reason: string
    asked_at: string
  } | null,
): Promise<void> {
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const payload = existing?.menu_payload && typeof existing.menu_payload === 'object'
    ? existing.menu_payload as Record<string, unknown>
    : {}
  const next = { ...payload } as Record<string, unknown>
  if (edit) next.pending_edit = edit
  else delete next.pending_edit
  await writeState(supabase, phone, organization_id, { menu_payload: next })
}

// ─── Topic memory (5 min) — pra perguntas de continuação ─────────────────────
const TOPIC_TTL_MS = 5 * 60 * 1000

/**
 * Persiste o último tópico consultado dentro de menu_payload.
 * Usado pra resolver "e o de transporte?" após "como tá meu orçamento de lazer".
 */
export async function recordLastTopic(
  supabase: any,
  phone: string,
  organization_id: string,
  topic: string,
  context?: Record<string, unknown>,
): Promise<void> {
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const payload = (existing?.menu_payload && typeof existing.menu_payload === 'object') ? existing.menu_payload : {}
  await writeState(supabase, phone, organization_id, {
    menu_payload: {
      ...payload,
      last_topic: topic,
      last_topic_at: new Date().toISOString(),
      last_topic_context: context ?? {},
    },
  })
}

/**
 * Lê o último tópico se ainda dentro da janela TTL.
 */
export async function readLastTopic(
  supabase: any,
  phone: string,
): Promise<{ topic: string; context: Record<string, unknown> } | null> {
  const { data } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload, expires_at')
    .eq('phone', phone)
    .maybeSingle()
  if (!data?.menu_payload) return null
  const p = data.menu_payload as any
  if (!p.last_topic || !p.last_topic_at) return null
  const ageMs = Date.now() - new Date(p.last_topic_at).getTime()
  if (ageMs > TOPIC_TTL_MS) return null
  return { topic: p.last_topic, context: p.last_topic_context ?? {} }
}

// ─── Last numeric menu (5 min) — pra resolver "1", "2", "3" determinístico ───
export interface LastMenuOption {
  n: number
  action: string
  params?: Record<string, unknown>
  label?: string
}
export interface LastMenu {
  source: string                 // ex: 'budget_not_found', 'execute_failed', 'did_you_mean'
  options: LastMenuOption[]
  created_at: string
}

/**
 * Persiste o último menu numerado mostrado ao usuário.
 * Mescla com menu_payload existente pra preservar last_topic.
 *
 * `extra` permite anexar contexto adicional ao menu_payload (ex: batch_draft completo
 * pra que o pre-router de edit-intent saiba quantos itens existem e dispare a rota
 * correta — Magic Link complex_edit pra ≥3 itens, micropergunta NLP pra 1-2).
 */
export async function recordLastMenu(
  supabase: any,
  phone: string,
  organization_id: string,
  menu: { source: string; options: LastMenuOption[]; extra?: Record<string, unknown> },
): Promise<void> {
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const payload = (existing?.menu_payload && typeof existing.menu_payload === 'object') ? existing.menu_payload : {}
  await writeState(supabase, phone, organization_id, {
    menu_payload: {
      ...payload,
      ...(menu.extra ?? {}),
      last_menu: {
        source: menu.source,
        options: menu.options,
        created_at: new Date().toISOString(),
      } as LastMenu,
    },
  })
}

/**
 * Lê o último menu numerado se ainda dentro da janela TTL.
 */
export async function readLastMenu(
  supabase: any,
  phone: string,
): Promise<LastMenu | null> {
  const { data } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  if (!data?.menu_payload) return null
  const p = data.menu_payload as any
  const m = p.last_menu as LastMenu | undefined
  if (!m?.created_at || !Array.isArray(m.options)) return null
  const ageMs = Date.now() - new Date(m.created_at).getTime()
  if (ageMs > TOPIC_TTL_MS) return null
  return m
}

/**
 * Limpa apenas o last_menu (usado depois de resolver uma escolha).
 */
export async function clearLastMenu(supabase: any, phone: string): Promise<void> {
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload, organization_id')
    .eq('phone', phone)
    .maybeSingle()
  if (!existing) return
  const payload = (existing.menu_payload && typeof existing.menu_payload === 'object') ? { ...existing.menu_payload } : {}
  delete (payload as any).last_menu
  await supabase
    .from('whatsapp_conversation_state')
    .update({ menu_payload: payload })
    .eq('phone', phone)
}

// ─── Active budget context (30 min) — substitui menu numerado de orçamento ────
// NLP-first: quando um alerta de orçamento é mostrado, o pipeline NÃO grava
// um last_menu rígido. Em vez disso, marca a categoria como "ativa" pra que
// a IA entenda "lista as compras", "compara com o mês passado" etc. no
// contexto certo. Janela mais larga (30min) porque o usuário pode demorar
// pra reagir à dica.
const ACTIVE_BUDGET_CONTEXT_TTL_MS = 30 * 60 * 1000

export interface ActiveBudgetContext {
  category: string
  categoryDisplay: string
  pct?: number
  created_at: string
}

export async function recordActiveBudgetContext(
  supabase: any,
  phone: string,
  organization_id: string,
  ctx: { category: string; categoryDisplay: string; pct?: number },
): Promise<void> {
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const payload = (existing?.menu_payload && typeof existing.menu_payload === 'object') ? existing.menu_payload : {}
  await writeState(supabase, phone, organization_id, {
    menu_payload: {
      ...payload,
      active_budget: {
        category: ctx.category,
        categoryDisplay: ctx.categoryDisplay,
        pct: ctx.pct ?? null,
        created_at: new Date().toISOString(),
      } as ActiveBudgetContext,
    },
  })
}

export async function readActiveBudgetContext(
  supabase: any,
  phone: string,
): Promise<ActiveBudgetContext | null> {
  const { data } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  if (!data?.menu_payload) return null
  const p = data.menu_payload as any
  const ab = p.active_budget as ActiveBudgetContext | undefined
  if (!ab?.created_at || !ab.category) return null
  const ageMs = Date.now() - new Date(ab.created_at).getTime()
  if (ageMs > ACTIVE_BUDGET_CONTEXT_TTL_MS) return null
  return ab
}

// ─── Recent batch context (10 min) — Fix 43 Frente B ──────────────────────────
// Quando o pipeline auto-registra um lote (batch_auto_register), grava aqui uma
// "ficha resumo" dos itens persistidos por 10 minutos. O builder do intent-prompt
// injeta isso como <CONTEXTO_LOTE_RECENTE> pra que o Gemini entenda correções em
// linguagem natural ("o do Nubank é alimentação", "muda a primeira pra moradia",
// "tudo isso é trabalho") sem precisar de sintaxe rígida tipo "item N".
//
// IMPORTANTE: NÃO substitui batch_draft. batch_draft = lote em REVIEW (ainda não
// gravado). recent_batch_context = lote JÁ gravado, ainda corrigível por janela
// curta. Os dois coexistem em menu_payload sem colidir.
const RECENT_BATCH_CONTEXT_TTL_MS = 10 * 60 * 1000

export interface RecentBatchContextItem {
  idx: number                          // 1-based, ordem do lote original
  persisted_id: string | null          // id real na tabela contas_pagar/contas_receber
  persisted_table: string | null       // 'contas_pagar' | 'contas_receber'
  type: 'expense' | 'income'
  amount: number
  description: string | null
  category: string | null              // slug atual
  subcategory: string | null
  card_name: string | null
}

export interface RecentBatchContext {
  draft_id: string | null
  created_at: string                   // ISO
  expires_at: string                   // ISO (created_at + 10min)
  items: RecentBatchContextItem[]
}

export async function recordRecentBatchContext(
  supabase: any,
  phone: string,
  organization_id: string,
  ctx: { draft_id?: string | null; items: RecentBatchContextItem[] },
): Promise<void> {
  const { data: existing } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  const payload = (existing?.menu_payload && typeof existing.menu_payload === 'object') ? existing.menu_payload : {}
  const now = Date.now()
  const recent: RecentBatchContext = {
    draft_id: ctx.draft_id ?? null,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + RECENT_BATCH_CONTEXT_TTL_MS).toISOString(),
    items: ctx.items,
  }
  await writeState(supabase, phone, organization_id, {
    menu_payload: {
      ...payload,
      recent_batch_context: recent,
    },
  })
}

export async function readRecentBatchContext(
  supabase: any,
  phone: string,
): Promise<RecentBatchContext | null> {
  const { data } = await supabase
    .from('whatsapp_conversation_state')
    .select('menu_payload')
    .eq('phone', phone)
    .maybeSingle()
  if (!data?.menu_payload) return null
  const p = data.menu_payload as any
  const r = p.recent_batch_context as RecentBatchContext | undefined
  if (!r?.created_at || !Array.isArray(r.items) || r.items.length === 0) return null
  const ageMs = Date.now() - new Date(r.created_at).getTime()
  if (ageMs > RECENT_BATCH_CONTEXT_TTL_MS) return null
  return r
}

/**
 * Idade do recent_batch_context em segundos. Retorna null se inativo/expirado.
 * Usado pelo ghost guard (Fix 43 Frente B.4) — janela 60s.
 */
export function recentBatchContextAgeSeconds(ctx: RecentBatchContext | null): number | null {
  if (!ctx?.created_at) return null
  const ageMs = Date.now() - new Date(ctx.created_at).getTime()
  if (ageMs > RECENT_BATCH_CONTEXT_TTL_MS) return null
  return Math.floor(ageMs / 1000)
}

// ─── Pending clarification (10 min) — pra IA resolver pergunta aberta no contexto ───
const PENDING_CLARIFICATION_TTL_MS = 10 * 60 * 1000

export interface PendingClarificationSnapshot {
  question_asked: string
  awaiting_field: string
  field_hint?: string
  pending_transaction?: Record<string, unknown>
  context_label?: string
  attempt: number
  asked_at: string
}

/**
 * Lê a última pendência de clarification feita pela Axia, se ainda dentro da janela TTL.
 * Usado pelo Intent Classifier (Fase 3 IA-first) pra dar contexto de continuação
 * quando o usuário responde uma pergunta aberta.
 *
 * Importante: nem toda pendência sai com `metadata.action = ask_clarification`.
 * Cancelamentos em lote, por exemplo, saem como `action = cancel_last` e ainda
 * assim carregam `pending_clarification.awaiting_field = confirm_batch_cancel`.
 * Portanto a fonte da verdade aqui é a presença do bloco pending_clarification,
 * não o action da mensagem.
 *
 * Retorna null se: sem mensagem assistant recente, sem pending_clarification
 * válido na meta, ou se a janela de 10 min expirou.
 */
export async function readPendingClarification(
  supabase: any,
  phone: string,
): Promise<PendingClarificationSnapshot | null> {
  try {
    const { data } = await supabase
      .from('whatsapp_conversations')
      .select('metadata, created_at')
      .eq('phone', phone)
      .eq('role', 'assistant')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    const meta = (data as any)?.metadata
    if (!meta || typeof meta !== 'object') return null
    const pc = meta.pending_clarification
    if (!pc || typeof pc !== 'object') return null
    if (!pc.question_asked || !pc.awaiting_field || !pc.asked_at) return null
    const ageMs = Date.now() - new Date(pc.asked_at).getTime()
    if (ageMs > PENDING_CLARIFICATION_TTL_MS) return null
    return {
      question_asked: String(pc.question_asked),
      awaiting_field: String(pc.awaiting_field),
      field_hint: pc.field_hint ? String(pc.field_hint) : undefined,
      context_label: pc.context_label ? String(pc.context_label) : undefined,
      pending_transaction: meta.pending_transaction ?? pc.pending_transaction ?? undefined,
      attempt: typeof pc.attempt === 'number' ? pc.attempt : 1,
      asked_at: String(pc.asked_at),
    }
  } catch (e) {
    console.warn('[interceptor] readPendingClarification failed:', (e as Error).message)
    return null
  }
}

async function fetchEntry(supabase: any, table: string, id: string): Promise<any | null> {
  const { data } = await supabase.from(table).select('*').eq('id', id).maybeSingle()
  return data
}

async function fetchLastEntries(supabase: any, organization_id: string): Promise<Array<{
  id: string; table: string; description: string; amount: number; date: string; type: 'expense' | 'income';
}>> {
  const cutoff = new Date(Date.now() - WINDOW_MS).toISOString()
  const [pagar, receber] = await Promise.all([
    supabase.from('contas_pagar')
      .select('id, descricao, valor, created_at, status')
      .eq('organization_id', organization_id)
      .neq('status', 'cancelado')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(5),
    supabase.from('contas_receber')
      .select('id, descricao, valor, created_at, status')
      .eq('organization_id', organization_id)
      .neq('status', 'cancelado')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(5),
  ])
  const all = [
    ...(pagar.data || []).map((r: any) => ({
      id: r.id, table: 'contas_pagar', description: r.descricao,
      amount: Number(r.valor), date: r.created_at, type: 'expense' as const,
    })),
    ...(receber.data || []).map((r: any) => ({
      id: r.id, table: 'contas_receber', description: r.descricao,
      amount: Number(r.valor), date: r.created_at, type: 'income' as const,
    })),
  ]
  return all.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5)
}

// Janela "acabou de registrar" — sinal forte de que o lançamento atual é o único candidato.
const RECENT_UNAMBIGUOUS_MS = 2 * 60 * 1000 // 2 minutos

/**
 * Conta operações lógicas distintas (séries parceladas contam como 1 via recurrence_group_id).
 */
async function countRecentLogicalEntries(
  supabase: any,
  orgId: string,
  cutoffIso: string,
): Promise<number> {
  const [p, r] = await Promise.all([
    supabase.from('contas_pagar').select('recurrence_group_id, id')
      .eq('organization_id', orgId).neq('status', 'cancelado').gte('created_at', cutoffIso),
    supabase.from('contas_receber').select('recurrence_group_id, id')
      .eq('organization_id', orgId).neq('status', 'cancelado').gte('created_at', cutoffIso),
  ])
  const all = [...(p.data || []), ...(r.data || [])]
  const groups = new Set<string>()
  let standalone = 0
  for (const row of all) {
    if (row.recurrence_group_id) groups.add(row.recurrence_group_id)
    else standalone++
  }
  return groups.size + standalone
}

/**
 * Retorna true se há somente 1 operação lógica recente — caso em que confirmação
 * "É este lançamento?" é redundante e pode ser pulada.
 */
async function isUnambiguousRecentEntry(
  supabase: any,
  organization_id: string,
  lastSnapshot: any,
): Promise<boolean> {
  const createdAt = lastSnapshot?.created_at || lastSnapshot?.date
  if (!createdAt) return false
  const ageMs = Date.now() - new Date(createdAt).getTime()
  if (ageMs > RECENT_UNAMBIGUOUS_MS) return false
  const cutoff = new Date(Date.now() - RECENT_UNAMBIGUOUS_MS).toISOString()
  const total = await countRecentLogicalEntries(supabase, organization_id, cutoff)
  return total <= 1
}

function entryToPreview(e: any, type: 'expense' | 'income'): string {
  return formatEntryPreview({
    description: e.descricao,
    amount: Number(e.valor),
    category: e.categoria,
    subcategory: e.subcategoria,
    date: e.created_at,
    type,
  })
}

function tableToType(table: string | null): 'expense' | 'income' {
  return table === 'contas_receber' ? 'income' : 'expense'
}

// ─── Intent detection (anti-quebra de menu) ───────────────────────────────────

const NEW_ENTRY_HINTS = /\b(comprei|gastei|paguei|recebi|gastos?|despesa|receita|aporte|investi|pix|cartão|cartao)\b/i
const HAS_AMOUNT = /\d+[.,]?\d*\s*(reais?|r\$|rs\b)?/i

function looksLikeNewEntry(text: string): boolean {
  if (!text) return false
  const t = text.trim()
  if (t.length < 4) return false
  return NEW_ENTRY_HINTS.test(t) && HAS_AMOUNT.test(t)
}

// ─── Update helpers ───────────────────────────────────────────────────────────

async function updateEntry(supabase: any, table: string, id: string, patch: any): Promise<boolean> {
  const { error } = await supabase.from(table).update(patch).eq('id', id)
  if (error) {
    console.error(`[interceptor] update ${table} error:`, error.message)
    return false
  }
  return true
}

async function flipEntryType(
  supabase: any,
  state: ConversationState,
): Promise<{ ok: boolean; newTable?: string; newId?: string; reply: string }> {
  if (!state.last_entry_id || !state.last_entry_table) {
    return { ok: false, reply: getRandomError('not_found_edit') }
  }
  const fromTable = state.last_entry_table
  const toTable = fromTable === 'contas_pagar' ? 'contas_receber' : 'contas_pagar'
  const entry = await fetchEntry(supabase, fromTable, state.last_entry_id)
  if (!entry) return { ok: false, reply: getRandomError('not_found_edit') }

  // Build payload for new table
  const base: any = {
    organization_id: entry.organization_id,
    user_id: entry.user_id,
    descricao: entry.descricao,
    valor: entry.valor,
    data_vencimento: entry.data_vencimento,
    categoria: entry.categoria,
    subcategoria: entry.subcategoria,
    status: 'pendente',
  }
  const { data: inserted, error: insErr } = await supabase
    .from(toTable).insert(base).select('id').single()
  if (insErr || !inserted) {
    console.error('[interceptor] flip insert error:', insErr?.message)
    return { ok: false, reply: getRandomError('db_error') }
  }
  // Cancel original
  await supabase.from(fromTable).update({ status: 'cancelado' }).eq('id', state.last_entry_id)

  const newType = toTable === 'contas_receber' ? 'Receita' : 'Despesa'
  return {
    ok: true,
    newTable: toTable,
    newId: inserted.id,
    reply: `✅ Pronto, virou *${newType}*.\n${formatBRL(Number(entry.valor))} — ${entry.descricao}`,
  }
}

// ─── Context guard: detect when last bot reply was a contextual menu ──────────

/**
 * Ações cujo menu numérico [1][2][3][4] tem semântica PRÓPRIA — interceptor
 * genérico de edição NÃO pode sequestrar. Guards específicos no process-whatsapp
 * vão responder.
 */
const CONTEXTUAL_ACTIONS = new Set([
  'budget_alert',
  'ask_clarification',
  'duplicate_warning',
  'date_confirmation',
])

async function lastBotActionIsContextual(supabase: any, phone: string): Promise<boolean> {
  try {
    const { data } = await supabase
      .from('whatsapp_conversations')
      .select('metadata')
      .eq('phone', phone)
      .eq('role', 'assistant')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    const action = (data as any)?.metadata?.action
    return !!action && CONTEXTUAL_ACTIONS.has(action)
  } catch (e) {
    console.warn('[interceptor] lastBotAction lookup failed:', (e as Error).message)
    return false
  }
}

function friendlyNoContextMessage(): string {
  return [
    `Não achei nenhum lançamento recente pra ajustar.`,
    ``,
    `Você pode mandar:`,
    `• *gastei 42 com padaria* — registra na hora`,
    `• *recebi 1500 de salário* — receita`,
    `• *cancela o último* — desfaz o último registro`,
    ``,
    `Pra ver tudo: ${messages.appBaseUrl}/transacoes`,
  ].join('\n')
}

// ─── Category/Subcategory guided menus ────────────────────────────────────────

function snapshotTipo(table: string | null): 'pagar' | 'receber' {
  return table === 'contas_receber' ? 'receber' : 'pagar'
}

function snapshotCatSlug(snapshot: any): string | null {
  const raw = snapshot?.categoria || snapshot?.category || null
  if (!raw) return null
  return String(raw).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

function snapshotCatLabel(snapshot: any): string {
  const raw = snapshot?.categoria || snapshot?.category || ''
  return raw ? String(raw) : 'Outros'
}

async function snapshotUserId(supabase: any, snapshot: any, orgId: string): Promise<string | null> {
  if (snapshot?.user_id) return snapshot.user_id
  const { data } = await supabase
    .from('profiles')
    .select('user_id')
    .eq('organization_id', orgId)
    .limit(1)
    .maybeSingle()
  return (data as any)?.user_id || null
}

/**
 * Mostra o menu numerado de categorias e grava o estado.
 */
export async function promptCategoryMenuExternal(
  supabase: any, phone: string, orgId: string, lastId: string, lastTable: string, lastSnapshot: any, page = 0,
): Promise<InterceptResult> {
  return promptCategoryMenu(supabase, phone, orgId, lastId, lastTable, lastSnapshot, page)
}
export async function promptSubcategoryMenuExternal(
  supabase: any, phone: string, orgId: string, lastId: string, lastTable: string, lastSnapshot: any, page = 0,
): Promise<InterceptResult> {
  return promptSubcategoryMenu(supabase, phone, orgId, lastId, lastTable, lastSnapshot, page)
}

async function promptCategoryMenu(
  supabase: any,
  phone: string,
  orgId: string,
  lastId: string,
  lastTable: string,
  lastSnapshot: any,
  page = 0,
): Promise<InterceptResult> {
  const tipo = snapshotTipo(lastTable)
  const menu = await buildCategoryMenu(supabase, orgId, tipo, page)
  await writeState(supabase, phone, orgId, {
    last_entry_id: lastId,
    last_entry_table: lastTable,
    last_entry_snapshot: lastSnapshot,
    menu_state: 'choosing_category',
    menu_payload: { tipo, page, options: menu.options, has_more: menu.has_more },
  })
  return { handled: true, reply: menu.text }
}

/**
 * Mostra o menu numerado de subcategorias e grava o estado.
 * Se não houver categoria pai definida, redireciona pra escolha de categoria.
 */
async function promptSubcategoryMenu(
  supabase: any,
  phone: string,
  orgId: string,
  lastId: string,
  lastTable: string,
  lastSnapshot: any,
  page = 0,
): Promise<InterceptResult> {
  const tipo = snapshotTipo(lastTable)
  const parentSlug = snapshotCatSlug(lastSnapshot)
  const parentLabel = snapshotCatLabel(lastSnapshot)
  if (!parentSlug || parentSlug === 'outros') {
    // Precisa escolher categoria primeiro
    const catMenu = await buildCategoryMenu(supabase, orgId, tipo, 0)
    await writeState(supabase, phone, orgId, {
      last_entry_id: lastId,
      last_entry_table: lastTable,
      last_entry_snapshot: lastSnapshot,
      menu_state: 'choosing_category',
      menu_payload: {
        tipo, page: 0, options: catMenu.options, has_more: catMenu.has_more,
        then_choose_subcategory: true,
      },
    })
    return {
      handled: true,
      reply: `Pra mudar a subcategoria, preciso saber a categoria primeiro.\n\n${catMenu.text}`,
    }
  }
  const menu = await buildSubcategoryMenu(supabase, orgId, parentSlug, parentLabel, tipo, page)
  await writeState(supabase, phone, orgId, {
    last_entry_id: lastId,
    last_entry_table: lastTable,
    last_entry_snapshot: lastSnapshot,
    menu_state: 'choosing_subcategory',
    menu_payload: {
      tipo, page, options: menu.options, has_more: menu.has_more,
      parent_categoria: parentSlug, parent_categoria_label: parentLabel,
    },
  })
  return { handled: true, reply: menu.text }
}

/**
 * Aplica categoria/subcategoria escolhida ao lançamento + grava regra de aprendizado.
 */
async function applyClassification(
  supabase: any,
  phone: string,
  state: ConversationState,
  field: 'categoria' | 'subcategoria',
  newSlug: string,
  newLabel: string,
  parentCatSlug?: string | null,
): Promise<InterceptResult> {
  if (!state.last_entry_id || !state.last_entry_table) {
    await clearMenuOnly(supabase, phone)
    return { handled: true, reply: getRandomError('not_found_edit') }
  }
  const patch: any = { [field]: newLabel }
  // Se trocou a categoria, limpa a subcategoria pra evitar inconsistência
  if (field === 'categoria') patch.subcategoria = null
  const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, patch)

  // Aprendizado resiliente — incrementa correction_count, mantém histórico,
  // e detecta conflito (sem sobrescrever silenciosamente).
  let conflictReply: string | null = null
  if (ok && state.last_entry_snapshot?.descricao) {
    try {
      const userId = await snapshotUserId(supabase, state.last_entry_snapshot, state.organization_id)
      if (userId) {
        const proposedCategoria = field === 'categoria'
          ? newLabel
          : (parentCatSlug || state.last_entry_snapshot.categoria || 'outros')
        const proposedSub = field === 'subcategoria' ? newLabel : null

        const learn = await learnClassificationRule({
          supabase,
          orgId: state.organization_id,
          userId,
          fornecedor: state.last_entry_snapshot.fornecedor,
          description: state.last_entry_snapshot.descricao,
          categoria: proposedCategoria,
          subcategoria: proposedSub,
          tipo: state.last_entry_table === 'contas_receber' ? 'receber' : 'pagar',
          via: 'whatsapp_menu',
        })

        if (learn.outcome === 'conflict' && learn.existing && learn.proposed) {
          // Não tocou na regra. Salva contexto e pergunta ao usuário.
          await writeState(supabase, phone, state.organization_id, {
            menu_state: 'confirm_rule_update',
            menu_payload: {
              keyword: learn.keyword,
              old_categoria: learn.existing.categoria,
              old_subcategoria: learn.existing.subcategoria,
              new_categoria: learn.proposed.categoria,
              new_subcategoria: learn.proposed.subcategoria,
              tipo: state.last_entry_table === 'contas_receber' ? 'receber' : 'pagar',
              via: 'whatsapp_menu',
              fornecedor: state.last_entry_snapshot.fornecedor ?? null,
              descricao: state.last_entry_snapshot.descricao,
            },
          })
          conflictReply = formatRuleConflictPrompt({
            keyword: String(learn.keyword || state.last_entry_snapshot?.descricao || 'regra'),
            oldCategoria: learn.existing.categoria,
            oldSubcategoria: learn.existing.subcategoria,
            newCategoria: proposedCategoria,
            newSubcategoria: proposedSub,
          })
          // Mantém menu_state pendente (não limpa abaixo)
        }
      }
    } catch (e) {
      console.warn('[interceptor] learning failed:', (e as Error).message)
    }
  }

  if (!conflictReply) await clearMenuOnly(supabase, phone)
  return {
    handled: true,
    action: `edit_${field}`,
    reply: ok
      ? `✅ ${field === 'categoria' ? 'Categoria' : 'Subcategoria'} atualizada pra *${newLabel}*.${conflictReply ?? '\nVou usar isso nos próximos parecidos.'}`
      : getRandomError('db_error'),
  }
}

// ─── Main interceptor ─────────────────────────────────────────────────────────

const ROOT_MENU = `Quer ajustar?\n*[1]* Editar  *[2]* Cancelar  *[3]* Categoria  *[4]* Subcategoria`

function hasCardInvoiceActions(snapshot: any, table?: string | null): boolean {
  if (table !== 'contas_pagar') return false
  return !!(snapshot?.credit_card_id && snapshot?.billing_month)
}

function getEditSubmenu(state: Pick<ConversationState, 'last_entry_snapshot' | 'last_entry_table'> | null | undefined): string {
  return formatEditMenu({ hasCardInvoiceActions: hasCardInvoiceActions(state?.last_entry_snapshot, state?.last_entry_table) })
}

function nextBillingMonth(billingMonth: string): string | null {
  const match = billingMonth.match(/^(\d{4})-(\d{2})$/)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const date = new Date(Date.UTC(year, month, 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

function parseBillingMonthInput(input: string, currentBillingMonth?: string | null): string | null {
  const text = (input || '').trim().toLowerCase()
  if (!text) return null

  if (/^(proxima|próxima|mes que vem|m[eê]s que vem)$/.test(text)) {
    return currentBillingMonth ? nextBillingMonth(currentBillingMonth) : null
  }

  const numeric = text.match(/^(\d{1,2})[\/-](\d{2,4})$/)
  if (numeric) {
    const month = Number(numeric[1])
    let year = Number(numeric[2])
    if (year < 100) year += 2000
    if (month >= 1 && month <= 12) return `${year}-${String(month).padStart(2, '0')}`
  }

  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const parts = normalized.split(/\s+de\s+|\s+/).filter(Boolean)
  const monthMap: Array<[string, number]> = [
    ['janeiro', 1], ['fevereiro', 2], ['marco', 3], ['abril', 4], ['maio', 5], ['junho', 6],
    ['julho', 7], ['agosto', 8], ['setembro', 9], ['outubro', 10], ['novembro', 11], ['dezembro', 12],
  ]
  const resolvedMonth = monthMap.find(([name]) => normalized.includes(name))?.[1] ?? null
  if (resolvedMonth) {
    const explicitYear = parts.find((part) => /^\d{4}$/.test(part))
    const fallbackYear = currentBillingMonth ? Number(currentBillingMonth.slice(0, 4)) : new Date().getFullYear()
    return `${explicitYear ? Number(explicitYear) : fallbackYear}-${String(resolvedMonth).padStart(2, '0')}`
  }

  return null
}

function formatBillingMonthDiffLabel(billingMonth: string | null | undefined): string {
  return formatBillingMonth(billingMonth || null) || String(billingMonth || '').replace(/^$/, '—')
}

async function applyBillingMonthChange(
  supabase: any,
  state: ConversationState,
  targetBillingMonth: string,
): Promise<{ ok: boolean; reply: string }> {
  if (!state.last_entry_id || state.last_entry_table !== 'contas_pagar') {
    return { ok: false, reply: getRandomError('not_found_edit') }
  }

  const entry = await fetchEntry(supabase, 'contas_pagar', state.last_entry_id)
  if (!entry?.credit_card_id || !entry.billing_month) {
    return { ok: false, reply: 'Esse lançamento não está vinculado a uma fatura de cartão.' }
  }

  if (!/^\d{4}-\d{2}$/.test(targetBillingMonth)) {
    return { ok: false, reply: 'Me diz a fatura no formato *05/2026* ou pelo nome do mês.' }
  }

  const { data: card } = await supabase
    .from('credit_cards')
    .select('name, due_day')
    .eq('id', entry.credit_card_id)
    .maybeSingle()

  const previousBillingMonth = entry.billing_month
  const patch: any = { billing_month: targetBillingMonth }
  if (card?.due_day) {
    const [y, m] = targetBillingMonth.split('-').map(Number)
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
    patch.data_vencimento = `${y}-${String(m).padStart(2, '0')}-${String(Math.min(card.due_day, lastDay)).padStart(2, '0')}`
  }

  const ok = await updateEntry(supabase, 'contas_pagar', state.last_entry_id, patch)
  if (!ok) return { ok: false, reply: getRandomError('db_error') }

  state.last_entry_snapshot = {
    ...(state.last_entry_snapshot || {}),
    credit_card_id: entry.credit_card_id,
    credit_card_name: card?.name ?? state.last_entry_snapshot?.credit_card_name ?? null,
    billing_month: targetBillingMonth,
    data_vencimento: patch.data_vencimento ?? state.last_entry_snapshot?.data_vencimento ?? null,
  }
  await writeState(supabase, state.phone, state.organization_id, {
    last_entry_snapshot: state.last_entry_snapshot,
  })

  const dueSuffix = patch.data_vencimento ? `\n📅 Vencimento: *${formatFullDate(patch.data_vencimento)}*` : ''
  return {
    ok: true,
    reply: `✅ Fatura atualizada\n📅 Fatura: *${formatBillingMonthDiffLabel(previousBillingMonth)}* → *${formatBillingMonthDiffLabel(targetBillingMonth)}*${dueSuffix}`,
  }
}

// ─── Date parser (livre, pt-BR) ───────────────────────────────────────────────

function todayBRTStr(): string {
  const ms = Date.now() - 3 * 60 * 60 * 1000
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Parser tolerante de datas em pt-BR. Aceita:
 *   - "02/05" / "02/05/2026" / "2/5"
 *   - "dia 5" / "dia 15"
 *   - "hoje" / "amanha" / "amanhã" / "ontem"
 *   - "2026-05-02" (já no formato ISO)
 *
 * Retorna YYYY-MM-DD ou null se não conseguir interpretar.
 * Anos passados são clampados pra próximo ano se a data resultar no passado >30d.
 */
export function parseFreeDate(input: string, baseToday?: string): string | null {
  const t = (input || '').trim().toLowerCase().replace(/[!.,;?]+$/g, '')
  if (!t) return null
  const todayStr = baseToday || todayBRTStr()
  const [ty, tm, td] = todayStr.split('-').map(Number)

  // Atalhos
  if (/^hoje$/.test(t)) return todayStr
  if (/^(amanha|amanhã)$/.test(t)) {
    const d = new Date(Date.UTC(ty, tm - 1, td + 1))
    return d.toISOString().slice(0, 10)
  }
  if (/^ontem$/.test(t)) {
    const d = new Date(Date.UTC(ty, tm - 1, td - 1))
    return d.toISOString().slice(0, 10)
  }

  // ISO completo
  const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`

  // DD/MM ou DD/MM/YYYY ou DD/MM/YY
  const dmy = t.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/)
  if (dmy) {
    const d = parseInt(dmy[1], 10)
    const m = parseInt(dmy[2], 10)
    let y = dmy[3] ? parseInt(dmy[3], 10) : ty
    if (y < 100) y += 2000
    if (m < 1 || m > 12 || d < 1 || d > 31) return null
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  }

  // "dia 5" / "dia 15" → mantém mês/ano de hoje, mas se já passou no mês corrente → próximo mês
  const diaOnly = t.match(/^(?:dia\s+)?(\d{1,2})$/)
  if (diaOnly) {
    const d = parseInt(diaOnly[1], 10)
    if (d < 1 || d > 31) return null
    const candidate = new Date(Date.UTC(ty, tm - 1, d))
    const todayMs = Date.UTC(ty, tm - 1, td)
    // Se "dia X" já passou no mês corrente por mais de 5 dias, assume próximo mês
    if (candidate.getTime() < todayMs - 5 * 86_400_000) {
      const next = new Date(Date.UTC(ty, tm, d))
      return next.toISOString().slice(0, 10)
    }
    return candidate.toISOString().slice(0, 10)
  }

  return null
}

// ─── New action handlers (date / installments / status / free-edit) ───────────

/**
 * Aplica nova data ao lançamento. Recalcula billing_month se for despesa em cartão.
 */
async function applyDateChange(
  supabase: any,
  state: ConversationState,
  newDate: string,
): Promise<{ ok: boolean; reply: string }> {
  if (!state.last_entry_id || !state.last_entry_table) {
    return { ok: false, reply: getRandomError('not_found_edit') }
  }
  const patch: any = { data_vencimento: newDate }

  // Se for despesa, checa se tem cartão pra recalcular billing_month
  if (state.last_entry_table === 'contas_pagar') {
    const entry = await fetchEntry(supabase, 'contas_pagar', state.last_entry_id)
    if (entry?.credit_card_id) {
      const { data: card } = await supabase
        .from('credit_cards')
        .select('closing_day, due_day')
        .eq('id', entry.credit_card_id)
        .maybeSingle()
      if (card?.closing_day) {
        // Trata newDate como "data da compra" pra recalcular fatura
        const resolved = resolveCardDueDate({
          purchaseDate: newDate,
          closingDay: card.closing_day,
          dueDay: card.due_day,
        })
        patch.data_compra = newDate
        patch.billing_month = resolved.billing_month
        patch.data_vencimento = resolved.data_vencimento
      }
    }
  }

  const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, patch)
  if (!ok) return { ok: false, reply: getRandomError('db_error') }

  const verb = state.last_entry_table === 'contas_receber' ? 'Recebimento' : 'Vencimento'
  const fmt = formatFullDate(patch.data_vencimento)
  const billingHint = patch.billing_month ? `\n_Fatura recalculada: ${patch.billing_month}_` : ''
  return { ok: true, reply: `✅ ${verb} atualizado pra *${fmt}*.${billingHint}` }
}

/**
 * Toggle status pago⇄pendente (ou recebido⇄pendente pra receitas).
 */
async function toggleStatusPago(
  supabase: any,
  state: ConversationState,
): Promise<{ ok: boolean; reply: string }> {
  if (!state.last_entry_id || !state.last_entry_table) {
    return { ok: false, reply: getRandomError('not_found_edit') }
  }
  const entry = await fetchEntry(supabase, state.last_entry_table, state.last_entry_id)
  if (!entry) return { ok: false, reply: getRandomError('not_found_edit') }

  const isReceita = state.last_entry_table === 'contas_receber'
  const paidStatus = isReceita ? 'recebido' : 'pago'
  const today = todayBRTStr()
  const isCurrentlyPaid = entry.status === paidStatus

  const patch: any = isCurrentlyPaid
    ? {
        status: 'pendente',
        ...(isReceita ? { data_recebimento: null } : { data_pagamento: null }),
      }
    : {
        status: paidStatus,
        ...(isReceita ? { data_recebimento: today } : { data_pagamento: today }),
      }

  const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, patch)
  if (!ok) return { ok: false, reply: getRandomError('db_error') }

  const newStatusLabel = isCurrentlyPaid ? 'Pendente' : (isReceita ? 'Recebido' : 'Pago')
  return { ok: true, reply: `✅ Status atualizado pra *${newStatusLabel}*.` }
}

/**
 * Substitui o lançamento à vista por uma série de N parcelas.
 * Deleta o original (soft-cancel) e cria N rows novas com recurrence_group_id comum.
 */
async function applyInstallmentSplit(
  supabase: any,
  state: ConversationState,
  totalParcelas: number,
): Promise<{ ok: boolean; reply: string; newId?: string }> {
  if (!state.last_entry_id || !state.last_entry_table) {
    return { ok: false, reply: getRandomError('not_found_edit') }
  }
  if (totalParcelas < 2 || totalParcelas > 60) {
    return { ok: false, reply: 'Número de parcelas precisa ser entre 2 e 60.' }
  }

  const entry = await fetchEntry(supabase, state.last_entry_table, state.last_entry_id)
  if (!entry) return { ok: false, reply: getRandomError('not_found_edit') }

  const totalAmount = Number(entry.valor)
  const perInstallment = +(totalAmount / totalParcelas).toFixed(2)
  const groupId = crypto.randomUUID()
  const baseDate = entry.data_vencimento || entry.data_compra || todayBRTStr()
  const isReceita = state.last_entry_table === 'contas_receber'

  // Pega config do cartão se for despesa em cartão (pra recalcular fatura por parcela)
  let card: any = null
  if (!isReceita && entry.credit_card_id) {
    const { data } = await supabase
      .from('credit_cards')
      .select('closing_day, due_day')
      .eq('id', entry.credit_card_id)
      .maybeSingle()
    card = data
  }

  const rows: any[] = []
  for (let i = 0; i < totalParcelas; i++) {
    const compraDate = addMonthsISO(baseDate, i)
    let venc = compraDate
    let billingMonth: string | null = null
    if (!isReceita && entry.credit_card_id && card?.closing_day) {
      const resolved = resolveCardDueDate({
        purchaseDate: compraDate,
        closingDay: card.closing_day,
        dueDay: card.due_day,
      })
      venc = resolved.data_vencimento
      billingMonth = resolved.billing_month
    }

    const row: any = {
      user_id: entry.user_id,
      organization_id: entry.organization_id,
      descricao: entry.descricao,
      valor: perInstallment,
      data_vencimento: venc,
      categoria: entry.categoria,
      subcategoria: entry.subcategoria,
      parcela_atual: i + 1,
      total_parcelas: totalParcelas,
      recurrence_group_id: groupId,
      recorrente: true,
      recurrence_frequency: 'mensal',
      status: 'pendente',
      classification_source: entry.classification_source || 'ai',
      auto_generated: false,
    }
    if (!isReceita) {
      row.credit_card_id = entry.credit_card_id ?? null
      row.data_compra = compraDate
      row.billing_month = billingMonth
      row.forma_pagamento = entry.forma_pagamento ?? (entry.credit_card_id ? 'credito' : null)
    }
    rows.push(row)
  }

  const { data: inserted, error } = await supabase
    .from(state.last_entry_table)
    .insert(rows)
    .select('id')
  if (error || !inserted) {
    console.error('[interceptor] split insert error:', error?.message)
    return { ok: false, reply: getRandomError('db_error') }
  }

  // Cancela o original
  await updateEntry(supabase, state.last_entry_table, state.last_entry_id, { status: 'cancelado' })

  return {
    ok: true,
    reply: `✅ Pronto, virou *${totalParcelas}x de ${formatBRL(perInstallment)}*.\nPrimeira parcela: ${formatFullDate(rows[0].data_vencimento)}`,
    newId: inserted[0]?.id,
  }
}

function addMonthsISO(yyyymmdd: string, n: number): string {
  const [y, m, d] = yyyymmdd.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1 + n, d))
  return date.toISOString().slice(0, 10)
}



export async function handleNumericCommand(
  supabase: any,
  phone: string,
  text: string,
  organization_id?: string,
): Promise<InterceptResult> {
  const state = await readState(supabase, phone)
  const batchDraft = readBatchDraftFromState(state)
  const normalizedText = (text || '').trim().toLowerCase()

  if (state?.menu_state === 'edit_submenu' && normalizedText && !parseNumericCommand(text)) {
    await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_free_edit', menu_payload: {} })
    return {
      handled: false,
      newState: {
        menu_state: 'awaiting_free_edit',
        menu_payload: {},
      },
    }
  }

  if (state?.menu_state === 'awaiting_image_context_resolution') {
    const cmd = parseNumericCommand(text)
    if (!cmd || cmd.sub || cmd.root < 1 || cmd.root > 3) {
      const payload = (state.menu_payload || {}) as ImageContextResolutionPayload
      return {
        handled: true,
        reply: formatImageContextResolutionMessage({
          kind: payload.resolution_kind === 'post_creation_followup' ? 'post_creation_followup' : payload.resolution_kind === 'generic_visual_context' ? 'generic_visual_context' : 'ambiguous_previous_or_new',
          entryDescription: payload.entry_description,
          entryAmount: payload.entry_amount,
          categoryName: payload.category_name,
        }),
      }
    }

    const payload = (state.menu_payload || {}) as ImageContextResolutionPayload
    if (cmd.root === 1) {
      if (payload.entry_id && payload.entry_table) {
        await writeState(supabase, phone, state.organization_id, {
          last_entry_id: payload.entry_id,
          last_entry_table: payload.entry_table,
          last_entry_snapshot: {
            ...(state.last_entry_snapshot || {}),
            descricao: payload.entry_description ?? state.last_entry_snapshot?.descricao ?? null,
            valor: payload.entry_amount ?? state.last_entry_snapshot?.valor ?? null,
          },
          menu_state: 'edit_submenu',
          menu_payload: {},
        })
        return { handled: true, action: 'image_context_resume_previous', reply: getEditSubmenu({ last_entry_snapshot: state.last_entry_snapshot, last_entry_table: state.last_entry_table } as any) }
      }
      await clearMenuOnly(supabase, phone)
      return { handled: true, action: 'image_context_resume_previous_missing', reply: getRandomError('not_found_edit') }
    }

    if (cmd.root === 2) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, action: 'image_context_new_entry', reply: 'Perfeito. Vou deixar o anterior quieto e tratar sua próxima mensagem como um novo lançamento. 🧡' }
    }

    await clearMenuOnly(supabase, phone)
    return { handled: true, action: 'image_context_explain', reply: 'Perfeito. Me explica em uma frase o que você quer fazer com essa imagem que eu sigo daqui. 🧡' }
  }

  if (batchDraft && state?.menu_state === 'awaiting_batch_confirm') {
    if (!parseNumericCommand(text) && /\b(n[aã]o concord|não concord|discord|edita|editar|ajusta|ajustar|corrige|corrigir|altera|alterar|muda|mudar|revisa|revisar)\b/i.test(text)) {
      // Step 3: NLP-first — sem mais menu numérico [1][2][3]. Se a IA não
      // entender em até 2 tentativas, pipeline-v2 escala pra Magic Link.
      return {
        handled: true,
        action: 'batch_edit_intent_detected_nlp',
        reply: 'Beleza, me conta com suas palavras o que muda 🧡\n_(ex: "muda o do Inter pra 100k", "cancela o segundo", "troca a categoria do mercado pra alimentação")_',
      }
    }
    const cmd = parseNumericCommand(text)
    if (!cmd || cmd.sub) {
      const guidance = formatPendingBatchGuidance(looksLikeNewEntry(text) ? 'financial' : 'general')
      return { handled: true, action: 'batch_pending_guidance', reply: guidance }
    }
    if (cmd.root === 1) {
      return {
        handled: true,
        action: 'batch_confirm_commit',
        payload: { batch_draft: batchDraft, state },
      }
    }
    if (cmd.root === 2 && state) {
      // Step 3: usuário ainda mandou "[2]" no estado batch — em vez de abrir o
      // submenu numérico, mantemos no awaiting_batch_confirm e pedimos NLP.
      return {
        handled: true,
        action: 'batch_pick_item_nlp_redirect',
        reply: 'Me conta qual item ajustar com suas palavras 🧡\n_(ex: "o do Inter", "o segundo", "o de R$ 200")_',
      }
    }
    if (cmd.root === 3) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, action: 'batch_cancel_operation', reply: 'Beleza — cancelei essa operação. Nada foi salvo.' }
    }
    return { handled: true, reply: 'Responde com *[1]*, *[2]* ou *[3]*.' }
  }

  if (batchDraft && state?.menu_state === 'awaiting_batch_item_pick') {
    const cmd = parseNumericCommand(text)
    if (!cmd || cmd.sub) return { handled: true, reply: 'Manda o número do lançamento que você quer editar.' }
    if (cmd.root === batchDraft.items.length + 1 && state) {
      const nextDraft = updateBatchDraftSelection(batchDraft, {
        status: 'awaiting_confirmation',
        selected_item_id: null,
        selected_field: null,
      })
      const enrichedDraft = await enrichBatchDraftForPreview({ supabase, organizationId: state.organization_id, draft: nextDraft })
      await writeState(supabase, phone, state.organization_id, {
        menu_state: 'awaiting_batch_confirm',
        menu_payload: { ...state.menu_payload, batch_draft: enrichedDraft },
      })
      // Fix 46.1 — Defesa contra preview vazio
      if (!enrichedDraft.items || enrichedDraft.items.length === 0) {
        console.error('[interceptor_batch_back_to_confirm_empty]', JSON.stringify({ phone_hash: phone.slice(-4), draft_id: enrichedDraft.draft_id }))
        await clearMenuOnly(supabase, phone)
        return { handled: true, action: 'batch_empty_draft_recovered', reply: 'Esse lote ficou sem itens depois da edição. Pode mandar de novo o que quer registrar?' }
      }
      return { handled: true, action: 'batch_back_to_confirm', reply: renderBatchDraftPreview(enrichedDraft) }
    }
    const item = batchDraft.items[cmd.root - 1]
    if (!item || !state) return { handled: true, reply: 'Esse número não está na lista.' }
    const nextDraft = updateBatchDraftSelection(batchDraft, {
      status: 'awaiting_field_pick',
      selected_item_id: item.item_id,
      selected_field: null,
    })
    await writeState(supabase, phone, state.organization_id, {
      menu_state: 'awaiting_batch_field_pick',
      menu_payload: { ...state.menu_payload, batch_draft: nextDraft },
    })
    return { handled: true, action: 'batch_pick_field', reply: renderBatchDraftFieldPicker(item) }
  }

  if (batchDraft && state?.menu_state === 'awaiting_batch_field_pick') {
    const cmd = parseNumericCommand(text)
    const selectedItem = batchDraft.items.find((item) => item.item_id === batchDraft.selected_item_id)
    if (!cmd || cmd.sub || !selectedItem) return { handled: true, reply: 'Manda o número do campo que você quer alterar.' }
    if (cmd.root === 9 && state) {
      const nextDraft = updateBatchDraftSelection(batchDraft, {
        status: 'awaiting_item_pick',
        selected_field: null,
      })
      await writeState(supabase, phone, state.organization_id, {
        menu_state: 'awaiting_batch_item_pick',
        menu_payload: { ...state.menu_payload, batch_draft: nextDraft },
      })
      return { handled: true, action: 'batch_back_to_items_nlp', reply: 'Me conta qual item ajustar com suas palavras 🧡\n_(ex: "o do Inter", "o segundo", "o de R$ 200")_' }
    }
    const field = BATCH_FIELD_BY_OPTION[cmd.root]
    if (!field || !state) return { handled: true, reply: 'Esse número não está na lista.' }
    const nextDraft = updateBatchDraftSelection(batchDraft, {
      status: 'awaiting_field_value',
      selected_field: field,
    })
    await writeState(supabase, phone, state.organization_id, {
      menu_state: 'awaiting_batch_field_value',
      menu_payload: { ...state.menu_payload, batch_draft: nextDraft },
    })
    return { handled: true, action: 'batch_prompt_field_value', reply: renderBatchDraftFieldPrompt(selectedItem, field) }
  }

  if (batchDraft && state?.menu_state === 'awaiting_batch_field_value') {
    if (looksLikeNewEntry(text)) return { handled: true, reply: 'Termina esse ajuste primeiro ou responde *[3]* para cancelar a operação.' }
    const selectedItemId = batchDraft.selected_item_id
    const selectedField = batchDraft.selected_field
    if (!selectedItemId || !selectedField || !state) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: 'Essa edição expirou. Pode mandar de novo que eu remonto o lote.' }
    }
    const nextDraft = updateBatchDraftSelection(
      applyBatchDraftFieldUpdate(batchDraft, selectedItemId, selectedField, text),
      { status: 'awaiting_confirmation', selected_item_id: null, selected_field: null },
    )
    const enrichedDraft = await enrichBatchDraftForPreview({ supabase, organizationId: state.organization_id, draft: nextDraft })
    await writeState(supabase, phone, state.organization_id, {
      menu_state: 'awaiting_batch_confirm',
      menu_payload: { ...state.menu_payload, batch_draft: enrichedDraft },
    })
    // Fix 46.1 — Defesa contra preview vazio (causa raiz do template fantasma "Confere comigo (0 lançamentos)")
    if (!enrichedDraft.items || enrichedDraft.items.length === 0) {
      console.error('[interceptor_batch_field_updated_empty]', JSON.stringify({
        phone_hash: phone.slice(-4),
        draft_id: enrichedDraft.draft_id,
        field_attempted: selectedField,
        text_preview: text.slice(0, 60),
      }))
      await clearMenuOnly(supabase, phone)
      return { handled: true, action: 'batch_empty_draft_recovered', reply: 'Esse ajuste apagou todos os itens do lote. Pode me contar de novo o que quer registrar?' }
    }
    return { handled: true, action: 'batch_field_updated', reply: renderBatchDraftPreview(enrichedDraft) }
  }

  // ─── GUARD: se última ação do bot foi menu contextual específico, NÃO intercepta.
  // Só pula este guard se o usuário já está dentro de um fluxo de edição ativo
  // (state.menu_state !== null), porque aí ele está respondendo ao NOSSO menu.
  if (!state?.menu_state) {
    const isContextual = await lastBotActionIsContextual(supabase, phone)
    if (isContextual) {
      return { handled: false }
    }
  }

  // ─── Handle "desfaz" within 10min after cancel ───
  if (state?.menu_state === 'undo_window') {
    const ageMs = Date.now() - new Date(state.updated_at).getTime()
    if (/^desfaz|desfazer|reverter|volta/i.test(text.trim()) && ageMs <= UNDO_WINDOW_MS) {
      if (state.last_entry_id && state.last_entry_table) {
        await updateEntry(supabase, state.last_entry_table, state.last_entry_id, { status: 'pendente' })
        await clearMenuOnly(supabase, phone)
        return {
          handled: true,
          action: 'undo_cancel',
          reply: `✅ Restaurei o lançamento. Continua valendo.`,
        }
      }
    }
  }

  // ─── Free input states (value/description) — handle NON-numeric input ───
  // NOTE: legacy `awaiting_category`/`awaiting_subcategory` are kept for backwards
  // compat (in-flight states) but new flows use `choosing_*` with numbered lists.
  if (state?.menu_state === 'awaiting_value' || state?.menu_state === 'awaiting_description' ||
      state?.menu_state === 'awaiting_category' || state?.menu_state === 'awaiting_subcategory') {
    // If looks like a new entry, abandon the edit gracefully
    if (looksLikeNewEntry(text)) {
      await clearMenuOnly(supabase, phone)
      return { handled: false } // Let main flow process as new entry, with note appended later
    }

    if (!state.last_entry_id || !state.last_entry_table) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('not_found_edit') }
    }

    if (state.menu_state === 'awaiting_value') {
      const num = parseFloat(text.replace(/[^\d.,]/g, '').replace(/\./g, '').replace(',', '.'))
      if (!num || num <= 0) {
        return { handled: true, reply: 'Não entendi o valor. Manda só o número (ex: 42,50).' }
      }
      const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, { valor: num })
      await clearMenuOnly(supabase, phone)
      return {
        handled: true,
        action: 'edit_value',
        reply: ok ? `✅ Valor atualizado pra *${formatBRL(num)}*.` : getRandomError('db_error'),
      }
    }

    if (state.menu_state === 'awaiting_description') {
      const newDesc = text.trim().slice(0, 200)
      if (newDesc.length < 2) return { handled: true, reply: 'Manda a nova descrição.' }
      const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, { descricao: newDesc })
      await clearMenuOnly(supabase, phone)
      return {
        handled: true,
        action: 'edit_description',
        reply: ok ? `✅ Descrição atualizada pra *${newDesc}*.` : getRandomError('db_error'),
      }
    }

    if (state.menu_state === 'awaiting_category' || state.menu_state === 'awaiting_subcategory') {
      const newVal = text.trim().slice(0, 80)
      if (newVal.length < 2) return { handled: true, reply: 'Manda o nome da categoria.' }
      const field = state.menu_state === 'awaiting_category' ? 'categoria' : 'subcategoria'
      const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, { [field]: newVal })

      // Aprendizado resiliente — usa helper compartilhado com detecção de conflito
      let conflictReply: string | null = null
      if (ok && state.last_entry_snapshot?.descricao) {
        try {
          const userId = await snapshotUserId(supabase, state.last_entry_snapshot, state.organization_id)
          if (userId) {
            const proposedCategoria = field === 'categoria' ? newVal : (state.last_entry_snapshot.categoria || 'outros')
            const proposedSub = field === 'subcategoria' ? newVal : null
            const learn = await learnClassificationRule({
              supabase,
              orgId: state.organization_id,
              userId,
              fornecedor: state.last_entry_snapshot.fornecedor,
              description: state.last_entry_snapshot.descricao,
              categoria: proposedCategoria,
              subcategoria: proposedSub,
              tipo: state.last_entry_table === 'contas_receber' ? 'receber' : 'pagar',
              via: 'whatsapp_legacy_text',
            })

            if (learn.outcome === 'conflict' && learn.existing && learn.proposed) {
              await writeState(supabase, phone, state.organization_id, {
                menu_state: 'confirm_rule_update',
                menu_payload: {
                  keyword: learn.keyword,
                  old_categoria: learn.existing.categoria,
                  old_subcategoria: learn.existing.subcategoria,
                  new_categoria: learn.proposed.categoria,
                  new_subcategoria: learn.proposed.subcategoria,
                  tipo: state.last_entry_table === 'contas_receber' ? 'receber' : 'pagar',
                  via: 'whatsapp_legacy_text',
                  fornecedor: state.last_entry_snapshot.fornecedor ?? null,
                  descricao: state.last_entry_snapshot.descricao,
                },
              })
              conflictReply = formatRuleConflictPrompt({
                keyword: String(learn.keyword || state.last_entry_snapshot?.descricao || 'regra'),
                oldCategoria: learn.existing.categoria,
                oldSubcategoria: learn.existing.subcategoria,
                newCategoria: proposedCategoria,
                newSubcategoria: proposedSub,
              })
            }
          }
        } catch (e) {
          console.warn('[interceptor] learning failed:', (e as Error).message)
        }
      }

      if (!conflictReply) await clearMenuOnly(supabase, phone)
      return {
        handled: true,
        action: `edit_${field}`,
        reply: ok
          ? `✅ ${field === 'categoria' ? 'Categoria' : 'Subcategoria'} atualizada pra *${newVal}*.${conflictReply ?? '\nVou usar isso nos próximos parecidos.'}`
          : getRandomError('db_error'),
      }
    }
  }

  // ─── Choosing from A-E list ───
  if (state?.menu_state === 'choosing_entry') {
    const letter = parseLetterChoice(text)
    if (!letter) return { handled: true, reply: getRandomError('invalid_command') }
    if (letter === 'X') {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: `Beleza, deixa pra lá. Pra ajustar lançamentos antigos:\n${messages.appBaseUrl}/transacoes` }
    }
    const idx = letter.charCodeAt(0) - 65
    const list = state.menu_payload?.entries || []
    const chosen = list[idx]
    if (!chosen) return { handled: true, reply: getRandomError('invalid_command') }

    await writeState(supabase, phone, state.organization_id, {
      last_entry_id: chosen.id,
      last_entry_table: chosen.table,
      last_entry_snapshot: chosen,
      menu_state: state.menu_payload?.next_action === 'cancel' ? 'cancel_confirm' : null,
      menu_payload: state.menu_payload?.next_action === 'cancel' ? { entry: chosen } : {},
    })

    if (state.menu_payload?.next_action === 'cancel') {
      return {
        handled: true,
        reply: `*Cancelar este lançamento?*\n\n${formatEntryPreview({ ...chosen, type: chosen.type })}\n\n*[S]* Sim  *[N]* Deixa pra lá`,
      }
    }
    // Default: show edit submenu
    await writeState(supabase, phone, state.organization_id, { menu_state: 'edit_submenu' })
    return { handled: true, reply: getEditSubmenu({ last_entry_snapshot: chosen, last_entry_table: chosen.table } as any) }
  }

  // ─── Cancel confirm ───
  if (state?.menu_state === 'cancel_confirm') {
    // Bypass: usuário digitou número do ROOT_MENU (1/2/3/4) → muda de assunto
    const cmdBypass = parseNumericCommand(text)
    const bypassLimit = hasCardInvoiceActions(state.last_entry_snapshot, state.last_entry_table) ? 5 : 4
    if (cmdBypass && !cmdBypass.sub && cmdBypass.root >= 1 && cmdBypass.root <= bypassLimit) {
      await clearMenuOnly(supabase, phone)
      // re-entra no fluxo de raiz com o mesmo input
      return await handleNumericCommand(supabase, phone, text, organization_id)
    }
    const yn = parseYesNo(text)
    if (yn === null) return { handled: true, reply: 'Manda *[S]* pra confirmar ou *[N]* pra deixar pra lá.' }
    if (yn === 'no') {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: 'Beleza, mantive como estava.' }
    }
    if (!state.last_entry_id || !state.last_entry_table) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('not_found_edit') }
    }
    const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, { status: 'cancelado' })
    await writeState(supabase, phone, state.organization_id, {
      menu_state: 'undo_window',
      menu_payload: {},
    })
    return {
      handled: true,
      action: 'cancel_confirmed',
      reply: ok
        ? `✅ Cancelei aqui.\n_Mudou de ideia? Manda *desfaz* em até 10 min._`
        : getRandomError('db_error'),
    }
  }

  // ─── Confirm rule update (conflito detectado em applyClassification) ───
  if (state?.menu_state === 'confirm_rule_update') {
    const yn = parseYesNo(text)
    if (yn === null) {
      return {
        handled: true,
        reply: 'Manda *[S]* pra aplicar a nova regra ou *[N]* pra usar só dessa vez.',
      }
    }
    const payload = state.menu_payload || {}
    if (yn === 'no') {
      await clearMenuOnly(supabase, phone)
      const oldLabel = formatClassificationLabel(payload.old_categoria, payload.old_subcategoria)
      return {
        handled: true,
        action: 'rule_kept',
        reply:
          `Beleza, mantive a regra antiga.\n` +
          `"${payload.keyword}" continua sendo classificado como *${oldLabel}*.\n` +
          `Esse lançamento ficou na nova categoria, mas os próximos seguem o que já estava.`,
      }
    }
    // yn === 'yes' → força atualização
    const userId = await snapshotUserId(supabase, state.last_entry_snapshot, state.organization_id)
    if (!userId) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('db_error') }
    }
    const learn = await learnClassificationRule({
      supabase,
      orgId: state.organization_id,
      userId,
      fornecedor: payload.fornecedor,
      description: payload.descricao,
      categoria: payload.new_categoria,
      subcategoria: payload.new_subcategoria,
      tipo: payload.tipo === 'receber' ? 'receber' : 'pagar',
      via: payload.via || 'whatsapp_confirm',
      force: true,
    })
    await clearMenuOnly(supabase, phone)
    if (learn.outcome === 'updated' || learn.outcome === 'incremented' || learn.outcome === 'inserted') {
      const newLabel = formatClassificationLabel(payload.new_categoria, payload.new_subcategoria)
      return {
        handled: true,
        action: 'rule_updated',
        reply:
          `✅ Anotado.\n` +
          `"${payload.keyword}" agora vai ser sempre classificado como *${newLabel}*.`,
      }
    }
    return { handled: true, reply: getRandomError('db_error') }
  }


  if (state?.menu_state === 'choosing_category' || state?.menu_state === 'choosing_subcategory') {
    const isCategory = state.menu_state === 'choosing_category'
    const payload = state.menu_payload || {}
    const options: CategoryOption[] = payload.options || []
    const tipo = (payload.tipo === 'receber' ? 'receber' : 'pagar') as 'pagar' | 'receber'
    const page: number = Number(payload.page || 0)
    const parentSlug: string | null = payload.parent_categoria || null
    const parentLabel: string = payload.parent_categoria_label || 'Categoria'

    if (!state.last_entry_id || !state.last_entry_table) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('not_found_edit') }
    }

    if (looksLikeOptionsQuery(text)) {
      return isCategory
        ? await promptCategoryMenu(supabase, phone, state.organization_id, state.last_entry_id, state.last_entry_table, state.last_entry_snapshot, 0)
        : await promptSubcategoryMenu(supabase, phone, state.organization_id, state.last_entry_id, state.last_entry_table, state.last_entry_snapshot, 0)
    }

    const cmd = parseNumericCommand(text)

    if (cmd && cmd.root === 9 && !cmd.sub && payload.has_more) {
      return isCategory
        ? await promptCategoryMenu(supabase, phone, state.organization_id, state.last_entry_id, state.last_entry_table, state.last_entry_snapshot, page + 1)
        : await promptSubcategoryMenu(supabase, phone, state.organization_id, state.last_entry_id, state.last_entry_table, state.last_entry_snapshot, page + 1)
    }

    if (cmd && cmd.root === 0 && !cmd.sub) {
      const nextState = isCategory ? 'awaiting_new_cat_name' : 'awaiting_new_sub_name'
      await writeState(supabase, phone, state.organization_id, {
        menu_state: nextState,
        menu_payload: { tipo, parent_categoria: parentSlug, parent_categoria_label: parentLabel, prev_page: page },
      })
      return {
        handled: true,
        reply: isCategory
          ? 'Qual o nome da nova categoria?'
          : `Qual o nome da nova subcategoria (em *${parentLabel}*)?`,
      }
    }

    if (cmd && !cmd.sub && cmd.root >= 1 && cmd.root <= 8) {
      const chosen = options[cmd.root - 1]
      if (!chosen) {
        return { handled: true, reply: 'Esse número não está na lista. Manda outro ou *[0]* pra criar uma nova.' }
      }
      if (isCategory && payload.then_choose_subcategory) {
        const updatedSnapshot = { ...state.last_entry_snapshot, categoria: chosen.nome }
        await applyClassification(supabase, phone, state, 'categoria', chosen.slug, chosen.nome)
        return await promptSubcategoryMenu(
          supabase, phone, state.organization_id,
          state.last_entry_id, state.last_entry_table, updatedSnapshot, 0,
        )
      }
      return await applyClassification(
        supabase, phone, state,
        isCategory ? 'categoria' : 'subcategoria',
        chosen.slug, chosen.nome,
        isCategory ? null : parentSlug,
      )
    }

    // Atalho power user: nome direto
    const trimmed = text.trim()
    if (trimmed.length >= 2 && !cmd) {
      const candidates = await loadCandidates(
        supabase, state.organization_id,
        isCategory ? 'category' : 'subcategory',
        parentSlug, tipo,
      )
      const match = findFuzzyMatch(candidates, trimmed)
      if (match && match.exact) {
        if (isCategory && payload.then_choose_subcategory) {
          const updatedSnapshot = { ...state.last_entry_snapshot, categoria: match.nome }
          await applyClassification(supabase, phone, state, 'categoria', match.slug, match.nome)
          return await promptSubcategoryMenu(
            supabase, phone, state.organization_id,
            state.last_entry_id, state.last_entry_table, updatedSnapshot, 0,
          )
        }
        return await applyClassification(
          supabase, phone, state,
          isCategory ? 'categoria' : 'subcategoria',
          match.slug, match.nome, isCategory ? null : parentSlug,
        )
      }
      const nextState = isCategory ? 'confirm_create_cat' : 'confirm_create_sub'
      await writeState(supabase, phone, state.organization_id, {
        menu_state: nextState,
        menu_payload: {
          tipo, parent_categoria: parentSlug, parent_categoria_label: parentLabel,
          proposed_name: trimmed, suggested_match: match || null, prev_page: page,
        },
      })
      const sugg = match ? `\n\n_Você quis dizer *${match.nome}*?_` : ''
      return {
        handled: true,
        reply: `Não achei *"${trimmed}"* nas suas ${isCategory ? 'categorias' : 'subcategorias'}.${sugg}\n\nQuer que eu crie e aplique no lançamento?\n\n*[S]* Sim, criar  *[N]* Cancelar`,
      }
    }

    return { handled: true, reply: 'Manda o número da lista (ou *[0]* pra criar uma nova).' }
  }

  // ─── Awaiting new category/subcategory name ───
  if (state?.menu_state === 'awaiting_new_cat_name' || state?.menu_state === 'awaiting_new_sub_name') {
    const isCategory = state.menu_state === 'awaiting_new_cat_name'
    const payload = state.menu_payload || {}
    const tipo = (payload.tipo === 'receber' ? 'receber' : 'pagar') as 'pagar' | 'receber'
    const parentSlug: string | null = payload.parent_categoria || null
    const parentLabel: string = payload.parent_categoria_label || 'Categoria'

    if (looksLikeNewEntry(text)) {
      await clearMenuOnly(supabase, phone)
      return { handled: false }
    }

    const trimmed = text.trim().slice(0, 60)
    if (trimmed.length < 2) {
      return { handled: true, reply: `Manda o nome da nova ${isCategory ? 'categoria' : 'subcategoria'}.` }
    }

    const candidates = await loadCandidates(
      supabase, state.organization_id,
      isCategory ? 'category' : 'subcategory',
      parentSlug, tipo,
    )
    const match = findFuzzyMatch(candidates, trimmed)
    if (match && match.exact) {
      return await applyClassification(
        supabase, phone, state,
        isCategory ? 'categoria' : 'subcategoria',
        match.slug, match.nome, isCategory ? null : parentSlug,
      )
    }

    const nextState = isCategory ? 'confirm_create_cat' : 'confirm_create_sub'
    await writeState(supabase, phone, state.organization_id, {
      menu_state: nextState,
      menu_payload: {
        tipo, parent_categoria: parentSlug, parent_categoria_label: parentLabel,
        proposed_name: trimmed, suggested_match: match || null,
      },
    })
    const sugg = match ? `\n\n_Você quis dizer *${match.nome}*?_` : ''
    return {
      handled: true,
      reply: `Não achei *"${trimmed}"* nas suas ${isCategory ? 'categorias' : 'subcategorias'}.${sugg}\n\nQuer que eu crie e aplique no lançamento?\n\n*[S]* Sim, criar  *[N]* Cancelar`,
    }
  }

  // ─── Confirm create category/subcategory ───
  if (state?.menu_state === 'confirm_create_cat' || state?.menu_state === 'confirm_create_sub') {
    const isCategory = state.menu_state === 'confirm_create_cat'
    const payload = state.menu_payload || {}
    const tipo = (payload.tipo === 'receber' ? 'receber' : 'pagar') as 'pagar' | 'receber'
    const parentSlug: string | null = payload.parent_categoria || null
    const proposedName: string = payload.proposed_name || ''
    const suggested = payload.suggested_match as { slug: string; nome: string } | null

    const yn = parseYesNo(text)
    if (yn === null) {
      return { handled: true, reply: 'Manda *[S]* pra criar ou *[N]* pra cancelar.' }
    }
    if (yn === 'no') {
      if (suggested) {
        return await applyClassification(
          supabase, phone, state,
          isCategory ? 'categoria' : 'subcategoria',
          suggested.slug, suggested.nome, isCategory ? null : parentSlug,
        )
      }
      if (!state.last_entry_id || !state.last_entry_table) {
        await clearMenuOnly(supabase, phone)
        return { handled: true, reply: 'Beleza, deixei como estava.' }
      }
      return isCategory
        ? await promptCategoryMenu(supabase, phone, state.organization_id, state.last_entry_id, state.last_entry_table, state.last_entry_snapshot, 0)
        : await promptSubcategoryMenu(supabase, phone, state.organization_id, state.last_entry_id, state.last_entry_table, state.last_entry_snapshot, 0)
    }

    const userId = await snapshotUserId(supabase, state.last_entry_snapshot, state.organization_id)
    if (!userId) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('db_error') }
    }
    const result = isCategory
      ? await createCustomCategory(supabase, state.organization_id, userId, proposedName, tipo)
      : await createCustomSubcategory(supabase, state.organization_id, userId, proposedName, parentSlug || 'outros')

    if (!result.ok) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: `Não consegui criar: ${result.error || 'erro desconhecido'}` }
    }
    return await applyClassification(
      supabase, phone, state,
      isCategory ? 'categoria' : 'subcategoria',
      result.slug, result.nome, isCategory ? null : parentSlug,
    )
  }

  // ─── Root confirm (S/N after preview) ───
  if (state?.menu_state === 'awaiting_root_confirm') {
    // Bypass: usuário digitou outro número do ROOT_MENU (ex: estava em [1] e mandou "3")
    // → cancela a confirmação e roteia direto pro novo intent.
    const cmdBypass = parseNumericCommand(text)
    if (cmdBypass && !cmdBypass.sub && cmdBypass.root >= 1 && cmdBypass.root <= 4) {
      await clearMenuOnly(supabase, phone)
      return await handleNumericCommand(supabase, phone, text, organization_id)
    }
    // Bypass compacto "1.1".."1.5" (legado) ou "[N]" do submenu novo: pula confirmação intermediária
    if (cmdBypass && cmdBypass.root === 1 && cmdBypass.sub && cmdBypass.sub >= 1 && cmdBypass.sub <= 9) {
      // Mantém o last_entry, só muda o menu_state pro edit_submenu e re-entrega o cmd
      await writeState(supabase, phone, state.organization_id, { menu_state: 'edit_submenu', menu_payload: {} })
      return await handleNumericCommand(supabase, phone, text, organization_id)
    }
    const yn = parseYesNo(text)
    if (yn === null) return { handled: true, reply: 'Manda *[S]* se for esse ou *[N]* pra escolher outro.' }
    if (yn === 'no') {
      // List last 5
      const list = await fetchLastEntries(supabase, state.organization_id)
      if (list.length === 0) {
        await clearMenuOnly(supabase, phone)
        return { handled: true, reply: getRandomError('not_found_edit') }
      }
      await writeState(supabase, phone, state.organization_id, {
        menu_state: 'choosing_entry',
        menu_payload: {
          entries: list,
          next_action: state.menu_payload?.intent === 'cancel' ? 'cancel' : 'edit',
        },
      })
      return { handled: true, reply: formatLastEntriesList(list) }
    }
    // Yes: route based on intent
    const intent = state.menu_payload?.intent
    if (intent === 'cancel') {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'cancel_confirm', menu_payload: {} })
      const entry = state.last_entry_snapshot
      const preview = entry ? formatEntryPreview({
        description: entry.descricao || entry.description,
        amount: Number(entry.valor || entry.amount),
        category: entry.categoria || entry.category,
        subcategory: entry.subcategoria || entry.subcategory,
        date: entry.created_at || entry.date,
        type: tableToType(state.last_entry_table),
      }) : ''
      return { handled: true, reply: `*Cancelar este lançamento?*\n\n${preview}\n\n*[S]* Sim  *[N]* Deixa pra lá` }
    }
    if (intent === 'category') {
      return await promptCategoryMenu(supabase, phone, state.organization_id, state.last_entry_id!, state.last_entry_table!, state.last_entry_snapshot, 0)
    }
    if (intent === 'subcategory') {
      return await promptSubcategoryMenu(supabase, phone, state.organization_id, state.last_entry_id!, state.last_entry_table!, state.last_entry_snapshot, 0)
    }
    if (intent === 'billing_month') {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_billing_month_choice', menu_payload: {} })
      return {
        handled: true,
        reply: `Qual fatura você quer usar? Pode mandar *${formatBillingMonth(state.last_entry_snapshot?.billing_month || '') || '05/2026'}*, *05/2026* ou *próxima*.`,
      }
    }
    // intent === 'edit' — show submenu
    await writeState(supabase, phone, state.organization_id, { menu_state: 'edit_submenu', menu_payload: {} })
    return { handled: true, reply: getEditSubmenu(state) }
  }

  // ─── Awaiting date input ───
  if (state?.menu_state === 'awaiting_date') {
    if (looksLikeNewEntry(text)) {
      await clearMenuOnly(supabase, phone)
      return { handled: false }
    }
    const parsed = parseFreeDate(text)
    if (!parsed) {
      return {
        handled: true,
        reply: 'Não entendi a data 🤔 Manda no formato *DD/MM*, *dia 5*, *amanhã* ou *hoje*.',
      }
    }
    const result = await applyDateChange(supabase, state, parsed)
    await clearMenuOnly(supabase, phone)
    return { handled: true, action: 'edit_date', reply: result.reply }
  }

  if (state?.menu_state === 'awaiting_billing_month_choice') {
    if (looksLikeNewEntry(text)) {
      await clearMenuOnly(supabase, phone)
      return { handled: false }
    }
    const targetBillingMonth = parseBillingMonthInput(text, state.last_entry_snapshot?.billing_month || null)
    if (!targetBillingMonth) {
      return {
        handled: true,
        reply: 'Me fala a fatura como *maio*, *05/2026* ou escreve *próxima*.',
      }
    }
    const result = await applyBillingMonthChange(supabase, state, targetBillingMonth)
    await clearMenuOnly(supabase, phone)
    return { handled: true, action: 'edit_billing_month', reply: result.reply }
  }

  // ─── Awaiting installments count ───
  if (state?.menu_state === 'awaiting_installments') {
    if (looksLikeNewEntry(text)) {
      await clearMenuOnly(supabase, phone)
      return { handled: false }
    }
    const m = text.trim().match(/^(\d{1,2})\s*x?$/i)
    if (!m) {
      return { handled: true, reply: 'Manda só o número de parcelas (ex: *3* ou *3x*).' }
    }
    const n = parseInt(m[1], 10)
    if (n < 2 || n > 60) {
      return { handled: true, reply: 'Parcelas precisam ser entre *2* e *60*.' }
    }
    if (!state.last_entry_id || !state.last_entry_table) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('not_found_edit') }
    }
    const entry = await fetchEntry(supabase, state.last_entry_table, state.last_entry_id)
    if (!entry) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('not_found_edit') }
    }
    const per = +(Number(entry.valor) / n).toFixed(2)
    const baseDate = entry.data_vencimento || todayBRTStr()
    await writeState(supabase, phone, state.organization_id, {
      menu_state: 'confirm_installments',
      menu_payload: { total_parcelas: n },
    })
    return {
      handled: true,
      reply: [
        `📦 *Vai virar ${n}x de ${formatBRL(per)}*`,
        '',
        `Primeira parcela: ${formatFullDate(baseDate)}`,
        `Total: ${formatBRL(Number(entry.valor))}`,
        '',
        '*[S]* Confirma  *[N]* Deixa pra lá',
      ].join('\n'),
    }
  }

  // ─── Confirm installment split (S/N) ───
  if (state?.menu_state === 'confirm_installments') {
    const yn = parseYesNo(text)
    if (yn === null) return { handled: true, reply: 'Manda *[S]* pra confirmar ou *[N]* pra cancelar.' }
    if (yn === 'no') {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: 'Beleza, mantive como estava.' }
    }
    const n = Number(state.menu_payload?.total_parcelas || 0)
    const result = await applyInstallmentSplit(supabase, state, n)
    if (result.ok && result.newId) {
      // Aponta last_entry pra primeira parcela criada
      await writeState(supabase, phone, state.organization_id, {
        last_entry_id: result.newId,
        menu_state: null,
        menu_payload: {},
      })
    } else {
      await clearMenuOnly(supabase, phone)
    }
    return { handled: true, action: 'edit_installments', reply: result.reply }
  }

  // ─── Texto livre de edição: quem interpreta é a passada única ───
  // O `free-edit.ts` (removido em 12/08/2026) abria OUTRA chamada de modelo só
  // pra ler "muda a data pro dia 5" — a mesma frase que o pipeline já entende,
  // com muito mais contexto (catálogo, cartões, lançamento apontado). Aqui o
  // menu só sai da frente: a frase segue o caminho normal.
  if (state?.menu_state === 'awaiting_free_edit') {
    if (text.trim().length < 3) {
      return { handled: true, reply: 'Me conta o que mudar (ex: _"data dia 5, parcela em 3x"_).' }
    }
    await clearMenuOnly(supabase, phone)
    return { handled: false }
  }


  // ─── Confirm free-edit patch (S/N) ───
  if (state?.menu_state === 'confirm_free_edit') {
    const yn = parseYesNo(text)
    if (yn === null) return { handled: true, reply: 'Manda *[S]* pra aplicar ou *[N]* pra deixar pra lá.' }
    if (yn === 'no') {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: 'Beleza, deixei como estava.' }
    }
    const patch = state.menu_payload?.patch as EditPatch | undefined
    if (!patch || !state.last_entry_id || !state.last_entry_table) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: getRandomError('not_found_edit') }
    }

    const applied: string[] = []

    // Aplica direto os campos simples primeiro
    const directPatch: any = {}
    if (patch.descricao) directPatch.descricao = patch.descricao
    if (patch.valor != null) directPatch.valor = patch.valor
    if (patch.categoria) directPatch.categoria = patch.categoria
    if (patch.subcategoria) directPatch.subcategoria = patch.subcategoria
    if (patch.status) {
      directPatch.status = patch.status
      const today = todayBRTStr()
      if (state.last_entry_table === 'contas_receber') {
        directPatch.data_recebimento = patch.status === 'recebido' ? today : null
      } else {
        directPatch.data_pagamento = patch.status === 'pago' ? today : null
      }
    }
    if (Object.keys(directPatch).length > 0) {
      const ok = await updateEntry(supabase, state.last_entry_table, state.last_entry_id, directPatch)
      if (ok) applied.push('campos básicos')
    }

    // Data: usa applyDateChange pra recalcular billing_month se cartão
    if (patch.data_vencimento) {
      const r = await applyDateChange(supabase, state, patch.data_vencimento)
      if (r.ok) applied.push('data')
    }

    // Flip de tipo
    if (patch.tipo_flip) {
      const r = await flipEntryType(supabase, state)
      if (r.ok && r.newId && r.newTable) {
        await writeState(supabase, phone, state.organization_id, {
          last_entry_id: r.newId,
          last_entry_table: r.newTable,
        })
        applied.push('tipo invertido')
        // Re-lê state pro split usar o ID novo
        const fresh = await readState(supabase, phone)
        if (fresh) Object.assign(state, fresh)
      }
    }

    // Parcelar (sempre por último — substitui o registro)
    if (patch.total_parcelas && patch.total_parcelas > 1) {
      const r = await applyInstallmentSplit(supabase, state, patch.total_parcelas)
      if (r.ok && r.newId) {
        await writeState(supabase, phone, state.organization_id, {
          last_entry_id: r.newId,
          menu_state: null,
          menu_payload: {},
        })
        applied.push(`parcelado em ${patch.total_parcelas}x`)
      }
    } else {
      await clearMenuOnly(supabase, phone)
    }

    if (applied.length === 0) {
      return { handled: true, reply: getRandomError('db_error') }
    }
    return {
      handled: true,
      action: 'free_edit_applied',
      reply: `✅ Pronto! Atualizei: ${applied.join(', ')}.`,
    }
  }

  // ─── Edit submenu vertical [1..9] / [0] ───
  // Compat: aceita também atalhos compactos antigos `1.1..1.5` mapeando pros novos índices.
  if (state?.menu_state === 'edit_submenu') {
    const cmd = parseNumericCommand(text)
    if (!cmd) return { handled: true, reply: getRandomError('invalid_command') + '\n\n' + getEditSubmenu(state) }

    // Remap atalhos compactos legados (1.X) → novo índice
    let chosen: number | null = null
    if (cmd.root === 0) {
      await clearMenuOnly(supabase, phone)
      return { handled: true, reply: 'Beleza, deixei como estava.' }
    }
    if (cmd.root === 1 && cmd.sub) {
      const isCardMenu = hasCardInvoiceActions(state.last_entry_snapshot, state.last_entry_table)
      const legacyMap: Record<number, number> = isCardMenu
        ? { 1: 1, 2: 2, 3: 7, 4: 5, 5: 6 }
        : { 1: 1, 2: 2, 3: 7, 4: 5, 5: 6 }
      chosen = legacyMap[cmd.sub] ?? null
    } else if (!cmd.sub && cmd.root >= 1 && cmd.root <= 9) {
      chosen = cmd.root
    }

    if (chosen == null) {
        return { handled: true, reply: getRandomError('invalid_command') + '\n\n' + getEditSubmenu(state) }
    }

    if (chosen === 1) {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_description', menu_payload: {} })
      return { handled: true, reply: 'Manda a nova descrição.' }
    }
    if (chosen === 2) {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_value', menu_payload: {} })
      return { handled: true, reply: 'Manda o novo valor (ex: 42,50).' }
    }
    if (chosen === 3) {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_date', menu_payload: {} })
      return { handled: true, reply: 'Qual a nova data? (*DD/MM*, *dia 5*, *amanhã* ou *hoje*)' }
    }
    if (chosen === 4) {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_installments', menu_payload: {} })
      return { handled: true, reply: 'Em quantas parcelas? (ex: *3* ou *3x*)' }
    }
    if (chosen === 5) {
      return await promptCategoryMenu(supabase, phone, state.organization_id, state.last_entry_id!, state.last_entry_table!, state.last_entry_snapshot, 0)
    }
    if (chosen === 6) {
      return await promptSubcategoryMenu(supabase, phone, state.organization_id, state.last_entry_id!, state.last_entry_table!, state.last_entry_snapshot, 0)
    }
    if (chosen === 7 && hasCardInvoiceActions(state.last_entry_snapshot, state.last_entry_table)) {
      const currentBillingMonth = state.last_entry_snapshot?.billing_month
      const targetBillingMonth = currentBillingMonth ? nextBillingMonth(currentBillingMonth) : null
      if (!targetBillingMonth) {
        await clearMenuOnly(supabase, phone)
        return { handled: true, reply: 'Não consegui identificar a fatura atual desse lançamento.' }
      }
      const result = await applyBillingMonthChange(supabase, state, targetBillingMonth)
      await clearMenuOnly(supabase, phone)
      return { handled: true, action: 'move_to_next_billing_month', reply: result.reply }
    }
    if (chosen === 7) {
      const result = await flipEntryType(supabase, state)
      if (result.ok && result.newId && result.newTable) {
        await writeState(supabase, phone, state.organization_id, {
          last_entry_id: result.newId,
          last_entry_table: result.newTable,
          menu_state: null,
          menu_payload: {},
        })
      } else {
        await clearMenuOnly(supabase, phone)
      }
      return { handled: true, action: 'flip_type', reply: result.reply }
    }
    if (chosen === 8 && hasCardInvoiceActions(state.last_entry_snapshot, state.last_entry_table)) {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_billing_month_choice', menu_payload: {} })
      return {
        handled: true,
        reply: `Qual fatura você quer usar? Pode mandar *${formatBillingMonth(state.last_entry_snapshot?.billing_month || '') || '05/2026'}*, *05/2026* ou *próxima*.`,
      }
    }
    if (chosen === 8) {
      const result = await toggleStatusPago(supabase, state)
      await clearMenuOnly(supabase, phone)
      return { handled: true, action: 'edit_status', reply: result.reply }
    }
    if (chosen === 9) {
      await writeState(supabase, phone, state.organization_id, { menu_state: 'awaiting_free_edit', menu_payload: {} })
      return {
        handled: true,
        reply: [
          '💬 *Me conta o que mudar*',
          '',
          'Pode ser tudo de uma vez. Exemplos:',
          '• _data dia 5, parcela em 3x_',
          '• _era despesa, valor 250_',
          '• _muda categoria pra mercado_',
          '',
          'Vou interpretar e te mostrar antes de aplicar.',
        ].join('\n'),
      }
    }
    return { handled: true, reply: getRandomError('invalid_command') + '\n\n' + getEditSubmenu(state) }
  }

  // ─── Root menu entry: parse 1/2/3/4 ───
  const cmd = parseNumericCommand(text)
  if (!cmd || cmd.root === 0) return { handled: false }

  // Need a recent entry. Use state's last_entry_id, or fall back to most recent in DB.
  let lastId = state?.last_entry_id || null
  let lastTable = state?.last_entry_table || null
  let lastSnapshot = state?.last_entry_snapshot || null
  let orgId = state?.organization_id || organization_id

  if (!orgId) return { handled: false }

  if (!lastId) {
    const list = await fetchLastEntries(supabase, orgId)
    if (list.length === 0) {
      return { handled: true, reply: friendlyNoContextMessage() }
    }
    const top = list[0]
    lastId = top.id
    lastTable = top.table
    lastSnapshot = top
  } else {
    // Validate window
    const fresh = await fetchEntry(supabase, lastTable!, lastId)
    if (!fresh) return { handled: true, reply: editWindowExpiredMessage() }
    const ageMs = Date.now() - new Date(fresh.created_at).getTime()
    if (ageMs > WINDOW_MS) {
      return { handled: true, reply: editWindowExpiredMessage(lastId) }
    }
    lastSnapshot = fresh
  }

  // ─── Skip-confirm quando há 1 lançamento óbvio recente ───
  // Se o usuário acabou de registrar (snapshot < 2min) e não há outras operações
  // lógicas no mesmo período, pula direto pro intent — sem perguntar S/N.
  const skipConfirm = await isUnambiguousRecentEntry(supabase, orgId, lastSnapshot)

  if (skipConfirm) {
    if (cmd.root === 1 && cmd.sub) {
      // "1.1" compacto → vai pro submenu já com sub aplicado, sem confirmação intermediária
      await writeState(supabase, phone, orgId, {
        last_entry_id: lastId,
        last_entry_table: lastTable,
        last_entry_snapshot: lastSnapshot,
        menu_state: 'edit_submenu',
        menu_payload: {},
      })
      return await handleNumericCommand(supabase, phone, `1.${cmd.sub}`, organization_id)
    }
    if (cmd.root === 1) {
      await writeState(supabase, phone, orgId, {
        last_entry_id: lastId,
        last_entry_table: lastTable,
        last_entry_snapshot: lastSnapshot,
        menu_state: 'edit_submenu',
        menu_payload: {},
      })
      return { handled: true, reply: getEditSubmenu({ last_entry_snapshot: lastSnapshot, last_entry_table: lastTable } as any) }
    }
    if (cmd.root === 2) {
      // Cancelamento ainda pede confirmação destrutiva (S/N) — só pula a 1ª camada redundante
      await writeState(supabase, phone, orgId, {
        last_entry_id: lastId,
        last_entry_table: lastTable,
        last_entry_snapshot: lastSnapshot,
        menu_state: 'cancel_confirm',
        menu_payload: {},
      })
      const preview = formatEntryPreview({
        description: lastSnapshot.descricao || lastSnapshot.description,
        amount: Number(lastSnapshot.valor || lastSnapshot.amount),
        category: lastSnapshot.categoria || lastSnapshot.category,
        subcategory: lastSnapshot.subcategoria || lastSnapshot.subcategory,
        date: lastSnapshot.created_at || lastSnapshot.date,
        type: tableToType(lastTable),
      })
      return { handled: true, reply: `*Cancelar este lançamento?*\n\n${preview}\n\n*[S]* Sim  *[N]* Deixa pra lá` }
    }
    if (cmd.root === 3) {
      return await promptCategoryMenu(supabase, phone, orgId, lastId!, lastTable!, lastSnapshot, 0)
    }
    if (cmd.root === 4) {
      return await promptSubcategoryMenu(supabase, phone, orgId, lastId!, lastTable!, lastSnapshot, 0)
    }
    if (cmd.root === 5 && hasCardInvoiceActions(lastSnapshot, lastTable)) {
      await writeState(supabase, phone, orgId, {
        last_entry_id: lastId,
        last_entry_table: lastTable,
        last_entry_snapshot: lastSnapshot,
        menu_state: 'awaiting_billing_month_choice',
        menu_payload: {},
      })
      return {
        handled: true,
        reply: `Qual fatura você quer usar? Pode mandar *${formatBillingMonth(lastSnapshot?.billing_month || '') || '05/2026'}*, *05/2026* ou *próxima*.`,
      }
    }
  }

  if (cmd.sub) {
    // Compact "1.1" — short-circuit into edit submenu directly with confirmation
    await writeState(supabase, phone, orgId, {
      last_entry_id: lastId,
      last_entry_table: lastTable,
      last_entry_snapshot: lastSnapshot,
      menu_state: 'awaiting_root_confirm',
      menu_payload: { intent: 'edit', deferred_sub: cmd.sub },
    })
    const preview = formatEntryPreview({
      description: lastSnapshot.descricao || lastSnapshot.description,
      amount: Number(lastSnapshot.valor || lastSnapshot.amount),
      category: lastSnapshot.categoria || lastSnapshot.category,
      subcategory: lastSnapshot.subcategoria || lastSnapshot.subcategory,
      date: lastSnapshot.created_at || lastSnapshot.date,
      type: tableToType(lastTable),
    })
    return { handled: true, reply: `*É este lançamento?*\n\n${preview}\n\n*[S]* Sim, é esse  *[N]* Não, é outro` }
  }

  const maxRoot = hasCardInvoiceActions(lastSnapshot, lastTable) ? 5 : 4
  if (cmd.root < 1 || cmd.root > maxRoot) return { handled: false }
  const intentMap: Record<number, string> = { 1: 'edit', 2: 'cancel', 3: 'category', 4: 'subcategory', 5: 'billing_month' }
  const intent = intentMap[cmd.root]
  await writeState(supabase, phone, orgId, {
    last_entry_id: lastId,
    last_entry_table: lastTable,
    last_entry_snapshot: lastSnapshot,
    menu_state: 'awaiting_root_confirm',
    menu_payload: { intent },
  })
  const preview = formatEntryPreview({
    description: lastSnapshot.descricao || lastSnapshot.description,
    amount: Number(lastSnapshot.valor || lastSnapshot.amount),
    category: lastSnapshot.categoria || lastSnapshot.category,
    subcategory: lastSnapshot.subcategoria || lastSnapshot.subcategory,
    date: lastSnapshot.created_at || lastSnapshot.date,
    type: tableToType(lastTable),
  })
  return { handled: true, reply: `*É este lançamento?*\n\n${preview}\n\n*[S]* Sim, é esse  *[N]* Não, é outro` }
}
