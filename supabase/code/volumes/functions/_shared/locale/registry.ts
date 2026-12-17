/**
 * Locale Registry — dispatcher único por locale.
 *
 * Toda função sensível a locale (parsing, prompt, formatter) DEVE ser acessada
 * via este registry. TypeScript exige que cada locale tenha a mesma interface,
 * impedindo esquecer implementação em uma das trilhas.
 */

import type { Locale } from './resolve.ts'
import * as brParsers from './parsers/br.ts'
import * as intlParsers from './parsers/intl.ts'
import * as brPrompts from './prompts/br.ts'
import * as intlPrompts from './prompts/intl.ts'
import * as brFormatters from './formatters/br.ts'
import * as intlFormatters from './formatters/intl.ts'

export type Parsers = typeof brParsers
export type Prompts = typeof brPrompts
export type Formatters = typeof brFormatters

export const parsers: Record<Locale, Parsers> = {
  'pt-BR': brParsers,
  'intl': intlParsers as unknown as Parsers,
}

export const prompts: Record<Locale, Prompts> = {
  'pt-BR': brPrompts,
  'intl': intlPrompts,
}

export const formatters: Record<Locale, Formatters> = {
  'pt-BR': brFormatters,
  'intl': intlFormatters,
}

export function getParsers(locale: Locale): Parsers {
  return parsers[locale]
}

export function getPrompts(locale: Locale): Prompts {
  return prompts[locale]
}

export function getFormatters(locale: Locale): Formatters {
  return formatters[locale]
}
