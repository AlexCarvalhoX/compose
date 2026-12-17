import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { maskPhone } from '../_shared/logMask.ts'
import { resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
}

type AutoConfirmRequest = {
  scheduled_action_id?: string
  phone?: string
  draft_id?: string
  run_at?: string
  source?: string
}

function json(data: Record<string, unknown>) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function normalizePhoneJid(phone: string) {
  return `${phone.replace(/[^0-9]/g, '')}@s.whatsapp.net`
}

// Instância vem do tráfego real (message_queue) — fonte única em _shared/evolutionUrl.ts.

type ServiceClient = ReturnType<typeof createClient<any, 'public', any>>

async function resolveQueueKeyId(supabase: ServiceClient, organizationId: string) {
  const { data: apiKey } = await supabase
    .from('api_keys')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('is_active', true)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  return apiKey?.id ?? null
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const authError = await requireCronAuth(req, corsHeaders)
  if (authError) return authError

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

    if (!supabaseUrl || !serviceRoleKey) {
      console.error('[process_whatsapp_auto_confirm_config_missing] Missing backend env vars')
      return json({ success: false, error: 'config_missing' })
    }

    const body = (await req.json().catch(() => ({}))) as AutoConfirmRequest
    const scheduledActionId = typeof body.scheduled_action_id === 'string' ? body.scheduled_action_id : ''
    const phone = typeof body.phone === 'string' ? body.phone.replace(/[^0-9]/g, '') : ''
    const draftId = typeof body.draft_id === 'string' ? body.draft_id : null
    const runAt = typeof body.run_at === 'string' ? body.run_at : null

    if (!scheduledActionId || !phone) {
      return json({ success: false, error: 'invalid_payload', required: ['scheduled_action_id', 'phone'] })
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey)

    console.log('[batch_auto_confirm_executor_started]', JSON.stringify({
      scheduled_action_id: scheduledActionId,
      phone,
      draft_id: draftId,
      run_at: runAt,
      source: body.source ?? null,
    }))

    const { data: scheduledAction, error: scheduledError } = await supabase
      .from('whatsapp_scheduled_actions')
      .select('id, organization_id, phone, draft_id, status, run_at, job_name')
      .eq('id', scheduledActionId)
      .maybeSingle()

    if (scheduledError) {
      console.error('[process_whatsapp_auto_confirm_lookup_error]', scheduledError.message)
      return json({ success: false, error: 'scheduled_action_lookup_failed' })
    }

    if (!scheduledAction) {
      console.warn('[process_whatsapp_auto_confirm_not_found]', JSON.stringify({ scheduled_action_id: scheduledActionId, phone: maskPhone(phone), draft_id: draftId }))
      return json({ success: false, action: 'scheduled_action_not_found' })
    }

    console.log('[batch_auto_confirm_executor_state_loaded]', JSON.stringify({
      scheduled_action_id: scheduledActionId,
      organization_id: scheduledAction.organization_id,
      status: scheduledAction.status,
      phone: scheduledAction.phone,
      draft_id: scheduledAction.draft_id,
      run_at: scheduledAction.run_at,
      job_name: scheduledAction.job_name,
    }))

    if (scheduledAction.status !== 'scheduled') {
      console.log('[batch_auto_confirm_executor_skipped_state_changed]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        status: scheduledAction.status,
        phone,
      }))
      return json({ success: true, action: 'scheduled_action_already_settled', status: scheduledAction.status })
    }

    if (scheduledAction.phone.replace(/[^0-9]/g, '') !== phone) {
      console.warn('[process_whatsapp_auto_confirm_phone_mismatch]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        expected_phone: maskPhone(scheduledAction.phone),
        received_phone: maskPhone(phone),
      }))
      await supabase.rpc('mark_whatsapp_scheduled_action_failed', {
        p_action_id: scheduledActionId,
        p_error: 'phone_mismatch',
      })
      return json({ success: false, error: 'phone_mismatch' })
    }

    if (draftId && scheduledAction.draft_id !== draftId) {
      console.warn('[process_whatsapp_auto_confirm_draft_mismatch]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        expected_draft_id: scheduledAction.draft_id,
        received_draft_id: draftId,
      }))
      await supabase.rpc('mark_whatsapp_scheduled_action_failed', {
        p_action_id: scheduledActionId,
        p_error: 'draft_mismatch',
      })
      return json({ success: false, error: 'draft_mismatch' })
    }

    if (runAt && scheduledAction.run_at !== runAt) {
      console.warn('[process_whatsapp_auto_confirm_run_at_mismatch]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        expected_run_at: scheduledAction.run_at,
        received_run_at: runAt,
      }))
      await supabase.rpc('mark_whatsapp_scheduled_action_failed', {
        p_action_id: scheduledActionId,
        p_error: 'run_at_mismatch',
      })
      return json({ success: false, error: 'run_at_mismatch' })
    }

    const instance = await resolveInstanceName(supabase, {
      phone,
      organizationId: scheduledAction.organization_id,
    })
    if (!instance) {
      console.error('[process_whatsapp_auto_confirm_missing_instance]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        organization_id: scheduledAction.organization_id,
        phone,
      }))
      await supabase.rpc('mark_whatsapp_scheduled_action_failed', {
        p_action_id: scheduledActionId,
        p_error: 'missing_whatsapp_instance',
      })
      return json({ success: false, error: 'missing_whatsapp_instance' })
    }

    const queueKeyId = await resolveQueueKeyId(supabase, scheduledAction.organization_id)
    if (!queueKeyId) {
      console.error('[process_whatsapp_auto_confirm_missing_queue_key]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        organization_id: scheduledAction.organization_id,
      }))
      await supabase.rpc('mark_whatsapp_scheduled_action_failed', {
        p_action_id: scheduledActionId,
        p_error: 'missing_queue_key',
      })
      return json({ success: false, error: 'missing_queue_key' })
    }

    const triggerPayload = {
      internal_trigger: 'batch_follow_up',
      follow_up_kind: 'auto_confirm',
      source: 'process-whatsapp-auto-confirm',
      instance,
      messageType: 'conversation',
      message: { conversation: '[batch_auto_confirm]' },
      key: {
        remoteJid: normalizePhoneJid(phone),
        fromMe: false,
      },
      pushName: 'Axia',
      raw_payload: {
        follow_up_kind: 'auto_confirm',
        scheduled_action_id: scheduledActionId,
        draft_id: scheduledAction.draft_id,
        run_at: scheduledAction.run_at,
      },
    }

    console.log('[batch_auto_confirm_executor_forwarding]', JSON.stringify({
      scheduled_action_id: scheduledActionId,
      phone,
      draft_id: scheduledAction.draft_id,
      run_at: scheduledAction.run_at,
      instance,
      queue_key_id: queueKeyId,
    }))

    const response = await fetch(`${supabaseUrl}/functions/v1/process-whatsapp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': '__queue_bypass__',
        'x-queue-mode': 'true',
        'x-queue-key-id': queueKeyId,
        'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
      },

      body: JSON.stringify(triggerPayload),
    })

    const result = await response.json().catch(() => ({})) as Record<string, unknown>
    const action = typeof result.action === 'string' ? result.action : 'unknown'

    console.log('[process_whatsapp_auto_confirm_forwarded]', JSON.stringify({
      scheduled_action_id: scheduledActionId,
      phone,
      instance,
      action,
      response_ok: response.ok,
    }))

    if (!response.ok) {
      await supabase.rpc('mark_whatsapp_scheduled_action_failed', {
        p_action_id: scheduledActionId,
        p_error: `process_whatsapp_http_${response.status}`,
      })
      return json({ success: false, error: 'process_whatsapp_http_error', status_code: response.status, action })
    }

    if (
      action === 'batch_follow_up_noop'
      || action === 'batch_auto_confirm_noop_already_resolved'
      || action === 'batch_auto_confirm_noop_missing_state'
    ) {
      await supabase.rpc('mark_whatsapp_scheduled_action_executed', { p_action_id: scheduledActionId })
      return json({ success: true, action, settled: 'noop_closed' })
    }

    if (action === 'batch_auto_confirm_noop_not_due') {
      console.warn('[batch_auto_confirm_executor_not_due_after_forward]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        phone,
        instance,
        action,
      }))
      return json({ success: false, action, settled: 'not_due_anomaly' })
    }

    if (action !== 'batch_auto_confirm_commit') {
      console.warn('[batch_auto_confirm_executor_unexpected_action]', JSON.stringify({
        scheduled_action_id: scheduledActionId,
        action,
        response_ok: response.ok,
      }))
    }

    return json({
      success: true,
      action,
      scheduled_action_id: scheduledActionId,
      process_result: result,
    })
  } catch (error) {
    console.error('[process_whatsapp_auto_confirm_unhandled]', error)
    return json({ success: false, error: error instanceof Error ? error.message : 'unknown_error' })
  }
})