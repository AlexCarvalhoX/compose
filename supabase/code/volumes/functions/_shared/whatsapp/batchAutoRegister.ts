/**
 * V3 Batch Auto-Register — registra N despesas direto, sem menu de confirmação.
 *
 * Quando `detectStrongBatchPattern` matcheia ≥3 itens com (valor, descrição),
 * NÃO mostramos preview + "responda 1 ou 2". Registramos tudo como pendente
 * e devolvemos o recibo rico (renderBatchAutoRegistered).
 *
 * Cada item vira ExpenseIntent e passa pelo mesmo `executeExpense` do registro
 * normal — herda classificação (regra > sinônimo > fuzzy > AI > Outros),
 * resolução de cartão, fallback de subcategoria, etc. Sem código paralelo.
 *
 * Erros parciais: itens que falham viram `failed`; o recibo só mostra os
 * registrados com sucesso + warning agrupado pros que ficaram em "Outros".
 *
 * Sem I/O direto — delega tudo pro executeExpense.
 */

import type { BatchItem } from './batchPatternDetector.ts'
import type { ExpenseIntent, IncomeIntent } from '../../process-whatsapp/contracts/intent.ts'
import type { ExecuteInput, ExecuteOutput } from '../../process-whatsapp/pipeline/execute/_helpers/types.ts'
import { executeExpense, executeIncome } from '../../process-whatsapp/pipeline/execute/reception.ts'
import { flagNumber } from '../flags/registry.ts'

export interface AutoRegisterArgs {
  baseInput: Omit<ExecuteInput, 'intent'>
  items: BatchItem[]
}

export interface AutoRegisterResult {
  /** Itens normalizados pra `renderBatchAutoRegistered`. */
  rendered_items: Array<{
    type: 'expense' | 'income'
    amount_total: number
    amount_per_installment: number
    installments: number
    installment_current: number
    card_name: string | null
    billing_month: string | null
    description: string
    /** PR-C — observação/justificativa pra render com 📝. */
    observation: string | null
    due_date: string | null
    purchase_date: string | null
    category: string | null
    subcategory: string | null
    category_display_name: string | null
    subcategory_display_name: string | null
    classification_source: string | null
    category_created_now: boolean
    /** Guard removeu o parcelamento — vira aviso no recibo e na conferência. */
    installments_unconfirmed?: boolean
    /** Fix 66 — item veio de só uma das leituras do áudio: pedir conferência. */
    needs_confirmation?: boolean

  }>
  total_amount: number
  succeeded: number
  failed: number
  failures: Array<{
    raw_line: string
    error: string
    /** Descrição do item (pra o usuário saber EXATAMENTE qual não entrou). */
    description?: string | null
    amount?: number | null
  }>
  /** IDs gravados (pra alerts/budget context). */
  ids: string[]
  /** Todos os IDs por item de origem (parcelados preservam a série inteira). */
  item_ids: string[][]
}

/**
 * Sintetiza ExpenseIntent (ou IncomeIntent) por item e dispara o executor
 * apropriado.
 *
 * Fix 65 (Onda 2, Fix C) — Paralelo controlado (semáforo, limit=3).
 * Antes: série pura. P95 de 10 itens passava de 80s.
 * Agora: até 3 executes simultâneos. `categoryAIClassifier` já tem rate-limit
 * interno (não estoura Gemini). Resultados são reagregados na ORDEM original
 * dos itens, preservando o recibo. Reversível mudando BATCH_CONCURRENCY=1.
 *
 * PR-C — propaga observation + category/subcategory/installments/card_name/
 * confidence/type já resolvidos pelo AI parser, evitando reclassificação do
 * zero no executeExpense e preservando 📝 _<observation>_ no recibo.
 */
// NLP-first (03/08/2026): com a passada única do parser devolvendo
// categoria+subcategoria por item, a Camada 3 (uma chamada de IA por item)
// deixou de ser o gargalo — daí a onda subir de 3 pra 6. Override por env.
const BATCH_CONCURRENCY = flagNumber('AXIA_BATCH_CONCURRENCY')

export function isSuccessfulBatchExecuteOutput(isIncome: boolean, out: Pick<ExecuteOutput, 'ok' | 'kind'>): boolean {
  if (!out.ok) return false
  return isIncome
    ? out.kind === 'income_recorded' || out.kind === 'income_batch_recorded'
    : out.kind === 'expense_recorded' || out.kind === 'batch_recorded'
}

export function extractBatchPersistence(
  data: Record<string, unknown>,
  item: Pick<BatchItem, 'amount' | 'installments'>,
): { ids: string[]; amount: number; installments: number; perInstallment: number } {
  const ids = Array.isArray(data.ids)
    ? data.ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : (typeof data.id === 'string' && data.id.length > 0 ? [data.id] : [])
  const amount = Number(data.amount ?? data.total_amount ?? item.amount ?? 0)
  const installments = Math.max(1, Number(data.installments ?? item.installments ?? 1))
  const perInstallment = Number(data.per_installment ?? (installments > 1 ? amount / installments : amount))
  return { ids, amount, installments, perInstallment }
}

export async function autoRegisterBatchAsExpenses(
  args: AutoRegisterArgs,
): Promise<AutoRegisterResult> {
  // Onda Zero — sub-spans do batch nativo. Antes era opaco: o turno
  // mostrava 64s médio mas sem dizer se foi parser, classify, insert ou
  // pós-processamento. Agora cada execute vira um span próprio + total
  // do batch vai pra ai_cost_turns.latency_commit_ms via mark() acc.
  const __batchT0 = Date.now()
  const __traceId = ((args.baseInput as any)?.trace_id) ?? ((globalThis as any).__currentTraceId ?? null)
  const __mark = await import('../observability/mark.ts').then(m => m.mark).catch(() => (() => {}))
  try {
    __mark({ trace_id: __traceId } as any, 'execute.batch_auto.start', {
      items_count: args.items.length,
      concurrency: BATCH_CONCURRENCY,
    })
  } catch { /* noop */ }

  const result: AutoRegisterResult = {
    rendered_items: [],
    total_amount: 0,
    succeeded: 0,
    failed: 0,
    failures: [],
    ids: [],
    item_ids: [],
  }

  type ItemOutcome =
    | { idx: number; ok: true; out: ExecuteOutput; isIncome: boolean; baseDescription: string; observation: string | undefined }
    | { idx: number; ok: false; raw_line: string; error: string }

  // ── Fix 66 — consistência intra-lote ────────────────────────────────────
  // No mesmo áudio, "iFood" caía em `alimentacao › delivery` num item e
  // `alimentacao › geral` em outro, porque cada execute classificava sozinho.
  // Agora a PRIMEIRA classificação de uma descrição vira a verdade do lote:
  // os itens seguintes com a mesma descrição herdam categoria+subcategoria.
  // (Itens idênticos dentro da MESMA onda de concorrência podem divergir —
  // é o preço de rodar em paralelo, e a tela de conferência corrige.)
  const classMemo = new Map<string, { category: string | null; subcategory: string | null }>()
  const memoKey = (desc: string) =>
    (desc || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()

  // Fix 66 — teto de auto-criação de subcategoria passa a ser por LOTE.
  const batchId = `wa_batch_${__traceId ?? 'anon'}_${Date.now()}`
  const baseInputWithBatch = { ...args.baseInput, __batch_id: batchId } as typeof args.baseInput

  const processOne = async (idx: number, item: typeof args.items[number]): Promise<ItemOutcome> => {
    const __itemT0 = Date.now()
    const isIncome = item.type === 'income'
    const baseDescription = (item.description || 'Lançamento').trim().slice(0, 80)
    const baseConfidence = typeof item.confidence === 'number' ? item.confidence : 0.75
    const observation = item.observation ? String(item.observation).slice(0, 140) : undefined
    const installments = item.installments && item.installments > 1 ? item.installments : undefined
    const amountSourceText = (item.amount_source_text || item.raw_line || String(item.amount)).trim()
    const memoHit = classMemo.get(memoKey(baseDescription))
    try {

      let out: ExecuteOutput
      const memoCategory = memoHit?.category ?? null
      const memoSubcategory = memoHit?.subcategory ?? null
      // Passada única: se o modelo do lote já decidiu o par L1›L2 deste item,
      // a cascata de classificação por item (1 chamada de IA cada) não roda.
      const preClassified = !!(item.category || memoCategory)
      // Ancoragem POR ITEM: o guard de `reception` valida o valor contra
      // `raw_message`. Num lote de mídia o raw_message global é a sentinela
      // "(áudio em anexo)" e reprovaria TODOS os itens. Cada item passa a
      // carregar a própria citação como texto bruto.
      // O texto global entra junto para preservar menções válidas para o lote
      // inteiro (ex.: "tudo no Nubank"), sem enfraquecer a ancoragem do item.
      const itemRawMessage = [
        (item.raw_line || '').trim(),
        (item.amount_source_text || '').trim(),
        (item.installments_source_text || '').trim(),
        String((args.baseInput as { raw_message?: string }).raw_message ?? '').trim(),
      ].filter(Boolean).join(' ').trim()
      const itemInput = {
        ...baseInputWithBatch,
        __batch_model_classified: preClassified,
        ...(itemRawMessage ? { raw_message: itemRawMessage } : {}),
      }
      if (isIncome) {
        const intent: IncomeIntent = {
          type: 'income',
          amount: Number(item.amount),
          amount_source_text: amountSourceText,
          description: baseDescription,
          confidence: baseConfidence,
          ...(item.category || memoCategory ? { category: item.category || memoCategory! } : {}),
          ...((item as any).subcategory || memoSubcategory
            ? { subcategory: (item as any).subcategory || memoSubcategory! }
            : {}),
          ...(installments ? { installments } : {}),
          ...(item.installments_source_text ? { installments_source_text: item.installments_source_text } : {}),
          ...(observation ? { observation } : {}),
        }
        out = await executeIncome({ ...itemInput, intent } as ExecuteInput, intent)
      } else {
        const intent: ExpenseIntent = {
          type: 'expense',
          amount: Number(item.amount),
          amount_source_text: amountSourceText,
          description: baseDescription,
          confidence: baseConfidence,
          ...(item.category || memoCategory ? { category: item.category || memoCategory! } : {}),
          ...(item.subcategory || memoSubcategory ? { subcategory: item.subcategory || memoSubcategory! } : {}),
          ...(item.card_name ? { card: item.card_name } : {}),
          ...(installments ? { installments } : {}),
          ...(item.installments_source_text ? { installments_source_text: item.installments_source_text } : {}),
          ...(observation ? { observation } : {}),
        }
        out = await executeExpense({ ...itemInput, intent } as ExecuteInput, intent)
      }
      // Primeira classificação bem-sucedida dessa descrição vira a verdade do lote.
      try {
        const d = (out?.data ?? {}) as Record<string, any>
        const key = memoKey(baseDescription)
        if (out?.ok && key && !classMemo.has(key) && (d.category || d.subcategory)) {
          classMemo.set(key, {
            category: (d.category as string | null) ?? null,
            subcategory: (d.subcategory as string | null) ?? null,
          })
        }
      } catch { /* noop */ }

      try {
        __mark({ trace_id: __traceId } as any, 'execute.batch_auto.item', {
          latency_ms: Date.now() - __itemT0,
          idx,
          is_income: isIncome,
          ok: true,
        })
      } catch { /* noop */ }
      return { idx, ok: true, out, isIncome, baseDescription, observation }
    } catch (e) {
      try {
        __mark({ trace_id: __traceId } as any, 'execute.batch_auto.item', {
          latency_ms: Date.now() - __itemT0,
          idx,
          is_income: isIncome,
          ok: false,
          error_kind: 'exception',
        })
      } catch { /* noop */ }
      return { idx, ok: false, raw_line: item.raw_line, error: (e as Error).message ?? 'exception' }
    }
  }

  // Semáforo simples: roda em "ondas" de BATCH_CONCURRENCY.
  const outcomes: ItemOutcome[] = new Array(args.items.length)
  for (let i = 0; i < args.items.length; i += BATCH_CONCURRENCY) {
    const slice = args.items.slice(i, i + BATCH_CONCURRENCY)
    const settled = await Promise.all(slice.map((item, k) => processOne(i + k, item)))
    for (const o of settled) outcomes[o.idx] = o
  }

  // Agrega resultados na ORDEM original — recibo precisa preservar 1️⃣2️⃣3️⃣.
  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i]
    const item = args.items[i]
    if (!o.ok) {
      result.failed += 1
      result.failures.push({
        raw_line: o.raw_line,
        error: o.error,
        description: (item as any)?.description ?? null,
        amount: Number((item as any)?.amount ?? (item as any)?.amount_total ?? 0) || null,
      })
      continue
    }
    if (!isSuccessfulBatchExecuteOutput(o.isIncome, o.out)) {
      result.failed += 1
      result.failures.push({
        raw_line: item.raw_line,
        error: o.out.error ?? o.out.kind ?? 'unknown',
        description: (item as any)?.description ?? null,
        amount: Number((item as any)?.amount ?? (item as any)?.amount_total ?? 0) || null,
      })
      continue
    }
    const d = (o.out.data ?? {}) as Record<string, any>
    const persistence = extractBatchPersistence(d, item)
    const persistedIds = persistence.ids
    result.item_ids.push(persistedIds)
    if (persistedIds[0]) result.ids.push(persistedIds[0])
    const amount = persistence.amount
    const installmentCount = persistence.installments
    const perInstallment = persistence.perInstallment
    result.total_amount += amount
    result.succeeded += 1
    result.rendered_items.push({
      type: o.isIncome ? 'income' : 'expense',
      amount_total: amount,
      amount_per_installment: perInstallment,
      installments: installmentCount,
      installment_current: 1,
      card_name: (d.card as string | null) ?? null,
      billing_month: (d.billing_month as string | null) ?? null,
      description: (d.description as string) ?? o.baseDescription,
      observation: o.observation ?? null,
      due_date: (d.due_date as string | null) ?? null,
      purchase_date: (d.purchase_date as string | null) ?? null,
      category: (d.category as string | null) ?? null,
      subcategory: (d.subcategory as string | null) ?? null,
      category_display_name: (d.category_display as string | null) ?? null,
      subcategory_display_name: (d.subcategory_display as string | null) ?? null,
      classification_source: (d.classification_source as string | null) ?? null,
      category_created_now: !!d.category_created_now,
      installments_unconfirmed: !!(item as { installments_unconfirmed?: boolean }).installments_unconfirmed,
      needs_confirmation: !!(item as { needs_confirmation?: boolean }).needs_confirmation,

    })
  }

  try {
    __mark({ trace_id: __traceId } as any, 'execute.batch_auto.commit_draft', {
      latency_ms: Date.now() - __batchT0,
      items_count: args.items.length,
      succeeded: result.succeeded,
      failed: result.failed,
    })
  } catch { /* noop */ }

  return result
}


