import * as React from 'npm:react@18.3.1'
import { renderAsync } from 'npm:@react-email/components@0.0.22'
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { sendBrevoEmail } from '../brevoEmail.ts'
import { TEMPLATES } from './registry.ts'

// Server-only: reads BREVO_API_KEY and SUPABASE_SERVICE_ROLE_KEY.

export type SendTemplateEmailResult =
  | { sent: true; messageId: string | null }
  | { sent: false; reason: 'recipient_suppressed' }

export interface SendTemplateEmailOptions {
  templateData?: Record<string, any>
  /** Dedupes retries of the same logical send; defaults to a random UUID (no dedupe). */
  idempotencyKey?: string
  replyTo?: string
}

async function isRecipientSuppressed(recipient: string): Promise<boolean> {
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) return false
  try {
    const admin = createClient(url, key, { auth: { persistSession: false } })
    const { data } = await admin
      .from('suppressed_emails')
      .select('email')
      .eq('email', recipient.toLowerCase())
      .limit(1)
      .maybeSingle()
    return Boolean(data?.email)
  } catch {
    return false
  }
}

/**
 * Renders a registered React Email template and dispatches it via Brevo API v3.
 * Respects local `suppressed_emails` blocklist before sending.
 */
export async function sendTemplateEmail(
  templateName: string,
  to: string,
  options: SendTemplateEmailOptions = {},
): Promise<SendTemplateEmailResult> {
  const template = TEMPLATES[templateName]
  if (!template) {
    throw new Error(
      `Template '${templateName}' not found. Available: ${Object.keys(TEMPLATES).join(', ')}`,
    )
  }

  // Template-level `to` takes precedence — notification templates always
  // send to their fixed address.
  const recipient = (template.to || to || '').trim()
  if (!recipient) {
    throw new Error('Recipient is required (the template defines no fixed recipient)')
  }

  if (await isRecipientSuppressed(recipient)) {
    return { sent: false, reason: 'recipient_suppressed' }
  }

  const templateData = options.templateData ?? {}
  const element = React.createElement(template.component, templateData)
  const html = await renderAsync(element)
  const text = await renderAsync(element, { plainText: true })
  const subject =
    typeof template.subject === 'function'
      ? template.subject(templateData)
      : template.subject

  const { messageId } = await sendBrevoEmail({
    to: recipient,
    subject,
    html,
    text,
    label: templateName,
    idempotencyKey: options.idempotencyKey || crypto.randomUUID(),
    replyTo: options.replyTo,
  })

  return { sent: true, messageId }
}
