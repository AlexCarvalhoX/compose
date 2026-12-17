/**
 * Copy do aviso de vencimento (plano empresarial).
 *
 * Regra: aqui só entra FATO já apurado — descrição, valor, data. Esta função
 * não consulta banco, não decide elegibilidade e não fala com a IA. Fica
 * isolada porque copy solta dentro de edge function é proibida no projeto
 * (`_shared/PROMPT_STYLE.md`).
 */

export interface DueAlertItem {
  descricao: string
  valor: number
  data_vencimento: string // YYYY-MM-DD
}

export interface DueAlertInput {
  /** Hoje em BRT, YYYY-MM-DD. */
  today: string
  /** Antecedência configurada, 0..7. */
  leadDays: number
  /** Contas a pagar dentro da janela (inclui atrasadas). */
  payables: DueAlertItem[]
  /** Contas a receber dentro da janela — vazio quando o escopo é só despesa. */
  receivables: DueAlertItem[]
}

const SEP = '━━━━━━━━━━━━━━━'

export function formatBRL(n: number): string {
  return Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

function ddmm(iso: string): string {
  const [, m, d] = iso.split('-')
  return `${d}/${m}`
}

function daysBetween(from: string, to: string): number {
  const [ay, am, ad] = from.split('-').map(Number)
  const [by, bm, bd] = to.split('-').map(Number)
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000)
}

/** Rótulo do grupo: atrasadas, hoje, amanhã ou a data. */
export function groupLabel(today: string, due: string): string {
  const diff = daysBetween(today, due)
  if (diff < 0) return 'Atrasadas'
  if (diff === 0) return 'Hoje'
  if (diff === 1) return 'Amanhã'
  return `Em ${diff} dias (${ddmm(due)})`
}

function renderGroups(today: string, items: DueAlertItem[]): { block: string; total: number } {
  const order: string[] = []
  const groups = new Map<string, DueAlertItem[]>()
  const sorted = [...items].sort((a, b) =>
    a.data_vencimento === b.data_vencimento
      ? Number(b.valor) - Number(a.valor)
      : a.data_vencimento < b.data_vencimento ? -1 : 1
  )
  let total = 0
  for (const it of sorted) {
    total += Number(it.valor) || 0
    const label = groupLabel(today, it.data_vencimento)
    if (!groups.has(label)) { groups.set(label, []); order.push(label) }
    groups.get(label)!.push(it)
  }
  const block = order
    .map((label) => {
      const lines = groups.get(label)!
        .map((it) => `• ${it.descricao?.trim() || 'Sem descrição'} · ${formatBRL(Number(it.valor))}`)
        .join('\n')
      return `*${label}*\n${lines}`
    })
    .join('\n\n')
  return { block, total }
}

/**
 * Monta a mensagem. Devolve `null` quando não há nada na janela — silêncio é
 * resposta válida e nenhuma mensagem deve sair.
 */
export function buildDueAlertMessage(input: DueAlertInput): string | null {
  const payables = input.payables || []
  const receivables = input.receivables || []
  if (payables.length === 0 && receivables.length === 0) return null

  const windowLabel = input.leadDays <= 0
    ? 'hoje'
    : input.leadDays === 1
      ? 'até amanhã'
      : `nos próximos ${input.leadDays} dias`

  const parts: string[] = [`⏰ *Vencimentos — ${windowLabel}*`]

  let grandTotal = 0
  if (payables.length > 0) {
    const { block, total } = renderGroups(input.today, payables)
    grandTotal += total
    parts.push(block)
    parts.push(`Total a pagar: *${formatBRL(total)}*`)
  }

  if (receivables.length > 0) {
    const { block, total } = renderGroups(input.today, receivables)
    grandTotal += total
    parts.push(`${SEP}\n💰 *A receber*`)
    parts.push(block)
    parts.push(`Total a receber: *${formatBRL(total)}*`)
  }

  // Silencia o aviso vazio de valor: se tudo somou zero, o número não ajuda.
  if (grandTotal <= 0) return null

  return parts.join('\n\n')
}
