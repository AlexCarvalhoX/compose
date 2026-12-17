/**
 * Locale resolution — único ponto de decisão BR vs INTL.
 *
 * Regra: `profiles.locale` é a fonte da verdade.
 * - 'pt-BR' → trilha brasileira congelada (comportamento atual).
 * - 'intl'  → trilha internacional (moeda estrangeira, DDI externo, prompts EU/US).
 *
 * Nunca inferir locale de texto, idioma do áudio, ou símbolo de moeda.
 * A escolha acontece no cadastro/override e é propagada via contexto.
 */

export type Locale = 'pt-BR' | 'intl'

export interface LocaleProfile {
  locale?: string | null
  phone_country_code?: string | null
  default_currency?: string | null
}

export function resolveLocale(profile: LocaleProfile | null | undefined): Locale {
  if (!profile) return 'pt-BR'
  return profile.locale === 'intl' ? 'intl' : 'pt-BR'
}

export function resolveDefaultCurrency(profile: LocaleProfile | null | undefined): string {
  if (!profile) return 'BRL'
  const currency = (profile.default_currency ?? 'BRL').toUpperCase()
  return /^[A-Z]{3}$/.test(currency) ? currency : 'BRL'
}

export function isBrazil(profile: LocaleProfile | null | undefined): boolean {
  return resolveLocale(profile) === 'pt-BR'
}
