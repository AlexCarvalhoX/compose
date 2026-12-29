/** Evolution v2 sendText: quoted.key.id identifies the original inbound message.
 * Official contract: https://evolution.mintlify.app/api-reference/message-controller/send-text
 * Store only the reference, never a second copy of the receipt/media or a guessed JID.
 * Do NOT send an empty `message: {}`: Evolution v2.3.8 treats `{}` as truthy and skips
 * `getMessage(key, true)`, hiding the quote on Android and failing to load it on Web.
 */
export interface OutboundQuote {
  key: { id: string; remoteJid?: string; fromMe: boolean }
}

export function outboundQuote(messageId: unknown, remoteJid?: unknown, fromMe = false): OutboundQuote | undefined {
  const id = String(messageId ?? '').trim()
  if (!id) return undefined
  const jid = String(remoteJid ?? '').trim()
  return { key: { id, ...(jid ? { remoteJid: jid } : {}), fromMe } }
}

export function textSendBody(number: string, text: string, quote?: OutboundQuote) {
  return { number: number.replace('@s.whatsapp.net', ''), text, ...(quote?.key?.id ? { quoted: quote } : {}) }
}

/** Only a definitive quote rejection retries unquoted, never a timeout or 5xx. */
export async function sendTextWithQuoteFallback(url: string, headers: Record<string, string>, number: string, text: string, quote?: OutboundQuote, timeoutMs = 15_000): Promise<Response> {
  const send = (reference?: OutboundQuote) => fetch(url, {
    method: 'POST', headers, body: JSON.stringify(textSendBody(number, text, reference)), signal: AbortSignal.timeout(timeoutMs),
  })
  const response = await send(quote)
  if (quote && [400, 404, 422].includes(response.status)) {
    await response.text().catch(() => {})
    console.info('[receipt_quote_rejected]', JSON.stringify({ status: response.status, message_id: quote.key.id }))
    return send()
  }
  return response
}