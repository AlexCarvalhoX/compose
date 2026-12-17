/**
 * Gates proativos do Lovecycle — fonte única de verdade para decidir se um
 * evento pode (ou não) ser enviado. Cada decisão também é registrada em
 * `lifecycle_dispatch_log` para auditoria.
 *
 * Ordem de avaliação (todos respeitam essa ordem para a auditoria fazer sentido):
 *   1. opt_out      — usuário desligou esse momento nas preferências
 *   2. quiet_hours  — fora da janela permitida (apenas WhatsApp/email)
 *   3. dedupe       — já existe um envio (sent) com mesmo (user_id, moment_type, period_key, channel)
 *
 * Convenções:
 *   - O resultado `allowed:false` SEMPRE inclui `gate` e `decision`.
 *   - `action:'reschedule'` significa: re-agende em vez de marcar como skipped.
 *   - O log é gravado pelo próprio gate, não pelo chamador, pra evitar drift.
 */

import {
  isWithinAllowedWindow,
  MOMENT_TO_PREFERENCE,
  type LifecyclePreferences,
  type MomentType,
} from './types.ts'

export type LifecycleChannel = 'inapp' | 'whatsapp' | 'email' | 'push' | 'orchestrated'

export type GateName = 'opt_out' | 'quiet_hours' | 'dedupe' | 'delivery' | 'matrix' | 'enrich' | 'eligibility'

export type DispatchDecision =
  | 'sent'
  | 'skipped_optout'
  | 'skipped_quiet_hours'
  | 'skipped_dedupe'
  | 'requeued_quiet_hours'
  | 'failed'
  | 'expanded'
  | 'no_template'
  | 'no_address'

export interface GateContext {
  event_id?: string | null
  user_id: string
  organization_id?: string | null
  moment_type: MomentType
  channel: LifecycleChannel
  period_key: string
}

export interface GateResult {
  allowed: boolean
  gate?: GateName
  decision?: DispatchDecision
  reason?: string
  /** quando true, o chamador deve atualizar `scheduled_for` em vez de marcar skipped */
  action?: 'reschedule'
  /** novo scheduled_for ISO string quando action='reschedule' */
  reschedule_to?: string
  /** preferências carregadas (o chamador reaproveita pra evitar 2ª query) */
  preferences?: LifecyclePreferences
}

/**
 * Grava uma linha em `lifecycle_dispatch_log`. Best-effort: nunca derruba o
 * fluxo principal se o log falhar (mas avisa no console).
 */
export async function logDispatchDecision(
  supabase: any,
  ctx: GateContext,
  payload: { gate: GateName; decision: DispatchDecision; reason?: string; metadata?: Record<string, unknown> },
): Promise<void> {
  try {
    const { error } = await supabase.from('lifecycle_dispatch_log').insert({
      event_id: ctx.event_id ?? null,
      user_id: ctx.user_id,
      organization_id: ctx.organization_id ?? null,
      moment_type: ctx.moment_type,
      channel: ctx.channel,
      period_key: ctx.period_key,
      gate: payload.gate,
      decision: payload.decision,
      reason: payload.reason ?? null,
      metadata: payload.metadata ?? {},
    })
    if (error) console.warn('[lifecycle] dispatch_log insert failed:', error.message)
  } catch (e) {
    console.warn('[lifecycle] dispatch_log threw:', e instanceof Error ? e.message : e)
  }
}

/**
 * Carrega preferências via RPC idempotente (cria a linha se faltar).
 */
export async function loadPreferences(
  supabase: any,
  userId: string,
): Promise<LifecyclePreferences | null> {
  const { data, error } = await supabase.rpc('ensure_lifecycle_preferences', { p_user_id: userId })
  if (error) {
    console.warn('[lifecycle] ensure_lifecycle_preferences failed:', error.message)
    return null
  }
  return (data as LifecyclePreferences) ?? null
}

/**
 * Gate 1 — opt-out por preferência. Avaliado no PAI (orchestrated), antes de
 * fan-out, pra não criar filhos pra um momento que o usuário desativou.
 */
export async function checkOptOutGate(
  supabase: any,
  ctx: GateContext,
  preferences?: LifecyclePreferences | null,
): Promise<GateResult> {
  const prefs = preferences ?? (await loadPreferences(supabase, ctx.user_id))
  if (!prefs) {
    await logDispatchDecision(supabase, ctx, {
      gate: 'opt_out', decision: 'failed', reason: 'prefs_load_error',
    })
    return { allowed: false, gate: 'opt_out', decision: 'failed', reason: 'prefs_load_error' }
  }
  const prefKey = MOMENT_TO_PREFERENCE[ctx.moment_type]
  if (prefKey && (prefs as any)[prefKey] === false) {
    await logDispatchDecision(supabase, ctx, {
      gate: 'opt_out', decision: 'skipped_optout',
      reason: `preference:${prefKey}=false`,
    })
    return {
      allowed: false, gate: 'opt_out', decision: 'skipped_optout',
      reason: `preference:${prefKey}=false`, preferences: prefs,
    }
  }
  return { allowed: true, preferences: prefs }
}

/**
 * Gate 2 — quiet hours. Só se aplica a WhatsApp e email (in-app é silencioso).
 * Em vez de descartar, marca `action:'reschedule'` para 30min adiante até
 * cair na janela permitida — o chamador é responsável por aplicar o update.
 */
export async function checkQuietHoursGate(
  supabase: any,
  ctx: GateContext,
  preferences?: LifecyclePreferences | null,
  now: Date = new Date(),
): Promise<GateResult> {
  if (ctx.channel === 'inapp' || ctx.channel === 'orchestrated') {
    return { allowed: true, preferences: preferences ?? undefined }
  }
  // push também respeita quiet hours — som de notificação pode incomodar de madrugada
  if (ctx.channel === 'push') {
    // silent fallback para push, seguimos mesma regra de WhatsApp/email
  }
  const prefs = preferences ?? (await loadPreferences(supabase, ctx.user_id))
  if (!prefs) {
    // sem prefs = não dá pra avaliar quiet hours; deixa passar (audit registra)
    return { allowed: true }
  }
  if (isWithinAllowedWindow(prefs, now)) {
    return { allowed: true, preferences: prefs }
  }
  const reschedule_to = new Date(now.getTime() + 30 * 60_000).toISOString()
  await logDispatchDecision(supabase, ctx, {
    gate: 'quiet_hours', decision: 'requeued_quiet_hours',
    reason: `outside_allowed_window:${prefs.quiet_hours_start}-${prefs.quiet_hours_end}`,
    metadata: { reschedule_to },
  })
  return {
    allowed: false, gate: 'quiet_hours', decision: 'requeued_quiet_hours',
    reason: 'outside_allowed_window', action: 'reschedule', reschedule_to,
    preferences: prefs,
  }
}

/**
 * Gate 3 — dedupe por (user_id, moment_type, period_key, channel).
 * A `lifecycle_events` já tem UNIQUE constraint, mas aqui detectamos ANTES
 * (pra produzir log explícito de skip) E também tratamos a corrida via
 * 23505 quando o INSERT colide.
 */
export async function checkDedupeGate(
  supabase: any,
  ctx: GateContext,
): Promise<GateResult> {
  const { data, error } = await supabase
    .from('lifecycle_events')
    .select('id, status, sent_at')
    .eq('user_id', ctx.user_id)
    .eq('moment_type', ctx.moment_type)
    .eq('period_key', ctx.period_key)
    .eq('channel', ctx.channel)
    .eq('status', 'sent')
    .maybeSingle()

  if (error) {
    // erro de leitura não bloqueia — segue o fluxo (UNIQUE pega depois)
    console.warn('[lifecycle] dedupe lookup failed:', error.message)
    return { allowed: true }
  }
  if (data) {
    await logDispatchDecision(supabase, ctx, {
      gate: 'dedupe', decision: 'skipped_dedupe',
      reason: 'already_sent_for_period',
      metadata: { existing_event_id: data.id, sent_at: data.sent_at },
    })
    return {
      allowed: false, gate: 'dedupe', decision: 'skipped_dedupe',
      reason: 'already_sent_for_period',
    }
  }
  return { allowed: true }
}

/**
 * runProactiveGates — composição na ordem certa (opt_out → quiet_hours → dedupe).
 * Usado pelo orchestrator antes de qualquer envio. Para o pai 'orchestrated',
 * só faz sentido opt_out + dedupe (quiet hours é canal-específico).
 */
export async function runProactiveGates(
  supabase: any,
  ctx: GateContext,
  opts: { skipQuietHours?: boolean; skipDedupe?: boolean; preferences?: LifecyclePreferences | null; now?: Date } = {},
): Promise<GateResult> {
  const optOut = await checkOptOutGate(supabase, ctx, opts.preferences)
  if (!optOut.allowed) return optOut

  if (!opts.skipQuietHours) {
    const qh = await checkQuietHoursGate(supabase, ctx, optOut.preferences, opts.now)
    if (!qh.allowed) return qh
  }

  if (!opts.skipDedupe) {
    const dd = await checkDedupeGate(supabase, ctx)
    if (!dd.allowed) return dd
  }

  return { allowed: true, preferences: optOut.preferences }
}
