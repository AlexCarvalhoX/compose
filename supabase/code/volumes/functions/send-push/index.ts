/**
 * send-push — Edge Function de entrega de push notifications via FCM v1.
 *
 * Modos de uso:
 *   POST /send-push (service role) → envia push para user(s) com base no payload
 *
 * Body esperado:
 *   {
 *     user_id: string,           // obrigatório
 *     title: string,             // obrigatório
 *     body: string,              // obrigatório
 *     category: string,          // ex: 'financial', 'lifecycle', 'billing', 'ai_credits', 'system'
 *     dedup_key: string,         // obrigatório — janela 24h
 *     data?: Record<string, string>,
 *     channel_id?: string,       // Android notification channel
 *     skip_quiet_hours?: boolean // default false
 *   }
 *
 * Segurança:
 *   - Requer Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>
 *   - Checa preferências do usuário (lifecycle_preferences)
 *   - Checa quiet hours BRT (reusa _shared/lifecycle/types.ts)
 *   - Checa dedup em push_send_log
 *   - Revoga tokens inválidos (UNREGISTERED, etc.)
 */

import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { isBearerEqual } from '../_shared/safeEqual.ts'
import type { FcmSendResult } from '../_shared/fcm.ts'
import { isInQuietHours, type LifecyclePreferences } from '../_shared/lifecycle/types.ts'
import {
  MOMENT_MONTHLY_CAP,
  ROUTINE_DAILY_CAP,
  categoriesInTier,
  tierOf,
} from '../_shared/push/policy.ts'
import {
  canSelfSendPush,
  pushCallerPolicy,
  type PushCallerPolicy,
  type PushCallerType,
} from '../_shared/push/callerPolicy.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000
const HANDLER_VERSION = 'send-push-v3-admin-derived-bypass'

const CATEGORY_TO_PREF: Record<string, keyof LifecyclePreferences> = {
  financial: 'push_financial_alerts',
  lifecycle: 'push_lifecycle',
  billing: 'push_billing',
  ai_credits: 'push_ai_credits',
  reminders: 'push_reminders',
  agenda: 'push_reminders',
  weekly: 'push_weekly_summary',
  anon_reactivation: 'push_lifecycle',
}

/** Categorias contratuais: chegam mesmo com o usuário tendo desligado avisos. */
const MANDATORY_PUSH_CATEGORIES = new Set<string>(['billing'])


const CHANNEL_DEFAULT: Record<string, string> = {
  financial: 'financial',
  agenda: 'agenda',
  lifecycle: 'lifecycle',
  billing: 'billing',
  ai_credits: 'ai_credits',
  reminders: 'financial',
  weekly: 'lifecycle',
  anon_reactivation: 'lifecycle',
  system: 'system',
}

interface SendPayload {
  user_id?: string
  /** Regra 47(e): envio de teste para UM aparelho específico (só sys_admin). */
  device_token_id?: string
  title: string
  body: string
  category: string
  dedup_key: string
  data?: Record<string, string>
  channel_id?: string
  skip_quiet_hours?: boolean
  /** Só aceito de sys_admin autenticado — ver authorize(). Ignora o teto. */
  bypass_cap?: boolean
  /** Quantos itens o digest cobriu (auditoria no painel). */
  items_count?: number
}


function badRequest(message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 400,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/[A-Za-z0-9_-]{80,}/g, '[redacted]').slice(0, 700)
}

async function getGlobalPushEnabled(): Promise<boolean> {
  try {
    const { getBooleanFlag } = await import('../_shared/featureFlags.ts')
    return await getBooleanFlag('push_enabled', {
      defaultValue: true,
      envOverride: 'AXIA_PUSH_ENABLED',
    })
  } catch (e) {
    console.warn('[send-push] feature flag load failed:', safeErrorMessage(e))
    return true
  }
}

async function safeSendFcmMessage(
  token: string,
  payload: {
    title: string
    body: string
    data?: Record<string, string>
    channelId?: string
  },
): Promise<FcmSendResult> {
  try {
    const { sendFcmMessage } = await import('../_shared/fcm.ts')
    return await sendFcmMessage(token, payload)
  } catch (e) {
    const message = `fcm_module_error: ${safeErrorMessage(e)}`
    console.error('[send-push]', message)
    return { success: false, error: message }
  }
}

function healthPayload() {
  const rawServiceAccount = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON')
  let serviceAccountValidJson = false
  let hasClientEmail = false
  let hasPrivateKey = false
  let serviceAccountProjectId = false
  try {
    if (rawServiceAccount) {
      const parsed = JSON.parse(rawServiceAccount) as Record<string, unknown>
      serviceAccountValidJson = true
      hasClientEmail = typeof parsed.client_email === 'string' && parsed.client_email.length > 0
      hasPrivateKey = typeof parsed.private_key === 'string' && parsed.private_key.length > 0
      serviceAccountProjectId = typeof parsed.project_id === 'string' && parsed.project_id.length > 0
    }
  } catch { /* safe health only */ }

  return {
    ok: true,
    handler: HANDLER_VERSION,
    fcm_service_account_present: !!rawServiceAccount,
    fcm_service_account_valid_json: serviceAccountValidJson,
    fcm_client_email_present: hasClientEmail,
    fcm_private_key_present: hasPrivateKey,
    fcm_project_id_present: !!Deno.env.get('FCM_PROJECT_ID') || serviceAccountProjectId,
    supabase_url_present: !!Deno.env.get('SUPABASE_URL'),
    service_role_present: !!Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
  }
}

async function loadPreferences(supabase: any, userId: string): Promise<LifecyclePreferences | null> {
  try {
    const { data } = await supabase.rpc('ensure_lifecycle_preferences', { p_user_id: userId })
    return (data as LifecyclePreferences) ?? null
  } catch (e) {
    console.warn('[send-push] ensure_lifecycle_preferences failed:', e)
    return null
  }
}

async function checkDedup(
  supabase: any,
  userId: string,
  dedupKey: string,
): Promise<boolean> {
  try {
    const { data } = await supabase
      .from('push_send_log')
      .select('id')
      .eq('user_id', userId)
      .eq('dedup_key', dedupKey)
      .gt('sent_at', new Date(Date.now() - DEDUP_WINDOW_MS).toISOString())
      .maybeSingle()
    return !!data
  } catch (e) {
    console.warn('[send-push] dedup check failed:', e)
    return false
  }
}

async function logSend(
  supabase: any,
  payload: SendPayload,
  result: FcmSendResult,
  orgId: string | null,
  callerPolicy: PushCallerPolicy,
): Promise<void> {
  try {
    await supabase.from('push_send_log').insert({
      user_id: payload.user_id,
      organization_id: orgId,
      category: payload.category,
      dedup_key: payload.dedup_key,
      title: payload.title,
      body: payload.body,
      data: {
        ...(payload.data ?? {}),
        caller_type: callerPolicy.callerType,
        cap_bypassed: callerPolicy.capBypassed,
      },
      fcm_message_id: result.fcmMessageId ?? null,
      success: result.success,
      error_message: result.error ?? null,
      skip_reason: null,
      tier: tierOf(payload.category),
      items_count: payload.items_count ?? null,
    })
  } catch (e) {
    console.warn('[send-push] log insert failed:', e)
  }
}

/**
 * Registra uma tentativa que NÃO virou envio (corte antecipado).
 * Sem isso, o painel fica vazio e parece que o push "nunca aconteceu".
 */
async function logSkip(

  supabase: any,
  payload: SendPayload,
  skipReason: string,
  callerPolicy: PushCallerPolicy,
  orgId: string | null = null,
  extra: Record<string, unknown> = {},
): Promise<void> {
  try {
    await supabase.from('push_send_log').insert({
      user_id: payload.user_id,
      organization_id: orgId,
      category: payload.category,
      dedup_key: payload.dedup_key,
      title: payload.title,
      body: payload.body,
      data: {
        ...(payload.data ?? {}),
        ...extra,
        caller_type: callerPolicy.callerType,
        cap_bypassed: callerPolicy.capBypassed,
      },
      success: false,
      skip_reason: skipReason,
      tier: tierOf(payload.category),
      items_count: payload.items_count ?? null,
    })
  } catch (e) {
    console.warn('[send-push] skip log insert failed:', e)
  }
}


/**
 * Teto por tier (ver _shared/push/policy.ts).
 * Rotina conta só rotina; momento conta só momento; crítico não conta.
 * Assim um lembrete de conta nunca bloqueia um push de aniversário.
 */
async function countSentInTier(
  supabase: any,
  userId: string,
  categories: string[],
  sinceIso: string,
): Promise<number> {
  try {
    const { count } = await supabase
      .from('push_send_log')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('success', true)
      .in('category', categories)
      .gt('sent_at', sinceIso)
    return count ?? 0
  } catch (e) {
    console.warn('[send-push] cap count failed:', e)
    return 0
  }
}

async function checkCap(
  supabase: any,
  payload: SendPayload & { user_id: string },
  capBypassed: boolean,
): Promise<{ blocked: false } | { blocked: true; reason: string }> {
  // Derivado da identidade autenticada no backend, nunca do payload do cliente.
  if (capBypassed) return { blocked: false }

  const tier = tierOf(payload.category)
  if (tier === 'critical') return { blocked: false }

  if (tier === 'moment') {
    const since = new Date(Date.now() - 30 * DEDUP_WINDOW_MS).toISOString()
    const sent = await countSentInTier(supabase, payload.user_id, categoriesInTier('moment'), since)
    return sent >= MOMENT_MONTHLY_CAP ? { blocked: true, reason: 'moment_monthly_cap' } : { blocked: false }
  }

  const since = new Date(Date.now() - DEDUP_WINDOW_MS).toISOString()
  const sent = await countSentInTier(supabase, payload.user_id, categoriesInTier('routine'), since)
  return sent >= ROUTINE_DAILY_CAP ? { blocked: true, reason: 'daily_cap' } : { blocked: false }
}

async function sendPushToSingleDevice(
  supabase: any,
  payload: SendPayload,
  callerPolicy: PushCallerPolicy,
): Promise<{ ok: boolean; reason?: string; fcmMessageId?: string | null; platform?: string | null }> {
  const { data: row, error } = await supabase
    .from('device_tokens')
    .select('id, token, user_id, organization_id, platform')
    .eq('id', payload.device_token_id)
    .is('revoked_at', null)
    .maybeSingle()

  if (error || !row) {
    return { ok: false, reason: 'device_not_found_or_revoked' }
  }

  const channelId = payload.channel_id ?? CHANNEL_DEFAULT[payload.category] ?? 'system'
  const data = {
    ...(payload.data ?? {}),
    category: payload.category,
    dedup_key: payload.dedup_key,
    device_token_id: String(row.id),
  }

  const result = await safeSendFcmMessage(row.token as string, {
    title: payload.title,
    body: payload.body,
    data,
    channelId,
  })

  if (!result.success && result.code && (result.code === 404 || result.code === 410)) {
    try {
      await supabase
        .from('device_tokens')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', row.id)
    } catch { /* ignore */ }
  }

  if (row.user_id) {
    await logSend(
      supabase,
      { ...payload, user_id: row.user_id as string },
      result,
      (row.organization_id as string | null) ?? null,
      callerPolicy,
    )
  }

  return {
    ok: result.success,
    reason: result.success ? undefined : (result.error ?? 'fcm_send_failed'),
    fcmMessageId: result.fcmMessageId,
    platform: (row.platform as string | null) ?? null,
  }
}

async function sendPush(
  supabase: any,
  payload: SendPayload & { user_id: string },
  callerPolicy: PushCallerPolicy,
): Promise<{ ok: boolean; reason?: string; fcmMessageId?: string | null }> {
  // 1. Kill-switch global
  const globalEnabled = await getGlobalPushEnabled()
  if (!globalEnabled) {
    await logSkip(supabase, payload, 'global_disabled', callerPolicy)
    return { ok: false, reason: 'global_disabled' }
  }

  // 2. Preferências do usuário
  const prefs = await loadPreferences(supabase, payload.user_id)
  if (!prefs) {
    await logSkip(supabase, payload, 'prefs_load_error', callerPolicy)
    return { ok: false, reason: 'prefs_load_error' }
  }
  // Cobrança do plano é comunicação contratual: nenhum opt-out silencia.
  const mandatory = MANDATORY_PUSH_CATEGORIES.has(payload.category)
  if (!mandatory) {
    if (prefs.push_enabled === false) {
      await logSkip(supabase, payload, 'user_opt_out', callerPolicy)
      return { ok: false, reason: 'user_opt_out' }
    }
    const prefKey = CATEGORY_TO_PREF[payload.category]
    if (prefKey && prefs[prefKey] === false) {
      await logSkip(supabase, payload, `category_disabled:${payload.category}`, callerPolicy)
      return { ok: false, reason: `category_disabled:${payload.category}` }
    }
  } else if (prefs.push_enabled === false || prefs.push_billing === false) {
    console.log('[send-push] mandatory_category_override', {
      user_id: payload.user_id,
      category: payload.category,
      push_enabled: prefs.push_enabled,
      push_billing: prefs.push_billing,
    })
  }


  // 3. Quiet hours (BRT) — registra a janela aplicada e a hora BRT do corte,
  // senão é impossível auditar depois se o bloqueio foi legítimo.
  if (!payload.skip_quiet_hours && isInQuietHours(prefs)) {
    const brtHour = (new Date().getUTCHours() - 3 + 24) % 24
    await logSkip(supabase, payload, 'quiet_hours', callerPolicy, null, {
      allowed_window: `${prefs.quiet_hours_start}h-${prefs.quiet_hours_end}h BRT`,
      blocked_at_brt_hour: brtHour,
    })
    return { ok: false, reason: 'quiet_hours' }
  }


  // 4. Dedup
  const alreadySent = await checkDedup(supabase, payload.user_id, payload.dedup_key)
  if (alreadySent) {
    await logSkip(supabase, payload, 'dedup', callerPolicy)
    return { ok: false, reason: 'dedup' }
  }

  // 4.5. Teto por tier
  const cap = await checkCap(supabase, payload, callerPolicy.capBypassed)
  if (cap.blocked) {
    await logSkip(supabase, payload, cap.reason, callerPolicy)
    return { ok: false, reason: cap.reason }
  }

  // 5. Busca tokens ativos
  const { data: tokens, error: tokensError } = await supabase
    .from('device_tokens')
    .select('id, token, organization_id')
    .eq('user_id', payload.user_id)
    .is('revoked_at', null)
    .order('last_seen_at', { ascending: false })

  if (tokensError) {
    console.warn('[send-push] token fetch failed:', tokensError)
    await logSkip(supabase, payload, 'token_fetch_error', callerPolicy)
    return { ok: false, reason: 'token_fetch_error' }
  }
  if (!tokens || tokens.length === 0) {
    await logSkip(supabase, payload, 'no_tokens', callerPolicy)
    return { ok: false, reason: 'no_tokens' }
  }

  const orgId = (tokens[0]?.organization_id as string | null) ?? null
  const channelId = payload.channel_id ?? CHANNEL_DEFAULT[payload.category] ?? 'default'
  const data = { ...(payload.data ?? {}), category: payload.category, dedup_key: payload.dedup_key }

  // 6. Envia para todos os tokens ativos (normalmente 1 por plataforma)
  const results: FcmSendResult[] = []
  for (const row of tokens) {
    const result = await safeSendFcmMessage(row.token as string, {
      title: payload.title,
      body: payload.body,
      data,
      channelId,
    })
    results.push(result)

    // Revoga tokens inválidos (401/404 com UNREGISTERED ou código de token inválido)
    if (!result.success && result.code && (result.code === 404 || result.code === 410)) {
      try {
        await supabase
          .from('device_tokens')
          .update({ revoked_at: new Date().toISOString() })
          .eq('id', row.id)
      } catch { /* ignore */ }
    }
  }

  const anySuccess = results.some((r) => r.success)
  const bestResult = results.find((r) => r.success) ?? results[0]

  await logSend(supabase, payload, bestResult, orgId, callerPolicy)

  return {
    ok: anySuccess,
    reason: anySuccess ? undefined : (bestResult.error ?? 'fcm_send_failed'),
    fcmMessageId: bestResult.fcmMessageId,
  }
}

/**
 * Autoriza a chamada. Três caminhos:
 *  - service role  → pode enviar para qualquer usuário (crons, edge functions)
 *  - sys_admin JWT → pode enviar para qualquer usuário (painel /admin/push)
 *  - usuário comum → só para si mesmo e só categoria 'system' (botão de teste)
 */
async function authorize(
  req: Request,
  supabase: any,
  targetUserId: string,
  category: string,
): Promise<{ ok: true; callerType: PushCallerType } | { ok: false; status: number; error: string }> {
  const auth = req.headers.get('Authorization') ?? ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  // Service role é cron/edge function: NÃO ganha bypass de teto.
  if (isBearerEqual(req, serviceKey)) return { ok: true, callerType: 'service_role' }

  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!token) return { ok: false, status: 401, error: 'unauthorized' }

  const { data, error } = await supabase.auth.getUser(token)
  const callerId = data?.user?.id as string | undefined
  if (error || !callerId) return { ok: false, status: 401, error: 'unauthorized' }

  const { data: isAdmin } = await supabase.rpc('has_role', {
    _user_id: callerId,
    _role: 'sys_admin',
  })
  if (isAdmin === true) return { ok: true, callerType: 'sys_admin' }

  if (canSelfSendPush(callerId, targetUserId, category)) return { ok: true, callerType: 'self_user' }

  return { ok: false, status: 403, error: 'forbidden' }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const url = new URL(req.url)
  if (req.method === 'GET' && url.searchParams.get('health') === '1') {
    return json(healthPayload())
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return badRequest('invalid_json')
  }

  const payload = body as Partial<SendPayload>
  const hasTarget = Boolean(payload.user_id || payload.device_token_id)
  if (!hasTarget || !payload.title || !payload.body || !payload.category || !payload.dedup_key) {
    return badRequest('missing required fields: (user_id or device_token_id), title, body, category, dedup_key')
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const authResult = await authorize(req, supabase, payload.user_id ?? '', payload.category)
  if (!authResult.ok) {
    // Sem este log, uma recusa de autorização chega ao chamador apenas como
    // "non-2xx" e o diagnóstico de push vira adivinhação.
    console.error('[send-push] authorize rejected:', authResult.status, authResult.error)
    return new Response(JSON.stringify({ error: authResult.error, handler: HANDLER_VERSION }), {
      status: authResult.status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Regra 47(e): envio direto para um aparelho específico exige papel sys_admin.
  if (payload.device_token_id && authResult.callerType !== 'sys_admin') {
    return new Response(JSON.stringify({ error: 'forbidden', handler: HANDLER_VERSION }), {
      status: 403,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const callerPolicy = pushCallerPolicy(authResult.callerType)
  console.log('[send-push] caller policy:', JSON.stringify({
    caller_type: callerPolicy.callerType,
    cap_bypassed: callerPolicy.capBypassed,
    tier: tierOf(payload.category),
    device_targeted: Boolean(payload.device_token_id),
  }))

  try {
    const result = payload.device_token_id
      ? await sendPushToSingleDevice(supabase, payload as SendPayload, callerPolicy)
      : await sendPush(supabase, payload as SendPayload & { user_id: string }, callerPolicy)
    console.log('[send-push] result:', JSON.stringify(result))
    return new Response(JSON.stringify({ ...result, handler: HANDLER_VERSION }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    console.error('[send-push] unhandled failure:', message)
    return new Response(JSON.stringify({ ok: false, reason: `exception: ${message}`, handler: HANDLER_VERSION }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})


