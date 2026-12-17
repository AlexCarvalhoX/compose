/**
 * Auditoria de transactions — gera o `origin_transaction_id` que carimba
 * todo INSERT em contas_pagar/contas_receber. Validado por
 * `legacy_leak_test.ts` (orphan guard).
 */

import { resolveTransactionStatus } from '../../../../_shared/transactionStatus.ts'
import type { ExecuteInput } from './types.ts'

/**
 * Insere linha de auditoria em `transactions` PRIMEIRO e retorna o `id` gerado.
 * Esse id é gravado em `origin_transaction_id` nas linhas de contas_pagar/receber
 * pra rastreabilidade direta.
 *
 * Para parcelas, retorna 1 id pra UMA linha de auditoria com valor TOTAL.
 * Retorna `null` se o INSERT falhar (chamador decide se aborta ou segue).
 */
export async function insertAuditTransaction(input: ExecuteInput, args: {
  amount: number
  description: string
  category: string | null
  subcategory?: string | null
  /** 'expense' grava débito, 'income' grava crédito (substitui inferência por nome). */
  direction: 'expense' | 'income'
  /** Fix 28: nome canônico da contraparte (fornecedor/cliente) — exibido na UI. */
  counterparty_name?: string | null
}): Promise<string | null> {
  try {
    const orgType = (input.organization_type || 'individual').toLowerCase()
    const isPersonalOrg = ['individual', 'couple', 'family'].includes(orgType)
    // Empresa: papel + regra de aprovação da membership NESTA org (nunca papel global).
    const status = isPersonalOrg
      ? 'approved'
      : await resolveTransactionStatus(input.supabase, input.user_id, input.organization_id, args.amount)
    // Recibo curto pré-render — paridade com `index.ts:10605` (limit 120 chars).
    // Sem isso o ActionSheet de Transações fica sem "RESUMO IA" pros lançamentos
    // do caminho moderno (lean-media, Fix 51 bypass, executeIntent, V3).
    const emoji = args.direction === 'income' ? '💰' : '💸'
    const kindLabel = args.direction === 'income' ? 'Receita' : 'Despesa'
    const moneyLabel = (() => {
      try {
        return `R$ ${args.amount.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      } catch { return `R$ ${args.amount.toFixed(2)}` }
    })()
    const catPath = [args.category, args.subcategory].filter(Boolean).join(' › ')
    const summaryRaw = [
      `${emoji} ${kindLabel}`,
      `*${args.description || kindLabel}* · *${moneyLabel}*`,
      catPath ? `📂 ${catPath}` : null,
    ].filter(Boolean).join('\n')
    const aiSummary = summaryRaw.slice(0, 120)

    const row: Record<string, unknown> = {
      user_id: input.user_id,
      organization_id: input.organization_id,
      amount: args.amount,
      description: args.description || args.category || 'Lançamento WhatsApp',
      category: args.category,
      type: args.direction,
      source: 'whatsapp',
      status,
      confidence_score: 1.0,
      raw_message: input.raw_message ?? null,
      submitted_by_phone: input.phone ?? null,
      ai_summary: aiSummary,
    }
    if (args.subcategory) row.subcategory = args.subcategory
    if (args.counterparty_name && args.counterparty_name.trim()) {
      row.counterparty_name = args.counterparty_name.trim()
    }
    // Comprovante / áudio original — paridade com o path legacy de texto
    // (index.ts:10607). Sem isso o ActionSheet de Transações fica sem o anexo
    // pra lançamentos vindos do caminho moderno (lean-media, Fix 51 bypass, V3).
    if (input.media_type === 'image' && input.media_url) {
      row.image_url = input.media_url
    } else if (input.media_type === 'audio' && input.media_url) {
      row.audio_url = input.media_url
    }
    if (status === 'approved') {
      row.approved_at = new Date().toISOString()
      row.approved_by = input.user_id
    }
    const { data, error } = await input.supabase
      .from('transactions')
      .insert(row)
      .select('id')
      .single()
    if (error) {
      console.warn('[execute] audit transactions insert failed:', error.message)
      return null
    }
    return data?.id ?? null
  } catch (e) {
    console.warn('[execute] audit transactions insert threw:', (e as Error).message)
    return null
  }
}

/**
 * Grava o recibo renderizado (renderExpenseRecorded/renderIncomeRecorded) em
 * `transactions.ai_summary` — restaura o bloco "RESUMO IA" do ActionSheet pras
 * vias modernas (lean-media, Fix 51 bypass, pipeline-v3). Paridade visual com
 * o path legacy: mesmo limite de 120 chars (`index.ts:10605`).
 *
 * Fire-and-forget: nunca bloqueia a resposta ao usuário.
 */
export async function backfillAiSummary(
  supabase: any,
  transactionId: string | null | undefined,
  reply: string | null | undefined,
): Promise<void> {
  if (!transactionId || !reply) return
  try {
    const summary = String(reply).slice(0, 120)
    const { error } = await supabase
      .from('transactions')
      .update({ ai_summary: summary })
      .eq('id', transactionId)
    if (error) {
      console.warn('[execute] backfillAiSummary update failed:', error.message)
    }
  } catch (e) {
    console.warn('[execute] backfillAiSummary threw:', (e as Error).message)
  }
}
