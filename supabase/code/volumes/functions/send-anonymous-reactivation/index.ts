/**
 * send-anonymous-reactivation — Push de reativação pra downloads anônimos.
 *
 * Alvo: linhas em `device_tokens` com `user_id IS NULL` e
 *       `signup_completed_at IS NULL`, dentro dos últimos 14 dias.
 *
 * 3 toques escalonados por horas desde o registro do token (anon_created_at):
 *   • T+2h   (touch_count 0) → "Faltam 30s pra ativar seu teste grátis 🎁"
 *   • T+24h  (touch_count 1) → "Sua conta grátis ainda tá te esperando 👀"
 *   • T+72h  (touch_count 2) → "Último toque: 7 dias grátis pra testar a Axia"
 *
 * Kill-switch: app_settings.push_anonymous_reactivation_enabled
 *              ou env AXIA_ANONYMOUS_PUSH_REACTIVATION=off
 *
 * Trigger: pg_cron a cada hora (schedule_anonymous_reactivation_cron.sql).
 *
 * Segurança: exige Authorization: Bearer <SERVICE_ROLE>. Fail-safe em tudo.
 */

import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { sendFcmMessage } from '../_shared/fcm.ts'
import { getBooleanFlag } from '../_shared/featureFlags.ts'
import { anonTouch } from '../_shared/push/copy.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface AnonToken {
  id: string
  token: string
  platform: string
  install_id: string | null
  anon_touch_count: number
  anon_created_at: string | null
  anon_last_touch_at: string | null
}

interface Touch {
  minHours: number
  count: number
  title: string
  body: string
  channelId: string
  utmTouch: '1' | '2' | '3' | '4'
}

const TOUCHES: Touch[] = [
  {
    count: 0,
    minHours: 2,
    ...anonTouch(1),
    channelId: 'lifecycle',
    utmTouch: '1',
  },
  {
    count: 1,
    minHours: 24,
    ...anonTouch(2),
    channelId: 'lifecycle',
    utmTouch: '2',
  },
  {
    count: 2,
    minHours: 72,
    ...anonTouch(3),
    channelId: 'lifecycle',
    utmTouch: '3',
  },
  {
    count: 3,
    minHours: 168,
    ...anonTouch(4),
    channelId: 'lifecycle',
    utmTouch: '4',
  },
]

const MAX_INSTALL_AGE_HOURS = 24 * 14 // 14 dias
const MIN_HOURS_BETWEEN_TOUCHES = 12  // segurança extra além do minHours

function nextTouchFor(row: AnonToken, nowMs: number): Touch | null {
  if (!row.anon_created_at) return null
  const createdMs = new Date(row.anon_created_at).getTime()
  const ageHours = (nowMs - createdMs) / 3_600_000
  if (ageHours > MAX_INSTALL_AGE_HOURS) return null
  const touch = TOUCHES.find((t) => t.count === row.anon_touch_count)
  if (!touch) return null
  if (ageHours < touch.minHours) return null
  if (row.anon_last_touch_at) {
    const gap = (nowMs - new Date(row.anon_last_touch_at).getTime()) / 3_600_000
    if (gap < MIN_HOURS_BETWEEN_TOUCHES) return null
  }
  return touch
}

// deno-lint-ignore no-explicit-any
async function processBatch(supabase: any): Promise<{ sent: number; skipped: number; errors: number }> {

  const nowMs = Date.now()
  const cutoffIso = new Date(nowMs - MAX_INSTALL_AGE_HOURS * 3_600_000).toISOString()

  const { data, error } = await supabase
    .from('device_tokens')
    .select('id, token, platform, install_id, anon_touch_count, anon_created_at, anon_last_touch_at')
    .is('user_id', null)
    .is('signup_completed_at', null)
    .is('revoked_at', null)
    .lt('anon_touch_count', TOUCHES.length)
    .gte('anon_created_at', cutoffIso)
    .limit(500)

  if (error) {
    console.error('[anon-reactivation] fetch failed:', error.message)
    return { sent: 0, skipped: 0, errors: 1 }
  }

  const rows = (data ?? []) as AnonToken[]
  let sent = 0
  let skipped = 0
  let errors = 0

  // deno-lint-ignore no-explicit-any
  const logPush = async (
    row: AnonToken,
    touch: Touch,
    payload: { title: string; body: string; data: Record<string, string> },
    outcome: { success: boolean; fcmId?: string | null; error?: string | null; skipReason?: string | null },
  ) => {
    try {
      await supabase.from('push_send_log').insert({
        user_id: null,
        organization_id: null,
        category: 'anon_reactivation',
        dedup_key: `anon:${row.install_id ?? row.id}:touch${touch.utmTouch}`,
        title: payload.title,
        body: payload.body,
        data: { ...payload.data, install_id: row.install_id, platform: row.platform },
        fcm_message_id: outcome.fcmId ?? null,
        success: outcome.success,
        error_message: outcome.error ?? null,
        skip_reason: outcome.skipReason ?? null,
      })
    } catch (e) {
      console.error('[anon-reactivation] log failed:', e instanceof Error ? e.message : String(e))
    }
  }

  for (const row of rows) {
    const touch = nextTouchFor(row, nowMs)
    if (!touch) { skipped++; continue }

    const payload = {
      title: touch.title,
      body: touch.body,
      data: {
        category: 'anon_reactivation',
        // Cai direto no cadastro — não na home.
        route: `/auth?signup=true&utm_source=push_anon&utm_touch=${touch.utmTouch}`,
        touch: touch.utmTouch,
      },
    }

    const result = await sendFcmMessage(row.token, {
      ...payload,
      channelId: touch.channelId,
    })

    if (!result.success) {
      errors++
      const expired = result.code === 404 || result.code === 410
      await logPush(row, touch, payload, {
        success: false,
        error: result.error ?? `fcm_${result.code ?? 'error'}`,
        skipReason: expired ? 'token_revoked' : null,
      })
      // Token expirado/inválido: revoga
      if (expired) {
        await supabase
          .from('device_tokens')
          .update({ revoked_at: new Date().toISOString() })
          .eq('id', row.id)
      }
      continue
    }

    sent++
    await logPush(row, touch, payload, { success: true, fcmId: result.fcmMessageId ?? null })
    await supabase
      .from('device_tokens')
      .update({
        anon_touch_count: touch.count + 1,
        anon_last_touch_at: new Date().toISOString(),
      })
      .eq('id', row.id)
  }

  return { sent, skipped, errors }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  // Auth unificada: service_role (cron via public.cron_invoke), CRON_SECRET
  // ou JWT de usuário logado (teste manual pelo painel admin).
  const unauthorized = await requireCronAuth(req, corsHeaders)
  if (unauthorized) return unauthorized




  const enabled = await getBooleanFlag('push_anonymous_reactivation_enabled', {
    defaultValue: true,
    envOverride: 'AXIA_ANONYMOUS_PUSH_REACTIVATION',
  })
  if (!enabled) {
    return new Response(JSON.stringify({ ok: true, disabled: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  try {
    const stats = await processBatch(supabase)
    console.info('[anon-reactivation]', stats)
    return new Response(JSON.stringify({ ok: true, ...stats }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[anon-reactivation] fatal:', msg)
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 200, // 200 pra não travar cron
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
