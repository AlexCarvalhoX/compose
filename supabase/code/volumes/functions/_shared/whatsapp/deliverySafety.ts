/**
 * deliverySafety.ts — evita entrega duplicada no WhatsApp quando o POST para a
 * Evolution API expira por timeout mas o servidor já entregou o balão.
 *
 * Causa raiz real (03/12/2026, trace e105d1b8):
 *   12:18:15 UTC: sendTextMessageDetailed abortou em 5s (delivery_error: 'timeout')
 *                 enquanto a Evolution já tinha entregue às 09:18 BRT.
 *   12:21:06 UTC: redeliver-whatsapp reenviou o mesmo balão às 09:21 BRT.
 */

export type EvolutionSentCheck = 'already_sent' | 'not_found' | 'unknown'

export type RedeliveryDecision =
  | { action: 'send' }
  | {
      action: 'skip'
      reason:
        | 'already_delivered_in_db'
        | 'already_sent_in_evolution'
        | 'ambiguous_timeout_unverified'
      markDelivered: boolean
    }

/**
 * Erros ambíguos significam que o POST chegou a sair e o servidor pode ter
 * entregado a mensagem mesmo sem devolver a resposta HTTP a tempo.
 */
export function isAmbiguousDeliveryError(reason?: string | null): boolean {
  const r = String(reason ?? '').toLowerCase().trim()
  if (!r) return false
  return r === 'timeout' || r.includes('timeout') || r.includes('timed out') || r.includes('abort')
}

/**
 * Política pura de decisão antes de reenviar uma mensagem da fila de reentrega.
 */
export function decideRedelivery(args: {
  initialError?: string | null
  lastError?: string | null
  evolutionCheck: EvolutionSentCheck
  alreadyDeliveredInDb: boolean
}): RedeliveryDecision {
  if (args.alreadyDeliveredInDb) {
    return { action: 'skip', reason: 'already_delivered_in_db', markDelivered: true }
  }
  if (args.evolutionCheck === 'already_sent') {
    return { action: 'skip', reason: 'already_sent_in_evolution', markDelivered: true }
  }
  if (args.evolutionCheck === 'not_found') {
    return { action: 'send' }
  }
  // evolutionCheck === 'unknown': se a falha original foi timeout (POST já saiu),
  // não reenvia às cegas para não duplicar balão na conversa.
  if (isAmbiguousDeliveryError(args.initialError) || isAmbiguousDeliveryError(args.lastError)) {
    return { action: 'skip', reason: 'ambiguous_timeout_unverified', markDelivered: false }
  }
  return { action: 'send' }
}

function extractMessageText(rec: any): string {
  const m = rec?.message
  if (!m || typeof m !== 'object') return ''
  return String(
    m.conversation ??
      m.extendedTextMessage?.text ??
      m.imageMessage?.caption ??
      '',
  ).trim()
}

/**
 * Consulta a Evolution API (POST /chat/findMessages/{instance}) para verificar se
 * a mensagem já foi enviada (fromMe=true) após `sinceMs`.
 */
export async function checkAlreadySentInEvolution(args: {
  evolutionUrl?: string | null
  evolutionKey?: string | null
  instance: string
  phone: string
  text: string
  sinceMs: number
  fetchImpl?: typeof fetch
}): Promise<EvolutionSentCheck> {
  if (!args.evolutionUrl || !args.evolutionKey || !args.instance || !args.phone) {
    return 'unknown'
  }
  try {
    const baseUrl = new URL(args.evolutionUrl).origin
    const cleanPhone = args.phone.replace('@s.whatsapp.net', '').replace(/\D/g, '')
    if (!cleanPhone) return 'unknown'
    const remoteJid = `${cleanPhone}@s.whatsapp.net`
    const fetcher = args.fetchImpl ?? fetch
    const resp = await fetcher(`${baseUrl}/chat/findMessages/${args.instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: args.evolutionKey },
      body: JSON.stringify({
        where: { key: { remoteJid, fromMe: true } },
        limit: 15,
      }),
      signal: AbortSignal.timeout(4_000),
    })
    if (!resp.ok) {
      await resp.text().catch(() => {})
      return 'unknown'
    }
    const data = await resp.json().catch(() => null)
    const records: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.messages?.records)
      ? data.messages.records
      : Array.isArray(data?.records)
      ? data.records
      : Array.isArray(data?.messages)
      ? data.messages
      : []

    const target = args.text.trim()
    const minEpochSec = Math.floor((args.sinceMs - 30_000) / 1000)
    for (const rec of records) {
      const fromMe = rec?.key?.fromMe
      if (fromMe === false) continue
      const ts = Number(rec?.messageTimestamp ?? 0)
      if (Number.isFinite(ts) && ts > 0 && ts < minEpochSec) continue
      if (extractMessageText(rec) === target) {
        return 'already_sent'
      }
    }
    return 'not_found'
  } catch {
    return 'unknown'
  }
}