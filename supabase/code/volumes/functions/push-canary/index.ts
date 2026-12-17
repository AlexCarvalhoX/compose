/**
 * push-canary — prova diária de que o push continua funcionando.
 *
 * O que faz:
 *  1. Envia um push real (categoria `system`, canal `system`) para os sys_admins
 *     que tenham aparelho ativo. Sem aparelho ativo = falha de canário também,
 *     porque significa que ninguém receberia nada.
 *  2. Audita regressão nas últimas 24h:
 *       - envios > 0 e 0% de sucesso  → alerta
 *       - queda > 50% de aparelhos ativos vs. 24h atrás → alerta
 *  3. Qualquer falha gera notificação admin via emit_admin_notification.
 *
 * Trigger: pg_cron 1x/dia (14 UTC = 11h BRT), via public.cron_invoke.
 * Também pode ser disparado manualmente pelo painel admin (JWT de usuário logado).
 *
 * Segurança: requireCronAuth (service_role, cron secret ou JWT válido).
 */

import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { resolveCanaryTargets } from './targets.ts'


const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10)
}

interface AdminOutcome {
  user_id: string
  email: string | null
  active_tokens: number
  outcome: 'entregue' | 'sem_aparelho' | 'bloqueado' | 'erro'
  reason?: string
  /** true quando o alvo veio do fallback por aparelho, não do papel sys_admin. */
  via_device_fallback?: boolean
}

interface DeviceRow {
  user_id: string | null
  email: string | null
  platform: string | null
  app_version: string | null
  last_seen_at: string | null
}

interface CanaryLogPayload {
  userId: string
  category: string
  dedupKey: string
  title: string
  body: string
  reason: string
  httpStatus?: number
  rawBody?: string
}

interface CanaryResult {
  ok: boolean
  manual: boolean
  admins: number
  targets: number
  sent: number
  failed: number
  no_tokens: number
  reasons: string[]
  per_admin: AdminOutcome[]
  active_tokens: number
  active_tokens_24h_ago: number
  sends_24h: number
  /** Tentativas que realmente chegaram ao FCM (sem skip). */
  real_sends_24h: number
  success_24h: number
  skips_24h: number
  recent_devices: DeviceRow[]
  alerts: string[]
}



async function notifyAdmin(supabase: any, title: string, body: string) {
  try {
    await supabase.rpc('emit_admin_notification', {
      _event_type: 'push_canary_failed',
      _entity_id: null,
      _title: title,
      _body: body,
      _route: '/admin/observabilidade',
      _priority: 'high',
      _payload: {},
    })
  } catch (e) {
    console.error('[push-canary] emit_admin_notification falhou:', e)
  }
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/[A-Za-z0-9_-]{80,}/g, '[redacted]').slice(0, 700)
}

async function logCanarySendFailure(supabase: any, payload: CanaryLogPayload): Promise<void> {
  try {
    const { data: token } = await supabase
      .from('device_tokens')
      .select('organization_id')
      .eq('user_id', payload.userId)
      .is('revoked_at', null)
      .order('last_seen_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    await supabase.from('push_send_log').insert({
      user_id: payload.userId,
      organization_id: token?.organization_id ?? null,
      category: payload.category,
      dedup_key: payload.dedupKey,
      title: payload.title,
      body: payload.body,
      data: {
        source: 'push-canary',
        http_status: payload.httpStatus ?? null,
        raw_body_preview: payload.rawBody ? payload.rawBody.slice(0, 300) : null,
      },
      success: false,
      error_message: payload.reason.slice(0, 700),
      skip_reason: 'send_push_http_error',
    })
  } catch (e) {
    console.error('[push-canary] logCanarySendFailure falhou:', safeErrorMessage(e))
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  const unauthorized = await requireCronAuth(req, corsHeaders)
  if (unauthorized) return unauthorized

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const supabase = createClient(supabaseUrl, serviceKey)

  // Disparo manual pelo painel ("Testar agora"): dedup único por clique, para
  // que o teste possa ser repetido no mesmo dia sem cair no dedup diário.
  let manual = false
  let requestedUserId: string | null = null
  try {
    const body = await req.json()
    manual = body?.manual === true
    const t = body?.target_user_id
    if (typeof t === 'string' && t.length > 0) requestedUserId = t
  } catch { /* cron chama sem body */ }

  const result: CanaryResult = {
    ok: true,
    manual,
    admins: 0,
    targets: 0,
    sent: 0,
    failed: 0,
    no_tokens: 0,
    reasons: [],
    per_admin: [],
    active_tokens: 0,
    active_tokens_24h_ago: 0,
    sends_24h: 0,
    real_sends_24h: 0,
    success_24h: 0,
    skips_24h: 0,
    recent_devices: [],
    alerts: [],
  }


  try {
    // ── 1. Alvos: SOMENTE administradores do sistema (sys_admin) ───────────
    // Nenhum usuário comum é exposto a push de teste, em nenhuma hipótese.
    const { data: admins } = await supabase
      .from('user_roles')
      .select('user_id')
      .eq('role', 'sys_admin')

    const adminIds = [...new Set((admins ?? []).map((r: any) => r.user_id))]
    result.admins = adminIds.length

    const tokensByAdmin = new Map<string, number>()
    if (adminIds.length > 0) {
      const { data: toks } = await supabase
        .from('device_tokens')
        .select('user_id')
        .is('revoked_at', null)
        .in('user_id', adminIds)
      for (const t of toks ?? []) {
        tokensByAdmin.set(t.user_id, (tokensByAdmin.get(t.user_id) ?? 0) + 1)
      }
    }

    // E-mails só para leitura do painel admin (nunca vão para o push).
    const emailById = new Map<string, string | null>()
    for (const id of adminIds) {
      try {
        const { data } = await supabase.auth.admin.getUserById(id)
        emailById.set(id, data?.user?.email ?? null)
      } catch { emailById.set(id, null) }
    }

    const targetIds = adminIds.filter((id) => (tokensByAdmin.get(id) ?? 0) > 0)

    // ── 1b. Aparelhos ativos recentes (7d) ────────────────────────────────
    // Serve para dois propósitos: mostrar no painel em qual CONTA cada
    // aparelho está logado, e permitir o teste quando o celular do admin
    // está logado com outra conta (ex.: conta de revisão da Play Store).
    const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    const { data: recentToks } = await supabase
      .from('device_tokens')
      .select('user_id, platform, app_version, last_seen_at')
      .is('revoked_at', null)
      .not('user_id', 'is', null)
      .gte('last_seen_at', since7d)
      .order('last_seen_at', { ascending: false })
      .limit(20)

    const tokensByRecentUser = new Map<string, number>()
    for (const t of recentToks ?? []) {
      const uid = t.user_id as string
      tokensByRecentUser.set(uid, (tokensByRecentUser.get(uid) ?? 0) + 1)
      if (!emailById.has(uid)) {
        try {
          const { data } = await supabase.auth.admin.getUserById(uid)
          emailById.set(uid, data?.user?.email ?? null)
        } catch { emailById.set(uid, null) }
      }
      if (!result.recent_devices.some((d) => d.user_id === uid)) {
        result.recent_devices.push({
          user_id: uid,
          email: emailById.get(uid) ?? null,
          platform: (t.platform as string | null) ?? null,
          app_version: (t.app_version as string | null) ?? null,
          last_seen_at: (t.last_seen_at as string | null) ?? null,
        })
      }
    }

    // Alvo do disparo manual. INVARIANTE: só conta sys_admin recebe o teste —
    // nenhum aparelho de usuário comum é usado como cobaia, em nenhum caminho.
    const { fallbackIds, blockedReason } = resolveCanaryTargets({
      adminIds,
      targetIds,
      tokensByRecentUser,
      recentUserIdsByRecency: result.recent_devices.map((d) => d.user_id as string),
      manual,
      requestedUserId,
    })
    if (blockedReason) {
      result.reasons.push(
        blockedReason === 'requested_user_not_admin'
          ? 'Alvo solicitado não é administrador do sistema — teste bloqueado'
          : 'Nenhum aparelho de administrador ativo para testar',
      )
    }


    result.targets = targetIds.length + fallbackIds.length

    for (const id of adminIds.filter((a) => (tokensByAdmin.get(a) ?? 0) === 0)) {
      result.no_tokens++
      result.per_admin.push({
        user_id: id,
        email: emailById.get(id) ?? null,
        active_tokens: 0,
        outcome: 'sem_aparelho',
        reason: 'Nenhum aparelho registrado para esta conta de administrador',
      })
    }

    const dedupKey = manual
      ? `canary_manual_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`
      : `canary_${todayKey()}`

    const allTargets: { userId: string; fallback: boolean }[] = [
      ...targetIds.map((userId) => ({ userId, fallback: false })),
      ...fallbackIds.map((userId) => ({ userId, fallback: true })),
    ]

    for (const { userId, fallback } of allTargets) {
      const base: AdminOutcome = {
        user_id: userId,
        email: emailById.get(userId) ?? null,
        active_tokens: fallback
          ? (tokensByRecentUser.get(userId) ?? 0)
          : (tokensByAdmin.get(userId) ?? 0),
        outcome: 'entregue',
        via_device_fallback: fallback,
      }
      try {
        // fetch direto (como notify-admins) em vez de functions.invoke: o
        // invoke não repassava a credencial de service role e toda tentativa
        // morria como "non-2xx" antes de a send-push sequer bootar.
        const title = manual
          ? 'Axia · teste de notificação'
          : 'Axia · teste diário de notificações'
        const body = 'Se você está vendo isso, as notificações estão saindo normalmente.'
        const res = await fetch(`${supabaseUrl}/functions/v1/send-push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${serviceKey}`,
          },
          body: JSON.stringify({
            user_id: userId,
            title,
            body,
            category: 'system',
            channel_id: 'system',
            dedup_key: dedupKey,
            skip_quiet_hours: true,
            data: { route: '/admin/observabilidade', canary: '1' },
          }),
        })
        const raw = await res.text()
        let data: any = null
        try { data = JSON.parse(raw) } catch { /* corpo não-JSON */ }
        if (!res.ok) {
          const reason = `send-push HTTP ${res.status}: ${raw.slice(0, 300)}`
          await logCanarySendFailure(supabase, {
            userId,
            category: 'system',
            dedupKey,
            title,
            body,
            reason,
            httpStatus: res.status,
            rawBody: raw,
          })
          throw new Error(reason)
        }

        if (data?.ok === false) {
          const reason = String(data?.reason ?? 'desconhecido')
          result.failed++
          result.reasons.push(reason)
          result.per_admin.push({
            ...base,
            outcome: reason === 'no_tokens' ? 'sem_aparelho' : 'bloqueado',
            reason,
          })
        } else {
          result.sent++
          result.per_admin.push(base)
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e)
        result.failed++
        result.reasons.push(reason)
        result.per_admin.push({ ...base, outcome: 'erro', reason })
      }
    }



    // ── 2. Auditoria de regressão (24h) ───────────────────────────────────
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

    const { count: activeNow } = await supabase
      .from('device_tokens')
      .select('id', { count: 'exact', head: true })
      .is('revoked_at', null)
    result.active_tokens = activeNow ?? 0

    const { count: activeBefore } = await supabase
      .from('device_tokens')
      .select('id', { count: 'exact', head: true })
      .is('revoked_at', null)
      .lt('created_at', since)
    result.active_tokens_24h_ago = activeBefore ?? 0

    const { count: sends24 } = await supabase
      .from('push_send_log')
      .select('id', { count: 'exact', head: true })
      .gte('sent_at', since)
    result.sends_24h = sends24 ?? 0

    const { count: ok24 } = await supabase
      .from('push_send_log')
      .select('id', { count: 'exact', head: true })
      .gte('sent_at', since)
      .eq('success', true)
    result.success_24h = ok24 ?? 0

    // Envio REAL = linha sem skip_reason (chegou ao FCM). Tudo o que tem
    // skip_reason foi cortado antes do FCM e não pode ser lido como "falha de
    // entrega" — foi isso que fez o painel gritar 0% sem nenhum envio.
    const { count: realSends24 } = await supabase
      .from('push_send_log')
      .select('id', { count: 'exact', head: true })
      .gte('sent_at', since)
      .is('skip_reason', null)
    result.real_sends_24h = realSends24 ?? 0
    result.skips_24h = Math.max(0, result.sends_24h - result.real_sends_24h)

    if (result.admins === 0) {
      result.alerts.push('Nenhum administrador do sistema cadastrado (sys_admin).')
    } else if (result.targets === 0) {
      result.alerts.push(
        `Problema de REGISTRO: ${result.no_tokens} de ${result.admins} administrador(es) sem aparelho ativo — nenhum aparelho recente disponível para o teste.`,
      )
    }
    if (result.failed > 0) {
      result.alerts.push(
        `Problema de ENTREGA: ${result.failed} envio(s) recusado(s) — ${result.reasons.slice(0, 3).join('; ')}`,
      )
    }
    if (result.real_sends_24h >= 3 && result.success_24h === 0) {
      result.alerts.push(
        `${result.real_sends_24h} envios reais ao FCM em 24h e nenhum entregue.`,
      )
    }


    if (
      result.active_tokens_24h_ago >= 4 &&
      result.active_tokens < result.active_tokens_24h_ago * 0.5
    ) {
      result.alerts.push(
        `Aparelhos ativos caíram de ${result.active_tokens_24h_ago} para ${result.active_tokens} em 24h.`,
      )
    }

    result.ok = result.alerts.length === 0

    if (!result.ok) {
      await notifyAdmin(
        supabase,
        'Push com falha detectada',
        result.alerts.join(' | '),
      )
    }

    console.log('[push-canary]', JSON.stringify(result))
    return json(result)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[push-canary] erro:', msg)
    await notifyAdmin(supabase, 'Canário de push quebrou', msg)
    return json({ ...result, ok: false, error: msg })
  }
})
