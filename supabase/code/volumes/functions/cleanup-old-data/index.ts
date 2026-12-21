import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { aiConsentRequestNotice, aiConsentUnverifiedPhoneNotice, CONSENT_NOTICE_VERSION } from '../_shared/whatsapp/consentNotice.ts'
import { markConsentAsked } from '../_shared/whatsapp/consentReply.ts'
import { buildEvolutionEndpoint, resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { isWithinAllowedWindow } from '../_shared/lifecycle/types.ts'
import { phoneVariantsForLookup } from '../_shared/phoneNormalize.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

// ── Lembrete proativo do aceite de IA (04/10/2026) ──────────────────────────
// O portão de consentimento é REATIVO: só fala quando a pessoa manda nova
// mensagem. Quem guarda mensagem e fica em silêncio nunca mais era lembrado —
// e a guarda expira em 7 dias. Este lembrete roda na reconciliação que já
// existe (sem cron novo): 1x/24h, teto de 3 na vida da guarda, sempre dentro
// da janela permitida do lifecycle (nunca de madrugada). Recusou = nunca
// recebe. Robô (ai_consent_bot) = nunca recebe, sem laço.
const REMINDER_MAX = 3
const REMINDER_CADENCE_MS = 24 * 60 * 60 * 1000

async function sendEvolutionText(instance: string, phone: string, text: string): Promise<boolean> {
  const endpoint = buildEvolutionEndpoint(Deno.env.get('EVOLUTION_API_URL'), 'message/sendText', instance)
  const key = Deno.env.get('EVOLUTION_API_KEY')
  if (!endpoint || !key) {
    console.warn('[consent_reminder] Evolution API not configured — skipping send')
    return false
  }
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key },
      body: JSON.stringify({ number: phone, text, delay: 800 }),
      signal: AbortSignal.timeout(15000),
    })
    if (!resp.ok) {
      console.warn('[consent_reminder_send_http]', resp.status, (await resp.text()).slice(0, 200))
      return false
    }
    return true
  } catch (error) {
    console.warn('[consent_reminder_send_error]', error)
    return false
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    // Reconciliação periódica: o aceite pode ser salvo mesmo se a chamada
    // imediata de liberação falhar. Nenhuma mensagem depende de nova fala.
    const { data: consentHolds, error: consentLookupError } = await supabase
      .from('whatsapp_consent_holds').select('id, user_id, phone, instance_name, organization_id, expires_at, release_outcome, queue_id, reminder_count, last_reminder_at, message_type')
      .is('release_outcome', null).order('received_at', { ascending: true }).limit(200)
    if (consentLookupError) console.error('[consent_cleanup_lookup]', consentLookupError)
    // Jobs barrados pelo portão sem guarda (falha de gravação) de quem já aceitou.
    const { data: orphanUsers, error: orphanError } = await supabase.rpc('consent_orphan_users')
    if (orphanError) console.error('[consent_cleanup_orphans]', orphanError)
    const users = [...new Set([
      ...(consentHolds || []).filter((h) => !h.expires_at || new Date(h.expires_at).getTime() > Date.now()).map((h) => h.user_id),
      ...((orphanUsers as string[] | null) || []),
    ])]
    for (const userId of users) {
      const { data: profile } = await supabase.from('profiles').select('ai_consent_at, ai_consent_declined_at, full_name, phone_verified_at').eq('user_id', userId).maybeSingle()

      // Sem decisão (nem aceite, nem recusa): lembrete proativo.
      if (!profile?.ai_consent_at && !profile?.ai_consent_declined_at) {
        const liveHolds = (consentHolds || []).filter((h) => h.user_id === userId && (!h.expires_at || new Date(h.expires_at).getTime() > Date.now()))
        const oldest = liveHolds[0] // já vem em ordem de received_at
        if (!oldest) continue
        if ((oldest.reminder_count ?? 0) >= REMINDER_MAX) {
          console.log('[consent_reminder_cap_reached]', userId)
          continue
        }
        const lastAt = oldest.last_reminder_at ? new Date(oldest.last_reminder_at).getTime() : 0
        if (lastAt && Date.now() - lastAt < REMINDER_CADENCE_MS) continue
        if (!isWithinAllowedWindow({ quiet_hours_start: 7, quiet_hours_end: 22 })) {
          console.log('[consent_reminder_quiet_window]', userId)
          continue
        }
        // Robô não entra em laço (ai_consent_bot nunca recebe). E a cadência é
        // compartilhada com o portão: se um aviso reactivo/proativo saiu nas
        // últimas 24h, o lembrete proativo não duplica.
        const { canonical: holdCanonical, legacy: holdLegacy } = phoneVariantsForLookup(oldest.phone)
        const holdPhoneVariants = Array.from(new Set([oldest.phone, holdCanonical, ...holdLegacy].filter(Boolean)))
        const { data: recentAssistant } = await supabase
          .from('whatsapp_conversations')
          .select('created_at, metadata')
          .in('phone', holdPhoneVariants)
          .eq('role', 'assistant')
          .order('created_at', { ascending: false })
          .limit(5)
        const recentNotice = (recentAssistant || []).some((r: any) => {
          const status = r.metadata?.status
          if (status === 'ai_consent_bot') return true
          if (status === 'ai_consent_required' || status === 'ai_consent_held' || status === 'ai_consent_unverified') {
            return Date.now() - new Date(r.created_at).getTime() < REMINDER_CADENCE_MS
          }
          return false
        })
        if (recentNotice) {
          console.log('[consent_reminder_skip_recent_notice]', userId, oldest.phone.slice(-4))
          continue
        }
        const instance = oldest.instance_name || await resolveInstanceName(supabase, { phone: oldest.phone, organizationId: oldest.organization_id })
        if (!instance) {
          console.warn('[consent_reminder_no_instance]', userId, oldest.phone.slice(-4))
          continue
        }
        const heldKind = oldest.message_type === 'audio' || oldest.message_type === 'image' ? oldest.message_type : 'text'
        // "Responda *1*" só para número confirmado: os demais ouvem onde confirmar.
        const phoneConfirmed = !!profile?.phone_verified_at
        const text = phoneConfirmed ? aiConsentRequestNotice(profile?.full_name, heldKind) : aiConsentUnverifiedPhoneNotice(profile?.full_name, heldKind)
        const ok = await sendEvolutionText(instance, oldest.phone, text)
        if (!ok) {
          console.error('[consent_reminder_send_failed]', userId, oldest.phone.slice(-4))
          continue // falha não queima o teto nem a cadência — tenta de novo na próxima hora
        }
        await markConsentAsked(supabase, userId, phoneConfirmed ? CONSENT_NOTICE_VERSION.request : CONSENT_NOTICE_VERSION.unverified)
        // Cadência durável: grava na guarda (nunca memória de módulo).
        const { error: reminderUpdateError } = await supabase
          .from('whatsapp_consent_holds')
          .update({ reminder_count: (oldest.reminder_count ?? 0) + 1, last_reminder_at: new Date().toISOString() })
          .eq('user_id', userId)
          .is('release_outcome', null)
        if (reminderUpdateError) console.error('[consent_reminder_cadence_write]', reminderUpdateError)
        // Mesma marca do portão: a cadência reativa e a proativa se somam sem duplicar.
        const { error: convError } = await supabase.from('whatsapp_conversations').insert({
          phone: oldest.phone,
          organization_id: oldest.organization_id,
          role: 'assistant',
          content: text,
          media_type: null,
          delivered: true,
          metadata: { status: phoneConfirmed ? 'ai_consent_required' : 'ai_consent_unverified', capability_id: 'system:ai_consent_required', intent_source: 'system_path', delivered: true, proactive_reminder: true },
        })
        if (convError) console.error('[consent_reminder_conversation_write]', convError)
        console.log('[consent_reminder_sent]', userId, oldest.phone.slice(-4), `#${(oldest.reminder_count ?? 0) + 1}`)
        continue
      }

      try {
        const response = await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/whatsapp-consent-release`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}` },
          body: JSON.stringify({ user_id: userId }), signal: AbortSignal.timeout(15000),
        })
        if (!response.ok) console.error('[consent_cleanup_release_http]', response.status)
        else {
          const outcome = await response.json()
          if (outcome.error) console.error('[consent_cleanup_release_incomplete]', userId, outcome.error)
        }
      } catch (error) { console.error('[consent_cleanup_release]', error) }
    }
    // Retenção explícita: expiração e mídia concluída são removidas juntas.
    // Não apagar bytes enquanto o job ainda pode ser repetido pela fila.
    const { data: removable } = await supabase.from('whatsapp_consent_holds')
      .select('id, media_path, expires_at, queue_id, release_outcome')
      .or(`expires_at.lt.${new Date().toISOString()},release_outcome.eq.declined,release_outcome.eq.media_unavailable`)
      .limit(200)
    for (const hold of removable || []) {
      if (hold.queue_id) {
        const { data: job } = await supabase.from('message_queue').select('status').eq('id', hold.queue_id).maybeSingle()
        if (job && job.status !== 'completed') continue
      }
      if (hold.media_path) {
        const { error } = await supabase.storage.from('wa-consent-pending').remove([hold.media_path])
        if (error) { console.error('[consent_cleanup_media]', hold.id, error); continue }
      }
      const { error } = await supabase.from('whatsapp_consent_holds').delete().eq('id', hold.id)
      if (error) console.error('[consent_cleanup_row]', hold.id, error)
    }

    // Phase 2.7 — more aggressive retention windows
    // 1. Delete webhooks_log older than 30 days (was 90)
    const thirtyDaysAgoLogs = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
    const { count: logsDeleted, error: logsError } = await supabase
      .from('webhooks_log')
      .delete({ count: 'exact' })
      .lt('created_at', thirtyDaysAgoLogs)

    if (logsError) console.error('Error deleting old logs:', logsError.message)

    // 2. Delete error_logs older than 7 days
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    const { count: errorLogsDeleted, error: errorLogsError } = await supabase
      .from('error_logs')
      .delete({ count: 'exact' })
      .lt('created_at', sevenDaysAgo)

    if (errorLogsError) console.error('Error deleting old error_logs:', errorLogsError.message)

    // 2b. Delete orphaned __processing__ placeholders older than 1 hour
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const { count: processingDeleted, error: processingError } = await supabase
      .from('whatsapp_conversations')
      .delete({ count: 'exact' })
      .eq('content', '__processing__')
      .lt('created_at', oneHourAgo)

    if (processingError) console.error('Error deleting orphaned __processing__:', processingError.message)

    // 3. Delete read notifications older than 30 days
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const { count: notificationsDeleted, error: notifError } = await supabase
      .from('notifications')
      .delete({ count: 'exact' })
      .eq('read', true)
      .lt('created_at', thirtyDaysAgo)

    if (notifError) console.error('Error deleting old notifications:', notifError.message)

    // 3. Delete old whatsapp_conversations older than 60 days (was 90)
    const { count: convosDeleted, error: convoError } = await supabase
      .from('whatsapp_conversations')
      .delete({ count: 'exact' })
      .lt('created_at', sixtyDaysAgo)

    if (convoError) console.error('Error deleting old conversations:', convoError.message)

    // 3b. Delete completed/failed message_queue items older than 3 days (was 7)
    const { count: queueDeleted, error: queueError } = await supabase
      .from('message_queue')
      .delete({ count: 'exact' })
      .in('status', ['completed', 'failed'])
      .lt('created_at', threeDaysAgo)

    if (queueError) console.error('Error deleting old queue items:', queueError.message)

    // 3b2. Delete classification_cache entries older than 90 days (replaces removed cron job 3)
    const ninetyDaysAgoCache = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()
    const { count: classCacheDeleted, error: classCacheError } = await supabase
      .from('classification_cache')
      .delete({ count: 'exact' })
      .lt('created_at', ninetyDaysAgoCache)

    if (classCacheError) console.error('Error deleting old classification_cache:', classCacheError.message)

    // 3c. Delete deletion_audit_log older than 90 days
    const { count: auditDeleted, error: auditError } = await supabase
      .from('deletion_audit_log')
      .delete({ count: 'exact' })
      .lt('deleted_at', ninetyDaysAgo)

    if (auditError) console.error('Error deleting old deletion_audit_log:', auditError.message)

    // 3d. Delete quote_sync_logs older than 30 days
    const thirtyDaysAgoQuotes = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const { count: quoteLogsDeleted, error: quoteLogsError } = await supabase
      .from('quote_sync_logs')
      .delete({ count: 'exact' })
      .lt('started_at', thirtyDaysAgoQuotes)

    if (quoteLogsError) console.error('Error deleting old quote_sync_logs:', quoteLogsError.message)

    // 4. Cleanup old comprovantes from storage
    //
    // IMPORTANTE: o caminho real é `{orgId}/{userId}/{arquivo}`. A versão antiga
    // listava só `{orgId}/`, recebia PASTAS (sem `created_at`) e nunca apagava
    // nada. Aqui a travessia é recursiva e só considera objetos de verdade.
    let storageFilesDeleted = 0
    let expiringSoonWarnings = 0
    try {
      const { data: retentionSettings } = await supabase
        .from('storage_retention_settings')
        .select('organization_id, retention_months')

      const retentionMap = new Map<string, number>()
      for (const s of retentionSettings ?? []) {
        retentionMap.set(s.organization_id, s.retention_months || 12)
      }

      /** Lista recursivamente todos os arquivos de um prefixo do bucket. */
      const listFilesRecursive = async (
        prefix: string,
        depth = 0,
      ): Promise<Array<{ path: string; createdAt: string | null }>> => {
        if (depth > 3) return []
        const { data, error } = await supabase.storage
          .from('comprovantes')
          .list(prefix, { limit: 1000, sortBy: { column: 'name', order: 'asc' } })

        if (error) {
          console.error(`Error listing "${prefix}":`, error.message)
          return []
        }

        const out: Array<{ path: string; createdAt: string | null }> = []
        for (const entry of data ?? []) {
          if (!entry.name || entry.name.startsWith('.')) continue
          const path = prefix ? `${prefix}/${entry.name}` : entry.name
          // Pasta: o Storage devolve `id: null` para prefixos.
          if (!entry.id) {
            out.push(...(await listFilesRecursive(path, depth + 1)))
          } else {
            out.push({ path, createdAt: entry.created_at ?? null })
          }
        }
        return out
      }

      const { data: orgFolders, error: listError } = await supabase.storage
        .from('comprovantes')
        .list('', { limit: 1000 })

      if (listError) {
        console.error('Error listing comprovantes folders:', listError.message)
      } else {
        for (const folder of orgFolders ?? []) {
          if (!folder.name || folder.name.startsWith('.') || folder.id) continue

          const orgId = folder.name
          const retentionMonths = retentionMap.get(orgId) || 12

          const cutoffDate = new Date()
          cutoffDate.setMonth(cutoffDate.getMonth() - retentionMonths)

          // Aviso D-30: arquivos que vencem nos próximos 30 dias.
          const warnDate = new Date(cutoffDate)
          warnDate.setDate(warnDate.getDate() + 30)

          const files = await listFilesRecursive(orgId)
          if (files.length === 0) continue

          const filesToDelete: string[] = []
          let expiringSoon = 0
          for (const file of files) {
            if (!file.createdAt) continue
            const fileDate = new Date(file.createdAt)
            if (fileDate < cutoffDate) filesToDelete.push(file.path)
            else if (fileDate < warnDate) expiringSoon++
          }

          // Avisa o dono da conta ANTES de apagar, uma vez por dia no máximo.
          if (expiringSoon > 0) {
            const { data: owners } = await supabase
              .from('organization_memberships')
              .select('user_id')
              .eq('organization_id', orgId)
              .eq('role', 'owner')

            const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
            for (const owner of owners ?? []) {
              const { count } = await supabase
                .from('notifications')
                .select('id', { count: 'exact', head: true })
                .eq('user_id', owner.user_id)
                .eq('type', 'storage_expiring')
                .gte('created_at', since)

              if ((count ?? 0) > 0) continue

              await supabase.from('notifications').insert({
                user_id: owner.user_id,
                organization_id: orgId,
                type: 'storage_expiring',
                title: 'Comprovantes perto do fim da guarda',
                message: `${expiringSoon} comprovante(s) completam ${retentionMonths} meses nos próximos 30 dias. Baixe o que quiser guardar ou estenda o período em Configurações.`,
                read: false,
              })
              expiringSoonWarnings++
            }
          }

          if (filesToDelete.length === 0) continue

          // Remove em lotes de 100 (limite prático da API de storage).
          for (let i = 0; i < filesToDelete.length; i += 100) {
            const batch = filesToDelete.slice(i, i + 100)
            const { error: removeError } = await supabase.storage
              .from('comprovantes')
              .remove(batch)

            if (removeError) {
              console.error(`Error removing files for org ${orgId}:`, removeError.message)
              continue
            }
            storageFilesDeleted += batch.length

            for (const filePath of batch) {
              const fullUrl = `%${filePath}%`
              await supabase
                .from('contas_pagar')
                .update({ comprovante_url: null })
                .eq('organization_id', orgId)
                .like('comprovante_url', fullUrl)

              await supabase
                .from('contas_receber')
                .update({ comprovante_url: null })
                .eq('organization_id', orgId)
                .like('comprovante_url', fullUrl)
            }
          }
        }
      }
    } catch (storageErr) {
      console.error('Storage cleanup error:', storageErr)
    }


    const result = {
      success: true,
      cleaned: {
        webhooks_log: logsDeleted ?? 0,
        error_logs: errorLogsDeleted ?? 0,
        notifications: notificationsDeleted ?? 0,
        whatsapp_conversations: convosDeleted ?? 0,
        whatsapp_orphaned_processing: processingDeleted ?? 0,
        message_queue: queueDeleted ?? 0,
        classification_cache: classCacheDeleted ?? 0,
        storage_comprovantes: storageFilesDeleted,
        storage_expiring_warnings: expiringSoonWarnings,
      },
      thresholds: {
        webhooks_log: '30 days',
        error_logs: '7 days',
        notifications: '30 days (read only)',
        whatsapp_conversations: '60 days',
        whatsapp_orphaned_processing: '1 hour',
        message_queue: '3 days (completed/failed)',
        classification_cache: '90 days',
        storage_comprovantes: 'org-specific (default 12 months)',
      },
    }

    console.log('Cleanup completed:', JSON.stringify(result))

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    console.error('Cleanup error:', e)
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : 'Unknown error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
