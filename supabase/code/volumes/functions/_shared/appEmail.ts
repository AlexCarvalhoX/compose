import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { buildBrevoTags } from './brevoEmail.ts'
import { sendTemplateEmail } from './transactional-email-templates/send-email.ts'
import { templateTier } from './transactional-email-templates/registry.ts'

/**
 * Envio de e-mail do app pela entrega transacional via Brevo.
 *
 * Aqui ficam o registro em `email_send_log`, a checagem de supressão e o canal
 * alternativo quando um e-mail ESSENCIAL não chega ao destinatário.
 */

export interface SendAppEmailArgs {
  templateName: string
  recipientEmail?: string
  templateData?: Record<string, unknown>
  idempotencyKey?: string
  replyTo?: string
}

export type SendAppEmailResult =
  | { sent: true }
  | { sent: false; reason: 'recipient_suppressed' }
  | { sent: false; reason: 'send_failed'; error: string }

function adminClient() {
  return createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } }
  )
}

async function logSend(
  supabase: ReturnType<typeof adminClient>,
  row: {
    template_name: string
    recipient_email: string
    status: 'sent' | 'suppressed' | 'failed'
    message_id?: string | null
    error_message?: string | null
    metadata?: Record<string, unknown> | null
  }
): Promise<void> {
  const { error } = await supabase.from('email_send_log').insert(row)
  if (error) {
    console.error('[appEmail] email_send_log insert failed', {
      code: error.code,
      message: error.message,
      status: row.status,
    })
  }
}

/**
 * Aviso no app + sinalização pra equipe quando um e-mail ESSENCIAL não pode
 * ser entregue. Nunca lança: falha aqui não derruba o fluxo do chamador.
 */
async function openFallbackChannel(
  supabase: ReturnType<typeof adminClient>,
  args: { email: string; templateName: string; reason: string }
): Promise<void> {
  try {
    const { data: profileData } = await supabase
      .rpc('lookup_profile_by_email', { p_email: args.email })
      .maybeSingle()
    const profile = profileData as { user_id?: string; organization_id?: string | null; full_name?: string | null } | null

    if (profile?.user_id) {
      await supabase.from('notifications').insert({
        user_id: profile.user_id,
        organization_id: profile.organization_id ?? null,
        type: 'warning',
        title: 'Não conseguimos te enviar um e-mail importante',
        message:
          'Seu endereço de e-mail está recusando nossas mensagens de cobrança e segurança. ' +
          'Atualize o e-mail em Configurações para continuar recebendo esses avisos.',
      })
    }

    await supabase.from('admin_notifications').insert({
      event_type: 'email_delivery_blocked',
      title: 'E-mail essencial bloqueado',
      body: `${args.email} não recebeu "${args.templateName}" (motivo: ${args.reason}). Contato alternativo recomendado.`,
      route: '/admin/emails',
      priority: 'high',
      payload: {
        email: args.email,
        template_name: args.templateName,
        reason: args.reason,
      },
    })
  } catch (err) {
    console.error('[appEmail] fallback channel failed', err)
  }
}

export async function sendAppEmail(args: SendAppEmailArgs): Promise<SendAppEmailResult> {
  const supabase = adminClient()
  const recipient = args.recipientEmail ?? ''

  try {
    const result = await sendTemplateEmail(args.templateName, recipient, {
      templateData: args.templateData as Record<string, any> | undefined,
      idempotencyKey: args.idempotencyKey,
      replyTo: args.replyTo,
    })

    const metadata = {
      system: 'axia',
      channel: 'transactional',
      tags: buildBrevoTags(args.templateName),
    }

    if (result.sent) {
      await logSend(supabase, {
        template_name: args.templateName,
        recipient_email: recipient,
        message_id: result.messageId ?? null,
        status: 'sent',
        metadata,
      })
      return { sent: true }
    }

    await logSend(supabase, {
      template_name: args.templateName,
      recipient_email: recipient,
      status: 'suppressed',
      error_message: `tier=${templateTier(args.templateName)} reason=recipient_suppressed`,
      metadata,
    })

    if (templateTier(args.templateName) === 'essential' && recipient) {
      await openFallbackChannel(supabase, {
        email: recipient,
        templateName: args.templateName,
        reason: 'recipient_suppressed',
      })
    }

    return { sent: false, reason: 'recipient_suppressed' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[appEmail] send failed', { template: args.templateName, message })
    await logSend(supabase, {
      template_name: args.templateName,
      recipient_email: recipient,
      status: 'failed',
      error_message: message.slice(0, 500),
      metadata: {
        system: 'axia',
        channel: 'transactional',
        tags: buildBrevoTags(args.templateName),
      },
    })
    return { sent: false, reason: 'send_failed', error: message }
  }
}
