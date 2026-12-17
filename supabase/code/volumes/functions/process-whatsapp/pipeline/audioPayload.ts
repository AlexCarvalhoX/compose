/**
 * Parser determinístico do data-URI de áudio do WhatsApp.
 *
 * Único ponto do V3 que sabe traduzir `data:audio/...;base64,...` para o par
 * `{ data, format }` que o gateway multimodal espera. Não interpreta conteúdo
 * — só desmonta o envelope. Usado pelo media-ingest (áudio nativo) e mantido
 * separado pra que o classificador não dependa do módulo de transcrição.
 */

import {
  base64ToBytes,
  bytesToBase64,
  readOggDurationSeconds,
  splitOggByDuration,
} from './audioSegments.ts'

export interface AudioPayload {
  /** base64 puro (sem o prefixo `data:`). */
  data: string
  /** container aceito pelo gateway. */
  format: 'mp3' | 'wav' | 'ogg'
}

export function parseAudioDataUri(dataUri: string | null | undefined): AudioPayload | null {
  if (!dataUri || typeof dataUri !== 'string') return null
  // Parser linear (regex aninhada travava com texto montado de propósito).
  const comma = dataUri.indexOf(',')
  if (comma < 0 || comma > 512 || dataUri.slice(0, 11).toLowerCase() !== 'data:audio/') return null
  const parts = dataUri.slice(11, comma).split(';').map((x) => x.trim())
  if (parts.length < 2 || parts[parts.length - 1].toLowerCase() !== 'base64' || !/^[\w.+-]+$/.test(parts[0])) return null
  const match = [dataUri, parts[0], dataUri.slice(comma + 1)] as const
  if (!match[2]) return null
  const rawFmt = match[1].toLowerCase()
  const format: AudioPayload['format'] =
    rawFmt === 'mpeg' || rawFmt === 'mp3' || rawFmt === 'mpga'
      ? 'mp3'
      : rawFmt === 'wav' || rawFmt === 'x-wav' || rawFmt === 'wave'
        ? 'wav'
        : 'ogg'
  const data = match[2]?.trim()
  if (!data || data.length < 32) return null
  return { data, format }
}


/**
 * Duração REAL do áudio, lida do container. Substitui a estimativa por bytes:
 * Opus com bitrate variável fazia 3m38s parecer 1m20s e o orçamento de saída
 * nascia pequeno demais para o áudio inteiro.
 */
export function audioSecondsFromDataUri(dataUri: string | null | undefined): number | null {
  const payload = parseAudioDataUri(dataUri)
  if (!payload || payload.format !== 'ogg') return null
  const bytes = base64ToBytes(payload.data)
  if (!bytes) return null
  return readOggDurationSeconds(bytes)
}

/**
 * Fraciona o áudio em data-URIs válidos de no máximo `maxSeconds` cada.
 * `null` quando não há o que fracionar (ou o container não permite) — o
 * chamador segue com o áudio inteiro.
 */
export function splitAudioDataUri(
  dataUri: string | null | undefined,
  maxSeconds: number,
): string[] | null {
  const payload = parseAudioDataUri(dataUri)
  if (!payload || payload.format !== 'ogg') return null
  const bytes = base64ToBytes(payload.data)
  if (!bytes) return null
  const chunks = splitOggByDuration(bytes, maxSeconds)
  if (!chunks || chunks.length < 2) return null
  return chunks.map((c) => `data:audio/ogg;codecs=opus;base64,${bytesToBase64(c)}`)
}
