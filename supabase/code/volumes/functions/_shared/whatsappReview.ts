import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { todayBRT } from './dateUtils.ts'
import { resolveCardDueDate } from './cardDueDate.ts'
import { getOrgCategories } from './categories.ts'
import { normalizeToOrgSlug } from './categoryNormalization.ts'
import { lookupClassificationRule } from './classificationLookup.ts'
import { conversationalActionsHint, formatBatchConfirmation, formatPendingBatchReviewMessage, getRandomError, quickActionsHint } from './messages.ts'
import { checkBatchDuplicates, formatBatchDedupSection, type BatchDedupHit } from './whatsapp/batchDedupCheck.ts'

export type ReviewBatchItem = {
  item_id: string
  type: 'expense' | 'income'
  entry_mode?: 'single' | 'installment' | 'fixed' | 'recurring' | null
  payment_context?: 'regular' | 'credit_card' | null
  amount_total: number
  amount_per_installment?: number | null
  installments: number
  installment_current: number
  description: string
  /** Observação fundamentada na fala/documento — sobrevive até a conferência. */
  observation?: string | null
  counterparty_name?: string | null
  category?: string | null
  subcategory?: string | null
  credit_card_id?: string | null
  card_name?: string | null
  purchase_date?: string | null
  start_date?: string | null
  billing_month?: string | null
  due_date?: string | null
  recurrence_frequency?: 'semanal' | 'quinzenal' | 'mensal' | 'anual' | null
  recurrence_end_date?: string | null
  confidence?: number | null
  source_excerpt?: string | null
  assumptions?: string[] | null
  category_display_name?: string | null
  subcategory_display_name?: string | null
  category_needs_review?: boolean | null
  persisted_id?: string | null
  persisted_table?: 'contas_pagar' | 'contas_receber' | null
  // Caminho C — recategorize: estado atual + sugestão para review
  current_category?: string | null
  current_subcategory?: string | null
  proposed_category?: string | null
  proposed_subcategory?: string | null
  proposed_match_score?: number | null
  proposed_match_via?: 'exact' | 'synonym' | 'fuzzy' | 'none' | null
}

export type ReviewBatchDraft = {
  draft_id: string
  source: 'text' | 'audio' | 'image'
  status: 'draft' | 'awaiting_confirmation' | 'awaiting_item_pick' | 'awaiting_field_pick' | 'awaiting_field_value'
  /**
   * Modo do draft:
   * - 'register' (default): commit cria registros novos em contas_pagar/receber.
   * - 'cancel': commit faz UPDATE status='cancelado' nos IDs já existentes
   *   (cada item precisa ter persisted_id + persisted_table preenchidos).
   * - 'recategorize': commit faz UPDATE categoria/subcategoria nos IDs já
   *   existentes (cada item precisa ter persisted_id + persisted_table +
   *   proposed_category preenchidos). Caminho C de recategorização complexa.
   */
  /**
   * - 'settle': ajuste de baixa (pago/recebido) e/ou data de vencimento/pagamento
   *   de lançamentos já existentes via Magic Link.
   * - 'report': SÓ LEITURA. Relatório de um período consultado no WhatsApp.
   *   Não tem commit: `items` fica vazio e `resolve` é recusado. O recorte
   *   viaja em `report`; a tela busca as linhas no banco com a sessão do
   *   próprio usuário (RLS da org), sem empacotar milhares de itens no draft.
   */
  mode?: 'register' | 'cancel' | 'recategorize' | 'edit_registered' | 'settle' | 'report'
  created_at: string
  updated_at: string
  assumptions: { installment_value_mode: 'total' }
  selected_item_id?: string | null
  selected_field?: string | null
  review_reason?: 'batch_size' | 'ambiguity' | 'edit_intent' | 'missing_mapping' | 'low_confidence' | 'mixed_risk' | 'settle' | 'app_only_redirect' | 'status_change' | 'date_change' | 'report' | null
  review_risk_flags?: string[]
  review_expires_at?: string | null
  /** Recorte do relatório (só quando `mode === 'report'`). */
  report?: {
    period: 'day' | 'month' | 'range' | 'all' | null
    from: string | null
    to: string | null
    to_exclusive?: string | null
    tipo: 'despesa' | 'receita' | null
    total_count: number
    total_expenses: number
    total_incomes: number
    balance: number
    focus_category?: string | null
    focus_subcategory?: string | null
    focuses?: Array<{ category: string; subcategory?: string | null }> | null
    focus_label?: string | null
    date_basis?: 'spend' | 'due' | null
  } | null
  items: ReviewBatchItem[]

  summary: {
    count: number
    expense_count: number
    income_count: number
    total_expense_amount: number
    total_income_amount: number
  }
}

type CommitErrorCode =
  | 'transaction_not_created'
  | 'transaction_not_confirmed'
  | 'transaction_visibility_mismatch'
  | 'transaction_value_mismatch'
  | 'origin_link_failed'
  | 'review_commit_failed'

type ReviewCommittedAccount = {
  account_id: string
  table: 'contas_pagar' | 'contas_receber'
  origin_transaction_id: string
  installment_current: number
  due_date: string | null
  billing_month: string | null
  purchase_date: string | null
}

type ReviewCommitItemResult = {
  item_id: string
  transaction_id: string
  transaction_type: 'expense' | 'income'
  transaction_amount: number
  transaction_description: string
  transaction_source: string | null
  account_ids: string[]
  accounts: ReviewCommittedAccount[]
  organization_id: string
  user_id: string
}

type FinancialCancelTable = 'contas_pagar' | 'contas_receber'

async function archiveLinkedTransactionAfterReviewCancel(args: {
  supabase: any
  orgId: string
  userId: string
  originTransactionId?: string | null
  sourceTable: FinancialCancelTable
  sourceId: string
  reason: string
}): Promise<{ ok: true; archived: boolean; already_archived?: boolean } | { ok: false; error: string }> {
  const txId = args.originTransactionId ? String(args.originTransactionId) : ''
  if (!txId) return { ok: true, archived: false }

  const { data: txRow, error: readErr } = await args.supabase
    .from('transactions')
    .select('*')
    .eq('id', txId)
    .eq('organization_id', args.orgId)
    .maybeSingle()

  if (readErr) return { ok: false, error: readErr.message }
  if (!txRow) return { ok: true, archived: false }
  if (txRow.status === 'archived') return { ok: true, archived: false, already_archived: true }

  const { data: updated, error: updateErr } = await args.supabase
    .from('transactions')
    .update({ status: 'archived' })
    .eq('id', txId)
    .eq('organization_id', args.orgId)
    .neq('status', 'archived')
    .select('id')

  if (updateErr) return { ok: false, error: updateErr.message }
  if (!updated || updated.length === 0) return { ok: false, error: 'transaction_archive_no_rows_affected' }

  try {
    await args.supabase.from('deletion_audit_log').insert({
      organization_id: args.orgId,
      user_id: args.userId,
      table_name: 'transactions',
      record_id: txId,
      record_data: {
        ...txRow,
        archived_from: {
          table: args.sourceTable,
          id: args.sourceId,
          reason: args.reason,
        },
      },
      reason: `${args.reason}_archive_transaction`,
    })
  } catch (_e) { /* non-fatal */ }

  return { ok: true, archived: true }
}

const REVIEW_APP_URL = (Deno.env.get('PUBLIC_APP_URL') || 'https://app-axia.com.br').replace(/\/$/, '')
const REVIEW_TTL_MINUTES = 20

function createShortReviewToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const base64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')

  return `rw_${base64}`
}

const FALLBACK_DISPLAY_LABELS: Record<string, string> = {
  alimentacao: 'Alimentação',
  moradia: 'Moradia',
  transporte: 'Transporte',
  saude: 'Saúde',
  educacao: 'Educação',
  lazer: 'Lazer',
  salario: 'Salário',
  receita: 'Receita',
  outros: 'Outros',
}

function displayCategory(slug: string | null | undefined): string {
  if (!slug) return 'Outros'
  return FALLBACK_DISPLAY_LABELS[slug] ?? slug
}

function addMonthsToIso(baseDate: string, months: number): string {
  const [year, month, day] = baseDate.split('-').map(Number)
  const date = new Date(Date.UTC(year, (month || 1) - 1 + months, day || 1))
  return date.toISOString().slice(0, 10)
}

function addDaysToIso(baseDate: string, days: number): string {
  const [year, month, day] = baseDate.split('-').map(Number)
  const date = new Date(Date.UTC(year, (month || 1) - 1, (day || 1) + days))
  return date.toISOString().slice(0, 10)
}

function advanceDateByFrequency(baseDate: string, frequency: string, step = 1): string {
  switch (frequency) {
    case 'semanal':
      return addDaysToIso(baseDate, 7 * step)
    case 'quinzenal':
      return addDaysToIso(baseDate, 15 * step)
    case 'anual':
      return addMonthsToIso(baseDate, 12 * step)
    case 'mensal':
    default:
      return addMonthsToIso(baseDate, step)
  }
}

function calculateEndDate(baseDate: string, frequency: string, totalInstallments: number): string {
  let current = baseDate
  for (let i = 1; i < totalInstallments; i++) current = advanceDateByFrequency(current, frequency)
  return current
}

function toCurrencyCents(value: number | string | null | undefined) {
  return Math.round(Number(value || 0) * 100)
}

function findCardByName(cards: Array<Record<string, any>>, input: string | null | undefined) {
  const query = (input || '').trim().toLowerCase()
  if (!query) return null
  return cards.find((card) => String(card.name || '').trim().toLowerCase() === query)
    || cards.find((card) => String(card.brand || '').trim().toLowerCase() === query)
    || cards.find((card) => String(card.name || '').trim().toLowerCase().includes(query))
    || null
}

function inferEntryMode(item: ReviewBatchItem, installments: number) {
  if (item.entry_mode) return item.entry_mode
  if (item.payment_context === 'credit_card') return installments > 1 ? 'installment' : 'single'
  if (installments > 1) return 'installment'
  return 'single'
}

export async function createWhatsappReviewSession(args: {
  supabase: any
  organizationId: string
  userId: string
  phone: string
  source: 'batch_draft' | 'clarification_escalation' | 'complex_edit' | 'nlp_failed' | 'complex_cancel' | 'complex_recategorize' | 'settle' | 'report'
  draft: ReviewBatchDraft
  targetKey?: string | null
}) {
  const targetKey = args.targetKey?.trim() || null

  await (args.supabase as any)
    .from('whatsapp_review_sessions')
    .update({ status: 'expired' })
    .eq('organization_id', args.organizationId)
    .eq('phone', args.phone)
    .eq('status', 'open')
    .lt('expires_at', new Date().toISOString())

  const query = (args.supabase as any)
    .from('whatsapp_review_sessions')
    .select('id, expires_at, created_at')
    .eq('organization_id', args.organizationId)
    .eq('phone', args.phone)
    .eq('status', 'open')
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)

  // Se há target_key, só cancela sessões anteriores do MESMO alvo.
  // Isso permite múltiplos links abertos simultaneamente para lançamentos diferentes.
  const existingOpenQuery = targetKey ? query.eq('target_key', targetKey) : query.is('target_key', null)
  const { data: existingOpen } = await existingOpenQuery.maybeSingle()

  const expiresAt = new Date(Date.now() + REVIEW_TTL_MINUTES * 60 * 1000).toISOString()
  const draftWithExpiry = {
    ...args.draft,
    review_expires_at: expiresAt,
  }

  if (existingOpen?.id) {
    const { error: replaceError } = await (args.supabase as any)
      .from('whatsapp_review_sessions')
      .update({ status: 'cancelled' })
      .eq('id', existingOpen.id)

    if (!replaceError) {
      console.info('[whatsappReview] replaced previous open review session', {
        previousSessionId: existingOpen.id,
        organizationId: args.organizationId,
        phone: args.phone,
        reviewReason: draftWithExpiry.review_reason ?? null,
        targetKey: targetKey ?? 'none',
      })
    }
  }

  const token = createShortReviewToken()
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  const accessTokenHash = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')

  const insertPayload: Record<string, any> = {
    organization_id: args.organizationId,
    created_by_user_id: args.userId,
    phone: args.phone,
    source: args.source,
    draft_payload: draftWithExpiry,
    access_token_hash: accessTokenHash,
    expires_at: expiresAt,
    status: 'open',
  }
  if (targetKey) insertPayload.target_key = targetKey

  const { data, error } = await (args.supabase as any)
    .from('whatsapp_review_sessions')
    .insert(insertPayload)
    .select('id, expires_at')
    .maybeSingle()

  if (error || !data?.id) {
    throw new Error(error?.message || 'review_session_create_failed')
  }

  return {
    token,
    sessionId: data.id,
    expiresAt: data.expires_at,
    url: `${REVIEW_APP_URL}/revisar-whatsapp/${encodeURIComponent(token)}`,
    reused: !!existingOpen?.id,
  }
}

export type WhatsappReviewEscalationKind = 'complex_edit' | 'nlp_failed' | 'complex_cancel' | 'complex_recategorize'

export function formatWhatsappReviewLinkMessage(args: {
  url: string
  expiresAt?: string | null
  itemCount: number
  reviewReason?: ReviewBatchDraft['review_reason']
  reused?: boolean
  preview?: string | null
  escalationKind?: WhatsappReviewEscalationKind
}) {
  const expiry = args.expiresAt ? new Date(args.expiresAt) : null
  const hourText = expiry
    ? new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).format(expiry)
    : null

  // Step 3: escalações de edição complexa ou falha de NLP têm cópia própria,
  // mais leve e menos burocrática que o "lote pendente de revisão".
  if (args.escalationKind === 'complex_edit') {
    return [
      '🛠️ *Vamos ajustar com calma*',
      `Tem bastante coisa pra ajustar nesses ${args.itemCount} lançamentos — abri uma tela rapidinho pra você editar com mais conforto.`,
      '',
      '🔗 *Abre aqui:*',
      args.url,
      '',
      hourText ? `_(Link disponível até ${hourText}.)_` : '_(Link com prazo curto, não esqueça.)_',
    ].filter(Boolean).join('\n')
  }

  if (args.escalationKind === 'nlp_failed') {
    return [
      '🤔 *Não tô conseguindo entender por aqui*',
      'Pra não te deixar dando voltas, abri uma tela rapidinho onde fica fácil ajustar — é só clicar:',
      '',
      '🔗 *Abre aqui:*',
      args.url,
      '',
      hourText ? `_(Link disponível até ${hourText}.)_` : '_(Link com prazo curto, não esqueça.)_',
    ].filter(Boolean).join('\n')
  }

  // Caminho C — cancelamento complexo (muitos itens ou ambiguidade).
  if (args.escalationKind === 'complex_cancel') {
    return [
      '🗑️ *Cancelamento com calma*',
      `Achei ${args.itemCount} lançamentos que podem ser o que você quer cancelar — abri uma tela pra você marcar exatamente quais remover.`,
      '',
      '🔗 *Abre aqui:*',
      args.url,
      '',
      hourText ? `_(Link disponível até ${hourText}.)_` : '_(Link com prazo curto, não esqueça.)_',
    ].filter(Boolean).join('\n')
  }

  // Caminho C — recategorização complexa (várias mudanças de categoria de uma vez).
  if (args.escalationKind === 'complex_recategorize') {
    return [
      '🔧 *Vamos recategorizar com calma*',
      `Detectei várias mudanças de categoria em ${args.itemCount} lançamentos — abri uma tela rápida pra você revisar e confirmar item a item.`,
      '',
      '🔗 *Abre aqui:*',
      args.url,
      '',
      hourText ? `_(Link disponível até ${hourText}.)_` : '_(Link com prazo curto, não esqueça.)_',
    ].filter(Boolean).join('\n')
  }

  // Fix 27 — copy do review reflete o motivo real (sem mais batch_size na recepção,
  // só salvaguarda anti-fadiga em 10+ itens vindos de OCR explosivo).
  const reasonText = args.reviewReason === 'batch_size'
    ? `Esse lote tem ${args.itemCount} lançamentos — fica mais confortável revisar tudo de uma vez numa tela própria.`
    : args.reviewReason === 'edit_intent'
      ? 'Entendi que você quer ajustar ou editar esses lançamentos antes de salvar — abri uma tela pra fazer isso com calma.'
      : args.reviewReason === 'missing_mapping'
        ? 'Achei lançamentos com categoria genérica e sem descrição — quero conferir antes pra não bagunçar seu histórico.'
        : args.reviewReason === 'low_confidence'
          ? 'Encontrei pontos onde minha leitura ficou frágil — prefiro confirmar com você antes de registrar.'
          : args.reviewReason === 'mixed_risk'
            ? 'Tem detalhes em risco (cartão sem identificação ou tipos misturados) — vamos conferir antes de salvar.'
            : 'Existe um ponto que precisa de validação antes do registro.'

  return [
    '🧠 *Lote pendente de revisão*',
    reasonText,
    args.reused ? 'Atualizei o link pendente com a leitura mais recente.' : 'Assim que você aprovar ou ajustar, eu concluo o registro desse lote.',
    args.preview ? `\n${args.preview}` : '',
    '',
    '🔗 *Acesse para revisar, editar, aprovar ou cancelar:*',
    args.url,
    '',
    hourText ? `_(Se nada for feito até ${hourText}, esse lote será arquivado automaticamente.)_` : '_(Se nada for feito dentro do prazo, esse lote será arquivado automaticamente.)_',
  ].filter(Boolean).join('\n')
}

/**
 * Copy do Magic Link de settle (baixa/data).
 * Deixa claro que a confirmação final é do usuário no app, e que o link abre
 * diretamente no lançamento.
 */
export function formatWhatsappSettleReviewMessage(args: {
  url: string
  expiresAt?: string | null
  targetDescription?: string | null
  capability: 'change_due_or_payment_date' | 'mark_as_paid' | 'mark_as_received'
  requestedValue?: string | null
  paymentMethodNotTracked?: boolean
}) {
  const expiry = args.expiresAt ? new Date(args.expiresAt) : null
  const hourText = expiry
    ? new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).format(expiry)
    : null

  const target = args.targetDescription?.trim() ? ` de *${args.targetDescription.trim()}*` : ''
  const requested = args.requestedValue?.trim() ? ` para *${args.requestedValue.trim()}*` : ''

  const actionHeadline = (() => {
    if (args.capability === 'change_due_or_payment_date') {
      return requested
        ? `🤝 Entendi — vou ajustar a data${target}${requested}.`
        : `🤝 Vou ajustar a data${target}.`
    }
    if (args.capability === 'mark_as_received') {
      return `🧡 Entendi — você recebeu${target}.`
    }
    return `🧡 Entendi — você pagou${target}.`
  })()

  return [
    actionHeadline,
    '',
    args.paymentMethodNotTracked
      ? 'A forma de pagamento a gente ainda não guarda — mas a baixa com a data certa você confirma aqui:'
      : 'Essa confirmação é sua, no app: assim a data fica exata e eu não mexo na fatura errada.',
    '',
    `👉 *${args.url}*`,
    '',
    hourText
      ? `_(Link já abre no lançamento, disponível até ${hourText}.)_`
      : '_(Link já abre no lançamento, com prazo curto.)_',
  ].filter((line): line is string => line !== null).join('\n')
}


/**
 * Copy do lote GRANDE já registrado.
 * Regra do produto: nada fica pendente — tudo entra no sistema e o link é só
 * tela de conferência/edição do que já está gravado.
 */
export function formatWhatsappRegisteredReviewMessage(args: {
  url: string
  expiresAt?: string | null
  items: Array<{ type: 'expense' | 'income'; amount_total: number }>
  failed?: number
}) {
  const expiry = args.expiresAt ? new Date(args.expiresAt) : null
  const hourText = expiry
    ? new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).format(expiry)
    : null

  const count = args.items.length
  const expenses = args.items.filter((i) => i.type === 'expense')
  const incomes = args.items.filter((i) => i.type === 'income')
  const total = args.items.reduce((sum, i) => sum + Number(i.amount_total || 0), 0)
  const brl = (v: number) => `R$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

  const composition = [
    expenses.length > 0 ? `💸 ${expenses.length} ${expenses.length === 1 ? 'despesa' : 'despesas'}` : '',
    incomes.length > 0 ? `💰 ${incomes.length} ${incomes.length === 1 ? 'receita' : 'receitas'}` : '',
  ].filter(Boolean).join(' · ')

  return [
    `✅ *Registrei os ${count} lançamentos* — já estão no seu sistema.`,
    `${composition} · total ${brl(total)}`,
    '',
    'Como é bastante coisa de uma vez, abri uma tela pra você conferir e ajustar o que quiser (valor, categoria, data) — ou cancelar algum item.',
    '',
    '🔗 *Conferir e editar:*',
    args.url,
    '',
    args.failed && args.failed > 0
      ? `_⚠️ ${args.failed} ite${args.failed === 1 ? 'm' : 'ns'} não consegui registrar — me manda de novo só esses._`
      : '',
    hourText
      ? `_(Link disponível até ${hourText}. Mesmo que expire, os lançamentos continuam salvos.)_`
      : '_(Mesmo sem abrir o link, os lançamentos continuam salvos.)_',
  ].filter(Boolean).join('\n')
}

async function rollbackReviewCommit(args: {
  supabase: any
  transactionIds: string[]
  contasPagarIds: string[]
  contasReceberIds: string[]
  reason: string
}) {
  console.error('[whatsappReview] aborting review batch commit', {
    reason: args.reason,
    transactionCount: args.transactionIds.length,
    contasPagarCount: args.contasPagarIds.length,
    contasReceberCount: args.contasReceberIds.length,
  })

  const rollbackSteps: Array<Promise<unknown>> = []

  if (args.contasPagarIds.length > 0) {
    rollbackSteps.push(
      args.supabase.from('contas_pagar').delete().in('id', args.contasPagarIds)
        .then(({ error }: { error?: { message?: string } | null }) => {
          if (error) console.error('[whatsappReview] rollback contas_pagar failed', { reason: args.reason, error: error.message })
        }),
    )
  }

  if (args.contasReceberIds.length > 0) {
    rollbackSteps.push(
      args.supabase.from('contas_receber').delete().in('id', args.contasReceberIds)
        .then(({ error }: { error?: { message?: string } | null }) => {
          if (error) console.error('[whatsappReview] rollback contas_receber failed', { reason: args.reason, error: error.message })
        }),
    )
  }

  if (args.transactionIds.length > 0) {
    rollbackSteps.push(
      args.supabase.from('transactions').delete().in('id', args.transactionIds)
        .then(({ error }: { error?: { message?: string } | null }) => {
          if (error) console.error('[whatsappReview] rollback transactions failed', { reason: args.reason, error: error.message })
        }),
    )
  }

  await Promise.all(rollbackSteps)
}

function mapCommitError(error: unknown): { errorCode: CommitErrorCode; reply: string; raw: string } {
  const raw = error instanceof Error ? error.message : 'review_commit_failed'

  if (raw === 'transaction_not_created') {
    return {
      errorCode: 'transaction_not_created',
      reply: 'A transação mestre não foi criada. O lote não foi concluído.',
      raw,
    }
  }

  if (raw === 'transaction_not_confirmed') {
    return {
      errorCode: 'transaction_not_confirmed',
      reply: 'A transação mestre não foi confirmada. O lote não foi concluído.',
      raw,
    }
  }

  if (raw === 'origin_link_failed') {
    return {
      errorCode: 'origin_link_failed',
      reply: 'O vínculo entre transações e contas falhou. Nenhum lote foi finalizado.',
      raw,
    }
  }

  if (raw === 'transaction_visibility_mismatch') {
    return {
      errorCode: 'transaction_visibility_mismatch',
      reply: 'Os lançamentos foram rejeitados por inconsistência de visibilidade. Tente novamente.',
      raw,
    }
  }

  if (raw === 'transaction_value_mismatch') {
    return {
      errorCode: 'transaction_value_mismatch',
      reply: 'A transação foi criada com dados diferentes do que foi revisado. O lote foi cancelado.',
      raw,
    }
  }

  return {
    errorCode: 'review_commit_failed',
    reply: 'Não foi possível concluir a revisão com segurança. Nenhum lote foi finalizado.',
    raw,
  }
}

async function createReviewAuditTransaction(args: {
  supabase: any
  userId: string
  orgId: string
  item: ReviewBatchItem
  txStatus: 'approved' | 'pending'
  phone: string
  rawMessage?: string | null
}) {
  const txDescription = args.item.description || (args.item.type === 'income' ? 'Receita via WhatsApp' : 'Despesa via WhatsApp')
  const expectedAmount = Number(args.item.amount_total || 0)
  const { data: txAudit, error: txError } = await args.supabase
    .from('transactions')
    .insert({
      user_id: args.userId,
      organization_id: args.orgId,
      type: args.item.type,
      amount: expectedAmount,
      description: txDescription,
      category: args.item.category ?? (args.item.type === 'income' ? 'receita' : 'outros'),
      subcategory: args.item.subcategory ?? null,
      status: args.txStatus,
      confidence_score: args.item.confidence ?? 1,
      source: 'whatsapp',
      raw_message: args.rawMessage || args.item.source_excerpt || null,
      submitted_by_phone: args.phone,
      // Fix 28: contraparte canônica espelhada do fornecedor/cliente para a UI
      // de Transações exibir o nome certo em vez de "Desconhecido".
      counterparty_name: (args.item as any).counterparty_name || null,
      ...(args.txStatus === 'approved' ? { approved_at: new Date().toJSON(), approved_by: args.userId } : {}),
    })
    .select('id, organization_id, user_id, type, amount, description, source')
    .maybeSingle()

  if (txError || !txAudit?.id) {
    const message = txError?.message || 'transaction_audit_insert_failed'
    console.error('[whatsappReview] transaction audit insert failed', {
      itemId: args.item.item_id,
      description: txDescription,
      amount: args.item.amount_total,
      type: args.item.type,
      error: message,
    })
    throw new Error('transaction_not_created')
  }

  if (txAudit.organization_id !== args.orgId || txAudit.user_id !== args.userId || txAudit.type !== args.item.type) {
    console.error('[whatsappReview] transaction visibility mismatch', {
      itemId: args.item.item_id,
      transactionId: txAudit.id,
      expectedOrgId: args.orgId,
      actualOrgId: txAudit.organization_id,
      expectedUserId: args.userId,
      actualUserId: txAudit.user_id,
      expectedType: args.item.type,
      actualType: txAudit.type,
    })
    throw new Error('transaction_visibility_mismatch')
  }

  if (
    toCurrencyCents(txAudit.amount) !== toCurrencyCents(expectedAmount)
    || String(txAudit.description || '').trim() !== txDescription.trim()
    || String(txAudit.source || '') !== 'whatsapp'
  ) {
    console.error('[whatsappReview] transaction value mismatch', {
      itemId: args.item.item_id,
      transactionId: txAudit.id,
      expectedAmount,
      actualAmount: txAudit.amount,
      expectedDescription: txDescription,
      actualDescription: txAudit.description,
      expectedSource: 'whatsapp',
      actualSource: txAudit.source,
    })
    throw new Error('transaction_value_mismatch')
  }

  return {
    id: txAudit.id as string,
    description: txDescription,
    amount: Number(txAudit.amount || 0),
    source: txAudit.source ? String(txAudit.source) : null,
  }
}

export async function commitReviewBatchDraft(args: {
  supabase: any
  draft: ReviewBatchDraft
  orgId: string
  userId: string
  orgType?: string | null
  isOrgOwner?: boolean
  phone: string
  rawMessage?: string | null
  /**
   * Fix 43.12 — quando true, pula o pre-pass de dedup por item.
   * Usado quando o usuário responde "1️⃣ Registrar mesmo assim" no menu pós-batch.
   */
  forceDuplicates?: boolean
}) {
  const today = todayBRT()
  const orgType = (args.orgType || 'individual').toLowerCase()
  const isPersonalOrg = ['individual', 'couple', 'family'].includes(orgType)
  const txStatus = (isPersonalOrg || args.isOrgOwner) ? 'approved' : 'pending'
  const insertedIds: string[] = []
  const transactionIds: string[] = []
  const contasPagarIds: string[] = []
  const contasReceberIds: string[] = []
  const itemResults: ReviewCommitItemResult[] = []
  const committedItems: Array<Record<string, unknown> & { purchase_date?: string | null }> = []

  const { data: creditCards } = await args.supabase
    .from('credit_cards')
    .select('id, name, brand, closing_day, due_day, credit_limit')
    .eq('organization_id', args.orgId)
    .eq('is_active', true)

  const orgCategories = await getOrgCategories(args.supabase, args.orgId)

  // Fix 43.12 Bloco 2 — pre-pass de dedup por item (24h, mídia=true).
  // Itens cujo ref está em skippedDupRefs serão pulados no insert e
  // devolvidos pra o caller oferecer menu 1️⃣/2️⃣.
  let dedupHits: BatchDedupHit[] = []
  const skippedDupRefs = new Set<string>()
  if (!args.forceDuplicates && args.draft.items.length > 0) {
    try {
      const dedupItems = args.draft.items
        .filter((it) => Number(it.amount_total || 0) > 0)
        .map((it) => ({
          ref: it.item_id,
          type: it.type === 'income' ? ('income' as const) : ('expense' as const),
          amount: Number(it.amount_total || 0),
          category: it.category ?? null,
          description: it.description ?? null,
        }))
      const result = await checkBatchDuplicates(args.supabase, args.orgId, dedupItems)
      dedupHits = result.duplicates
      for (const h of dedupHits) skippedDupRefs.add(h.ref)
    } catch (e) {
      console.warn('[whatsappReview] batch dedup pre-pass failed (fail-open):', (e as Error).message)
    }
  }

  try {
    for (const item of args.draft.items) {
      const installments = Math.max(1, Number(item.installments || 1))
      const amountTotal = Number(item.amount_total || 0)
      if (!amountTotal || !Number.isFinite(amountTotal) || amountTotal <= 0) continue
      // Fix 43.12 — pula itens detectados como duplicata recente.
      if (skippedDupRefs.has(item.item_id)) {
        console.info('[batch_item_dedup_skip]', JSON.stringify({ item_id: item.item_id, descricao: item.description }))
        continue
      }

      const entryMode = inferEntryMode(item, installments)

      // FIX 26: Paridade single↔batch — lookup determinístico de classification_rules.
      // Antes desta fix, lotes auto-registrados pulavam o gate de regras do org e
      // caíam direto na IA — fazendo o sistema "esquecer" o que aprendeu sempre
      // que o usuário mandava 2+ itens juntos. Agora a regra ganha (prioridade
      // absoluta), igual ao caminho single em reception.ts:executeExpense.
      let ruleCategory: string | null = item.category ?? null
      let ruleSubcategory: string | null = item.subcategory ?? null
      let ruleHit = false
      try {
        const rulesTipo = item.type === 'income' ? 'receber' : 'pagar'
        const ruleMatch = await lookupClassificationRule(
          args.supabase,
          args.orgId,
          item.description || '',
          rulesTipo,
        )
        if (ruleMatch) {
          ruleCategory = ruleMatch.categoria
          ruleSubcategory = ruleMatch.subcategoria ?? ruleSubcategory
          ruleHit = true
          console.log('[batch][rule-hit]', JSON.stringify({
            item_id: item.item_id,
            keyword: ruleMatch.keyword,
            categoria: ruleMatch.categoria,
            subcategoria: ruleMatch.subcategoria,
            correction_count: ruleMatch.correction_count,
            ai_had: { category: item.category ?? null, subcategory: item.subcategory ?? null },
          }))
        }
      } catch (e) {
        console.warn('[batch][rule-lookup-failed]', (e as Error).message)
      }

      const normalizedCategory = normalizeToOrgSlug(ruleCategory, ruleSubcategory, orgCategories, item.type === 'income' ? 'income' : 'expense')

      // Fix 43.11 (Bloco 2) — Cascata de subcategoria também no batch.
      // Antes: itens de batch sem sub da IA caíam direto em null e o recibo
      // mostrava "Outros ⚠️". Agora aplica as mesmas 5 camadas do reception
      // (Invariante 11): rules+token-match → IA Gemini Flash → auto-create → "Geral".
      let resolvedSubSlug: string | null = normalizedCategory.subcategoria ?? null
      let resolvedSubDisplay: string | null = normalizedCategory.subcategoryDisplayName ?? item.subcategory_display_name ?? item.subcategory ?? null
      const resolvedCatSlug = normalizedCategory.categoria ?? (item.type === 'income' ? 'receita' : 'outros')
      const resolvedCatDisplay = normalizedCategory.categoryDisplayName ?? item.category_display_name ?? item.category ?? null
      if (!resolvedSubSlug && resolvedCatSlug && (item.description || '').trim()) {
        // Camada 1+2: rules + token-match
        try {
          const { autoResolveSubcategory } = await import('./whatsapp/subcategoryAutoResolve.ts')
          const auto = await autoResolveSubcategory(args.supabase, args.orgId, {
            description: item.description,
            categorySlug: resolvedCatSlug,
            aiSubcategory: null,
          })
          if (auto.subcategorySlug && auto.confidence >= 0.7) {
            resolvedSubSlug = auto.subcategorySlug
            resolvedSubDisplay = auto.subcategoryDisplayName ?? resolvedSubDisplay
            console.log('[batch][autoresolve-sub]', { item_id: item.item_id, sub: auto.subcategorySlug, source: auto.source, confidence: auto.confidence })
          }
        } catch (e) {
          console.warn('[batch] subcategoryAutoResolve failed:', (e as Error).message)
        }

        // Camada 3: IA Gemini Flash
        if (!resolvedSubSlug) {
          try {
            const { classifySubcategoryWithAI } = await import('./whatsapp/subcategoryAIClassifier.ts')
            const subsOfCat = ((orgCategories as any)?.subcategoriesByCategory?.[resolvedCatSlug] || []).map((s: any) => s.nome)
            const aiSub = await classifySubcategoryWithAI(
              item.description || '',
              resolvedCatDisplay || resolvedCatSlug,
              subsOfCat,
              args.orgId,
              { supabase: args.supabase, phone: args.phone ?? null, trace_id: (args as any)?.trace_id ?? null },
            )
            if (aiSub && aiSub.confidence >= 0.7) {
              if (!aiSub.is_new) {
                resolvedSubSlug = aiSub.subcategory_name
                resolvedSubDisplay = aiSub.subcategory_name
                console.log('[batch][autoresolve-sub-ai]', { item_id: item.item_id, sub: aiSub.subcategory_name, confidence: aiSub.confidence })
              } else {
                // Camada 4: auto-create rate-limited 5/dia/org
                // Fix 45: gate Confirm-First (anti-genérico + min_confidence=0.85)
                const { autoCreateSubcategoryIfMissing } = await import('./whatsapp/subcategoryAutoCreate.ts')
                const created = await autoCreateSubcategoryIfMissing({
                  supabase: args.supabase,
                  organization_id: args.orgId,
                  user_id: args.userId,
                  category_slug: resolvedCatSlug,
                  raw_name: aiSub.subcategory_name,
                  source: 'ai_suggested',
                  ai_confidence: aiSub.confidence,
                })
                if (created.ok && created.slug) {
                  resolvedSubSlug = created.slug
                  resolvedSubDisplay = created.display_name || aiSub.subcategory_name
                  console.log('[batch][sub-auto-created]', { item_id: item.item_id, sub: created.slug, created_now: created.created_now })
                } else {
                  console.warn('[batch] sub auto-create blocked:', { item_id: item.item_id, reason: created.reason })
                  // Fix 45: blocked_generic / low_confidence → cai na Camada 5 (Geral) abaixo
                }
              }
            }
          } catch (e) {
            console.warn('[batch] subcategory AI classification failed:', (e as Error).message)
          }
        }

        // Camada 5: fallback "Geral" — Invariante 11 nunca deixa NULL
        if (!resolvedSubSlug) {
          try {
            const { ensureFallbackSubcategory } = await import('./whatsapp/subcategoryAutoCreate.ts')
            const fb = await ensureFallbackSubcategory(args.supabase, args.orgId, args.userId, resolvedCatSlug)
            resolvedSubSlug = fb.slug
            resolvedSubDisplay = fb.display_name
            console.log('[batch][sub-fallback-generic]', { item_id: item.item_id, sub: fb.slug })
          } catch (e) {
            console.warn('[batch] ensureFallbackSubcategory failed:', (e as Error).message)
          }
        }
      }

      const normalizedItem: ReviewBatchItem = {
        ...item,
        category: resolvedCatSlug,
        subcategory: resolvedSubSlug,
        category_display_name: resolvedCatDisplay,
        subcategory_display_name: resolvedSubDisplay,
        category_needs_review: !ruleHit && (!normalizedCategory.matched || normalizedCategory.usedFallback),
      }
      // Marca a fonte da classificação pra distinguir 'rule' (manual aprendido) de 'whatsapp' (IA cega).
      ;(normalizedItem as any).__classification_source = ruleHit ? 'rule' : 'whatsapp'
      const recurrenceFrequency = item.recurrence_frequency || 'mensal'
      const baseDate = item.start_date || item.purchase_date || item.due_date || today
      const recurrenceEndDate = item.recurrence_end_date
        || ((entryMode === 'installment' || entryMode === 'recurring') ? calculateEndDate(baseDate, recurrenceFrequency, installments) : null)
      const isCardExpense = item.type === 'expense' && (item.payment_context === 'credit_card' || !!item.credit_card_id || !!item.card_name)

      const audit = await createReviewAuditTransaction({
        supabase: args.supabase,
        userId: args.userId,
        orgId: args.orgId,
        item: normalizedItem,
        txStatus,
        phone: args.phone,
        rawMessage: args.rawMessage,
      })
      const originTransactionId = audit.id
      const txDescription = audit.description
      transactionIds.push(originTransactionId)

      const matchedCard = item.type === 'expense'
        ? ((creditCards || []).find((card: any) => card.id === normalizedItem.credit_card_id)
          || findCardByName(creditCards || [], normalizedItem.card_name))
        : null

      if (isCardExpense && !matchedCard) {
        console.error('[whatsappReview] missing credit card mapping', {
          itemId: item.item_id,
          creditCardId: normalizedItem.credit_card_id ?? null,
          cardName: normalizedItem.card_name ?? null,
        })
        throw new Error('review_commit_failed')
      }

      const recurrenceGroupId = (entryMode === 'installment' || entryMode === 'recurring' || entryMode === 'fixed')
        ? crypto.randomUUID()
        : null
      const itemAccounts: ReviewCommittedAccount[] = []

      for (let idx = 0; idx < installments; idx++) {
        const installmentCurrent = idx + 1
        const perInstallmentAmount = installments > 1
          ? (idx === 0
            ? Number((amountTotal - Number((item.amount_per_installment || amountTotal / installments).toFixed(2)) * (installments - 1)).toFixed(2))
            : Number((item.amount_per_installment || amountTotal / installments).toFixed(2)))
          : amountTotal
        const purchaseDate = isCardExpense
          ? advanceDateByFrequency(normalizedItem.purchase_date || baseDate, 'mensal', idx)
          : advanceDateByFrequency(normalizedItem.purchase_date || baseDate, recurrenceFrequency, idx)
        const dueDate = isCardExpense
          ? advanceDateByFrequency(normalizedItem.due_date || baseDate, 'mensal', idx)
          : advanceDateByFrequency(normalizedItem.due_date || baseDate, recurrenceFrequency, idx)

        if (item.type === 'income') {
          const isReceived = entryMode === 'single' && installmentCurrent === 1
          const { data: inserted, error } = await args.supabase
            .from('contas_receber')
            .insert({
              user_id: args.userId,
              organization_id: args.orgId,
              descricao: txDescription,
              valor: perInstallmentAmount,
              categoria: normalizedItem.category || 'receita',
              subcategoria: normalizedItem.subcategory || null,
              data_vencimento: dueDate,
              ...(isReceived ? { data_recebimento: dueDate, status: 'recebido' } : { status: 'pendente' }),
              cliente: normalizedItem.counterparty_name || normalizedItem.card_name || null,
              ...((item as any).observation ? { observacoes: String((item as any).observation).slice(0, 140) } : {}),
              classification_source: (normalizedItem as any).__classification_source ?? 'whatsapp',
              origin_transaction_id: originTransactionId,
              ...((entryMode === 'installment' || entryMode === 'recurring' || entryMode === 'fixed') ? {
                parcela_atual: installmentCurrent,
                total_parcelas: installments,
                recurrence_group_id: recurrenceGroupId,
                recorrente: entryMode === 'recurring' || entryMode === 'fixed',
                recurrence_frequency: recurrenceFrequency,
                recurrence_end_date: recurrenceEndDate,
                auto_generated: installmentCurrent > 1 || entryMode === 'fixed',
              } : {}),
            })
            .select('id, origin_transaction_id, organization_id, user_id')
            .maybeSingle()

          if (error || !inserted?.id) {
            const message = error?.message || 'contas_receber_insert_failed'
            console.error('[whatsappReview] contas_receber insert failed', {
              itemId: item.item_id,
              installmentCurrent,
              installments,
              description: txDescription,
              error: message,
            })
            throw new Error(message)
          }

          if (
            inserted.origin_transaction_id !== originTransactionId
            || inserted.organization_id !== args.orgId
            || inserted.user_id !== args.userId
          ) {
            console.error('[whatsappReview] contas_receber origin link mismatch', {
              itemId: item.item_id,
              accountId: inserted.id,
              transactionId: originTransactionId,
              originTransactionId: inserted.origin_transaction_id,
              expectedOrgId: args.orgId,
              actualOrgId: inserted.organization_id,
              expectedUserId: args.userId,
              actualUserId: inserted.user_id,
            })
            throw new Error('origin_link_failed')
          }

          insertedIds.push(inserted.id)
          contasReceberIds.push(inserted.id)
          itemAccounts.push({
            account_id: inserted.id,
            table: 'contas_receber',
            origin_transaction_id: originTransactionId,
            installment_current: installmentCurrent,
            due_date: dueDate,
            billing_month: null,
            purchase_date: null,
          })
          if (installmentCurrent === 1) {
            committedItems.push({
              id: inserted.id,
              transaction_id: originTransactionId,
              origin_transaction_id: originTransactionId,
              table: 'contas_receber',
              type: 'income',
              description: txDescription,
              amount: amountTotal,
              category: normalizedItem.category ?? 'receita',
              category_display_name: normalizedItem.category_display_name ?? null,
              subcategory: normalizedItem.subcategory ?? null,
              subcategory_display_name: normalizedItem.subcategory_display_name ?? null,
              has_card: false,
              card_id: null,
              card_name: normalizedItem.counterparty_name ?? normalizedItem.card_name ?? null,
              billing_month: normalizedItem.billing_month ?? null,
              due_date: dueDate,
              installment_current: installmentCurrent,
              installments,
              purchase_date: null,
              entry_mode: entryMode,
              recurrence_frequency: recurrenceFrequency,
              recurrence_end_date: recurrenceEndDate,
            })
          }
          continue
        }

        const cardResolved = matchedCard
             ? resolveCardDueDate({ purchaseDate, closingDay: matchedCard.closing_day, dueDay: matchedCard.due_day })
           : { billing_month: normalizedItem.billing_month ?? null, data_vencimento: dueDate }
        const cpStatus = matchedCard ? 'pendente' : installmentCurrent === 1 ? 'pago' : 'pendente'
        const { data: inserted, error } = await args.supabase
          .from('contas_pagar')
          .insert({
            user_id: args.userId,
            organization_id: args.orgId,
            descricao: txDescription,
            valor: perInstallmentAmount,
            categoria: normalizedItem.category || 'outros',
            subcategoria: normalizedItem.subcategory || null,
            data_vencimento: cardResolved.data_vencimento,
            data_compra: purchaseDate,
            ...(cpStatus === 'pago' ? { data_pagamento: purchaseDate } : {}),
            status: cpStatus,
             fornecedor: normalizedItem.counterparty_name || txDescription,
            ...((item as any).observation ? { observacoes: String((item as any).observation).slice(0, 140) } : {}),
            classification_source: (normalizedItem as any).__classification_source ?? 'whatsapp',
            ...(matchedCard ? {
              credit_card_id: matchedCard.id,
              forma_pagamento: 'Cartão de Crédito',
              billing_month: cardResolved.billing_month,
            } : {}),
            origin_transaction_id: originTransactionId,
            ...((entryMode === 'installment' || entryMode === 'recurring' || entryMode === 'fixed') ? {
              parcela_atual: installmentCurrent,
              total_parcelas: installments,
              recurrence_group_id: recurrenceGroupId,
              recorrente: !matchedCard && (entryMode === 'recurring' || entryMode === 'fixed'),
              recurrence_frequency: matchedCard ? 'mensal' : recurrenceFrequency,
              recurrence_end_date: matchedCard ? null : recurrenceEndDate,
              auto_generated: installmentCurrent > 1 || entryMode === 'fixed',
            } : {}),
          })
          .select('id, origin_transaction_id, organization_id, user_id')
          .maybeSingle()

        if (error || !inserted?.id) {
          const message = error?.message || 'contas_pagar_insert_failed'
          console.error('[whatsappReview] contas_pagar insert failed', {
            itemId: item.item_id,
            installmentCurrent,
            installments,
            description: txDescription,
            error: message,
          })
          throw new Error(message)
        }

        if (
          inserted.origin_transaction_id !== originTransactionId
          || inserted.organization_id !== args.orgId
          || inserted.user_id !== args.userId
        ) {
          console.error('[whatsappReview] contas_pagar origin link mismatch', {
            itemId: item.item_id,
            accountId: inserted.id,
            transactionId: originTransactionId,
            originTransactionId: inserted.origin_transaction_id,
            expectedOrgId: args.orgId,
            actualOrgId: inserted.organization_id,
            expectedUserId: args.userId,
            actualUserId: inserted.user_id,
          })
          throw new Error('origin_link_failed')
        }

        insertedIds.push(inserted.id)
        contasPagarIds.push(inserted.id)
        itemAccounts.push({
          account_id: inserted.id,
          table: 'contas_pagar',
          origin_transaction_id: originTransactionId,
          installment_current: installmentCurrent,
          due_date: cardResolved.data_vencimento,
           billing_month: cardResolved.billing_month ?? normalizedItem.billing_month ?? null,
          purchase_date: purchaseDate,
        })
        if (installmentCurrent === 1) {
          committedItems.push({
            id: inserted.id,
            transaction_id: originTransactionId,
            origin_transaction_id: originTransactionId,
            table: 'contas_pagar',
            type: 'expense',
            description: txDescription,
            amount: amountTotal,
            category: normalizedItem.category ?? 'outros',
            category_display_name: normalizedItem.category_display_name ?? null,
            subcategory: normalizedItem.subcategory ?? null,
            subcategory_display_name: normalizedItem.subcategory_display_name ?? null,
            has_card: !!matchedCard,
            card_id: matchedCard?.id ?? null,
            card_name: matchedCard?.name ?? normalizedItem.card_name ?? null,
            credit_limit: matchedCard?.credit_limit ?? null,
             billing_month: cardResolved.billing_month ?? normalizedItem.billing_month ?? null,
            due_date: cardResolved.data_vencimento,
            installment_current: installmentCurrent,
            installments,
            purchase_date: purchaseDate,
            entry_mode: entryMode,
            recurrence_frequency: matchedCard ? 'mensal' : recurrenceFrequency,
            recurrence_end_date: matchedCard ? null : recurrenceEndDate,
          })
        }
      }

      if (!originTransactionId || itemAccounts.length === 0) {
        console.error('[whatsappReview] transaction not confirmed for review item', {
          itemId: item.item_id,
          transactionId: originTransactionId,
          accountCount: itemAccounts.length,
        })
        throw new Error('transaction_not_confirmed')
      }

      itemResults.push({
        item_id: item.item_id,
        transaction_id: originTransactionId,
        transaction_type: item.type,
        transaction_amount: audit.amount,
        transaction_description: txDescription,
        transaction_source: audit.source,
        account_ids: itemAccounts.map((account) => account.account_id),
        accounts: itemAccounts,
        organization_id: args.orgId,
        user_id: args.userId,
      })
    }
  } catch (error) {
    const mappedError = mapCommitError(error)
    await rollbackReviewCommit({
      supabase: args.supabase,
      transactionIds,
      contasPagarIds,
      contasReceberIds,
      reason: mappedError.raw,
    })

    return {
      ok: false,
      reply: mappedError.reply,
      error: mappedError.raw,
      error_code: mappedError.errorCode,
    }
  }

  // Fix 43.12 — TODOS os itens eram duplicatas: nada inserido, devolvemos
  // só a mensagem de aviso com menu 1️⃣/2️⃣ pra o usuário decidir.
  if (committedItems.length === 0) {
    if (dedupHits.length > 0) {
      const dedupOnlyReply =
        `🤔 Recebi seu áudio mas *${dedupHits.length === 1 ? 'esse lançamento parece' : `os ${dedupHits.length} lançamentos parecem`} repetição* do que já registrei recentemente:`
        + formatBatchDedupSection(dedupHits).replace(/^\n\n⚠️ \*[^*]+\* \(parecem repetição\):\n/, '\n\n')
      return {
        ok: true,
        reply: dedupOnlyReply,
        replyPlain: dedupOnlyReply,
        insertedIds: [],
        insertedAccountIds: [],
        insertedTransactionIds: [],
        committedDiagnostics: [],
        itemResults: [],
        batchItems: [],
        dedup_skipped: dedupHits,
        lastEntry: null,
      } as any
    }
    return { ok: false, reply: getRandomError('db_error') }
  }

  const displayItems = committedItems.map((item) => ({
    description: String(item.description || 'Lançamento'),
    amount: Number(item.amount || 0),
    type: (item.type === 'income' ? 'income' : 'expense') as 'income' | 'expense',
    category: item.category_display_name ? String(item.category_display_name) : (item.category ? displayCategory(String(item.category)) : null),
    subcategory: item.subcategory_display_name ? String(item.subcategory_display_name) : (item.subcategory ? displayCategory(String(item.subcategory)) : null),
    has_card: !!item.has_card,
    card_name: item.card_name ? String(item.card_name) : null,
    billing_month: item.billing_month ? String(item.billing_month) : null,
    due_date: item.due_date ? String(item.due_date) : null,
    installment: Number(item.installments || 1) > 1 ? { current: Number(item.installment_current || 1), total: Number(item.installments || 1) } : null,
  }))
  const hasAnyCard = committedItems.some((item) => !!item.has_card)
  const replyBase = formatBatchConfirmation(displayItems, { cardName: null, billingMonth: null })
  // Fix 43.12 — apêndice de "N pulados" se houver duplicatas detectadas.
  const dedupSection = formatBatchDedupSection(dedupHits)
  // Itens em "Outros"/sem categoria → bloco fixo "Categorize manualmente" e
  // suprime o convite "muda a categoria…" (criar subcategoria livre por chat
  // estraga a curadoria — fluxo correto é a tela de transações).
  const itemsNeedingCuration = displayItems.filter((it) => {
    const cat = (it.category ?? '').toString().trim().toLowerCase()
    return !cat || cat === 'outros' || cat === 'outras'
  })
  let reply: string
  if (dedupSection) {
    reply = replyBase + dedupSection
  } else if (itemsNeedingCuration.length > 0) {
    const n = itemsNeedingCuration.length
    const word = n === 1 ? 'lançamento ficou' : 'lançamentos ficaram'
    reply = replyBase + [
      '',
      '',
      '━━━━━━━━━━━━━━━',
      `⚠️ *Categorize manualmente* — ${n} ${word} em *Outros*.`,
      'Pra não bagunçar seus relatórios, ajuste pelo app:',
      '👉 *app-axia.com.br/transacoes*',
    ].join('\n')
  } else {
    reply = replyBase + conversationalActionsHint('batch', { hasCard: hasAnyCard })
  }
  const lastItem = committedItems[committedItems.length - 1]
  const lastPurchaseDate = lastItem.table === 'contas_pagar' ? String(lastItem.purchase_date ?? lastItem.due_date ?? today) : null

  console.info('[whatsappReview] review batch committed successfully', {
    draftId: args.draft.draft_id,
    batchSize: committedItems.length,
    transactionCount: transactionIds.length,
    contasPagarCount: contasPagarIds.length,
    contasReceberCount: contasReceberIds.length,
    dedup_skipped: dedupHits.length,
    forced_duplicates: !!args.forceDuplicates,
  })

  return {
    ok: true,
    reply,
    replyPlain: replyBase,
    insertedIds,
    insertedAccountIds: insertedIds,
    insertedTransactionIds: transactionIds,
    committedDiagnostics: itemResults,
    itemResults,
    batchItems: committedItems,
    dedup_skipped: dedupHits,
    lastEntry: {
      id: String(lastItem.id),
      table: (lastItem.table === 'contas_receber' ? 'contas_receber' : 'contas_pagar') as 'contas_pagar' | 'contas_receber',
      snapshot: {
        descricao: lastItem.description,
        valor: lastItem.amount,
        categoria: lastItem.category,
        subcategoria: lastItem.subcategory,
        credit_card_id: lastItem.card_id ?? null,
        credit_card_name: lastItem.card_name ?? null,
        billing_month: lastItem.billing_month ?? null,
        data_compra: lastPurchaseDate,
        data_vencimento: lastItem.due_date ?? null,
        user_id: args.userId,
        created_at: new Date().toISOString(),
        batch_size: committedItems.length,
        batch_items: committedItems,
      },
    },
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Caminho C — commit de cancelamento em lote via Magic Link.
// Cada item carrega persisted_id + persisted_table referenciando registros
// existentes em contas_pagar/contas_receber. Aqui aplicamos UPDATE
// status='cancelado' com verificação de affected_rows + audit log.
// ───────────────────────────────────────────────────────────────────────────
export async function commitReviewBatchDraftCancel(args: {
  supabase: any
  draft: ReviewBatchDraft
  orgId: string
  userId: string
  phone: string
}) {
  const cancelledItems: Array<{
    id: string
    table: 'contas_pagar' | 'contas_receber'
    description: string
    amount: number
    type: 'expense' | 'income'
    already_cancelled?: boolean
  }> = []

  for (const item of args.draft.items) {
    const id = (item as any).persisted_id ? String((item as any).persisted_id) : null
    const table = (item as any).persisted_table as 'contas_pagar' | 'contas_receber' | null
    if (!id || (table !== 'contas_pagar' && table !== 'contas_receber')) continue

    try {
      const { data: row } = await args.supabase
        .from(table)
        .select('id, descricao, valor, status, origin_transaction_id')
        .eq('id', id)
        .eq('organization_id', args.orgId)
        .maybeSingle()
      if (!row) continue
      if (row.status === 'cancelado') {
        const archive = await archiveLinkedTransactionAfterReviewCancel({
          supabase: args.supabase,
          orgId: args.orgId,
          userId: args.userId,
          originTransactionId: row.origin_transaction_id,
          sourceTable: table,
          sourceId: id,
          reason: 'whatsapp_complex_cancel_already_cancelled',
        })
        if (!archive.ok) {
          console.error('[whatsappReview.cancel] archive linked transaction failed', { id, table, error: archive.error })
          continue
        }
        cancelledItems.push({
          id: row.id,
          table,
          description: row.descricao || '(sem descrição)',
          amount: Number(row.valor || 0),
          type: table === 'contas_receber' ? 'income' : 'expense',
          already_cancelled: true,
        })
        continue
      }
      const { data: updated, error: updErr } = await args.supabase
        .from(table)
        .update({ status: 'cancelado' })
        .eq('id', id)
        .eq('organization_id', args.orgId)
        .neq('status', 'cancelado')
        .select('id')
      if (updErr) {
        console.error('[whatsappReview.cancel] update failed', { id, table, error: updErr.message })
        continue
      }
      if (!updated || updated.length === 0) continue

      const archive = await archiveLinkedTransactionAfterReviewCancel({
        supabase: args.supabase,
        orgId: args.orgId,
        userId: args.userId,
        originTransactionId: row.origin_transaction_id,
        sourceTable: table,
        sourceId: id,
        reason: 'whatsapp_complex_cancel_via_link',
      })
      if (!archive.ok) {
        console.error('[whatsappReview.cancel] archive linked transaction failed', { id, table, error: archive.error })
        continue
      }

      try {
        await args.supabase.from('deletion_audit_log').insert({
          organization_id: args.orgId,
          user_id: args.userId,
          table_name: table,
          record_id: id,
          record_data: row,
          reason: 'whatsapp_complex_cancel_via_link',
        })
      } catch (_e) { /* non-fatal */ }

      cancelledItems.push({
        id: row.id,
        table,
        description: row.descricao || '(sem descrição)',
        amount: Number(row.valor || 0),
        type: table === 'contas_receber' ? 'income' : 'expense',
      })
    } catch (e) {
      console.error('[whatsappReview.cancel] item failed', {
        id, table, error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  const newlyCancelled = cancelledItems.filter((c) => !c.already_cancelled)
  console.info('[whatsappReview.cancel] commit done', {
    draftId: args.draft.draft_id,
    requested: args.draft.items.length,
    cancelled: newlyCancelled.length,
    already_cancelled: cancelledItems.length - newlyCancelled.length,
  })

  if (cancelledItems.length === 0) {
    return {
      ok: false as const,
      reply: 'Não consegui cancelar nenhum dos lançamentos selecionados — talvez já tenham sido removidos. Dá uma conferida em Transações.',
      error: 'no_rows_cancelled',
      error_code: 'commit_failed' as const,
    }
  }

  const lines = cancelledItems.map((c) => {
    const valor = c.amount.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    const prefix = c.already_cancelled ? '✅' : '🗑️'
    return `${prefix} ${c.description} — R$ ${valor}`
  }).join('\n')

  const reply = [
    `🗑️ *${newlyCancelled.length} lançamento${newlyCancelled.length === 1 ? '' : 's'} cancelado${newlyCancelled.length === 1 ? '' : 's'}*`,
    '',
    lines,
    '',
    '_Tudo certo. Se quiser desfazer, me avisa._',
  ].join('\n')

  return {
    ok: true as const,
    reply,
    cancelledCount: newlyCancelled.length,
    cancelledItems,
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Caminho C — Recategorização complexa via Magic Link.
// Cada item já foi resolvido pelo executor (proposed_category + slug normalizado
// pelo fuzzy matcher). Aqui aplicamos UPDATE em categoria/subcategoria com
// verificação de affected_rows + audit log + aprendizado de regras.
// ───────────────────────────────────────────────────────────────────────────
export async function commitReviewBatchDraftRecategorize(args: {
  supabase: any
  draft: ReviewBatchDraft
  orgId: string
  userId: string
  phone: string
}) {
  const { extractKeyword } = await import('./extractKeyword.ts')
  const { normalizeSubcategoria } = await import('./correctionHistory.ts')
  const orgCategories = await getOrgCategories(args.supabase, args.orgId)

  const updatedItems: Array<{
    id: string
    table: 'contas_pagar' | 'contas_receber'
    description: string
    amount: number
    type: 'expense' | 'income'
    previous_category: string | null
    previous_subcategory: string | null
    new_category: string
    new_category_display: string
    new_subcategory: string | null
    skipped?: 'no_change' | 'no_match'
  }> = []

  for (const item of args.draft.items) {
    const id = item.persisted_id ? String(item.persisted_id) : null
    const table = item.persisted_table as 'contas_pagar' | 'contas_receber' | null
    const proposedCategoryRaw = item.proposed_category ? String(item.proposed_category).trim() : null
    if (!id || (table !== 'contas_pagar' && table !== 'contas_receber') || !proposedCategoryRaw) continue

    try {
      const { data: row } = await args.supabase
        .from(table)
        .select('id, descricao, valor, status, categoria, subcategoria, fornecedor, user_id')
        .eq('id', id)
        .eq('organization_id', args.orgId)
        .maybeSingle()
      if (!row) continue

      // Normaliza pra slug do org (proposed_category pode vir como nome amigável)
      const tipo = item.type === 'income' ? 'income' : 'expense'
      const normalized = normalizeToOrgSlug(proposedCategoryRaw, item.proposed_subcategory ?? null, orgCategories, tipo)
      const targetCategorySlug = normalized.categoria
        || (typeof proposedCategoryRaw === 'string' ? proposedCategoryRaw.toLowerCase() : null)
      const targetSubcategorySlug = normalized.subcategoria ?? (item.proposed_subcategory || null)
      const targetCategoryDisplay = normalized.categoryDisplayName || displayCategory(targetCategorySlug)

      if (!targetCategorySlug) {
        updatedItems.push({
          id: row.id,
          table,
          description: row.descricao || '(sem descrição)',
          amount: Number(row.valor || 0),
          type: tipo,
          previous_category: row.categoria,
          previous_subcategory: row.subcategoria,
          new_category: proposedCategoryRaw,
          new_category_display: proposedCategoryRaw,
          new_subcategory: targetSubcategorySlug,
          skipped: 'no_match',
        })
        continue
      }

      // Se já está com a mesma categoria+subcategoria, marca como no-change
      if (
        String(row.categoria || '') === String(targetCategorySlug) &&
        String(row.subcategoria || '') === String(targetSubcategorySlug || '')
      ) {
        updatedItems.push({
          id: row.id,
          table,
          description: row.descricao || '(sem descrição)',
          amount: Number(row.valor || 0),
          type: tipo,
          previous_category: row.categoria,
          previous_subcategory: row.subcategoria,
          new_category: targetCategorySlug,
          new_category_display: targetCategoryDisplay,
          new_subcategory: targetSubcategorySlug,
          skipped: 'no_change',
        })
        continue
      }

      const { data: updated, error: updErr } = await args.supabase
        .from(table)
        .update({
          categoria: targetCategorySlug,
          subcategoria: targetSubcategorySlug,
          classification_source: 'whatsapp_magic_link',
        })
        .eq('id', id)
        .eq('organization_id', args.orgId)
        .select('id')
      if (updErr) {
        console.error('[whatsappReview.recategorize] update failed', { id, table, error: updErr.message })
        continue
      }
      if (!updated || updated.length === 0) continue

      // Audit log
      try {
        await args.supabase.from('deletion_audit_log').insert({
          organization_id: args.orgId,
          user_id: args.userId,
          table_name: table,
          record_id: id,
          record_data: {
            previous_categoria: row.categoria,
            previous_subcategoria: row.subcategoria,
            new_categoria: targetCategorySlug,
            new_subcategoria: targetSubcategorySlug,
            descricao: row.descricao,
            valor: row.valor,
          },
          reason: 'whatsapp_complex_recategorize_via_link',
        })
      } catch (_e) { /* non-fatal */ }

      // Aprende regra silenciosa (mesmo padrão do execute multi_recat)
      try {
        const keyword = extractKeyword(row.fornecedor, row.descricao)
        if (keyword) {
          const tipoRule = table === 'contas_receber' ? 'receber' : 'pagar'
          const { data: existing } = await args.supabase
            .from('classification_rules')
            .select('id, correction_count')
            .eq('organization_id', args.orgId)
            .eq('keyword', keyword)
            .eq('tipo', tipoRule)
            .maybeSingle()
          if (existing) {
            await args.supabase.from('classification_rules').update({
              categoria: targetCategorySlug,
              subcategoria: normalizeSubcategoria(targetSubcategorySlug),
              tipo_aprendido: tipoRule,
              correction_count: ((existing as any).correction_count || 0) + 1,
              last_corrected_at: new Date().toISOString(),
              source: 'manual',
            }).eq('id', (existing as any).id)
          } else {
            await args.supabase.from('classification_rules').insert({
              keyword,
              organization_id: args.orgId,
              user_id: row.user_id || args.userId,
              categoria: targetCategorySlug,
              subcategoria: normalizeSubcategoria(targetSubcategorySlug),
              tipo: tipoRule,
              tipo_aprendido: tipoRule,
              correction_count: 1,
              last_corrected_at: new Date().toISOString(),
              source: 'manual',
            })
          }
        }
      } catch (e) {
        console.warn('[whatsappReview.recategorize] learn failed:', (e as Error).message)
      }

      updatedItems.push({
        id: row.id,
        table,
        description: row.descricao || '(sem descrição)',
        amount: Number(row.valor || 0),
        type: tipo,
        previous_category: row.categoria,
        previous_subcategory: row.subcategoria,
        new_category: targetCategorySlug,
        new_category_display: targetCategoryDisplay,
        new_subcategory: targetSubcategorySlug,
      })
    } catch (e) {
      console.error('[whatsappReview.recategorize] item failed', {
        id, table, error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  const effectivelyUpdated = updatedItems.filter((u) => !u.skipped)
  console.info('[whatsappReview.recategorize] commit done', {
    draftId: args.draft.draft_id,
    requested: args.draft.items.length,
    updated: effectivelyUpdated.length,
    no_change: updatedItems.filter((u) => u.skipped === 'no_change').length,
    no_match: updatedItems.filter((u) => u.skipped === 'no_match').length,
  })

  if (updatedItems.length === 0) {
    return {
      ok: false as const,
      reply: 'Não consegui aplicar nenhuma das mudanças de categoria — talvez os lançamentos tenham sido removidos. Dá uma conferida em Transações.',
      error: 'no_rows_updated',
      error_code: 'commit_failed' as const,
    }
  }

  // Agrupa por nova categoria pra resumo conciso
  const byCategory = new Map<string, { display: string; count: number; total: number }>()
  for (const u of effectivelyUpdated) {
    const key = u.new_category
    const cur = byCategory.get(key) ?? { display: u.new_category_display, count: 0, total: 0 }
    cur.count += 1
    cur.total += u.amount
    byCategory.set(key, cur)
  }

  const summaryLines = Array.from(byCategory.values()).map((g) => {
    const valor = g.total.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    return `→ *${g.display}*: ${g.count} ${g.count === 1 ? 'lançamento' : 'lançamentos'} (R$ ${valor})`
  }).join('\n')

  const reply = [
    `🔧 *${effectivelyUpdated.length} ${effectivelyUpdated.length === 1 ? 'lançamento recategorizado' : 'lançamentos recategorizados'}*`,
    '',
    summaryLines,
    '',
    '_Aprendi essas regras pra próxima vez._',
  ].filter(Boolean).join('\n')

  return {
    ok: true as const,
    reply,
    updatedCount: effectivelyUpdated.length,
    updatedItems,
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Magic Link de settle — ajusta baixa (pago/recebido) e/ou data de vencimento/
// pagamento de lançamentos existentes. Escopo de série: one, future, all.
// ───────────────────────────────────────────────────────────────────────────
export async function commitReviewBatchDraftSettle(args: {
  supabase: any
  draft: ReviewBatchDraft
  orgId: string
  userId: string
  phone: string
}) {
  const settledItems: Array<{
    id: string
    table: 'contas_pagar' | 'contas_receber'
    description: string
    amount: number
    type: 'expense' | 'income'
    status_before: string | null
    status_after: string | null
    date_changed: boolean
  }> = []

  const paymentDateColumn = (table: 'contas_pagar' | 'contas_receber') =>
    table === 'contas_pagar' ? 'data_pagamento' : 'data_recebimento'

  const baseSelect = (table: 'contas_pagar' | 'contas_receber') => {
    const payCol = paymentDateColumn(table)
    return `id, descricao, valor, status, data_vencimento, ${payCol}, data_compra, credit_card_id, recurrence_group_id, parcela_atual, total_parcelas, billing_month`
  }

  for (const item of args.draft.items) {
    const id = item.persisted_id ? String(item.persisted_id) : null
    const table = item.persisted_table as 'contas_pagar' | 'contas_receber' | null
    if (!id || (table !== 'contas_pagar' && table !== 'contas_receber')) continue

    const scope = (() => {
      const s = String((item as any).scope || 'one')
      return s === 'all' || s === 'future' ? s : 'one'
    })() as 'one' | 'future' | 'all'

    const paidStatus = table === 'contas_pagar' ? 'pago' : 'recebido'
    const requestedStatus = String((item as any).status || '').trim()
    const targetStatus = requestedStatus === paidStatus || requestedStatus === 'pendente'
      ? requestedStatus
      : null
    const targetPaymentDate = (item as any).data_pagamento ? String((item as any).data_pagamento) : null
    const targetDueDate = (item as any).data_vencimento ? String((item as any).data_vencimento) : null
    const targetPurchaseDate = (item as any).purchase_date ? String((item as any).purchase_date) : null
    const payDateCol = paymentDateColumn(table)

    try {
      const { data: row } = await args.supabase
        .from(table)
        .select(baseSelect(table))
        .eq('id', id)
        .eq('organization_id', args.orgId)
        .maybeSingle()
      if (!row) continue

      let cardDetails: { closing_day: number | null; due_day: number | null } | null = null
      if (row.credit_card_id) {
        const { data: card } = await args.supabase
          .from('credit_cards')
          .select('closing_day, due_day')
          .eq('id', row.credit_card_id)
          .eq('organization_id', args.orgId)
          .maybeSingle()
        if (card) {
          cardDetails = { closing_day: card.closing_day, due_day: card.due_day }
        }
      }

      const paidStatuses = table === 'contas_pagar' ? ['pago'] : ['recebido']
      const groupId = row.recurrence_group_id ? String(row.recurrence_group_id) : null
      let seriesRows: Array<Record<string, any>> = [row]

      if (groupId && scope !== 'one') {
        let q = args.supabase
          .from(table)
          .select(baseSelect(table))
          .eq('organization_id', args.orgId)
          .eq('recurrence_group_id', groupId)
          .order('parcela_atual', { ascending: true })
        if (scope === 'future') q = q.gte('parcela_atual', Number(row.parcela_atual || 1))
        const { data: rows } = await q
        if (Array.isArray(rows) && rows.length > 0) {
          seriesRows = rows.filter((r: any) => String(r.status || '') !== 'cancelado')
        }
      }

      for (const target of seriesRows) {
        const patch: Record<string, unknown> = {}
        let statusAfter: string | null = String(target.status || '')
        const baseParcela = Number(row.parcela_atual || 1)

        // Status de baixa
        if (targetStatus && targetStatus !== String(target.status || '')) {
          patch.status = targetStatus
          statusAfter = targetStatus
        }

        // Data de pagamento/recebimento
        if (targetStatus === paidStatus && !targetPaymentDate) {
          patch[payDateCol] = todayBRT()
        } else if (targetPaymentDate) {
          patch[payDateCol] = targetPaymentDate
        }
        if (targetStatus === 'pendente') {
          patch[payDateCol] = null
        }

        // Data de vencimento (com deslocamento de série)
        if (targetDueDate) {
          const offset = Number(target.parcela_atual ?? baseParcela) - baseParcela
          const shifted = offset === 0 ? targetDueDate : addMonthsToIso(targetDueDate, offset)
          if (shifted !== String(target.data_vencimento || '')) patch.data_vencimento = shifted
        }

        // Data de compra (cartão) — recalcula fatura e vencimento
        if (targetPurchaseDate && targetPurchaseDate !== String(target.data_compra || '')) {
          patch.data_compra = targetPurchaseDate
          if (cardDetails?.closing_day != null && cardDetails?.due_day != null) {
            const recalc = resolveCardDueDate({
              purchaseDate: targetPurchaseDate,
              closingDay: Number(cardDetails.closing_day),
              dueDay: Number(cardDetails.due_day),
            })
            if (recalc.billing_month) patch.billing_month = recalc.billing_month
            if (recalc.data_vencimento) patch.data_vencimento = recalc.data_vencimento
          }
        }

        if (Object.keys(patch).length === 0) continue

        // Parcelas já pagas/recebidas não voltam a pendente via escopo de série;
        // em caso de conflito, mantém o status atual.
        if (paidStatuses.includes(String(target.status || '')) && patch.status === 'pendente') {
          delete patch.status
        }

        const { data: upd, error: updErr } = await args.supabase
          .from(table)
          .update(patch)
          .eq('id', String(target.id))
          .eq('organization_id', args.orgId)
          .select('id')
        if (updErr || !upd || upd.length === 0) {
          console.error('[whatsappReview.settle] update failed', { id: target.id, table, error: updErr?.message || 'no_rows' })
          continue
        }

        try {
          await args.supabase.from('deletion_audit_log').insert({
            organization_id: args.orgId,
            user_id: args.userId,
            table_name: table,
            record_id: String(target.id),
            record_data: { before: target, patch, scope, series_group: groupId, source: 'whatsapp_settle_link' },
            reason: 'whatsapp_settle_via_link',
          })
        } catch (_e) { /* non-fatal */ }

        settledItems.push({
          id: target.id,
          table,
          description: target.descricao || '(sem descrição)',
          amount: Number(target.valor || 0),
          type: table === 'contas_receber' ? 'income' : 'expense',
          status_before: target.status,
          status_after: statusAfter,
          date_changed: !!patch.data_vencimento || !!patch[payDateCol] || !!patch.data_compra,
        })
      }
    } catch (e) {
      console.error('[whatsappReview.settle] item failed', {
        id, table, error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  console.info('[whatsappReview.settle] commit done', {
    draftId: args.draft.draft_id,
    requested: args.draft.items.length,
    settled: settledItems.length,
  })

  if (settledItems.length === 0) {
    return {
      ok: false as const,
      reply: 'Não consegui aplicar o ajuste — talvez o lançamento tenha sido removido. Dá uma conferida em Transações.',
      error: 'no_rows_settled',
      error_code: 'commit_failed' as const,
    }
  }

  const statusChanged = settledItems.filter((s) => s.status_before !== s.status_after)
  const dateChanged = settledItems.filter((s) => s.date_changed)

  const parts = ['✅ *Ajuste confirmado*']
  if (statusChanged.length > 0) {
    parts.push(`${statusChanged.length === 1 ? '1 lançamento' : `${statusChanged.length} lançamentos`} com baixa atualizada`)
  }
  if (dateChanged.length > 0) {
    parts.push(`${dateChanged.length === 1 ? '1 lançamento' : `${dateChanged.length} lançamentos`} com data ajustada`)
  }
  if (statusChanged.length === 0 && dateChanged.length === 0) {
    parts.push('Nenhuma alteração foi necessária — o lançamento já estava como você pediu.')
  }

  return {
    ok: true as const,
    reply: parts.join('\n'),
    settledCount: settledItems.length,
    settledItems,
  }
}

export type ReviewEntryKind = 'unico' | 'parcelado' | 'recorrente'

/**
 * Transição de tipo do lançamento (Único ↔ Parcelado ↔ Recorrente) na tela do Magic Link.
 *
 * Regras: parcelas já pagas/recebidas nunca são tocadas; futuras PENDENTES do grupo são
 * apagadas antes de rematerializar; a âncora recebe o patch declarativo do novo tipo.
 * Paridade obrigatória contas_pagar ↔ contas_receber.
 */
async function applyReviewKindTransition(args: {
  supabase: any
  table: 'contas_pagar' | 'contas_receber'
  anchorId: string
  orgId: string
  userId: string
  kind: ReviewEntryKind
  installmentsTotal: number
  frequency: string
  recurrenceEndDate: string | null
  /** Patch já resolvido de descrição/categoria vindo da tela. */
  commonPatch: Record<string, unknown>
  /** Valor de UMA parcela (ou do lançamento único). */
  perAmount: number | null
  dueDate: string | null
}): Promise<{ affected: number }> {
  const { supabase, table, anchorId, orgId } = args
  const paidStatuses = table === 'contas_pagar' ? ['pago'] : ['recebido']

  const { data: anchor } = await supabase
    .from(table).select('*').eq('id', anchorId).eq('organization_id', orgId).maybeSingle()
  if (!anchor) return { affected: 0 }

  const groupId = anchor.recurrence_group_id ? String(anchor.recurrence_group_id) : crypto.randomUUID()

  // Apaga apenas as futuras PENDENTES do grupo (nunca as quitadas).
  if (anchor.recurrence_group_id) {
    const { data: siblings } = await supabase
      .from(table).select('id, status, parcela_atual')
      .eq('organization_id', orgId).eq('recurrence_group_id', groupId).neq('id', anchorId)
    const removable = (siblings || [])
      .filter((s: any) => !paidStatuses.includes(String(s.status || '')) && String(s.status || '') !== 'cancelado')
      .map((s: any) => String(s.id))
    if (removable.length > 0) {
      await supabase.from(table).delete().in('id', removable).eq('organization_id', orgId)
      for (const rid of removable) {
        try {
          await supabase.from('deletion_audit_log').insert({
            organization_id: orgId, user_id: args.userId, table_name: table, record_id: rid,
            record_data: { reason: 'kind_transition', new_kind: args.kind, series_group: groupId },
            reason: 'whatsapp_edit_registered_kind_transition',
          })
        } catch (_e) { /* non-fatal */ }
      }
    }
  }

  const total = args.kind === 'parcelado' ? Math.max(2, Math.min(120, Math.round(args.installmentsTotal || 2))) : 1
  const baseDate = args.dueDate || String(anchor.data_vencimento || '') || null
  const perAmount = args.perAmount && args.perAmount > 0 ? args.perAmount : Number(anchor.valor || 0)

  const anchorPatch: Record<string, unknown> = {
    ...args.commonPatch,
    recurrence_group_id: groupId,
    valor: perAmount,
    ...(baseDate ? { data_vencimento: baseDate } : {}),
    parcela_atual: 1,
    total_parcelas: total,
    recorrente: args.kind === 'recorrente',
    recurrence_frequency: args.kind === 'unico' ? null : (args.frequency || 'mensal'),
    recurrence_end_date: args.kind === 'unico' ? null : args.recurrenceEndDate,
  }

  const { data: upd } = await supabase
    .from(table).update(anchorPatch).eq('id', anchorId).eq('organization_id', orgId).select('id')
  let affected = Array.isArray(upd) ? upd.length : 0

  if (args.kind === 'parcelado' && baseDate) {
    const rows: Array<Record<string, unknown>> = []
    for (let i = 1; i < total; i++) {
      const clone: Record<string, unknown> = {
        user_id: anchor.user_id,
        organization_id: orgId,
        descricao: (anchorPatch.descricao as string) ?? anchor.descricao,
        valor: perAmount,
        categoria: (anchorPatch.categoria as string) ?? anchor.categoria,
        subcategoria: (anchorPatch.subcategoria as string | null) ?? anchor.subcategoria ?? null,
        data_vencimento: addMonthsToIso(baseDate, i),
        status: 'pendente',
        parcela_atual: i + 1,
        total_parcelas: total,
        recurrence_group_id: groupId,
        recorrente: false,
        recurrence_frequency: args.frequency || 'mensal',
        recurrence_end_date: args.recurrenceEndDate,
        classification_source: anchor.classification_source || 'whatsapp_magic_link',
        auto_generated: true,
      }
      if (table === 'contas_pagar') {
        // INVARIANTE: numa série de cartão a COMPRA é uma só (a da parcela 1).
        // Quem avança mês a mês é a fatura (data_vencimento/billing_month), nunca data_compra.
        clone.data_compra = String(anchor.data_compra || baseDate)
        clone.credit_card_id = anchor.credit_card_id ?? null
        clone.forma_pagamento = anchor.forma_pagamento ?? null
        clone.fornecedor = anchor.fornecedor ?? null
      } else {
        clone.cliente = anchor.cliente ?? null
      }
      rows.push(clone)
    }
    if (rows.length > 0) {
      const { data: ins } = await supabase.from(table).insert(rows).select('id')
      affected += Array.isArray(ins) ? ins.length : 0
    }
  }

  try {
    await supabase.from('deletion_audit_log').insert({
      organization_id: orgId, user_id: args.userId, table_name: table, record_id: anchorId,
      record_data: { before: anchor, patch: anchorPatch, kind: args.kind, series_group: groupId },
      reason: 'whatsapp_edit_registered_kind_transition',
    })
  } catch (_e) { /* non-fatal */ }

  return { affected }
}


/**
 * Commit do modo 'edit_registered'.
 *
 * Os itens JÁ estão gravados (lote grande auto-registrado). Aqui só aplicamos
 * o que o usuário ajustou na tela: descrição, valor, categoria/subcategoria,
 * data de vencimento — ou cancelamento do item. Nunca insere linha nova.
 */
export async function commitReviewBatchDraftEditRegistered(args: {
  supabase: any
  draft: ReviewBatchDraft
  orgId: string
  userId: string
  phone: string
}) {
  const orgCategories = await getOrgCategories(args.supabase, args.orgId)
  let updated = 0
  let cancelled = 0
  let skipped = 0
  const failures: Array<{ id: string; error: string }> = []

  for (const item of args.draft.items) {
    const id = item.persisted_id ? String(item.persisted_id) : null
    const table = item.persisted_table as 'contas_pagar' | 'contas_receber' | null
    if (!id || (table !== 'contas_pagar' && table !== 'contas_receber')) { skipped++; continue }

    const paidStatuses = table === 'contas_pagar' ? ['pago'] : ['recebido']
    const scope = (() => {
      const s = String((item as any).scope || 'one')
      return s === 'all' || s === 'future' ? s : 'one'
    })() as 'one' | 'future' | 'all'

    try {
      const { data: row } = await args.supabase
        .from(table)
        .select('id, descricao, valor, categoria, subcategoria, observacoes, data_vencimento, status, recurrence_group_id, parcela_atual, total_parcelas')
        .eq('id', id)
        .eq('organization_id', args.orgId)
        .maybeSingle()
      if (!row) { skipped++; continue }

      // ── Série: só existe escopo quando a linha pertence a um grupo de recorrência.
      const groupId = row.recurrence_group_id ? String(row.recurrence_group_id) : null
      const baseParcela = Number(row.parcela_atual || 1)
      let seriesRows: Array<Record<string, any>> = [row]
      if (groupId && scope !== 'one') {
        let q = args.supabase
          .from(table)
          .select('id, descricao, valor, categoria, subcategoria, data_vencimento, status, parcela_atual')
          .eq('organization_id', args.orgId)
          .eq('recurrence_group_id', groupId)
          .order('parcela_atual', { ascending: true })
        if (scope === 'future') q = q.gte('parcela_atual', baseParcela)
        const { data: rows } = await q
        if (Array.isArray(rows) && rows.length > 0) {
          // Parcelas já quitadas nunca são tocadas.
          seriesRows = rows.filter((r) => !paidStatuses.includes(String(r.status || '')))
        }
      }
      if (seriesRows.length === 0) { skipped++; continue }

      if ((item as any).status === 'cancelado' || (item as any).cancel_requested === true) {
        const targetIds = seriesRows.map((r) => String(r.id))
        const { data: canc, error: cancErr } = await args.supabase
          .from(table)
          .update({ status: 'cancelado' })
          .in('id', targetIds)
          .eq('organization_id', args.orgId)
          .select('id')
        if (cancErr || !canc || canc.length === 0) {
          failures.push({ id, error: cancErr?.message || 'cancel_no_rows' })
          continue
        }
        cancelled += canc.length
        continue
      }

      // Patch comum (descrição/categoria) — vale para todas as linhas do escopo.
      const commonPatch: Record<string, unknown> = {}

      const desc = typeof item.description === 'string' ? item.description.trim() : ''
      if (desc && desc !== String(row.descricao || '')) commonPatch.descricao = desc

      // Observação é editável na conferência (inclusive apagável).
      if ((item as any).observation !== undefined) {
        const obs = String((item as any).observation ?? '').trim().slice(0, 500)
        if (obs !== String(row.observacoes || '')) commonPatch.observacoes = obs || null
      }

      const rawCategory = item.category ? String(item.category).trim() : null
      if (rawCategory) {
        const tipo = item.type === 'income' ? 'income' : 'expense'
        const normalized = normalizeToOrgSlug(rawCategory, item.subcategory ?? null, orgCategories, tipo)
        const categorySlug = normalized.categoria || rawCategory.toLowerCase()
        const subcategorySlug = normalized.subcategoria ?? (item.subcategory || null)
        if (
          categorySlug !== String(row.categoria || '') ||
          String(subcategorySlug || '') !== String(row.subcategoria || '')
        ) {
          commonPatch.categoria = categorySlug
          commonPatch.subcategoria = subcategorySlug
          commonPatch.classification_source = 'whatsapp_magic_link'
        }
      }

      // Valor: em série o usuário edita o valor de UMA parcela.
      const totalParcelas = Math.max(1, Number(row.total_parcelas || 1))
      const rawPerInstallment = Number((item as any).installment_amount ?? NaN)
      const rawTotal = Number((item as any).amount_total ?? NaN)
      const newValor = Number.isFinite(rawPerInstallment) && rawPerInstallment > 0
        ? rawPerInstallment
        : (Number.isFinite(rawTotal) && rawTotal > 0
          ? (totalParcelas > 1 ? Number((rawTotal / totalParcelas).toFixed(2)) : rawTotal)
          : NaN)

      // Data: em série, deslocamos mês a mês a partir da parcela editada.
      const dueDate = (item as any).due_date ? String((item as any).due_date) : null
      const dateChanged = !!dueDate && dueDate !== String(row.data_vencimento || '')

      // ── Mudança de tipo (Único · Parcelado · Recorrente) tem precedência sobre escopo.
      const rawKind = String((item as any).entry_kind || '')
      const kindChanged = (item as any).kind_changed === true
        && (rawKind === 'unico' || rawKind === 'parcelado' || rawKind === 'recorrente')
      if (kindChanged) {
        const { affected: kindAffected } = await applyReviewKindTransition({
          supabase: args.supabase,
          table,
          anchorId: id,
          orgId: args.orgId,
          userId: args.userId,
          kind: rawKind as ReviewEntryKind,
          installmentsTotal: Number((item as any).installments_total || 2),
          frequency: String((item as any).recurrence_frequency || 'mensal'),
          recurrenceEndDate: (item as any).recurrence_end_date ? String((item as any).recurrence_end_date) : null,
          commonPatch,
          perAmount: Number.isFinite(newValor) && newValor > 0 ? newValor : null,
          dueDate,
        })
        if (kindAffected === 0) { skipped++; continue }
        updated += kindAffected
        continue
      }

      let affected = 0

      for (const target of seriesRows) {
        const patch: Record<string, unknown> = { ...commonPatch }

        if (Number.isFinite(newValor) && newValor > 0 && Math.abs(newValor - Number(target.valor || 0)) > 0.005) {
          patch.valor = newValor
        }

        if (dateChanged) {
          const offset = Number(target.parcela_atual ?? baseParcela) - baseParcela
          const shifted = offset === 0 ? dueDate! : addMonthsToIso(dueDate!, offset)
          if (shifted !== String(target.data_vencimento || '')) patch.data_vencimento = shifted
        }

        if (Object.keys(patch).length === 0) continue

        const { data: upd, error: updErr } = await args.supabase
          .from(table)
          .update(patch)
          .eq('id', String(target.id))
          .eq('organization_id', args.orgId)
          .select('id')
        if (updErr || !upd || upd.length === 0) {
          failures.push({ id: String(target.id), error: updErr?.message || 'update_no_rows' })
          continue
        }
        affected++

        try {
          await args.supabase.from('deletion_audit_log').insert({
            organization_id: args.orgId,
            user_id: args.userId,
            table_name: table,
            record_id: String(target.id),
            record_data: { before: target, patch, scope, series_group: groupId },
            reason: 'whatsapp_edit_registered_via_link',
          })
        } catch (_e) { /* non-fatal */ }
      }

      if (affected === 0) { skipped++; continue }
      updated += affected
    } catch (e) {
      failures.push({ id: id || '(sem id)', error: e instanceof Error ? e.message : String(e) })
    }
  }


  console.info('[whatsappReview.edit_registered] commit done', {
    draftId: args.draft.draft_id,
    requested: args.draft.items.length,
    updated, cancelled, skipped, failed: failures.length,
  })

  const parts: string[] = ['✅ *Conferência concluída*']
  if (updated > 0) parts.push(`✏️ ${updated} ${updated === 1 ? 'lançamento ajustado' : 'lançamentos ajustados'}`)
  if (cancelled > 0) parts.push(`🗑️ ${cancelled} ${cancelled === 1 ? 'lançamento cancelado' : 'lançamentos cancelados'}`)
  if (updated === 0 && cancelled === 0) parts.push('Nada mudou — seus lançamentos seguem como estavam.')
  if (failures.length > 0) parts.push(`_⚠️ ${failures.length} ite${failures.length === 1 ? 'm' : 'ns'} não consegui atualizar._`)

  return {
    ok: failures.length === 0 || updated + cancelled > 0,
    reply: parts.join('\n'),
    mode: 'edit_registered' as const,
    updated,
    cancelled,
    skipped,
    failures,
  }
}
