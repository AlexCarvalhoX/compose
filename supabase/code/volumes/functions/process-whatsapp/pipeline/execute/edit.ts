/**
 * FRENTE 2 — EDIÇÃO (Fix 24, passo 12 — isolamento físico real)
 *
 * Domínio: NLP altera/cancela algo JÁ lançado. NÃO cria registros financeiros
 * novos — apenas muta o que já existe.
 *
 * Capabilities: change_*, cancel_*, undo, edit_*, recategorize_*, free_edit,
 * pay_bill, mark_received, select_active_item, resolve_ambiguity, escalate_to_app.
 *
 * ⚠️ FRONTEIRAS (validadas por front_isolation_test.ts):
 *   PODE importar de:  ../../../_shared/**, ../../contracts/**,
 *                       ./_helpers/**, ./index.ts (manifesto)
 *   NÃO PODE importar: ./reception.ts, ./interaction.ts
 *
 * @see docs/whatsapp-taxonomy.md §"Frente 2 — Edição"
 */

import type {
  Intent,
  ActionIntent,
} from '../../contracts/intent.ts'
import type { ExecuteInput, ExecuteOutput } from './_helpers/types.ts'
import { BUILD_VERSION } from './_helpers/types.ts'
import { todayISO, addMonths, validateDateSoft } from './_helpers/dates.ts'
import { insertAuditTransaction } from './_helpers/audit.ts'
import { applyBatchDraftEdit, isSafeBatchEditField } from './_helpers/batch-edit.ts'
import {
  POSITION_WORDS,
  formatBatchItemLabel,
  resolveBatchTargetMatches,
  type BatchTargetMatch,
} from './_helpers/batch.ts'
import {
  stripAccents,
  norm,
  CATEGORY_SYNONYMS,
  levenshtein,
  findCategoryCandidates,
  type FuzzyCandidate,
} from './_helpers/fuzzy.ts'

import { recordLastEntry } from '../../../_shared/whatsappInterceptor.ts'
import { resolveCardDueDate } from '../../../_shared/cardDueDate.ts'
import { getOrgCategories } from '../../../_shared/categories.ts'
import { normalizeToOrgSlug } from '../../../_shared/categoryNormalization.ts'
import { extractKeyword } from '../../../_shared/extractKeyword.ts'
import { normalizeSubcategoria } from '../../../_shared/correctionHistory.ts'
import { lookupClassificationRule } from '../../../_shared/classificationLookup.ts'
import { clearActiveProvocation } from '../../../_shared/whatsapp/provocations.ts'
import { findClosestCategory, findClosestCategoryOrSubcategory, AUTO_APPLY_THRESHOLD, SUGGEST_THRESHOLD, type OrgCategoryLite, type OrgSubcategoryLite } from '../../../_shared/categoryFuzzyMatch.ts'
import { classifyCategoryWithAI } from '../../../_shared/categoryAIClassifier.ts'
import { getOrgCards, findCardInText } from '../../../_shared/whatsapp/orgCards.ts'
import { rankTopCategories, rankTopSubcategories } from '../../../_shared/whatsapp/topCategoriesRanker.ts'
import { autoResolveSubcategory } from '../../../_shared/whatsapp/subcategoryAutoResolve.ts'
import { autoCreateSubcategoryIfMissing } from '../../../_shared/whatsapp/subcategoryAutoCreate.ts'

export const FRONT_ID = 'edit' as const

export const EDIT_INTENT_ACTIONS = [
  'change_category', 'change_subcategory', 'change_value', 'change_date',
  'change_card', 'change_billing_month',
  'cancel_last', 'cancel_scope', 'undo', 'undo_recategorize',
  'edit_last', 'edit_last_field', 'edit_batch_item_field',
  'recategorize_recent', 'multi_recategorize', 'free_edit',
  'pay_bill', 'mark_received',
  'select_active_item', 'resolve_ambiguity', 'escalate_to_app',
  'budget_list_expenses', 'budget_compare_months', 'budget_suggest_limit',
  'budget_setup_daily_alert', 'budget_cancel_daily_alert',
  // Rodada 3 — preferência de default de status no WhatsApp.
  'set_wa_status_preference',
] as const
export type EditIntentAction = typeof EDIT_INTENT_ACTIONS[number]

export function isEditIntent(intent: Intent): boolean {
  if (intent.type !== 'action') return false
  const action = (intent as { action?: string }).action
  return !!action && (EDIT_INTENT_ACTIONS as readonly string[]).includes(action)
}

type FinancialCancelTable = 'contas_pagar' | 'contas_receber'

async function archiveLinkedTransactionAfterWhatsappCancel(args: {
  supabase: any
  organization_id: string
  user_id: string
  origin_transaction_id?: string | null
  source_table: FinancialCancelTable
  source_id: string
  reason: string
}): Promise<{ ok: true; archived: boolean; already_archived?: boolean } | { ok: false; error: string }> {
  const txId = args.origin_transaction_id ? String(args.origin_transaction_id) : ''
  if (!txId) return { ok: true, archived: false }

  const { data: txRow, error: txReadErr } = await args.supabase
    .from('transactions')
    .select('*')
    .eq('id', txId)
    .eq('organization_id', args.organization_id)
    .maybeSingle()

  if (txReadErr) {
    console.error('[whatsapp_cancel_archive_tx_read_failed]', JSON.stringify({
      tx_id: txId,
      source_table: args.source_table,
      source_id: args.source_id,
      error: txReadErr.message,
    }))
    return { ok: false, error: txReadErr.message }
  }
  if (!txRow) return { ok: true, archived: false }
  if (txRow.status === 'archived') return { ok: true, archived: false, already_archived: true }

  const { data: updatedTx, error: txUpdateErr } = await args.supabase
    .from('transactions')
    .update({ status: 'archived' })
    .eq('id', txId)
    .eq('organization_id', args.organization_id)
    .neq('status', 'archived')
    .select('id')

  if (txUpdateErr) {
    console.error('[whatsapp_cancel_archive_tx_update_failed]', JSON.stringify({
      tx_id: txId,
      source_table: args.source_table,
      source_id: args.source_id,
      error: txUpdateErr.message,
    }))
    return { ok: false, error: txUpdateErr.message }
  }
  if (!updatedTx || updatedTx.length === 0) {
    console.error('[whatsapp_cancel_archive_tx_no_rows]', JSON.stringify({
      tx_id: txId,
      source_table: args.source_table,
      source_id: args.source_id,
    }))
    return { ok: false, error: 'transaction_archive_no_rows_affected' }
  }

  try {
    await args.supabase.from('deletion_audit_log').insert({
      organization_id: args.organization_id,
      user_id: args.user_id,
      table_name: 'transactions',
      record_id: txId,
      record_data: {
        ...txRow,
        archived_from: {
          table: args.source_table,
          id: args.source_id,
          reason: args.reason,
        },
      },
      reason: `${args.reason}_archive_transaction`,
    })
  } catch (_e) { /* non-fatal */ }

  return { ok: true, archived: true }
}

/** Dispatcher da frente Edit. Hoje toda action passa por executeAction. */
export async function executeEdit(input: ExecuteInput, intent: Intent): Promise<ExecuteOutput> {
  if (intent.type !== 'action') {
    return { ok: false, kind: 'unsupported', error: 'not_an_edit_intent' }
  }
  return await executeAction(input, intent as ActionIntent)
}

async function executeAction(input: ExecuteInput, intent: ActionIntent): Promise<ExecuteOutput> {
  const { supabase, organization_id, user_id, phone } = input

  if (intent.action === 'cancel_last' || intent.action === 'undo') {
    // ID-BASED CANCELLATION (NLP-first, com confirmação explícita).
    //
    // Princípio: nunca cancelar "o mais recente no relógio". Sempre rastreável por ID.
    // Cobre contas_pagar + contas_receber. Pede confirmação se 1 candidato.
    // Disambiguação NLP-first se múltiplos. Vazio → render orienta abrir o app.
    //
    // Se vier `payload.target_id` + `payload.target_table` (vindo de uma confirmação
    // já dada pelo usuário no turno anterior), executa direto o UPDATE.
    //
    // BATCH (Step 9): se `intent.cancel_scope` for 'last_n' ou 'recent_window',
    // ou se `payload.target_ids[]` vier preenchido (confirmação de lote), entra
    // no fluxo de cancelamento múltiplo rastreável.
    const payload = (intent.payload || {}) as Record<string, unknown>
    const explicitTargetId = payload.target_id ? String(payload.target_id) : null
    const explicitTargetTable = payload.target_table ? String(payload.target_table) : null
    const targetHint = payload.target_item_hint ? String(payload.target_item_hint) : null
    const explicitTargetIds = Array.isArray(payload.target_ids)
      ? (payload.target_ids as unknown[]).map((x) => String(x)).filter(Boolean)
      : []
    const explicitTargetTables = Array.isArray(payload.target_tables)
      ? (payload.target_tables as unknown[]).map((x) => String(x))
      : []
    const recentBatchTargets = Array.isArray(payload.recent_batch_targets)
      ? (payload.recent_batch_targets as unknown[])
        .map((x: any) => ({ id: String(x?.id || ''), table: String(x?.table || '') }))
        .filter((x) => x.id && (x.table === 'contas_pagar' || x.table === 'contas_receber'))
      : []
    const cancelScope = (intent as any).cancel_scope as 'last_n' | 'recent_window' | 'by_indices' | 'by_refs' | undefined
    const cancelCount = Math.max(1, Math.min(Number((intent as any).count ?? 0) || 0, 10))
    const cancelIndices: number[] = Array.isArray((intent as any).indices)
      ? ((intent as any).indices as unknown[]).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 20)
      : []
    // PR-A — campos compostos pro resolveCancelTargets
    const cancelOrdinals: string[] = Array.isArray((intent as any).ordinals)
      ? ((intent as any).ordinals as unknown[]).map((x) => String(x))
      : []
    const cancelRefs: string[] = Array.isArray((intent as any).refs_textuais)
      ? ((intent as any).refs_textuais as unknown[]).map((x) => String(x).trim()).filter(Boolean)
      : []
    const cancelRange: { from: number; to: number } | null = (() => {
      const r = (intent as any).range
      if (r && Number.isInteger(r.from) && Number.isInteger(r.to)) return { from: Number(r.from), to: Number(r.to) }
      return null
    })()
    const cancelExclude: number[] = Array.isArray((intent as any).exclude)
      ? ((intent as any).exclude as unknown[]).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 20)
      : []

    // ── Fix 32 Parte B — use_pending_target: resolve "cancela esse lançamento"
    // sugerido pelo dup-alert. Lê dup_pending_target (TTL 5min); se válido,
    // injeta target_id/target_table no fluxo existente E limpa o pending após.
    // Se expirado/ausente → cai no fluxo normal de discovery (sem regressão).
    const usePendingTarget = payload.use_pending_target === true
    let pendingResolved: { id: string; table: 'contas_pagar' | 'contas_receber' } | null = null
    if (usePendingTarget && phone && !explicitTargetId && explicitTargetIds.length === 0) {
      try {
        const { readDupPendingTarget, clearDupPendingTarget } = await import('../../../_shared/whatsapp/dupPendingTarget.ts')
        const target = await readDupPendingTarget(supabase, phone)
        if (target) {
          pendingResolved = { id: target.id, table: target.table }
          // Limpa antes de cancelar — evita reuso acidental se o UPDATE falhar e
          // o usuário mandar "cancela esse" de novo achando que é outro item.
          await clearDupPendingTarget(supabase, phone, organization_id!)
          console.info('[cancel_last_via_pending]', JSON.stringify({ id: target.id, table: target.table }))
        } else {
          console.info('[cancel_last_pending_miss]', JSON.stringify({ reason: 'expired_or_absent' }))
        }
      } catch (e) {
        console.warn('[cancel_last_pending_read_failed]', (e as Error).message)
      }
    }
    const resolvedTargetId = pendingResolved?.id ?? explicitTargetId
    const resolvedTargetTable = pendingResolved?.table ?? explicitTargetTable

    // ── Path BATCH-CONFIRMED: confirmação chegou para múltiplos itens.
    // payload.target_ids[i] e payload.target_tables[i] casam por índice.
    if (explicitTargetIds.length > 0 && explicitTargetIds.length === explicitTargetTables.length) {
      const cancelled: any[] = []
      const archiveFailures: string[] = []
      for (let i = 0; i < explicitTargetIds.length; i++) {
        const id = explicitTargetIds[i]
        const table = explicitTargetTables[i]
        if (table !== 'contas_pagar' && table !== 'contas_receber') continue
        const { data: row } = await supabase
          .from(table)
          .select('id, descricao, valor, categoria, subcategoria, data_vencimento, created_at, status, origin_transaction_id')
          .eq('id', id)
          .eq('organization_id', organization_id)
          .maybeSingle()
        if (!row) continue
        if (row.status === 'cancelado') {
          const archive = await archiveLinkedTransactionAfterWhatsappCancel({
            supabase,
            organization_id,
            user_id,
            origin_transaction_id: row.origin_transaction_id,
            source_table: table as FinancialCancelTable,
            source_id: id,
            reason: 'whatsapp_batch_cancel_already_cancelled',
          })
          if (!archive.ok) {
            archiveFailures.push(id)
            continue
          }
          cancelled.push({ ...row, table, type: table === 'contas_receber' ? 'income' : 'expense', already_cancelled: true })
          continue
        }
        const { data: updated } = await supabase
          .from(table)
          .update({ status: 'cancelado' })
          .eq('id', id)
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .select('id')
        if (updated && updated.length > 0) {
          const archive = await archiveLinkedTransactionAfterWhatsappCancel({
            supabase,
            organization_id,
            user_id,
            origin_transaction_id: row.origin_transaction_id,
            source_table: table as FinancialCancelTable,
            source_id: id,
            reason: 'whatsapp_batch_cancel_confirmed',
          })
          if (!archive.ok) {
            archiveFailures.push(id)
            continue
          }
          cancelled.push({ ...row, table, type: table === 'contas_receber' ? 'income' : 'expense' })
          try {
            await supabase.from('deletion_audit_log').insert({
              organization_id, user_id, table_name: table, record_id: id, record_data: row,
              reason: 'whatsapp_batch_cancel_confirmed',
            })
          } catch (_e) { /* non-fatal */ }
        }
      }
      if (archiveFailures.length > 0) {
        return {
          ok: false,
          kind: 'error',
          data: { action: 'cancel_last', failed_ids: archiveFailures },
          error: 'cancel_archive_transaction_failed',
        }
      }
      return {
        ok: true,
        kind: 'action_done',
        data: {
          action: 'cancel_last',
          batch: true,
          cancelled_count: cancelled.filter((c) => !c.already_cancelled).length,
          targets: cancelled.map((c) => ({
            id: c.id,
            table: c.table,
            type: c.type,
            descricao: c.descricao,
            valor: Number(c.valor),
            categoria: c.categoria ?? null,
            subcategoria: c.subcategoria ?? null,
            data_vencimento: c.data_vencimento ?? null,
            created_at: c.created_at ?? null,
            already_cancelled: c.already_cancelled === true,
          })),
        },
      }
    }

    // ── Path RECENT-BATCH ANCHORED: "cancela todos" logo após um lote.
    // O pre-route injeta IDs exatos do recent_batch_context. Aqui apenas hidrata
    // esses IDs e pede confirmação; não reinterpreta por relógio nem handoff.
    if (recentBatchTargets.length > 0) {
      const cpIds = recentBatchTargets.filter((t) => t.table === 'contas_pagar').map((t) => t.id)
      const crIds = recentBatchTargets.filter((t) => t.table === 'contas_receber').map((t) => t.id)
      const [cpRes, crRes] = await Promise.all([
        cpIds.length
          ? supabase.from('contas_pagar').select('id, descricao, valor, categoria, subcategoria, data_vencimento, created_at, status').in('id', cpIds).eq('organization_id', organization_id)
          : Promise.resolve({ data: [] as any[] }),
        crIds.length
          ? supabase.from('contas_receber').select('id, descricao, valor, categoria, subcategoria, data_vencimento, created_at, status').in('id', crIds).eq('organization_id', organization_id)
          : Promise.resolve({ data: [] as any[] }),
      ])
      const hydrated: any[] = []
      for (const t of recentBatchTargets) {
        const src = t.table === 'contas_pagar' ? (cpRes.data ?? []) : (crRes.data ?? [])
        const row = src.find((r: any) => r.id === t.id)
        if (row) hydrated.push({ ...row, table: t.table, type: t.table === 'contas_receber' ? 'income' : 'expense' })
      }
      if (hydrated.length === 0) {
        return { ok: false, kind: 'unsupported', data: { action: 'cancel_last' }, error: 'cancel_recent_batch_targets_missing' }
      }
      if (hydrated.length === 1) {
        const t = hydrated[0]
        return {
          ok: true,
          kind: 'awaiting_confirmation',
          data: {
            action: 'cancel_last',
            target: {
              id: t.id, table: t.table, type: t.type,
              descricao: t.descricao, valor: t.valor,
              categoria: t.categoria, subcategoria: t.subcategoria,
              data_vencimento: t.data_vencimento, created_at: t.created_at,
            },
          },
        }
      }
      return {
        ok: true,
        kind: 'awaiting_batch_confirmation',
        data: {
          action: 'cancel_last',
          scope: 'recent_window',
          targets: hydrated.map((t: any) => ({
            id: t.id, table: t.table, type: t.type,
            descricao: t.descricao, valor: t.valor,
            categoria: t.categoria, subcategoria: t.subcategoria,
            data_vencimento: t.data_vencimento, created_at: t.created_at,
          })),
        },
      }
    }


    // Path A: confirmação já chegou — executa UPDATE rastreável por ID.
    if (explicitTargetId && (explicitTargetTable === 'contas_pagar' || explicitTargetTable === 'contas_receber')) {
      const { data: row } = await supabase
        .from(explicitTargetTable)
        .select('id, descricao, valor, categoria, subcategoria, data_vencimento, created_at, status, origin_transaction_id')
        .eq('id', explicitTargetId)
        .eq('organization_id', organization_id)
        .maybeSingle()
      if (!row) {
        return { ok: false, kind: 'unsupported', data: { action: 'cancel_last' }, error: 'cancel_target_not_found' }
      }
      if (row.status === 'cancelado') {
        const archive = await archiveLinkedTransactionAfterWhatsappCancel({
          supabase,
          organization_id,
          user_id,
          origin_transaction_id: row.origin_transaction_id,
          source_table: explicitTargetTable as FinancialCancelTable,
          source_id: explicitTargetId,
          reason: 'whatsapp_cancel_already_cancelled',
        })
        if (!archive.ok) {
          return { ok: false, kind: 'error', data: { action: 'cancel_last' }, error: 'cancel_archive_transaction_failed' }
        }
        return {
          ok: true,
          kind: 'action_done',
          data: {
            action: 'cancel_last',
            already_cancelled: true,
            cancelled: row,
            target: {
              id: row.id,
              table: explicitTargetTable,
              type: explicitTargetTable === 'contas_receber' ? 'income' : 'expense',
              descricao: row.descricao,
              valor: Number(row.valor),
              categoria: row.categoria,
              subcategoria: row.subcategoria,
              data_vencimento: row.data_vencimento,
              created_at: row.created_at,
            },
          },
        }
      }
      const { error: updErr, data: updated } = await supabase
        .from(explicitTargetTable)
        .update({ status: 'cancelado' })
        .eq('id', explicitTargetId)
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .select('id')
      if (updErr) return { ok: false, kind: 'error', error: updErr.message }
      if (!updated || updated.length === 0) {
        return { ok: false, kind: 'unsupported', data: { action: 'cancel_last' }, error: 'cancel_no_rows_affected' }
      }
      const archive = await archiveLinkedTransactionAfterWhatsappCancel({
        supabase,
        organization_id,
        user_id,
        origin_transaction_id: row.origin_transaction_id,
        source_table: explicitTargetTable as FinancialCancelTable,
        source_id: explicitTargetId,
        reason: 'whatsapp_cancel_confirmed',
      })
      if (!archive.ok) {
        return { ok: false, kind: 'error', data: { action: 'cancel_last' }, error: 'cancel_archive_transaction_failed' }
      }
      // Auditoria — registra a soft delete via WhatsApp pra rastreabilidade.
      try {
        await supabase.from('deletion_audit_log').insert({
          organization_id,
          user_id,
          table_name: explicitTargetTable,
          record_id: explicitTargetId,
          record_data: row,
          reason: 'whatsapp_cancel_confirmed',
        })
      } catch (_e) { /* non-fatal */ }
      return {
        ok: true,
        kind: 'action_done',
        data: {
          action: 'cancel_last',
          cancelled: row,
          target: {
            id: row.id,
            table: explicitTargetTable,
            type: explicitTargetTable === 'contas_receber' ? 'income' : 'expense',
            descricao: row.descricao,
            valor: Number(row.valor),
            categoria: row.categoria,
            subcategoria: row.subcategoria,
            data_vencimento: row.data_vencimento,
            created_at: row.created_at,
          },
        },
      }
    }

    // ── Path BATCH-DISCOVER: usuário pediu cancelamento de N itens ou janela recente.
    // Busca candidatos amplos (até 10) e devolve para confirmação em lote.
    if (cancelScope) {
      // ── PR-A — Path BY_REFS: cancelamento IA-first contra batch_items do
      // last_menu (batch_recorded). A IA classificou um payload composto
      // (indices/ordinals/refs_textuais/range/exclude); `resolveCancelTargets`
      // resolve contra os itens reais do lote.
      //
      // Kill-switch: AXIA_CANCEL_AI_FIRST=0 derruba pra clarification (o regex
      // legado NUMERIC_MULTI_VERB_RE em route.ts continua ativo como fast-path).
      if (cancelScope === 'by_refs') {
        const aiFirstEnabled = true // higienização de flags: cancelamento IA-first é fixo
        if (!aiFirstEnabled) {
          return {
            ok: true,
            kind: 'clarification',
            data: {
              action: 'cancel_by_refs_disabled',
              question: 'Pra cancelar manda assim: `1, 3, 5` (números separados por vírgula). 🧡',
            },
          }
        }
        try {
          const { resolveCancelTargets } = await import('../../../_shared/whatsapp/resolveCancelTargets.ts')
          // Lê batch_items do snapshot (mesma fonte do menu_numeric_multi).
          const { data: stateRow } = await supabase
            .from('whatsapp_conversation_state')
            .select('last_entry_snapshot')
            .eq('phone', phone ?? '')
            .maybeSingle()
          const snap = stateRow?.last_entry_snapshot
          const batchItems = (snap && Array.isArray(snap.batch_items) ? snap.batch_items : []) as Array<{
            id: string; table: string; description: string; amount: number;
            category?: string | null; subcategory?: string | null;
          }>
          if (batchItems.length === 0) {
            return {
              ok: true,
              kind: 'clarification',
              data: {
                action: 'cancel_by_refs_no_batch',
                question: 'Pra cancelar por referência ("aquele do mercado", "tira o 7") eu preciso do lote recente. Manda *"lista"* que eu te mostro os últimos lançamentos e a gente escolhe juntos. 🧡',
              },
            }
          }
          const resolved = resolveCancelTargets(
            {
              indices: cancelIndices,
              ordinals: cancelOrdinals as any,
              refs_textuais: cancelRefs,
              range: cancelRange ?? undefined,
              exclude: cancelExclude,
            },
            batchItems.map((it) => ({
              description: it.description,
              category: it.category ?? null,
              subcategory: it.subcategory ?? null,
            })),
          )
          console.info('[cancel_ai_first_resolved]', JSON.stringify({
            phone,
            batch_count: batchItems.length,
            requested: {
              indices: cancelIndices, ordinals: cancelOrdinals,
              refs: cancelRefs, range: cancelRange, exclude: cancelExclude,
            },
            resolved: resolved.resolved,
            unmatched: resolved.unmatched,
          }))
          if (resolved.resolved.length === 0) {
            const tip = resolved.unmatched.length > 0
              ? `Não achei *${resolved.unmatched.join(', ')}* no lote (são ${batchItems.length} itens). Tenta com o número, tipo: \`1, 3, 5\`.`
              : `Não consegui identificar quais itens cancelar. Manda os números, tipo: \`1, 3, 5\` (são ${batchItems.length} no lote).`
            return {
              ok: true,
              kind: 'clarification',
              data: { action: 'cancel_by_refs_unresolved', question: tip },
            }
          }
          const targets = resolved.resolved.map((n) => {
            const it = batchItems[n - 1]
            return {
              id: it.id,
              table: it.table === 'contas_receber' ? 'contas_receber' : 'contas_pagar',
              type: it.table === 'contas_receber' ? 'income' : 'expense',
              descricao: it.description,
              valor: Number(it.amount || 0),
              categoria: it.category ?? null,
              subcategoria: it.subcategory ?? null,
              data_vencimento: null as string | null,
              created_at: null as string | null,
            }
          })
          if (targets.length === 1) {
            const t = targets[0]
            return {
              ok: true, kind: 'awaiting_confirmation',
              data: { action: 'cancel_last', target: t },
            }
          }
          return {
            ok: true, kind: 'awaiting_batch_confirmation',
            data: {
              action: 'cancel_last',
              scope: 'by_refs',
              partial_unmatched: resolved.unmatched.length > 0 ? resolved.unmatched : undefined,
              targets,
            },
          }
        } catch (e) {
          console.warn('[cancel_by_refs_failed]', (e as Error).message)
          return { ok: false, kind: 'error', data: { action: 'cancel_last' }, error: 'cancel_by_refs_exception' }
        }
      }

      // ── PR-3e Fix 1 — Path BY_INDICES: usuário disse "cancela o 1 e o 3"
      // após a Axia mostrar uma lista numerada (recent_entries). Resolve via
      // last_topic.context.listed_entries — sem isso, esses comandos viravam
      // expense fragmentado ("Cancela R$10 Veículo › Pedágio").
      if (cancelScope === 'by_indices') {
        if (cancelIndices.length === 0) {
          return { ok: false, kind: 'unsupported', data: { action: 'cancel_last' }, error: 'cancel_by_indices_missing' }
        }
        try {
          const { readLastTopic } = await import('../../../_shared/whatsappInterceptor.ts')
          const topic = phone ? await readLastTopic(supabase, phone) : null
          const listed = (topic?.context?.listed_entries as Array<{ id: string; table: string; idx: number }> | undefined) ?? []
          if (!listed || listed.length === 0) {
            return {
              ok: true,
              kind: 'clarification',
              data: {
                action: 'cancel_by_indices_no_list',
                question: 'Pra cancelar por número eu preciso ter mostrado a lista antes. Manda *"lista"* que eu te mostro os últimos lançamentos, aí você me diz os números. 🧡',
              },
            }
          }
          const maxN = Math.max(...listed.map((e) => e.idx))
          const outOfRange = cancelIndices.filter((n) => n > maxN || n < 1)
          if (outOfRange.length > 0 && outOfRange.length === cancelIndices.length) {
            return {
              ok: true,
              kind: 'clarification',
              data: {
                action: 'cancel_by_indices_out_of_range',
                question: `Mostrei só *${maxN} ${maxN === 1 ? 'item' : 'itens'}* no último resumo. Os números válidos são *1 a ${maxN}* — quais quer cancelar?`,
              },
            }
          }
          const validIndices = cancelIndices.filter((n) => n >= 1 && n <= maxN)
          const targets = validIndices
            .map((n) => listed.find((e) => e.idx === n))
            .filter((e): e is { id: string; table: string; idx: number } => !!e && (e.table === 'contas_pagar' || e.table === 'contas_receber'))
          if (targets.length === 0) {
            return { ok: false, kind: 'unsupported', data: { action: 'cancel_last' }, error: 'cancel_by_indices_no_targets' }
          }
          // Hidrata dados via SELECT (separa por tabela)
          const cpIds = targets.filter((t) => t.table === 'contas_pagar').map((t) => t.id)
          const crIds = targets.filter((t) => t.table === 'contas_receber').map((t) => t.id)
          const [cpRes, crRes] = await Promise.all([
            cpIds.length
              ? supabase.from('contas_pagar').select('id, descricao, valor, categoria, subcategoria, data_vencimento, created_at, status').in('id', cpIds).eq('organization_id', organization_id)
              : Promise.resolve({ data: [] as any[] }),
            crIds.length
              ? supabase.from('contas_receber').select('id, descricao, valor, categoria, subcategoria, data_vencimento, created_at, status').in('id', crIds).eq('organization_id', organization_id)
              : Promise.resolve({ data: [] as any[] }),
          ])
          const hydrated: any[] = []
          for (const t of targets) {
            const src = t.table === 'contas_pagar' ? (cpRes.data ?? []) : (crRes.data ?? [])
            const row = src.find((r: any) => r.id === t.id)
            if (row) hydrated.push({ ...row, table: t.table, type: t.table === 'contas_receber' ? 'income' : 'expense' })
          }
          if (hydrated.length === 0) {
            return { ok: false, kind: 'unsupported', data: { action: 'cancel_last' }, error: 'cancel_by_indices_targets_missing' }
          }
          console.info('[cancel_by_indices]', JSON.stringify({
            requested: cancelIndices, valid: validIndices, out_of_range: outOfRange, hydrated: hydrated.length,
          }))
          if (hydrated.length === 1) {
            const t = hydrated[0]
            return {
              ok: true, kind: 'awaiting_confirmation',
              data: { action: 'cancel_last', target: { id: t.id, table: t.table, type: t.type, descricao: t.descricao, valor: t.valor, categoria: t.categoria, subcategoria: t.subcategoria, data_vencimento: t.data_vencimento, created_at: t.created_at } },
            }
          }
          return {
            ok: true, kind: 'awaiting_batch_confirmation',
            data: {
              action: 'cancel_last',
              scope: 'by_indices',
              indices: validIndices,
              partial_out_of_range: outOfRange.length > 0 ? outOfRange : undefined,
              targets: hydrated.map((t: any) => ({ id: t.id, table: t.table, type: t.type, descricao: t.descricao, valor: t.valor, categoria: t.categoria, subcategoria: t.subcategoria, data_vencimento: t.data_vencimento, created_at: t.created_at })),
            },
          }
        } catch (e) {
          console.warn('[cancel_by_indices_failed]', (e as Error).message)
          return { ok: false, kind: 'error', data: { action: 'cancel_last' }, error: 'cancel_by_indices_exception' }
        }
      }

      const { getRecentEntryCandidates } = await import('../../../_shared/whatsapp/lastEntries.ts')
      const windowMinutes = cancelScope === 'recent_window' ? 10 : 120
      const limit = cancelScope === 'last_n' ? Math.max(cancelCount, 1) : 10
      const all = await getRecentEntryCandidates({
        supabase, organization_id, user_id, phone: phone ?? null,
        limit, windowMinutes,
      })
      const targets = cancelScope === 'last_n' ? all.slice(0, Math.max(cancelCount, 1)) : all
      if (targets.length === 0) {
        return {
          ok: false, kind: 'unsupported',
          data: { action: 'cancel_last' },
          error: 'cancel_no_candidates',
        }
      }
      // Se acabou caindo num único candidato, segue o fluxo single (1-confirmação).
      if (targets.length === 1) {
        const t = targets[0]
        return {
          ok: true, kind: 'awaiting_confirmation',
          data: {
            action: 'cancel_last',
            target: {
              id: t.id, table: t.table, type: t.type,
              descricao: t.descricao, valor: t.valor,
              categoria: t.categoria, subcategoria: t.subcategoria,
              data_vencimento: t.data_vencimento, created_at: t.created_at,
            },
          },
        }
      }
      // ≥2 itens → confirmação em lote ("são esses N itens; confirma cancelar todos?")
      // Caminho C — Magic Link handoff quando o cancelamento é complexo:
      //   - 6+ candidatos (impraticável confirmar inline);
      //   - confidence baixa (<0.70) — IA não tem certeza do alvo;
      //   - hint genérico que casou com 4+ itens vagamente parecidos.
      const intentConfidence = typeof intent.confidence === 'number' ? intent.confidence : 1
      const shouldHandoff =
        targets.length >= 6 ||
        intentConfidence < 0.70 ||
        (!!targetHint && targets.length >= 4)

      if (shouldHandoff) {
        return {
          ok: true,
          kind: 'cancel_complex_handoff',
          data: {
            action: 'cancel_last',
            scope: cancelScope,
            reason:
              targets.length >= 6 ? 'too_many_candidates'
              : intentConfidence < 0.70 ? 'low_confidence'
              : 'ambiguous_hint',
            candidates_count: targets.length,
            confidence: intentConfidence,
            targets: targets.map((t: any) => ({
              id: t.id, table: t.table, type: t.type,
              descricao: t.descricao, valor: t.valor,
              categoria: t.categoria, subcategoria: t.subcategoria,
              data_vencimento: t.data_vencimento, created_at: t.created_at,
            })),
          },
        }
      }

      return {
        ok: true, kind: 'awaiting_batch_confirmation',
        data: {
          action: 'cancel_last',
          scope: cancelScope,
          targets: targets.map((t: any) => ({
            id: t.id, table: t.table, type: t.type,
            descricao: t.descricao, valor: t.valor,
            categoria: t.categoria, subcategoria: t.subcategoria,
            data_vencimento: t.data_vencimento, created_at: t.created_at,
          })),
        },
      }
    }

    // Path B: descobrir candidatos rastreáveis e pedir confirmação/escolha.
    const { getRecentEntryCandidates, filterCandidatesByHint } = await import(
      '../../_shared/whatsapp/lastEntries.ts'
    )
    let candidates = await getRecentEntryCandidates({
      supabase,
      organization_id,
      user_id,
      phone: phone ?? null,
      limit: 3,
      windowMinutes: 120,
    })

    // Se IA mandou hint ("o do mercado", "o de 50"), tenta colapsar a lista.
    if (targetHint && candidates.length > 1) {
      candidates = filterCandidatesByHint(candidates, targetHint)
    }

    if (candidates.length === 0) {
      return {
        ok: false,
        kind: 'unsupported',
        data: { action: 'cancel_last' },
        error: 'cancel_no_candidates',
      }
    }

    if (candidates.length === 1) {
      const t = candidates[0]
      return {
        ok: true,
        kind: 'awaiting_confirmation',
        data: {
          action: 'cancel_last',
          target: {
            id: t.id,
            table: t.table,
            type: t.type,
            descricao: t.descricao,
            valor: t.valor,
            categoria: t.categoria,
            subcategoria: t.subcategoria,
            data_vencimento: t.data_vencimento,
            created_at: t.created_at,
          },
        },
      }
    }

    // Múltiplos candidatos — pede escolha NLP-first.
    return {
      ok: true,
      kind: 'awaiting_choice',
      data: {
        action: 'cancel_last',
        candidates: candidates.map((t: any) => ({
          id: t.id,
          table: t.table,
          type: t.type,
          descricao: t.descricao,
          valor: t.valor,
          categoria: t.categoria,
          subcategoria: t.subcategoria,
          data_vencimento: t.data_vencimento,
          created_at: t.created_at,
        })),
      },
    }
  }

  // ─── edit_last (legacy alias) ─────────────────────────────────────────────
  // O schema/prompt legado ainda pode emitir action="edit_last". Esse action
  // não tinha executor físico e por isso caía como unsupported_intent_type no
  // V3 Lean. Quando vier com campo+valor, normalizamos para edit_last_field.
  // Quando vier composto sem campo único, V3 promove antes para edit_last_entry;
  // aqui mantemos apenas a rede de segurança do executor.
  if (intent.action === 'edit_last') {
    const payload = (intent.payload || {}) as Record<string, unknown>
    const field = payload.field ?? payload.target_field ?? payload.campo
    const value = payload.value ?? payload.new_value ?? payload.valor
    if (field && value !== undefined && value !== null && String(value).trim()) {
      return executeAction(input, {
        ...intent,
        action: 'edit_last_field',
        payload: { field, value },
      } as ActionIntent)
    }
    return {
      ok: false,
      kind: 'unsupported',
      error: 'edit_last_missing_field_or_value',
      data: { action: 'edit_last', payload },
    }
  }

  if (intent.action === 'change_category') {
    const newValueRaw = String((intent.payload as any)?.new_value ?? (intent.payload as any)?.value ?? '').trim()
    const targetFieldHint = String((intent.payload as any)?.target_field ?? '').toLowerCase()
    if (!newValueRaw) {
      return { ok: false, kind: 'error', error: 'change_category_missing_value' }
    }

    // Busca last_entry do conversation_state (precisa do phone)
    if (!phone) return { ok: false, kind: 'error', error: 'change_category_no_phone' }
    const { data: state } = await supabase
      .from('whatsapp_conversation_state')
      .select('last_entry_id, last_entry_table, last_entry_snapshot, expires_at')
      .eq('phone', phone)
      .maybeSingle()

    if (!state || !state.last_entry_id || !state.last_entry_table) {
      return { ok: false, kind: 'error', error: 'change_category_no_recent_entry' }
    }
    if (new Date(state.expires_at).getTime() < Date.now()) {
      return { ok: false, kind: 'error', error: 'change_category_window_expired' }
    }

    // Decide campo: hint explícito > snapshot tem categoria → muda subcategoria > muda categoria
    const snapshot = state.last_entry_snapshot || {}
    const userRef = String((intent as any).reference ?? '').trim()
    let field: 'categoria' | 'subcategoria' = 'categoria'
    if (targetFieldHint === 'subcategoria' || targetFieldHint === 'subcategory') {
      field = 'subcategoria'
    } else if (snapshot.categoria && !snapshot.subcategoria) {
      // Já tem categoria definida e usuário não citou "categoria" explicitamente → assume subcategoria
      const userSaidCategoria = /\bcategoria\b/i.test(userRef)
      if (!userSaidCategoria) field = 'subcategoria'
    }

    // PR-3 Fix #E — Normalização do newValue antes de gravar:
    // "Categoria, agua" estava sendo gravado literal como "agua" (lowercase,
    // sem acento), fora da árvore canônica. Resolvemos pelo alias do léxico
    // (agua → moradia, ifood → alimentacao, etc) ANTES de tocar no banco.
    // Só vale pra change de L1 (categoria). Pra L2 mantemos o newValue cru
    // (subcategorias são auto-create por org).
    //
    // PR-3c Fix F — Quando resolveCategoryAlias falha (org sem o L1 alvo no
    // catálogo), aplicamos guard canônico independente: "agua" SEMPRE deve
    // virar L1=moradia + L2=agua, mesmo que a org ainda não tenha "moradia"
    // cadastrada. O fluxo abaixo (autoResolveSubcategory + autoCreateSub)
    // cria a sub sob a L1 canônica.
    let newValue = newValueRaw
    let canonicalL2HintFromUser: string | null = null
    if (field === 'categoria') {
      try {
        const { resolveCategoryAlias, getCanonicalL1ForL2Term } = await import('../../../_shared/whatsapp/categoryAliasResolver.ts')
        const orgCats = await getOrgCategories(supabase, organization_id)
        const validSlugs = new Set<string>([
          ...(orgCats?.expenseSlugs ?? []),
          ...(orgCats?.incomeSlugs ?? []),
        ].map((s) => String(s ?? '').toLowerCase()).filter(Boolean))
        const resolved = resolveCategoryAlias(newValueRaw, validSlugs)
        if (resolved?.slug) {
          newValue = resolved.slug
          console.info('[change_category_alias_resolved]', JSON.stringify({
            raw: newValueRaw, resolved: resolved.slug, matched: resolved.matched_alias,
          }))
        } else {
          // PR-3c Fix F — Fallback canônico: independente do catálogo da org.
          const canonical = getCanonicalL1ForL2Term(newValueRaw)
          if (canonical) {
            newValue = canonical.parent_l1_slug
            canonicalL2HintFromUser = canonical.l2_display_hint
            console.info('[change_category_canonical_l1_l2]', JSON.stringify({
              raw: newValueRaw,
              parent_l1: canonical.parent_l1_slug,
              l2_hint: canonical.l2_display_hint,
            }))
          }
        }
      } catch (e) {
        console.warn('[change_category_alias_resolve_failed]', (e as Error).message)
      }
    }



    // Snapshot dos valores ANTIGOS pra montar Antes → Depois no recibo
    const oldCategoriaSlug = String(snapshot.categoria ?? '').trim() || null
    const oldSubcategoriaSlug = String(snapshot.subcategoria ?? '').trim() || null

    // A L2 é gravada como SLUG canônico. Rótulo acentuado no banco quebra o
    // casamento com o catálogo no turno seguinte (12/08/2026, trace 02f37aa4).
    if (field === 'subcategoria') newValue = normalizeSubcategoria(newValue) || newValue

    const updates: Record<string, unknown> = { [field]: newValue }

    // ── L1+L2 integrity: quando trocando L1, tenta resolver L2 antes de zerar ──
    // Invariante 11 (Carta Magna): L1+L2 sempre que possível. Usa o termo cru
    // do usuário ("produtos de beleza") como descrição pra auto-resolve no
    // catálogo da categoria nova. Se nada bater com confiança ≥0.7, tenta
    // criar a sub a partir do próprio termo (source=user_explicit, sem gate).
    let resolvedL2Slug: string | null = null
    let resolvedL2Display: string | null = null
    if (field === 'categoria') {
      // PR-3c Fix F — Quando o termo do usuário virou L1 canônica (ex.: "agua"
      // → moradia), priorizamos o termo original como hint de L2 pra que a
      // sub "agua" seja criada/resolvida sob "moradia". probeDesc absorve isso.
      const probeDesc = canonicalL2HintFromUser || userRef || String(snapshot.descricao ?? '') || newValue
      try {
        const auto = await autoResolveSubcategory(supabase, organization_id, {
          description: probeDesc,
          categorySlug: newValue,
          aiSubcategory: canonicalL2HintFromUser,
        })
        if (auto && auto.subcategorySlug && auto.confidence >= 0.7) {
          resolvedL2Slug = auto.subcategorySlug
          resolvedL2Display = auto.subcategoryDisplayName
          console.log(`[change_category] resolved L1+L2 via autoResolveSubcategory: ${newValue} › ${resolvedL2Slug} (conf=${auto.confidence})`)
        }
      } catch (e) {
        console.warn('[change_category] autoResolveSubcategory failed:', (e as Error).message)
      }

      // Se ainda não tem L2 e o termo do usuário é uma frase plausível (≥3 chars,
      // não bate com o próprio slug da nova categoria), tenta criar a sub.
      // PR-3c Fix F — Quando há canonicalL2HintFromUser, usamos esse hint como
      // raw_name (já é o termo certo: "Agua", "Uber", "Ifood").
      const subRawName = canonicalL2HintFromUser || userRef
      if (!resolvedL2Slug && subRawName && subRawName.length >= 3 &&
          subRawName.toLowerCase() !== newValue.toLowerCase()) {
        try {
          const created = await autoCreateSubcategoryIfMissing({
            supabase,
            organization_id,
            user_id: snapshot.user_id || user_id,
            category_slug: newValue,
            raw_name: subRawName,
            source: 'user_explicit',
          })
          if (created.ok && created.slug) {
            resolvedL2Slug = created.slug
            resolvedL2Display = created.display_name ?? null
            console.log(`[change_category] auto-created L2: ${newValue} › ${resolvedL2Slug} (created_now=${created.created_now})`)
          }
        } catch (e) {
          console.warn('[change_category] autoCreateSubcategoryIfMissing failed:', (e as Error).message)
        }
      }

      if (resolvedL2Slug) {
        updates.subcategoria = resolvedL2Slug
      } else {
        // Sem L2 confiável → zera pra evitar inconsistência (comportamento legado)
        updates.subcategoria = null
        console.log('[change_category] L1-only (no confident L2 match)')
      }
    }

    const { error: updErr } = await supabase
      .from(state.last_entry_table)
      .update(updates)
      .eq('id', state.last_entry_id)

    if (updErr) return { ok: false, kind: 'error', error: updErr.message }

    // Atualiza snapshot pra refletir mudança
    try {
      await supabase
        .from('whatsapp_conversation_state')
        .update({
          last_entry_snapshot: { ...snapshot, ...updates },
        })
        .eq('phone', phone)
    } catch (_e) { /* non-fatal */ }

    // Aprende regra de classificação com extractKeyword (paridade com web UI)
    // + incrementa correction_count pra sinalizar prioridade máxima ao prompt da IA.
    try {
      const keyword = extractKeyword(snapshot.descricao, snapshot.descricao)
      if (keyword) {
        const tipo = state.last_entry_table === 'contas_receber' ? 'receber' : 'pagar'
        const finalCategoria = field === 'categoria' ? newValue : (snapshot.categoria || 'outros')
        const finalSubcategoria = normalizeSubcategoria(
          field === 'subcategoria' ? newValue : (resolvedL2Slug ?? snapshot.subcategoria),
        )

        // Tenta achar regra existente pra incrementar correction_count
        const { data: existing } = await supabase
          .from('classification_rules')
          .select('id, correction_count')
          .eq('organization_id', organization_id)
          .eq('keyword', keyword)
          .eq('tipo', tipo)
          .maybeSingle()

        if (existing) {
          await supabase
            .from('classification_rules')
            .update({
              categoria: finalCategoria,
              subcategoria: finalSubcategoria,
              tipo_aprendido: tipo,
              correction_count: ((existing as any).correction_count || 0) + 1,
              last_corrected_at: new Date().toISOString(),
              source: 'manual',
            })
            .eq('id', (existing as any).id)
        } else {
          await supabase.from('classification_rules').insert({
            keyword,
            organization_id,
            user_id: snapshot.user_id || user_id,
            categoria: finalCategoria,
            subcategoria: finalSubcategoria,
            tipo,
            tipo_aprendido: tipo,
            correction_count: 1,
            last_corrected_at: new Date().toISOString(),
            source: 'manual',
          })
        }
        console.log(`[execute] 📚 learned via WhatsApp: "${keyword}" → ${finalCategoria}${finalSubcategoria ? '/' + finalSubcategoria : ''} (${tipo})`)
      }
    } catch (e) {
      console.warn('[execute] change_category rule learn failed:', (e as Error).message)
    }

    // Helper local de capitalize pra display amigável ("pessoal" → "Pessoal")
    const cap = (s: string | null | undefined): string | null => {
      if (!s) return null
      const t = String(s).trim()
      if (!t) return null
      return t.charAt(0).toUpperCase() + t.slice(1)
    }

    // Valores finais pra render (com display capitalizado)
    const finalCategoriaSlug = field === 'categoria' ? newValue : oldCategoriaSlug
    const finalSubcategoriaSlug =
      field === 'subcategoria' ? newValue : (resolvedL2Slug ?? null)

    return {
      ok: true,
      kind: 'action_done',
      data: {
        action: 'change_category',
        field,
        new_value: newValue,
        description: snapshot.descricao,
        amount: snapshot.valor,
        // Antes → Depois (display-ready)
        user_term: userRef || null,
        old_category_display: cap(oldCategoriaSlug),
        old_subcategory_display: cap(oldSubcategoriaSlug),
        new_category_display: cap(finalCategoriaSlug),
        new_subcategory_display: cap(resolvedL2Display ?? finalSubcategoriaSlug),
      },
    }
  }

  // ─── edit_last_field ───────────────────────────────────────────────────────
  // Correção textual de qualquer campo do último lançamento ("a descrição
  // está errada, deveria ser PRO LAR", "muda o valor pra 80", "joga no Nubank").
  if (intent.action === 'edit_last_field') {
    if (!phone) return { ok: false, kind: 'error', error: 'edit_last_field_no_phone' }

    const payload = (intent.payload || {}) as Record<string, unknown>
    const field = String(payload.field ?? '').toLowerCase().trim()
    const rawValue = payload.value ?? payload.new_value
    const newValueStr = rawValue == null ? '' : String(rawValue).trim()

    if (!field || !newValueStr) {
      return { ok: false, kind: 'error', error: 'edit_last_field_missing_field_or_value' }
    }

    const { data: state } = await supabase
      .from('whatsapp_conversation_state')
      .select('last_entry_id, last_entry_table, last_entry_snapshot, expires_at')
      .eq('phone', phone)
      .maybeSingle()

    if (!state || !state.last_entry_id || !state.last_entry_table) {
      return { ok: false, kind: 'error', error: 'edit_last_field_no_recent_entry' }
    }
    if (new Date(state.expires_at).getTime() < Date.now()) {
      return { ok: false, kind: 'error', error: 'edit_last_field_window_expired' }
    }

    const snapshot = state.last_entry_snapshot || {}
    const updates: Record<string, unknown> = {}
    let learnableField: 'description' | 'category' | 'subcategory' | null = null
    let oldValueForRender: string | undefined
    let displayValueForRender: string = newValueStr

    switch (field) {
      case 'description':
      case 'descricao':
        updates.descricao = newValueStr
        oldValueForRender = snapshot.descricao ?? undefined
        learnableField = 'description'
        break
      case 'category':
      case 'categoria':
        // Defer resolution to the post-switch block (uses findClosestCategoryOrSubcategory)
        updates.categoria = newValueStr
        updates.subcategoria = null
        oldValueForRender = snapshot.categoria ?? undefined
        learnableField = 'category'
        break
      case 'subcategory':
      case 'subcategoria':
        // Defer resolution to the post-switch block
        updates.subcategoria = newValueStr
        oldValueForRender = snapshot.subcategoria ?? undefined
        learnableField = 'subcategory'
        break
      case 'amount':
      case 'valor': {
        const num = Number(String(newValueStr).replace(',', '.').replace(/[^\d.]/g, ''))
        if (!Number.isFinite(num) || num <= 0) {
          return { ok: false, kind: 'error', error: 'edit_last_field_invalid_amount' }
        }
        updates.valor = num
        oldValueForRender = snapshot.valor != null ? String(snapshot.valor) : undefined
        displayValueForRender = `R$ ${num.toFixed(2).replace('.', ',')}`
        break
      }
      case 'card':
      case 'cartao':
      case 'cartão': {
        // Resolve cartão e recalcula billing_month + data_vencimento
        const { data: card } = await supabase
          .from('credit_cards')
          .select('id, name, closing_day, due_day')
          .eq('organization_id', organization_id)
          .ilike('name', `%${newValueStr}%`)
          .eq('is_active', true)
          .maybeSingle()
        if (!card?.id) {
          return { ok: false, kind: 'error', error: 'edit_last_field_card_not_found' }
        }
        // Pega data da compra atual pra recalcular
        const { data: currentRow } = await supabase
          .from(state.last_entry_table)
          .select('data_compra, data_vencimento')
          .eq('id', state.last_entry_id)
          .maybeSingle()
        const purchaseDate = currentRow?.data_compra || currentRow?.data_vencimento || todayISO()
        const resolved = resolveCardDueDate({
          purchaseDate,
          closingDay: (card as any).closing_day,
          dueDay: (card as any).due_day,
        })
        updates.credit_card_id = (card as any).id
        updates.billing_month = resolved.billing_month
        updates.data_vencimento = resolved.data_vencimento
        updates.forma_pagamento = 'credito'
        oldValueForRender = snapshot.card_name ?? undefined
        displayValueForRender = (card as any).name
        break
      }
      case 'installments':
      case 'parcelas':
      case 'parcelado':
      case 'amount_mode': {
        // Fix 57 — Converte "à vista (1x)" em "parcelado (Nx)" inline.
        // Caso real: foto da notificação Nubank R$ 1.668 + legenda "foi em 12x".
        //
        // Plano 02/08 — parcelamento NÃO exige cartão de crédito. Conta a pagar
        // (ou a receber) comum vira série por vencimento mensal. Espelho
        // despesa ↔ receita conforme a regra de paridade.
        const isIncomeSeries = state.last_entry_table === 'contas_receber'
        const seriesTable = isIncomeSeries ? 'contas_receber' : 'contas_pagar'
        if (state.last_entry_table !== 'contas_pagar' && !isIncomeSeries) {
          return {
            ok: false,
            kind: 'error',
            error: 'edit_last_field_installments_unsupported_entity',
          }
        }
        const nRaw = Number(String(newValueStr).replace(/[^\d]/g, ''))
        if (!Number.isInteger(nRaw) || nRaw < 2 || nRaw > 36) {
          return {
            ok: false,
            kind: 'error',
            error: 'edit_last_field_installments_out_of_range',
          }
        }

        // Lê o lançamento atual (tem que ser pendente, parcela_atual 1 ou null)
        const selectCols = isIncomeSeries
          ? 'id, valor, descricao, categoria, subcategoria, data_vencimento, parcela_atual, total_parcelas, recurrence_group_id, status, user_id, organization_id'
          : 'id, valor, descricao, categoria, subcategoria, data_compra, data_vencimento, credit_card_id, billing_month, parcela_atual, total_parcelas, recurrence_group_id, status, user_id, organization_id, forma_pagamento'
        const { data: currentRow } = await supabase
          .from(seriesTable)
          .select(selectCols)
          .eq('id', state.last_entry_id)
          .maybeSingle()
        if (!currentRow) {
          return { ok: false, kind: 'error', error: 'edit_last_field_entry_not_found' }
        }
        const row = currentRow as Record<string, any>
        if (row.status && row.status !== 'pendente') {
          return {
            ok: false,
            kind: 'error',
            error: 'edit_last_field_installments_already_paid',
          }
        }
        if (row.parcela_atual && row.parcela_atual > 1) {
          return {
            ok: false,
            kind: 'error',
            error: 'edit_last_field_installments_not_head',
          }
        }

        const valorTotal = Number(row.valor)
        if (!Number.isFinite(valorTotal) || valorTotal <= 0) {
          return { ok: false, kind: 'error', error: 'edit_last_field_installments_invalid_total' }
        }
        const perInstallment = Math.round((valorTotal / nRaw) * 100) / 100
        const lastInstallment = +(valorTotal - perInstallment * (nRaw - 1)).toFixed(2)

        // Cartão é OPCIONAL: com cartão, janela de fatura; sem cartão,
        // vencimento mensal a partir da parcela 1.
        const cardId: string | null = row.credit_card_id ?? null
        let closingDay: number | undefined
        let dueDay: number | undefined
        let cardName = snapshot.card_name ?? ''
        if (cardId) {
          const { data: card } = await supabase
            .from('credit_cards')
            .select('id, name, closing_day, due_day')
            .eq('id', cardId)
            .maybeSingle()
          closingDay = (card as any)?.closing_day
          dueDay = (card as any)?.due_day
          cardName = (card as any)?.name ?? cardName
        }
        const purchaseDate = row.data_compra || row.data_vencimento || todayISO()
        const baseDueDate = row.data_vencimento || purchaseDate

        const groupId = row.recurrence_group_id || crypto.randomUUID()

        // Atualiza linha original = parcela 1/N
        const headUpdates: Record<string, unknown> = {
          valor: perInstallment,
          parcela_atual: 1,
          total_parcelas: nRaw,
          recurrence_group_id: groupId,
          recorrente: true,
          recurrence_frequency: 'mensal',
        }
        const { error: headErr } = await supabase
          .from(seriesTable)
          .update(headUpdates)
          .eq('id', row.id)
        if (headErr) return { ok: false, kind: 'error', error: headErr.message }

        // Materializa parcelas 2..N, pulando faturas já fechadas/pagas no mesmo cartão
        let created = 0
        let skippedClosed = 0
        for (let i = 1; i < nRaw; i++) {
          let vencimento: string
          let billingMonth: string | null = null
          if (cardId) {
            const resolved = resolveCardDueDate({
              purchaseDate: addMonths(purchaseDate, i),
              closingDay,
              dueDay,
            })
            vencimento = resolved.data_vencimento
            billingMonth = resolved.billing_month

            // Guard: pula se já existe lançamento PAGO nessa fatura/cartão
            const { data: paidInBilling } = await supabase
              .from('contas_pagar')
              .select('id')
              .eq('organization_id', row.organization_id)
              .eq('credit_card_id', cardId)
              .eq('billing_month', billingMonth)
              .eq('status', 'pago')
              .limit(1)
            if (paidInBilling && paidInBilling.length > 0) {
              skippedClosed++
              continue
            }
          } else {
            vencimento = addMonths(baseDueDate, i)
          }

          const isLast = i === nRaw - 1
          const valorParcela = isLast ? lastInstallment : perInstallment

          const insertRow: Record<string, unknown> = {
            user_id: row.user_id,
            organization_id: row.organization_id,
            descricao: row.descricao,
            valor: valorParcela,
            data_vencimento: vencimento,
            categoria: row.categoria,
            subcategoria: row.subcategoria,
            parcela_atual: i + 1,
            total_parcelas: nRaw,
            recurrence_group_id: groupId,
            recorrente: true,
            recurrence_frequency: 'mensal',
            status: 'pendente',
            auto_generated: true,
          }
          if (!isIncomeSeries) {
            insertRow.data_compra = purchaseDate
            insertRow.credit_card_id = cardId
            insertRow.billing_month = billingMonth
            insertRow.forma_pagamento = row.forma_pagamento || (cardId ? 'credito' : null)
          }

          const { error: insErr } = await supabase.from(seriesTable).insert(insertRow)
          if (insErr) {
            console.warn('[edit_installments] insert failed', i + 1, insErr.message)
            continue
          }
          created++
        }

        // Atualiza snapshot
        try {
          await supabase
            .from('whatsapp_conversation_state')
            .update({
              last_entry_snapshot: {
                ...snapshot,
                valor: perInstallment,
                total_parcelas: nRaw,
                parcela_atual: 1,
                recurrence_group_id: groupId,
              },
            })
            .eq('phone', phone)
        } catch (_e) { /* non-fatal */ }

        console.log('[edit_last_field_executed]', JSON.stringify({
          field: 'installments',
          table: seriesTable,
          with_card: Boolean(cardId),
          entry_id: state.last_entry_id,
          total_parcelas: nRaw,
          per_installment: perInstallment,
          last_installment: lastInstallment,
          created,
          skipped_closed: skippedClosed,
        }))

        return {
          ok: true,
          kind: 'action_done',
          data: {
            action: 'edit_last_field',
            field: 'installments',
            new_value: String(nRaw),
            description: row.descricao,
            total_parcelas: nRaw,
            per_installment: perInstallment,
            last_installment: lastInstallment,
            total_amount: valorTotal,
            created,
            skipped_closed: skippedClosed,
            card_name: cardName,
            entry_type: isIncomeSeries ? 'income' : 'expense',
          },
        }
      }
      default:
        console.log('[intent_action_not_implemented]', JSON.stringify({
          action: intent.action,
          field,
          reason: 'unknown_field',
        }))
        return {
          ok: false,
          kind: 'unsupported',
          error: `edit_last_field_unknown_field:${field}`,
          data: { action: intent.action, field },
        }
    }

    // ── Resolução L1+L2 contra catálogo do org (Invariante 11) ──
    // Quando o usuário corrige categoria/subcategoria via "Categoria, X" /
    // "Subcategoria, Y", o input bruto pode ser na verdade uma L2 de outra L1
    // (ex.: "agua" → Casa › Água). Usa fuzzy match contra org pra resolver
    // L1+L2 antes do UPDATE — evita gravar "agua" como L1 fantasma e dá
    // recibo claro com hierarquia.
    type CatResolution = {
      field: 'categoria' | 'subcategoria'
      newCategoriaSlug: string | null
      newSubcategoriaSlug: string | null
      newCategoriaDisplay: string | null
      newSubcategoriaDisplay: string | null
      oldCategoriaDisplay: string | null
      oldSubcategoriaDisplay: string | null
      // Modo pro recibo decidir o hint de transparência
      mode: 'l2_inferred' | 'only_l2_changed' | 'l1_changed' | 'l1_with_l2' | 'unmatched_kept_raw'
    }
    let categoryResolution: CatResolution | null = null

    const cap = (s: string | null | undefined): string | null => {
      if (!s) return null
      const t = String(s).trim()
      if (!t) return null
      return t.charAt(0).toUpperCase() + t.slice(1)
    }

    if (learnableField === 'category' || learnableField === 'subcategory') {
      try {
        const orgCats = await getOrgCategories(supabase, organization_id)
        const tipo = state.last_entry_table === 'contas_receber' ? 'receber' : 'pagar'
        const cats: OrgCategoryLite[] = (tipo === 'receber'
          ? orgCats.incomeCategories
          : orgCats.expenseCategories
        ).map((c) => ({ nome: c.nome, slug: c.slug }))
        const subs: OrgSubcategoryLite[] = []
        for (const [catNome, list] of Object.entries(orgCats.subcategoriesByCategory)) {
          // Só inclui subs cuja categoria-pai existe no tipo correto
          if (cats.some((c) => c.nome === catNome)) {
            for (const s of list) subs.push({ nome: s.nome, categoria: catNome, slug: s.slug })
          }
        }

        const match = findClosestCategoryOrSubcategory(newValueStr, cats, subs)
        const oldCatSlug = String(snapshot.categoria ?? '').trim() || null
        const oldSubSlug = String(snapshot.subcategoria ?? '').trim() || null

        if (match.score >= AUTO_APPLY_THRESHOLD && match.matched_category_slug) {
          const newCatSlug = match.matched_category_slug.toLowerCase()
          const newSubName = match.matched_subcategory_name
          let newSubSlug: string | null = null
          if (newSubName) {
            const subRow = subs.find((s) => s.nome === newSubName)
            newSubSlug = subRow?.slug || normalizeSubcategoria(newSubName)
          }

          // Reescreve updates pra refletir L1+L2 resolvidos
          if (learnableField === 'category') {
            updates.categoria = newCatSlug
            updates.subcategoria = newSubSlug
          } else {
            // subcategoria — só ajusta L2; se o usuário mencionou uma sub de
            // outra L1, também troca a L1 pra manter coerência.
            updates.subcategoria = newSubSlug
            if (newCatSlug !== (oldCatSlug || '').toLowerCase()) {
              updates.categoria = newCatSlug
            }
          }

          // Decide modo pro hint
          let mode: CatResolution['mode']
          const l1Changed = newCatSlug !== (oldCatSlug || '').toLowerCase()
          const isSubMatch =
            match.via === 'exact_subcategory' ||
            match.via === 'subcategory_substring' ||
            match.via === 'subcategory_fuzzy' ||
            match.via === 'synonym'
          if (learnableField === 'subcategory') {
            mode = l1Changed ? 'l1_with_l2' : 'only_l2_changed'
          } else if (isSubMatch && newSubName) {
            // User pediu "categoria" mas digitou nome de subcategoria
            mode = 'l2_inferred'
          } else if (l1Changed && newSubName) {
            mode = 'l1_with_l2'
          } else {
            mode = 'l1_changed'
          }

          categoryResolution = {
            field: learnableField === 'subcategory' ? 'subcategoria' : 'categoria',
            newCategoriaSlug: newCatSlug,
            newSubcategoriaSlug: newSubSlug,
            newCategoriaDisplay: match.matched_category_name || cap(newCatSlug),
            newSubcategoriaDisplay: newSubName ?? null,
            oldCategoriaDisplay: cap(oldCatSlug),
            oldSubcategoriaDisplay: cap(oldSubSlug),
            mode,
          }
        } else {
          // Nada bateu acima do threshold — mantém comportamento legado
          // (grava o texto cru) mas sinaliza pro recibo ser honesto.
          categoryResolution = {
            field: learnableField === 'subcategory' ? 'subcategoria' : 'categoria',
            newCategoriaSlug: learnableField === 'category' ? newValueStr : oldCatSlug,
            newSubcategoriaSlug: learnableField === 'subcategory' ? newValueStr : null,
            newCategoriaDisplay: cap(learnableField === 'category' ? newValueStr : oldCatSlug),
            newSubcategoriaDisplay: cap(learnableField === 'subcategory' ? newValueStr : null),
            oldCategoriaDisplay: cap(oldCatSlug),
            oldSubcategoriaDisplay: cap(oldSubSlug),
            mode: 'unmatched_kept_raw',
          }
        }
        console.log('[edit_last_field_category_resolution]', JSON.stringify({
          input: newValueStr,
          match_score: match.score,
          match_via: match.via,
          resolved_l1: categoryResolution.newCategoriaSlug,
          resolved_l2: categoryResolution.newSubcategoriaSlug,
          mode: categoryResolution.mode,
        }))
      } catch (e) {
        console.warn('[edit_last_field] category resolution failed:', (e as Error).message)
      }
    }

    const { error: updErr } = await supabase
      .from(state.last_entry_table)
      .update(updates)
      .eq('id', state.last_entry_id)

    if (updErr) return { ok: false, kind: 'error', error: updErr.message }

    // Atualiza snapshot
    try {
      const snapshotUpdates: Record<string, unknown> = { ...snapshot, ...updates }
      if (field === 'card' || field === 'cartao' || field === 'cartão') {
        snapshotUpdates.card_name = displayValueForRender
      }
      await supabase
        .from('whatsapp_conversation_state')
        .update({ last_entry_snapshot: snapshotUpdates })
        .eq('phone', phone)
    } catch (_e) { /* non-fatal */ }

    // Aprende regra de classificação somente para campos que fazem sentido aprender
    if (learnableField === 'category' || learnableField === 'subcategory' || learnableField === 'description') {
      try {
        const keyword = extractKeyword(snapshot.descricao, snapshot.descricao)
        if (keyword) {
          const tipo = state.last_entry_table === 'contas_receber' ? 'receber' : 'pagar'
          // Usa valores resolvidos (L1+L2) quando disponíveis — evita gravar
          // regra com slug fantasma tipo categoria='agua'.
          const finalCategoria = categoryResolution
            ? (categoryResolution.newCategoriaSlug || snapshot.categoria || 'outros')
            : (learnableField === 'category' ? newValueStr : (snapshot.categoria || 'outros'))
          const finalSubcategoria = normalizeSubcategoria(
            categoryResolution
              ? categoryResolution.newSubcategoriaSlug
              : (learnableField === 'subcategory' ? newValueStr : snapshot.subcategoria),
          )
          const { data: existing } = await supabase
            .from('classification_rules')
            .select('id, correction_count')
            .eq('organization_id', organization_id)
            .eq('keyword', keyword)
            .eq('tipo', tipo)
            .maybeSingle()
          if (existing) {
            await supabase
              .from('classification_rules')
              .update({
                categoria: finalCategoria,
                subcategoria: finalSubcategoria,
                tipo_aprendido: tipo,
                correction_count: ((existing as any).correction_count || 0) + 1,
                last_corrected_at: new Date().toISOString(),
                source: 'manual',
              })
              .eq('id', (existing as any).id)
          } else {
            await supabase.from('classification_rules').insert({
              keyword,
              organization_id,
              user_id: snapshot.user_id || user_id,
              categoria: finalCategoria,
              subcategoria: finalSubcategoria,
              tipo,
              tipo_aprendido: tipo,
              correction_count: 1,
              last_corrected_at: new Date().toISOString(),
              source: 'manual',
            })
          }
        }
      } catch (e) {
        console.warn('[execute] edit_last_field rule learn failed:', (e as Error).message)
      }
    }

    console.log('[edit_last_field_executed]', JSON.stringify({
      field,
      old: oldValueForRender,
      new: displayValueForRender,
      table: state.last_entry_table,
      entry_id: state.last_entry_id,
      resolution_mode: categoryResolution?.mode ?? null,
    }))

    // Categoria/subcategoria → render como change_category (hierarquia + hint)
    if (categoryResolution) {
      return {
        ok: true,
        kind: 'action_done',
        data: {
          action: 'change_category',
          field: categoryResolution.field,
          new_value: categoryResolution.newCategoriaDisplay || newValueStr,
          user_term: newValueStr,
          description: snapshot.descricao,
          amount: snapshot.valor,
          old_category_display: categoryResolution.oldCategoriaDisplay,
          old_subcategory_display: categoryResolution.oldSubcategoriaDisplay,
          new_category_display: categoryResolution.newCategoriaDisplay,
          new_subcategory_display: categoryResolution.newSubcategoriaDisplay,
          resolution_mode: categoryResolution.mode,
        },
      }
    }

    return {
      ok: true,
      kind: 'action_done',
      data: {
        action: 'edit_last_field',
        field,
        new_value: displayValueForRender,
        old_value: oldValueForRender,
        description: snapshot.descricao,
      },
    }
  }

  // ─── change_card ───────────────────────────────────────────────────────────
  // Atalho específico pra trocar cartão do último lançamento ("muda pro Nubank").
  // Internamente reusa edit_last_field com field=card.
  if (intent.action === 'change_card') {
    const cardName = String((intent.payload as any)?.value ?? (intent.payload as any)?.new_value ?? '').trim()
    if (!cardName) {
      return { ok: false, kind: 'error', error: 'change_card_missing_value' }
    }
    return executeAction(input, {
      ...intent,
      action: 'edit_last_field',
      payload: { field: 'card', value: cardName },
    } as ActionIntent)
  }

  // ─── edit_batch_item_field ────────────────────────────────────────────────
  // ANTI-ALUCINAÇÃO (Step 8.1 Frente B): NUNCA aplica edição em lote sem
  // EXATAMENTE 1 match no batch_draft. Resolve target_item_hint contra:
  //   - posição "#N" / "N" / "primeiro|segundo|terceiro..." / "último"
  //   - nome do cartão (card_name)
  //   - contraparte (counterparty_name)
  //   - descrição (substring)
  //   - valor exato (com tolerância de R$ 0,50)
  // Resultado:
  //   - 1 match → devolve clarification_needed pedindo ao pipeline-v2 que
  //     escale pra Magic Link complex_edit (3+ itens) ou aplique a edição
  //     localmente (não-implementado ainda; primeira fase só anti-alucinação).
  //   - 0 matches → clarification_needed, reason=batch_target_not_found
  //   - 2+ matches → clarification_needed, reason=batch_target_ambiguous
  if (intent.action === 'edit_batch_item_field') {
    const payload = (intent.payload || {}) as Record<string, any>
    const hint = String(payload.target_item_hint ?? '').trim().toLowerCase()
    if (!phone) {
      return { ok: false, kind: 'error', error: 'edit_batch_no_phone' }
    }
    const { readState } = await import('../../../_shared/whatsappInterceptor.ts')
    const state = await readState(supabase, phone)
    const draft = (state?.menu_payload as any)?.batch_draft as { items?: any[] } | undefined
    const items: any[] = Array.isArray(draft?.items) ? draft!.items! : []
    if (items.length === 0) {
      return {
        ok: false,
        kind: 'unsupported',
        data: { action: 'edit_batch_item_field' },
        error: 'edit_batch_no_active_draft',
      }
    }
    const matches = resolveBatchTargetMatches(items, hint)
    if (matches.length === 1) {
      // Fix 32 — DIRECT-APPLY pra campos seguros. Antes escalava TUDO pra Magic
      // Link, agora aplicamos no draft direto pra "item 2 é alimentação",
      // "muda o do Inter pra 100", "cancela o terceiro" etc.
      // Magic Link continua reservado pra campos pesados (card swap, due_date)
      // e pra cenários de 3+ campos no mesmo turno (já tratados em outros paths).
      const field = String(payload.field ?? '').trim()
      if (isSafeBatchEditField(field) && organization_id && phone) {
        const result = await applyBatchDraftEdit({
          supabase,
          organization_id,
          phone,
          draft: draft!,
          index: matches[0].index,
          field,
          value: payload.value,
        })

        // Fix 37 — composite "categoria > sub": se a pré-rota detectou um valor
        // de subcategoria embutido e o apply de category sucedeu, encadeia um
        // 2º apply pra subcategoria. Falha aqui é silenciosa (cai no
        // pending_subcategory normal do auto-resolve).
        if (result.ok && field === 'category' && payload.pending_subcategory_value) {
          try {
            const { readState: _rs } = await import('../../../_shared/whatsappInterceptor.ts')
            const freshState = await _rs(supabase, phone)
            const freshDraft = (freshState?.menu_payload as any)?.batch_draft as { items?: any[] } | undefined
            if (freshDraft) {
              const sub = await applyBatchDraftEdit({
                supabase,
                organization_id,
                phone,
                draft: freshDraft,
                index: matches[0].index,
                field: 'subcategory',
                value: String(payload.pending_subcategory_value),
              })
              if (sub.ok) {
                // Sub aplicada — atualiza after pra refletir L1 › L2.
                result.after = sub.after
                result.subcategory_auto_resolved = undefined
                result.pending_subcategory = undefined
                console.info('[batch_composite_cat_sub_applied]', JSON.stringify({
                  index: matches[0].index, cat_after: sub.after,
                }))
              }
            }
          } catch (e) {
            console.warn('[batch_composite_cat_sub_failed]', (e as Error).message)
          }
        }

        if (result.ok) {
          return {
            ok: true,
            kind: 'action_done',
            data: {
              action: 'edit_batch_item_field',
              field: result.field,
              item_index: matches[0].index,
              item_label: result.item_label,
              before: result.before,
              after: result.after,
              removed: result.removed === true,
              remaining_count: result.remaining_count,
              // Fix 37 — extras: caller (render) decide se mostra microergunta
              // de subcategoria, badge de auto-resolve ou aviso de smart-fallback.
              pending_subcategory: result.pending_subcategory,
              subcategory_auto_resolved: result.subcategory_auto_resolved,
              smart_fallback: result.smart_fallback,
            },
          }
        }
        // Falha de validação (categoria fora do catálogo, valor inválido, etc).
        // Não escalamos — devolvemos clarification pra IA pedir confirmação.
        console.warn('[edit_batch_direct_apply_failed]', JSON.stringify({
          field, error: result.error, index: matches[0].index,
        }))
        return {
          ok: false,
          kind: 'unsupported',
          data: {
            action: 'edit_batch_item_field',
            reason: 'batch_edit_validation_failed',
            field,
            error: result.error,
            item_index: matches[0].index,
            item_label: result.item_label,
          },
          error: result.error || 'batch_edit_validation_failed',
        }
      }
      // Campo FORA da whitelist (card, due_date, billing_month, type) — segue
      // escalando pra Magic Link. Trocar cartão recalcula billing_month de N
      // parcelas; risco alto pra aplicar inline.
      return {
        ok: false,
        kind: 'unsupported',
        data: {
          action: 'edit_batch_item_field',
          resolved_index: matches[0].index,
          resolved_item: matches[0].item,
          field,
          value: payload.value,
          reason: 'batch_edit_resolved_escalate_to_app',
          item_count: items.length,
        },
        error: 'edit_batch_resolved_escalate',
      }
    }
    return {
      ok: false,
      kind: 'unsupported',
      data: {
        action: 'edit_batch_item_field',
        reason: matches.length === 0 ? 'batch_target_not_found' : 'batch_target_ambiguous',
        hint,
        candidates: matches.length > 0
          ? matches.map((m: BatchTargetMatch) => ({ index: m.index, label: m.label }))
          : items.map((it: any, idx: number) => ({
              index: idx,
              label: formatBatchItemLabel(it, idx),
            })),
        item_count: items.length,
      },
      error: matches.length === 0 ? 'batch_target_not_found' : 'batch_target_ambiguous',
    }
  }

  // ─── recategorize_recent (Step 8.5) ─────────────────────────────────────
  // Recategoriza UM ou VÁRIOS lançamentos recentes em uma só mensagem.
  // Escopos: last | last_n | by_supplier | by_card | by_day.
  // Aprende silenciosamente (classification_rules) e expõe janela de undo (60s).
  if (intent.action === 'recategorize_recent') {
    if (!phone) return { ok: false, kind: 'error', error: 'recategorize_no_phone' }
    const payload = (intent.payload || {}) as Record<string, any>
    const scope = String(payload.scope ?? 'last').toLowerCase()
    const newCategoryRaw = String(payload.new_category ?? '').trim()
    let newSubcategory = String(payload.new_subcategory ?? '').trim()
    if (!newCategoryRaw && !newSubcategory) {
      return { ok: false, kind: 'error', error: 'recategorize_missing_target' }
    }

    // Fix 43.9 — Caso B (vice-versa): usuário disse SÓ a subcategoria
    // ("coloca em bike", "põe em mercado") sem citar a categoria-pai.
    // Sobe a árvore: procura subcategoria(s) cujo nome/slug bate com o termo.
    //  - 1 match único → resolve cat+sub automático.
    //  - 2+ matches em pais diferentes → microergunta NLP (sem menu numerado).
    let newCategory = newCategoryRaw
    let resolvedSubFromMatch: string | null = null
    if (!newCategoryRaw && newSubcategory) {
      try {
        const orgCatsB = await getOrgCategories(supabase, organization_id)
        const allSubs = Object.values(orgCatsB.subcategoriesByCategory).flat()
        const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()
        const target = norm(newSubcategory)
        const allCatsLite = [...orgCatsB.expenseCategories, ...orgCatsB.incomeCategories]
        const matches = allSubs.filter((s: any) => {
          const ns = norm(s.nome || '')
          const sl = norm(s.slug || '')
          return ns === target || sl === target || ns.includes(target) || target.includes(ns)
        })
        // Reduz a (sub, parentName) únicos pra avaliar ambiguidade no nível pai.
        const seen = new Map<string, { sub: any; parent: any }>()
        for (const s of matches as any[]) {
          const parent = allCatsLite.find((c: any) =>
            c.nome.toLowerCase() === String(s.categoria).toLowerCase() ||
            c.slug.toLowerCase() === String(s.categoria).toLowerCase(),
          )
          if (!parent) continue
          const key = `${parent.slug}|${(s.slug || s.nome).toLowerCase()}`
          if (!seen.has(key)) seen.set(key, { sub: s, parent })
        }
        const uniq = Array.from(seen.values())

        if (uniq.length === 1) {
          newCategory = uniq[0].parent.nome
          resolvedSubFromMatch = uniq[0].sub.nome
          newSubcategory = '' // marca como já resolvido pra evitar dupla aplicação
          console.log('[recategorize_recent][sub_only_resolved]', JSON.stringify({
            term: payload.new_subcategory, parent: uniq[0].parent.nome, sub: uniq[0].sub.nome,
          }))
        } else if (uniq.length >= 2) {
          // Microergunta NLP — texto livre, sem menu numerado (NLP-first).
          const opts = uniq.slice(0, 4).map((u) => `*${u.parent.nome} › ${u.sub.nome}*`).join(' ou ')
          console.log('[recategorize_recent][sub_only_ambiguous]', JSON.stringify({
            term: payload.new_subcategory, count: uniq.length,
          }))
          return {
            ok: true,
            kind: 'clarification',
            data: {
              action: 'recategorize_recent_clarify_category',
              question: `Achei *"${payload.new_subcategory}"* em mais de uma categoria sua. É ${opts}?\n\n_Me diz com suas palavras qual é (ex.: "moradia", "a primeira")._`,
              original_request: payload.new_subcategory,
            },
          }
        }
        // 0 matches → segue fluxo normal abaixo (vai cair em "categoria não encontrada")
      } catch (e) {
        console.warn('[recategorize_recent] sub-only lookup failed:', (e as Error).message)
      }
    }

    // Fix 43.10 — Pré-passo Caso B ESTENDIDO: o termo cru pode ter vindo
    // como `new_category` mesmo sendo nome/abreviação de subcategoria
    // (ex.: "Colocar em bike" → parser extrai new_category="bike", mas existe
    // sub `Lazer › Bicicleta`). Tenta sub-only lookup ANTES do fuzzy de categoria.
    // Se casar 1 sub única no org, promove cat+sub e pula o fuzzy.
    if (newCategoryRaw && !resolvedSubFromMatch) {
      try {
        const orgCatsP = await getOrgCategories(supabase, organization_id)
        const allSubsP = Object.values(orgCatsP.subcategoriesByCategory).flat()
        const allCatsLiteP = [...orgCatsP.expenseCategories, ...orgCatsP.incomeCategories]
        const normP = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()
        const targetP = normP(newCategoryRaw)
        // Não dispara se o termo bate com uma CATEGORIA do org (deixa o fuzzy de categoria decidir).
        const isCatMatch = allCatsLiteP.some((c: any) => normP(c.nome) === targetP || normP(c.slug) === targetP)
        if (!isCatMatch && targetP.length >= 3) {
          const matchesP = (allSubsP as any[]).filter((s: any) => {
            const ns = normP(s.nome || '')
            const sl = normP(s.slug || '')
            if (ns === targetP || sl === targetP) return true
            if (ns.includes(targetP) || targetP.includes(ns)) return true
            // prefix-match para abreviações (bike↔bicicleta, academ↔academia)
            const prefLen = Math.min(ns.length, targetP.length)
            let i = 0
            while (i < prefLen && ns[i] === targetP[i]) i++
            return i >= 4
          })
          const seenP = new Map<string, { sub: any; parent: any }>()
          for (const s of matchesP) {
            const parent = allCatsLiteP.find((c: any) =>
              c.nome.toLowerCase() === String(s.categoria).toLowerCase() ||
              c.slug.toLowerCase() === String(s.categoria).toLowerCase(),
            )
            if (!parent) continue
            const key = `${parent.slug}|${(s.slug || s.nome).toLowerCase()}`
            if (!seenP.has(key)) seenP.set(key, { sub: s, parent })
          }
          const uniqP = Array.from(seenP.values())
          if (uniqP.length === 1) {
            newCategory = uniqP[0].parent.nome
            resolvedSubFromMatch = uniqP[0].sub.nome
            console.log('[recategorize_recent][prematch_sub_promoted]', JSON.stringify({
              term: newCategoryRaw, parent: uniqP[0].parent.nome, sub: uniqP[0].sub.nome,
            }))
          } else if (uniqP.length >= 2) {
            const optsP = uniqP.slice(0, 4).map((u) => `*${u.parent.nome} › ${u.sub.nome}*`).join(' ou ')
            console.log('[recategorize_recent][prematch_sub_ambiguous]', JSON.stringify({
              term: newCategoryRaw, count: uniqP.length,
            }))
            return {
              ok: true,
              kind: 'clarification',
              data: {
                action: 'recategorize_recent_clarify_category',
                question: `Achei *"${newCategoryRaw}"* em mais de uma categoria sua. É ${optsP}?\n\n_Me diz com suas palavras qual é._`,
                original_request: newCategoryRaw,
              },
            }
          }
        }
      } catch (e) {
        console.warn('[recategorize_recent] prematch sub-lookup failed:', (e as Error).message)
      }
    }

    // Fix 43.5 — Validação ESTENDIDA: categorias + subcategorias + IA fallback.
    // Evita "0 lançamentos recategorizados" silencioso E cobre termos como "bike",
    // "academia" que existem como subcategoria ou precisam de mapeamento semântico.
    if (newCategoryRaw && !resolvedSubFromMatch) {
      try {
        // Fix 43.7 — getOrgCategories devolve OBJETO, não array.
        // Antes do 43.7 isso quebrava silenciosamente (try/catch engolia .map crash)
        // e gravava `categoria: "<termo cru>"` no banco. Agora usa a estrutura correta.
        const orgCats = await getOrgCategories(supabase, organization_id)
        const orgCatsLite: OrgCategoryLite[] = [
          ...orgCats.expenseCategories,
          ...orgCats.incomeCategories,
        ].map((c) => ({ nome: c.nome, slug: c.slug }))
        const orgSubsLite: OrgSubcategoryLite[] = Object.values(orgCats.subcategoriesByCategory)
          .flat()
          .map((s) => ({ nome: s.nome, categoria: s.categoria, slug: s.slug }))
          .filter((s) => s.nome && s.categoria)

        const match = findClosestCategoryOrSubcategory(newCategoryRaw, orgCatsLite, orgSubsLite)
        if (match.score >= AUTO_APPLY_THRESHOLD) {
          newCategory = match.matched_category_name || newCategoryRaw
          if (match.matched_subcategory_name && !newSubcategory) {
            resolvedSubFromMatch = match.matched_subcategory_name
          }
          console.log(`[recategorize_recent] category_resolved: "${newCategoryRaw}" → "${newCategory}"${resolvedSubFromMatch ? ` › ${resolvedSubFromMatch}` : ''} (via ${match.via}, score ${match.score})`)
        } else if (
          match.score >= SUGGEST_THRESHOLD
          && !!match.matched_category_name
          && match.matched_category_name.trim().length >= 2
        ) {
          const subSuffix = match.matched_subcategory_name ? ` › ${match.matched_subcategory_name}` : ''
          console.log(`[recategorize_recent] category_fuzzy_clarify: "${newCategoryRaw}" → "${match.matched_category_name}${subSuffix}" (score ${match.score})`)
          return {
            ok: true,
            kind: 'clarification',
            data: {
              action: 'recategorize_recent_clarify_category',
              question: `Recategorizar pra *${match.matched_category_name}${subSuffix}*? (foi o que entendi de "${newCategoryRaw}")\n\nResponde *sim* pra confirmar ou diga a categoria certa.`,
              suggestion: { name: match.matched_category_name, slug: match.matched_category_slug, sub: match.matched_subcategory_name },
              original_request: newCategoryRaw,
            },
          }
        } else {
          // Fix 43.5 — Antes da microergunta, tenta IA semântica (1 crédito).
          console.log(`[recategorize_recent] fuzzy_failed: "${newCategoryRaw}" (top score ${match.score}) — tentando IA fallback`)
          const aiHit = await classifyCategoryWithAI(
            newCategoryRaw,
            organization_id,
            orgCatsLite.map((c) => ({ nome: c.nome, slug: c.slug })),
            orgSubsLite.map((s) => ({ nome: s.nome, categoria: s.categoria })),
            { supabase, phone: (input as any)?.phone ?? null, trace_id: (input as any)?.ctx?.trace_id ?? null },
          )
          if (aiHit && aiHit.confidence >= 0.75) {
            newCategory = aiHit.category_name
            if (aiHit.subcategory_name && !newSubcategory) {
              resolvedSubFromMatch = aiHit.subcategory_name
            }
            console.log(`[recategorize_recent] ai_resolved: "${newCategoryRaw}" → "${newCategory}"${resolvedSubFromMatch ? ` › ${resolvedSubFromMatch}` : ''} (conf ${aiHit.confidence})`)
          } else {
            console.log(`[recategorize_recent] category_not_found: "${newCategoryRaw}" — fuzzy ${match.score}, ia ${aiHit?.confidence ?? 0}`)

            // Fix 43.7 — Antes de mandar "não encontrei", checa se existe
            // SUBCATEGORIA próxima do termo (qualquer score ≥ 0.55).
            // Cobre o caso "Colocar em bike" quando a org tem `Lazer › Bicicleta`:
            // hoje a clarification ignorava a sub e oferecia só "criar categoria".
            const candSub = (() => {
              let best: { score: number; sub: OrgSubcategoryLite | null } = { score: 0, sub: null }
              const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
              const target = norm(newCategoryRaw)
              for (const s of orgSubsLite) {
                const ns = norm(s.nome)
                let sim = 0
                if (ns === target) sim = 1
                else if (ns.includes(target) || target.includes(ns)) sim = 0.85
                else if (ns.startsWith(target.slice(0, 3)) || target.startsWith(ns.slice(0, 3))) sim = 0.6
                if (sim > best.score) best = { score: sim, sub: s }
              }
              return best.score >= 0.55 ? best.sub : null
            })()

            if (candSub) {
              const parent = orgCatsLite.find(
                (c) => c.nome.toLowerCase() === candSub.categoria.toLowerCase()
                  || c.slug.toLowerCase() === candSub.categoria.toLowerCase(),
              )
              const parentName = parent?.nome ?? candSub.categoria
              console.log('[recategorize_recent][offer_existing_subcategory]', JSON.stringify({
                term: newCategoryRaw, sub: candSub.nome, parent: parentName,
              }))
              return {
                ok: true,
                kind: 'clarification',
                data: {
                  action: 'recategorize_recent_unknown_category',
                  question: [
                    `Não tenho categoria *"${newCategoryRaw}"*. Mas você tem *${parentName} › ${candSub.nome}* — é isso?`,
                    '',
                    `*1️⃣* Sim, usar *${parentName} › ${candSub.nome}*`,
                    `*2️⃣* Criar nova subcategoria *"${newCategoryRaw}"* em *${parentName}*`,
                    `*3️⃣* Criar categoria *"${newCategoryRaw}"* do zero`,
                    '',
                    `_Ou me diz a categoria certa com suas palavras._`,
                  ].join('\n'),
                  original_request: newCategoryRaw,
                  suggestion: { name: parentName, slug: parent?.slug, sub: candSub.nome },
                },
              }
            }

            const top3 = orgCatsLite.slice(0, 3).map((c, i) => `*${i + 1}* ${c.nome}`).join(' · ')
            return {
              ok: true,
              kind: 'clarification',
              data: {
                action: 'recategorize_recent_unknown_category',
                question: [
                  `Não encontrei *"${newCategoryRaw}"* nas suas categorias.`,
                  '',
                  top3 ? `Quis dizer: ${top3}?` : 'Me diz qual categoria existente devo usar.',
                  '',
                  `Ou crie agora: responda *"criar categoria ${newCategoryRaw}"*.`,
                ].join('\n'),
                original_request: newCategoryRaw,
              },
            }
          }
        }
      } catch (e) {
        console.warn('[recategorize_recent] category validation failed (proceeding):', (e as Error).message)
      }
    }
    // Se a busca resolveu uma subcategoria, aplica (sem sobrescrever explícito)
    let effectiveSubcategory = newSubcategory || resolvedSubFromMatch || ''

    // Cap defensivo: nunca toca mais de 10 itens em um shot.
    const requestedN = Math.max(1, Math.min(10, Number(payload.n ?? (scope === 'last' ? 1 : 10))))
    const cardHint = String(payload.card_hint ?? '').trim().toLowerCase()
    const supplierHint = String(payload.supplier_hint ?? '').trim().toLowerCase()
    const dayHint = String(payload.day ?? '').trim().toLowerCase()

    // Resolve dia para YYYY-MM-DD se for hoje/ontem.
    let dayISO: string | null = null
    if (dayHint) {
      const now = new Date()
      if (dayHint === 'today' || dayHint === 'hoje') {
        dayISO = now.toISOString().slice(0, 10)
      } else if (dayHint === 'yesterday' || dayHint === 'ontem') {
        const y = new Date(now.getTime() - 86400000)
        dayISO = y.toISOString().slice(0, 10)
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(dayHint)) {
        dayISO = dayHint
      }
    }

    type Cand = {
      id: string
      table: 'contas_pagar' | 'contas_receber'
      descricao: string
      counterpart: string
      categoria: string | null
      subcategoria: string | null
      valor: number
      created_at: string
      credit_card_id?: string | null
      data_vencimento?: string | null
      user_id?: string | null
    }

    let candidates: Cand[] = []

    // Fix 43.3 / 43.5 — scope='recent_batch' OU 'recent_single': IDs EXATOS gravados.
    if (scope === 'recent_batch' || scope === 'recent_single') {
      const targets = Array.isArray(payload.recent_batch_targets) ? payload.recent_batch_targets : []
      if (targets.length === 0) {
        return { ok: false, kind: 'unsupported', error: 'recategorize_no_targets' }
      }
      const pagarIds = targets.filter((t: any) => t.table === 'contas_pagar').map((t: any) => t.id).filter(Boolean)
      const receberIds = targets.filter((t: any) => t.table === 'contas_receber').map((t: any) => t.id).filter(Boolean)

      const [pagarRes, receberRes] = await Promise.all([
        pagarIds.length > 0 ? supabase
          .from('contas_pagar')
          .select('id, descricao, fornecedor, categoria, subcategoria, valor, data_vencimento, created_at, credit_card_id, user_id')
          .eq('organization_id', organization_id)
          .in('id', pagarIds)
          .neq('status', 'cancelado') : Promise.resolve({ data: [] as any[] }),
        receberIds.length > 0 ? supabase
          .from('contas_receber')
          .select('id, descricao, cliente, categoria, subcategoria, valor, data_vencimento, created_at, user_id')
          .eq('organization_id', organization_id)
          .in('id', receberIds)
          .neq('status', 'cancelado') : Promise.resolve({ data: [] as any[] }),
      ])

      candidates = [
        ...(((pagarRes as any).data || []) as any[]).map((r) => ({
          id: r.id, table: 'contas_pagar' as const, descricao: r.descricao || '', counterpart: r.fornecedor || '',
          categoria: r.categoria, subcategoria: r.subcategoria, valor: Number(r.valor || 0),
          created_at: r.created_at, credit_card_id: r.credit_card_id, data_vencimento: r.data_vencimento, user_id: r.user_id,
        })),
        ...(((receberRes as any).data || []) as any[]).map((r) => ({
          id: r.id, table: 'contas_receber' as const, descricao: r.descricao || '', counterpart: r.cliente || '',
          categoria: r.categoria, subcategoria: r.subcategoria, valor: Number(r.valor || 0),
          created_at: r.created_at, data_vencimento: r.data_vencimento, user_id: r.user_id,
        })),
      ]
      console.log(`[recategorize_recent] scope=${scope} resolved ${candidates.length}/${targets.length} targets`)
    } else {
      // Carrega últimos 20 lançamentos da org (despesas + receitas) — janela ampla
      // pra escopos por_card/por_supplier conseguirem bater além do "top 5".
      const [pagar, receber] = await Promise.all([
        supabase
          .from('contas_pagar')
          .select('id, descricao, fornecedor, categoria, subcategoria, valor, data_vencimento, created_at, credit_card_id, user_id')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .order('created_at', { ascending: false })
          .limit(20),
        supabase
          .from('contas_receber')
          .select('id, descricao, cliente, categoria, subcategoria, valor, data_vencimento, created_at, user_id')
          .eq('organization_id', organization_id)
          .neq('status', 'cancelado')
          .order('created_at', { ascending: false })
          .limit(20),
      ])

      const allItems: Cand[] = [
        ...((pagar.data || []) as any[]).map((r) => ({
          id: r.id, table: 'contas_pagar' as const, descricao: r.descricao || '', counterpart: r.fornecedor || '',
          categoria: r.categoria, subcategoria: r.subcategoria, valor: Number(r.valor || 0),
          created_at: r.created_at, credit_card_id: r.credit_card_id, data_vencimento: r.data_vencimento, user_id: r.user_id,
        })),
        ...((receber.data || []) as any[]).map((r) => ({
          id: r.id, table: 'contas_receber' as const, descricao: r.descricao || '', counterpart: r.cliente || '',
          categoria: r.categoria, subcategoria: r.subcategoria, valor: Number(r.valor || 0),
          created_at: r.created_at, data_vencimento: r.data_vencimento, user_id: r.user_id,
        })),
      ].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))

      // Resolve nome do cartão (se hint dado) → credit_card_id
      let targetCardIds: Set<string> | null = null
      if (cardHint) {
        const { data: cards } = await supabase
          .from('credit_cards')
          .select('id, name')
          .eq('organization_id', organization_id)
        const matched = ((cards || []) as any[]).filter((c) =>
          String(c.name || '').toLowerCase().includes(cardHint)
        )
        targetCardIds = new Set(matched.map((c) => c.id))
        if (targetCardIds.size === 0) {
          return { ok: false, kind: 'error', error: 'recategorize_card_not_found', data: { card_hint: cardHint } }
        }
      }

      // Filtra candidatos por escopo
      candidates = allItems
      if (scope === 'by_card' && targetCardIds) {
        candidates = candidates.filter((c) => c.credit_card_id && targetCardIds!.has(c.credit_card_id))
      }
      if (scope === 'by_supplier' && supplierHint) {
        candidates = candidates.filter((c) =>
          c.descricao.toLowerCase().includes(supplierHint) ||
          c.counterpart.toLowerCase().includes(supplierHint)
        )
      }
      if ((scope === 'by_day' || dayISO) && dayISO) {
        candidates = candidates.filter((c) => (c.data_vencimento || c.created_at.slice(0, 10)) === dayISO)
      }

      // Aplica limite N (o "n" é teto pros escopos largos; obrigatório pro last_n)
      let take = requestedN
      if (scope === 'last') take = 1
      candidates = candidates.slice(0, take)
    }

    if (candidates.length === 0) {
      return { ok: false, kind: 'unsupported', data: { action: 'recategorize_recent', scope }, error: 'recategorize_no_candidates' }
    }

    // Fix 43.9 — Caso A (simetria): usuário disse só a categoria-pai e ela foi
    // resolvida sem sub. Tenta inferir a sub usando a DESCRIÇÃO do candidato
    // (ex.: "muda pra lazer" + descrição "RV SPORT" → Lazer › Bicicleta).
    // Single-item: usa autoResolveSubcategory determinístico (custo zero).
    if (newCategory && !effectiveSubcategory && candidates.length === 1) {
      try {
        const c0 = candidates[0]
        const descForResolve = c0.descricao || c0.counterpart || ''
        const catForResolve = newCategory
        const auto = await autoResolveSubcategory(supabase, organization_id, {
          description: descForResolve,
          categorySlug: catForResolve,
          aiSubcategory: null,
        })
        if (auto.subcategorySlug && auto.confidence >= 0.7) {
          effectiveSubcategory = auto.subcategoryDisplayName || auto.subcategorySlug
          console.log('[recategorize_recent][caseA_sub_autoresolved]', JSON.stringify({
            term: newCategoryRaw, desc: descForResolve, cat: catForResolve,
            sub: effectiveSubcategory, confidence: auto.confidence, source: auto.source,
          }))
        }
      } catch (e) {
        console.warn('[recategorize_recent] caseA autoResolveSubcategory failed:', (e as Error).message)
      }
    }

    // Aplica updates (categoria sobrescreve subcategoria pra evitar inconsistência).
    // Fix 43.5: usa effectiveSubcategory (preserva subcategoria resolvida pelo match).
    const before: Array<{ id: string; table: string; categoria: string | null; subcategoria: string | null }> = []
    let updatedCount = 0
    for (const c of candidates) {
      before.push({ id: c.id, table: c.table, categoria: c.categoria, subcategoria: c.subcategoria })
      const updates: Record<string, unknown> = {}
      if (newCategory) {
        updates.categoria = newCategory
        updates.subcategoria = effectiveSubcategory || null
      } else if (effectiveSubcategory) {
        updates.subcategoria = effectiveSubcategory
      }
      const { error: updErr } = await supabase.from(c.table).update(updates).eq('id', c.id)
      if (!updErr) updatedCount++
    }

    if (updatedCount === 0) {
      return { ok: false, kind: 'error', error: 'recategorize_update_failed' }
    }

    // Aprendizado silencioso: cria/atualiza regra por keyword pra cada item afetado.
    const learnedKeywords: string[] = []
    for (const c of candidates) {
      try {
        const keyword = extractKeyword(c.counterpart, c.descricao)
        if (!keyword) continue
        const tipo = c.table === 'contas_receber' ? 'receber' : 'pagar'
        const finalCategoria = newCategory || c.categoria || 'outros'
        const finalSubcategoria = normalizeSubcategoria(effectiveSubcategory || (newCategory ? null : c.subcategoria))
        const { data: existing } = await supabase
          .from('classification_rules')
          .select('id, correction_count')
          .eq('organization_id', organization_id)
          .eq('keyword', keyword)
          .eq('tipo', tipo)
          .maybeSingle()
        if (existing) {
          await supabase.from('classification_rules').update({
            categoria: finalCategoria,
            subcategoria: finalSubcategoria,
            tipo_aprendido: tipo,
            correction_count: ((existing as any).correction_count || 0) + 1,
            last_corrected_at: new Date().toISOString(),
            source: 'manual',
          }).eq('id', (existing as any).id)
        } else {
          await supabase.from('classification_rules').insert({
            keyword,
            organization_id,
            user_id: c.user_id || user_id,
            categoria: finalCategoria,
            subcategoria: finalSubcategoria,
            tipo,
            tipo_aprendido: tipo,
            correction_count: 1,
            last_corrected_at: new Date().toISOString(),
            source: 'manual',
          })
        }
        if (!learnedKeywords.includes(keyword)) learnedKeywords.push(keyword)
      } catch (e) {
        console.warn('[execute] recategorize learn failed:', (e as Error).message)
      }
    }

    // Fix 43.4 — Persiste batch de undo PRESERVANDO menu_payload existente.
    // Antes: o upsert sobrescrevia menu_payload inteiro, apagando batch_draft,
    // last_topic, recent_batch_context. Agora faz merge.
    try {
      const undoBatch = {
        kind: 'recategorize_undo',
        applied_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        before,
        new_category: newCategory || null,
        new_subcategory: effectiveSubcategory || null,
      }
      const { data: existingState } = await supabase
        .from('whatsapp_conversation_state')
        .select('menu_payload, expires_at')
        .eq('phone', phone)
        .maybeSingle()
      const existingPayload = (existingState?.menu_payload && typeof existingState.menu_payload === 'object')
        ? existingState.menu_payload : {}
      // Preserva expires_at maior (não encurta janela de outros estados)
      const existingExpiresMs = existingState?.expires_at ? new Date(existingState.expires_at).getTime() : 0
      const newExpiresMs = Math.max(existingExpiresMs, Date.now() + 60_000)
      await supabase.from('whatsapp_conversation_state').upsert({
        phone,
        organization_id,
        menu_payload: { ...existingPayload, last_recategorization_batch: undoBatch },
        expires_at: new Date(newExpiresMs).toISOString(),
      } as any, { onConflict: 'phone' })
    } catch (e) {
      console.warn('[execute] recategorize undo persistence failed:', (e as Error).message)
    }

    return {
      ok: true,
      kind: 'action_done',
      data: {
        action: 'recategorize_recent',
        scope,
        updated_count: updatedCount,
        new_category: newCategory || null,
        new_subcategory: effectiveSubcategory || null,
        items: candidates.map((c) => ({
          descricao: c.descricao || c.counterpart || 'lançamento',
          counterpart: c.counterpart || null,  // Fix 43.4 — pra render mostrar fornecedor real
          valor: c.valor,
          old_category: c.categoria,
          old_subcategory: c.subcategoria,
        })),
        learned_keywords: learnedKeywords,
        undo_window_seconds: 60,
      },
    }
  }

  // ─── undo_recategorize ──────────────────────────────────────────────────
  if (intent.action === 'undo_recategorize') {
    if (!phone) return { ok: false, kind: 'error', error: 'undo_recat_no_phone' }
    const { data: state } = await supabase
      .from('whatsapp_conversation_state')
      .select('menu_payload')
      .eq('phone', phone)
      .maybeSingle()
    const batch = (state?.menu_payload as any)?.last_recategorization_batch
    if (!batch || batch.kind !== 'recategorize_undo') {
      return { ok: false, kind: 'unsupported', error: 'undo_recat_no_batch' }
    }
    if (new Date(batch.expires_at).getTime() < Date.now()) {
      return { ok: false, kind: 'unsupported', error: 'undo_recat_window_expired' }
    }
    let restored = 0
    for (const b of (batch.before || [])) {
      const { error } = await supabase.from(b.table).update({
        categoria: b.categoria,
        subcategoria: b.subcategoria,
      }).eq('id', b.id)
      if (!error) restored++
    }
    // Limpa o batch para evitar undo duplicado
    try {
      await supabase.from('whatsapp_conversation_state').update({
        menu_payload: {},
      }).eq('phone', phone)
    } catch { /* non-fatal */ }
    return {
      ok: true,
      kind: 'action_done',
      data: { action: 'undo_recategorize', restored_count: restored },
    }
  }

  // ─── multi_recategorize (Step 9) ─────────────────────────────────────────
  // Recategorização múltipla numa só mensagem.
  // "categoria do inter é gastos gerais e do nubank é moradia" → 2 ops, 1 mensagem.
  //
  // Decisão de dispatch:
  //   - total_items_affected > 5  → Magic Link (recategorize_complex_handoff)
  //   - total_operations > 2      → Magic Link
  //   - alguma op com categoria desconhecida (score < 0.55) → awaiting_category_resolution
  //   - alguma op com categoria fuzzy (0.55 ≤ score < 0.85) → Magic Link
  //   - caso contrário (matches sólidos + ≤2 ops + ≤5 itens) → aplica inline
  if (intent.action === 'multi_recategorize') {
    if (!phone) return { ok: false, kind: 'error', error: 'multi_recat_no_phone' }
    const payload = (intent.payload || {}) as Record<string, any>
    const operations = Array.isArray(payload.operations) ? payload.operations : []

    if (operations.length === 0) {
      return { ok: false, kind: 'error', error: 'multi_recat_no_operations' }
    }
    if (operations.length > 5) {
      return {
        ok: false,
        kind: 'unsupported',
        data: { action: 'multi_recategorize', reason: 'too_many_operations', count: operations.length },
        error: 'multi_recat_too_many',
      }
    }

    // 1) Carrega categorias do org pra fuzzy match
    let orgCategories: OrgCategoryLite[] = []
    try {
      const orgCats = await getOrgCategories(supabase, organization_id)
      // Une expense + income (sem duplicar) — multi_recategorize não distingue tipo aqui;
      // o fuzzy match decide pelo nome/slug independente da direção.
      const seen = new Set<string>()
      for (const c of [...orgCats.expenseCategories, ...orgCats.incomeCategories]) {
        if (seen.has(c.slug)) continue
        seen.add(c.slug)
        orgCategories.push({ slug: c.slug, nome: c.nome })
      }
    } catch (e) {
      console.warn('[multi_recat] org categories load failed:', (e as Error).message)
    }

    // 2) Carrega últimos 30 lançamentos pra resolver escopos
    const [pagar, receber] = await Promise.all([
      supabase
        .from('contas_pagar')
        .select('id, descricao, fornecedor, categoria, subcategoria, valor, data_vencimento, created_at, credit_card_id, user_id')
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .order('created_at', { ascending: false })
        .limit(30),
      supabase
        .from('contas_receber')
        .select('id, descricao, cliente, categoria, subcategoria, valor, data_vencimento, created_at, user_id')
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .order('created_at', { ascending: false })
        .limit(30),
    ])

    type Cand = {
      id: string; table: 'contas_pagar' | 'contas_receber'
      descricao: string; counterpart: string
      categoria: string | null; subcategoria: string | null
      valor: number; created_at: string
      credit_card_id?: string | null; data_vencimento?: string | null; user_id?: string | null
    }
    const allItems: Cand[] = [
      ...((pagar.data || []) as any[]).map((r) => ({
        id: r.id, table: 'contas_pagar' as const, descricao: r.descricao || '', counterpart: r.fornecedor || '',
        categoria: r.categoria, subcategoria: r.subcategoria, valor: Number(r.valor || 0),
        created_at: r.created_at, credit_card_id: r.credit_card_id, data_vencimento: r.data_vencimento, user_id: r.user_id,
      })),
      ...((receber.data || []) as any[]).map((r) => ({
        id: r.id, table: 'contas_receber' as const, descricao: r.descricao || '', counterpart: r.cliente || '',
        categoria: r.categoria, subcategoria: r.subcategoria, valor: Number(r.valor || 0),
        created_at: r.created_at, data_vencimento: r.data_vencimento, user_id: r.user_id,
      })),
    ].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))

    // 3) Pré-resolve cartões pra escopo by_card (uma única query)
    const cardHints = Array.from(new Set(operations
      .map((op: any) => String(op.card_hint || '').trim().toLowerCase())
      .filter(Boolean)))
    let cardsLookup: Map<string, string[]> = new Map()
    if (cardHints.length > 0) {
      const { data: cards } = await supabase
        .from('credit_cards').select('id, name').eq('organization_id', organization_id)
      for (const hint of cardHints) {
        const matched = ((cards || []) as any[]).filter((c) =>
          String(c.name || '').toLowerCase().includes(hint)
        )
        cardsLookup.set(hint, matched.map((c) => c.id))
      }
    }

    // 4) Resolve cada operação: filtra candidatos + match de categoria
    type ResolvedOp = {
      idx: number
      raw: Record<string, any>
      candidates: Cand[]
      category_match: ReturnType<typeof findClosestCategory>
      category_status: 'auto_apply' | 'fuzzy_review' | 'unknown' | 'no_subject'
      requested_category: string
      subcategory: string | null
    }
    const resolvedOps: ResolvedOp[] = []
    for (let idx = 0; idx < operations.length; idx++) {
      const op = operations[idx] as Record<string, any>
      const scope = String(op.scope ?? 'last').toLowerCase()
      const cardHint = String(op.card_hint || '').trim().toLowerCase()
      const supplierHint = String(op.supplier_hint || '').trim().toLowerCase()
      const dayHint = String(op.day || '').trim().toLowerCase()
      const requestedN = Math.max(1, Math.min(10, Number(op.n ?? (scope === 'last' ? 1 : 10))))

      let dayISO: string | null = null
      if (dayHint === 'today' || dayHint === 'hoje') dayISO = new Date().toISOString().slice(0, 10)
      else if (dayHint === 'yesterday' || dayHint === 'ontem') dayISO = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
      else if (/^\d{4}-\d{2}-\d{2}$/.test(dayHint)) dayISO = dayHint

      let cands = allItems
      if (scope === 'by_card' && cardHint) {
        const ids = cardsLookup.get(cardHint) ?? []
        cands = cands.filter((c) => c.credit_card_id && ids.includes(c.credit_card_id))
      }
      if (scope === 'by_supplier' && supplierHint) {
        cands = cands.filter((c) =>
          c.descricao.toLowerCase().includes(supplierHint) ||
          c.counterpart.toLowerCase().includes(supplierHint))
      }
      if ((scope === 'by_day' || dayISO) && dayISO) {
        cands = cands.filter((c) => (c.data_vencimento || c.created_at.slice(0, 10)) === dayISO)
      }
      const take = scope === 'last' ? 1 : requestedN
      cands = cands.slice(0, take)

      const requestedCategory = String(op.new_category || '').trim()
      const subcategory = String(op.new_subcategory || '').trim() || null
      const match = findClosestCategory(requestedCategory, orgCategories)

      let status: ResolvedOp['category_status']
      if (cands.length === 0) status = 'no_subject'
      else if (!requestedCategory) status = 'unknown'
      else if (match.score >= AUTO_APPLY_THRESHOLD) status = 'auto_apply'
      else if (match.score >= SUGGEST_THRESHOLD && !!match.matched_name && match.matched_name.trim().length >= 2) status = 'fuzzy_review'
      else status = 'unknown'

      resolvedOps.push({
        idx, raw: op, candidates: cands, category_match: match, category_status: status,
        requested_category: requestedCategory, subcategory,
      })
    }

    const totalItemsAffected = resolvedOps.reduce((s, r) => s + r.candidates.length, 0)
    const hasUnknown = resolvedOps.some((r) => r.category_status === 'unknown')
    const hasFuzzy = resolvedOps.some((r) => r.category_status === 'fuzzy_review')
    const allEmpty = resolvedOps.every((r) => r.candidates.length === 0)

    if (allEmpty) {
      return {
        ok: false, kind: 'unsupported',
        data: { action: 'multi_recategorize', reason: 'no_candidates' },
        error: 'multi_recat_no_candidates',
      }
    }

    // 5) Decisão de dispatch
    const shouldEscalate =
      totalItemsAffected > 5 ||
      operations.length > 2 ||
      hasFuzzy ||
      // Se há mais de 1 categoria desconhecida, vai pro link (clarificar uma a uma seria pesado)
      resolvedOps.filter((r) => r.category_status === 'unknown').length > 1

    if (shouldEscalate) {
      // Devolve payload PRONTO pra pipeline-v2 montar review session
      const targets = resolvedOps.flatMap((r) => r.candidates.map((c) => ({
        id: c.id, table: c.table,
        type: (c.table === 'contas_receber' ? 'income' : 'expense') as 'income' | 'expense',
        descricao: c.descricao, valor: c.valor,
        categoria: c.categoria, subcategoria: c.subcategoria,
        data_vencimento: c.data_vencimento ?? null,
        created_at: c.created_at,
        proposed_category: r.category_match.matched_name || r.requested_category,
        proposed_subcategory: r.subcategory,
        proposed_match_score: r.category_match.score,
        proposed_match_via: r.category_match.via,
      })))
      return {
        ok: true,
        kind: 'recategorize_complex_handoff',
        data: {
          action: 'multi_recategorize',
          targets,
          operations_summary: resolvedOps.map((r) => ({
            scope: String(r.raw.scope ?? 'last'),
            requested_category: r.requested_category,
            subcategory: r.subcategory,
            match_score: r.category_match.score,
            match_via: r.category_match.via,
            candidate_count: r.candidates.length,
            status: r.category_status,
          })),
          total_items_affected: totalItemsAffected,
          total_operations: operations.length,
          reason: hasFuzzy
            ? 'fuzzy_match_needs_review'
            : (hasUnknown ? 'unknown_categories' : 'too_many_items'),
        },
      }
    }

    // 6) Há exatamente 1 categoria desconhecida → entrega awaiting_category_resolution
    if (hasUnknown) {
      const unknownOp = resolvedOps.find((r) => r.category_status === 'unknown')!
      const closest = unknownOp.category_match
      return {
        ok: true,
        kind: 'awaiting_category_resolution',
        data: {
          action: 'multi_recategorize',
          requested_category: unknownOp.requested_category,
          closest_match: closest.score >= 0.4 ? {
            name: closest.matched_name, slug: closest.matched_slug, score: closest.score, via: closest.via,
          } : null,
          target_items: unknownOp.candidates.map((c) => ({
            id: c.id, table: c.table, descricao: c.descricao, valor: c.valor,
          })),
          // Snapshot pra retomar após decisão do usuário
          original_intent_snapshot: { type: 'action', action: 'multi_recategorize', payload: { operations } },
          // Operações que JÁ resolveram bem (vão ser aplicadas após decisão)
          resolved_operations: resolvedOps
            .filter((r) => r.category_status === 'auto_apply')
            .map((r) => ({
              op_idx: r.idx, requested_category: r.requested_category,
              matched_slug: r.category_match.matched_slug, matched_name: r.category_match.matched_name,
              subcategory: r.subcategory, target_ids: r.candidates.map((c) => ({ id: c.id, table: c.table })),
            })),
        },
      }
    }

    // 7) Caminho feliz: aplica inline + aprende
    const opsApplied: Array<{ requested_category: string; matched_name: string; subcategory: string | null; updated_count: number; sample_descriptions: string[] }> = []
    const beforeForUndo: Array<{ id: string; table: string; categoria: string | null; subcategoria: string | null }> = []
    let totalUpdated = 0

    for (const r of resolvedOps) {
      if (r.category_status !== 'auto_apply') continue
      const targetCategorySlug = r.category_match.matched_slug
      const targetCategoryName = r.category_match.matched_name
      const sampleDescs: string[] = []
      let opUpdated = 0

      for (const c of r.candidates) {
        beforeForUndo.push({ id: c.id, table: c.table, categoria: c.categoria, subcategoria: c.subcategoria })
        const updates: Record<string, unknown> = {
          categoria: targetCategorySlug,
          subcategoria: r.subcategory || null,
        }
        const { error: updErr } = await supabase.from(c.table).update(updates).eq('id', c.id)
        if (!updErr) {
          opUpdated++; totalUpdated++
          if (sampleDescs.length < 3) sampleDescs.push(c.descricao || c.counterpart || 'lançamento')
          // Aprende regra silenciosa
          try {
            const keyword = extractKeyword(c.counterpart, c.descricao)
            if (keyword) {
              const tipo = c.table === 'contas_receber' ? 'receber' : 'pagar'
              const { data: existing } = await supabase
                .from('classification_rules')
                .select('id, correction_count')
                .eq('organization_id', organization_id)
                .eq('keyword', keyword).eq('tipo', tipo).maybeSingle()
              if (existing) {
                await supabase.from('classification_rules').update({
                  categoria: targetCategorySlug,
                  subcategoria: normalizeSubcategoria(r.subcategory),
                  tipo_aprendido: tipo,
                  correction_count: ((existing as any).correction_count || 0) + 1,
                  last_corrected_at: new Date().toISOString(),
                  source: 'manual',
                }).eq('id', (existing as any).id)
              } else {
                await supabase.from('classification_rules').insert({
                  keyword, organization_id, user_id: c.user_id || user_id,
                  categoria: targetCategorySlug,
                  subcategoria: normalizeSubcategoria(r.subcategory),
                  tipo, tipo_aprendido: tipo,
                  correction_count: 1, last_corrected_at: new Date().toISOString(),
                  source: 'manual',
                })
              }
            }
          } catch (e) {
            console.warn('[multi_recat] learn failed:', (e as Error).message)
          }
        }
      }

      opsApplied.push({
        requested_category: r.requested_category,
        matched_name: targetCategoryName,
        subcategory: r.subcategory,
        updated_count: opUpdated,
        sample_descriptions: sampleDescs,
      })
    }

    // Persiste batch para janela de undo (60s, mesmo schema do recategorize_recent)
    try {
      await supabase.from('whatsapp_conversation_state').upsert({
        phone, organization_id,
        menu_payload: {
          last_recategorization_batch: {
            kind: 'recategorize_undo',
            applied_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            before: beforeForUndo,
            new_category: null, // multi: undo individual via before
            new_subcategory: null,
          },
        },
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      } as any, { onConflict: 'phone' })
    } catch (e) {
      console.warn('[multi_recat] undo persistence failed:', (e as Error).message)
    }

    console.info('[multi_recat][applied]', JSON.stringify({
      operations: opsApplied.length, total_updated: totalUpdated,
      build: BUILD_VERSION,
    }))

    return {
      ok: true,
      kind: 'multi_recategorize_done',
      data: {
        action: 'multi_recategorize',
        operations: opsApplied,
        total_updated: totalUpdated,
        undo_window_seconds: 60,
      },
    }
  }

  // ─── pay_bill / mark_received → SEMPRE escalate (regra de produto) ────────
  // Decisão 22/06/2026: WhatsApp NUNCA muda status de pagamento. Marcação de
  // pago/recebido é ação deliberada na tela de transações — evita baixa em
  // fatura errada, garante data correta e mantém o usuário no controle.
  // Mesmo com last_entry recente + verbo claro, devolvemos escalate_to_app
  // com redirect_reason='mark_as_paid'/'mark_as_received'. O render aplica a
  // copy dedicada (renderAppRedirect) com deep link pra /pagar ou /receber.
  if (intent.action === 'pay_bill' || intent.action === 'mark_received') {
    const isReceive = intent.action === 'mark_received'
    console.info('[settlement_blocked_redirect_to_app]', JSON.stringify({
      action: intent.action,
      phone,
      reason: 'product_rule_no_status_change_via_wa',
    }))
    return {
      ok: false,
      kind: 'unsupported',
      data: {
        action: 'escalate_to_app',
        reason: 'product_rule_no_status_change_via_wa',
        redirect_reason: isReceive ? 'mark_as_received' : 'mark_as_paid',
      },
      error: 'escalate_to_app',
    }
  }

  // ─── escalate_to_app ──────────────────────────────────────────────────────
  // IA detectou intenção complexa demais pro WhatsApp (ex: "muda os 2 primeiros",
  // "cancela tudo"). Sinaliza pro pipeline-v2 disparar Magic Link.
  if (intent.action === 'escalate_to_app') {
    const payload = (intent.payload ?? {}) as Record<string, unknown>
    const reason = String(payload.reason ?? 'complex_intent')
    // app_redirect: subconjunto declarativo de escalate_to_app — Axia reconheceu
    // intenção que NÃO faz por WhatsApp (ajuste de saldo, deletar conta/cartão,
    // criar categoria/orçamento/meta, importar extrato, gerenciar plano/membros,
    // conectar integração, exportar relatório). Render usa copy dedicada por reason.
    const redirect_reason = payload.redirect_reason ? String(payload.redirect_reason) : null
    return {
      ok: false,
      kind: 'unsupported',
      data: { action: 'escalate_to_app', reason, redirect_reason },
      error: 'escalate_to_app',
    }
  }


  // ─── budget_* (NLP-first, substituem o menu numerado [A][B][C][D]) ────────
  if (
    intent.action === 'budget_list_expenses' ||
    intent.action === 'budget_compare_months' ||
    intent.action === 'budget_suggest_limit' ||
    intent.action === 'budget_setup_daily_alert' ||
    intent.action === 'budget_cancel_daily_alert'
  ) {
    if (!phone) return { ok: false, kind: 'error', error: 'budget_action_no_phone' }

    // Resolve categoria: payload.category > active_budget context
    const payload = (intent.payload || {}) as Record<string, any>
    let category = String(payload.category ?? '').trim().toLowerCase()
    let categoryDisplay = String(payload.category ?? '').trim()
    let categoryFrom: 'payload' | 'active_context' = 'payload'

    if (!category) {
      try {
        const { readActiveBudgetContext } = await import('../../../_shared/whatsappInterceptor.ts')
        const ab = await readActiveBudgetContext(supabase, phone)
        if (ab) {
          category = ab.category
          categoryDisplay = ab.categoryDisplay
          categoryFrom = 'active_context'
        }
      } catch (_e) { /* non-fatal */ }
    }

    if (!category) {
      return {
        ok: true,
        kind: 'action_done',
        data: {
          action: intent.action,
          reply: 'De qual categoria você quer ver? Me diz tipo "moradia", "alimentação", "transporte" — ou faz um lançamento e eu já trago as dicas certas.',
        },
      }
    }

    // Capitaliza display se veio só do payload em minúsculas
    if (!categoryDisplay || categoryDisplay === categoryDisplay.toLowerCase()) {
      categoryDisplay = categoryDisplay.charAt(0).toUpperCase() + categoryDisplay.slice(1)
    }

    console.log('[budget_action_resolved_via_nlp]', JSON.stringify({
      action: intent.action,
      category,
      category_resolved_from: categoryFrom,
    }))

    const ctx = { category, categoryDisplay }
    const {
      listBudgetExpenses, compareBudgetMonths, suggestBudgetLimit, setupDailyBudgetFollowup,
    } = await import('../../../_shared/budgetActions.ts')

    let result: { ok: boolean; reply: string }
    switch (intent.action) {
      case 'budget_list_expenses':
        result = await listBudgetExpenses(supabase, organization_id, ctx)
        break
      case 'budget_compare_months':
        result = await compareBudgetMonths(supabase, organization_id, ctx)
        break
      case 'budget_suggest_limit':
        result = await suggestBudgetLimit(supabase, organization_id, ctx)
        break
      case 'budget_setup_daily_alert':
        result = await setupDailyBudgetFollowup(supabase, organization_id, user_id, ctx)
        break
      case 'budget_cancel_daily_alert': {
        try {
          const { error } = await supabase
            .from('budget_followups')
            .delete()
            .eq('organization_id', organization_id)
            .ilike('category', category)
          if (error) {
            result = { ok: false, reply: 'Tive um problema ao cancelar o alerta. Tenta de novo? 🙏' }
          } else {
            result = {
              ok: true,
              reply: `✅ *Alerta diário desativado!*\n\nNão vou mais te avisar sobre *${categoryDisplay}*. Quando quiser voltar, é só me dizer "me avisa todo dia o gasto de ${categoryDisplay.toLowerCase()}".`,
            }
          }
        } catch (e) {
          result = { ok: false, reply: 'Tive um problema técnico ao cancelar o alerta. Tenta de novo em alguns minutos? 🙏' }
        }
        break
      }
      default:
        result = { ok: false, reply: 'Não consegui entender essa ação de orçamento.' }
    }

    return {
      ok: true,
      kind: 'action_done',
      data: { action: intent.action, reply: result.reply, category, categoryDisplay },
    }
  }

  // ─── Rodada 3 — preferência WhatsApp: default de status de lançamento ─────
  // "lança como pago por padrão" | "sempre deixa pendente" | "receita entra como recebida"
  // Grava em whatsapp_reminder_preferences.expense_status_default / income_status_default
  // via RPC set_wa_status_preference (SECURITY DEFINER + trigger de auditoria).
  if (intent.action === 'set_wa_status_preference') {
    const payload = (intent.payload || {}) as Record<string, any>
    const rawDir = String((intent as any).direction ?? payload.direction ?? 'both').toLowerCase()
    const rawVal = String((intent as any).value ?? payload.value ?? '').toLowerCase()

    const direction = (['expense', 'income', 'both'] as const).includes(rawDir as any)
      ? (rawDir as 'expense' | 'income' | 'both')
      : 'both'
    // Aceita pago/paid e pendente/pending; qualquer outra coisa → clarification.
    const value = rawVal === 'pago' || rawVal === 'paid'
      ? 'pago'
      : rawVal === 'pendente' || rawVal === 'pending'
        ? 'pendente'
        : null

    if (!value) {
      return {
        ok: true,
        kind: 'action_done',
        data: {
          action: 'set_wa_status_preference',
          reply: [
            'Como você quer que eu registre daqui pra frente?',
            '',
            '1️⃣ *Pago* — já entra como quitado.',
            '2️⃣ *Pendente* — fica na fila pra você marcar depois.',
            '',
            '_Pode responder também "só despesa" ou "só receita" se quiser diferenciar._',
          ].join('\n'),
        },
      }
    }

    // RPC espera 'paid'/'pending' (schema em inglês). Traduzimos na borda.
    const rpcValue = value === 'pago' ? 'paid' : 'pending'
    const messageId = (intent as any).__message_id ?? null

    // O pipeline roda com service_role (sem sessão), então auth.uid() é NULL e
    // a RPC não consegue derivar a org sozinha — precisamos mandar explícito.
    // Sem isso a RPC falhava com 'no_org' em 100% das tentativas.
    const { data: rpcData, error: rpcError } = await supabase.rpc('set_wa_status_preference', {
      p_scope: direction,
      p_value: rpcValue,
      p_source: 'whatsapp',
      p_message_id: messageId,
      p_org_id: organization_id,
      p_actor_id: user_id ?? null,
    })

    if (rpcError) {
      console.warn('[set_wa_status_preference_failed]', JSON.stringify({
        organization_id, user_id, direction, value, error: String(rpcError?.message ?? rpcError),
      }))
      return {
        ok: true,
        kind: 'action_done',
        data: {
          action: 'set_wa_status_preference',
          reply: [
            'Não consegui salvar essa preferência agora 😕',
            '',
            'Você pode ajustar direto no app:',
            '👉 *app-axia.com.br/configuracoes* → *WhatsApp › Status padrão*',
          ].join('\n'),
        },
      }
    }

    console.info('[set_wa_status_preference_ok]', JSON.stringify({
      organization_id, user_id, direction, value, rpc: rpcData ?? null,
    }))

    const scopeLabel = direction === 'both'
      ? 'despesas *e* receitas'
      : direction === 'expense' ? 'despesas' : 'receitas'
    const valueLabel = value === 'pago'
      ? (direction === 'income' ? '*recebidas*' : '*pagas*')
      : '*pendentes*'

    return {
      ok: true,
      kind: 'action_done',
      data: {
        action: 'set_wa_status_preference',
        reply: [
          `✅ Anotado! Daqui pra frente, ${scopeLabel} pelo WhatsApp entram como ${valueLabel} por padrão.`,
          '',
          '_Você pode mudar de novo a qualquer momento — é só me dizer, ou ajustar em *app-axia.com.br/configuracoes*._',
        ].join('\n'),
      },
    }
  }

  // Não cair em "unsupported" silencioso — registra log estruturado pra detectar
  // gaps rápido E retorna kind='unsupported' com data.action para o render
  // mostrar mensagem amigável (não menu burro de saldo).
  console.log('[intent_action_not_implemented]', JSON.stringify({
    action: intent.action,
    payload: intent.payload ?? null,
    reference: intent.reference ?? null,
  }))
  return {
    ok: false,
    kind: 'unsupported',
    error: `action_${intent.action}_not_implemented`,
    data: { action: intent.action, payload: intent.payload ?? null },
  }
}
