/**
 * Formatação pt-BR — comportamento atual.
 */

export function formatCurrency(value: number, _currency = 'BRL'): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(value)
}

export function formatCurrencyCode(_currency: string): string {
  return 'BRL'
}

export function getCurrencySymbol(_currency: string): string {
  return 'R$'
}
