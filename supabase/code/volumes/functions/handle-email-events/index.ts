import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { extractBearer, safeEqual } from '../_shared/safeEqual.ts'

// Reações do app aos desfechos de entrega do Brevo (hard_bounce, spam,
// unsubscribed, blocked, invalid_email). A supressão em `suppressed_emails`
// alimenta o pré-check de `send-email.ts`.

const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  { auth: { persistSession: false } },
)

type Reason = 'bounce' | 'complaint' | 'unsubscribe'

const STATUS_BY_REASON: Record<Reason, 'bounced' | 'complained' | 'suppressed'> = {
  bounce: 'bounced',
  complaint: 'complained',
  unsubscribe: 'suppressed',
}

const MESSAGE_BY_REASON: Record<Reason, string> = {
  bounce: 'Permanent bounce — email address is invalid or rejected',
  complaint: 'Spam complaint — recipient marked email as spam',
  unsubscribe: 'Recipient unsubscribed',
}

function mapBrevoEvent(eventName: string): Reason | null {
  switch (eventName) {
    case 'hard_bounce':
    case 'invalid_email':
    case 'blocked':
      return 'bounce'
    case 'spam':
      return 'complaint'
    case 'unsubscribed':
      return 'unsubscribe'
    default:
      return null
  }
}

async function record(reason: Reason, recipient: string, messageId: string | null, eventId: string) {
  const email = (recipient ?? '').trim().toLowerCase()
  if (!email) return

  const { error: suppressError } = await supabase
    .from('suppressed_emails')
    .upsert({ email, reason, metadata: null }, { onConflict: 'email' })

  if (suppressError) {
    console.error('suppressed_emails upsert failed', {
      code: suppressError.code,
      message: suppressError.message,
      event_id: eventId,
    })
    throw new Error('suppression write failed')
  }

  const { error: logError } = await supabase.from('email_send_log').insert({
    message_id: messageId,
    template_name: 'system',
    recipient_email: email,
    status: STATUS_BY_REASON[reason],
    error_message: MESSAGE_BY_REASON[reason],
    metadata: null,
  })

  if (logError) {
    console.error('email_send_log insert failed', {
      code: logError.code,
      message: logError.message,
      event_id: eventId,
    })
    throw new Error('log write failed')
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const expectedSecret = Deno.env.get('BREVO_WEBHOOK_SECRET')?.trim() || ''
  // Segredo nunca trafega na query string (?secret=) para não vazar em logs de proxy/Kong/Traefik.
  // Aceita exclusivamente via Header (`x-brevo-secret` ou `Authorization: Bearer`).
  const headerSecret = req.headers.get('x-brevo-secret') || ''
  const bearer = extractBearer(req)

  const authorized =
    safeEqual(headerSecret, expectedSecret) ||
    safeEqual(bearer, expectedSecret)

  if (!authorized) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  let payload: any
  try {
    payload = await req.json()
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const eventName = String(payload?.event || '').toLowerCase()
  const reason = mapBrevoEvent(eventName)
  if (!reason) {
    return new Response(JSON.stringify({ ok: true, ignored: true, event: eventName }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const recipient = String(payload?.email || '')
  const messageId = payload?.['message-id'] ? String(payload['message-id']) : null
  const eventId = String(payload?.id ?? payload?.ts ?? '')

  await record(reason, recipient, messageId, eventId)

  return new Response(JSON.stringify({ ok: true, reason }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
})
