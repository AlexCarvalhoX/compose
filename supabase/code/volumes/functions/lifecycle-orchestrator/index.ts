import { sendAppEmail } from '../_shared/appEmail.ts'
/**
 * lifecycle-orchestrator — coração proativo do Axia Lovecycle (multi-camada).
 *
 * Modos:
 *   POST /lifecycle-orchestrator?job=dispatch      → processa fila lifecycle_events
 *                                                    (expande pais 'orchestrated' em filhos
 *                                                    inapp/whatsapp/email com delays e despacha
 *                                                    cada filho cujo scheduled_for já passou)
 *   POST /lifecycle-orchestrator?job=micro_wins    → detecta + enfileira micro vitórias semanais
 *   POST /lifecycle-orchestrator?event_id=...      → reprocessa um evento específico (admin/debug)
 *
 * Idempotência:
 *   - Pais: unique (user_id, moment_type, period_key, channel='orchestrated')
 *   - Filhos: unique (user_id, moment_type, period_key, channel) com period_key herdado do pai
 *
 * Quiet hours/opt-out: validados na expansão do pai. Filhos já marcados respeitam o agendamento.
 */

import { fetchAllRows } from '../_shared/fetchAllRows.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { extractBearer, safeEqual } from '../_shared/safeEqual.ts'
import {
  type LifecyclePreferences,
  type MomentType,
} from '../_shared/lifecycle/types.ts'
import { getOrgCategories } from '../_shared/categories.ts'
import { giftEffectConfirmed } from '../_shared/lifecycle/giftConfirmation.ts'
import { aiConsentWelcomeNotice, CONSENT_NOTICE_VERSION } from '../_shared/whatsapp/consentNotice.ts'
import { markConsentAsked } from '../_shared/whatsapp/consentReply.ts'
import { renderMoment } from '../_shared/lifecycle/templates.ts'
import { humanizeTaxonomyLabel } from '../_shared/whatsapp/textPolish.ts'
import { loadUserEntries, brtDayKey, lastEntryAt, lastEntryFacts, streakDays, summarize, weekOverAverage } from '../_shared/lifecycle/activity.ts'
import { loadMemoryFacts } from '../_shared/lifecycle/memory.ts'
import { buildLifecycleMenu } from '../_shared/lifecycle/menus.ts'
import {
  LIFECYCLE_MATRIX,
  LIFECYCLE_EMAIL_TEMPLATE,
  type ChannelSpec,
} from '../_shared/lifecycle/matrix.ts'
import {
  runProactiveGates,
  checkQuietHoursGate,
  logDispatchDecision,
  loadPreferences,
  type GateContext,
} from '../_shared/lifecycle/gates.ts'
import { resolveEligibilityBucket, resolveMessageEligibility, MOMENT_CATEGORY } from '../_shared/lifecycle/eligibility.ts'
import { checkWelcomeStillNeeded } from '../_shared/lifecycle/welcomeGuard.ts'
import {
  SIGNUP_NO_ORG_SETTING_KEY,
  SIGNUP_NO_ORG_PERIOD_KEY,
  SIGNUP_NO_ORG_MIN_IDLE_MS,
  SIGNUP_NO_ORG_MAX_AGE_MS,
  isSignupNoOrgSettingEnabled,
  isSignupNoOrgEligible,
  shouldDispatchSignupNoOrgChild,
} from '../_shared/lifecycle/signupNoOrg.ts'
import { resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { classifyPushDispatchResult } from '../_shared/lifecycle/pushOutcome.ts'
import { normalizePhone } from '../_shared/phoneNormalize.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
}

// ──────────────────────────────────────────────────────────────────────────
// Evolution API helpers
// ──────────────────────────────────────────────────────────────────────────
async function getInstanceForUser(supabase: any, userId: string): Promise<{ instance: string; phone: string } | null> {
  const { data: profile } = await supabase
    .from('profiles')
    .select('phone, phone_normalized, organization_id')
    .eq('user_id', userId)
    .maybeSingle()

  // 02/10/2026 (aniversário Elcio): `profiles.phone` guarda número nacional
  // (sem 55) e o envio falhava. Destino é SEMPRE o número internacional.
  const phone = profile?.phone_normalized
    ? String(profile.phone_normalized).replace(/\D/g, '')
    : (profile?.phone ? normalizePhone(String(profile.phone), '+55') : null)
  if (!phone) return null
  // Instância vem do tráfego real (message_queue), nunca de cadastro da org.
  const instance = await resolveInstanceName(supabase, {
    phone,
    organizationId: profile.organization_id ?? null,
  })

  if (!instance) return null
  return { instance, phone }
}

async function getAuthUserForLifecycle(
  supabase: any,
  userId: string,
): Promise<{ email: string | null; email_confirmed_at?: string | null }> {
  try {
    const { data, error } = await supabase.auth.admin.getUserById(userId)
    if (!error && data?.user) {
      return {
        email: data.user.email ?? null,
        email_confirmed_at: data.user.email_confirmed_at ?? null,
      }
    }
  } catch (_) { /* ignore */ }
  return { email: null, email_confirmed_at: undefined }
}

async function getEmailForUser(supabase: any, userId: string): Promise<string | null> {
  return (await getAuthUserForLifecycle(supabase, userId)).email
}

async function sendWhatsAppText(instance: string, phone: string, text: string): Promise<boolean> {
  const url = Deno.env.get('EVOLUTION_API_URL')
  const key = Deno.env.get('EVOLUTION_API_KEY')
  if (!url || !key) {
    console.warn('Evolution API not configured — skipping send')
    return false
  }

  try {
    const baseUrl = new URL(url).origin
    const resp = await fetch(`${baseUrl}/message/sendText/${instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key },
      body: JSON.stringify({ number: phone, text, delay: 800 }),
    })
    const body = await resp.text()
    if (!resp.ok) {
      console.warn('Evolution send failed:', resp.status, body.slice(0, 200))
      return false
    }
    return true
  } catch (err) {
    console.warn('Evolution send error:', err)
    return false
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Internal edge calls
// ──────────────────────────────────────────────────────────────────────────
const FUNCTIONS_BASE = `${Deno.env.get('SUPABASE_URL')!}/functions/v1`

async function callInternalEdge(path: string, body: Record<string, any>): Promise<any | null> {
  try {
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const resp = await fetch(`${FUNCTIONS_BASE}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      console.warn(`internal edge ${path} returned ${resp.status}`)
      return null
    }
    return await resp.json()
  } catch (e) {
    console.warn(`internal edge ${path} failed:`, e instanceof Error ? e.message : e)
    return null
  }
}

const FACTUAL_MOMENTS = ['onboarding_d7_summary', 'discover_dreams_d3', 'app_invite_d3', 'reunion_30d', 'farewell_30d']
async function freshActivityFacts(supabase: any, event: any): Promise<Record<string, any> | null> {
  let since = new Date(Date.now() - 14 * 86400_000).toISOString()
  if (['reunion_30d', 'farewell_30d'].includes(event.moment_type)) {
    const { data, error } = await supabase.from('profiles').select('created_at').eq('user_id', event.user_id).maybeSingle()
    if (error || !data?.created_at) return null
    since = data.created_at
  }
  const entries = await loadUserEntries(supabase, event.user_id, since, event.organization_id)
  if (!entries) return null
  const result: any = summarize(entries)
  if (result.top_category && event.organization_id) {
    const catalog = await getOrgCategories(supabase, event.organization_id)
    result.top_category_slug = result.top_category
    result.top_category = catalog.expenseCategories.find((c) => c.slug === result.top_category)?.nome ?? null
  }
  return { ...result, period_start: brtDayKey(since), period_end: brtDayKey(Date.now()) }
}

/**
 * Aplica gift real + gera link único. Roda UMA ÚNICA VEZ no pai (orchestrated)
 * e o resultado é herdado por todos os filhos via payload.
 */
async function enrichPayloadWithGiftAndToken(
  moment: MomentType,
  userId: string,
  payload: Record<string, any>,
): Promise<void> {
  if (moment === 'wrapped_anniversary') {
    const giftDays = Number(payload.gift_days ?? 30)
    const gift = await callInternalEdge('/apply-gift', {
      user_id: userId, moment_type: moment,
      gift_type: 'free_month', gift_value: { days: giftDays },
      notes: `wrapped_anniversary ${payload.years ?? 1}y`,
    })
    payload.gift_confirmed = payload.gift_confirmed === true || giftEffectConfirmed(gift)
    if (giftEffectConfirmed(gift)) payload.gift_days = gift.applied_effects.days_added
    const year = Number(payload.year ?? new Date().getFullYear())
    const tok = await callInternalEdge('/lifecycle-token', {
      user_id: userId, purpose: 'wrapped',
      payload: { year, years: payload.years ?? 1 },
      ttl_hours: 24 * 90,
    })
    if (tok?.url) payload.gift_link = tok.url
    return
  }

  if (moment === 'farewell_30d') {
    const giftDays = Number(payload.gift_days ?? 30)
    const gift = await callInternalEdge('/apply-gift', {
      user_id: userId, moment_type: moment,
      gift_type: 'free_month', gift_value: { days: giftDays },
      notes: 'farewell_30d return window',
    })
    payload.gift_confirmed = payload.gift_confirmed === true || giftEffectConfirmed(gift)
    if (giftEffectConfirmed(gift)) payload.gift_days = gift.applied_effects.days_added
    const tok = await callInternalEdge('/lifecycle-token', {
      user_id: userId, purpose: 'farewell',
      payload: { gift_days: giftDays },
      ttl_hours: 24 * 60,
    })
    if (tok?.url) payload.gift_link = tok.url
    return
  }

  if (moment === 'reunion_30d') {
    return
  }

  if (moment === 'dream_realized') {
    await callInternalEdge('/apply-gift', {
      user_id: userId, moment_type: moment, gift_type: 'badge',
      gift_value: { badge_slug: 'sonho_realizado', label: 'Sonho Realizado' },
    })
    return
  }

  if (moment === 'debt_cleared') {
    await callInternalEdge('/apply-gift', {
      user_id: userId, moment_type: moment, gift_type: 'badge',
      gift_value: { badge_slug: 'liberdade_financeira', label: 'Liberdade Financeira' },
    })
    return
  }

  if (moment === 'streak_90d') {
    await callInternalEdge('/apply-gift', {
      user_id: userId, moment_type: moment, gift_type: 'bonus_credits',
      gift_value: { credits: 50 }, notes: '90-day streak reward',
    })
    return
  }

  if (moment === 'farewell_immediate') {
    // Despedida real: SEM gift (não é hora de tentar segurar). Só gera o
    // Wrapped final como guardado pessoal — o link fica válido por 30 dias,
    // mesma janela do soft-delete dos dados.
    const year = Number(payload.year ?? new Date().getFullYear())
    const tok = await callInternalEdge('/lifecycle-token', {
      user_id: userId, purpose: 'wrapped',
      payload: { year, final: true, months_total: payload.months_total ?? null },
      ttl_hours: 24 * 30,
    })
    if (tok?.url) payload.gift_link = tok.url
    return
  }
}

// ──────────────────────────────────────────────────────────────────────────
// RITMO: régua de hábito/resgate não vira spam
// ──────────────────────────────────────────────────────────────────────────
export const RHYTHM_MOMENTS = new Set<string>([
  'tour_d1', 'onboarding_d2_value_tip', 'discover_dreams_d3', 'onboarding_d7_summary',
  'inactivity_d3', 'inactivity_d7', 'inactivity_d14', 'bill_due_invite', 'app_invite_d3',
  'micro_win_week', 'streak_7d', 'streak_21d', 'streak_30d', 'streak_90d',
  'referral_nudge',
])
const RHYTHM_GAP_MS = 24 * 3600_000

/** Próximo dia BRT que não seja segunda/sexta, às 10h BRT (13 UTC). */
export function nextRhythmSlot(fromMs: number): string {
  let d = new Date(fromMs)
  for (let i = 0; i < 8; i++) {
    const candidate = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 13)
    const brtDow = new Date(candidate - 3 * 3600_000).getUTCDay()
    if (candidate > fromMs && brtDow !== 1 && brtDow !== 5) return new Date(candidate).toISOString()
    d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1))
  }
  return new Date(fromMs + RHYTHM_GAP_MS).toISOString()
}

async function checkRhythmPace(supabase: any, parent: any):
  Promise<{ action: 'go' } | { action: 'drop'; reason: string } | { action: 'later'; at: string; reason: string }> {
  const moment = String(parent.moment_type)
  if (!RHYTHM_MOMENTS.has(moment)) return { action: 'go' }

  // Resgate: se a pessoa voltou a lançar depois da âncora, o toque perdeu o sentido.
  if (moment.startsWith('inactivity_') && String(parent.period_key || '').startsWith('idle-')) {
    const last = await lastEntryAt(supabase, parent.user_id, parent.organization_id)
    if (last === null) return { action: 'later', at: new Date(Date.now() + 3600_000).toISOString(), reason: 'activity_read_failed' }
    if (last && last.slice(0, 10) !== String(parent.period_key).slice(5)) return { action: 'drop', reason: 'user_returned' }
  }

  const nowMs = Date.now()
  const brtDow = new Date(nowMs - 3 * 3600_000).getUTCDay()
  if (brtDow === 1 || brtDow === 5) return { action: 'later', at: nextRhythmSlot(nowMs), reason: 'weekly_report_day' }

  const { data: reservation, error } = await supabase.rpc('reserve_lifecycle_attention', { p_event_id: parent.id })
  if (error || !reservation) return { action: 'later', at: new Date(nowMs + 3600_000).toISOString(), reason: 'pace_read_failed' }
  if (!reservation.allowed) return { action: 'later', at: nextRhythmSlot(Math.max(new Date(reservation.retry_at || nowMs + 3600_000).getTime(), nowMs)), reason: reservation.reason || 'daily_cap' }
  return { action: 'go' }
}

// ──────────────────────────────────────────────────────────────────────────
// EXPAND: pai 'orchestrated' → filhos por canal
// ──────────────────────────────────────────────────────────────────────────
async function expandOrchestratedEvent(supabase: any, parent: any): Promise<{ status: string; reason?: string; children: number }> {
  const moment = parent.moment_type as MomentType
  const userId = parent.user_id as string

  const ctx: GateContext = {
    event_id: parent.id,
    user_id: userId,
    organization_id: parent.organization_id,
    moment_type: moment,
    channel: 'orchestrated',
    period_key: parent.period_key,
  }

  // 1. gates pré-fan-out: só opt-out + dedupe (quiet hours é canal-específico,
  //    decidido no dispatch de cada filho). Se já houve um pai 'sent' pro
  //    mesmo period_key, o dedupe pega aqui.
  const gate = await runProactiveGates(supabase, ctx, { skipQuietHours: true })
  if (!gate.allowed) {
    return { status: gate.decision ?? 'failed', reason: gate.reason, children: 0 }
  }

  // 1b. ritmo: no máximo um toque da régua por pessoa a cada 24h, nunca no
  //     dia do informe (segunda/sexta BRT), e resgate some se a pessoa voltou.
  const pace = await checkRhythmPace(supabase, parent)
  if (pace.action === 'drop') {
    await supabase.from('lifecycle_events')
      .update({ status: 'skipped_dedupe', payload: { ...(parent.payload || {}), _reason: pace.reason } })
      .eq('id', parent.id)
    return { status: 'skipped_dedupe', reason: pace.reason, children: 0 }
  }
  if (pace.action === 'later') {
    await supabase.from('lifecycle_events').update({ scheduled_for: pace.at }).eq('id', parent.id)
    return { status: 'queued', reason: pace.reason, children: 0 }
  }

  // 2. matriz de canais
  const specs = LIFECYCLE_MATRIX[moment] || []
  if (specs.length === 0) {
    await logDispatchDecision(supabase, ctx, {
      gate: 'matrix', decision: 'no_template', reason: 'no_matrix_for_moment',
    })
    return { status: 'skipped_dedupe', reason: 'no_matrix_for_moment', children: 0 }
  }

  // 3. enriquece payload UMA vez (gift + token)
  const enrichedPayload: Record<string, any> = { ...(parent.payload || {}) }
  await enrichPayloadWithGiftAndToken(moment, userId, enrichedPayload)
  if (FACTUAL_MOMENTS.includes(moment)) {
    const fresh = await freshActivityFacts(supabase, parent)
    if (!fresh) {
      await supabase.from('lifecycle_events').update({ scheduled_for: new Date(Date.now() + 3600_000).toISOString() }).eq('id', parent.id)
      return { status: 'queued', reason: 'facts_read_failed', children: 0 }
    }
    Object.assign(enrichedPayload, fresh)
  }

  // Nome em todo toque, inclusive eventos enfileirados antes desta correção.
  if (!enrichedPayload.first_name) {
    const fn = await loadFirstName(supabase, userId)
    if (fn) enrichedPayload.first_name = fn
  }

  // Parent and every child commit together: failure leaves the accepted task queued.
  const { data: created, error: expandError } = await supabase.rpc('expand_lifecycle_channels', {
    p_event_id: parent.id, p_payload: enrichedPayload,
    p_channels: specs.map((s) => ({ channel: s.channel, delay_minutes: s.delay_minutes })),
  })
  if (expandError) {
    console.warn('[lifecycle] atomic expansion failed:', expandError.message)
    await supabase.from('lifecycle_events').update({ scheduled_for: new Date(Date.now() + 60_000).toISOString() }).eq('id', parent.id).eq('status', 'queued')
    return { status: 'queued', reason: 'expand_failed', children: 0 }
  }

  await logDispatchDecision(supabase, ctx, {
    gate: 'delivery', decision: 'expanded',
    metadata: { children_created: created, specs: specs.length },
  })

  return { status: 'sent', children: created }
}

/** Retorno interno: outra passada já tomou posse do filho. Nunca vira status no banco. */
const ALREADY_CLAIMED = '__already_claimed__'

// ──────────────────────────────────────────────────────────────────────────
// DISPATCH: processa um filho (channel-specific)
// ──────────────────────────────────────────────────────────────────────────
function firstNameOf(fullName: unknown): string | null {
  return String(fullName ?? '').trim().split(/\s+/)[0] || null
}

/** Mensagens que convidam a mandar gasto pelo WhatsApp (precisam da decisão de IA). */
const WRITE_INVITE_MOMENTS = new Set<string>([
  'welcome_d0', 'tour_d1', 'onboarding_d2_value_tip', 'bill_due_invite',
  'inactivity_d3', 'inactivity_d7', 'inactivity_d14',
])

async function loadFirstName(supabase: any, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null
  const { data } = await supabase.from('profiles').select('full_name').eq('user_id', userId).maybeSingle()
  return firstNameOf(data?.full_name)
}

async function dispatchChildEventCore(supabase: any, event: any): Promise<{ status: string; reason?: string }> {
  const moment = event.moment_type as MomentType
  const userId = event.user_id as string
  const channel = event.channel as 'inapp' | 'whatsapp' | 'email' | 'push'

  const ctx: GateContext = {
    event_id: event.id,
    user_id: userId,
    organization_id: event.organization_id,
    moment_type: moment,
    channel,
    period_key: event.period_key,
  }

  // ─── Posse atômica do filho ───
  // 28/09/2026 (welcome_d0 de Daniel saiu 2x por WhatsApp e 2x por push com o
  // MESMO event_id): duas passadas do dispatch leram o mesmo filho 'queued'.
  // Só quem move o `scheduled_for` lido é dono do envio; o outro sai sem tocar
  // em nada. Travado >10 min (queda no meio) volta a ser elegível sozinho.
  if (event.status === 'queued' && event.scheduled_for) {
    const { data: claimed } = await supabase
      .from('lifecycle_events')
      .update({ scheduled_for: new Date(Date.now() + 10 * 60_000).toISOString() })
      .eq('id', event.id)
      .eq('status', 'queued')
      .eq('scheduled_for', event.scheduled_for)
      .select('id')
    if (!claimed || claimed.length === 0) {
      return { status: ALREADY_CLAIMED }
    }
  }

  // ─── Gate: quiet hours (apenas WA/email — in-app é silencioso/visual) ───
  const qh = await checkQuietHoursGate(supabase, ctx)
  if (!qh.allowed && qh.action === 'reschedule') {
    await supabase
      .from('lifecycle_events')
      .update({ scheduled_for: qh.reschedule_to })
      .eq('id', event.id)
    return { status: 'queued', reason: 'quiet_hours_reschedule' }
  }

  // ─── Gate: elegibilidade por categoria (plano ativo vs inativo/sem plano) ───
  if (channel !== 'inapp' && event.organization_id) {
    const category = MOMENT_CATEGORY[moment]
    if (category) {
      const elig = await resolveMessageEligibility({
        supabase,
        organizationId: event.organization_id,
        category,
      })
      if (!elig.eligible) {
        await logDispatchDecision(supabase, ctx, {
          gate: 'eligibility',
          decision: 'skipped_optout',
          reason: `not_eligible_${elig.reason}`,
          metadata: { category, plan_status: elig.planStatus },
        })
        return { status: 'skipped_optout', reason: `not_eligible_${elig.reason}` }
      }
    }
  }

  // Gate: push opt-out por categoria
  if (channel === 'push') {
    const prefs = await loadPreferences(supabase, userId)
    const category = MOMENT_TO_PUSH_CATEGORY[moment]
    const prefKey = category ? `push_${category}` : undefined
    if (prefKey && prefs && (prefs as any)[prefKey] === false) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'opt_out', decision: 'skipped_optout',
        reason: `preference:${prefKey}=false`,
      })
      return { status: 'skipped_optout', reason: `preference:${prefKey}=false` }
    }
  }

  // sibling-success dedupe (pra canais que pediram)
  const specs = LIFECYCLE_MATRIX[moment] || []
  const mySpec = specs.find((s) => s.channel === channel)
  if (mySpec?.respect_sibling_success && event.parent_event_id) {
    const { data: siblings } = await supabase
      .from('lifecycle_events')
      .select('channel, status, sent_at')
      .eq('parent_event_id', event.parent_event_id)
      .neq('id', event.id)
      .eq('status', 'sent')
    if (siblings && siblings.length > 0) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'dedupe', decision: 'skipped_dedupe',
        reason: 'sibling_already_delivered',
        metadata: { sibling_channels: siblings.map((s: any) => s.channel) },
      })
      return { status: 'skipped_dedupe', reason: 'sibling_already_delivered' }
    }
  }

  if (FACTUAL_MOMENTS.includes(moment)) {
    const fresh = await freshActivityFacts(supabase, event)
    if (!fresh) {
      await supabase.from('lifecycle_events').update({ scheduled_for: new Date(Date.now() + 3600_000).toISOString() }).eq('id', event.id)
      return { status: 'queued', reason: 'facts_read_failed' }
    }
    event = { ...event, payload: { ...(event.payload || {}), ...fresh } }
  }

  // ─── INAPP: realtime já entregou via pai. Marca sent pra auditoria. ───
  if (channel === 'inapp') {
    await logDispatchDecision(supabase, ctx, {
      gate: 'delivery', decision: 'sent', reason: 'inapp_via_realtime',
    })
    return { status: 'sent', reason: 'inapp_via_realtime' }
  }

  // 29/09/2026 (Daniel) + 24/11/2026 (Muriele): boas-vindas nunca sai (nem por
  // WhatsApp nem por push) para quem já conversou (qualquer variante de 9º
  // dígito) ou já tem lançamento registrado. Erro de leitura suprime (I.26).
  if (moment === 'welcome_d0') {
    const guard = await checkWelcomeStillNeeded(supabase, { userId })
    if (guard.skip) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'dedupe', decision: 'skipped_dedupe', reason: guard.reason,
      })
      return { status: 'skipped_dedupe', reason: guard.reason }
    }
  }

  // signup_no_org: revalida ao vivo antes de disparar (se a pessoa acabou de
  // escolher o espaço ou foi bloqueada, cancela em silêncio).
  let signupNoOrgFirstName: string | null = null
  if (moment === 'signup_no_org') {
    const { data: liveProfile } = await supabase
      .from('profiles')
      .select('organization_id, phone_verified_at, full_name, phone, phone_normalized')
      .eq('user_id', userId)
      .maybeSingle()
    const livePhone = liveProfile?.phone_normalized || liveProfile?.phone || null
    let isBlocked = false
    if (livePhone) {
      const { data: blocked } = await supabase.rpc('is_identifier_blocked', {
        _email: null,
        _phone: String(livePhone),
      })
      isBlocked = Boolean(blocked)
    }
    const check = shouldDispatchSignupNoOrgChild(
      liveProfile ? { ...liveProfile, is_blocked: isBlocked } : null,
      channel,
    )
    if (!check.allowed) {
      const decision = check.reason === 'identifier_blocked' ? 'skipped_optout' : 'skipped_dedupe'
      await logDispatchDecision(supabase, ctx, {
        gate: check.reason === 'identifier_blocked' ? 'opt_out' : 'dedupe',
        decision,
        reason: check.reason,
      })
      return { status: decision, reason: check.reason }
    }
    if (liveProfile?.full_name) {
      signupNoOrgFirstName = String(liveProfile.full_name).trim().split(/\s+/)[0] || null
    }
  }

  if (RHYTHM_MOMENTS.has(moment)) {
    const { data: reservation, error } = await supabase.rpc('reserve_lifecycle_attention', { p_event_id: event.id })
    if (error || !reservation?.allowed) {
      const retry = reservation?.retry_at ? new Date(reservation.retry_at).getTime() : Date.now() + 3600_000
      await supabase.from('lifecycle_events').update({ scheduled_for: nextRhythmSlot(retry) }).eq('id', event.id)
      return { status: 'queued', reason: error ? 'pace_read_failed' : 'daily_cap' }
    }
  }

  // ─── WHATSAPP ───
  if (channel === 'whatsapp') {
    const facts = await loadMemoryFacts(supabase, userId)
    let renderPayload: Record<string, any> = { ...(event.payload || {}) }
    if (moment === 'signup_no_org' && !renderPayload.first_name && signupNoOrgFirstName) {
      renderPayload = { ...renderPayload, first_name: signupNoOrgFirstName }
    }
    if (!renderPayload.first_name) {
      const fn = await loadFirstName(supabase, userId)
      if (fn) renderPayload = { ...renderPayload, first_name: fn }
    }
    if (moment === 'reunion_30d' && event.organization_id) {
      const { data: liveOrg } = await supabase
        .from('organizations')
        .select('type, plan_status, plan_key_before_suspension, trial_expires_at, expired_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until')
        .eq('id', event.organization_id)
        .maybeSingle()
      if (liveOrg) {
        renderPayload = {
          ...renderPayload,
          access_bucket: resolveEligibilityBucket(liveOrg),
          org_type: liveOrg.type ?? renderPayload.org_type ?? null,
          plan_key_before_suspension: liveOrg.plan_key_before_suspension ?? renderPayload.plan_key_before_suspension ?? null,
        }
      }
    }
    if ((moment === 'reunion_30d' || moment === 'expired_trial_winback') && !renderPayload.referral_code) {
      const { data: liveProfile } = await supabase
        .from('profiles')
        .select('referral_code')
        .eq('user_id', userId)
        .maybeSingle()
      if (liveProfile?.referral_code) {
        renderPayload = {
          ...renderPayload,
          referral_code: liveProfile.referral_code,
        }
      }
    }
    const rendered = renderMoment(moment, renderPayload, facts)
    if (!rendered) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'matrix', decision: 'no_template', reason: 'no_template_for_moment',
      })
      return { status: 'skipped_dedupe', reason: 'no_template_for_moment' }
    }

    // Quem ainda não decidiu sobre a IA não é convidado a escrever (caso
    // Rental, 14/12/2026): as boas-vindas pedem o "sim" ali mesmo e as demais
    // mensagens que convidam a mandar gasto esperam a decisão.
    let consentAskVersion: string | null = null
    if (WRITE_INVITE_MOMENTS.has(moment)) {
      const { data: consentProfile, error: consentErr } = await supabase
        .from('profiles').select('ai_consent_at, ai_consent_declined_at, phone_verified_at').eq('user_id', userId).maybeSingle()
      const undecided = !consentErr && !!consentProfile && !consentProfile.ai_consent_at && !consentProfile.ai_consent_declined_at
      // "Responda *1*" só para número confirmado: o banco recusa o aceite dos demais.
      if (undecided && moment === 'welcome_d0' && consentProfile.phone_verified_at) {
        rendered.whatsapp_text = aiConsentWelcomeNotice(renderPayload.first_name)
        consentAskVersion = CONSENT_NOTICE_VERSION.welcome
      } else if (undecided) {
        await logDispatchDecision(supabase, ctx, { gate: 'matrix', decision: 'skipped_dedupe', reason: 'ai_consent_pending' })
        return { status: 'skipped_dedupe', reason: 'ai_consent_pending' }
      }
    }

    const target = await getInstanceForUser(supabase, userId)
    if (!target) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'delivery', decision: 'no_address', reason: 'whatsapp_unavailable',
      })
      // Best-effort (não derruba o disparo), mas não mente: nada foi enviado.
      return { status: 'skipped_dedupe', reason: 'whatsapp_unavailable' }
    }

    // Onda de reengajamento de teste encerrado entrega via fila oficial `whatsapp_pending_deliveries`
    // (campainha acorda `redeliver-whatsapp` com health-check e backoff automático).
    if (moment === 'expired_trial_winback') {
      const nowIso = new Date().toISOString()
      const expiresAt = new Date(Date.now() + 2 * 3600_000).toISOString()
      const { error: queueErr } = await supabase.from('whatsapp_pending_deliveries').insert({
        phone: target.phone,
        organization_id: event.organization_id ?? null,
        instance: target.instance,
        content: rendered.whatsapp_text,
        media_type: 'text',
        source: 'lifecycle_expired_trial_winback',
        status: 'pending',
        next_retry_at: nowIso,
        expires_at: expiresAt,
        metadata: {
          lifecycle_event_id: event.id,
          moment_type: moment,
          queue: renderPayload.winback_queue ?? null,
        },
      })
      if (queueErr) {
        console.warn('[lifecycle] enqueue whatsapp_pending_deliveries failed:', queueErr.message)
        await logDispatchDecision(supabase, ctx, {
          gate: 'delivery', decision: 'failed', reason: 'whatsapp_queue_insert_failed',
        })
        return { status: 'failed', reason: 'whatsapp_queue_insert_failed' }
      }
      await logDispatchDecision(supabase, ctx, { gate: 'delivery', decision: 'sent', reason: 'enqueued_pending_deliveries' })
      return { status: 'sent' }
    }

    const ok = await sendWhatsAppText(target.instance, target.phone, rendered.whatsapp_text)
    if (!ok) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'delivery', decision: 'failed', reason: 'whatsapp_send_failed',
      })
      return { status: 'failed', reason: 'whatsapp_send_failed' }
    }
    if (consentAskVersion) await markConsentAsked(supabase, userId, consentAskVersion)

    // Mensagem 2 em sequência (ex.: convite pronto para encaminhar em referral_nudge)
    if (rendered.whatsapp_followup_text) {
      await new Promise((r) => setTimeout(r, 2500))
      const ok2 = await sendWhatsAppText(target.instance, target.phone, rendered.whatsapp_followup_text)
      if (!ok2) {
        console.warn('[lifecycle] followup whatsapp message failed for', moment, event.id)
        // Persiste na fila oficial de reentrega para o link encaminhável nunca se perder.
        const retryAt = new Date(Date.now() + 10_000).toISOString()
        const expiresAt = new Date(Date.now() + 2 * 3600_000).toISOString()
        await supabase.from('whatsapp_pending_deliveries').insert({
          phone: target.phone,
          organization_id: event.organization_id ?? null,
          instance: target.instance,
          content: rendered.whatsapp_followup_text,
          media_type: 'text',
          source: `lifecycle_${moment}_followup`,
          status: 'pending',
          next_retry_at: retryAt,
          expires_at: expiresAt,
          metadata: { lifecycle_event_id: event.id, moment_type: moment, followup: true },
        }).then(({ error: qErr }: any) => {
          if (qErr) console.warn('[lifecycle] followup pending_deliveries insert failed:', qErr.message)
        })
      }
    }

    // last_menu pra interpretar respostas "1/2/3"
    if (event.organization_id) {
      try {
        const menu = buildLifecycleMenu(moment, event.payload || {}, facts)
        if (menu.length > 0) {
          const { data: existing } = await supabase
            .from('whatsapp_conversation_state')
            .select('menu_payload')
            .eq('phone', target.phone)
            .maybeSingle()
          const payload = (existing?.menu_payload && typeof existing.menu_payload === 'object')
            ? existing.menu_payload : {}
          const expires_at = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
          await supabase
            .from('whatsapp_conversation_state')
            .upsert({
              phone: target.phone,
              organization_id: event.organization_id,
              expires_at,
              menu_payload: {
                ...payload,
                last_menu: {
                  source: `lifecycle_${moment}`,
                  options: menu,
                  created_at: new Date().toISOString(),
                },
              },
            }, { onConflict: 'phone' })
        }
      } catch (e) {
        console.warn('lifecycle recordLastMenu failed (non-fatal):', e instanceof Error ? e.message : e)
      }
    }
    await logDispatchDecision(supabase, ctx, { gate: 'delivery', decision: 'sent' })
    return { status: 'sent' }
  }

  // ─── EMAIL ───
  if (channel === 'email') {
    const templateName = LIFECYCLE_EMAIL_TEMPLATE[moment]
    if (!templateName) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'matrix', decision: 'no_template', reason: 'no_email_template_for_moment',
      })
      return { status: 'skipped_dedupe', reason: 'no_email_template_for_moment' }
    }

    const recipientEmail = await getEmailForUser(supabase, userId)
    if (!recipientEmail) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'delivery', decision: 'no_address', reason: 'no_email_address',
      })
      return { status: 'skipped_dedupe', reason: 'no_email_address' } // best-effort
    }

    // mapeia payload do orchestrator → templateData camelCase
    const p = event.payload || {}
    const facts = await loadMemoryFacts(supabase, userId)
    const factVal = (k: string): string | undefined => {
      const f = (facts as any)?.[k]?.fact_value
      return f ? String(f) : undefined
    }
    const templateData: Record<string, any> = {
      firstName: p.first_name || factVal('first_name'),
      years: p.years,
      giftDays: p.gift_days,
      giftConfirmed: p.gift_confirmed === true,
      giftLink: p.gift_link,
      activeDream: factVal('active_dream'),
      goalTitle: p.goal_title,
      targetAmount: p.target_amount,
      monthsTaken: p.months_taken,
      dreamsRealizedCount: factVal('dreams_realized_count') ? Number(factVal('dreams_realized_count')) : undefined,
      seriesLabel: p.series_label,
      totalPaid: p.total_paid,
      parcelasCount: p.parcelas_count,
      monthlyRelief: p.monthly_relief,
      streakDays: p.streak_days,
      expiresOn: p.expires_on,
      monthsTotal: p.months_total,
      dreamsCount: p.dreams_realized_count ?? (factVal('dreams_realized_count') ? Number(factVal('dreams_realized_count')) : undefined),
      // Fatos da jornada: o e-mail espelha exatamente o que o WhatsApp diz.
      entriesCount: p.entries_count,
      topCategory: p.top_category ? humanizeTaxonomyLabel(p.top_category) : undefined,
    }

    const emailResult = await sendAppEmail({
      templateName,
      recipientEmail,
      idempotencyKey: `lifecycle:${event.id}`,
      templateData,
    })
    if ('reason' in emailResult && emailResult.reason === 'recipient_suppressed') return { status: 'skipped_optout', reason: 'recipient_suppressed' }
    const result = emailResult.sent
    if (!result) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'delivery', decision: 'failed', reason: 'email_dispatch_failed',
      })
      return { status: 'failed', reason: 'email_dispatch_failed' }
    }
    await logDispatchDecision(supabase, ctx, { gate: 'delivery', decision: 'sent' })
    return { status: 'sent' }
  }

  // ─── PUSH ───
  if (channel === 'push') {
    const rendered = renderMoment(moment, event.payload || {}, await loadMemoryFacts(supabase, userId))
    if (!rendered?.inapp_payload) {
      await logDispatchDecision(supabase, ctx, {
        gate: 'matrix', decision: 'no_template', reason: 'no_push_template_for_moment',
      })
      return { status: 'skipped_dedupe', reason: 'no_push_template_for_moment' }
    }

    const pushCategory = MOMENT_TO_PUSH_CATEGORY[moment] || 'lifecycle'
    const route = rendered.inapp_payload.primary_cta?.route || '/'
    const pushRes = await callInternalEdge('/send-push', {
      user_id: userId,
      title: rendered.inapp_payload.title,
      body: rendered.inapp_payload.subtitle,
      category: pushCategory,
      dedup_key: `lifecycle:${event.id}`,
      data: { route },
    })
    const outcome = classifyPushDispatchResult(pushRes)
    await logDispatchDecision(supabase, ctx, {
      gate: outcome.gate,
      decision: outcome.decision,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    })
    return outcome.reason
      ? { status: outcome.status, reason: outcome.reason }
      : { status: outcome.status }
  }

  await logDispatchDecision(supabase, ctx, {
    gate: 'delivery', decision: 'failed', reason: `unknown_channel:${channel}`,
  })
  return { status: 'failed', reason: `unknown_channel:${channel}` }
}

async function dispatchChildEvent(supabase: any, event: any): Promise<{ status: string; reason?: string }> {
  const result = await dispatchChildEventCore(supabase, event)
  if (result.status === ALREADY_CLAIMED || result.status === 'queued') return result
  if (result.status === 'failed') {
    const attempts = Number(event.payload?._delivery_attempts || 0) + 1
    if (attempts < 5) {
      const delay = Math.min(2 ** attempts * 30_000, 3600_000)
      const { error } = await supabase.from('lifecycle_events').update({
        scheduled_for: new Date(Date.now() + delay).toISOString(),
        payload: { ...(event.payload || {}), _delivery_attempts: attempts }, error: result.reason || 'delivery_failed',
      }).eq('id', event.id).eq('status', 'queued')
      if (error) console.warn('[lifecycle] retry reschedule failed:', error.message)
      return { status: 'queued', reason: 'delivery_retry' }
    }
    const { error } = await supabase.from('admin_notifications').insert({
      event_type: 'lifecycle_delivery_failed', title: 'Mensagem da Axia não entregue',
      body: 'Uma mensagem chegou ao limite de tentativas e continua registrada para revisão.',
      route: '/admin/whatsapp', priority: 'high', payload: { lifecycle_event_id: event.id, moment_type: event.moment_type, channel: event.channel },
    })
    if (error) console.warn('[lifecycle] delivery alert failed:', error.message)
  }
  const { error: statusError } = await supabase.from('lifecycle_events').update({
    status: result.status, sent_at: result.status === 'sent' ? new Date(Date.now()).toISOString() : null,
    ...(result.reason ? { error: result.reason } : {}),
  }).eq('id', event.id).eq('status', 'queued')
  if (statusError) console.warn('[lifecycle] delivery status failed:', statusError.message)
  if (event.channel !== 'inapp' && RHYTHM_MOMENTS.has(event.moment_type)) {
    const { error } = await supabase.rpc('finish_lifecycle_attention', { p_event_id: event.id, p_delivered: result.status === 'sent' })
    if (error) console.warn('[lifecycle] attention finalize failed:', error.message)
  }
  return result
}

export const MOMENT_TO_PUSH_CATEGORY: Record<MomentType, 'lifecycle' | 'billing' | 'ai_credits' | 'reminder'> = {
  wrapped_anniversary: 'lifecycle',
  dream_realized: 'lifecycle',
  debt_cleared: 'lifecycle',
  user_birthday: 'lifecycle',
  reunion_30d: 'lifecycle',
  farewell_30d: 'lifecycle',
  farewell_immediate: 'lifecycle',
  micro_win_week: 'lifecycle',
  streak_7d: 'lifecycle',
  streak_21d: 'lifecycle',
  streak_30d: 'lifecycle',
  streak_90d: 'lifecycle',
  welcome_d0: 'lifecycle',
  tour_d1: 'lifecycle',
  discover_dreams_d3: 'lifecycle',
  onboarding_d2_value_tip: 'lifecycle',
  onboarding_d7_summary: 'lifecycle',
  inactivity_d3: 'lifecycle',
  bill_due_invite: 'lifecycle',
  app_invite_d3: 'lifecycle',
  inactivity_d7: 'lifecycle',
  inactivity_d14: 'lifecycle',
  signup_no_org: 'lifecycle',
  checkout_abandoned_6h: 'billing',
  checkout_abandoned_24h: 'billing',
  checkout_abandoned_72h: 'billing',
  trial_expired_d1: 'billing',
  trial_expired_d3: 'billing',
  trial_expired_d7: 'billing',
  trial_ending_d2: 'billing',
  trial_ending_d0: 'billing',
  access_ended_explained: 'billing',
  expired_trial_winback: 'billing',
  referral_nudge: 'lifecycle',
  referral_signed_up: 'lifecycle',
  referral_converted: 'lifecycle',
  feature_discovery: 'lifecycle',
}

// ──────────────────────────────────────────────────────────────────────────
// JOB: dispatch (combina expand + dispatch numa única passada)
// ──────────────────────────────────────────────────────────────────────────
async function jobDispatch(supabase: any): Promise<Record<string, number>> {
  const stats: Record<string, number> = { fetched: 0, expanded: 0, sent: 0, skipped: 0, failed: 0, requeued: 0 }
  const nowIso = new Date().toISOString()

  const { data: events, error } = await supabase
    .from('lifecycle_events')
    .select('*')
    .eq('status', 'queued')
    .lte('scheduled_for', nowIso)
    .order('scheduled_for', { ascending: true })
    .limit(100)

  if (error) {
    console.error('jobDispatch fetch failed:', error.message)
    return { ...stats, error: 1 }
  }
  stats.fetched = events?.length || 0

  for (const event of (events || [])) {
    let result: { status: string; reason?: string }

    if (event.channel === 'orchestrated') {
      const r = await expandOrchestratedEvent(supabase, event)
      result = { status: r.status, reason: r.reason }
      if (r.status === 'sent') stats.expanded++
    } else {
      result = await dispatchChildEvent(supabase, event)
    }

    // Outra passada já é dona deste filho — não sobrescreve o status dela.
    if (result.status === ALREADY_CLAIMED) {
      stats.skipped++
      continue
    }

    // 'queued' como retorno = re-agendamento (quiet hours), já atualizou scheduled_for
    if (result.status === 'queued') {
      stats.requeued++
      continue
    }

    const updates: Record<string, any> = {
      status: result.status,
      sent_at: result.status === 'sent' ? new Date().toISOString() : null,
    }
    if (result.reason) {
      updates.payload = { ...(event.payload || {}), _reason: result.reason }
    }

    // expand já marcou pai como sent — evita update redundante
    if (event.channel !== 'orchestrated') {
      await supabase.from('lifecycle_events').update(updates).eq('id', event.id)
    }

    if (result.status === 'sent') {
      stats.sent++
      // PR-3: telemetria de recuperação de ativação — dispara evento
      // funnel_events server-side sempre que um toque de ativação sai com
      // sucesso. O par (activation_recovered) vem do cliente na primeira
      // transação após o toque.
      const ACTIVATION_MOMENTS = new Set<string>([
        'tour_d1', 'discover_dreams_d3', 'onboarding_d2_value_tip', 'onboarding_d7_summary', 'inactivity_d3', 'inactivity_d7', 'inactivity_d14', 'signup_no_org', 'bill_due_invite', 'app_invite_d3',
      ])
      if (event.user_id && ACTIVATION_MOMENTS.has(event.moment_type)) {
        try {
          await supabase.from('funnel_events').insert({
            user_id: event.user_id,
            organization_id: event.organization_id ?? null,
            event_type: 'activation_touch_delivered',
            metadata: {
              moment_type: event.moment_type,
              channel: event.channel,
              lifecycle_event_id: event.id,
            },
          })
        } catch (e) {
          console.warn('activation_touch_delivered emit failed:', e instanceof Error ? e.message : e)
        }
      }
    }
    else if (result.status.startsWith('skipped')) stats.skipped++
    else stats.failed++
  }

  return stats
}

// ──────────────────────────────────────────────────────────────────────────
// JOB: micro_wins (inalterado — gera pais 'orchestrated' que serão expandidos)
// ──────────────────────────────────────────────────────────────────────────
async function jobMicroWins(supabase: any): Promise<Record<string, number>> {
  const stats = { users_scanned: 0, micro_win_enqueued: 0, streak_enqueued: 0 }

  const cutoff14 = new Date(Date.now() - 14 * 86400_000).toISOString()
  const [{ data: profiles, error: profErr }, { data: optedOutRows }] = await Promise.all([
    fetchAllRows<any>(() => supabase
      .from('profiles')
      .select('user_id, organization_id, last_active_at')
      .not('organization_id', 'is', null)
      .gte('last_active_at', cutoff14)
      .order('user_id')),
    fetchAllRows<any>(() => supabase
      .from('lifecycle_preferences')
      .select('user_id')
      .eq('enable_micro_wins', false)
      .order('user_id')),
  ])
  if (profErr || !profiles?.length) return stats

  const optedOut = new Set((optedOutRows || []).map((r: any) => r.user_id))
  const activeUsers = profiles.filter((p: any) => p.organization_id && !optedOut.has(p.user_id))

  const now = new Date()
  const yearStart = new Date(now.getFullYear(), 0, 1)
  const weekNum = Math.ceil(((now.getTime() - yearStart.getTime()) / 86400_000 + yearStart.getDay() + 1) / 7)
  const periodKey = `${now.getFullYear()}-W${String(weekNum).padStart(2, '0')}`

  for (const profile of activeUsers) {
    stats.users_scanned++
    const userId = profile.user_id
    const orgId = profile.organization_id

    // Atividade das três origens (transactions + contas_pagar + contas_receber).
    // Erro de leitura = pula o usuário (nunca vira "zero lançamentos").
    const entries = await loadUserEntries(supabase, userId, new Date(Date.now() - 100 * 86400_000).toISOString(), orgId)
    if (!entries) continue

    // ── Streak (dia de Brasília) ──
    const streak = streakDays(entries)
    const milestones: Array<[number, MomentType]> = [
      [90, 'streak_90d'], [30, 'streak_30d'], [21, 'streak_21d'], [7, 'streak_7d'],
    ]
    for (const [target, moment] of milestones) {
      if (streak >= target) {
        const { error: insErr } = await supabase
          .from('lifecycle_events')
          .insert({
            user_id: userId, organization_id: orgId, moment_type: moment,
            period_key: `${now.getFullYear()}-${String(target).padStart(3, '0')}`,
            channel: 'orchestrated', status: 'queued',
            payload: { streak_days: streak },
          })
        if (!insErr) stats.streak_enqueued++
        break
      }
    }

    // ── Micro win ──
    // Com orçamento: cada categoria contra o próprio limite.
    // Sem orçamento: semana atual contra a média das 4 anteriores da pessoa.
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10)
    const { data: budgets, error: budErr } = await supabase
      .from('budgets')
      .select('category, monthly_limit')
      .eq('organization_id', orgId)
      .eq('month_year', monthStart)
    if (budErr) continue

    let winPayload: Record<string, unknown> | null = null
    if (budgets?.length) {
      const weekAgo = Date.now() - 7 * 86400_000
      const week = entries.filter((e) => e.kind === 'expense' && new Date(e.created_at).getTime() >= weekAgo)
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
      const weekRatio = 7 / daysInMonth
      let best: { category: string; spent: number; savings: number } | null = null
      for (const budget of budgets) {
        const spent = week.filter((e) => e.category === budget.category).reduce((s, e) => s + e.amount, 0)
        if (spent <= 0) continue // sem gasto na categoria não é vitória, é ausência
        const weekLimit = Number(budget.monthly_limit) * weekRatio
        const savings = weekLimit - spent
        if (savings >= weekLimit * 0.1 && savings > 0 && (!best || savings > best.savings)) {
          best = { category: budget.category, spent, savings }
        }
      }
      if (best) winPayload = { mode: 'budget', category: best.category, spent: best.spent, savings_brl: best.savings }
    } else {
      const w = weekOverAverage(entries)
      if (w) winPayload = { mode: 'average', spent: w.spent, average: w.average, savings_brl: w.savings }
    }

    if (winPayload) {
      const { error: insErr } = await supabase
        .from('lifecycle_events')
        .insert({
          user_id: userId, organization_id: orgId, moment_type: 'micro_win_week',
          period_key: periodKey, channel: 'orchestrated', status: 'queued',
          payload: winPayload,
        })
      if (!insErr) stats.micro_win_enqueued++
    }
  }

  return stats
}

// ──────────────────────────────────────────────────────────────────────────
// JOB: onboarding (régua de boas-vindas e ativação — primeiros 14 dias)
//
// Roda a cada hora pelo mesmo cron de `dispatch`. Detecta usuários que se
// encaixam em 1 dos 5 momentos cron-driven e enfileira o pai 'orchestrated'
// (idempotência via UNIQUE em user_id+moment_type+period_key+channel).
//
// O welcome_d0 NÃO entra aqui — vai pelo endpoint event=signup pra disparar
// imediatamente após o cadastro. A antiga first_register_celebration foi
// aposentada: confirmação de dinheiro pertence ao recibo do turno que gravou,
// nunca a uma varredura posterior de lançamentos.
// ──────────────────────────────────────────────────────────────────────────
async function jobOnboarding(supabase: any): Promise<Record<string, number>> {
  const stats = {
    candidates_scanned: 0,
    signup_no_org: 0,
    tour_d1: 0,
    discover_dreams_d3: 0,
    onboarding_d2_value_tip: 0,
    onboarding_d7_summary: 0,
    inactivity_d3: 0,
    bill_due_invite: 0,
    app_invite_d3: 0,
    inactivity_d7: 0,
    inactivity_d14: 0,
  }

  // ─── signup_no_org: confirmou o WhatsApp há 2-72h e parou antes do espaço ─
  // NÃO depende de `lifecycle_preferences` (que só nasce após escolher o espaço).
  // Lê direto de `profiles`, respeita `blocked_identifiers`, opt-out se existir
  // e a flag `app_settings.signup_no_org_wa_enabled` (fail-closed até prévia).
  const { data: signupSetting } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', SIGNUP_NO_ORG_SETTING_KEY)
    .maybeSingle()

  if (isSignupNoOrgSettingEnabled(signupSetting?.value)) {
    const nowMsPre = Date.now()
    const winLo = new Date(nowMsPre - SIGNUP_NO_ORG_MAX_AGE_MS).toISOString()
    const winHi = new Date(nowMsPre - SIGNUP_NO_ORG_MIN_IDLE_MS).toISOString()
    // Duas âncoras: quem confirmou o WhatsApp (phone_verified_at) e quem não
    // informou telefone (created_at) — telefone é opcional no cadastro.
    const cols = 'user_id, full_name, phone, phone_normalized, phone_verified_at, created_at, organization_id'
    const { data: withPhone } = await fetchAllRows<any>(() => supabase
      .from('profiles').select(cols)
      .is('organization_id', null)
      .gte('phone_verified_at', winLo)
      .lte('phone_verified_at', winHi)
      .order('user_id'))
    const { data: noPhone } = await fetchAllRows<any>(() => supabase
      .from('profiles').select(cols)
      .is('organization_id', null)
      .is('phone_verified_at', null)
      .gte('created_at', winLo)
      .lte('created_at', winHi)
      .order('user_id'))
    const signupNoOrg = [...withPhone, ...noPhone]

    for (const p of (signupNoOrg || [])) {
      const { data: pref } = await supabase
        .from('lifecycle_preferences')
        .select('enable_onboarding')
        .eq('user_id', p.user_id)
        .maybeSingle()
      const authUser = await getAuthUserForLifecycle(supabase, p.user_id)
      const email = authUser.email
      const phoneVal = p.phone_normalized || p.phone || null
      const { data: blocked } = await supabase.rpc('is_identifier_blocked', {
        _email: email,
        _phone: phoneVal ? String(phoneVal) : null,
      })
      const elig = isSignupNoOrgEligible(
        {
          organization_id: p.organization_id,
          phone_verified_at: p.phone_verified_at,
          created_at: p.created_at,
          email,
          email_confirmed_at: authUser.email_confirmed_at,
          enable_onboarding: pref?.enable_onboarding ?? true,
          is_blocked: Boolean(blocked),
        },
        nowMsPre,
      )
      if (!elig.eligible) continue

      const firstName = String(p.full_name || '').trim().split(/\s+/)[0] || null
      const { error } = await supabase.from('lifecycle_events').insert({
        user_id: p.user_id,
        organization_id: null,
        moment_type: 'signup_no_org',
        period_key: SIGNUP_NO_ORG_PERIOD_KEY,
        channel: 'orchestrated',
        status: 'queued',
        payload: firstName ? { first_name: firstName } : {},
      })
      if (!error) {
        stats.signup_no_org++
        // Equipe fica sabendo: quem confirma o telefone e não chega ao espaço
        // pode ser sinal de cadastro quebrado (dez/2026 travou 7 pessoas em silêncio).
        await supabase.rpc('emit_admin_notification', {
          _event_type: 'signup_stuck_no_org',
          _entity_id: p.user_id,
          _title: 'Cadastro parado antes do espaço',
          _body: `${firstName ?? 'Alguém'} ${p.phone_verified_at ? 'confirmou o telefone' : 'criou a conta'} e não criou espaço.`,
          _route: '/admin/funil',
          _priority: 'high',
          _payload: { user_id: p.user_id },
        }).then(() => {}, () => {})
      }
    }
  }

  // Parte de `profiles` (via fetchAllRows) e aplica apenas opt-outs explícitos:
  // quem ainda não tem linha em `lifecycle_preferences` segue elegível.
  const [{ data: allProfiles, error: profErr }, { data: optedOutRows }] = await Promise.all([
    fetchAllRows<any>(() => supabase
      .from('profiles')
      .select('user_id, organization_id, created_at, last_active_at, full_name')
      .not('organization_id', 'is', null)
      .order('user_id')),
    fetchAllRows<any>(() => supabase
      .from('lifecycle_preferences')
      .select('user_id')
      .eq('enable_onboarding', false)
      .order('user_id')),
  ])

  if (profErr || !allProfiles?.length) return stats

  const optedOut = new Set((optedOutRows || []).map((r: any) => r.user_id))
  const profiles = allProfiles.filter((p: any) => !optedOut.has(p.user_id))

  if (!profiles.length) return stats

  const now = Date.now()
  const dayMs = 86400_000

  // Régua de resgate (D+3/7/14 desde o ÚLTIMO lançamento) é decisão de dia:
  // roda uma vez por dia, às 10h BRT (13 UTC), dentro do mesmo disparo horário.
  const rescueHour = new Date(now).getUTCHours() === 13

  const enqueue = async (userId: string, orgId: string, moment: MomentType, periodKey: string, payload: Record<string, unknown>) => {
    const fullName = profiles.find((p: any) => p.user_id === userId)?.full_name
    const firstName = firstNameOf(fullName)
    const { error } = await supabase.from('lifecycle_events').insert({
      user_id: userId, organization_id: orgId, moment_type: moment,
      period_key: periodKey, channel: 'orchestrated', status: 'queued',
      payload: firstName && !payload.first_name ? { ...payload, first_name: firstName } : payload,
    })
    if (!error) (stats as any)[moment] = ((stats as any)[moment] ?? 0) + 1
  }

  for (const profile of profiles) {
    const userId = profile.user_id
    const orgId = profile.organization_id
    const createdAtMs = profile.created_at ? new Date(profile.created_at).getTime() : 0
    if (!createdAtMs) continue
    const ageDays = Math.floor((now - createdAtMs) / dayMs)
    const inGoldenWeek = ageDays <= 14
    if (!inGoldenWeek && !rescueHour) continue // guarda antes de qualquer leitura
    stats.candidates_scanned++
    const anchor = profile.created_at.slice(0, 10)

    // ─── Semana de ouro (≤14 dias de cadastro) ──────────────────────────────
    if (inGoldenWeek) {
      const entries = await loadUserEntries(supabase, userId, profile.created_at, orgId)
      if (!entries) continue // erro de leitura: não decide nada (I.26)
      const count = entries.length

      // C: já lançou, sem nenhuma conta com vencimento — convite único (D+2 em diante).
      if (count >= 1 && ageDays >= 2) {
        const { count: billCount, error: bErr } = await supabase
          .from('contas_pagar').select('id', { count: 'exact', head: true })
          .eq('organization_id', orgId).neq('status', 'cancelado').not('data_vencimento', 'is', null)
        if (!bErr && (billCount ?? 0) === 0) await enqueue(userId, orgId, 'bill_due_invite', anchor, {})
      }
      // D: 3+ dias e 3+ lançamentos sem o app instalado — convite único.
      if (count >= 3 && ageDays >= 3) {
        const { data: tokens, error: tErr } = await supabase
          .from('device_tokens').select('id').eq('user_id', userId).is('revoked_at', null).limit(1)
        if (!tErr && (tokens ?? []).length === 0) await enqueue(userId, orgId, 'app_invite_d3', anchor, { entries_count: count })
      }
      // D+1: dois ramos (com e sem lançamento), mesmo momento.
      // Sem lançamento: boas-vindas 2h após o cadastro (mesma period_key = 1×).
      // Com lançamento: segue no D+1.
      if (count === 0 && now - createdAtMs >= 2 * 3600_000 && ageDays <= 1) {
        await enqueue(userId, orgId, 'tour_d1', anchor, {})
      } else if (count > 0 && ageDays === 1) {
        await enqueue(userId, orgId, 'tour_d1', anchor, { entries_count: count })
      }
      // D+2: só para quem ainda não usou foto nem áudio.
      if (ageDays === 2 && !entries.some((e) => e.has_media)) {
        await enqueue(userId, orgId, 'onboarding_d2_value_tip', anchor, {})
      }
      // D+4: sonho com nome (≥1 lançamento, 0 metas).
      if (ageDays === 4 && count >= 1) {
        const { count: goalCount, error: gErr } = await supabase
          .from('goals').select('id', { count: 'exact', head: true }).eq('organization_id', orgId)
        if (!gErr && (goalCount ?? 0) === 0) {
          await enqueue(userId, orgId, 'discover_dreams_d3', anchor, { entries_count: count })
        }
      }
      // D+7: primeiro raio-x (≥3 lançamentos, fato real).
      if (ageDays === 7 && count >= 3) {
        const sum = summarize(entries)
        if (sum.total_expense > 0) {
          await enqueue(userId, orgId, 'onboarding_d7_summary', anchor, { ...sum })
        }
      }
    }

    // ─── Resgate calmo: conta a partir do último lançamento ────────────────
    if (rescueHour && ageDays >= 3) {
      const last = await lastEntryAt(supabase, userId, orgId)
      if (last === null || last === undefined) continue // erro, ou nunca lançou (tour/reencontro cuidam)
      const idleDays = Math.floor((now - new Date(last).getTime()) / dayMs)
      // period_key ancorado no último lançamento: cada degrau 1× por sumiço;
      // voltar a lançar muda a âncora e a régua recomeça.
      const lastKey = last.slice(0, 10)
      if (idleDays >= 3 && idleDays < 7) {
        const lf = await lastEntryFacts(supabase, userId, orgId)
        await enqueue(userId, orgId, 'inactivity_d3', `idle-${lastKey}`, {
          idle_days: idleDays, last_amount: lf?.amount ?? null, last_category: lf?.category ?? null, last_date: lf?.created_at ?? null,
        })
      }
      else if (idleDays >= 7 && idleDays < 14) {
        const lf = await lastEntryFacts(supabase, userId, orgId)
        await enqueue(userId, orgId, 'inactivity_d7', `idle-${lastKey}`, { idle_days: idleDays, last_amount: lf?.amount ?? null, last_category: lf?.category ?? null })
      } else if (idleDays >= 14 && idleDays < 21) {
        const all = await loadUserEntries(supabase, userId, new Date(now - 400 * dayMs).toISOString(), orgId)
        await enqueue(userId, orgId, 'inactivity_d14', `idle-${lastKey}`, { idle_days: idleDays, entries_count: all ? all.length : null })
      }
    }
  }

  return stats
}

// ──────────────────────────────────────────────────────────────────────────
// EVENT: signup (welcome_d0 imediato)
//
// Chamado pelo trigger DB após criação do profile, OU pelo client após signup.
// Idempotente via UNIQUE — chamadas repetidas são silenciosamente ignoradas.
// ──────────────────────────────────────────────────────────────────────────
async function eventSignup(
  supabase: any,
  args: { user_id: string; first_name?: string | null },
): Promise<{ enqueued: boolean; reason?: string }> {
  const { user_id } = args
  if (!user_id) return { enqueued: false, reason: 'missing_user_id' }

  // Busca org do profile
  const { data: profile } = await supabase
    .from('profiles')
    .select('organization_id, created_at, full_name')
    .eq('user_id', user_id)
    .maybeSingle()

  if (!profile?.organization_id) {
    return { enqueued: false, reason: 'no_organization' }
  }

  const firstName = (args.first_name ?? profile.full_name ?? '').toString().trim().split(/\s+/)[0] || null
  const periodKey = (profile.created_at ?? new Date().toISOString()).slice(0, 10)

  const { error } = await supabase
    .from('lifecycle_events')
    .insert({
      user_id,
      organization_id: profile.organization_id,
      moment_type: 'welcome_d0',
      period_key: periodKey,
      channel: 'orchestrated',
      status: 'queued',
      payload: firstName ? { first_name: firstName } : {},
    })

  if (error) {
    if ((error as any).code === '23505') return { enqueued: false, reason: 'already_enqueued' }
    return { enqueued: false, reason: error.message }
  }
  return { enqueued: true }
}
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const url = new URL(req.url)
  const job = url.searchParams.get('job') || 'dispatch'
  const eventId = url.searchParams.get('event_id')
  const eventName = url.searchParams.get('event')

  // ── Auth ─────────────────────────────────────────────────────────────────
  // signup → end-user call: validar JWT do usuário e exigir user_id === sub.
  // Tudo o mais (jobs/cron/admin replay) → exige service-role key ou CRON_SECRET.
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const cronSecret = Deno.env.get('CRON_SECRET') || ''
  const bearer = extractBearer(req)
  const isService = safeEqual(bearer, serviceKey)
  const isCron = safeEqual(req.headers.get('x-cron-secret') || '', cronSecret)

  let signupBody: { user_id?: string; first_name?: string | null } = {}

  if (eventName === 'signup') {
    try { signupBody = await req.json() } catch (_) { /* no body */ }
    if (!isService) {
      // Validar JWT do usuário final
      if (!bearer) {
        return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
          status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      try {
        const { data, error } = await supabase.auth.getUser(bearer)
        if (error || !data?.user?.id) {
          return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
            status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }
        const sub = data.user.id
        if (!signupBody?.user_id || signupBody.user_id !== sub) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), {
            status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }
      } catch (_) {
        return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
          status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
    }
  } else {
    if (!isService && !isCron) {
      return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
  }

  try {
    let result: any

    if (eventId) {
      const { data: event } = await supabase
        .from('lifecycle_events').select('*').eq('id', eventId).maybeSingle()
      if (!event) {
        return new Response(JSON.stringify({ error: 'event not found' }), {
          status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      result = event.channel === 'orchestrated'
        ? await expandOrchestratedEvent(supabase, event)
        : await dispatchChildEvent(supabase, event)
    } else if (eventName === 'signup') {
      if (!signupBody?.user_id) {
        return new Response(JSON.stringify({ error: 'missing user_id' }), {
          status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const enqueued = await eventSignup(supabase, {
        user_id: signupBody.user_id,
        first_name: signupBody?.first_name ?? null,
      })
      const dispatched = enqueued.enqueued ? await jobDispatch(supabase) : null
      result = { enqueued, dispatched }
    } else if (job === 'dispatch') {
      result = await jobDispatch(supabase)
    } else if (job === 'micro_wins') {
      const detected = await jobMicroWins(supabase)
      const dispatched = await jobDispatch(supabase)
      result = { detected, dispatched }
    } else if (job === 'onboarding') {
      const detected = await jobOnboarding(supabase)
      const dispatched = await jobDispatch(supabase)
      result = { detected, dispatched }
    } else if (job === 'preview_signup_no_org') {
      let body: { phone?: string; first_name?: string | null; include_tour_d1?: boolean; only_tour_d1?: boolean } = {}
      try { body = await req.json() } catch (_) { /* no body */ }
      const rawPhone = String(body.phone || '').replace(/\D/g, '')
      const norm = normalizePhone(rawPhone, '+55') || rawPhone
      if (!norm) {
        return new Response(JSON.stringify({ ok: false, error: 'missing_phone' }), {
          status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const instance = await resolveInstanceName(supabase, { phone: norm, organizationId: null })
      if (!instance) {
        return new Response(JSON.stringify({ ok: false, error: 'instance_not_found' }), {
          status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const payload = body.first_name ? { first_name: body.first_name } : {}
      let sentSignupNoOrg: boolean | null = null
      if (!body.only_tour_d1) {
        const rendered = renderMoment('signup_no_org', payload, {})
        sentSignupNoOrg = rendered ? await sendWhatsAppText(instance, norm, rendered.whatsapp_text) : false
      }
      let sentTourD1: boolean | null = null
      if (body.include_tour_d1 || body.only_tour_d1) {
        if (!body.only_tour_d1) await new Promise((r) => setTimeout(r, 1500))
        const tour = renderMoment('tour_d1', payload, {})
        sentTourD1 = tour ? await sendWhatsAppText(instance, norm, tour.whatsapp_text) : false
      }
      result = { phone: norm, instance, sent_signup_no_org: sentSignupNoOrg, sent_tour_d1: sentTourD1 }
    } else {
      return new Response(JSON.stringify({ error: 'unknown job' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ ok: true, job, result }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    console.error('lifecycle-orchestrator error:', err)
    return new Response(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }
})
