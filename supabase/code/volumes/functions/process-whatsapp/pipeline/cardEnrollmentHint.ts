/**
 * Convite de cadastro de cartão.
 *
 * Print de notificação de compra ("compra aprovada na Havan") não podia virar
 * lançamento mudo: se o RESOLVER diz que citou um cartão e não conseguiu
 * resolvê-lo no catálogo, o recibo convida o cadastro em vez de silenciar.
 *
 * PROIBIDO varrer texto atrás de nome de banco (trace 32093040: comprovante de
 * Pix Mercado Pago → Neon virou "sua compra foi no Neon"). Comprovante de Pix
 * não tem cartão, e quem decide isso é a IA via `card_state`.
 */

import type { ContextEnvelope } from './contextEnvelope.ts'

function norm(value: string): string {
  return value
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR').trim()
}

export interface CardEnrollmentCandidate {
  card_state?: string | null
  card_quote?: string | null
  card_quote_grounded?: boolean | null
  payment_method_quote?: string | null
  payment_method_quote_grounded?: boolean | null
}

/**
 * Devolve o trecho citado pelo usuário que o resolver marcou como cartão NÃO
 * resolvido e que não existe no catálogo da org — ou null quando não há
 * convite a fazer.
 *
 * Contrato: só `card_state === 'unresolved'` com citação ancorada convida.
 * `none` (Pix/TED/transferência), `chosen` e `ambiguous` nunca convidam.
 */
export function detectUnregisteredIssuer(
  item: CardEnrollmentCandidate | null | undefined,
  envelope: Pick<ContextEnvelope, 'cards'> | undefined,
): string | null {
  if (!item) return null
  if (item.card_state !== 'unresolved') return null
  if (item.card_quote_grounded === false) return null
  const quote = (item.card_quote ?? '').trim()
  if (!quote || quote.length < 2) return null

  const needle = norm(quote)
  const known = (envelope?.cards ?? []).map((c) => norm(c.name))
  if (known.some((name) => name.includes(needle) || needle.includes(name))) return null
  return quote
}

export function buildCardEnrollmentHint(issuer: string): string {
  return `\n\n💳 _Vi que essa compra foi no *${issuer}*, mas você ainda não tem esse cartão cadastrado. Se cadastrar em app-axia.com.br/meus-cartoes, eu já jogo as próximas na fatura certa._`
}

/**
 * Move C.1 — mecânica de pagamento declarada, sem emissor.
 *
 * Trace b5f80aeb (28/08/2026): "gastei cinquenta reais no cartão de crédito
 * ponto gasolina" virou lançamento à vista e a menção sumiu sem uma palavra.
 * Calado não é acolher: o fato citado vira convite (org sem cartão) ou
 * pergunta com os cartões reais (org com cartão, decidida fora daqui).
 *
 * Contrato: só a citação ANCORADA declarada pelo modelo conta. PROIBIDO varrer
 * texto atrás de "crédito" — Pix e transferência seguem mudos.
 */
export function detectPaymentMethodMention(
  item: CardEnrollmentCandidate | null | undefined,
): string | null {
  if (!item) return null
  // Emissor citado tem caminho próprio (identidade de cartão): não duplica fala.
  if ((item.card_quote ?? '').trim().length >= 2) return null
  if (item.payment_method_quote_grounded === false) return null
  const quote = (item.payment_method_quote ?? '').trim()
  if (!quote || quote.length < 2) return null
  return quote
}

export function buildPaymentMethodEnrollmentHint(): string {
  return '\n\n💳 _Você disse que foi no cartão, mas ainda não tem nenhum cadastrado — por isso entrou como pago. Cadastre em app-axia.com.br/meus-cartoes que eu jogo as próximas direto na fatura._'
}

/**
 * Emissor entendido, mas com mais de um cartão desse emissor no catálogo.
 * A IA não chuta — pergunta. O lançamento já está gravado.
 */
export function buildCardAmbiguityHint(quote: string, names: string[]): string {
  const list = names.length === 2
    ? `${names[0]} e ${names[1]}`
    : `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`
  return `\n\n💳 _A compra foi no *${quote}*, mas você tem ${names.length}: ${list}. Me diz "cartão ${names[0]}" que eu jogo pra fatura certa._`
}
