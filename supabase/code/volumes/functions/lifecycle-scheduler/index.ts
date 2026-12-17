/**
 * lifecycle-scheduler — detector diário do Axia Lovecycle.
 *
 * Roda 1x/dia (08:00 BRT) via pg_cron. Para cada detector, INSERT idempotente
 * em `lifecycle_events` (unique em user_id+moment_type+period_key+channel).
 * O lifecycle-orchestrator depois processa a fila e envia respeitando
 * preferências e quiet hours.
 *
 * Modos:
 *   GET /lifecycle-scheduler?job=all       → roda todos os detectores
 *   GET /lifecycle-scheduler?job=birthday  → só aniversários
 *   GET /lifecycle-scheduler?job=wrapped   → só aniversários da Axia
 *   GET /lifecycle-scheduler?job=reunion   → só reencontros 30d
 *   GET /lifecycle-scheduler?job=farewell  → só despedidas 30d
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { todayBRT } from '../_shared/dateUtils.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { isPaidPlan, resolveAccessState } from '../_shared/subscriptionStatus.ts'
import { orgEverPaid } from '../_shared/orgEverPaid.ts'
import { fetchAllRows } from '../_shared/fetchAllRows.ts'
import { loadUserEntries, brtDayKey } from '../_shared/lifecycle/activity.ts'
import { resolveEligibilityBucket } from '../_shared/lifecycle/eligibility.ts'
import {
  isWinbackFlagEnabled,
  selectExpiredTrialWinbackBatch,
  WINBACK_DAILY_CAP,
  WINBACK_SETTING_KEY,
  winbackPeriodKey,
  type WinbackCandidate,
} from '../_shared/lifecycle/expiredTrialWinback.ts'
import {
  evaluateReferralNudgeCandidate,
  MAX_REFERRAL_NUDGES_PER_DAY,
  selectAndStaggerReferralNudges,
} from '../_shared/lifecycle/referralNudge.ts'
import { releaseDueReferralRewards } from '../_shared/referralReward.ts'
import {
  FEATURE_DISCOVERY_DAILY_CAP,
  FEATURE_DISCOVERY_SETTING_KEY,
  isFeatureDiscoveryEnabled,
  selectNextFeatureTip,
  type FeatureUsageFacts,
} from '../_shared/lifecycle/featureDiscovery.ts'
import {
  runDailyCurrencyAndUnitCalibration,
  runMonthlyMarginSuggestions,
} from '../_shared/autoMarginCalibration.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Hoje em BRT no formato MM-DD (compatível com profiles.birth_mmdd). */
function todayMMDD(): string {
  return todayBRT().slice(5) // "MM-DD"
}

function firstName(fullName: string | null | undefined): string {
  if (!fullName) return ''
  return fullName.trim().split(/\s+/)[0] || ''
}

/** Insere evento; ignora violação de unique (idempotência). Retorna true se inseriu. */
async function enqueueEvent(
  supabase: any,
  row: {
    user_id: string
    organization_id: string | null
    moment_type: string
    period_key: string
    payload: Record<string, unknown>
    scheduled_for?: string
  },
): Promise<boolean> {
  const { error } = await supabase.from('lifecycle_events').insert({
    user_id: row.user_id,
    organization_id: row.organization_id,
    moment_type: row.moment_type,
    period_key: row.period_key,
    channel: 'orchestrated',
    status: 'queued',
    payload: row.payload,
    ...(row.scheduled_for ? { scheduled_for: row.scheduled_for } : {}),
  })
  if (!error) return true
  // 23505 = unique_violation → idempotente, OK
  if ((error as any)?.code === '23505') return false
  console.warn('enqueueEvent failed:', row.moment_type, row.period_key, error.message)
  return false
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: user_birthday
// ─────────────────────────────────────────────────────────────────────────────
async function detectBirthdays(supabase: any): Promise<number> {
  const mmdd = todayMMDD()
  const today = todayBRT()
  const year = today.slice(0, 4)

  // 29/02 → trata como 28/02 em anos não bissextos
  const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const targets = [mmdd]
  if (mmdd === '02-28' && !isLeap(parseInt(year, 10))) {
    targets.push('02-29')
  }

  const { data: profiles } = await supabase
    .from('profiles')
    .select('user_id, organization_id, full_name, birth_mmdd')
    .in('birth_mmdd', targets)

  if (!profiles?.length) return 0

  const userIds = profiles.map((p: any) => p.user_id)
  const { data: prefs } = await supabase
    .from('lifecycle_preferences')
    .select('user_id, enable_birthday')
    .in('user_id', userIds)

  const prefMap = new Map((prefs || []).map((p: any) => [p.user_id, p.enable_birthday !== false]))

  let count = 0
  for (const profile of profiles) {
    if (prefMap.get(profile.user_id) === false) continue
    const inserted = await enqueueEvent(supabase, {
      user_id: profile.user_id,
      organization_id: profile.organization_id,
      moment_type: 'user_birthday',
      period_key: `${year}-${mmdd}`,
      payload: {
        first_name: firstName(profile.full_name),
        birth_mmdd: profile.birth_mmdd,
      },
    })
    if (inserted) count++
  }
  return count
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: wrapped_anniversary (1, 2, 3+ anos)
// ─────────────────────────────────────────────────────────────────────────────
async function detectWrapped(supabase: any): Promise<number> {
  const today = todayBRT()
  const [yyyy, mm, dd] = today.split('-')
  const todayYear = parseInt(yyyy, 10)

  // Busca profiles cujo created_at cai exatamente em MM-DD de hoje (qualquer ano anterior)
  // Usamos RPC inline via filtro: created_at no intervalo de cada ano alvo (1..5 anos atrás)
  const candidates: any[] = []
  for (let years = 1; years <= 5; years++) {
    const targetYear = todayYear - years
    const dayStart = `${targetYear}-${mm}-${dd}T00:00:00.000Z`
    const dayEnd = `${targetYear}-${mm}-${dd}T23:59:59.999Z`
    const { data } = await supabase
      .from('profiles')
      .select('user_id, organization_id, full_name, created_at')
      .gte('created_at', dayStart)
      .lte('created_at', dayEnd)
    for (const p of (data || [])) {
      candidates.push({ ...p, years })
    }
  }

  if (!candidates.length) return 0

  const userIds = [...new Set(candidates.map((c) => c.user_id))]
  const { data: prefs } = await supabase
    .from('lifecycle_preferences')
    .select('user_id, enable_wrapped')
    .in('user_id', userIds)

  const prefMap = new Map((prefs || []).map((p: any) => [p.user_id, p.enable_wrapped !== false]))

  let count = 0
  for (const c of candidates) {
    if (prefMap.get(c.user_id) === false) continue
    const inserted = await enqueueEvent(supabase, {
      user_id: c.user_id,
      organization_id: c.organization_id,
      moment_type: 'wrapped_anniversary',
      period_key: `${todayYear}-Y${c.years}`,
      payload: {
        first_name: firstName(c.full_name),
        years: c.years,
        gift_days: 30,
      },
    })
    if (inserted) count++
  }
  return count
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: reunion_30d (last_active_at entre 30 e 31 dias atrás)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fatos financeiros REAIS da organização, derivados do banco na hora.
 * A mensagem de reencontro nunca cai em copy genérica: ou carrega um fato
 * específico (contagem, categoria, meses juntos) ou admite painel zerado.
 * Regra de ouro do PERSUASION_GUIDE: fato vazio → omitir a frase.
 */
async function reunionFinancialFacts(
  supabase: any,
  organizationId: string | null,
  profileCreatedAt: string | null,
): Promise<Record<string, unknown>> {
  const facts: Record<string, unknown> = {
    entries_count: 0,
    months_on_platform: 0,
    top_category: '',
    last_entry_description: '',
    last_entry_category: '',
    total_recorded_brl: 0,
  }

  if (profileCreatedAt) {
    const ms = Date.now() - new Date(profileCreatedAt).getTime()
    facts.months_on_platform = Math.max(0, Math.round(ms / (30.44 * 86400_000)))
  }
  if (!organizationId) return facts

  // Janela ampla limitada (até 36 meses) + paginação integral via fetchAllRows nas 3 origens.
  const maxWindowMs = Date.now() - 36 * 31 * 86400_000
  const createdMs = profileCreatedAt ? new Date(profileCreatedAt).getTime() : NaN
  const sinceIso = new Date(
    Number.isFinite(createdMs) ? Math.max(createdMs - 86400_000, maxWindowMs) : maxWindowMs,
  ).toISOString()

  const [pagar, receber, tx] = await Promise.all([
    fetchAllRows<any>(() =>
      supabase
        .from('contas_pagar')
        .select('id, descricao, categoria, valor, status, created_at')
        .eq('organization_id', organizationId)
        .gte('created_at', sinceIso)
        .order('id', { ascending: true }),
    ),
    fetchAllRows<any>(() =>
      supabase
        .from('contas_receber')
        .select('id, descricao, categoria, valor, status, created_at')
        .eq('organization_id', organizationId)
        .gte('created_at', sinceIso)
        .order('id', { ascending: true }),
    ),
    fetchAllRows<any>(() =>
      supabase
        .from('transactions')
        .select('id, description, category, amount, status, created_at')
        .eq('organization_id', organizationId)
        .gte('created_at', sinceIso)
        .order('id', { ascending: true }),
    ),
  ])

  if (pagar.error) console.warn('reunion facts contas_pagar:', pagar.error.message)
  if (receber.error) console.warn('reunion facts contas_receber:', receber.error.message)
  if (tx.error) console.warn('reunion facts transactions:', tx.error.message)

  const rows: Array<{ descricao: string; categoria: string; valor: number; created_at: string }> = []
  for (const r of pagar.data || []) {
    if (r.status === 'cancelado') continue
    rows.push({
      descricao: String(r.descricao ?? ''),
      categoria: String(r.categoria ?? ''),
      valor: Math.abs(Number(r.valor) || 0),
      created_at: String(r.created_at ?? ''),
    })
  }
  for (const r of receber.data || []) {
    if (r.status === 'cancelado') continue
    rows.push({
      descricao: String(r.descricao ?? ''),
      categoria: String(r.categoria ?? ''),
      valor: Math.abs(Number(r.valor) || 0),
      created_at: String(r.created_at ?? ''),
    })
  }
  for (const r of tx.data || []) {
    if (r.status === 'cancelado' || r.status === 'rejected') continue
    rows.push({
      descricao: String(r.description ?? ''),
      categoria: String(r.category ?? ''),
      valor: Math.abs(Number(r.amount) || 0),
      created_at: String(r.created_at ?? ''),
    })
  }
  if (!rows.length) return facts

  facts.entries_count = rows.length
  facts.total_recorded_brl = Math.round(
    rows.reduce((acc, r) => acc + r.valor, 0) * 100,
  ) / 100

  // Top categoria (moda simples, ignorando vazios)
  const catCount = new Map<string, number>()
  for (const r of rows) {
    const cat = String(r.categoria ?? '').trim()
    if (cat) catCount.set(cat, (catCount.get(cat) || 0) + 1)
  }
  let topCat = ''
  let topN = 0
  for (const [cat, n] of catCount) {
    if (n > topN) { topCat = cat; topN = n }
  }
  facts.top_category = topCat

  // Último lançamento (mais recente entre as duas tabelas)
  const last = rows.reduce((a, b) =>
    new Date(a.created_at).getTime() >= new Date(b.created_at).getTime() ? a : b)
  facts.last_entry_description = String(last.descricao ?? '').trim().slice(0, 60)
  facts.last_entry_category = String(last.categoria ?? '').trim()

  return facts
}

async function detectReunion(supabase: any): Promise<number> {
  const now = Date.now()
  const cutoffOlder = new Date(now - 31 * 86400_000).toISOString()
  const cutoffNewer = new Date(now - 30 * 86400_000).toISOString()
  const today = todayBRT()

  const { data: profiles } = await supabase
    .from('profiles')
    .select('user_id, organization_id, full_name, last_active_at, created_at, referral_code')
    .gte('last_active_at', cutoffOlder)
    .lt('last_active_at', cutoffNewer)

  if (!profiles?.length) return 0

  const userIds = profiles.map((p: any) => p.user_id)
  const { data: prefs } = await supabase
    .from('lifecycle_preferences')
    .select('user_id, enable_reunion')
    .in('user_id', userIds)

  const prefMap = new Map((prefs || []).map((p: any) => [p.user_id, p.enable_reunion !== false]))

  const orgIds = [...new Set(profiles.map((p: any) => p.organization_id).filter(Boolean))] as string[]
  const { data: orgs } = orgIds.length
    ? await supabase
      .from('organizations')
      .select('id, type, plan_status, plan_key_before_suspension, trial_expires_at, expired_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until')
      .in('id', orgIds)
    : { data: [] }
  const orgMap = new Map<string, any>((orgs || []).map((o: any) => [String(o.id), o]))
  const nowDate = new Date(now)

  let count = 0
  for (const profile of profiles) {
    if (prefMap.get(profile.user_id) === false) continue
    const org = profile.organization_id ? orgMap.get(String(profile.organization_id)) : null
    const accessBucket = org ? resolveEligibilityBucket(org, nowDate) : 'noplan'
    const finFacts = await reunionFinancialFacts(
      supabase,
      profile.organization_id,
      profile.created_at,
    )
    const inserted = await enqueueEvent(supabase, {
      user_id: profile.user_id,
      organization_id: profile.organization_id,
      moment_type: 'reunion_30d',
      period_key: today, // 1 reunion por dia de detecção (janela de 1 dia evita duplicar)
      payload: {
        first_name: firstName(profile.full_name),
        last_active_at: profile.last_active_at,
        access_bucket: accessBucket,
        org_type: org?.type ?? null,
        plan_key_before_suspension: org?.plan_key_before_suspension ?? null,
        referral_code: profile.referral_code ?? null,
        ...finFacts,
      },
    })
    if (inserted) count++
  }
  return count
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: expired_trial_winback (onda dos espaços com teste encerrado)
// ─────────────────────────────────────────────────────────────────────────────
// Só dispara quando `app_settings.expired_trial_winback_enabled = true`.
// Fila 1 (com lançamentos) sai inteira antes da Fila 2 (sem lançamentos),
// 18/dia escalonados entre 09h e 18h BRT, no máximo 1 envio por pessoa.
async function detectExpiredTrialWinback(supabase: any): Promise<Record<string, unknown>> {
  const { data: flagRow } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', WINBACK_SETTING_KEY)
    .maybeSingle()

  if (!isWinbackFlagEnabled(flagRow?.value)) {
    return { enabled: false, enqueued: 0 }
  }

  const now = new Date()
  const stats: Record<string, unknown> = {
    enabled: true,
    candidates: 0,
    fila_1_remaining: 0,
    fila_2_remaining: 0,
    enqueued: 0,
    queue: null,
  }

  // 1. Todas as organizações para checar quem está inativo e excluir quem tem outro espaço ativo
  const { data: allOrgs, error: orgErr } = await fetchAllRows<any>(() =>
    supabase
      .from('organizations')
      .select('id, type, plan_status, plan_key_before_suspension, trial_expires_at, expired_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until, created_by, created_at')
      .order('id', { ascending: true }),
  )
  if (orgErr || !allOrgs.length) return stats

  const activeOrgIds = new Set<string>()
  const inactiveTrialOrgs: any[] = []
  for (const o of allOrgs) {
    const bucket = resolveEligibilityBucket(o, now)
    if (bucket === 'active') {
      activeOrgIds.add(String(o.id))
      continue
    }
    const st = String(o.plan_status ?? '').toLowerCase()
    if ((st === 'expired_trial' || st === 'suspended' || st === 'trial') && !o.stripe_subscription_id && o.created_by) {
      inactiveTrialOrgs.push(o)
    }
  }
  if (!inactiveTrialOrgs.length) return stats

  // 2. Usuários que já pertencem a qualquer espaço ativo nunca entram na onda
  const { data: allMemberships } = await fetchAllRows<any>(() =>
    supabase
      .from('organization_memberships')
      .select('user_id, organization_id')
      .order('organization_id').order('user_id'),
  )
  const usersWithActiveSpace = new Set<string>()
  for (const m of allMemberships || []) {
    if (activeOrgIds.has(String(m.organization_id))) {
      usersWithActiveSpace.add(String(m.user_id))
    }
  }
  for (const o of allOrgs) {
    if (activeOrgIds.has(String(o.id)) && o.created_by) {
      usersWithActiveSpace.add(String(o.created_by))
    }
  }

  // 3. Quem já recebeu (ou está na fila de) expired_trial_winback nunca repete
  const { data: sentRows } = await fetchAllRows<any>(() =>
    supabase
      .from('lifecycle_events')
      .select('user_id, organization_id')
      .eq('moment_type', 'expired_trial_winback')
      .eq('channel', 'orchestrated')
      .order('id', { ascending: true }),
  )
  const alreadyContactedUsers = new Set<string>((sentRows || []).map((r: any) => String(r.user_id)))
  const alreadyContactedOrgs = new Set<string>(
    (sentRows || []).map((r: any) => String(r.organization_id ?? '')).filter(Boolean),
  )

  // 4. Carrega perfis + opt-in dos donos candidatos
  const candidateUserIds = [
    ...new Set(
      inactiveTrialOrgs
        .map((o: any) => String(o.created_by))
        .filter((uid) => !usersWithActiveSpace.has(uid) && !alreadyContactedUsers.has(uid)),
    ),
  ]
  if (!candidateUserIds.length) return stats

  const [profRes, prefRes] = await Promise.all([
    fetchAllRows<any>(() =>
      supabase
        .from('profiles')
        .select('user_id, full_name, phone, phone_normalized, created_at, referral_code')
        .in('user_id', candidateUserIds)
        .order('user_id', { ascending: true }),
    ),
    fetchAllRows<any>(() =>
      supabase
        .from('lifecycle_preferences')
        .select('user_id, enable_billing_recovery')
        .in('user_id', candidateUserIds)
        .order('user_id', { ascending: true }),
    ),
  ])
  const profileMap = new Map<string, any>((profRes.data || []).map((p: any) => [String(p.user_id), p]))
  const optInMap = new Map<string, boolean>(
    (prefRes.data || []).map((p: any) => [String(p.user_id), p.enable_billing_recovery !== false]),
  )

  // 5. Deduplica por usuário (escolhe o espaço mais rico em lançamentos) e filtra quem nunca pagou
  const bestByUser = new Map<string, WinbackCandidate>()
  for (const org of inactiveTrialOrgs) {
    const uid = String(org.created_by)
    const orgId = String(org.id)
    if (usersWithActiveSpace.has(uid) || alreadyContactedUsers.has(uid) || alreadyContactedOrgs.has(orgId)) {
      continue
    }
    const prof = profileMap.get(uid)
    if (!prof || (!prof.phone_normalized && !prof.phone)) continue
    if (optInMap.get(uid) === false) continue
    if ((await orgEverPaid(supabase, orgId)) !== false) continue

    const finFacts = await reunionFinancialFacts(supabase, orgId, prof.created_at ?? org.created_at)
    const entriesCount = Number(finFacts.entries_count ?? 0)
    const candidate: WinbackCandidate = {
      userId: uid,
      organizationId: orgId,
      entriesCount,
      createdAt: String(org.created_at ?? prof.created_at ?? now.toISOString()),
      payload: {
        first_name: firstName(prof.full_name),
        access_bucket: 'inactive',
        org_type: org.type ?? null,
        plan_key_before_suspension: org.plan_key_before_suspension ?? null,
        referral_code: prof.referral_code ?? null,
        ...finFacts,
      },
    }
    const prev = bestByUser.get(uid)
    if (
      !prev ||
      candidate.entriesCount > prev.entriesCount ||
      (candidate.entriesCount === prev.entriesCount && candidate.createdAt > prev.createdAt)
    ) {
      bestByUser.set(uid, candidate)
    }
  }

  const allCandidates = [...bestByUser.values()]
  stats.candidates = allCandidates.length
  stats.fila_1_remaining = allCandidates.filter((c) => c.entriesCount > 0).length
  stats.fila_2_remaining = allCandidates.filter((c) => c.entriesCount === 0).length

  const batch = selectExpiredTrialWinbackBatch(allCandidates, now, WINBACK_DAILY_CAP)
  if (batch.length) stats.queue = batch[0].queue

  let enqueued = 0
  for (const item of batch) {
    const ok = await enqueueEvent(supabase, {
      user_id: item.candidate.userId,
      organization_id: item.candidate.organizationId,
      moment_type: 'expired_trial_winback',
      period_key: winbackPeriodKey(item.candidate.organizationId),
      scheduled_for: item.scheduledFor,
      payload: {
        ...item.candidate.payload,
        winback_queue: item.queue,
      },
    })
    if (ok) enqueued++
  }
  stats.enqueued = enqueued
  return stats
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: farewell_30d (cancelados há 30 dias)
// ─────────────────────────────────────────────────────────────────────────────
async function detectFarewell(supabase: any): Promise<number> {
  const now = Date.now()
  const cutoffOlder = new Date(now - 31 * 86400_000).toISOString()
  const cutoffNewer = new Date(now - 30 * 86400_000).toISOString()

  // Busca farewell_immediate enviados há 30 dias que ainda não geraram farewell_30d
  const { data: farewells } = await supabase
    .from('lifecycle_events')
    .select('id, user_id, organization_id, payload, sent_at, created_at')
    .eq('moment_type', 'farewell_immediate')
    .gte('created_at', cutoffOlder)
    .lt('created_at', cutoffNewer)

  if (!farewells?.length) return 0

  const userIds = farewells.map((f: any) => f.user_id)
  const { data: prefs } = await supabase
    .from('lifecycle_preferences')
    .select('user_id, enable_farewell')
    .in('user_id', userIds)
  const prefMap = new Map((prefs || []).map((p: any) => [p.user_id, p.enable_farewell !== false]))

  // Busca first_name nos profiles
  const { data: profiles } = await supabase
    .from('profiles')
    .select('user_id, full_name')
    .in('user_id', userIds)
  const nameMap = new Map((profiles || []).map((p: any) => [p.user_id, firstName(p.full_name)]))

  // Calcula data de expiração do bônus: hoje + 60 dias
  const expiresOn = new Date(now + 60 * 86400_000)
  const expiresLabel = `${String(expiresOn.getUTCDate()).padStart(2, '0')}/${String(expiresOn.getUTCMonth() + 1).padStart(2, '0')}`

  let count = 0
  for (const f of farewells) {
    if (prefMap.get(f.user_id) === false) continue
    const inserted = await enqueueEvent(supabase, {
      user_id: f.user_id,
      organization_id: f.organization_id,
      moment_type: 'farewell_30d',
      period_key: f.id, // cada farewell_immediate gera no máximo 1 farewell_30d
      payload: {
        first_name: nameMap.get(f.user_id) || '',
        gift_days: 30,
        expires_on: expiresLabel,
        // Fato herdado da despedida imediata: é o retrato do que a pessoa
        // construiu até sair. Ausente aqui = a frase some no template.
        entries_count: Number(f.payload?.entries_count ?? 0) || 0,
        top_category: String(f.payload?.top_category ?? ''),
        source_event_id: f.id,
      },
    })
    if (inserted) count++
  }
  return count
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: billing recovery (checkout abandonado + trial expirado)
//
// Mutex por org: se a org tem `stripe_customer_id` (clicou em assinar),
// entra na régua de checkout_abandoned. Caso contrário, entra na de
// trial_expired. Em qualquer caso, exige `stripe_subscription_id IS NULL`.
//
// Janelas. O cron roda 1x/dia (11 UTC): teste expirado usa janelas de 24h para
// cada espaço cair em exatamente uma rodada (as de 6h quase nunca casavam).
//   checkout_abandoned_6h  → customer criado há 6h..9h
//   checkout_abandoned_24h → customer criado há 24h..27h
//   checkout_abandoned_72h → customer criado há 72h..75h
//   trial_expired_d1       → trial_expires_at há 24h..48h
//   trial_expired_d3       → trial_expires_at há 72h..96h
//   trial_expired_d7       → trial_expires_at há 168h..192h
//
// `period_key` = org.id (1 envio por moment por org pra sempre).
// ─────────────────────────────────────────────────────────────────────────────
// O agendador roda UMA vez por dia (cron 11 UTC). Janela de aviso precisa ter
// 24h de largura, senão só quem vence numa faixa de 6h é avisado (até 23/11/2026
// o aviso de 2 dias nunca tinha saído). Cada teste cai em exatamente uma rodada
// de cada janela: [36h, 60h) = "termina em 2 dias", [0h, 24h) = "último dia".
const TRIAL_D2_FROM_H = 36
const TRIAL_D2_TO_H = 60
const TRIAL_D0_FROM_H = 0
const TRIAL_D0_TO_H = 24

// ─── Teste acabando (padrão, indicação ou cupom/cortesia) ───────────────────
// Vale para QUALQUER duração de teste: 7 dias, 20 da indicação, 30 do AXIA30.
// Cupom grava um plano pago em `plan_status` com `trial_expires_at`, sem cobrança —
// esse também é teste. Quem já pagou (cartão, PIX ou loja) nunca entra.
async function detectTrialEnding(supabase: any): Promise<Record<string, number>> {
  const stats = { trial_ending_d2: 0, trial_ending_d0: 0, skipped_paid: 0 }
  const now = Date.now()
  const HOUR = 3600_000
  const { data: orgs, error } = await supabase
    .from('organizations')
    .select('id, name, type, plan_status, trial_expires_at, created_by')
    .is('stripe_subscription_id', null)
    .neq('plan_status', 'suspended')
    .gte('trial_expires_at', new Date(now + TRIAL_D0_FROM_H * HOUR).toISOString())
    .lt('trial_expires_at', new Date(now + TRIAL_D2_TO_H * HOUR).toISOString())
    .order('id')
    .limit(500)
  if (error) {
    console.warn('detectGiftTrialEnding org fetch failed:', error.message)
    return stats
  }
  for (const org of (orgs || []) as any[]) {
    if (!org.created_by) continue
    const gifted = org.plan_status !== 'trial'
    if (gifted && !isPaidPlan(org.plan_status)) continue
    // Plano de cupom/cortesia: só quem nunca pagou (pagamento real tem régua de renovação).
    if (gifted && (await orgEverPaid(supabase, org.id)) !== false) { stats.skipped_paid++; continue }
    const { data: pref } = await supabase.from('lifecycle_preferences')
      .select('enable_billing_recovery').eq('user_id', org.created_by).maybeSingle()
    if (pref?.enable_billing_recovery === false) continue
    const { data: prof } = await supabase.from('profiles')
      .select('full_name').eq('user_id', org.created_by).maybeSingle()
    const left = (new Date(org.trial_expires_at).getTime() - now) / HOUR
    const payload = {
      first_name: firstName(prof?.full_name), org_name: org.name || null,
      trial_expires_at: org.trial_expires_at, org_type: org.type ?? null, granted_plan_key: gifted ? org.plan_status : null,
    }
    // period_key inclui o fim do teste: um cupom novo depois ganha aviso novo.
    const periodKey = `${org.id}:${String(org.trial_expires_at).slice(0, 10)}`
    if (left >= TRIAL_D2_FROM_H && left < TRIAL_D2_TO_H) {
      if (await enqueueEvent(supabase, { user_id: org.created_by, organization_id: org.id,
        moment_type: 'trial_ending_d2', period_key: periodKey, payload })) stats.trial_ending_d2++
    } else if (left >= TRIAL_D0_FROM_H && left < TRIAL_D0_TO_H) {
      if (await enqueueEvent(supabase, { user_id: org.created_by, organization_id: org.id,
        moment_type: 'trial_ending_d0', period_key: periodKey, payload })) stats.trial_ending_d0++
    }
  }
  return stats
}

async function detectBillingRecovery(supabase: any): Promise<Record<string, number>> {
  const stats = {
    checkout_abandoned_6h: 0,
    checkout_abandoned_24h: 0,
    checkout_abandoned_72h: 0,
    trial_expired_d1: 0,
    trial_expired_d3: 0,
    trial_expired_d7: 0,
  }

  // Checkout abandonado olha a idade do espaço (até 75h); teste expirado olha o FIM
  // do teste (até 8 dias atrás) — o teste pode ter durado 7, 20 ou 30 dias, então
  // filtrar só por criação recente escondia todo D+3/D+7 (nunca tinham saído).
  const sinceCreated = new Date(Date.now() - 4 * 86400_000).toISOString()
  const sinceTrialEnd = new Date(Date.now() - 9 * 86400_000).toISOString()
  const { data: orgs, error } = await supabase
    .from('organizations')
    .select('id, name, type, stripe_customer_id, stripe_subscription_id, plan_status, plan_key_before_suspension, trial_expires_at, created_at, created_by')
    .is('stripe_subscription_id', null)
    .in('plan_status', ['trial', 'suspended'])
    .or(`created_at.gte.${sinceCreated},trial_expires_at.gte.${sinceTrialEnd}`)
    .order('id')
    .limit(500)

  if (error) {
    console.warn('detectBillingRecovery org fetch failed:', error.message)
    return stats
  }
  if (!orgs?.length) return stats

  // first_name dos owners
  const ownerIds = [...new Set(orgs.map((o: any) => o.created_by).filter(Boolean))] as string[]
  const { data: profiles } = await supabase
    .from('profiles')
    .select('user_id, full_name')
    .in('user_id', ownerIds)
  const nameMap = new Map(
    (profiles || []).map((p: any) => [p.user_id, firstName(p.full_name)]),
  )

  // Preferências (opt-out via enable_billing_recovery=false)
  const { data: prefs } = await supabase
    .from('lifecycle_preferences')
    .select('user_id, enable_billing_recovery')
    .in('user_id', ownerIds)
  const prefMap = new Map(
    (prefs || []).map((p: any) => [p.user_id, p.enable_billing_recovery !== false]),
  )

  const now = Date.now()
  const HOUR = 3600_000

  // Helper: idade em horas dada uma data ISO (ou null)
  const ageHours = (iso: string | null | undefined): number | null => {
    if (!iso) return null
    const t = new Date(iso).getTime()
    if (!Number.isFinite(t)) return null
    return (now - t) / HOUR
  }

  // Helper: cai dentro da janela [low, high) horas?
  const within = (h: number | null, low: number, high: number): boolean =>
    h !== null && h >= low && h < high

  for (const org of orgs as any[]) {
    if (!org.created_by) continue
    if (prefMap.get(org.created_by) === false) continue

    const payload = {
      first_name: nameMap.get(org.created_by) || '',
      org_name: org.name || null,
    }
    const periodKey = org.id // 1x por org por moment, pra sempre

    if (org.stripe_customer_id) {
      // Régua de checkout abandonado — usa idade da org como proxy da idade do customer
      // (org.created_at <= customer.created sempre, e a diferença é tipicamente segundos).
      const age = ageHours(org.created_at)
      if (within(age, 72, 75)) {
        const ok = await enqueueEvent(supabase, {
          user_id: org.created_by, organization_id: org.id,
          moment_type: 'checkout_abandoned_72h', period_key: periodKey, payload,
        })
        if (ok) stats.checkout_abandoned_72h++
      } else if (within(age, 24, 27)) {
        const ok = await enqueueEvent(supabase, {
          user_id: org.created_by, organization_id: org.id,
          moment_type: 'checkout_abandoned_24h', period_key: periodKey, payload,
        })
        if (ok) stats.checkout_abandoned_24h++
      } else if (within(age, 6, 9)) {
        const ok = await enqueueEvent(supabase, {
          user_id: org.created_by, organization_id: org.id,
          moment_type: 'checkout_abandoned_6h', period_key: periodKey, payload,
        })
        if (ok) stats.checkout_abandoned_6h++
      }
    } else {
      // Régua de trial expirado — exige trial_expires_at no passado.
      const age = ageHours(org.trial_expires_at)
      if (age === null || age <= 0) continue
      if (!within(age, 24, 48) && !within(age, 72, 96) && !within(age, 168, 192)) continue
      // "Sua avaliação acabou" é só para quem nunca pagou (teste padrão, indicação ou cupom).
      if ((await orgEverPaid(supabase, org.id)) !== false) continue
      const expiredPayload = {
        ...payload, trial_expires_at: org.trial_expires_at, org_type: org.type ?? null,
        plan_key_before_suspension: org.plan_key_before_suspension ?? null,
      }
      if (within(age, 168, 192)) {
        const ok = await enqueueEvent(supabase, {
          user_id: org.created_by, organization_id: org.id,
          moment_type: 'trial_expired_d7', period_key: periodKey, payload: expiredPayload,
        })
        if (ok) stats.trial_expired_d7++
      } else if (within(age, 72, 96)) {
        const ok = await enqueueEvent(supabase, {
          user_id: org.created_by, organization_id: org.id,
          moment_type: 'trial_expired_d3', period_key: periodKey, payload: expiredPayload,
        })
        if (ok) stats.trial_expired_d3++
      } else if (within(age, 24, 48)) {
        const ok = await enqueueEvent(supabase, {
          user_id: org.created_by, organization_id: org.id,
          moment_type: 'trial_expired_d1', period_key: periodKey, payload: expiredPayload,
        })
        if (ok) stats.trial_expired_d1++
      }
    }
  }

  return stats
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: referral_nudge (convite de indicação no momento certo)
// ─────────────────────────────────────────────────────────────────────────────
async function detectReferralNudges(supabase: any): Promise<Record<string, number>> {
  const stats = { scanned: 0, eligible: 0, enqueued: 0 }
  const now = new Date()
  const nowMs = now.getTime()
  const today = todayBRT()

  // 1. Organizações com potencial acesso ativo/trial/lifetime
  const { data: orgs, error: orgErr } = await fetchAllRows<any>(() =>
    supabase
      .from('organizations')
      .select('id, plan_status, trial_expires_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until, created_by')
      .not('plan_status', 'in', '("suspended","canceled","expired_trial")')
      .order('id', { ascending: true }),
  )
  if (orgErr || !orgs.length) return stats

  const eligibleOrgs = orgs.filter((o: any) => {
    const st = resolveAccessState(o, now)
    return st === 'active' || st === 'trial' || st === 'lifetime'
  })
  if (!eligibleOrgs.length) return stats

  const orgById = new Map<string, any>(eligibleOrgs.map((o: any) => [String(o.id), o]))

  // 2. Donos desses espaços (via organization_memberships + created_by)
  const { data: memberships } = await fetchAllRows<any>(() =>
    supabase
      .from('organization_memberships')
      .select('user_id, organization_id, role')
      .in('role', ['owner', 'org_owner'])
      .order('organization_id').order('user_id'),
  )

  const ownerOrgMap = new Map<string, any>()
  for (const m of memberships) {
    const org = orgById.get(String(m.organization_id))
    if (!org) continue
    const prev = ownerOrgMap.get(String(m.user_id))
    if (!prev || (isPaidPlan(org.plan_status) && !isPaidPlan(prev.plan_status))) {
      ownerOrgMap.set(String(m.user_id), org)
    }
  }
  for (const org of eligibleOrgs) {
    if (org.created_by && !ownerOrgMap.has(String(org.created_by))) {
      ownerOrgMap.set(String(org.created_by), org)
    }
  }

  const ownerIds = [...ownerOrgMap.keys()]
  if (!ownerIds.length) return stats

  // 3. Profiles ativos nos últimos 14 dias (filtro barato; recência exata de 7d vem de loadUserEntries)
  const cutoff14d = new Date(nowMs - 14 * 86400_000).toISOString()
  const { data: profiles } = await fetchAllRows<any>(() =>
    supabase
      .from('profiles')
      .select('user_id, full_name, referral_code, created_at, last_active_at')
      .in('user_id', ownerIds)
      .not('referral_code', 'is', null)
      .gte('last_active_at', cutoff14d)
      .order('user_id', { ascending: true }),
  )
  if (!profiles.length) return stats

  const activeUserIds = profiles.map((p: any) => String(p.user_id))
  const yearAgoIso = new Date(nowMs - 365 * 86400_000).toISOString()
  const celebFromIso = new Date(nowMs - 48 * 3600_000).toISOString()
  const celebToIso = new Date(nowMs - 20 * 3600_000).toISOString()

  const [prefsRes, histRes, celebRes, convRes] = await Promise.all([
    supabase.from('lifecycle_preferences').select('user_id, enable_celebrations').in('user_id', activeUserIds),
    fetchAllRows<any>(() =>
      supabase
        .from('lifecycle_events')
        .select('user_id, created_at, sent_at, status')
        .eq('moment_type', 'referral_nudge')
        .eq('channel', 'orchestrated')
        .in('user_id', activeUserIds)
        .gte('created_at', yearAgoIso)
        .order('id', { ascending: true }),
    ),
    supabase
      .from('lifecycle_events')
      .select('user_id, moment_type, payload, sent_at')
      .in('moment_type', ['dream_realized', 'debt_cleared'])
      .eq('channel', 'orchestrated')
      .eq('status', 'sent')
      .in('user_id', activeUserIds)
      .gte('sent_at', celebFromIso)
      .lte('sent_at', celebToIso),
    fetchAllRows<any>(() =>
      supabase
        .from('referrals')
        .select('referrer_user_id, reward_level')
        .eq('status', 'converted')
        .in('referrer_user_id', activeUserIds)
        .gte('converted_at', yearAgoIso)
        .order('id', { ascending: true }),
    ),
  ])

  const prefMap = new Map((prefsRes.data || []).map((p: any) => [String(p.user_id), p.enable_celebrations !== false]))
  const histByUser = new Map<string, any[]>()
  for (const h of histRes.data) {
    const list = histByUser.get(String(h.user_id)) || []
    list.push(h)
    histByUser.set(String(h.user_id), list)
  }
  const celebByUser = new Map<string, { kind: 'dream_realized' | 'debt_cleared'; factLabel: string }>()
  for (const c of celebRes.data || []) {
    const uid = String(c.user_id)
    if (celebByUser.has(uid)) continue
    if (c.moment_type === 'dream_realized' && c.payload?.goal_title) {
      celebByUser.set(uid, {
        kind: 'dream_realized',
        factLabel: `Ver *${String(c.payload.goal_title)}* sair do papel não é pouca coisa.`,
      })
    } else if (c.moment_type === 'debt_cleared' && c.payload?.series_label) {
      celebByUser.set(uid, {
        kind: 'debt_cleared',
        factLabel: `Quitar *${String(c.payload.series_label)}* tira um peso real dos ombros.`,
      })
    }
  }
  const levelByUser = new Map<string, number>()
  for (const r of convRes.data) {
    if ((r.reward_level ?? 0) > 0) {
      const uid = String(r.referrer_user_id)
      levelByUser.set(uid, (levelByUser.get(uid) || 0) + 1)
    }
  }

  const qualified: Array<{
    userId: string
    organizationId: string
    engagementScore: number
    payload: Record<string, unknown>
  }> = []

  for (const prof of profiles) {
    stats.scanned++
    const uid = String(prof.user_id)
    const org = ownerOrgMap.get(uid)
    if (!org) continue

    const entries = await loadUserEntries(supabase, uid, yearAgoIso, org.id)
    if (!entries) continue // erro de leitura: nunca supor zero (I.26)

    const everPaid = (await orgEverPaid(supabase, org.id)) === true
    const recentCeleb = celebByUser.get(uid) ?? null

    const res = evaluateReferralNudgeCandidate(
      {
        userId: uid,
        organizationId: String(org.id),
        org,
        isOwner: true,
        everPaid,
        profileCreatedAt: String(prof.created_at),
        totalEntries: entries.length,
        activeDays: new Set(entries.map((e) => brtDayKey(e.created_at))).size,
        lastEntryAt: entries[0]?.created_at ?? null,
        recentCelebration: recentCeleb,
        history: histByUser.get(uid) || [],
        referralCode: prof.referral_code ? String(prof.referral_code) : null,
        celebrationsEnabled: prefMap.get(uid) !== false,
      },
      now,
    )
    if (!res.eligible) continue
    stats.eligible++

    qualified.push({
      userId: uid,
      organizationId: String(org.id),
      engagementScore: res.engagementScore,
      payload: {
        first_name: firstName(prof.full_name),
        referral_code: String(prof.referral_code),
        trigger_kind: res.triggerKind,
        fact_line: recentCeleb?.factLabel ?? '',
        entries_count: entries.length,
        current_level: levelByUser.get(uid) ?? 0,
        ever_paid: everPaid,
      },
    })
  }

  const staggered = selectAndStaggerReferralNudges(qualified, now, MAX_REFERRAL_NUDGES_PER_DAY)
  for (const item of staggered) {
    const ok = await enqueueEvent(supabase, {
      user_id: item.userId,
      organization_id: item.organizationId,
      moment_type: 'referral_nudge',
      period_key: `ref-nudge-${today}`,
      payload: item.payload,
      scheduled_for: item.scheduledFor,
    })
    if (ok) stats.enqueued++
  }

  return stats
}

// ─────────────────────────────────────────────────────────────────────────────
// Detector: feature_discovery (Trilha "Descubra a Axia", flag desligada até aprovação)
// ─────────────────────────────────────────────────────────────────────────────
async function detectFeatureDiscovery(supabase: any): Promise<Record<string, unknown>> {
  const { data: flagRow } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', FEATURE_DISCOVERY_SETTING_KEY)
    .maybeSingle()
  if (!isFeatureDiscoveryEnabled(flagRow?.value)) {
    return { enabled: false, enqueued: 0 }
  }

  const now = new Date()
  const today = todayBRT()
  const weekAgoIso = new Date(now.getTime() - 7 * 86_400_000).toISOString()
  const entriesSinceIso = new Date(now.getTime() - 90 * 86_400_000).toISOString()
  const todayStartIso = `${today}T00:00:00-03:00`

  const [orgsRes, membershipsRes, profilesRes, prefsRes, limitsRes] = await Promise.all([
    fetchAllRows<any>(() =>
      supabase
        .from('organizations')
        .select('id, type, plan_status, trial_expires_at, expired_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until')
        .order('id'),
    ),
    fetchAllRows<any>(() =>
      supabase.from('organization_memberships').select('organization_id, user_id, role').order('organization_id').order('user_id'),
    ),
    fetchAllRows<any>(() =>
      supabase.from('profiles').select('user_id, full_name, phone').order('user_id'),
    ),
    fetchAllRows<any>(() =>
      supabase.from('lifecycle_preferences').select('user_id, enable_feature_tips').order('user_id'),
    ),
    fetchAllRows<any>(() =>
      supabase.from('plan_limits').select('plan_key, users_limit').order('plan_key'),
    ),
  ])
  const orgs = orgsRes.data
  const memberships = membershipsRes.data
  const profiles = profilesRes.data
  const prefs = prefsRes.data
  const limits = limitsRes.data

  const profileByUser = new Map<string, any>(profiles.map((p: any) => [String(p.user_id), p]))
  const tipsEnabledByUser = new Map<string, boolean>(prefs.map((p: any) => [String(p.user_id), p.enable_feature_tips !== false]))
  const seatsByPlan = new Map<string, number>(limits.map((l: any) => [String(l.plan_key), Number(l.users_limit ?? 1)]))
  const memberCountByOrg = new Map<string, number>()
  const ownersByOrg = new Map<string, string[]>()
  for (const m of memberships) {
    const oid = String(m.organization_id)
    memberCountByOrg.set(oid, (memberCountByOrg.get(oid) ?? 0) + 1)
    if (m.role === 'owner') {
      const list = ownersByOrg.get(oid) ?? []
      list.push(String(m.user_id))
      ownersByOrg.set(oid, list)
    }
  }

  let enqueued = 0
  let evaluated = 0

  for (const org of orgs) {
    if (enqueued >= FEATURE_DISCOVERY_DAILY_CAP) break
    if (org.expired_at) continue
    const state = resolveAccessState(org, now)
    if (state !== 'active' && state !== 'trial' && state !== 'lifetime') continue
    const audience: 'paid' | 'trial' = state === 'trial' ? 'trial' : 'paid'

    const ownerIds = ownersByOrg.get(String(org.id)) ?? []
    if (!ownerIds.length) continue

    const ownerId = ownerIds[0]
    const prof = profileByUser.get(ownerId)
    if (!prof?.phone) continue
    if (tipsEnabledByUser.get(ownerId) === false) continue

    evaluated++

    const [
      pastEventsRes,
      mediaTurnsRes,
      memoriesRes,
      cards,
      calEvents,
      scores,
      goals,
      budgets,
      pdfCalls,
      entries,
    ] = await Promise.all([
      fetchAllRows<any>(() =>
        supabase
          .from('lifecycle_events')
          .select('moment_type, status, payload, created_at, sent_at')
          .eq('user_id', ownerId)
          .in('status', ['sent', 'queued'])
          .order('id'),
      ),
      fetchAllRows<any>(() =>
        supabase
          .from('units_debit_log')
          .select('operation')
          .eq('organization_id', org.id)
          .in('operation', ['turn_resolve_audio', 'turn_resolve_image', 'parse-invoice-pdf', 'ocr-receipt'])
          .order('id'),
      ),
      fetchAllRows<any>(() =>
        supabase
          .from('whatsapp_turn_memory')
          .select('action')
          .eq('organization_id', org.id)
          .in('action', ['editar', 'consultar'])
          .order('id'),
      ),
      supabase.from('credit_cards').select('id, name').eq('organization_id', org.id).limit(5),
      supabase.from('calendar_events').select('id').eq('organization_id', org.id).limit(1),
      supabase.from('score_axia_monthly').select('id').eq('organization_id', org.id).limit(1),
      supabase.from('goals').select('id').eq('organization_id', org.id).limit(1),
      supabase.from('budgets').select('id').eq('organization_id', org.id).limit(1),
      supabase.from('contas_pagar').select('id').eq('organization_id', org.id).not('credit_card_id', 'is', null).not('source_message_id', 'is', null).limit(1),
      loadUserEntries(supabase, ownerId, entriesSinceIso, org.id),
    ])

    // Exige pelo menos 1 lançamento para não atropelar boas-vindas antes do 1º uso.
    if (!entries || !entries.length) continue

    const pastEvents = pastEventsRes.data
    const mediaTurns = mediaTurnsRes.data
    const memories = memoriesRes.data

    const sentTips = pastEvents.filter((e: any) => e.moment_type === 'feature_discovery')
    const sentKeys = sentTips.map((e: any) => String(e.payload?.feature_key ?? '')).filter(Boolean)
    const lastTipAt = sentTips
      .map((e: any) => String(e.sent_at || e.created_at || ''))
      .filter(Boolean)
      .sort()
      .at(-1) ?? null

    const PRIORITY_MOMENTS = new Set(['dream_realized', 'debt_cleared', 'referral_nudge', 'micro_win_week', 'wrapped_anniversary', 'user_birthday'])
    const ONBOARDING_MOMENTS = new Set(['welcome_d0', 'tour_d1', 'onboarding_d2_value_tip', 'discover_dreams_d3', 'onboarding_d7_summary'])
    const hadPriorityMessageThisWeek = pastEvents.some((e: any) => PRIORITY_MOMENTS.has(e.moment_type) && String(e.created_at) >= weekAgoIso)
    const hadOnboardingToday = pastEvents.some((e: any) => ONBOARDING_MOMENTS.has(e.moment_type) && String(e.created_at) >= todayStartIso)

    const ops = new Set(mediaTurns.map((m: any) => String(m.operation)))
    const acts = new Set(memories.map((m: any) => String(m.action)))
    const planSeats = seatsByPlan.get(String(org.plan_status || 'pessoal')) ?? 1
    const currentMembers = memberCountByOrg.get(String(org.id)) ?? 1
    const isCoupleOrCompany = org.type === 'company' || ['casal', 'casal_plus', 'pf_casal'].includes(String(org.plan_status || ''))

    const facts: FeatureUsageFacts = {
      usedAudio: ops.has('turn_resolve_audio'),
      usedPhoto: ops.has('turn_resolve_image') || ops.has('ocr-receipt'),
      hasCalendarEvent: (calEvents.data?.length ?? 0) > 0,
      usedConversationalEdit: acts.has('editar'),
      hasCreditCard: (cards.data?.length ?? 0) > 0,
      usedCardViaWa: (pdfCalls.data?.length ?? 0) > 0,
      hasScoreSnapshot: (scores.data?.length ?? 0) > 0,
      usedFinancialQuery: acts.has('consultar'),
      hasGoal: (goals.data?.length ?? 0) > 0,
      hasBudget: (budgets.data?.length ?? 0) > 0,
      usedPdfImport: ops.has('parse-invoice-pdf'),
      freeSeats: Math.max(0, planSeats - currentMembers),
      isCoupleOrCompany,
    }

    const pick = selectNextFeatureTip({
      audience,
      facts,
      sentFeatureKeys: sentKeys,
      lastFeatureTipAt: lastTipAt,
      hadPriorityMessageThisWeek,
      hadOnboardingToday,
      now,
    })
    if (!pick.eligible || !pick.featureKey) continue

    // Categoria mais usada do espaço para personalizar exemplos com fatos reais.
    const catCounts = new Map<string, number>()
    for (const e of entries) {
      const c = String((e as any).category || '').trim()
      if (c && c !== 'outros') catCounts.set(c, (catCounts.get(c) ?? 0) + 1)
    }
    const topCategory = [...catCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

    const ok = await enqueueEvent(supabase, {
      user_id: ownerId,
      organization_id: String(org.id),
      moment_type: 'feature_discovery',
      period_key: `feature-tip:${pick.featureKey}`,
      payload: {
        first_name: firstName(prof.full_name),
        feature_key: pick.featureKey,
        sub_variant: pick.subVariant ?? null,
        top_category: topCategory,
        card_name: cards.data?.[0]?.name ?? null,
      },
      scheduled_for: new Date(now.getTime() + enqueued * 10 * 60_000).toISOString(),
    })
    if (ok) enqueued++
  }

  return { enabled: true, evaluated, enqueued }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP handler
// ─────────────────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const url = new URL(req.url)
  const job = url.searchParams.get('job') || 'all'

  try {
    const stats: Record<string, any> = {}

    if (job === 'all' || job === 'birthday') {
      stats.birthday = await detectBirthdays(supabase)
    }
    if (job === 'all' || job === 'wrapped') {
      stats.wrapped = await detectWrapped(supabase)
    }
    if (job === 'all' || job === 'reunion') {
      stats.reunion = await detectReunion(supabase)
    }
    if (job === 'all' || job === 'farewell') {
      stats.farewell = await detectFarewell(supabase)
    }
    if (job === 'all' || job === 'billing_recovery') {
      stats.billing_recovery = await detectBillingRecovery(supabase)
      stats.trial_ending = await detectTrialEnding(supabase)
    }
    if (job === 'all' || job === 'referrals') {
      stats.referral_releases = await releaseDueReferralRewards(supabase)
      stats.referral_nudges = await detectReferralNudges(supabase)
    }
    if (job === 'all' || job === 'expired_trial_winback') {
      stats.expired_trial_winback = await detectExpiredTrialWinback(supabase)
    }
    if (job === 'all' || job === 'feature_discovery') {
      stats.feature_discovery = await detectFeatureDiscovery(supabase)
    }
    if (job === 'all' || job === 'margin_calibration') {
      stats.currency_calibration = await runDailyCurrencyAndUnitCalibration(supabase)
      stats.margin_suggestions = await runMonthlyMarginSuggestions(supabase, {
        force: job === 'margin_calibration',
      })
    }

    if (!Object.keys(stats).length) {
      return new Response(JSON.stringify({ ok: false, error: 'unknown job' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ ok: true, job, stats }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    console.error('lifecycle-scheduler error:', err)
    return new Response(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }
})
