import { sendAppEmail } from '../_shared/appEmail.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { adminAlertEmail } from '../_shared/adminAlertRecipient.ts'


/**
 * Monitora a saúde do banco de dados e dispara alertas quando sinais críticos
 * cruzam thresholds configuráveis. Roda a cada 15 minutos via pg_cron.
 *
 * Coleta:
 *  - Conexões ativas e teto
 *  - Tamanho do banco e WAL
 *  - Transações revertidas (rollbacks) e deadlocks acumulados
 *  - Memória/disco, quando disponíveis via funções auxiliares do Postgres
 *
 * Alerta em:
 *  - Memória >= 75% (warning) / 90% (critical)
 *  - Conexões >= 70% (warning) / 90% (critical)
 *  - Disco >= 80% (warning) / 90% (critical)
 *  - OOM kills >= 1 (warning) / 3 (critical) em 24h
 *  - Deadlocks >= 5 (warning) / 20 (critical) em 24h
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

interface HealthSnapshot {
  memory_pct: number | null
  connections_used: number
  connections_max: number
  pool_clients_used: number
  pool_clients_max: number
  data_disk_pct: number | null
  wal_size_mb: number
  db_size_gb: number
  restarts: number
  rolled_back_txns: number
  committed_txns: number
  stats_reset_at: string | null
  oom_kills: number
  deadlocks: number
}

interface Threshold {
  signal: string
  warning_threshold: number
  critical_threshold: number
  duration_minutes: number
  enabled: boolean
}

const TIER_SUGGESTIONS: Record<string, string> = {
  memory: 'Small',
  connections: 'Small',
  disk: 'Aumentar disco (não compute)',
  oom: 'Small',
  deadlocks: 'Small',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const now = new Date().toISOString()
  const result = {
    ok: true,
    snapshotInserted: false,
    snapshot: null as HealthSnapshot | null,
    alertsInserted: 0,
    alertsNotified: 0,
    errors: [] as string[],
  }

  try {
    // 1. Coletar métricas do banco
    const snapshot = await collectSnapshot(supabase)
    result.snapshot = snapshot

    // 2. Gravar snapshot
    const { error: snapshotError } = await supabase
      .from('db_health_snapshots')
      .insert({
        memory_pct: snapshot.memory_pct,
        connections_used: snapshot.connections_used,
        connections_max: snapshot.connections_max,
        pool_clients_used: snapshot.pool_clients_used,
        pool_clients_max: snapshot.pool_clients_max,
        data_disk_pct: snapshot.data_disk_pct,
        wal_size_mb: snapshot.wal_size_mb,
        db_size_gb: snapshot.db_size_gb,
        restarts: snapshot.restarts,
        rolled_back_txns: snapshot.rolled_back_txns,
        committed_txns: snapshot.committed_txns,
        stats_reset_at: snapshot.stats_reset_at,
        oom_kills: snapshot.oom_kills,
        deadlocks: snapshot.deadlocks,
        snapshot_taken_at: now,
      })

    if (snapshotError) {
      result.errors.push(`snapshot insert: ${snapshotError.message}`)
    } else {
      result.snapshotInserted = true
    }

    console.log('[monitor-db-health] snapshot', JSON.stringify(snapshot))

    // 3. Buscar thresholds configuráveis
    const { data: thresholds, error: thresholdsError } = await supabase
      .from('db_health_thresholds')
      .select('*')

    if (thresholdsError) {
      result.errors.push(`thresholds read: ${thresholdsError.message}`)
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const thresholdMap = new Map(thresholds!.map((t: Threshold) => [t.signal, t]))

    // 4. Avaliar alertas
    const alerts = evaluateAlerts(snapshot, thresholdMap)

    if (alerts.length > 0) {
      // Deduplicar: só insere novo alerta se não houver um aberto recente (dentro da janela de dedup)
      for (const alert of alerts) {
        const windowStart = new Date(Date.now() - alert.durationMinutes * 60 * 1000).toISOString()
        const { data: existing, error: existingError } = await supabase
          .from('db_health_alerts')
          .select('id')
          .eq('signal', alert.signal)
          .eq('severity', alert.severity)
          .in('status', ['open', 'silenced'])
          .gte('created_at', windowStart)
          .maybeSingle()

        if (existingError) {
          result.errors.push(`dedup read (${alert.signal}): ${existingError.message}`)
          continue
        }
        if (existing) {
          console.log(`[monitor-db-health] alert ${alert.signal}/${alert.severity} dedup skipped`)
          continue
        }

        // Inserir alerta
        const { data: inserted, error: insertError } = await supabase
          .from('db_health_alerts')
          .insert({
            signal: alert.signal,
            severity: alert.severity,
            status: 'open',
            value: alert.value,
            threshold: alert.threshold,
            message: alert.message,
            suggested_tier: alert.suggestedTier,
            metadata: { snapshot, evaluated_at: now },
          })
          .select('id')
          .single()

        if (insertError) {
          result.errors.push(`alert insert (${alert.signal}): ${insertError.message}`)
          continue
        }

        result.alertsInserted++
        alert.id = inserted!.id
      }

      // 5. Notificar sys_admins (apenas alertas novos)
      const newAlerts = alerts.filter((a) => a.id)
      if (newAlerts.length > 0) {
        try {
          const { data: admins } = await supabase
            .from('user_roles')
            .select('user_id')
            .eq('role', 'sys_admin')

          if (admins && admins.length > 0) {
            const rows: any[] = []
            for (const alert of newAlerts) {
              for (const ad of admins) {
                rows.push({
                  user_id: ad.user_id,
                  organization_id: null,
                  title: alert.title,
                  message: alert.message,
                  type: alert.severity === 'critical' ? 'error' : 'warning',
                  metadata: { source: 'monitor-db-health', signal: alert.signal, suggested_tier: alert.suggestedTier },
                })
              }
            }
            await supabase.from('notifications').insert(rows)
            result.alertsNotified += rows.length
            console.log(`[monitor-db-health] sent ${rows.length} notifications to sys_admins`)
          }
        } catch (e) {
          result.errors.push(`notify admins: ${e instanceof Error ? e.message : String(e)}`)
        }
        // 5b. Enviar email para sys_admins (com cooldown de 6h por sinal+severidade)
        try {
          await sendAlertEmails(supabase, newAlerts, result)
        } catch (e) {
          result.errors.push(`email admins: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }


    // 6. Auto-resolver alertas antigos cujo sinal voltou ao normal
    await resolveRecoveredAlerts(supabase, snapshot, thresholdMap)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    result.errors.push(`top-level: ${msg}`)
    console.error('[monitor-db-health] top-level error', msg)
  }

  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
})

async function collectSnapshot(supabase: any): Promise<HealthSnapshot> {
  const dbName = 'postgres'
  const snapshot: HealthSnapshot = {
    memory_pct: null,
    connections_used: 0,
    connections_max: 60,
    pool_clients_used: 0,
    pool_clients_max: 200,
    data_disk_pct: null,
    wal_size_mb: 0,
    db_size_gb: 0,
    restarts: 0,
    rolled_back_txns: 0,
    committed_txns: 0,
    stats_reset_at: null,
    oom_kills: 0,
    deadlocks: 0,
  }

  // Conexões ativas
  try {
    const { data, error } = await supabase.rpc('get_db_active_connections')
    if (!error && data !== null && data !== undefined) {
      snapshot.connections_used = Number(data) || 0
    } else if (error) {
      console.warn('[monitor-db-health] get_db_active_connections failed', error)
    }
  } catch (e) {
    console.warn('[monitor-db-health] connections count exception', e)
  }

  // Stats do banco (rollbacks, deadlocks, tamanho, WAL)
  try {
    const { data, error } = await supabase.rpc('get_db_health_core_metrics')
    if (!error && data && data.length > 0) {
      const row = data[0]
      snapshot.rolled_back_txns = Number(row.xact_rollback || 0)
      snapshot.committed_txns = Number(row.xact_commit || 0)
      snapshot.stats_reset_at = row.stats_reset ? String(row.stats_reset) : null
      snapshot.deadlocks = Number(row.deadlocks || 0)
      snapshot.db_size_gb = Number(row.db_size_gb || 0)
      snapshot.wal_size_mb = Number(row.wal_size_mb || 0)
    } else if (error) {
      console.warn('[monitor-db-health] get_db_health_core_metrics failed', error)
    }
  } catch (e) {
    console.warn('[monitor-db-health] core metrics exception', e)
  }

  return snapshot
}

function evaluateAlerts(
  snapshot: HealthSnapshot,
  thresholdMap: Map<string, Threshold>,
): Array<{
  signal: string
  severity: 'warning' | 'critical'
  value: number
  threshold: number
  durationMinutes: number
  message: string
  title: string
  suggestedTier: string
  id?: string
}> {
  const alerts: ReturnType<typeof evaluateAlerts> = []
  const now = new Date().toLocaleString('pt-BR')

  const signals = [
    { signal: 'memory', value: snapshot.memory_pct, suffix: '%', active: snapshot.memory_pct !== null },
    { signal: 'connections', value: (snapshot.connections_used / Math.max(snapshot.connections_max, 1)) * 100, suffix: '%', active: true },
    { signal: 'disk', value: snapshot.data_disk_pct, suffix: '%', active: snapshot.data_disk_pct !== null },
    { signal: 'oom', value: snapshot.oom_kills, suffix: '', active: true },
    { signal: 'deadlocks', value: snapshot.deadlocks, suffix: '', active: true },
  ]

  for (const s of signals) {
    if (!s.active || s.value === null || s.value === undefined) continue
    const t = thresholdMap.get(s.signal)
    if (!t || !t.enabled) continue

    const severity = s.value >= t.critical_threshold ? 'critical' : s.value >= t.warning_threshold ? 'warning' : null
    if (!severity) continue

    const label = s.signal === 'memory' ? 'Memória' : s.signal === 'connections' ? 'Conexões' : s.signal === 'disk' ? 'Disco' : s.signal === 'oom' ? 'OOM kills' : 'Deadlocks'
    const displayValue = s.signal === 'connections' ? `${snapshot.connections_used}/${snapshot.connections_max}` : `${s.value}${s.suffix}`
    const message = `${label} atingiu ${displayValue} (limite ${severity === 'critical' ? 'crítico' : 'de alerta'}: ${severity === 'critical' ? t.critical_threshold : t.warning_threshold}${s.suffix}). Sugestão: ${TIER_SUGGESTIONS[s.signal]}. Hora: ${now}.`
    const title = `${severity === 'critical' ? '🚨' : '⚠️'} Banco: ${label} ${severity === 'critical' ? 'crítico' : 'elevado'}`

    alerts.push({
      signal: s.signal,
      severity,
      value: Number(s.value.toFixed(2)),
      threshold: severity === 'critical' ? t.critical_threshold : t.warning_threshold,
      durationMinutes: t.duration_minutes,
      message,
      title,
      suggestedTier: TIER_SUGGESTIONS[s.signal],
    })
  }

  return alerts
}

async function resolveRecoveredAlerts(supabase: any, snapshot: HealthSnapshot, thresholdMap: Map<string, Threshold>) {
  try {
    const { data: openAlerts, error } = await supabase
      .from('db_health_alerts')
      .select('id, signal, severity, threshold')
      .eq('status', 'open')

    if (error || !openAlerts) return

    for (const alert of openAlerts) {
      const t = thresholdMap.get(alert.signal)
      if (!t || !t.enabled) continue

      let currentValue: number | null = null
      if (alert.signal === 'memory') currentValue = snapshot.memory_pct
      else if (alert.signal === 'connections') currentValue = (snapshot.connections_used / Math.max(snapshot.connections_max, 1)) * 100
      else if (alert.signal === 'disk') currentValue = snapshot.data_disk_pct
      else if (alert.signal === 'oom') currentValue = snapshot.oom_kills
      else if (alert.signal === 'deadlocks') currentValue = snapshot.deadlocks

      if (currentValue === null) continue
      const limit = alert.severity === 'critical' ? t.critical_threshold : t.warning_threshold
      if (currentValue < limit) {
        await supabase
          .from('db_health_alerts')
          .update({ status: 'resolved', resolved_at: new Date().toISOString() })
          .eq('id', alert.id)
        console.log(`[monitor-db-health] resolved alert ${alert.id} (${alert.signal})`)
      }
    }
  } catch (e) {
    console.warn('[monitor-db-health] resolve recovered alerts failed', e)
  }
}

// Destinatário vem da fonte única (`_shared/adminAlertRecipient.ts`).
const ADMIN_URL = 'https://app-axia.com.br/admin/saude-banco'
const SIGNAL_LABELS: Record<string, string> = {
  memory: 'Memória',
  connections: 'Conexões',
  disk: 'Disco',
  oom: 'OOM kills',
  deadlocks: 'Deadlocks',
}

async function isEmailAlertsEnabled(supabase: any): Promise<boolean> {
  try {
    const { data } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', 'db_health_email_enabled')
      .maybeSingle()
    // Default enabled (fail-safe: opt-in disable via toggle)
    return data?.value === false ? false : true
  } catch {
    return true
  }
}

async function sendAlertEmails(
  supabase: any,
  alerts: Array<{
    id?: string
    signal: string
    severity: 'warning' | 'critical'
    value: number
    threshold: number
    suggestedTier: string
    message: string
  }>,
  result: { errors: string[] },
) {
  const enabled = await isEmailAlertsEnabled(supabase)
  if (!enabled) {
    console.log('[monitor-db-health] email alerts disabled via app_settings')
    return
  }

  const adminEmail = adminAlertEmail()
  if (!adminEmail) {
    console.warn('[monitor-db-health] sem destinatário de alerta configurado')
    return
  }

  const cooldownSince = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()


  for (const alert of alerts) {
    if (!alert.id) continue

    // Cooldown: same signal + severity já emailado nas últimas 6h?
    // Fonte da verdade: `db_health_alerts.metadata.email_sent_at`.
    try {
      const { data: recent } = await supabase
        .from('db_health_alerts')
        .select('id')
        .eq('signal', alert.signal)
        .eq('severity', alert.severity)
        .neq('id', alert.id)
        .gte('created_at', cooldownSince)
        .not('metadata->>email_sent_at', 'is', null)
        .limit(1)
      if (recent && recent.length > 0) {
        console.log(`[monitor-db-health] email cooldown skip ${alert.signal}/${alert.severity}`)
        continue
      }
    } catch (e) {
      console.warn('[monitor-db-health] cooldown check failed, sending anyway', e)
    }

    const label = SIGNAL_LABELS[alert.signal] || alert.signal
    const isPct = alert.signal === 'memory' || alert.signal === 'connections' || alert.signal === 'disk'
    const suffix = isPct ? '%' : ''

    try {
      const emailResult = await sendAppEmail({
          templateName: 'db-health-alert',
          recipientEmail: adminEmail,
          idempotencyKey: `db-health-${alert.id}`,
          templateData: {
            signalLabel: label,
            signalKey: alert.signal,
            severity: alert.severity,
            value: `${alert.value}${suffix}`,
            threshold: `${alert.threshold}${suffix}`,
            suggestedTier: alert.suggestedTier,
            occurredAt: new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
            adminUrl: ADMIN_URL,
          },
        })

      const sendError = emailResult.sent ? null : (emailResult.reason === 'send_failed' ? emailResult.error : 'recipient_suppressed')
      if (sendError) {
        result.errors.push(`email ${alert.signal}: ${sendError}`)
        continue
      }

      // Marca no alerta que já emailamos (base do cooldown)
      await supabase
        .from('db_health_alerts')
        .update({
          metadata: {
            signal: alert.signal,
            severity: alert.severity,
            email_sent_at: new Date().toISOString(),
          },
        })
        .eq('id', alert.id)

      console.log(`[monitor-db-health] email sent ${alert.signal}/${alert.severity}`)
    } catch (e) {
      result.errors.push(`email ${alert.signal}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

