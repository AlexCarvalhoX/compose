/**
 * notify-admins — dispara push notifications para todos os sys_admins
 * quando novos eventos administrativos entram em `admin_notifications`.
 *
 * Fluxo: campainha em `admin_notifications` (+ vigia) chama este endpoint.
 * A função reserva até 50 notificações com `notified_at IS NULL`, resolve
 * a lista de sys_admins e chama `send-push` para cada par (admin × notificação).
 * Eventos de infraestrutura crítica (EMAIL_TEMPLATES) também vão por e-mail.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { sendAppEmail } from '../_shared/appEmail.ts'
import { adminAlertEmail } from '../_shared/adminAlertRecipient.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface AdminNotification {
  id: string
  event_type: string
  entity_id: string | null
  title: string
  body: string | null
  route: string
  priority: 'low' | 'normal' | 'high' | 'critical'
  payload?: Record<string, unknown> | null
}

/**
 * Alertas que também vão por e-mail. Push sai para todo evento; e-mail só
 * para infraestrutura crítica (hoje: IA fora do ar / ainda fora / voltou).
 * Os fatos vêm do payload gravado pelo vigia do banco (`ai_gateway_watch`).
 */
const EMAIL_TEMPLATES: Record<string, string> = {
  ai_gateway_down: 'ai-gateway-alert',
  ai_gateway_still_down: 'ai-gateway-alert',
  ai_gateway_recovered: 'ai-gateway-alert',
  account_delete_failed: 'account-delete-alert',
  credential_expiry_warning: 'credential-expiry-alert',
}

const APP_URL = 'https://app-axia.com.br'

async function sendAdminEmail(n: AdminNotification): Promise<void> {
  const templateName = EMAIL_TEMPLATES[n.event_type]
  if (!templateName) return
  // Sem destinatário configurado o alerta segue no painel e no push.
  const recipient = adminAlertEmail()
  if (!recipient) return
  const p = (n.payload ?? {}) as Record<string, unknown>
  try {
    const result = await sendAppEmail({
      templateName,
      recipientEmail: recipient,
      idempotencyKey: `admin-notif-${n.id}`,
      templateData: {
        title: n.title,
        body: n.body ?? '',
        settingKey: p.setting_key,
        expiryDate: p.expiry_date,
        daysLeft: p.days_left,
        kind: p.kind,
        isProbe: p.is_probe === true,
        reason: p.reason,
        action: p.action,
        lastError: p.last_error,
        openedAt: p.opened_at_brt,
        resolvedAt: p.resolved_at_brt,
        durationLabel: p.duration_label,
        failureCount: p.failure_count,
        affectedOrgs: p.affected_orgs,
        models: p.models,
        operations: p.operations,
        adminUrl: `${APP_URL}${n.route}`,
      },
    })
    if (!result.sent) console.warn('[notify-admins] email not sent', { id: n.id, result })
  } catch (e) {
    console.warn('[notify-admins] email failed', { id: n.id, error: String(e) })
  }
}

async function sendPushToUser(
  supabaseUrl: string,
  serviceKey: string,
  userId: string,
  n: AdminNotification,
): Promise<void> {
  try {
    await fetch(`${supabaseUrl}/functions/v1/send-push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        user_id: userId,
        title: n.title,
        body: n.body ?? '',
        category: 'system',
        dedup_key: `admin:${n.event_type}:${n.id}`,
        data: {
          route: n.route,
          admin_route: n.route,
          event_type: n.event_type,
          entity_id: n.entity_id ?? '',
          priority: n.priority,
        },
        channel_id: 'system',
        skip_quiet_hours: n.priority === 'critical',
      }),
    })
  } catch (e) {
    console.warn('[notify-admins] push failed', { userId, id: n.id, error: String(e) })
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const unauthorized = await requireCronAuth(req, corsHeaders)
  if (unauthorized) return unauthorized


  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const supabase = createClient(supabaseUrl, serviceKey)

  // 1) Fetch pending
  // Reserva atômica (FOR UPDATE SKIP LOCKED): campainha + vigia juntos não duplicam push.
  const { data: pending, error } = await supabase.rpc('claim_admin_notifications', { p_limit: 50 })

  if (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  if (!pending || pending.length === 0) {
    return new Response(JSON.stringify({ processed: 0 }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // 2) Resolve sys_admins
  const { data: admins, error: adminsError } = await supabase
    .from('user_roles')
    .select('user_id')
    .eq('role', 'sys_admin')

  if (adminsError) {
    return new Response(JSON.stringify({ error: adminsError.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const adminIds = Array.from(new Set((admins ?? []).map((a) => a.user_id as string)))

  // 3) Fan-out
  let sent = 0
  for (const n of pending as AdminNotification[]) {
    await Promise.all([
      ...adminIds.map((uid) => sendPushToUser(supabaseUrl, serviceKey, uid, n)),
      sendAdminEmail(n),
    ])
    await supabase
      .from('admin_notifications')
      .update({ notified_at: new Date().toISOString() })
      .eq('id', n.id)
    sent += 1
  }

  return new Response(
    JSON.stringify({ processed: sent, admins: adminIds.length }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  )
})
