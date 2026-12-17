/**
 * PDF ingest (WhatsApp) — Etapa 1: extração de texto.
 *
 * Zero IA aqui. `unpdf` lê a camada de texto do PDF (boleto, conta de consumo,
 * fatura, cupom). PDF escaneado (só imagem) não tem camada de texto — devolvemos
 * `scanned` e o handler responde pedindo a foto da página, sem chutar nada e
 * sem gastar crédito de IA.
 */

export interface PdfExtractResult {
  ok: boolean
  /** Texto concatenado das páginas (normalizado, cortado no teto de chars). */
  text: string
  pages: number
  /** true quando o PDF não tem camada de texto útil (provável escaneado). */
  scanned: boolean
  /** PDF protegido por senha: a pessoa precisa mandar sem senha ou as fotos. */
  passwordProtected?: boolean
  error?: string
}

/** Teto de caracteres enviados adiante (protege tokens/latência). */
export const PDF_TEXT_MAX_CHARS = 8000
/** Abaixo disso consideramos que não há camada de texto útil. */
const MIN_USEFUL_CHARS = 40

export function base64ToBytes(base64OrDataUri: string): Uint8Array {
  const raw = base64OrDataUri.includes(',')
    ? base64OrDataUri.slice(base64OrDataUri.indexOf(',') + 1)
    : base64OrDataUri
  const clean = raw.replace(/\s/g, '')
  const bin = atob(clean)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** Normaliza o texto bruto: colapsa espaços, remove linhas vazias repetidas. */
/** Fatura de cartão (I.61) é lida inteira: várias páginas de compras. */
export const PDF_INVOICE_MAX_CHARS = 40000

export function normalizePdfText(raw: string, maxChars: number = PDF_TEXT_MAX_CHARS): string {
  return raw
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n')
    .slice(0, maxChars)
}

export async function extractPdfText(base64OrDataUri: string, maxChars: number = PDF_INVOICE_MAX_CHARS): Promise<PdfExtractResult> {
  try {
    const bytes = base64ToBytes(base64OrDataUri)
    const { extractText, getDocumentProxy } = await import('https://esm.sh/unpdf@0.12.1')
    const doc = await getDocumentProxy(bytes)
    const { text, totalPages } = await extractText(doc, { mergePages: true })
    const merged = Array.isArray(text) ? text.join('\n') : String(text || '')
    const normalized = normalizePdfText(merged, maxChars)
    if (normalized.length < MIN_USEFUL_CHARS) {
      return { ok: true, text: normalized, pages: totalPages || 0, scanned: true }
    }
    return { ok: true, text: normalized, pages: totalPages || 0, scanned: false }
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    return {
      ok: false,
      text: '',
      pages: 0,
      scanned: false,
      passwordProtected: /password/i.test(message),
      error: message,
    }
  }
}
