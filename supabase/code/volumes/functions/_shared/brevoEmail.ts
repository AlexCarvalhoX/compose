/**
 * Transactional email sender via Brevo API v3 (`POST /v3/smtp/email`).
 *
 * Server-only: reads `BREVO_API_KEY`, `EMAIL_FROM_ADDRESS`, and `EMAIL_FROM_NAME`.
 */

const BREVO_SMTP_EMAIL_URL = 'https://api.brevo.com/v3/smtp/email'
export const BREVO_SYSTEM_TAG = 'sistema:axia'
const DEFAULT_FROM_ADDRESS = 'contato@app-axia.com.br'
const DEFAULT_FROM_NAME = 'Axia Gestão Financeira Inteligente'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export class BrevoEmailError extends Error {
  status: number
  code: string

  constructor(message: string, status = 500, code = 'brevo_send_failed') {
    super(message)
    this.name = 'BrevoEmailError'
    this.status = status
    this.code = code
  }
}

export interface SendBrevoEmailArgs {
  to: string
  subject: string
  html: string
  text?: string
  fromEmail?: string
  fromName?: string
  replyTo?: string
  label?: string
  tags?: string[]
  idempotencyKey?: string
}

export function buildBrevoTags(label?: string | null, extraTags?: string[] | null): string[] {
  const out: string[] = [BREVO_SYSTEM_TAG]
  const seen = new Set<string>(out)
  for (const raw of [label, ...(extraTags ?? [])]) {
    const clean = String(raw ?? '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/**
 * Brevo's `IdempotencyKey` header requires a valid UUID (30 min TTL).
 * Converts arbitrary logical keys (e.g. `welcome:org-123`) into a deterministic UUID v4 shape.
 */
async function toBrevoUuid(key: string): Promise<string> {
  if (UUID_RE.test(key)) return key
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  const bytes = new Uint8Array(digest.slice(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export async function sendBrevoEmail(
  args: SendBrevoEmailArgs,
): Promise<{ messageId: string | null }> {
  const apiKey = Deno.env.get('BREVO_API_KEY')?.trim()
  if (!apiKey) {
    throw new BrevoEmailError('BREVO_API_KEY is not configured', 500, 'missing_brevo_api_key')
  }

  const fromEmail = args.fromEmail?.trim() || Deno.env.get('EMAIL_FROM_ADDRESS')?.trim() || DEFAULT_FROM_ADDRESS
  const fromName = args.fromName?.trim() || Deno.env.get('EMAIL_FROM_NAME')?.trim() || DEFAULT_FROM_NAME

  const headers: Record<string, string> = {}
  if (args.idempotencyKey) {
    headers.IdempotencyKey = await toBrevoUuid(args.idempotencyKey)
    headers['X-Mailin-custom'] = args.idempotencyKey.slice(0, 120)
  }

  const payload: Record<string, unknown> = {
    sender: { name: fromName, email: fromEmail },
    to: [{ email: args.to }],
    subject: args.subject,
    htmlContent: args.html,
    ...(args.text ? { textContent: args.text } : {}),
    ...(args.replyTo ? { replyTo: { email: args.replyTo } } : {}),
    tags: buildBrevoTags(args.label, args.tags),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  }

  const res = await fetch(BREVO_SMTP_EMAIL_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': apiKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  })

  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    let parsed: { code?: string; message?: string } | null = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
    const errCode = parsed?.code || `brevo_http_${res.status}`
    const errMsg = parsed?.message || raw.slice(0, 240) || `HTTP ${res.status}`
    throw new BrevoEmailError(errMsg, res.status, errCode)
  }

  const data = await res.json().catch(() => null)
  return { messageId: data?.messageId ? String(data.messageId) : null }
}
