/**
 * Move I.45 — Conferência aritmética do total impresso em prints de lista.
 *
 * Quando um print mostra um TOTAL impresso no topo/rodapé (ex.: R$ 2.417,20)
 * mas os itens legíveis somam menos (ex.: R$ 2.044,84 porque um gasto ficou
 * cortado ou atrás de um botão), o sistema NUNCA cria item com a diferença —
 * dinheiro só existe se alguém disse. Em vez disso, envia um aviso curto em
 * mensagem própria logo após o recibo (Move I.46) para a pessoa mandar o
 * print sem corte sem correr risco de ficar escondido no "Ler mais".
 *
 * Conferência 100% aritmética (sem regex, sem semântica).
 */

const GAP_TOLERANCE_BRL = 0.05

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function formatBrl(v: number): string {
  return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

export interface PrintedTotalGap {
  printedTotal: number
  registeredTotal: number
  missingAmount: number
}

/** Calcula a lacuna entre o total impresso ancorado e o total efetivamente registrado. */
export function detectPrintedTotalGap(
  printedTotal: number | null | undefined,
  registeredTotal: number | null | undefined,
  /**
   * Somas candidatas de lançamentos já gravados em turnos anteriores que este
   * print pode estar apenas completando (ex.: lote anterior que faltava 1 item).
   * Se `registeredTotal + candidata` fecha exatamente `printedTotal` (±R$ 0,05),
   * o total da lista inteira fechou — não existe lacuna. Conferência 100% aritmética.
   */
  complementBaselineTotals: number[] = [],
): PrintedTotalGap | null {
  const printed = Number(printedTotal)
  const registered = Number(registeredTotal)
  if (!Number.isFinite(printed) || printed <= 0) return null
  if (!Number.isFinite(registered) || registered <= 0) return null
  const diff = round2(printed - registered)
  if (diff < GAP_TOLERANCE_BRL) return null
  for (const baseline of complementBaselineTotals) {
    if (!Number.isFinite(baseline) || baseline <= 0) continue
    if (Math.abs(round2(printed - (registered + baseline))) <= GAP_TOLERANCE_BRL) {
      return null
    }
  }
  return {
    printedTotal: round2(printed),
    registeredTotal: round2(registered),
    missingAmount: diff,
  }
}

/** Mensagem curta de aviso separado quando o total impresso é maior que o lido. */
export function buildPrintedTotalGapNotice(
  printedTotal: number | null | undefined,
  registeredTotal: number | null | undefined,
  formatMoney: (v: number) => string = formatBrl,
  complementBaselineTotals: number[] = [],
): string | null {
  const gap = detectPrintedTotalGap(printedTotal, registeredTotal, complementBaselineTotals)
  if (!gap) return null
  return `⚠️ *Atenção ao total:* no print aparece total de *${formatMoney(gap.printedTotal)}*, mas só consegui ler *${formatMoney(gap.registeredTotal)}* (faltam *${formatMoney(gap.missingAmount)}*). Faltou algum gasto escondido ou cortado? Manda o print sem corte que eu completo.`
}