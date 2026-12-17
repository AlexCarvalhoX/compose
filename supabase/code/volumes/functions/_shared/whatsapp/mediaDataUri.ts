/**
 * Leitura única de data URI de mídia do WhatsApp (I.40).
 * O WhatsApp entrega voz como `audio/ogg; codecs=opus` (com espaço): todo
 * leitor (guarda antes do aceite e leitura da IA) usa esta mesma regra.
 */
export interface ParsedMediaDataUri {
  /** tipo base em minúsculas, sem parâmetros (ex.: `audio/ogg`) */
  mime: string
  base64: string
}

// Sem regex com repetição aninhada (travava com texto montado de propósito):
// corta no primeiro ',' e confere o cabeçalho por partes.
export function parseMediaDataUri(dataUri: string): ParsedMediaDataUri | null {
  const raw = (dataUri ?? '').trim()
  if (raw.slice(0, 5).toLowerCase() !== 'data:') return null
  const comma = raw.indexOf(',')
  if (comma < 0 || comma > 512) return null
  const parts = raw.slice(5, comma).split(';').map((x) => x.trim())
  if (parts.length < 2 || parts[parts.length - 1].toLowerCase() !== 'base64') return null
  const mime = parts[0].toLowerCase()
  if (!/^[a-z]+\/[\w.+-]+$/.test(mime)) return null
  const body = raw.slice(comma + 1)
  if (!body) return null
  return { mime, base64: body.replace(/\s+/g, '') }
}
