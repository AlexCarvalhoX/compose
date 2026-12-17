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

const APP_BASE_URL = 'https://app-axia.com.br'
const UPGRADE_URL = `${APP_BASE_URL}/upgrade`
const MAX_QUOTE_LEN = 40

export type PoolExhaustedContext = {
  quote?: string | null
  messageType?: 'text' | 'audio' | 'image' | string | null
  receivedAt?: Date | string | number | null
}

function formatUnits(n: number): string {
  return Math.round(n).toLocaleString('pt-BR')
}

function formatPacksCompact(): string {
  return CREDIT_ADDON_PACKS
    .map((p) => `+${formatUnits(p.units)} unidades — ${formatBRL(p.priceBrl)}`)
    .join(' · ')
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
  return [
    `⏸️ Não anotei ${orderRef} — suas unidades de IA deste mês acabaram.`,
    'Nada se perde: o que já estava registrado segue salvo.',
    '',
    'Para registrar agora:',
    `• Lance pelo app: ${APP_BASE_URL}`,
    `• Ou adicione um pacote extra (${CREDIT_ADDON_VALIDITY_DAYS} dias via PIX ou cartão) e me mande de novo:`,
    `  ${formatPacksCompact()}`,
    `  ${UPGRADE_URL}`,
    '',
    `Seu limite renova em ${renewsAt} — a partir daí é só me mandar normalmente.`,
  ].join('\n')
}

/**
 * Lembrete curto (1 linha) para mensagens seguintes no mesmo dia após o aviso
 * completo já ter sido entregue via `claimNotice`. Sem chamar IA, sem silêncio.
 */
export function poolExhaustedShortMessage(ctx?: PoolExhaustedContext): string {
  const renewsAt = formatDayMonth(nextPoolRenewalBRT())
  const orderRef = formatOrderReference(ctx)
  return `Não anotei ${orderRef} — limite do mês atingido (renova em ${renewsAt}). Lance pelo app (${APP_BASE_URL}) ou adicione um pacote extra em ${UPGRADE_URL} e me mande de novo.`
}

/**
 * Aviso factual de consumo do pool (faixas 80% e 100%) enviado via WhatsApp
 * sob cadência durável (`claimNotice`, 1× por faixa no mês). Sem chamar IA.
 */
export function poolUsageNoticeMessage(args: {
  band: 80 | 100
  used: number
  pool: number
  addonUnits?: number
  enforced?: boolean
}): string {
  const bal = computePoolBalance({
    pool: args.pool,
    used: args.used,
    addonUnits: args.addonUnits ?? 0,
  })
  const pct = bal.effective > 0 ? bal.pct : args.band
  const packsInline = formatPacksInline()
  const renewsAt = formatDayMonth(nextPoolRenewalBRT())

  if (args.band === 100) {
    if (args.enforced === false) {
      return [
        `Aviso informativo: você atingiu *100%* do uso mensal de IA previsto no seu plano este mês (renova em ${renewsAt}).`,
        '',
        `Você segue registrando normalmente por aqui. Se quiser acompanhar seu uso, conhecer os pacotes extras (${packsInline}, válidos por ${CREDIT_ADDON_VALIDITY_DAYS} dias) ou ajustar seu plano: ${UPGRADE_URL}`,
      ].join('\n')
    }
    return [
      `Você atingiu *100%* do seu saldo mensal de IA deste mês (renova em ${renewsAt}).`,
      '',
      `Se quiser continuar sem esperar a virada do mês, há pacotes extras via PIX ou cartão (${packsInline}, válidos por ${CREDIT_ADDON_VALIDITY_DAYS} dias) ou opção de trocar de plano em ${UPGRADE_URL}`,
    ].join('\n')
  }

  return [
    `Aviso rápido: você já usou *${pct}%* do seu saldo mensal de IA este mês.`,
    `Seu limite renova em ${renewsAt}. Se precisar de mais antes disso, há pacotes extras via PIX ou cartão (${packsInline}, válidos por ${CREDIT_ADDON_VALIDITY_DAYS} dias): ${UPGRADE_URL}`,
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
  cta_addon_url: string
  cta_upgrade_url: string
}

export type PoolFacts = { pool?: number; used?: number; addonUnits?: number }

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

  const fact = 'Este pedido não foi processado porque seu saldo mensal de IA chegou ao limite.'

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
    cta_addon_url: UPGRADE_URL,
    cta_upgrade_url: UPGRADE_URL,
  }
}
