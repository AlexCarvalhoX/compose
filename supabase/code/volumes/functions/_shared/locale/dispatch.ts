/**
 * Locale Dispatch (PR-3) — ponto único de bifurcação em runtime.
 *
 * Objetivo: decidir se um call-site sensível a locale usa a trilha BR (frozen,
 * comportamento atual) ou a trilha INTL (nova, isolada em `_shared/locale/`).
 *
 * Regras:
 * - Se `locale === 'pt-BR'` → SEMPRE trilha BR (byte-idêntico ao snapshot).
 * - Se `locale === 'intl'`:
 *     - Só usa trilha INTL quando `AXIA_INTL_DISPATCH_ENABLED === '1'`.
 *     - Caso contrário, cai em BR (fail-safe). Zero risco pra usuário pt-BR.
 *
 * A flag de env é o botão de rollback: setar OFF volta ao modo log-only sem
 * deploy. A trilha BR permanece protegida pelos testes SHA256 em qualquer
 * cenário — este helper NUNCA toca nos módulos BR.
 *
 * Contexto ambient (globalThis) — o `locale` do usuário é setado pelo
 * `runPipelineV2` / `runPipelineV3` no início do turno. Reception, edit e
 * outros helpers profundos consomem via `getCurrentLocale()` sem precisar
 * threadar por todas as 20+ chamadas de `executeIntent(...)`.
 */

import type { Locale } from './resolve.ts'
import { getParsers, getPrompts } from './registry.ts'
import * as brParsers from './parsers/br.ts'
import * as brPrompts from './prompts/br.ts'
import { flagEnabled } from '../flags/registry.ts'

const LOCALE_KEY = '__axiaCurrentLocale'
const CURRENCY_KEY = '__axiaCurrentDefaultCurrency'

// deno-lint-ignore no-explicit-any
const _g = globalThis as any

export function setCurrentLocale(locale: Locale | null | undefined, defaultCurrency?: string | null): void {
  _g[LOCALE_KEY] = locale === 'intl' ? 'intl' : 'pt-BR'
  _g[CURRENCY_KEY] = (defaultCurrency ?? 'BRL').toUpperCase()
}

export function getCurrentLocale(): Locale {
  return _g[LOCALE_KEY] === 'intl' ? 'intl' : 'pt-BR'
}

export function getCurrentDefaultCurrency(): string {
  const v = _g[CURRENCY_KEY]
  return typeof v === 'string' && /^[A-Z]{3}$/.test(v) ? v : 'BRL'
}

export function clearCurrentLocale(): void {
  delete _g[LOCALE_KEY]
  delete _g[CURRENCY_KEY]
}

/**
 * Feature-flag global de dispatch INTL. Default OFF — mesmo cadastrando
 * usuário como `intl`, ele continua no comportamento BR até a flag ser
 * ligada em `app_settings` / env.
 */
export function isIntlDispatchEnabled(): boolean {
  return flagEnabled('AXIA_INTL_DISPATCH_ENABLED')
}

/**
 * Decide qual conjunto de parsers usar para o turno atual.
 *   - locale='pt-BR' → sempre BR (frozen).
 *   - locale='intl' + flag ON → INTL.
 *   - locale='intl' + flag OFF → BR (fail-safe).
 *
 * Também emite telemetria estruturada por stage pra auditar produção.
 */
export function getEffectiveParsers(stage: 'amount' | 'normalizer' | 'transcribe'): {
  parsers: typeof brParsers
  effective_locale: Locale
  dispatched: boolean
} {
  const locale = getCurrentLocale()
  const flag = isIntlDispatchEnabled()
  const shouldDispatch = locale === 'intl' && flag
  const effective: Locale = shouldDispatch ? 'intl' : 'pt-BR'

  if (shouldDispatch) {
    console.info('[locale_route_dispatched]', JSON.stringify({
      stage,
      requested_locale: locale,
      effective_locale: effective,
      currency: getCurrentDefaultCurrency(),
    }))
  }

  return {
    parsers: getParsers(effective) as unknown as typeof brParsers,
    effective_locale: effective,
    dispatched: shouldDispatch,
  }
}

/**
 * Wrapper de `assertAmountGrounded` que dispatcha por locale. BR usa o
 * helper frozen (unchanged); INTL usa parsers/intl.ts (que reconhece €/$/£).
 */
export function assertAmountGroundedByLocale(args: {
  rawMessage: string | null | undefined
  amount: number
  installments?: number | null
  amountSourceText?: string | null
  canonicalMessage?: string | null
}): ReturnType<typeof brParsers.assertAmountGrounded> {
  const { parsers } = getEffectiveParsers('amount')
  return parsers.assertAmountGrounded(args)
}

/**
 * Decide qual conjunto de PROMPTS (áudio/imagem) usar para o turno atual.
 * Mesma regra do parsers: BR sempre; INTL só com flag ON.
 */
export function getEffectivePrompts(stage: 'transcribe_audio' | 'transcribe_image'): {
  prompts: typeof brPrompts
  effective_locale: Locale
  dispatched: boolean
} {
  const locale = getCurrentLocale()
  const flag = isIntlDispatchEnabled()
  const shouldDispatch = locale === 'intl' && flag
  const effective: Locale = shouldDispatch ? 'intl' : 'pt-BR'

  if (shouldDispatch) {
    console.info('[locale_route_dispatched]', JSON.stringify({
      stage,
      requested_locale: locale,
      effective_locale: effective,
      currency: getCurrentDefaultCurrency(),
    }))
  }

  return {
    prompts: getPrompts(effective) as unknown as typeof brPrompts,
    effective_locale: effective,
    dispatched: shouldDispatch,
  }
}
