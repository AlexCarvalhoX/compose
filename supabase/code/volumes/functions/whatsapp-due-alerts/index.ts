/**
 * Aviso de vencimento no WhatsApp — plano empresarial.
 *
 * SAÍDA agendada, não turno de entrada: não passa por prompt, contrato de ação
 * nem resolvedor. Não chama o gateway de IA, não debita unidades e NUNCA grava
 * em `whatsapp_conversations` (isso poluiria o histórico lido pelo envelope do
 * turno e mudaria a decisão da IA na conversa seguinte).
 *
 * Contrato do cron: `cron_invoke('whatsapp-due-alerts?hour=7')` — a hora vem na
 * query string, jamais em cabeçalho customizado.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { todayBRT } from '../_shared/dateUtils.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { resolveMessageEligibility } from '../_shared/lifecycle/eligibility.ts'
import { resolveOrgOwnerRecipients } from '../_shared/orgOwnerRecipients.ts'
import { buildEvolutionEndpoint, resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { spaceFamily } from '../_shared/pricing.ts'
import { buildDueAlertMessage, type DueAlertItem } from '../_shared/whatsapp/dueAlertCopy.ts'
import { SCHEDULE_SLOTS_BRT } from '../_shared/scheduleSlots.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

const NOTIF_TYPE = 'whatsapp_due_alert'
/** Atraso mais antigo que isso é histórico, não cobrança de hoje. */
const OVERDUE_WINDOW_DAYS = 90

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + days)
  return dt.toISOString().slice(0, 10)
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  // Hora vem da query string (contrato do cron_invoke); body é aceito só como
  // conveniência do painel de teste.
  const url = new URL(req.url)
  let hourRaw = url.searchParams.get('hour')
  let orgFilter: string[] | null = null
  try {
    const raw = await req.clone().text()
    if (raw) {
      const parsed = JSON.parse(raw)
      if (!hourRaw && parsed?.hour != null) hourRaw = String(parsed.hour)
      if (Array.isArray(parsed?.organization_ids) && parsed.organization_ids.length) {
        orgFilter = parsed.organization_ids.filter((x: unknown) => typeof x === 'string')
      }
    }
  } catch { /* body opcional */ }

  const hour = Number(hourRaw)
  if (!(SCHEDULE_SLOTS_BRT as readonly number[]).includes(hour)) {
    return json({ ok: false, code: 'invalid_hour', message: 'hour deve ser 7, 12 ou 19' })
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const today = todayBRT()
  const stats = {
    hour,
    prefs: 0,
    skipped_not_company: 0,
    skipped_not_eligible: 0,
    already_sent: 0,
    nothing_due: 0,
    skipped_no_recipient: 0,
    skipped_no_instance: 0,
    send_failed: 0,
    sent: 0,
  }

  try {
    let prefsQuery = supabase
      .from('whatsapp_reminder_preferences')
      .select('organization_id, due_alert_lead_days, due_alert_scope')
      .eq('due_alerts_enabled', true)
      .eq('due_alert_hour', hour)
    if (orgFilter?.length) prefsQuery = prefsQuery.in('organization_id', orgFilter)

    const { data: prefs, error: prefsError } = await prefsQuery
    if (prefsError) return json({ ok: false, code: 'prefs_error', message: prefsError.message })

    stats.prefs = (prefs || []).length
    console.log('[due-alerts] start', JSON.stringify({ hour, today, prefs: stats.prefs }))

    const evolutionApiUrl = Deno.env.get('EVOLUTION_API_URL')
    const evolutionApiKey = Deno.env.get('EVOLUTION_API_KEY')

    for (const pref of (prefs || [])) {
      const orgId = pref.organization_id as string
      try {
        // 1. Recurso é do plano empresarial — a família sai da fonte única de preço.
        const { data: org } = await supabase
          .from('organizations')
          .select('plan_status')
          .eq('id', orgId)
          .maybeSingle()
        if (!org || spaceFamily(String(org.plan_status || '')) !== 'company') {
          stats.skipped_not_company++
          continue
        }

        // 2. Informe operacional só para plano vigente.
        const elig = await resolveMessageEligibility({ supabase, organizationId: orgId, category: 'operational' })
        if (!elig.eligible) {
          stats.skipped_not_eligible++
          console.log('[due-alerts] skipped', { orgId, reason: elig.reason })
          continue
        }

        // 3. Idempotência: uma mensagem por organização por dia.
        const dedupKey = `${orgId}:${today}`
        const { data: already } = await supabase
          .from('notifications')
          .select('id')
          .eq('organization_id', orgId)
          .eq('type', NOTIF_TYPE)
          .ilike('message', `%${dedupKey}%`)
          .limit(1)
        if (already && already.length > 0) {
          stats.already_sent++
          continue
        }

        const leadDays = Math.max(0, Math.min(7, Number(pref.due_alert_lead_days ?? 2)))
        const until = addDays(today, leadDays)
        const since = addDays(today, -OVERDUE_WINDOW_DAYS)

        const { data: payables } = await supabase
          .from('contas_pagar')
          .select('descricao, valor, data_vencimento')
          .eq('organization_id', orgId)
          .in('status', ['pendente', 'vencido'])
          .is('credit_card_id', null)
          .gte('data_vencimento', since)
          .lte('data_vencimento', until)
          .order('data_vencimento', { ascending: true })
          .limit(60)

        let receivables: DueAlertItem[] = []
        if (pref.due_alert_scope === 'both') {
          const { data: rows } = await supabase
            .from('contas_receber')
            .select('descricao, valor, data_vencimento')
            .eq('organization_id', orgId)
            .eq('status', 'pendente')
            .gte('data_vencimento', since)
            .lte('data_vencimento', until)
            .order('data_vencimento', { ascending: true })
            .limit(60)
          receivables = (rows || []) as DueAlertItem[]
        }

        const message = buildDueAlertMessage({
          today,
          leadDays,
          payables: (payables || []) as DueAlertItem[],
          receivables,
        })
        if (!message) {
          // Silêncio é resposta válida: nada vence, nada é enviado.
          stats.nothing_due++
          continue
        }

        // Todo dono com telefone recebe — o aviso é da empresa, não de uma pessoa.
        const ownersResult = await resolveOrgOwnerRecipients(supabase, orgId)
        if (ownersResult.recipients.length === 0) {
          stats.skipped_no_recipient++
          console.log('[due-alerts] skipped', { orgId, reason: ownersResult.reason })
          continue
        }

        if (!evolutionApiUrl || !evolutionApiKey) {
          stats.skipped_no_instance++
          console.log('[due-alerts] skipped', { orgId, reason: 'no_credentials' })
          continue
        }

        console.log('[due-alerts] recipients', { orgId, recipients: ownersResult.recipients.length })

        let deliveredToAnyone = false
        for (const { userId, phone } of ownersResult.recipients) {
          const instanceName = await resolveInstanceName(supabase, { phone, organizationId: orgId })
          const sendUrl = instanceName
            ? buildEvolutionEndpoint(evolutionApiUrl, 'message/sendText', instanceName)
            : null
          if (!sendUrl) {
            stats.skipped_no_instance++
            console.log('[due-alerts] skipped', { orgId, userId, reason: 'no_instance' })
            continue
          }

          const resp = await fetch(sendUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': evolutionApiKey },
            body: JSON.stringify({ number: phone, text: message }),
          })

          // Falha de um dono não interrompe os demais.
          if (!resp.ok) {
            stats.send_failed++
            const body = await resp.text()
            console.error('[due-alerts] send_failed', { orgId, userId, status: resp.status, body: body.slice(0, 300) })
            continue
          }

          stats.sent++
          deliveredToAnyone = true
          await supabase.from('notifications').insert({
            user_id: userId,
            organization_id: orgId,
            title: '⏰ Aviso de vencimentos enviado',
            message: `due_alert ${dedupKey} [lead=${leadDays},scope=${pref.due_alert_scope},hour=${hour}]`,
            type: NOTIF_TYPE,
          })
        }

        if (!deliveredToAnyone) {
          console.warn('[due-alerts] no_delivery', { orgId, recipients: ownersResult.recipients.length })
        }

      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[due-alerts] org_error', { orgId, error: msg.slice(0, 300) })
      }
    }

    console.log('[due-alerts] done', JSON.stringify(stats))
    return json({ ok: true, stats })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[due-alerts] fatal', msg)
    return json({ ok: false, code: 'fatal', message: msg })
  }
})
