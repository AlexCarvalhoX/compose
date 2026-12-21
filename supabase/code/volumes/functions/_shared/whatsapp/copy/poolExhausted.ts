/**
 * PR-C5 — Copy Vermelho unificada.
 *
 * Mensagem exibida quando o pool de unidades da org esgota.
 *
 * Dois dialetos, uma fonte:
 *   - WhatsApp: `poolExhaustedMessage()` — texto com marcação do canal.
 *   - Web: `poolExhaustedPayload()` — FATO estruturado, sem markdown e sem
 *     URL crua no texto. A tela decide como desenhar (botão, cor, ícone).
 *
 * Regra do plano mestre: aviso é fato, não fala. O código só entrega número
 * e caminho; a voz da Axia vive na resposta da IA, não em helper de copy.
 */

import {
  CREDIT_ADDON_PACKS,
  CREDIT_ADDON_VALIDITY_DAYS,
  formatBRL,
} from '../../pricing.ts'
import { computePoolBalance } from '../../pool/checkPool.ts'
import { UNITS_WEIGHT_NOTE, messagesEstimateLabel } from '../../unitsEstimate.ts'

const APP_BASE_URL = 'https://app-axia.com.br'
const UPGRADE_URL = `${APP_BASE_URL}/upgrade`
const MAX_QUOTE_LEN = 40

export type PoolExhaustedContext = {
  quote?: string | null
  messageType?: 'text' | 'audio' | 'image' | string | null
  receivedAt?: Date | string | number | null
  /** Data de compra (ISO) do pacote extra que zerou neste mês: o aviso diz que ele também acabou. */
  addonExhaustedOn?: string | null
  /** Mediana real de unidades por mensagem; sem ela nenhuma estimativa é dita. */
  unitsPerMessage?: number | null
}

/** "15/12" em horário de Brasília, ou null se a data não for legível. */
export function formatDayMonthBRT(ref?: Date | string | number | null): string | null {
  if (ref == null) return null
  const d = ref instanceof Date ? ref : new Date(ref)
  if (Number.isNaN(d.getTime())) return null
  const brt = new Date(d.getTime() - 3 * 60 * 60 * 1000)
  return `${String(brt.getUTCDate()).padStart(2, '0')}/${String(brt.getUTCMonth() + 1).padStart(2, '0')}`
}

/** O fato do bloqueio: só o saldo do mês, ou o saldo do mês E o pacote extra. */
function exhaustedFact(ctx?: PoolExhaustedContext): string {
  const addonDay = formatDayMonthBRT(ctx?.addonExhaustedOn)
  return addonDay
    ? `seu saldo de IA do mês e o pacote extra de ${addonDay} chegaram ao fim`
    : 'seu saldo de IA deste mês chegou ao fim'
}

function formatUnits(n: number): string {
  return Math.round(n).toLocaleString('pt-BR')
}

function formatPackLines(unitsPerMessage?: number | null): string[] {
  return CREDIT_ADDON_PACKS.map((p) => {
    const estimate = messagesEstimateLabel(p.units, unitsPerMessage)
    return `  +${formatUnits(p.units)} unidades — ${formatBRL(p.priceBrl)}${estimate ? ` (${estimate})` : ''}`
  })
}

function formatPacksInline(): string {
  return CREDIT_ADDON_PACKS
    .map((p) => `+${formatUnits(p.units)} por ${formatBRL(p.priceBrl)}`)
    .join(' ou ')
}

function formatTimeBRT(ref?: Date | string | number | null): string {
  const d = ref instanceof Date ? ref : ref != null ? new Date(ref) : new Date()
  const ms = Number.isNaN(d.getTime()) ? Date.now() : d.getTime()
  const brt = new Date(ms - 3 * 60 * 60 * 1000)
  const hh = String(brt.getUTCHours()).padStart(2, '0')
  const mm = String(brt.getUTCMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function sanitizeQuote(raw?: string | null): string | null {
  if (!raw) return null
  const clean = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/["“”]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return null
  // Sentinelas internos de mídia nunca viram citação literal de texto.
  if (/^\((?:imagem|foto|áudio|audio|documento|mídia|midia)\b[^)]*\)$/i.test(clean)) return null
  if (clean.length <= MAX_QUOTE_LEN) return clean
  return `${clean.slice(0, MAX_QUOTE_LEN - 1).trimEnd()}…`
}

function formatOrderReference(ctx?: PoolExhaustedContext): string {
  const type = String(ctx?.messageType ?? 'text').toLowerCase()
  if (type === 'image') return `sua foto das ${formatTimeBRT(ctx?.receivedAt)}`
  if (type === 'audio') return `seu áudio das ${formatTimeBRT(ctx?.receivedAt)}`
  const quoted = sanitizeQuote(ctx?.quote)
  if (quoted) return `"${quoted}"`
  return 'esse pedido'
}

export function poolExhaustedMessage(ctx?: PoolExhaustedContext): string {
  const renewsAt = formatDayMonth(nextPoolRenewalBRT())
  const orderRef = formatOrderReference(ctx)
  const hasEstimate = messagesEstimateLabel(CREDIT_ADDON_PACKS[0].units, ctx?.unitsPerMessage) !== null
  return [
    `⏸️ Não anotei ${orderRef} — ${exhaustedFact(ctx)}.`,
    'O que você já registrou continua salvo.',
    '',
    '📲 Para registrar agora:',
    `• Lance pelo app: ${APP_BASE_URL}`,
    `• Ou adicione um pacote extra (vale ${CREDIT_ADDON_VALIDITY_DAYS} dias) e me mande de novo:`,
    ...formatPackLines(ctx?.unitsPerMessage),
    `  ${UPGRADE_URL}`,
    ...(hasEstimate ? ['', UNITS_WEIGHT_NOTE] : []),
    '',
    `🔄 Seu saldo renova em ${renewsAt}. A partir daí é só me mandar normalmente 🧡`,
  ].join('\n')
}

/**
 * Lembrete curto (1 linha) para mensagens seguintes no mesmo dia após o aviso
 * completo já ter sido entregue via `claimNotice`. Sem chamar IA, sem silêncio.
 */
export function poolExhaustedShortMessage(ctx?: PoolExhaustedContext): string {
  const renewsAt = formatDayMonth(nextPoolRenewalBRT())
  const orderRef = formatOrderReference(ctx)
  return `Não anotei ${orderRef} — ${exhaustedFact(ctx)} (renova em ${renewsAt}). Lance pelo app (${APP_BASE_URL}) ou adicione um pacote extra em ${UPGRADE_URL} e me mande de novo.`
}

/**
 * Aviso de 80% do PRÓPRIO pacote extra (1× por pacote, via `claimNotice`).
 * O aviso mensal de 80% já saiu antes da compra; sem este, o pacote acabava
 * sem nenhum aviso.
 */
export function poolAddonUsageNoticeMessage(args: {
  purchased: number
  remaining: number
  purchasedAt?: Date | string | number | null
  unitsPerMessage?: number | null
}): string {
  const day = formatDayMonthBRT(args.purchasedAt)
  const pct = args.purchased > 0
    ? Math.min(99, Math.round(((args.purchased - args.remaining) / args.purchased) * 100))
    : 80
  const estimate = messagesEstimateLabel(args.remaining, args.unitsPerMessage)
  const renewsAt = formatDayMonth(nextPoolRenewalBRT())
  return [
    `📦 Seu pacote extra${day ? ` de ${day}` : ''} chegou a *${pct}%* de uso — bom ritmo por aqui. 🧡`,
    `Restam ${formatUnits(args.remaining)} unidades${estimate ? `, ${estimate}. ${UNITS_WEIGHT_NOTE}` : '.'}`,
    '',
    `🔄 Seu saldo do mês renova automaticamente em *${renewsAt}*. Se precisar de mais fôlego antes disso, há pacotes extras (${formatPacksInline()}, válidos por ${CREDIT_ADDON_VALIDITY_DAYS} dias):`,
    `👉 ${UPGRADE_URL}`,
  ].join('\n')
}

/**
 * Aviso factual de consumo do pool (faixas 80% e 100%) enviado via WhatsApp
 * sob cadência durável (`claimNotice`, 1× por faixa no mês). Sem chamar IA.
 *
 * É a porta antes da compra do primeiro pacote: diz quanto resta, quanto cada
 * pacote rende (mediana real; sem ela, nenhum número de mensagens) e a frase
 * de pesos no máximo UMA vez. Não cita meio de pagamento: no app instalado a
 * compra é pela loja.
 */
export function poolUsageNoticeMessage(args: {
  band: 80 | 100
  used: number
  pool: number
  addonUnits?: number
  enforced?: boolean
  /** Mediana real de unidades por mensagem; sem ela nenhuma estimativa é dita. */
  unitsPerMessage?: number | null
}): string {
  const bal = computePoolBalance({
    pool: args.pool,
    used: args.used,
    addonUnits: args.addonUnits ?? 0,
  })
  const pct = bal.effective > 0 ? bal.pct : args.band
  const renewsAt = formatDayMonth(nextPoolRenewalBRT())
  const packLines = formatPackLines(args.unitsPerMessage)
  const packsHaveEstimate = messagesEstimateLabel(CREDIT_ADDON_PACKS[0].units, args.unitsPerMessage) !== null
  const weightNoteAtEnd = packsHaveEstimate ? ['', UNITS_WEIGHT_NOTE] : []

  if (args.band === 100) {
    if (args.enforced === false) {
      return [
        `📊 Você chegou a *100%* das unidades de IA previstas no seu plano este mês — seu saldo renova automaticamente em *${renewsAt}*.`,
        'Você segue registrando normalmente por aqui. 🧡',
        '',
        `📦 Se quiser mais fôlego, há pacotes extras (válidos por ${CREDIT_ADDON_VALIDITY_DAYS} dias):`,
        ...packLines,
        `👉 Pacotes e planos: ${UPGRADE_URL}`,
        ...weightNoteAtEnd,
      ].join('\n')
    }
    return [
      `📊 Você chegou a *100%* do seu saldo de IA deste mês — ele renova automaticamente em *${renewsAt}*. 🧡`,
      '',
      `📦 Se quiser continuar usando a IA antes da virada do mês, há pacotes extras (válidos por ${CREDIT_ADDON_VALIDITY_DAYS} dias):`,
      ...packLines,
      `👉 Pacotes e planos: ${UPGRADE_URL}`,
      ...weightNoteAtEnd,
    ].join('\n')
  }

  const remainingEstimate = messagesEstimateLabel(bal.remaining, args.unitsPerMessage)
  return [
    `📊 Você já usou *${pct}%* do seu saldo de IA deste mês — bom ritmo mantendo tudo em dia por aqui. 🧡`,
    `Restam ${formatUnits(bal.remaining)} unidades${remainingEstimate ? `, ${remainingEstimate}. ${UNITS_WEIGHT_NOTE}` : '.'}`,
    '',
    `🔄 Seu saldo renova automaticamente em *${renewsAt}*. Se precisar de mais fôlego antes disso, há pacotes extras (válidos por ${CREDIT_ADDON_VALIDITY_DAYS} dias):`,
    ...packLines,
    `👉 ${UPGRADE_URL}`,
    // Frase de pesos uma única vez: se o "restam" não rendeu estimativa mas os pacotes sim, vai ao fim.
    ...(remainingEstimate ? [] : weightNoteAtEnd),
  ].join('\n')
}

export type PoolExhaustedPayload = {
  error: 'pool_exhausted'
  /** Fato explícito: a ação/pedido do turno não foi gravada nem executada. */
  not_recorded: true
  /** Texto do WhatsApp — mantido por compatibilidade dos consumidores antigos. */
  message: string
  /** Bloco de fato para a web (sem markdown, sem URL embutida no texto). */
  title: string
  fact: string
  renews_note: string
  renews_at: string
  pool: number
  used: number
  addon_units: number
  /** "15/12" — dia da compra do pacote extra que também zerou neste mês; null se não houve. */
  addon_exhausted_on: string | null
  cta_addon_url: string
  cta_upgrade_url: string
}

export type PoolFacts = { pool?: number; used?: number; addonUnits?: number; addonExhaustedOn?: string | null }

/** 1º dia do próximo mês em BRT (quando o pool renova). */
export function nextPoolRenewalBRT(now: Date = new Date()): string {
  const brt = new Date(now.getTime() - 3 * 60 * 60 * 1000)
  const y = brt.getUTCFullYear()
  const m = brt.getUTCMonth()
  const next = new Date(Date.UTC(m === 11 ? y + 1 : y, (m + 1) % 12, 1))
  return next.toISOString().slice(0, 10)
}

function formatDayMonth(iso: string): string {
  const [, mm, dd] = iso.split('-')
  return `${dd}/${mm}`
}

export function poolExhaustedPayload(facts: PoolFacts = {}): PoolExhaustedPayload {
  const pool = Number(facts.pool ?? 0)
  const used = Number(facts.used ?? 0)
  const addonUnits = Number(facts.addonUnits ?? 0)
  const renewsAt = nextPoolRenewalBRT()

  const addonDay = formatDayMonthBRT(facts.addonExhaustedOn)
  const fact = addonDay
    ? `Este pedido não foi processado porque seu saldo mensal de IA e o pacote extra de ${addonDay} chegaram ao fim.`
    : 'Este pedido não foi processado porque seu saldo mensal de IA chegou ao limite.'

  return {
    error: 'pool_exhausted',
    not_recorded: true,
    message: poolExhaustedMessage(),
    title: 'Limite mensal de IA atingido',
    fact,
    renews_note: `Renova automaticamente em ${formatDayMonth(renewsAt)}.`,
    renews_at: renewsAt,
    pool,
    used,
    addon_units: addonUnits,
    addon_exhausted_on: addonDay,
    cta_addon_url: UPGRADE_URL,
    cta_upgrade_url: UPGRADE_URL,
  }
}
