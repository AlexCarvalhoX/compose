import { runAgendaReminders } from './agendaReminders.ts'
import { maskPhone } from '../_shared/logMask.ts'
import { drainAgendaGoogleSync } from './agendaGoogleSync.ts'
import { dueReminderStep } from './dueReminderStep.ts'
import { sendAppEmail } from '../_shared/appEmail.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { todayBRT, toDateStringBRT, mondayOfWeekBRT, sundayOfWeekBRT } from '../_shared/dateUtils.ts'
import { fetchAllRows } from '../_shared/fetchAllRows.ts'
import { groupInvoiceRows } from '../_shared/spendDate.ts'
import { groupSpendRows, isWeekPurchase } from '../_shared/spendDate.ts'
import { getOrgCategories } from '../_shared/categories.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { resolveMessageEligibility } from '../_shared/lifecycle/eligibility.ts'
import { resolveWeeklySummaryRecipient } from '../_shared/weeklySummaryRecipient.ts'
import { buildEvolutionEndpoint } from '../_shared/evolutionUrl.ts'
import { phoneVariantsForLookup } from '../_shared/phoneNormalize.ts'
import { billDigest, type DigestItem } from '../_shared/push/copy.ts'
import { humanizeTaxonomyLabel } from '../_shared/whatsapp/textPolish.ts'
import { aiConsentCloserLine, aiConsentUnverifiedCloserLine, CONSENT_NOTICE_VERSION } from '../_shared/whatsapp/consentNotice.ts'
import { markConsentAsked } from '../_shared/whatsapp/consentReply.ts'
import {
  MONDAY_OPENERS, FRIDAY_OPENERS, MONDAY_CLOSERS, FRIDAY_CLOSERS,
  MONDAY_CONTEXT_EMPTY, MONDAY_FAREWELLS, PENDING_INVITE, PENDING_LINKS,
  FRIDAY_CONTEXT_POSITIVE, FRIDAY_CONTEXT_NEGATIVE, FRIDAY_CONTEXT_NEUTRAL,
  hashSeed, pickWithHistory, extractUsedIndices, renderOverdueBlock,
  renderRealizedBlock, renderWeekendAheadBlock, renderWeekendPastBlock,
  withName, renderCardBlock, renderTopCategories, renderDominantItem, renderWeekList, renderWeekReading, renderOverdueShort,
  FRIDAY_CONTEXT_QUIET, FRIDAY_EMPTY,

} from '../_shared/weeklySummaryCopy.ts'

/** Soma dias a uma data ISO (YYYY-MM-DD) sem cair em fuso. */
function addDaysStr(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + days)
  return dt.toISOString().slice(0, 10)
}

async function groupInvoicesDue(supabase: any, rows: any[]) {
  const ids = [...new Set(rows.map((r) => r.credit_card_id).filter(Boolean))]
  const names = new Map<string, string>()
  if (ids.length) {
    const { data, error } = await supabase.from('credit_cards').select('id, name').in('id', ids)
    if (error) throw new Error(`monday_read_failed:${error.message}`)
    for (const c of data || []) names.set(c.id, String(c.name || '').trim())
  }
  return groupInvoiceRows(rows, names)
}

/**
 * Auditoria 14/08 — atraso de verdade vs. parcela retroativa.
 *
 * Uma parcela cujo vencimento é ANTERIOR à criação do próprio lançamento
 * nunca existiu como cobrança: é retroativo gerado ao criar a recorrência.
 * Contar isso como atraso é mentir pro usuário. O resto é partido em duas
 * faixas: até 90 dias (cobrável agora) e mais antigo (histórico).
 */
export function splitOverdue(
  rows: Array<{ valor: number | string; data_vencimento: string; created_at?: string | null }>,
  cutoff90: string,
): { recentTotal: number; recentCount: number; oldTotal: number; oldCount: number; ghostCount: number } {
  let recentTotal = 0, recentCount = 0, oldTotal = 0, oldCount = 0, ghostCount = 0
  for (const r of rows || []) {
    const criado = r.created_at ? String(r.created_at).slice(0, 10) : null
    if (criado && r.data_vencimento < criado) { ghostCount++; continue }
    const v = Number(r.valor)
    if (r.data_vencimento >= cutoff90) { recentTotal += v; recentCount++ }
    else { oldTotal += v; oldCount++ }
  }
  return { recentTotal, recentCount, oldTotal, oldCount, ghostCount }
}


// Build a dynamic slug map from org categories, with accent-stripping fallback
async function buildCategorySlugMap(supabase: any, orgId: string): Promise<Record<string, string>> {
  try {
    const { data } = await supabase.rpc('get_categories_for_org', { p_org_id: orgId })
    const map: Record<string, string> = {}
    for (const c of (data || [])) {
      const slug = c.slug || c.nome.toLowerCase()
      map[c.nome.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '_')] = slug
      map[slug] = slug
    }
    return map
  } catch {
    return {}
  }
}

const normalizeCategory = (str: string, slugMap: Record<string, string> = {}): string => {
  const key = str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '_')
  return slugMap[key] || key
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  // Autoteste do cadastro em toda faixa (07/12/19h): cria e desfaz um espaço de
  // cada tipo; se quebrar, a equipe recebe alerta antes do cliente (dez/2026).
  try {
    const st = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    await st.rpc('signup_selftest_alert')
  } catch (e) { console.warn('[send-reminders] signup selftest failed', e instanceof Error ? e.message : e) }

  // Lembrete de confirmação de e-mail: no máximo 2 na vida (2h e 48h), nas faixas 07/12/19h.
  try {
    const adm = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    const pub = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!)
    await adm.rpc('alert_invalid_signup_emails')
    const { data: due } = await adm.rpc('unconfirmed_signup_reminders_due')
    for (const d of (due ?? []) as Array<{ user_id: string; email: string; step: number }>) {
      const { error } = await pub.auth.resend({ type: 'signup', email: d.email, options: { emailRedirectTo: 'https://app-axia.com.br/auth' } })
      if (error) {
        console.warn('[send-reminders] confirm resend failed', { step: d.step, message: error.message })
      }
      await adm.from('funnel_events').insert({
        user_id: d.user_id,
        event_type: `confirm_reminder_${d.step}`,
        metadata: error ? { ok: false, error: error.message } : { ok: true },
      })
    }
  } catch (e) { console.warn('[send-reminders] confirm reminders failed', e instanceof Error ? e.message : e) }

  // Resumo diário do funil de cadastro para a equipe: só na faixa das 07h BRT
  // (10 UTC) e só na chamada de faixas (sem corpo `kind`). Falha não derruba os lembretes.
  if (new Date().getUTCHours() === 10) {
    try {
      const raw = await req.clone().text()
      if (!raw || !JSON.parse(raw)?.kind) {
        const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
        await admin.rpc('signup_funnel_daily_digest')
      }
    } catch (e) { console.warn('[send-reminders] funnel digest failed', e instanceof Error ? e.message : e) }
  }


  try {
    // Parse body — presence of `kind` switches to weekly-summary mode.
    let bodyKind: 'monday_ahead' | 'friday_close' | null = null
    let orgIdsFilter: string[] | null = null
    try {
      const raw = await req.clone().text()
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed?.kind === 'monday_ahead' || parsed?.kind === 'friday_close') {
          bodyKind = parsed.kind
        }
        if (Array.isArray(parsed?.organization_ids) && parsed.organization_ids.length > 0) {
          orgIdsFilter = parsed.organization_ids.filter((x: unknown) => typeof x === 'string')
        }
      }
    } catch { /* body optional */ }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const today = new Date()
    const threeDaysFromNow = new Date(today)
    // Move I.35 — régua: D-7 (contas >= R$300), véspera, dia e D+1 (uma vez).
    threeDaysFromNow.setDate(threeDaysFromNow.getDate() + 7)
    const yesterday = new Date(today)
    yesterday.setDate(yesterday.getDate() - 1)
    const yesterdayStr = toDateStringBRT(yesterday)

    const todayStr = todayBRT()
    const futureStr = toDateStringBRT(threeDaysFromNow)


    // ====== PART 1: In-app + push notifications for due payables/receivables (skipped on weekly-summary invocations) ======
    const [contasPagarResult, contasReceberResult] = bodyKind
      ? [{ data: [] as any[], error: null }, { data: [] as any[], error: null }]
      : await Promise.all([
          supabase
            .from('contas_pagar')
            .select('id, descricao, valor, data_vencimento, user_id, organization_id')
            .in('status', ['pendente', 'vencido'])
            .is('credit_card_id', null)
            .lte('data_vencimento', futureStr)
            .gte('data_vencimento', yesterdayStr),
          supabase
            .from('contas_receber')
            .select('id, descricao, valor, data_vencimento, user_id, organization_id')
            .in('status', ['pendente'])
            .lte('data_vencimento', futureStr)
            .gte('data_vencimento', yesterdayStr),
        ])

    if (contasPagarResult.error) {
      console.error('Error fetching contas_pagar:', contasPagarResult.error)
      return new Response(JSON.stringify({ error: contasPagarResult.error.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    if (contasReceberResult.error) {
      console.error('Error fetching contas_receber:', contasReceberResult.error)
      return new Response(JSON.stringify({ error: contasReceberResult.error.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    let created = 0
    const pushSent = { ok: 0, failed: 0 }

    /**
     * Acumulador do digest: um push por usuário/tipo/urgência, em vez de um
     * push por conta (que estourava o teto diário e descartava o resto).
     */
    type DigestBucket = { userId: string; kind: 'pagar' | 'receber'; when: 'hoje' | 'amanha'; items: DigestItem[] }
    const digestBuckets = new Map<string, DigestBucket>()

    function pushToDigest(
      userId: string,
      kind: 'pagar' | 'receber',
      when: 'hoje' | 'amanha',
      item: DigestItem,
    ) {
      const key = `${userId}:${kind}:${when}`
      const bucket = digestBuckets.get(key) ?? { userId, kind, when, items: [] }
      bucket.items.push(item)
      digestBuckets.set(key, bucket)
    }

    // Antecedência escolhida por espaço (week | eve | day). Sem linha = week.
    const dueOrgIds = [...new Set([
      ...(contasPagarResult.data || []).map((c: any) => c.organization_id),
      ...(contasReceberResult.data || []).map((c: any) => c.organization_id),
    ].filter(Boolean))]
    const modeByOrg = new Map<string, string>()
    if (dueOrgIds.length > 0) {
      const { data: modes } = await supabase
        .from('whatsapp_reminder_preferences')
        .select('organization_id, due_reminder_mode')
        .in('organization_id', dueOrgIds)
      for (const m of modes ?? []) modeByOrg.set((m as any).organization_id, (m as any).due_reminder_mode ?? 'week')
    }

    async function processDueItem(
      conta: any,
      kind: 'pagar' | 'receber',
    ) {
      const vencDate = new Date(conta.data_vencimento + 'T00:00:00')
      const diffDays = Math.ceil((vencDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24))

      const { data: existing } = await supabase
        .from('notifications')
        .select('id')
        .eq('user_id', conta.user_id)
        .eq('type', 'reminder')
        .ilike('message', `%${conta.descricao}%`)
        .gte('created_at', todayStr)
        .limit(1)

      if (existing && existing.length > 0) return

      const valorFormatted = Number(conta.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
      const mode = modeByOrg.get(conta.organization_id) ?? 'week'
      const plan = dueReminderStep(diffDays, Number(conta.valor), mode)
      if (plan === 'skip') return
      if (plan === 'week' || plan === 'overdue') {
        const isPagar = kind === 'pagar'
        const title = plan === 'week'
          ? (isPagar ? '📅 Vence na semana que vem' : '💰 Entra na semana que vem')
          : (isPagar ? '⏰ Venceu ontem e segue em aberto' : '⏰ Previsto para ontem e segue em aberto')
        const message = plan === 'week'
          ? `"${conta.descricao}" de ${valorFormatted} ${isPagar ? 'vence' : 'está previsto para'} dia ${conta.data_vencimento.slice(8, 10)}/${conta.data_vencimento.slice(5, 7)}.`
          : `"${conta.descricao}" de ${valorFormatted} ${isPagar ? 'venceu ontem. Se já pagou, é só me avisar pelo WhatsApp e eu dou baixa.' : 'estava previsto para ontem. Se já recebeu, é só me avisar pelo WhatsApp e eu atualizo.'}`
        const { error: insErr } = await supabase.from('notifications').insert({
          user_id: conta.user_id, organization_id: conta.organization_id, title, message, type: 'reminder',
        })
        if (insErr) { console.error('Error creating notification:', insErr); return }
        created++
        try {
          await supabase.functions.invoke('send-push', {
            body: {
              user_id: conta.user_id, title, body: message, category: 'reminders',
              dedup_key: `reminder-${plan}:${conta.id}`,
              data: { route: isPagar ? '/contas-pagar' : '/contas-receber' },
            },
          })
        } catch (e) { console.warn('[send-reminders] step push failed', String(e)) }
        return
      }

      let title: string
      let message: string
      // Push só em D-1 e no dia do vencimento (evita ruído). D+2 em diante
      // continua virando notificação in-app, sem push.
      // Push só em D-1 e no dia do vencimento; o resto vira só notificação in-app.
      let pushWhen: 'hoje' | 'amanha' | null = null

      if (kind === 'pagar') {
        if (diffDays === 0) {
          title = '📅 Conta vence hoje'
          message = `"${conta.descricao}" de ${valorFormatted} vence hoje. Quando pagar, é só me avisar.`
          pushWhen = 'hoje'
        } else if (diffDays === 1) {
          title = '📅 Conta vence amanhã'
          message = `"${conta.descricao}" de ${valorFormatted} vence amanhã.`
          pushWhen = 'amanha'
        } else {
          title = `📅 Conta vence em ${diffDays} dias`
          message = `"${conta.descricao}" de ${valorFormatted} vence dia ${conta.data_vencimento.slice(8, 10)}/${conta.data_vencimento.slice(5, 7)}.`
        }
      } else {
        if (diffDays === 0) {
          title = '💰 Recebimento previsto para hoje'
          message = `"${conta.descricao}" de ${valorFormatted} está previsto para hoje. Quando receber, é só me avisar.`
          pushWhen = 'hoje'
        } else if (diffDays === 1) {
          title = '💰 Recebimento previsto para amanhã'
          message = `"${conta.descricao}" de ${valorFormatted} está previsto para amanhã.`
          pushWhen = 'amanha'
        } else {
          title = `💰 Recebimento previsto em ${diffDays} dias`
          message = `"${conta.descricao}" de ${valorFormatted} está previsto para dia ${conta.data_vencimento.slice(8, 10)}/${conta.data_vencimento.slice(5, 7)}.`
        }
      }


      const { error: insertError } = await supabase
        .from('notifications')
        .insert({
          user_id: conta.user_id,
          organization_id: conta.organization_id,
          title,
          message,
          type: 'reminder',
        })

      if (insertError) {
        console.error('Error creating notification:', insertError)
        return
      }

      created++

      // Push entra no digest do usuário; envio acontece depois do loop.
      if (!pushWhen) return
      pushToDigest(conta.user_id, kind, pushWhen, {
        descricao: conta.descricao,
        valor: Number(conta.valor),
        overdue: diffDays < 0,
      })
    }

    const allDueItems = [
      ...(contasPagarResult.data || []).map((c: any) => ({ ...c, kind: 'pagar' as const })),
      ...(contasReceberResult.data || []).map((c: any) => ({ ...c, kind: 'receber' as const })),
    ]

    for (const item of allDueItems) {
      await processDueItem(item, item.kind)
    }

    // ====== PART 1.5: envio dos digests (um push por usuário/tipo/urgência) ======
    // "hoje" tem precedência: se o usuário tem contas vencendo hoje e amanhã,
    // só a urgência de hoje sai — amanhã entra no digest do dia seguinte.
    const hasTodayBucket = new Set(
      [...digestBuckets.values()].filter((b) => b.when === 'hoje').map((b) => `${b.userId}:${b.kind}`),
    )

    for (const bucket of digestBuckets.values()) {
      if (bucket.when === 'amanha' && hasTodayBucket.has(`${bucket.userId}:${bucket.kind}`)) continue
      if (bucket.items.length === 0) continue

      const copy = billDigest(bucket.kind, bucket.when, bucket.items)
      // Move I.35 — véspera não é engolida: quando hoje e amanhã coincidem,
      // o aviso de amanhã viaja junto no mesmo push (antes sumia até o dia).
      if (bucket.when === 'hoje') {
        const tomorrow = digestBuckets.get(`${bucket.userId}:${bucket.kind}:amanha`)
        if (tomorrow && tomorrow.items.length > 0) {
          const tTotal = tomorrow.items.reduce((s, i) => s + Number(i.valor || 0), 0)
          const brl = tTotal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
          const extra = tomorrow.items.length === 1
            ? ` Amanhã: ${tomorrow.items[0].descricao} ${brl}.`
            : ` Amanhã: mais ${tomorrow.items.length} (${brl}).`
          copy.body = `${copy.body}${extra}`.slice(0, 178)
        }
      }
      const route = bucket.kind === 'pagar' ? '/contas-pagar' : '/contas-receber'
      try {
        const { data: pushResult } = await supabase.functions.invoke('send-push', {
          body: {
            user_id: bucket.userId,
            title: copy.title,
            body: copy.body,
            category: 'reminders',
            dedup_key: `reminder-digest:${bucket.kind}:${bucket.when}:${bucket.userId}:${todayStr}`,
            data: { route },
            items_count: bucket.items.length,
          },
        })
        if (pushResult?.ok) {
          pushSent.ok++
        } else {
          pushSent.failed++
          console.warn('[send-reminders] digest push failed:', pushResult?.reason)
        }
      } catch (pushErr) {
        pushSent.failed++
        console.warn('[send-reminders] digest push error:', pushErr instanceof Error ? pushErr.message : pushErr)
      }
    }

    // ====== PART 1b (Move I.43): compromissos da agenda Axia — mesmos horários ======
    if (!bodyKind) {
      try {
        const syncStats = await drainAgendaGoogleSync(supabase, async (userId, text) => {
          await supabase.functions.invoke('send-push', {
            body: { user_id: userId, title: '🗓️ Google Agenda', body: text.replace(/\*/g, '').slice(0, 178), category: 'reminders', dedup_key: `agenda-sync-gaveup:${userId}:${text.length}`, data: { route: '/configuracoes?tab=google-agenda' } },
          })
        })
        console.log('[agenda-google-sync]', JSON.stringify(syncStats))
        const agendaStats = await runAgendaReminders(supabase)
        console.log('[agenda-reminders]', JSON.stringify(agendaStats))
      } catch (e) {
        console.warn('[agenda-reminders] failed', e instanceof Error ? e.message : e)
      }
    }

    // ====== PART 2: Weekly WhatsApp summary (fires only from weekly cron with body.kind) ======
    let whatsappSent = 0
    const weeklyStats = {
      eligible_orgs: 0,
      skipped_not_eligible: 0,
      skipped_no_owner: 0,
      skipped_no_phone: 0,
      skipped_no_instance: 0,
      already_sent: 0,
      send_failed: 0,
      sent: 0,
      used_default_instance: 0,
      push_sent: 0,
      push_failed: 0,
      push_no_user: 0,
    }
    const skippedNoInstanceOrgs: Array<{ orgId: string; recipientSource: string | null }> = []
    const skipReasons: Array<{ orgId: string; reason: string }> = []
    const runStartedAt = new Date().toISOString()
    let globalInstanceCache: string | null | undefined = undefined
    const getGlobalInstance = async (): Promise<string | null> => {
      if (globalInstanceCache !== undefined) return globalInstanceCache
      const { data } = await supabase
        .from('message_queue')
        .select('instance_name')
        .not('instance_name', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
      globalInstanceCache = (data?.[0]?.instance_name as string | null | undefined) ?? null
      return globalInstanceCache as string | null
    }

    const brasiliaOffset = -3 * 60
    const brasiliaDate = new Date(today.getTime() + brasiliaOffset * 60 * 1000)

    if (bodyKind) {
      // ISO week key for idempotent dedup (org_id + kind + iso_week)
      const isoWeekKey = (() => {
        const d = new Date(Date.UTC(brasiliaDate.getUTCFullYear(), brasiliaDate.getUTCMonth(), brasiliaDate.getUTCDate()))
        const dayNum = d.getUTCDay() || 7
        d.setUTCDate(d.getUTCDate() + 4 - dayNum)
        const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
        const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7)
        return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
      })()

      const notifType = bodyKind === 'monday_ahead' ? 'whatsapp_weekly_monday' : 'whatsapp_weekly_friday'

      const windowStartStr = mondayOfWeekBRT(today)
      const windowEndStr = sundayOfWeekBRT(today)

      const fmtDDMM = (iso: string) => {
        const [_, m, d] = iso.split('-')
        return `${d}/${m}`
      }

      let prefsQuery = supabase
        .from('whatsapp_reminder_preferences')
        .select('organization_id')
        .eq('enabled', true)
      if (orgIdsFilter && orgIdsFilter.length > 0) {
        prefsQuery = prefsQuery.in('organization_id', orgIdsFilter)
      }
      const { data: prefs, error: prefsError } = await prefsQuery

      if (prefsError) console.error('Error fetching reminder prefs:', prefsError)

      // Frente 3 — telemetria de ENTRADA do bloco weekly.
      // Sem isso, um cold-boot que mata a função antes do laço vira "succeeded" fantasma.
      console.log('[weekly-summary] start', JSON.stringify({
        kind: bodyKind,
        iso_week: isoWeekKey,
        window: `${windowStartStr}..${windowEndStr}`,
        prefs_count: (prefs || []).length,
        filtered: !!orgIdsFilter,
        started_at: runStartedAt,
      }))

      const evolutionApiUrl = Deno.env.get('EVOLUTION_API_URL')
      const evolutionApiKey = Deno.env.get('EVOLUTION_API_KEY')
      const evolutionDefaultInstance = Deno.env.get('EVOLUTION_DEFAULT_INSTANCE')

      for (const pref of (prefs || [])) {
        try {
          const orgId = pref.organization_id

          // Elegibilidade: informe operacional só pra planos ativos (paid/trial vigente)
          const elig = await resolveMessageEligibility({ supabase, organizationId: orgId, category: 'operational' })
          if (!elig.eligible) {
            weeklyStats.skipped_not_eligible++
            const reason = `not_eligible_${elig.reason}`
            skipReasons.push({ orgId, reason })
            console.log('[weekly-summary] skipped', { orgId, reason, planStatus: elig.planStatus })
            continue
          }
          weeklyStats.eligible_orgs++

          // Dedup: already sent this kind this ISO week?
          const { data: alreadySent } = await supabase
            .from('notifications')
            .select('id')
            .eq('organization_id', orgId)
            .eq('type', notifType)
            .ilike('message', `%${isoWeekKey}%`)
            .limit(1)

          if (alreadySent && alreadySent.length > 0) {
            weeklyStats.already_sent++
            skipReasons.push({ orgId, reason: 'already_sent' })
            console.log('[weekly-summary] skipped', { orgId, reason: 'already_sent', week: isoWeekKey })
            continue
          }

          const recipientResult = await resolveWeeklySummaryRecipient(supabase, orgId)
          if (!recipientResult.recipient) {
            if (recipientResult.reason === 'no_owner') weeklyStats.skipped_no_owner++
            if (recipientResult.reason === 'no_phone') weeklyStats.skipped_no_phone++
            skipReasons.push({ orgId, reason: recipientResult.reason || 'no_recipient' })
            console.log('[weekly-summary] skipped', { orgId, reason: recipientResult.reason })
            continue
          }
          const ownerUserId = recipientResult.recipient.userId
          const ownerPhone = recipientResult.recipient.phone

          // Instance lookup: tenta pelo telefone; fallback por qualquer msg da org
          let instanceName: string | null = null
          const { canonical: wkCanonical, legacy: wkLegacy } = phoneVariantsForLookup(ownerPhone)
          const wkPhoneVariants = Array.from(new Set([ownerPhone, wkCanonical, ...wkLegacy].filter(Boolean)))
          const { data: lastMsg } = await supabase
            .from('message_queue')
            .select('instance_name')
            .in('phone', wkPhoneVariants)
            .not('instance_name', 'is', null)
            .order('created_at', { ascending: false })
            .limit(1)
          instanceName = lastMsg?.[0]?.instance_name ?? null

          if (!instanceName) {
            const { data: anyOrgMsg } = await supabase
              .from('message_queue')
              .select('instance_name')
              .eq('organization_id', orgId)
              .not('instance_name', 'is', null)
              .order('created_at', { ascending: false })
              .limit(1)
            instanceName = anyOrgMsg?.[0]?.instance_name ?? null
          }

          let usedGlobalInstance = false
          if (!instanceName) {
            const globalInst = await getGlobalInstance()
            if (globalInst) {
              instanceName = globalInst
              usedGlobalInstance = true
            }
          }

          let usedDefaultInstance = false
          if (!instanceName && evolutionDefaultInstance) {
            instanceName = evolutionDefaultInstance
            usedDefaultInstance = true
            weeklyStats.used_default_instance++
            console.log('[weekly-summary] no_instance_used_default_fallback', { orgId, defaultInstance: evolutionDefaultInstance })
          }

          const formatBRL = (v: number) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
          let msg = ''
          // Primeiro nome de quem recebe (voz da Axia: sempre pessoal).
          const { data: recProf } = await supabase.from('profiles').select('full_name, ai_consent_at, ai_consent_declined_at, phone_verified_at').eq('user_id', ownerUserId).maybeSingle()
          // Quem ainda não decidiu sobre a IA não é convidado a escrever: o fecho
          // vira o pedido do "sim" (leitura falha = fecho normal, nunca pedido às cegas).
          const undecidedAi = !!recProf && !recProf.ai_consent_at && !recProf.ai_consent_declined_at
          // "Responda *1*" só para número confirmado (o banco recusa o aceite dos demais).
          const needsAiConsent = undecidedAi && !!recProf.phone_verified_at
          const needsPhoneConfirm = undecidedAi && !recProf.phone_verified_at
          const recipientName = String(recProf?.full_name || '').trim().split(/\s+/)[0] || null

          // Histórico de últimas 8 semanas pra evitar repetir opener/closer/contexto
          const { data: recentNotifs } = await supabase
            .from('notifications')
            .select('message')
            .eq('organization_id', orgId)
            .eq('type', notifType)
            .order('created_at', { ascending: false })
            .limit(8)
          const recentMsgs = (recentNotifs || []).map((n: any) => String(n.message || ''))
          const usedOp = extractUsedIndices(recentMsgs, 'op')
          const usedCl = extractUsedIndices(recentMsgs, 'cl')
          const usedCtx = extractUsedIndices(recentMsgs, 'ctx')
          const seed = hashSeed(`${orgId}:${isoWeekKey}`)

          let opIdx = -1, clIdx = -1, ctxIdx = -1
          // Frente 6 — flags de pendências (usado no push CTA + telemetria)
          let hasPendingBills = false
          let hasPendingReceivables = false

          if (bodyKind === 'monday_ahead') {
            // Leitura completa (fetchAllRows) e falha = espaço fica sem resumo
            // nesta rodada; nunca "semana vazia" por consulta que não voltou.
            const all = async (q: () => any): Promise<any[]> => {
              const { data, error } = await fetchAllRows<any>(q)
              if (error) throw new Error(`monday_read_failed:${error.message || error}`)
              return data
            }
            const NOT_INVOICE = 'invoice_unlinked.is.null,invoice_unlinked.eq.false'
            // Contas avulsas: sem cartão E fora de fatura sem cartão.
            const contasPagar = await all(() => supabase
              .from('contas_pagar')
              .select('id, descricao, valor, data_vencimento')
              .eq('organization_id', orgId)
              .in('status', ['pendente', 'vencido'])
              .is('credit_card_id', null).or(NOT_INVOICE)
              .gte('data_vencimento', windowStartStr)
              .lte('data_vencimento', windowEndStr)
              .order('data_vencimento', { ascending: true }).order('id'))

            const contasReceber = await all(() => supabase
              .from('contas_receber')
              .select('id, descricao, valor, data_vencimento')
              .eq('organization_id', orgId)
              .in('status', ['pendente'])
              .gte('data_vencimento', windowStartStr)
              .lte('data_vencimento', windowEndStr)
              .order('data_vencimento', { ascending: true }).order('id'))

            // Fatura que vence na semana: UMA linha por cartão (ou "Fatura sem
            // cartão"), pelo líquido (estorno desconta). Nunca uma linha por compra.
            const invoiceDueRows = await all(() => supabase
              .from('contas_pagar')
              .select('id, valor, data_vencimento, credit_card_id')
              .eq('organization_id', orgId)
              .in('status', ['pendente', 'vencido'])
              .or('credit_card_id.not.is.null,invoice_unlinked.eq.true')
              .gte('data_vencimento', windowStartStr)
              .lte('data_vencimento', windowEndStr)
              .order('id'))
            const invoiceItems = await groupInvoicesDue(supabase, invoiceDueRows)

            // Atrasos anteriores à semana, com a mesma separação da sexta.
            const overduePagarRaw = await all(() => supabase
              .from('contas_pagar')
              .select('id, valor, data_vencimento, created_at')
              .eq('organization_id', orgId)
              .in('status', ['pendente', 'vencido'])
              .is('credit_card_id', null).or(NOT_INVOICE)
              .lt('data_vencimento', windowStartStr).order('id'))
            const overdueReceberRaw = await all(() => supabase
              .from('contas_receber')
              .select('id, valor, data_vencimento, created_at')
              .eq('organization_id', orgId)
              .in('status', ['pendente'])
              .lt('data_vencimento', windowStartStr).order('id'))
            const cutoff90 = addDaysStr(todayStr, -90)
            const atrasoPagar = splitOverdue(overduePagarRaw, cutoff90)
            const atrasoReceber = splitOverdue(overdueReceberRaw, cutoff90)

            const payItems = [...contasPagar, ...invoiceItems]
            const totalPagar = payItems.reduce((s: number, c: any) => s + Number(c.valor), 0)
            const totalReceber = contasReceber.reduce((s: number, c: any) => s + Number(c.valor), 0)
            hasPendingBills = payItems.length > 0 || atrasoPagar.recentCount + atrasoPagar.oldCount > 0
            hasPendingReceivables = contasReceber.length > 0 || atrasoReceber.recentCount + atrasoReceber.oldCount > 0
            const hasAnything = hasPendingBills || hasPendingReceivables

            const opener = pickWithHistory(seed, MONDAY_OPENERS, usedOp)
            const closer = pickWithHistory(seed ^ 0x9e3779b9, hasAnything ? MONDAY_CLOSERS : MONDAY_FAREWELLS, hasAnything ? usedCl : new Set())
            opIdx = opener.index; clIdx = hasAnything ? closer.index : -1

            // Fim de semana que passou: sábado e domingo ficaram de fora do
            // resumo de sexta, então são contados aqui — exatamente uma vez.
            const satStr = addDaysStr(windowStartStr, -2)
            const sunStr = addDaysStr(windowStartStr, -1)
            const weekendPagos = await all(() => supabase
              .from('contas_pagar')
              .select('id, valor')
              .eq('organization_id', orgId)
              .eq('status', 'pago')
              .gte('data_pagamento', satStr)
              .lte('data_pagamento', sunStr).order('id'))
            const weekendRecebidos = await all(() => supabase
              .from('contas_receber')
              .select('id, valor')
              .eq('organization_id', orgId)
              .eq('status', 'recebido')
              .gte('data_recebimento', satStr)
              .lte('data_recebimento', sunStr).order('id'))
            const weekendCardRows = await all(() => supabase
              .from('contas_pagar')
              .select('id, valor, credit_card_id, invoice_unlinked, recurrence_group_id, total_parcelas, parcela_atual')
              .eq('organization_id', orgId).neq('status', 'cancelado')
              .not('credit_card_id', 'is', null)
              .gte('data_compra', satStr).lte('data_compra', sunStr)
              .order('id'))
            const weekendCard = groupSpendRows(weekendCardRows.filter(isWeekPurchase))
              .reduce((t: number, r: any) => t + (r.purchase_total > 0 ? r.purchase_total : 0), 0)

            const sameMonth = windowStartStr.slice(5, 7) === windowEndStr.slice(5, 7)
            const semana = `${sameMonth ? windowStartStr.slice(8, 10) : fmtDDMM(windowStartStr)} a ${fmtDDMM(windowEndStr)}`
            msg = `${withName(opener.text, recipientName).replace('{semana}', semana)}\n`
            msg += renderWeekendPastBlock({
              totalRecebido: weekendRecebidos.reduce((s: number, c: any) => s + Number(c.valor), 0),
              totalPago: weekendPagos.reduce((s: number, c: any) => s + Number(c.valor), 0),
              totalCartao: weekendCard,
              formatBRL,
            })

            const payList = renderWeekList({ icon: '📤', title: 'A pagar', unit: ['conta', 'contas'], items: payItems, todayIso: todayStr, link: PENDING_LINKS.bills, formatBRL })
            const recList = renderWeekList({ icon: '📥', title: 'A receber', unit: ['lançamento', 'lançamentos'], items: contasReceber, todayIso: todayStr, link: PENDING_LINKS.receivables, formatBRL })
            if (payList) msg += `\n${payList}`
            if (recList) msg += `\n${recList}`
            msg += renderOverdueShort({
              totalPagar: atrasoPagar.recentTotal + atrasoPagar.oldTotal, countPagar: atrasoPagar.recentCount + atrasoPagar.oldCount,
              totalReceber: atrasoReceber.recentTotal + atrasoReceber.oldTotal, countReceber: atrasoReceber.recentCount + atrasoReceber.oldCount,
              formatBRL,
            })
            const reading = renderWeekReading({ totalPagar, totalReceber, overduePagar: atrasoPagar.recentTotal + atrasoPagar.oldTotal, formatBRL })
            if (reading) msg += `\n${reading}`
            if (!hasAnything) {
              const ctx = pickWithHistory(seed ^ 0x243f6a88, MONDAY_CONTEXT_EMPTY, usedCtx)
              ctxIdx = ctx.index
              msg += `\n${ctx.text}\n`
            }

            msg += needsAiConsent ? `\n${aiConsentCloserLine()}\n\nBoa semana! 🧡` : needsPhoneConfirm ? `\n${aiConsentUnverifiedCloserLine()}\n\nBoa semana! 🧡` : `\n${closer.text}`
          } else {
            // ============================================================
            // Fechamento da semana (auditoria 14/08).
            // A janela do REALIZADO para no dia do envio: sexta não soma
            // sábado e domingo, que ainda não aconteceram. O fim de semana
            // vira previsão aqui e realizado na segunda seguinte.
            // ============================================================
            const closeEndStr = todayStr < windowEndStr ? todayStr : windowEndStr
            const hasWeekendAhead = closeEndStr < windowEndStr
            const weekendStartStr = addDaysStr(closeEndStr, 1)

            // Saída de conta e compra de cartão são consultadas separadas:
            // na Axia, quitar fatura é marcar as compras como pagas, então as
            // duas coisas são dinheiro que saiu — mas a composição é revelada.
            const { data: pagosContas } = await supabase
              .from('contas_pagar')
              .select('valor')
              .eq('organization_id', orgId)
              .eq('status', 'pago')
              .is('credit_card_id', null)
              .gte('data_pagamento', windowStartStr)
              .lte('data_pagamento', closeEndStr)

            const { data: pagosCartao } = await supabase
              .from('contas_pagar')
              .select('valor')
              .eq('organization_id', orgId)
              .eq('status', 'pago')
              .not('credit_card_id', 'is', null)
              .gte('data_pagamento', windowStartStr)
              .lte('data_pagamento', closeEndStr)

            const { data: recebidos } = await supabase
              .from('contas_receber')
              .select('valor')
              .eq('organization_id', orgId)
              .eq('status', 'recebido')
              .gte('data_recebimento', windowStartStr)
              .lte('data_recebimento', closeEndStr)

            // Cartão — dois fatos (plano 11/12): compras da semana pela data da
            // COMPRA (série parcelada = 1 compra) e fatura do mês pelo MÊS DA
            // FATURA, incluindo fatura ainda sem cartão escolhido.
            const invoiceMonth = closeEndStr.slice(0, 7)
            const cardCols = 'id, valor, descricao, categoria, credit_card_id, invoice_unlinked, recurrence_group_id, total_parcelas, parcela_atual'
            const { data: cardWeekRows = [] } = await fetchAllRows<any>(() => supabase
              .from('contas_pagar').select(cardCols)
              .eq('organization_id', orgId).neq('status', 'cancelado')
              .or('credit_card_id.not.is.null,invoice_unlinked.eq.true')
              .gte('data_compra', windowStartStr).lte('data_compra', closeEndStr)
              .order('id'))
            const { data: invoiceRows = [] } = await fetchAllRows<any>(() => supabase
              .from('contas_pagar').select(cardCols)
              .eq('organization_id', orgId).neq('status', 'cancelado')
              .or('credit_card_id.not.is.null,invoice_unlinked.eq.true')
              .eq('billing_month', invoiceMonth)
              .order('id'))
            // Linha de fatura sem cartão também é compra de cartão para o agrupador.
            const weekPurchases = groupSpendRows(cardWeekRows.filter(isWeekPurchase))
              .filter((r: any) => r.purchase_total > 0)
            const cardWeekTotal = weekPurchases.reduce((t: number, r: any) => t + r.purchase_total, 0)
            const invoiceTotal = invoiceRows.reduce((t: number, r: any) => t + Number(r.valor || 0), 0)
            const invoiceCount = invoiceRows.filter((r: any) => Number(r.valor) > 0).length
            const endingRows = invoiceRows.filter((r: any) => Number(r.total_parcelas) > 1 && Number(r.parcela_atual) === Number(r.total_parcelas) && Number(r.valor) > 0)

            // Detalhe das saídas da conta (compromisso dominante + categorias).
            const { data: pagosDetalhe } = await supabase
              .from('contas_pagar')
              .select('descricao, valor, categoria')
              .eq('organization_id', orgId)
              .eq('status', 'pago')
              .is('credit_card_id', null)
              .gte('data_pagamento', windowStartStr)
              .lte('data_pagamento', closeEndStr)

            // Pendências DA JANELA rotulada na mensagem.
            const { data: pendentesPagar } = await supabase
              .from('contas_pagar')
              .select('valor')
              .eq('organization_id', orgId)
              .in('status', ['pendente', 'vencido'])
              .is('credit_card_id', null).or('invoice_unlinked.is.null,invoice_unlinked.eq.false')
              .gte('data_vencimento', windowStartStr)
              .lte('data_vencimento', closeEndStr)

            const { data: pendentesReceber } = await supabase
              .from('contas_receber')
              .select('valor')
              .eq('organization_id', orgId)
              .in('status', ['pendente'])
              .gte('data_vencimento', windowStartStr)
              .lte('data_vencimento', closeEndStr)

            // Fim de semana à frente — previsão, nunca somada no realizado.
            let weekendPagar: any[] = []
            let weekendReceber: any[] = []
            if (hasWeekendAhead) {
              const { data: wp } = await supabase
                .from('contas_pagar')
                .select('valor')
                .eq('organization_id', orgId)
                .in('status', ['pendente', 'vencido'])
                .is('credit_card_id', null).or('invoice_unlinked.is.null,invoice_unlinked.eq.false')
                .gte('data_vencimento', weekendStartStr)
                .lte('data_vencimento', windowEndStr)
              const { data: wr } = await supabase
                .from('contas_receber')
                .select('valor')
                .eq('organization_id', orgId)
                .in('status', ['pendente'])
                .gte('data_vencimento', weekendStartStr)
                .lte('data_vencimento', windowEndStr)
              weekendPagar = wp || []
              weekendReceber = wr || []
            }

            // Atraso ANTERIOR à semana. `created_at` vem junto porque parcela
            // retroativa (vencimento anterior à criação da própria série) nunca
            // foi cobrança real — é ruído de geração de recorrência, não atraso.
            const { data: atrasadosPagarRaw } = await supabase
              .from('contas_pagar')
              .select('valor, data_vencimento, created_at')
              .eq('organization_id', orgId)
              .in('status', ['pendente', 'vencido'])
              .is('credit_card_id', null).or('invoice_unlinked.is.null,invoice_unlinked.eq.false')
              .lt('data_vencimento', windowStartStr)

            const { data: atrasadosReceberRaw } = await supabase
              .from('contas_receber')
              .select('valor, data_vencimento, created_at')
              .eq('organization_id', orgId)
              .in('status', ['pendente'])
              .lt('data_vencimento', windowStartStr)

            const cutoff90 = addDaysStr(todayStr, -90)
            const atrasoPagar = splitOverdue(atrasadosPagarRaw || [], cutoff90)
            const atrasoReceber = splitOverdue(atrasadosReceberRaw || [], cutoff90)

            const sum = (rows: any[]) => (rows || []).reduce((s: number, c: any) => s + Number(c.valor), 0)

            const totalContas = sum(pagosContas || [])
            const totalCartao = sum(pagosCartao || [])
            const totalPagos = totalContas + totalCartao
            const countContas = (pagosContas || []).length
            const countCartao = (pagosCartao || []).length
            const totalRecebidos = sum(recebidos || [])
            const countRecebidos = (recebidos || []).length
            const totalPendentesPagar = sum(pendentesPagar || [])
            const totalPendentesReceber = sum(pendentesReceber || [])
            const countPendentesPagar = (pendentesPagar || []).length
            const countPendentesReceber = (pendentesReceber || []).length
            const totalWeekendPagar = sum(weekendPagar)
            const totalWeekendReceber = sum(weekendReceber)

            hasPendingBills = totalPendentesPagar > 0 || atrasoPagar.recentTotal > 0 || atrasoPagar.oldTotal > 0 || totalWeekendPagar > 0
            hasPendingReceivables = totalPendentesReceber > 0 || atrasoReceber.recentTotal > 0 || atrasoReceber.oldTotal > 0 || totalWeekendReceber > 0

            const saldo = totalRecebidos - totalPagos

            const opener = pickWithHistory(seed, FRIDAY_OPENERS, usedOp)
            const closer = pickWithHistory(seed ^ 0x9e3779b9, FRIDAY_CLOSERS, usedCl)
            opIdx = opener.index; clIdx = closer.index

            let ctxPool = FRIDAY_CONTEXT_NEUTRAL
            if (totalPagos === 0 && totalRecebidos === 0) {
              ctxPool = FRIDAY_CONTEXT_QUIET
            } else if (saldo > 0) {
              ctxPool = FRIDAY_CONTEXT_POSITIVE
            } else if (saldo < 0) {
              ctxPool = FRIDAY_CONTEXT_NEGATIVE
            } else {
              ctxPool = FRIDAY_CONTEXT_NEUTRAL
            }
            const ctx = pickWithHistory(seed ^ 0x243f6a88, ctxPool, usedCtx)
            ctxIdx = ctx.index

            const cardBlock = renderCardBlock({
              weekTotal: cardWeekTotal, weekCount: weekPurchases.length,
              invoiceMonth, invoiceTotal, invoiceCount,
              endingCount: endingRows.length,
              endingTotal: endingRows.reduce((t: number, r: any) => t + Number(r.valor), 0),
              formatBRL,
            })
            const catSource: any[] = weekPurchases.length > 0 || (pagosDetalhe || []).length > 0
              ? [...weekPurchases.map((r: any) => ({ categoria: r.categoria, valor: r.purchase_total })), ...(pagosDetalhe || [])]
              : invoiceRows
            const catMap = new Map<string, number>()
            const orgCats = await getOrgCategories(supabase, orgId).catch(() => null)
            const catName = new Map<string, string>((orgCats?.expenseCategories || []).map((c: any) => [c.slug, c.nome]))
            for (const r of catSource) {
              const label = catName.get(r.categoria) || humanizeTaxonomyLabel(r.categoria)
              if (label && Number(r.valor) > 0) catMap.set(label, (catMap.get(label) || 0) + Number(r.valor))
            }
            const topCats = renderTopCategories({
              items: [...catMap].map(([label, total]) => ({ label, total })),
              prefix: weekPurchases.length > 0 || (pagosDetalhe || []).length > 0 ? 'Onde mais concentrou' : 'Na fatura, onde mais concentrou',
              formatBRL,
            })
            const weekIsEmpty = totalPagos === 0 && totalRecebidos === 0 && !cardBlock

            msg = `${withName(opener.text, recipientName).replace(/:$/, '.')}\n`
            if (!weekIsEmpty) msg += `_Semana de ${fmtDDMM(windowStartStr)} a ${fmtDDMM(closeEndStr)}_\n\n`
            else msg += '\n'
            if (weekIsEmpty) {
              const empty = FRIDAY_EMPTY[seed % FRIDAY_EMPTY.length]
              msg += empty.replace('{ini}', fmtDDMM(windowStartStr)).replace('{fim}', fmtDDMM(closeEndStr)) + '\n'
            }
            msg += cardBlock
            const realizedText = renderRealizedBlock({
              totalRecebido: totalRecebidos,
              countRecebido: countRecebidos,
              totalSaida: totalPagos,
              countSaida: countContas + countCartao,
              totalContas,
              countContas,
              totalCartao,
              countCartao,
              formatBRL,
            })
            if (realizedText) msg += (cardBlock ? '\n' : '') + realizedText
            msg += renderDominantItem({ items: (pagosDetalhe || []).map((r: any) => ({ descricao: r.descricao, valor: Number(r.valor) })), formatBRL })
            if (topCats) msg += `\n${topCats}`

            if (totalPendentesReceber > 0 || totalPendentesPagar > 0) {
              const linhas: string[] = []
              if (totalPendentesReceber > 0) {
                linhas.push(`   _${formatBRL(totalPendentesReceber)} a receber · ${countPendentesReceber} lançamento${countPendentesReceber === 1 ? '' : 's'}_`)
              }
              if (totalPendentesPagar > 0) {
                linhas.push(`   _${formatBRL(totalPendentesPagar)} a pagar · ${countPendentesPagar} conta${countPendentesPagar === 1 ? '' : 's'}_`)
              }
              msg += `\n📌 *Ficou pendente na semana:*\n${linhas.join('\n')}\n`
            }

            msg += renderWeekendAheadBlock({
              totalReceber: totalWeekendReceber,
              countReceber: weekendReceber.length,
              totalPagar: totalWeekendPagar,
              countPagar: weekendPagar.length,
              formatBRL,
            })

            msg += renderOverdueBlock({
              recentReceber: atrasoReceber.recentTotal,
              recentCountReceber: atrasoReceber.recentCount,
              recentPagar: atrasoPagar.recentTotal,
              recentCountPagar: atrasoPagar.recentCount,
              oldReceber: atrasoReceber.oldTotal,
              oldCountReceber: atrasoReceber.oldCount,
              oldPagar: atrasoPagar.oldTotal,
              oldCountPagar: atrasoPagar.oldCount,
              formatBRL,
            })

            if (!weekIsEmpty && ctx.text) msg += `\n${ctx.text}\n`

            // Um convite só: se a linha de contexto já convidou (semana sem
            // movimento na conta), o convite das pendências não repete.
            if (needsAiConsent) {
              msg += `\n${aiConsentCloserLine()}\n`
            } else if (needsPhoneConfirm) {
              msg += `\n${aiConsentUnverifiedCloserLine()}\n`
            } else if ((hasPendingBills || hasPendingReceivables) && ctxPool !== FRIDAY_CONTEXT_QUIET) {
              msg += `\n${PENDING_INVITE[seed % PENDING_INVITE.length]}\n`
            }

            msg += `\n${closer.text}`
          }


          // ============================================================
          // Frente 4 — Push é DESACOPLADO do sucesso do WhatsApp.
          // Envia mesmo quando WA falha por falta de instância / send_failed.
          // Dedup natural via `dedup_key` no push_send_log.
          // ============================================================
          const runPush = async () => {
            if (!ownerUserId) {
              weeklyStats.push_no_user++
              return
            }
            try {
              const pushTitle = bodyKind === 'monday_ahead'
                ? `☀️ Sua semana de ${fmtDDMM(windowStartStr)} a ${fmtDDMM(windowEndStr)}`
                : `🌇 Resumo da semana`
              // CTA da push aponta pro app quando tem pendência — reforça Frente 6
              const hasAnyPending = hasPendingBills || hasPendingReceivables
              const pushBody = bodyKind === 'monday_ahead'
                ? (hasAnyPending
                    ? `Reuni o que vence e o que entra nestes dias. Toque para conferir.`
                    : `Nada anotado para estes dias. Toque para ver suas contas.`)
                : (hasAnyPending
                    ? `Sua semana resumida, com o que ainda está em aberto. Toque para conferir.`
                    : `Sua semana resumida está pronta. Toque para conferir.`)
              const pushRoute = hasPendingBills
                ? '/contas-pagar'
                : hasPendingReceivables
                  ? '/contas-receber'
                  : (bodyKind === 'monday_ahead' ? '/contas-pagar' : '/dashboard')
              const pushResp = await supabase.functions.invoke('send-push', {
                body: {
                  user_id: ownerUserId,
                  title: pushTitle,
                  body: pushBody,
                  category: 'weekly',
                  dedup_key: `weekly-summary:${bodyKind}:${isoWeekKey}:${ownerUserId}`,
                  data: { route: pushRoute },
                },
              })
              if ((pushResp as any)?.error) {
                weeklyStats.push_failed++
                console.warn('[weekly-summary] push error:', (pushResp as any).error?.message || 'unknown')
              } else {
                weeklyStats.push_sent++
              }
            } catch (pushErr) {
              weeklyStats.push_failed++
              console.warn('[weekly-summary] push send failed (non-fatal):', pushErr instanceof Error ? pushErr.message : pushErr)
            }
          }

          // Se não tem instance/api → dispara SÓ o push e segue vida
          if (!instanceName || !evolutionApiUrl || !evolutionApiKey) {
            weeklyStats.skipped_no_instance++
            skippedNoInstanceOrgs.push({ orgId, recipientSource: recipientResult.recipient.source })
            skipReasons.push({ orgId, reason: !evolutionApiUrl ? 'no_evolution_api_url' : !evolutionApiKey ? 'no_evolution_api_key' : 'no_instance' })
            console.log('[weekly-summary] skipped_wa_but_push_still_fires', { orgId, hasInstance: !!instanceName, recipientSource: recipientResult.recipient.source })
            await runPush()
            continue
          }

          const sendUrl = buildEvolutionEndpoint(evolutionApiUrl, 'message/sendText', instanceName)
          if (!sendUrl) {
            weeklyStats.skipped_no_instance++
            skipReasons.push({ orgId, reason: 'invalid_evolution_url' })
            console.log('[weekly-summary] skipped', { orgId, reason: 'invalid_evolution_url', recipientSource: recipientResult.recipient.source })
            await runPush()
            continue
          }
          const sendResp = await fetch(sendUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': evolutionApiKey },
            body: JSON.stringify({ number: ownerPhone, text: msg }),
          })

          if (sendResp.ok) {
            whatsappSent++
            weeklyStats.sent++
            if (needsAiConsent && ownerUserId) await markConsentAsked(supabase, ownerUserId, CONSENT_NOTICE_VERSION.closer)
            await supabase.from('notifications').insert({
              user_id: ownerUserId,
              organization_id: orgId,
              title: bodyKind === 'monday_ahead' ? '☀️ Resumo da semana enviado' : '🌇 Resumo da semana enviado',
              message: `${bodyKind} ${isoWeekKey} [op=${opIdx},cl=${clIdx},ctx=${ctxIdx}${usedGlobalInstance ? ',inst=global' : usedDefaultInstance ? ',inst=default' : ''}]`,
              type: notifType,
            })
          } else {
            weeklyStats.send_failed++
            const respText = await sendResp.text()
            skipReasons.push({ orgId, reason: `send_failed_${sendResp.status}` })
            console.error(`Failed to send weekly ${bodyKind} to ${maskPhone(ownerPhone)}:`, respText)
          }

          // Push SEMPRE roda (independe do WA)
          await runPush()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          skipReasons.push({ orgId: pref.organization_id, reason: `exception:${msg.slice(0, 200)}` })
          console.error('Weekly summary error for org:', pref.organization_id, err)
        }
      }

      // Frente 3 — telemetria de SAÍDA
      console.log('[weekly-summary] done', JSON.stringify({
        kind: bodyKind,
        iso_week: isoWeekKey,
        stats: weeklyStats,
        ended_at: new Date().toISOString(),
      }))

      // Log persistente do run
      try {
        await supabase.from('webhooks_log').insert({
          payload: {
            event: 'weekly_summary_run',
            kind: bodyKind,
            iso_week: isoWeekKey,
            stats: weeklyStats,
            skip_reasons: skipReasons,
            skipped_no_instance_orgs: skippedNoInstanceOrgs,
            started_at: runStartedAt,
            ended_at: new Date().toISOString(),
          } as any,
          status_code: 200,
        })
      } catch (logErr) {
        console.error('[weekly-summary] failed to persist run log:', logErr)
      }
    }



    // ====== PART 3: Monthly report email (1st day of month) ======
    let monthlyEmailsSent = 0

    const brasiliaDateP3 = new Date(today.getTime() + (-3 * 60) * 60 * 1000)
    const dayOfMonth = brasiliaDateP3.getUTCDate()

    if (!bodyKind && dayOfMonth === 1) {
      // Previous month
      const prevMonth = new Date(brasiliaDateP3)
      prevMonth.setUTCMonth(prevMonth.getUTCMonth() - 1)
      const prevMonthStart = `${prevMonth.getUTCFullYear()}-${String(prevMonth.getUTCMonth() + 1).padStart(2, '0')}-01`
      const prevMonthEnd = `${brasiliaDateP3.getUTCFullYear()}-${String(brasiliaDateP3.getUTCMonth() + 1).padStart(2, '0')}-01`
      const prev2Month = new Date(prevMonth)
      prev2Month.setUTCMonth(prev2Month.getUTCMonth() - 1)
      const prev2MonthStart = `${prev2Month.getUTCFullYear()}-${String(prev2Month.getUTCMonth() + 1).padStart(2, '0')}-01`
      const monthNames = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
      const prevMonthLabel = `${monthNames[prevMonth.getUTCMonth()]}/${prevMonth.getUTCFullYear()}`

      // Get all org owners with emails
      const { data: orgOwners } = await supabase.rpc('get_org_owner_emails')

      if (orgOwners && orgOwners.length > 0) {
        for (const ow of orgOwners) {
          try {
            // Dedup: check if already sent this month
            const { data: alreadySent } = await supabase
              .from('notifications')
              .select('id')
              .eq('organization_id', ow.org_id)
              .eq('type', 'monthly_report_email')
              .gte('created_at', prevMonthEnd)
              .limit(1)

            if (alreadySent && alreadySent.length > 0) continue

            // Receitas do mês anterior (paginado — nunca corta em 1.000 linhas)
            const { data: receitas, error: recErr } = await fetchAllRows<{ valor: number }>(() =>
              supabase
                .from('contas_receber')
                .select('id, valor')
                .eq('organization_id', ow.org_id)
                .eq('status', 'recebido')
                .gte('data_recebimento', prevMonthStart)
                .lt('data_recebimento', prevMonthEnd)
                .order('id')
            )

            // Despesas do mês anterior (com categoria para maior gasto real)
            const { data: despesas, error: despErr } = await fetchAllRows<{ valor: number; categoria: string | null }>(() =>
              supabase
                .from('contas_pagar')
                .select('id, valor, categoria')
                .eq('organization_id', ow.org_id)
                .eq('status', 'pago')
                .gte('data_pagamento', prevMonthStart)
                .lt('data_pagamento', prevMonthEnd)
                .order('id')
            )

            // Leitura falhou: nunca mandar um resumo zerado que não é fato.
            if (recErr || despErr) {
              console.error('[monthly-report] read failed, skipping org', ow.org_id, recErr?.message ?? despErr?.message)
              continue
            }

            const totalReceitas = (receitas || []).reduce((s: number, r: any) => s + Number(r.valor), 0)
            const totalDespesas = (despesas || []).reduce((s: number, d: any) => s + Number(d.valor), 0)
            const saldo = totalReceitas - totalDespesas
            const entriesCount = (receitas?.length ?? 0) + (despesas?.length ?? 0)

            // Sem fato, sem e-mail: espaço sem movimento no mês não recebe resumo zerado.
            if (totalReceitas === 0 && totalDespesas === 0) {
              console.log('[monthly-report] skip_no_activity', ow.org_id)
              continue
            }

            // Maior categoria real de despesa do mês (rótulo humano do catálogo da org)
            const byCat = new Map<string, number>()
            for (const d of despesas || []) {
              const slug = String(d.categoria || '').trim()
              if (!slug) continue
              byCat.set(slug, (byCat.get(slug) ?? 0) + Number(d.valor))
            }
            let topCatSlug: string | undefined
            let topCategoryAmount: number | undefined
            for (const [slug, val] of byCat.entries()) {
              if (topCategoryAmount === undefined || val > topCategoryAmount) {
                topCatSlug = slug
                topCategoryAmount = val
              }
            }
            let topCategory: string | undefined
            if (topCatSlug) {
              const cats = await getOrgCategories(supabase, ow.org_id)
              const found = cats.expenseCategories.find((c) => c.slug === topCatSlug)
              topCategory = found?.nome || topCatSlug.charAt(0).toUpperCase() + topCatSlug.slice(1).replace(/_/g, ' ')
            }

            // Despesas do mês retrasado para comparação factual (quando existir)
            const { data: prev2Desp } = await fetchAllRows<{ valor: number }>(() =>
              supabase
                .from('contas_pagar')
                .select('id, valor')
                .eq('organization_id', ow.org_id)
                .eq('status', 'pago')
                .gte('data_pagamento', prev2MonthStart)
                .lt('data_pagamento', prevMonthStart)
                .order('id')
            )
            const prevDespesasTotal = (prev2Desp || []).reduce((s: number, d: any) => s + Number(d.valor), 0)

            const { data: org } = await supabase
              .from('organizations')
              .select('name, created_by')
              .eq('id', ow.org_id)
              .maybeSingle()

            let firstName: string | undefined
            if (org?.created_by) {
              const { data: ownerProf } = await supabase
                .from('profiles')
                .select('full_name')
                .eq('user_id', org.created_by)
                .maybeSingle()
              firstName = ownerProf?.full_name ?? undefined
            }

            await sendAppEmail({
                templateName: 'monthly-report-ready',
                recipientEmail: ow.owner_email,
                idempotencyKey: `monthly-report-${ow.org_id}-${prevMonthStart}`,
                templateData: {
                  firstName,
                  monthLabel: prevMonthLabel,
                  totalReceitas,
                  totalDespesas,
                  saldo,
                  spaceName: org?.name ?? undefined,
                  topCategory,
                  topCategoryAmount,
                  entriesCount,
                  prevDespesas: prevDespesasTotal > 0 ? prevDespesasTotal : undefined,
                },
              })

            // Marca de envio no DONO do espaço (mesmo destinatário do e-mail).
            if (org?.created_by) {
              await supabase.from('notifications').insert({
                user_id: org.created_by,
                organization_id: ow.org_id,
                title: '📊 Relatório mensal enviado',
                message: `Resumo de ${prevMonthLabel} enviado por email.`,
                type: 'monthly_report_email',
              })
            }

            monthlyEmailsSent++
          } catch (err) {
            console.error('Monthly report email error for org:', ow.org_id, err)
          }
        }
      }
    }

    // ====== PART 4: Daily budget followups (runs once/day at 12h BRT — faixa canônica) ======
    let followupsSent = 0
    const brasiliaHourP4 = Math.floor(((((today.getUTCHours() * 60 + today.getUTCMinutes()) + (-3 * 60)) % 1440) + 1440) % 1440 / 60)

    if (!bodyKind && brasiliaHourP4 === 12) {
      try {
        const todayStrBRT = todayBRT()
        const { data: followups } = await supabase
          .from('budget_followups')
          .select('id, organization_id, user_id, category, active_until, last_sent_at')
          .gte('active_until', todayStrBRT)

        const evolutionApiUrl = Deno.env.get('EVOLUTION_API_URL')
        const evolutionApiKey = Deno.env.get('EVOLUTION_API_KEY')

        for (const fu of (followups || [])) {
          // Skip if already sent today
          if (fu.last_sent_at) {
            const lastSent = new Date(fu.last_sent_at)
            const lastSentStr = toDateStringBRT(lastSent)
            if (lastSentStr === todayStrBRT) continue
          }

          try {
            // Resolve owner phone + instance
            const { data: profile } = await supabase
              .from('profiles')
              .select('user_id, phone_normalized, phone')
              .eq('user_id', fu.user_id)
              .eq('organization_id', fu.organization_id)
              .maybeSingle()

            const ownerPhone = profile?.phone_normalized || profile?.phone
            if (!ownerPhone) continue

            const { canonical: fuCanonical, legacy: fuLegacy } = phoneVariantsForLookup(ownerPhone)
            const fuPhoneVariants = Array.from(new Set([ownerPhone, fuCanonical, ...fuLegacy].filter(Boolean)))
            const { data: lastMsg } = await supabase
              .from('message_queue')
              .select('instance_name')
              .in('phone', fuPhoneVariants)
              .not('instance_name', 'is', null)
              .order('created_at', { ascending: false })
              .limit(1)

            const instanceName = lastMsg?.[0]?.instance_name
            if (!instanceName || !evolutionApiUrl || !evolutionApiKey) continue

            // Calc yesterday spend & month total for the category
            const yesterday = new Date()
            yesterday.setDate(yesterday.getDate() - 1)
            const yStr = toDateStringBRT(yesterday)
            const monthStart = `${yStr.slice(0, 7)}-01`
            const monthYear = yStr.slice(0, 7)

            const { data: yExp } = await supabase
              .from('contas_pagar')
              .select('valor')
              .eq('organization_id', fu.organization_id)
              .eq('categoria', fu.category)
              .in('status', ['pago', 'pendente'])
              .gte('data_vencimento', yStr)
              .lte('data_vencimento', yStr)

            const ySpent = (yExp || []).reduce((s: number, e: any) => s + Number(e.valor), 0)

            const { data: monthExp } = await supabase
              .from('contas_pagar')
              .select('valor')
              .eq('organization_id', fu.organization_id)
              .eq('categoria', fu.category)
              .in('status', ['pago', 'pendente'])
              .gte('data_vencimento', monthStart)
              .lte('data_vencimento', todayStrBRT)

            const mTotal = (monthExp || []).reduce((s: number, e: any) => s + Number(e.valor), 0)

            const { data: budget } = await supabase
              .from('budgets')
              .select('monthly_limit')
              .eq('organization_id', fu.organization_id)
              .eq('month_year', monthYear)
              .eq('category', fu.category)
              .maybeSingle()

            const limit = Number(budget?.monthly_limit || 0)
            const pct = limit > 0 ? Math.round((mTotal / limit) * 100) : 0
            const catLabel = humanizeTaxonomyLabel(fu.category)
            const formatBRL = (v: number) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
            const icon = pct >= 100 ? '🔴' : pct >= 80 ? '⚠️' : '✅'

            const msg = ySpent > 0
              ? `📊 *${catLabel}*, seu acompanhamento de hoje\n\nOntem: ${formatBRL(ySpent)}\nNo mês: ${formatBRL(mTotal)}${limit > 0 ? ` / ${formatBRL(limit)} (${pct}%) ${icon}` : ''}\n\n_Para pausar este acompanhamento, me diga "cancela alerta de ${catLabel}"._`
              : `📊 *${catLabel}*, seu acompanhamento de hoje\n\nOntem: nenhum gasto registrado\nNo mês: ${formatBRL(mTotal)}${limit > 0 ? ` / ${formatBRL(limit)} (${pct}%) ${icon}` : ''}\n\n_Para pausar este acompanhamento, me diga "cancela alerta de ${catLabel}"._`

            const sendUrl = buildEvolutionEndpoint(evolutionApiUrl, 'message/sendText', instanceName)
            if (!sendUrl) {
              console.error(`Failed budget_followup to ${maskPhone(ownerPhone)}: invalid_evolution_url`)
              continue
            }
            const resp = await fetch(sendUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'apikey': evolutionApiKey },
              body: JSON.stringify({ number: ownerPhone, text: msg }),
            })

            if (resp.ok) {
              followupsSent++
              await supabase.from('budget_followups').update({ last_sent_at: new Date().toISOString() }).eq('id', fu.id)
            } else {
              console.error(`Failed budget_followup to ${maskPhone(ownerPhone)}:`, await resp.text())
            }
          } catch (err) {
            console.error('Budget followup error:', fu.id, err)
          }
        }
      } catch (err) {
        console.error('Budget followups block error:', err)
      }
    }

    return new Response(JSON.stringify({
      message: `Created ${created} in-app reminders, sent ${whatsappSent} WhatsApp summaries, sent ${monthlyEmailsSent} monthly reports, sent ${followupsSent} budget followups`,
      count: created,
      whatsapp_sent: whatsappSent,
      weekly_summary_stats: bodyKind ? weeklyStats : undefined,
      weekly_summary_skipped_no_instance: bodyKind ? skippedNoInstanceOrgs : undefined,
      monthly_emails_sent: monthlyEmailsSent,
      budget_followups_sent: followupsSent,
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    console.error('send-reminders error:', e)
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : 'Unknown error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
