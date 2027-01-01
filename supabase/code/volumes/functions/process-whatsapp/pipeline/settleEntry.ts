/**
 * settleEntry — baixa e reversão de baixa pelo WhatsApp (Move I.36).
 *
 * "paguei a luz" / "recebi do cliente" / "não paguei, volta pra pendente".
 *
 * A IA decide a DIREÇÃO (capability + user_quote literal, já conferida no
 * resolver). O código só executa o fato no lançamento numerado que a IA
 * apontou, dentro do espaço onde ele existe, e conta a verdade:
 *  - mudou → recibo com o estado novo;
 *  - já estava assim → "nada mudou";
 *  - compra no cartão → a baixa é da fatura, no app (não mexe em nada).
 * Nunca diz "anotei" sem linha afetada (`.select()`).
 */

export type SettleCapability = 'mark_as_paid' | 'mark_as_received' | 'mark_as_pending'

export const SETTLE_CAPABILITIES: ReadonlySet<string> = new Set([
  'mark_as_paid',
  'mark_as_received',
  'mark_as_pending',
])

export interface SettleTarget {
  id: string
  table: 'contas_pagar' | 'contas_receber' | string
  org_id?: string | null
  description?: string | null
  amount?: number | null
  status?: string | null
  date?: string | null
  credit_card_id?: string | null
  row_ids?: string[]
  open_installments?: Array<{ id: string; date: string | null; installment_number?: number | null }>
}

export type SettleOutcome =
  | { kind: 'changed'; direction: 'expense' | 'income'; to: 'pago' | 'pendente'; description: string; amount: number | null; date: string; dueDate: string | null; installment?: number | null }
  | { kind: 'unchanged'; direction: 'expense' | 'income'; to: 'pago' | 'pendente'; description: string }
  | { kind: 'card_purchase'; description: string }
  | { kind: 'direction_mismatch'; direction: 'expense' | 'income'; description: string }
  | { kind: 'no_target' }
  | { kind: 'failed'; reason: string }

const PAID = new Set(['pago', 'recebido'])

/** Data dita pela pessoa ("paguei ontem" vira requested_value ISO). Só aceita ISO válido e não futuro. */
export function pickSettleDate(requested: string | null | undefined, today: string): string {
  const v = String(requested ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(v) && v <= today) return v
  return today
}

/** Qual linha da operação muda: pagar → parcela aberta mais antiga; reverter → a própria linha apontada. */
export function pickSettleRowId(target: SettleTarget, to: 'pago' | 'pendente'): string {
  if (to === 'pago' && target.open_installments?.length) return target.open_installments[0].id
  return target.id
}

export async function settleEntry(args: {
  // deno-lint-ignore no-explicit-any
  supabase: any
  target: SettleTarget | null | undefined
  capability: SettleCapability
  fallbackOrgId: string
  today: string
  requestedDate?: string | null
}): Promise<SettleOutcome> {
  const { target } = args
  if (!target?.id) return { kind: 'no_target' }
  const isIncome = target.table === 'contas_receber'
  const direction: 'expense' | 'income' = isIncome ? 'income' : 'expense'
  const to: 'pago' | 'pendente' = args.capability === 'mark_as_pending' ? 'pendente' : 'pago'
  const description = String(target.description ?? 'o lançamento').trim()

  // "recebido" sobre despesa (ou "pago" sobre receita) não é baixa: é outra
  // direção. Nunca grava — devolve a dúvida para a pessoa.
  if ((args.capability === 'mark_as_received' && !isIncome) || (args.capability === 'mark_as_paid' && isIncome)) {
    return { kind: 'direction_mismatch', direction, description }
  }

  // Cancelado não é baixa de fatura nem de conta — checar antes do cartão.
  if (String(target.status ?? '').toLowerCase() === 'cancelado') return { kind: 'no_target' }

  // Compra no cartão: quem é paga é a fatura. Mexer na linha quebra a fatura.
  if (!isIncome && target.credit_card_id) return { kind: 'card_purchase', description }

  const table = isIncome ? 'contas_receber' : 'contas_pagar'
  const dateCol = isIncome ? 'data_recebimento' : 'data_pagamento'
  const orgId = target.org_id ?? args.fallbackOrgId
  const rowId = pickSettleRowId(target, to)

  const { data: current, error: readErr } = await args.supabase
    .from(table)
    .select(`id, status, valor, data_vencimento, parcela_atual, ${dateCol}`)
    .eq('id', rowId)
    .eq('organization_id', orgId)
    .maybeSingle()
  if (readErr) return { kind: 'failed', reason: `read:${readErr.message}` }
  if (!current) return { kind: 'no_target' }

  const currentStatus = String(current.status ?? '').toLowerCase()
  const alreadyPaid = PAID.has(currentStatus)
  if (currentStatus === 'cancelado') return { kind: 'no_target' }
  if ((to === 'pago' && alreadyPaid) || (to === 'pendente' && !alreadyPaid)) {
    return { kind: 'unchanged', direction, to, description }
  }

  const settleDate = pickSettleDate(args.requestedDate, args.today)
  const patch: Record<string, unknown> = to === 'pago'
    ? { status: isIncome ? 'recebido' : 'pago', [dateCol]: settleDate }
    : { status: 'pendente', [dateCol]: null }

  const { data: updated, error } = await args.supabase
    .from(table)
    .update(patch)
    .eq('id', rowId)
    .eq('organization_id', orgId)
    .select('id')
  if (error) return { kind: 'failed', reason: `update:${error.message}` }
  if (!updated?.length) return { kind: 'failed', reason: 'no_rows_affected' }

  console.info('[wa_settle_applied]', JSON.stringify({
    table, row_id: rowId, org_id: orgId, from: currentStatus, to: patch.status,
  }))
  return {
    kind: 'changed',
    direction,
    to,
    description,
    amount: current.valor != null ? Number(current.valor) : (target.amount ?? null),
    date: settleDate,
    dueDate: current.data_vencimento ?? null,
    installment: current.parcela_atual ?? null,
  }
}

const brl = (n: number | null) =>
  n == null ? '' : ` ${n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
const br = (iso: string | null) => (iso ? iso.split('-').reverse().slice(0, 2).join('/') : '')

export function renderSettleReply(outcome: SettleOutcome, appUrl: string): string | null {
  switch (outcome.kind) {
    case 'changed': {
      const verb = outcome.direction === 'income' ? 'recebida' : 'paga'
      if (outcome.to === 'pago') {
        return `✅ *${outcome.description}*${brl(outcome.amount)} — ${verb} em ${br(outcome.date)}.\nJá saiu ${outcome.direction === 'income' ? 'como entrada' : 'do seu saldo'} e não te lembro mais dela.`
      }
      const when = outcome.dueDate ? ` Vence em ${br(outcome.dueDate)} — te aviso antes.` : ''
      return `↩️ *${outcome.description}*${brl(outcome.amount)} voltou para ${outcome.direction === 'income' ? 'a receber' : 'a pagar'}.${when}\nQuando ${outcome.direction === 'income' ? 'receber' : 'pagar'}, é só me dizer.`
    }
    case 'unchanged':
      return outcome.to === 'pago'
        ? `*${outcome.description}* já estava ${outcome.direction === 'income' ? 'recebida' : 'paga'} — nada mudou. 🙂`
        : `*${outcome.description}* já estava ${outcome.direction === 'income' ? 'a receber' : 'a pagar'} — nada mudou. 🙂`
    case 'direction_mismatch':
      return outcome.direction === 'expense'
        ? `*${outcome.description}* está anotado como *gasto*. Se na verdade foi dinheiro que entrou, me diz _"é receita"_ que eu troco. 🙂`
        : `*${outcome.description}* está anotado como *entrada*. Se na verdade foi um gasto, me diz _"é despesa"_ que eu troco. 🙂`
    case 'card_purchase':
      return `*${outcome.description}* foi no cartão — quem se paga é a fatura, não a compra. Dá baixa na fatura em ${appUrl}. 🙂`
    default:
      return null
  }
}

/** Várias contas no mesmo pedido ("não paguei nenhuma"): um recibo só, em lista. */
export function renderSettleBatch(outcomes: SettleOutcome[], appUrl: string): string | null {
  const useful = outcomes.filter((o) => o.kind === 'changed' || o.kind === 'unchanged' || o.kind === 'card_purchase' || o.kind === 'direction_mismatch')
  if (useful.length <= 1) return useful[0] ? renderSettleReply(useful[0], appUrl) : null
  const changed = useful.filter((o): o is Extract<SettleOutcome, { kind: 'changed' }> => o.kind === 'changed')
  const rest = useful.filter((o) => o.kind !== 'changed')
  const out: string[] = []
  const toPending = changed.filter((o) => o.to === 'pendente')
  const toPaid = changed.filter((o) => o.to === 'pago')
  if (toPending.length) {
    out.push(`↩️ Voltaram para *a pagar/receber* (${toPending.length}):`)
    for (const o of toPending) out.push(`• ${o.description}${brl(o.amount)}${o.dueDate ? ` — vence ${br(o.dueDate)}` : ''}`)
    out.push('Te aviso antes de cada vencimento. Quando pagar, é só me dizer.')
  }
  if (toPaid.length) {
    if (out.length) out.push('')
    out.push(`✅ Baixa feita (${toPaid.length}):`)
    for (const o of toPaid) out.push(`• ${o.description}${brl(o.amount)} — ${br(o.date)}`)
  }
  for (const o of rest) {
    const t = renderSettleReply(o, appUrl)
    if (t) { if (out.length) out.push(''); out.push(t) }
  }
  return out.join('\n')
}
