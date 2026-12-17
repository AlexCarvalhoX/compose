/**
 * Move I.35 — régua de aviso de vencimento (fonte única).
 *   D-7  : só modo 'week' e valor >= R$ 300
 *   D-1  : modos 'week' e 'eve' (fluxo digest existente)
 *   D0   : sempre (fluxo digest existente)
 *   D+1  : sempre, uma vez (dedup diário + janela de 1 dia)
 *   resto: nada
 */
export type DueStep = 'week' | 'eve' | 'day' | 'overdue' | 'skip'
export const WEEK_MIN_VALUE = 300

export function dueReminderStep(diffDays: number, valor: number, mode: string): DueStep {
  if (diffDays === -1) return 'overdue'
  if (diffDays === 0) return 'day'
  if (diffDays === 1) return mode === 'day' ? 'skip' : 'eve'
  if (diffDays === 7) return mode === 'week' && valor >= WEEK_MIN_VALUE ? 'week' : 'skip'
  return 'skip'
}
