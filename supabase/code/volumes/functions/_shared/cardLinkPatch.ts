/**
 * Vínculo de cartão em lançamento que JÁ existe — dono único.
 *
 * Ligar um cartão não é gravar um id: a compra muda de fatura, de vencimento,
 * de forma de pagamento e deixa de ser "paga na data da compra". Quem grava só
 * o id deixa a compra fora da fatura e fora do limite (17/12/2026, 3 compras
 * com cartão e sem mês de fatura; recibo dizia "Cartão: — → Nubank Casa").
 *
 * Usado pela edição por conversa (`turnCommitter.ts`) e pela resposta à
 * pergunta "qual cartão?" (`cardQuestion.ts`). Espelha `src/lib/cardLink.ts`.
 */
import { resolveCardDueDate } from './cardDueDate.ts'

export interface CardLinkRow {
  id: string
  data_compra?: string | null
  data_vencimento?: string | null
  parcela_atual?: number | null
  total_parcelas?: number | null
  credit_card_id?: string | null
  status?: string | null
}

export interface CardLinkCard {
  id: string
  closing_day?: number | null
  due_day?: number | null
}

/** Colunas de `contas_pagar` gravadas juntas ao ligar um cartão. */
export interface CardLinkPatch {
  credit_card_id: string
  data_compra: string
  billing_month: string | null
  data_vencimento: string
  forma_pagamento: 'credito'
  invoice_unlinked: false
  /** Só quando a linha não tinha cartão: compra no cartão nasce pendente. */
  status?: 'pendente'
  data_pagamento?: null
}

const day = (v: unknown): string => String(v ?? '').slice(0, 10)

function addMonths(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1))
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  target.setUTCDate(Math.min(d.getUTCDate(), last))
  return target.toISOString().slice(0, 10)
}

/** Data da compra original: a gravada; sem ela, o vencimento de antes do vínculo. */
export function cardPurchaseDate(row: CardLinkRow): string {
  return day(row.data_compra) || day(row.data_vencimento)
}

/**
 * Data que decide a fatura desta linha. Parcela N de uma série cai N-1 meses
 * depois da compra — todas guardam a MESMA data de compra, então usar a data
 * de compra crua poria a série inteira numa fatura só.
 */
export function cardCycleDate(row: CardLinkRow): string {
  const purchase = cardPurchaseDate(row)
  if (!purchase) return ''
  const n = Number(row.parcela_atual ?? 0)
  const total = Number(row.total_parcelas ?? 0)
  return total > 1 && n > 1 ? addMonths(purchase, n - 1) : purchase
}

export function buildCardLinkPatch(row: CardLinkRow, card: CardLinkCard): CardLinkPatch | null {
  const purchase = cardPurchaseDate(row)
  const cycleDate = cardCycleDate(row)
  if (!purchase || !cycleDate || !card.closing_day) return null
  const cycle = resolveCardDueDate({ purchaseDate: cycleDate, closingDay: card.closing_day, dueDay: card.due_day })
  const patch: CardLinkPatch = {
    credit_card_id: card.id,
    data_compra: purchase,
    billing_month: cycle.billing_month,
    data_vencimento: cycle.data_vencimento,
    forma_pagamento: 'credito',
    invoice_unlinked: false,
  }
  // Mesma regra da compra nova no cartão (`resolveWaStatus` com cartão nunca
  // marca pago). Troca de um cartão por outro não mexe na situação.
  if (!row.credit_card_id) {
    patch.status = 'pendente'
    patch.data_pagamento = null
  }
  return patch
}

/** Tirar o cartão desfaz o pacote; o vencimento volta para a data da compra. */
export function buildCardUnlinkPatch(row: CardLinkRow): {
  credit_card_id: null; billing_month: null; data_vencimento: string; forma_pagamento: null
} {
  return {
    credit_card_id: null,
    billing_month: null,
    data_vencimento: cardPurchaseDate(row),
    forma_pagamento: null,
  }
}

/** Mesmo pacote, nas chaves que `commit_whatsapp_financial_turn` entende. */
export function cardLinkRpcChanges(patch: CardLinkPatch): Record<string, unknown> {
  return {
    credit_card_id: patch.credit_card_id,
    purchase_date: patch.data_compra,
    billing_month: patch.billing_month,
    due_date: patch.data_vencimento,
    payment_method: patch.forma_pagamento,
    invoice_unlinked: false,
    ...(patch.status ? { status: patch.status } : {}),
  }
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']

/** "2027-01" → "janeiro". Vazio quando não há mês. */
export function billingMonthLabel(billingMonth: unknown): string {
  const m = Number(String(billingMonth ?? '').split('-')[1])
  return m >= 1 && m <= 12 ? MONTHS[m - 1] : ''
}

export interface CardLinkPlanRow extends CardLinkRow {
  recurrence_group_id?: string | null
  billing_month?: string | null
}

export interface CardLinkPlan {
  /** Alvo → pacote a gravar (chaves da RPC). Ausente = não liga (ver `skipped`). */
  anchors: Map<string, Record<string, unknown>>
  /** Demais parcelas vivas das séries ligadas. */
  siblings: Array<{ id: string; changes: Record<string, unknown> }>
  /** Alvo → mês da fatura de destino que já consta como paga. */
  skipped: Map<string, string>
  /** Meses de fatura de destino, para quem precisa conferir pagamento. */
  months: string[]
}

/**
 * Planeja o vínculo para os alvos e as parcelas irmãs. Puro: quem chama lê as
 * linhas e diz quais faturas de destino já têm pagamento (`paidMonths`).
 * Fatura paga nunca recebe compra em silêncio — o alvo (e a série dele) fica
 * de fora e o recibo avisa.
 */
export function planCardLink(args: {
  anchors: CardLinkPlanRow[]
  siblings: CardLinkPlanRow[]
  card: CardLinkCard
  paidMonths?: Set<string>
}): CardLinkPlan {
  const paid = args.paidMonths ?? new Set<string>()
  const plan: CardLinkPlan = { anchors: new Map(), siblings: [], skipped: new Map(), months: [] }
  const months = new Set<string>()
  for (const anchor of args.anchors) {
    const group = anchor.recurrence_group_id
      ? args.siblings.filter((s) => s.recurrence_group_id === anchor.recurrence_group_id && s.id !== anchor.id)
      : []
    const rows = [anchor, ...group].map((row) => ({ row, patch: buildCardLinkPatch(row, args.card) }))
    if (!rows[0].patch) continue
    const moving = rows.filter(({ row, patch }) =>
      !!patch && !(row.credit_card_id === args.card.id && row.billing_month === patch.billing_month))
    for (const { patch } of moving) if (patch?.billing_month) months.add(patch.billing_month)
    const closed = moving.find(({ patch }) => !!patch?.billing_month && paid.has(patch.billing_month))
    if (closed) {
      plan.skipped.set(anchor.id, String(closed.patch!.billing_month))
      continue
    }
    plan.anchors.set(anchor.id, cardLinkRpcChanges(rows[0].patch))
    for (const { row, patch } of rows.slice(1)) {
      if (patch) plan.siblings.push({ id: row.id, changes: cardLinkRpcChanges(patch) })
    }
  }
  plan.months = [...months]
  return plan
}
