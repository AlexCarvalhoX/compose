/**
 * Helpers compartilhados de cálculo de fatura de cartão.
 *
 * Usados tanto pelo Pipeline V2 (pipeline/execute.ts) quanto pelo
 * agent legacy (process-whatsapp/index.ts) — fonte única de verdade
 * para evitar regressão tipo "data_vencimento = data da compra".
 */

/**
 * Mês de competência da fatura (YYYY-MM) com base na data da compra
 * e no dia de fechamento do cartão.
 *
 * Regra: se a compra foi feita ANTES (ou no dia) do fechamento → fatura do mês corrente.
 * Se foi DEPOIS do fechamento → fatura do mês seguinte.
 */
export function calcBillingMonth(purchaseDate: string, closingDay: number): string {
  const d = new Date(purchaseDate + 'T00:00:00Z')
  let month = d.getUTCMonth() + 1
  let year = d.getUTCFullYear()
  if (d.getUTCDate() > closingDay) month += 1
  if (month > 12) {
    year += Math.floor((month - 1) / 12)
    month = ((month - 1) % 12) + 1
  }
  return `${year}-${String(month).padStart(2, '0')}`
}

/**
 * Data real de vencimento da fatura (YYYY-MM-DD).
 * billingMonth = "YYYY-MM" do mês de competência
 * dueDay = dia do vencimento (clampa pro último dia do mês quando necessário, ex: dia 31 em fevereiro)
 */
export function calculateDueDate(billingMonth: string, dueDay: number): string {
  const [y, m] = billingMonth.split('-').map(Number)
  // último dia real do mês (ex: 28/29 em fev, 30 em abril)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const day = Math.min(Math.max(1, dueDay), lastDay)
  return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * Dado dataCompra + closingDay + dueDay, devolve diretamente
 * { billing_month, data_vencimento } prontos pra inserir em contas_pagar.
 *
 * Se dueDay não for informado (cartão antigo sem due_day populado), cai no fallback
 * legacy: data_vencimento = dataCompra. Isso preserva comportamento anterior pra
 * cartões mal cadastrados (em vez de quebrar).
 */
export function resolveCardDueDate(args: {
  purchaseDate: string
  closingDay: number | null | undefined
  dueDay: number | null | undefined
}): { billing_month: string | null; data_vencimento: string } {
  const { purchaseDate, closingDay, dueDay } = args
  if (!closingDay) {
    return { billing_month: null, data_vencimento: purchaseDate }
  }
  const billing_month = calcBillingMonth(purchaseDate, closingDay)
  if (!dueDay) {
    // closing_day OK mas due_day ausente: pelo menos calcula billing_month, vencimento = compra
    return { billing_month, data_vencimento: purchaseDate }
  }
  return { billing_month, data_vencimento: calculateDueDate(billing_month, dueDay) }
}
