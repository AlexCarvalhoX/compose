/**
 * Helpers de ancoragem em LOTE — resolvem hints como "primeiro", "#3",
 * "uber", "750" para identificar item dentro de um batch pendente.
 *
 * Usado por `edit.ts` (executeAction → edit_batch_item_field, etc.).
 */

export const POSITION_WORDS: Record<string, number> = {
  primeiro: 1, primeira: 1, um: 1,
  segundo: 2, segunda: 2, dois: 2, duas: 2,
  terceiro: 3, terceira: 3, tres: 3, três: 3,
  quarto: 4, quarta: 4, quatro: 4,
  quinto: 5, quinta: 5, cinco: 5,
  sexto: 6, sexta: 6, seis: 6,
  setimo: 7, sétimo: 7, sete: 7,
  oitavo: 8, oito: 8,
  nono: 9, nove: 9,
  decimo: 10, décimo: 10, dez: 10,
}

export function formatBatchItemLabel(it: any, idx: number): string {
  const n = idx + 1
  const hint = String(it?.card_name ?? it?.counterparty_name ?? it?.description ?? `item ${n}`)
  const amount = Number(it?.amount_total ?? 0)
  const inst = Number(it?.installments ?? 1)
  let valStr: string
  try { valStr = amount.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) }
  catch { valStr = `R$ ${amount.toFixed(2)}` }
  return inst > 1 ? `#${n} ${hint} ${valStr} ${inst}x` : `#${n} ${hint} ${valStr}`
}

export interface BatchTargetMatch { index: number; item: any; label: string }

export function resolveBatchTargetMatches(items: any[], rawHint: string): BatchTargetMatch[] {
  const hint = rawHint.toLowerCase().trim()
  if (!hint) return []
  const numMatch = hint.match(/(?:^|\s|#)(\d{1,2})(?:\s|$)/)
  if (numMatch) {
    const pos = parseInt(numMatch[1], 10)
    if (pos >= 1 && pos <= items.length) {
      const it = items[pos - 1]
      return [{ index: pos - 1, item: it, label: formatBatchItemLabel(it, pos - 1) }]
    }
  }
  if (hint.includes('último') || hint.includes('ultimo')) {
    const idx = items.length - 1
    if (idx >= 0) return [{ index: idx, item: items[idx], label: formatBatchItemLabel(items[idx], idx) }]
  }
  for (const [word, n] of Object.entries(POSITION_WORDS)) {
    if (hint.includes(word) && n <= items.length) {
      return [{ index: n - 1, item: items[n - 1], label: formatBatchItemLabel(items[n - 1], n - 1) }]
    }
  }
  const textMatches: BatchTargetMatch[] = []
  items.forEach((it, idx) => {
    const haystack = [it?.card_name, it?.counterparty_name, it?.description, it?.fornecedor]
      .filter(Boolean).map((s) => String(s).toLowerCase()).join(' | ')
    if (haystack && haystack.includes(hint)) {
      textMatches.push({ index: idx, item: it, label: formatBatchItemLabel(it, idx) })
    }
  })
  if (textMatches.length > 0) return textMatches
  const valHint = hint.replace(/[^0-9k.,]/g, '')
  if (valHint) {
    let target = parseFloat(valHint.replace('k', '').replace(',', '.'))
    if (valHint.includes('k')) target *= 1000
    if (Number.isFinite(target) && target > 0) {
      items.forEach((it, idx) => {
        const amt = Number(it?.amount_total ?? 0)
        if (Math.abs(amt - target) < 0.5) {
          textMatches.push({ index: idx, item: it, label: formatBatchItemLabel(it, idx) })
        }
      })
    }
  }
  return textMatches
}
