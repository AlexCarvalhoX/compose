/** Shared original-message download; credentials remain inside the server. */
export async function downloadMediaViaEvolutionAPI(messageKey: any, instance: string): Promise<string | null> {
  const configured = Deno.env.get('EVOLUTION_API_URL')
  const apiKey = Deno.env.get('EVOLUTION_API_KEY')
  if (!configured || !apiKey || !instance) return null
  try {
    const url = `${new URL(configured).origin}/chat/getBase64FromMediaMessage/${instance}`
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', apikey: apiKey },
      body: JSON.stringify({ message: { key: messageKey }, convertToMp4: false }), signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      console.warn('[evolution_media_read_failed]', JSON.stringify({ status: response.status }))
      await response.text().catch(() => {})
      return null
    }
    const result = await response.json()
    const base64 = result.base64 || result.data?.base64
    if (!base64) return null
    const mime = result.mimetype || result.data?.mimetype || 'application/octet-stream'
    return base64.startsWith('data:') ? base64 : `data:${mime};base64,${base64}`
  } catch {
    console.warn('[evolution_media_read_failed]', JSON.stringify({ reason: 'request_failed' }))
    return null
  }
}