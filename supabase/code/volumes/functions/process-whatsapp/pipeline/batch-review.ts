import { currentRenderCurrency } from './render.ts'
import type {
  BatchDraft,
  BatchDraftField,
  BatchDraftItem,
  BatchDraftSource,
  BatchDraftStatus,
} from '../contracts/batch-draft.ts'
import { buildBatchDraft } from '../contracts/batch-draft.ts'
import { formatClassificationLabel } from '../../_shared/messages.ts'

function formatBRL(value: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: currentRenderCurrency(), minimumFractionDigits: 2 }).format(Number(value || 0)).replace(/\u00a0/g, ' ')
}

function formatShortDate(date: string | null | undefined): string {
  if (!date) return '—'
  const [_, m, d] = date.split('T')[0].split('-')
  return `${d}/${m}`
}

function formatBillingMonth(billingMonth: string | null | undefined): string {
  if (!billingMonth) return '—'
  const [year, month] = billingMonth.split('-')
  const labels = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
  return `${labels[Number(month) - 1]}/${year}`
}

export function coerceBatchDraft(raw: any): BatchDraft | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items) || !raw.source) return null
  return buildBatchDraft({
    draft_id: raw.draft_id,
    source: raw.source as BatchDraftSource,
    status: raw.status as BatchDraftStatus,
    selected_item_id: raw.selected_item_id ?? null,
    selected_field: raw.selected_field ?? null,
    review_reason: raw.review_reason ?? null,
    review_risk_flags: Array.isArray(raw.review_risk_flags) ? raw.review_risk_flags : [],
    review_expires_at: raw.review_expires_at ?? null,
    created_at: raw.created_at,
    items: raw.items as BatchDraftItem[],
  })
}

export function updateBatchDraftSelection(
  draft: BatchDraft,
  patch: {
    status?: BatchDraftStatus
    selected_item_id?: string | null
    selected_field?: BatchDraftField | null
  },
): BatchDraft {
  return buildBatchDraft({
    draft_id: draft.draft_id,
    source: draft.source,
    created_at: draft.created_at,
    items: draft.items,
    status: patch.status ?? draft.status,
    selected_item_id: patch.selected_item_id ?? draft.selected_item_id ?? null,
    selected_field: patch.selected_field ?? draft.selected_field ?? null,
    review_reason: draft.review_reason ?? null,
    review_risk_flags: draft.review_risk_flags ?? [],
    review_expires_at: draft.review_expires_at ?? null,
  })
}

export function applyBatchDraftFieldUpdate(
  draft: BatchDraft,
  itemId: string,
  field: BatchDraftField,
  rawValue: string,
): BatchDraft {
  const items: BatchDraftItem[] = draft.items.map((item) => {
    if (item.item_id !== itemId) return item

    if (field === 'amount_total') {
      const amount = Number(rawValue.replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.'))
      const installments = item.installments || 1
      return {
        ...item,
        amount_total: amount,
        amount_per_installment: installments > 1 ? Number((amount / installments).toFixed(2)) : amount,
      }
    }

    if (field === 'installments') {
      const installments = Math.max(1, Number(rawValue.replace(/\D/g, '')) || 1)
      return {
        ...item,
        installments,
        entry_mode: installments > 1 ? 'installment' : (item.entry_mode === 'installment' ? 'single' : item.entry_mode),
        installment_current: 1,
        amount_per_installment: installments > 1 ? Number((item.amount_total / installments).toFixed(2)) : item.amount_total,
      }
    }

    if (field === 'counterparty_name') return { ...item, counterparty_name: rawValue.trim() || null }
    if (field === 'entry_mode') return { ...item, entry_mode: rawValue.trim() as BatchDraftItem['entry_mode'] }
    if (field === 'payment_context') return { ...item, payment_context: rawValue.trim() as BatchDraftItem['payment_context'] }
    if (field === 'card_name') return { ...item, card_name: rawValue.trim() || null }
    if (field === 'due_date') return { ...item, due_date: rawValue.trim() }
    if (field === 'category') return { ...item, category: rawValue.trim() || null }
    if (field === 'subcategory') return { ...item, subcategory: rawValue.trim() || null }
    if (field === 'description') return { ...item, description: rawValue.trim() || item.description }
    if (field === 'type') {
      const nextType: BatchDraftItem['type'] = /receita|income|entrada/i.test(rawValue) ? 'income' : 'expense'
      return { ...item, type: nextType, card_name: nextType === 'income' ? null : item.card_name }
    }

    return item
  })

  return buildBatchDraft({
    draft_id: draft.draft_id,
    source: draft.source,
    created_at: draft.created_at,
    items,
    status: 'awaiting_confirmation',
    review_reason: draft.review_reason ?? null,
    review_risk_flags: draft.review_risk_flags ?? [],
    review_expires_at: draft.review_expires_at ?? null,
  })
}

/**
 * Erro estruturado lançado quando alguém tenta renderizar um draft vazio.
 * Defesa em profundidade — nenhum caller deveria chegar aqui com 0 itens, mas
 * se chegar (bug de upstream em applyBatchDraftFieldUpdate, canonical-router,
 * etc.) preferimos lançar e deixar o orchestrator render fallback amigável
 * a renderizar o template fantasma "Confere comigo (0 lançamentos)".
 */
export class EmptyBatchDraftError extends Error {
  constructor(public readonly draft: BatchDraft) {
    super('renderBatchDraftPreview called with 0 items — upstream bug suspected')
    this.name = 'EmptyBatchDraftError'
  }
}

export function renderBatchDraftPreview(draft: BatchDraft): string {
  const ITEM_SEPARATOR = '\n\n━━━━━━━━━━━━━━━\n\n'

  // Fix 46.1 — Guard "0 itens nunca vira preview": se chegou aqui com lista
  // vazia, é bug de upstream (provavelmente edição que zerou items). Logamos
  // e lançamos pra orchestrator capturar e cair em fallback de single.
  if (!draft.items || draft.items.length === 0) {
    console.error('[render_batch_preview_empty_guard]', JSON.stringify({
      draft_id: draft.draft_id,
      source: draft.source,
      summary_count: draft.summary?.count ?? null,
      review_reason: draft.review_reason ?? null,
      review_risk_flags: draft.review_risk_flags ?? [],
    }))
    throw new EmptyBatchDraftError(draft)
  }

  const launchLabel = draft.summary.count === 1 ? 'lançamento' : 'lançamentos'
  // Confidence-first: header HONESTO. Esses itens AINDA NÃO foram salvos —
  // estamos pedindo conferência justamente porque algo precisa de validação.
  const header = `📋 *Confere comigo antes de salvar* (${draft.summary.count} ${launchLabel})`

  const body = draft.items.map((item, index) => {
    const itemLabel = item.type === 'income' ? 'Receita' : 'Despesa'
    const lines = [
      `${index + 1}️⃣ *${itemLabel}*${item.card_name ? ` · *${item.card_name}*` : ''}`,
      `💰 *${formatBRL(item.amount_total)}*`,
    ]
    if (item.installments > 1) lines.push(`📦 *${item.installments}x de ${formatBRL(item.amount_per_installment ?? item.amount_total / item.installments)}*`)
    if (item.installments > 1) lines.push(`_(assumi ${formatBRL(item.amount_total)} como valor total)_`)
    if (item.card_name && item.billing_month) lines.push(`💳 *${item.card_name}* · fatura ${formatBillingMonth(item.billing_month)}`)
    else if (item.billing_month) lines.push(`💳 Fatura · *${formatBillingMonth(item.billing_month)}*`)
    if (item.due_date) lines.push(`📅 Vencimento: *${formatShortDate(item.due_date)}*`)
    if (item.installments > 1) lines.push(`📦 Parcela atual: *${String(item.installment_current).padStart(2, '0')} de ${String(item.installments).padStart(2, '0')}*`)
    if (item.category) {
      const classification = formatClassificationLabel(item.category, item.subcategory ?? null)
        .split(' › ')
        .map((segment) => `*${segment}*`)
        .join(' › ')
      lines.push(`🏷️ ${classification}`)
    }
    if (item.assumptions?.length) lines.push(...item.assumptions.map((assumption) => `ℹ️ ${assumption}`))
    if (item.description) lines.push(`📝 ${item.description}`)
    return lines.join('\n')
  }).join(ITEM_SEPARATOR)

  return [
    header,
    '',
    body,
    '',
    '━━━━━━━━━━━━━━━',
    '',
    '_Diz "pode salvar" pra confirmar tudo, ou me conta com suas palavras o que mudar._',
    '_(ex: "muda o valor do 1 pra 1500" ou "cancela o 2")_',
  ].join('\n')
}

export function renderBatchDraftItemPicker(draft: BatchDraft): string {
  return [
    '✏️ *Qual lançamento você deseja editar?*',
    '',
    ...draft.items.map((item, index) => `*[${index + 1}]* ${item.type === 'income' ? 'Receita' : 'Despesa'}${item.card_name ? ` · ${item.card_name}` : ''} (${formatBRL(item.amount_total)})`),
    `*[${draft.items.length + 1}]* 🔙 Voltar`,
  ].join('\n')
}

export function renderBatchDraftFieldPicker(item: BatchDraftItem): string {
  return [
    `⚙️ *Editando: ${item.type === 'income' ? 'Receita' : 'Despesa'}${item.card_name ? ` · ${item.card_name}` : ''}*`,
    'O que você quer alterar neste lançamento?',
    '',
    `*[1]* Valor total (Atual: ${formatBRL(item.amount_total)})`,
    `*[2]* Conta / Fatura (Atual: ${item.card_name ?? 'Não definida'}${item.billing_month ? ` · ${formatBillingMonth(item.billing_month)}` : ''})`,
    `*[3]* Número de parcelas (Atual: ${item.installments}x)`,
    `*[4]* Data de Vencimento (Atual: ${item.due_date ? formatShortDate(item.due_date) : 'Não definida'})`,
    `*[5]* Categoria (Atual: ${item.category ?? 'Não definida'})`,
    `*[6]* Subcategoria (Atual: ${item.subcategory ?? 'Não definida'})`,
    `*[7]* Descrição (Atual: ${item.description || 'Não definida'})`,
    `*[8]* Tipo (Atual: ${item.type === 'income' ? 'Receita' : 'Despesa'})`,
    '*[9]* 🔙 Voltar',
  ].join('\n')
}

export function renderBatchDraftFieldPrompt(item: BatchDraftItem, field: BatchDraftField): string {
  const prompts: Record<BatchDraftField, string> = {
    amount_total: `💰 O valor total atual é ${formatBRL(item.amount_total)}. Digite o novo valor total:`,
    card_name: `💳 A conta/cartão atual é ${item.card_name ?? 'não definida'}. Digite o novo cartão ou conta:`,
    counterparty_name: `👤 O contato atual é ${item.counterparty_name ?? 'não definido'}. Digite o novo cliente, fornecedor ou origem:`,
    entry_mode: `🧩 O modo atual é ${item.entry_mode ?? 'single'}. Digite: single, installment, fixed ou recurring:`,
    payment_context: `💼 O contexto atual é ${item.payment_context ?? 'regular'}. Digite: regular ou credit_card:`,
    installments: `📦 O número de parcelas atual é ${item.installments}. Digite o novo número de parcelas (apenas números):`,
    due_date: `📅 A data atual é ${item.due_date ? formatShortDate(item.due_date) : 'não definida'}. Digite a nova data:`,
    category: `🏷️ A categoria atual é ${item.category ?? 'não definida'}. Digite a nova categoria:`,
    subcategory: `🏷️ A subcategoria atual é ${item.subcategory ?? 'não definida'}. Digite a nova subcategoria:`,
    description: `📝 A descrição atual é ${item.description}. Digite a nova descrição:`,
    type: `🔄 O tipo atual é ${item.type === 'income' ? 'Receita' : 'Despesa'}. Digite "receita" ou "despesa":`,
  }
  return prompts[field]
}
