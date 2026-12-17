/**
 * Formatação INTL — exibe a moeda conforme o código ISO 4217 informado.
 */

export function formatCurrency(value: number, currency = 'BRL'): string {
  const code = currency.toUpperCase()
  try {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: code,
    }).format(value)
  } catch {
    // Fallback para BRL se currency inválida.
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    }).format(value)
  }
}

export function formatCurrencyCode(currency: string): string {
  return currency.toUpperCase()
}

export function getCurrencySymbol(currency: string): string {
  const map: Record<string, string> = {
    BRL: 'R$',
    USD: '$',
    EUR: '€',
    GBP: '£',
    JPY: '¥',
    CHF: 'CHF',
    AUD: 'A$',
    CAD: 'C$',
    SEK: 'kr',
    NOK: 'kr',
    DKK: 'kr',
    KRW: '₩',
    INR: '₹',
    MXN: 'MX$',
    ARS: 'ARS$',
  }
  return map[currency.toUpperCase()] ?? currency.toUpperCase()
}
