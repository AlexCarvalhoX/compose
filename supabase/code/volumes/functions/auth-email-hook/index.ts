import * as React from 'npm:react@18.3.1'
import { renderAsync } from 'npm:@react-email/components@0.0.22'
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { safeEqual } from '../_shared/safeEqual.ts'
import { buildBrevoTags, sendBrevoEmail } from '../_shared/brevoEmail.ts'
import { SignupEmail } from '../_shared/email-templates/signup.tsx'
import { InviteEmail } from '../_shared/email-templates/invite.tsx'
import { MagicLinkEmail } from '../_shared/email-templates/magic-link.tsx'
import { RecoveryEmail } from '../_shared/email-templates/recovery.tsx'
import { EmailChangeEmail } from '../_shared/email-templates/email-change.tsx'
import { ReauthenticationEmail } from '../_shared/email-templates/reauthentication.tsx'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, webhook-id, webhook-timestamp, webhook-signature',
}

const SITE_NAME = 'Axia Gestão Financeira Inteligente'
const SITE_URL = (Deno.env.get('PUBLIC_APP_URL') || 'https://app-axia.com.br').replace(/\/+$/, '')

const EMAIL_TEMPLATES: Record<string, React.ComponentType<any>> = {
  signup: SignupEmail,
  invite: InviteEmail,
  magiclink: MagicLinkEmail,
  recovery: RecoveryEmail,
  email_change: EmailChangeEmail,
  reauthentication: ReauthenticationEmail,
}

const SAMPLE_EMAIL = 'user@example.test'
const SAMPLE_DATA: Record<string, object> = {
  signup: {
    siteName: SITE_NAME,
    siteUrl: SITE_URL,
    recipient: SAMPLE_EMAIL,
    confirmationUrl: SITE_URL,
  },
  magiclink: {
    siteName: SITE_NAME,
    confirmationUrl: SITE_URL,
  },
  recovery: {
    siteName: SITE_NAME,
    confirmationUrl: SITE_URL,
    token: '123456',
  },
  invite: {
    siteName: SITE_NAME,
    siteUrl: SITE_URL,
    confirmationUrl: SITE_URL,
  },
  email_change: {
    siteName: SITE_NAME,
    oldEmail: SAMPLE_EMAIL,
    email: SAMPLE_EMAIL,
    newEmail: SAMPLE_EMAIL,
    confirmationUrl: SITE_URL,
  },
  reauthentication: {
    token: '123456',
  },
}

async function handlePreview(req: Request): Promise<Response> {
  const previewCorsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-cron-secret',
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: previewCorsHeaders })
  }

  const unauthorized = await requireCronAuth(req, previewCorsHeaders)
  if (unauthorized) return unauthorized

  let type: string
  try {
    const body = await req.json()
    type = body.type
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON in request body' }), {
      status: 400,
      headers: { ...previewCorsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const EmailTemplate = EMAIL_TEMPLATES[type]
  if (!EmailTemplate) {
    return new Response(JSON.stringify({ error: `Unknown email type: ${type}` }), {
      status: 400,
      headers: { ...previewCorsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const sampleData = SAMPLE_DATA[type] || {}
  const html = await renderAsync(React.createElement(EmailTemplate, sampleData))

  return new Response(html, {
    status: 200,
    headers: { ...previewCorsHeaders, 'Content-Type': 'text/html; charset=utf-8' },
  })
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

/**
 * Verifies Supabase Auth Send Email Hook (Standard Webhooks HMAC-SHA256).
 * `SEND_EMAIL_HOOK_SECRET` may carry the `v1,whsec_` or `whsec_` prefix.
 */
async function verifyStandardWebhook(req: Request, rawBody: string): Promise<boolean> {
  const secretRaw = Deno.env.get('SEND_EMAIL_HOOK_SECRET')?.trim()
  if (!secretRaw) return false

  const msgId = req.headers.get('webhook-id') || ''
  const msgTs = req.headers.get('webhook-timestamp') || ''
  const msgSig = req.headers.get('webhook-signature') || ''
  if (!msgId || !msgTs || !msgSig) return false

  const tsNum = Number(msgTs)
  if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) {
    return false
  }

  const secretClean = secretRaw.replace(/^v1,/, '').replace(/^whsec_/, '')
  let keyBytes: Uint8Array
  try {
    keyBytes = decodeBase64Bytes(secretClean)
  } catch {
    keyBytes = new TextEncoder().encode(secretClean)
  }

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signedPayload = `${msgId}.${msgTs}.${rawBody}`
  const sigBuf = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(signedPayload))
  const expectedB64 = encodeBase64Bytes(new Uint8Array(sigBuf))

  const candidates = msgSig.split(/\s+/).filter(Boolean)
  for (const candidate of candidates) {
    const [version, value] = candidate.split(',', 2)
    if (version === 'v1' && value && safeEqual(value, expectedB64)) {
      return true
    }
  }
  return false
}

function buildVerifyUrl(emailData: Record<string, any>): string {
  if (typeof emailData.url === 'string' && emailData.url.startsWith('http')) {
    return emailData.url
  }
  const publicBase = (
    Deno.env.get('PUBLIC_SUPABASE_URL') ||
    Deno.env.get('SUPABASE_URL') ||
    ''
  ).replace(/\/+$/, '')
  const tokenHash = String(emailData.token_hash || '')
  const actionType = String(emailData.email_action_type || 'signup')
  const redirectTo = String(emailData.redirect_to || emailData.site_url || SITE_URL)
  const qs = new URLSearchParams({
    token: tokenHash,
    type: actionType,
    redirect_to: redirectTo,
  })
  return `${publicBase}/auth/v1/verify?${qs.toString()}`
}

Deno.serve(async (req) => {
  const url = new URL(req.url)

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  if (url.pathname.endsWith('/preview')) {
    return handlePreview(req)
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const rawBody = await req.text()
  const validSig = await verifyStandardWebhook(req, rawBody)
  if (!validSig) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const user = payload?.user ?? {}
  const emailData = payload?.email_data ?? {}
  const actionType = String(emailData.email_action_type || '')
  const recipient = String(
    actionType === 'email_change' && user.new_email ? user.new_email : (user.email || ''),
  ).trim()

  if (!recipient) {
    return new Response(JSON.stringify({ error: 'Missing recipient email' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const confirmationUrl = buildVerifyUrl(emailData)
  let subject = ''
  let element: React.ReactElement | null = null

  switch (actionType) {
    case 'signup':
      subject = 'Falta um toque para sua Axia começar'
      element = React.createElement(SignupEmail, {
        siteName: SITE_NAME,
        siteUrl: SITE_URL,
        recipient,
        confirmationUrl,
      })
      break
    case 'invite':
      subject = 'Você recebeu um convite para um espaço na Axia 🤝'
      element = React.createElement(InviteEmail, {
        siteName: SITE_NAME,
        siteUrl: SITE_URL,
        confirmationUrl,
      })
      break
    case 'magiclink':
      subject = 'Seu link de acesso rápido à Axia ⚡'
      element = React.createElement(MagicLinkEmail, {
        siteName: SITE_NAME,
        confirmationUrl,
      })
      break
    case 'recovery':
      subject = 'Redefinir sua senha na Axia 🔐'
      element = React.createElement(RecoveryEmail, {
        siteName: SITE_NAME,
        confirmationUrl,
        token: emailData.token ?? undefined,
      })
      break
    case 'email_change':
      subject = 'Confirme seu novo e-mail na Axia ✉️'
      element = React.createElement(EmailChangeEmail, {
        siteName: SITE_NAME,
        oldEmail: user.email ?? '',
        email: recipient,
        newEmail: user.new_email ?? recipient,
        confirmationUrl,
      })
      break
    case 'reauthentication':
      subject = 'Seu código de segurança na Axia 🔒'
      element = React.createElement(ReauthenticationEmail, {
        token: emailData.token ?? '',
      })
      break
    default:
      return new Response(JSON.stringify({ error: `Unsupported action: ${actionType}` }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
  }

  const html = await renderAsync(element)
  const text = await renderAsync(element, { plainText: true })
  const webhookId = req.headers.get('webhook-id') || undefined
  const label = `auth-${actionType}`
  const logAuthEmailSend = async (row: {
    status: 'sent' | 'failed'
    message_id?: string | null
    error_message?: string | null
  }) => {
    try {
      const url = Deno.env.get('SUPABASE_URL')
      const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
      if (!url || !key) return
      const admin = createClient(url, key, { auth: { persistSession: false } })
      await admin.from('email_send_log').insert({
        template_name: label,
        recipient_email: recipient,
        message_id: row.message_id ?? null,
        status: row.status,
        error_message: row.error_message ?? null,
        metadata: {
          system: 'axia',
          channel: 'auth',
          action_type: actionType,
          tags: buildBrevoTags(label),
        },
      })
    } catch (logErr) {
      console.error('[auth-email-hook] email_send_log insert failed', logErr)
    }
  }

  try {
    const { messageId } = await sendBrevoEmail({
      to: recipient,
      subject,
      html,
      text,
      label,
      idempotencyKey: webhookId,
    })
    await logAuthEmailSend({ status: 'sent', message_id: messageId ?? null })
  } catch (sendErr) {
    const message = sendErr instanceof Error ? sendErr.message : String(sendErr)
    await logAuthEmailSend({ status: 'failed', error_message: message.slice(0, 500) })
    throw sendErr
  }

  return new Response(JSON.stringify({}), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
})
