/**
 * I.62 — "É a fatura do cartão ou são compras novas parceladas?"
 *
 * Quando a IA declara `source_kind: 'incerto'`, as duas leituras da mesma fonte
 * já estão prontas no plano (`invoice_choice`). NADA é gravado: a pergunta fica
 * viva aqui e a resposta (número por índice, ou palavras pela IA via
 * <MENU_PENDENTE>) escolhe qual lista vai para o commit. A imagem nunca é relida.
 */
import { readState, writeState, writePendingQuestion } from '../../_shared/whatsappInterceptor.ts'
import type { TurnItem, TurnPlan } from './turnResolver.ts'

export const INVOICE_CHOICE_PREFIX = 'invoice_choice:'
export const INVOICE_CHOICE_TTL_MS = 6 * 60 * 60_000

/** Uma foto/mensagem ambígua = um lote. Lotes nunca se misturam no commit. */
export interface InvoiceChoiceBatch {
  trace_id: string | null
  month: string | null
  invoice: TurnItem[]
  purchase: TurnItem[]
}

export interface InvoiceChoiceSlot {
  kind: 'invoice_choice'
  created_at: string
  base_plan: Omit<TurnPlan, 'operations' | 'invoice_choice'>
  /** Formato atual: um lote por foto. */
  batches?: InvoiceChoiceBatch[]
  /** Rajada ainda aberta: outras perguntas não podem apagar esta. */
  burst_open?: boolean
  /** Formato legado (antes dos lotes): lido como um lote só. */
  invoice?: TurnItem[]
  purchase?: TurnItem[]
  options: Array<{ option_id: string; index: number; label: string; answer_words: string[] }>
}

export function slotBatches(slot: InvoiceChoiceSlot | null | undefined): InvoiceChoiceBatch[] {
  if (!slot) return []
  if (Array.isArray(slot.batches)) return slot.batches.filter((b) => (b.invoice?.length ?? 0) + (b.purchase?.length ?? 0) > 0)
  const invoice = slot.invoice ?? [], purchase = slot.purchase ?? []
  if (!invoice.length && !purchase.length) return []
  return [{ trace_id: null, month: String(invoice[0]?.invoice_month ?? '') || null, invoice, purchase }]
}

export function slotLineCount(slot: InvoiceChoiceSlot | null | undefined): number {
  return slotBatches(slot).reduce((n, b) => n + (b.invoice?.length ?? 0), 0)
}

/**
 * Regra pura de junção. Só soma lotes da MESMA rajada (`sameBurst`, que vem de
 * `loadHeldBurstTurns > 0`) e do MESMO mês; fora disso a pergunta nova
 * substitui a antiga — nunca puxa foto de outra conversa ou de outro mês.
 */
export function mergeInvoiceChoice(
  live: InvoiceChoiceSlot | null, plan: TurnPlan, opts: { sameBurst: boolean; burstOpen: boolean; traceId: string | null; now?: string },
): { slot: InvoiceChoiceSlot; merged: boolean } {
  const choice = plan.invoice_choice!
  const { operations: _o, invoice_choice: _c, ...base } = plan
  const batch: InvoiceChoiceBatch = {
    trace_id: opts.traceId,
    month: String(choice.invoice?.[0]?.invoice_month ?? '') || null,
    invoice: choice.invoice ?? [],
    purchase: choice.purchase ?? [],
  }
  const liveBatches = slotBatches(live)
  const merged = !!live && opts.sameBurst && liveBatches.length > 0
    && liveBatches.every((b) => b.month === batch.month)
  return {
    merged,
    slot: {
      kind: 'invoice_choice',
      created_at: opts.now ?? new Date().toISOString(),
      base_plan: merged ? live!.base_plan : base,
      batches: merged ? [...liveBatches, batch] : [batch],
      burst_open: opts.burstOpen,
      options: options(),
    },
  }
}

export function buildInvoiceChoiceQuestion(lines: number): string {
  const alvo = lines === 1 ? 'essa linha' : `essas ${lines} linhas`
  return `Antes de anotar, me confirma uma coisa sobre ${alvo} com parcelas:\n\n`
    + '1️⃣ É a *fatura do cartão* — lanço só o valor deste mês de cada linha\n'
    + '2️⃣ São *compras novas parceladas* — lanço o total de cada uma, dividido nas parcelas\n\n'
    + '_Pode responder pelo número ou com suas palavras._'
}

function options(): InvoiceChoiceSlot['options'] {
  return [
    { option_id: `${INVOICE_CHOICE_PREFIX}fatura`, index: 1, label: '1️⃣ É a fatura do cartão (valor deste mês de cada linha)', answer_words: ['fatura'] },
    { option_id: `${INVOICE_CHOICE_PREFIX}compra`, index: 2, label: '2️⃣ São compras novas parceladas (total de cada uma)', answer_words: ['compra', 'compras', 'parcelado'] },
  ]
}

export async function loadInvoiceChoiceSlot(supabase: any, phone: string): Promise<InvoiceChoiceSlot | null> {
  const state = await readState(supabase, phone)
  const slot = state?.menu_payload?.invoice_choice as InvoiceChoiceSlot | undefined
  if (!slot || slot.kind !== 'invoice_choice') return null
  const age = Date.now() - new Date(String(slot.created_at ?? '')).getTime()
  if (!Number.isFinite(age) || age > INVOICE_CHOICE_TTL_MS) return null
  return slot
}

/**
 * Guarda a pergunta. Devolve o total de linhas de fatura da pergunta viva.
 * `sameBurst` = já há foto retida e não resumida nesta rajada.
 */
export async function persistInvoiceChoice(
  supabase: any, phone: string, organizationId: string, plan: TurnPlan,
  opts: { sameBurst: boolean; burstOpen: boolean; traceId: string | null },
): Promise<number> {
  const live = await loadInvoiceChoiceSlot(supabase, phone)
  const { slot, merged } = mergeInvoiceChoice(live, plan, opts)
  if (live && !merged) {
    console.info('[invoice_choice_replaced]', JSON.stringify({ same_burst: opts.sameBurst, old_batches: slotBatches(live).length }))
  }
  await writePendingQuestion(supabase, phone, organizationId, 'invoice_choice', slot)
  return slotLineCount(slot)
}

/** Fim da rajada: a pergunta volta a obedecer a exclusividade normal. */
export async function closeInvoiceChoiceBurst(supabase: any, phone: string, organizationId: string): Promise<InvoiceChoiceSlot | null> {
  const slot = await loadInvoiceChoiceSlot(supabase, phone)
  if (!slot) return null
  if (slot.burst_open) {
    const state = await readState(supabase, phone)
    const payload = { ...(state?.menu_payload ?? {}) } as Record<string, unknown>
    payload.invoice_choice = { ...slot, burst_open: false }
    await writeState(supabase, phone, organizationId, { menu_payload: payload })
  }
  return slot
}

/** Número dito → opção, sem modelo. Só quando a mensagem inteira é o número. */
export function invoiceChoiceByNumber(message: string): string | null {
  const raw = String(message ?? '').replace(/[0-9]\uFE0F?\u20E3/g, (m) => m[0]).trim()
  const m = raw.match(/^(?:op(?:ç|c)(?:ão|ao)\s*)?([12])[.)°º]?$/i)
  if (!m) return null
  return m[1] === '1' ? `${INVOICE_CHOICE_PREFIX}fatura` : `${INVOICE_CHOICE_PREFIX}compra`
}

/**
 * Lê a escolha SEM apagar a pergunta: devolve um plano por lote. A pergunta só
 * sai do estado por `settleInvoiceChoice`, depois de gravar.
 */
export async function takeInvoiceChoice(
  supabase: any, phone: string, _organizationId: string, optionId: string,
): Promise<{ ok: true; plans: Array<{ plan: TurnPlan; trace_id: string | null; index: number }>; kind: 'fatura' | 'compra' } | { ok: false; reason: 'expired' | 'unknown_option' }> {
  const slot = await loadInvoiceChoiceSlot(supabase, phone)
  if (!slot) return { ok: false, reason: 'expired' }
  const kind = optionId === `${INVOICE_CHOICE_PREFIX}fatura` ? 'fatura'
    : optionId === `${INVOICE_CHOICE_PREFIX}compra` ? 'compra' : null
  if (!kind) return { ok: false, reason: 'unknown_option' }
  const plans = slotBatches(slot)
    .map((b, index) => ({ index, trace_id: b.trace_id, plan: { ...slot.base_plan, action: 'registrar', operations: kind === 'fatura' ? b.invoice : b.purchase } as TurnPlan }))
    .filter((p) => p.plan.operations.length > 0)
  return { ok: true, kind, plans }
}

/**
 * Depois do commit: sem lote pendente apaga a pergunta; com lote que falhou,
 * mantém só os que faltam para a pessoa responder de novo.
 */
export async function settleInvoiceChoice(
  supabase: any, phone: string, organizationId: string, pendingBatchIdx: number[],
): Promise<void> {
  const slot = await loadInvoiceChoiceSlot(supabase, phone)
  const state = await readState(supabase, phone)
  const payload = { ...(state?.menu_payload ?? {}) } as Record<string, unknown>
  const left = slotBatches(slot).filter((_b, i) => pendingBatchIdx.includes(i))
  if (!slot || left.length === 0) delete payload.invoice_choice
  else payload.invoice_choice = { ...slot, batches: left, invoice: undefined, purchase: undefined, created_at: new Date().toISOString() }
  await writeState(supabase, phone, organizationId, { menu_payload: payload })
}
