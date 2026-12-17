/**
 * audioSegments — leitura determinística do container OGG/Opus do WhatsApp.
 *
 * Duas responsabilidades, nenhuma delas de negócio:
 *   1. dizer a DURAÇÃO real do áudio (granule position da última página);
 *   2. fatiar o áudio em trechos válidos, em FRONTEIRA DE PÁGINA, quando a
 *      fala é longa demais para caber numa única resposta do modelo.
 *
 * O fracionamento é invisível para o usuário: o pipeline lê cada trecho uma
 * única vez e entrega um recibo só. Nada aqui extrai lançamento, transcreve ou
 * chama IA — é puro envelope.
 */

const OGG_CAPTURE = 0x4f676753 // "OggS"

/** CRC32 do Ogg: polinômio 0x04c11db7, sem reflexão, init 0. */
const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
    table[i] = r >>> 0
  }
  return table
})()

function oggPageCrc(page: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < page.length; i++) {
    // Os 4 bytes de CRC entram zerados no cálculo.
    const byte = i >= 22 && i <= 25 ? 0 : page[i]
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0
  }
  return crc >>> 0
}
/** Opus roda sempre em clock de 48 kHz no granulepos, independente da taxa real. */
const OPUS_GRANULE_RATE = 48_000

interface OggPage {
  start: number
  end: number
  granule: number
  headerType: number
}

function readPages(bytes: Uint8Array): OggPage[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const pages: OggPage[] = []
  let off = 0
  while (off + 27 <= bytes.length) {
    if (view.getUint32(off, false) !== OGG_CAPTURE) {
      off++
      continue
    }
    const headerType = bytes[off + 5]
    // granulepos é int64 LE; áudio de minutos cabe folgado nos 32 bits baixos,
    // mas somamos a parte alta para não truncar arquivos longos.
    const lo = view.getUint32(off + 6, true)
    const hi = view.getUint32(off + 10, true)
    // granulepos = -1 (todos os bits em 1) significa "nenhum pacote termina
    // nesta página". Tratar isso como número gigante fazia 3m38s virar 3.8e14s.
    const granule = (hi === 0xFFFFFFFF && lo === 0xFFFFFFFF) ? -1 : hi * 4_294_967_296 + lo
    const segCount = bytes[off + 26]
    const tableEnd = off + 27 + segCount
    if (tableEnd > bytes.length) break
    let body = 0
    for (let i = 0; i < segCount; i++) body += bytes[off + 27 + i]
    const end = tableEnd + body
    if (end > bytes.length) break
    pages.push({ start: off, end, granule, headerType })
    off = end
  }
  return pages
}

/** Duração real em segundos, ou null quando o container não é OGG legível. */
export function readOggDurationSeconds(bytes: Uint8Array): number | null {
  const pages = readPages(bytes)
  if (pages.length < 2) return null
  let lastGranule = 0
  for (let i = pages.length - 1; i >= 0; i--) {
    if (pages[i].granule > 0) {
      lastGranule = pages[i].granule
      break
    }
  }
  if (lastGranule <= 0) return null
  const seconds = lastGranule / OPUS_GRANULE_RATE
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

/**
 * Fatia o OGG em trechos de no máximo `maxSeconds`, sempre em fronteira de
 * página e sempre com as páginas de cabeçalho (OpusHead + OpusTags) na frente —
 * cada trecho é um arquivo OGG decodificável por si só.
 *
 * Devolve `null` quando não dá para fatiar com segurança (container estranho,
 * cabeçalho ausente, áudio já curto). Nesse caso o chamador segue com o áudio
 * inteiro — nunca com um pedaço quebrado.
 */
export function splitOggByDuration(
  bytes: Uint8Array,
  maxSeconds: number,
): Uint8Array[] | null {
  if (!(maxSeconds > 0)) return null
  const pages = readPages(bytes)
  if (pages.length < 3) return null

  // Cabeçalho = páginas iniciais sem granule de áudio (OpusHead, OpusTags).
  let headerEndIdx = 0
  while (headerEndIdx < pages.length && pages[headerEndIdx].granule === 0) headerEndIdx++
  if (headerEndIdx === 0 || headerEndIdx >= pages.length) return null

  const header = bytes.subarray(pages[0].start, pages[headerEndIdx - 1].end)
  const dataPages = pages.slice(headerEndIdx)
  let lastDataGranule = 0
  for (let i = dataPages.length - 1; i >= 0; i--) {
    if (dataPages[i].granule > 0) { lastDataGranule = dataPages[i].granule; break }
  }
  const total = lastDataGranule / OPUS_GRANULE_RATE
  if (!(total > maxSeconds)) return null

  const chunks: Uint8Array[] = []
  let sliceStartIdx = 0
  let sliceStartGranule = 0

  const flush = (endIdx: number, granuleBase: number) => {
    const from = dataPages[sliceStartIdx].start
    const to = dataPages[endIdx].end
    const body = bytes.slice(from, to)
    const out = new Uint8Array(header.length + body.length)
    out.set(header, 0)
    out.set(body, header.length)
    if (granuleBase > 0) {
      // O trecho precisa começar no tempo zero: sem rebase, o player entende
      // que faltam 2 minutos de áudio antes do primeiro som.
      rebaseGranule(out, header.length, granuleBase)
    }
    chunks.push(out)
  }

  for (let i = 0; i < dataPages.length; i++) {
    const isLast = i === dataPages.length - 1
    if (isLast) {
      flush(i, sliceStartGranule)
      break
    }
    if (dataPages[i].granule < 0) continue
    const elapsed = (dataPages[i].granule - sliceStartGranule) / OPUS_GRANULE_RATE
    if (elapsed >= maxSeconds) {
      flush(i, sliceStartGranule)
      sliceStartIdx = i + 1
      sliceStartGranule = dataPages[i].granule
    }
  }

  return chunks.length > 1 ? chunks : null
}

/**
 * Desloca o granulepos das páginas de dados para o início do trecho e refaz o
 * CRC de cada página — trecho recortado vira um OGG íntegro, não um remendo.
 */
function rebaseGranule(chunk: Uint8Array, dataStart: number, base: number): void {
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  let off = dataStart
  while (off + 27 <= chunk.length) {
    if (view.getUint32(off, false) !== OGG_CAPTURE) break
    const lo = view.getUint32(off + 6, true)
    const hi = view.getUint32(off + 10, true)
    const isNegative = hi === 0xFFFFFFFF && lo === 0xFFFFFFFF
    if (!isNegative) {
      const rebased = Math.max(0, hi * 4_294_967_296 + lo - base)
      view.setUint32(off + 6, rebased % 4_294_967_296, true)
      view.setUint32(off + 10, Math.floor(rebased / 4_294_967_296), true)
    }
    const segCount = chunk[off + 26]
    let body = 0
    for (let i = 0; i < segCount; i++) body += chunk[off + 27 + i]
    const end = off + 27 + segCount + body
    if (end > chunk.length) break
    const page = chunk.subarray(off, end)
    view.setUint32(off + 22, oggPageCrc(page), true)
    off = end
  }
}

/** base64 → bytes, em blocos, sem estourar a pilha em áudios de minutos. */
export function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const clean = b64.replace(/\s+/g, '')
    const bin = atob(clean)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

/** bytes → base64, em blocos de 32k para não estourar o argumento de fromCharCode. */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}
