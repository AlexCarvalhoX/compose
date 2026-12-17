import { parseMediaDataUri } from './mediaDataUri.ts'

/** Mídia pendente: somente bytes privados, nunca URL temporária como prova de guarda. */
export const CONSENT_MEDIA_BUCKET = 'wa-consent-pending'

export async function storeConsentMedia(
  supabase: { storage: any }, userId: string, messageId: string, dataUri: string,
): Promise<{ path: string; mime: string }> {
  const parsed = parseMediaDataUri(dataUri)
  const ALLOWED = ['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/webm', 'image/jpeg', 'image/png', 'image/webp']
  if (!parsed || !ALLOWED.includes(parsed.mime) || !/^[A-Za-z0-9+/=]+$/.test(parsed.base64)) {
    throw new Error('consent_media_unsupported_format')
  }
  const mime = parsed.mime
  const binary = atob(parsed.base64)
  if (binary.length > 10 * 1024 * 1024) throw new Error('consent_media_too_large')
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  const starts = (...signature: number[]) => signature.every((n, i) => bytes[i] === n)
  const ascii = (offset: number, text: string) => [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0))
  const valid = mime === 'image/jpeg' ? starts(0xff, 0xd8, 0xff)
    : mime === 'image/png' ? starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
    : mime === 'image/webp' ? ascii(0, 'RIFF') && ascii(8, 'WEBP')
    : mime === 'audio/ogg' ? ascii(0, 'OggS')
    : mime === 'audio/mpeg' ? starts(0xff, 0xfb) || starts(0xff, 0xf3) || starts(0xff, 0xf2) || ascii(0, 'ID3')
    : mime === 'audio/wav' ? ascii(0, 'RIFF') && ascii(8, 'WAVE')
    : mime === 'audio/webm' ? starts(0x1a, 0x45, 0xdf, 0xa3)
    : mime === 'audio/mp4' ? ascii(4, 'ftyp')
    : false
  if (!valid) throw new Error('consent_media_invalid_signature')
  const hexId = [...new TextEncoder().encode(messageId)].map((n) => n.toString(16).padStart(2, '0')).join('')
  const path = `${userId}/${hexId}`
  const { error } = await supabase.storage.from(CONSENT_MEDIA_BUCKET).upload(path, bytes, {
    contentType: mime, upsert: true,
  })
  if (error) throw error
  return { path, mime }
}