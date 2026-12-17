import { sendAppEmail } from '../_shared/appEmail.ts'
/**
 * whatsapp-connection-hook — eventos de INFRAESTRUTURA da Evolution API.
 *
 * Recebe:
 *  - CONNECTION_UPDATE  → estado da sessão (open | connecting | close)
 *  - QRCODE_UPDATED     → sessão morreu, precisa reparear (GRAVÍSSIMO)
 *  - LOGOUT_INSTANCE / REMOVE_INSTANCE → sessão encerrada (GRAVÍSSIMO)
 *  - SEND_MESSAGE       → contador de saída (auditoria leve)
 *  - CALL               → ligação recebida; a Axia responde por texto
 *
 * Regra de alerta (sys_admin):
 *  - QR / LOGOUT / REMOVE → alerta IMEDIATO (painel + push + e-mail)
 *  - close / connecting   → alerta só depois de 20 minutos E confirmado ao vivo
 *    na Evolution. Reconexão silenciosa cancela em silêncio; consulta que falha
 *    adia o alarme. E-mail só para queda grave e confirmada; painel e push
 *    recebem toda mudança de estado, inclusive a volta ao normal.
 *
 * O sweep dos alertas vencidos roda em `mode: "check"` (chamado pelo cron).
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { buildEvolutionEndpoint } from '../_shared/evolutionUrl.ts'
import { phoneVariantsForLookup } from '../_shared/phoneNormalize.ts'
import { adminAlertEmail } from '../_shared/adminAlertRecipient.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { safeEqual } from '../_shared/safeEqual.ts'


const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

// Destino dos alertas de infraestrutura: fonte única em `_shared`. Endereço
// fixo sem caixa postal devolve, entra na lista de bloqueio e cala o alerta —
// foi exatamente o que aconteceu com admin@app-axia.com.br.


const ADMIN_URL = 'https://app-axia.com.br/admin/whatsapp?tab=conexao'
// Queda comum reconecta sozinha quase sempre dentro de 20 minutos. Alarme antes
// disso é alarme falso — e alarme falso por e-mail cansa e custa.
const GRACE_MS = 20 * 60 * 1000
const ALERT_COOLDOWN_MS = 2 * 60 * 60 * 1000
const PROBE_TIMEOUT_MS = 4_000

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

type Severity = 'info' | 'warning' | 'critical'

function normalizeState(raw: unknown): string {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'open' || s === 'connected') return 'open'
  if (s === 'connecting') return 'connecting'
  if (s === 'close' || s === 'closed') return 'close'
  return s || 'unknown'
}

function digits(v: unknown): string {
  return String(v ?? '').replace(/\D/g, '')
}

function phoneFromRemoteJid(jid: unknown): string {
  return digits(String(jid ?? '').split('@')[0])
}

async function sendText(phone: string, instance: string, text: string): Promise<boolean> {
  const url = Deno.env.get('EVOLUTION_API_URL')
  const key = Deno.env.get('EVOLUTION_API_KEY')
  const endpoint = buildEvolutionEndpoint(url, 'message/sendText', instance)
  if (!endpoint || !key) return false
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key },
      body: JSON.stringify({ number: phone, text }),
    })
    return res.ok
  } catch {
    return false
  }
}

/** Copy Axia-first para ligação recebida. */
function callReplyText(known: boolean): string {
  if (known) {
    return (
      '📞 *Oi! Vi que você me ligou.*\n\n' +
      'Eu ainda não atendo por voz — mas por aqui eu resolvo rapidinho. ' +
      'É só me mandar em texto, áudio ou foto do comprovante.\n\n' +
      '_Ex.: "mercado 82,40 no crédito" ou manda o áudio contando o que rolou._'
    )
  }
  return (
    '📞 *Oi! Aqui é a Axia.*\n\n' +
    'Ainda não atendo ligações — trabalho por mensagem mesmo. ' +
    'Me conta por aqui o que você precisa que eu te ajudo.\n\n' +
    '_Conheça a Axia: https://app-axia.com.br_'
  )
}

async function logEvent(
  supabase: any,
  instance: string,
  event: string,
  state: string | null,
  previousState: string | null,
  severity: Severity,
  detail: Record<string, unknown>,
) {
  const { data } = await supabase
    .from('whatsapp_connection_events')
    .insert({ instance, event, state, previous_state: previousState, severity, detail })
    .select('id')
    .maybeSingle()
  return data?.id as string | undefined
}

async function notifyAdmin(
  supabase: any,
  args: {
    eventId: string
    instance: string
    title: string
    body: string
    severity: Severity
    state: string
    since: string | null
    /** E-mail só para queda grave e confirmada. Painel e push sempre recebem. */
    email: boolean
  },
) {
  await supabase.rpc('emit_admin_notification', {
    _event_type: 'whatsapp_connection',
    _entity_id: args.eventId,
    _title: args.title,
    _body: args.body,
    _route: '/admin/whatsapp?tab=conexao',
    _priority: args.severity === 'critical' ? 'high' : 'normal',
    _payload: { instance: args.instance, state: args.state },
  })

  if (!args.email) return

  // Sem destinatário configurado o alerta ainda existe no painel admin; só o
  // e-mail é pulado — melhor calar que gerar nova devolução.
  const adminEmail = adminAlertEmail()
  if (!adminEmail) return

  try {
    await sendAppEmail({
        templateName: 'whatsapp-instance-alert',
        recipientEmail: adminEmail,

        idempotencyKey: `wa-conn-${args.eventId}`,
        templateData: {
          instance: args.instance,
          state: args.state,
          severity: args.severity,
          title: args.title,
          body: args.body,
          since: args.since
            ? new Date(args.since).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
            : '—',
          occurredAt: new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
          adminUrl: ADMIN_URL,
        },
      })
  } catch (e) {
    console.warn('[wa-conn] email alert failed', (e as Error).message)
  }
}

/**
 * Pergunta o estado ao vivo para a Evolution.
 * 'open'    → conectado agora (alarme cancelado)
 * 'down'    → confirmadamente fora do ar
 * 'unknown' → não deu para confirmar (nunca vira alarme)
 */
async function probeLiveState(instance: string): Promise<'open' | 'down' | 'unknown'> {
  const url = Deno.env.get('EVOLUTION_API_URL')
  const key = Deno.env.get('EVOLUTION_API_KEY')
  const endpoint = buildEvolutionEndpoint(url, 'instance/connectionState', instance)
  if (!endpoint || !key) return 'unknown'
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: { apikey: key },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!res.ok) {
      await res.text().catch(() => {})
      return 'unknown'
    }
    const data = await res.json().catch(() => null)
    const state = normalizeState(data?.instance?.state ?? data?.state)
    if (state === 'open') return 'open'
    if (state === 'close' || state === 'connecting' || state === 'qr') return 'down'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Sweep: queda que passou da carência só vira alarme depois de confirmada ao
 * vivo. Reconexão silenciosa cancela em silêncio; falha de consulta adia.
 */
async function runDueCheck(supabase: any) {
  const nowIso = new Date().toISOString()
  const { data: rows } = await supabase
    .from('whatsapp_instance_health')
    .select('*')
    .not('alert_due_at', 'is', null)
    .lte('alert_due_at', nowIso)

  let fired = 0
  let cancelled = 0
  let deferred = 0
  for (const row of rows ?? []) {
    if (row.state === 'open') {
      await supabase
        .from('whatsapp_instance_health')
        .update({ alert_due_at: null })
        .eq('instance', row.instance)
      continue
    }

    // Confirmação com a fonte antes de qualquer aviso.
    const live = await probeLiveState(row.instance)

    if (live === 'open') {
      // Reconectou sozinho e a Evolution não avisou. Corrige o estado local,
      // registra o fato e cala o alarme.
      await logEvent(
        supabase,
        row.instance,
        'ALERT_CANCELLED_RECOVERED',
        'open',
        row.state,
        'info',
        { since: row.state_since, cancelled_state: row.state },
      )
      await supabase
        .from('whatsapp_instance_health')
        .update({
          state: 'open',
          state_since: nowIso,
          last_connected_at: nowIso,
          alert_due_at: null,
          updated_at: nowIso,
        })
        .eq('instance', row.instance)
      cancelled++
      continue
    }

    if (live === 'unknown') {
      // Sem confirmação não existe alarme: adia uma rodada.
      await supabase
        .from('whatsapp_instance_health')
        .update({ alert_due_at: new Date(Date.now() + 5 * 60 * 1000).toISOString() })
        .eq('instance', row.instance)
      deferred++
      continue
    }

    if (row.last_alert_at && Date.now() - new Date(row.last_alert_at).getTime() < ALERT_COOLDOWN_MS) {
      continue
    }

    const eventId = await logEvent(
      supabase,
      row.instance,
      'ALERT_DUE',
      row.state,
      null,
      'critical',
      { since: row.state_since, live_confirmed: true },
    )
    if (eventId) {
      await notifyAdmin(supabase, {
        eventId,
        instance: row.instance,
        title: `WhatsApp fora do ar há mais de 20 minutos (${row.instance})`,
        body: `A instância está em "${row.state}" desde ${row.state_since}, e a Evolution confirmou agora que segue fora. Nenhuma mensagem entra ou sai enquanto isso.`,
        severity: 'critical',
        state: row.state,
        since: row.state_since,
        email: true,
      })
      fired++
    }
    await supabase
      .from('whatsapp_instance_health')
      .update({ alert_due_at: null, last_alert_at: nowIso })
      .eq('instance', row.instance)
  }
  console.log('[wa-conn] due_check', { fired, cancelled, deferred })
  return fired
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } },
  )

  let payload: any = {}
  try {
    payload = await req.json()
  } catch {
    payload = {}
  }

  // Modo sweep (vigia / admin). Exige autenticação interna (service_role,
  // x-cron-secret ou sys_admin) antes de disparar qualquer varredura.
  // O vigia (`queue_wake`) manda `{ trigger }`, não `{ mode }`.
  if (payload?.mode === 'check' || typeof payload?.trigger === 'string') {
    const authError = await requireCronAuth(req, corsHeaders)
    if (authError) return authError
    const fired = await runDueCheck(supabase)
    return json({ ok: true, mode: 'check', alerts_fired: fired })
  }

  // ——— Porta 1: shared-secret opcional ———
  // Enquanto `WHATSAPP_CONNECTION_SECRET` não estiver configurado na Evolution,
  // a função segue aberta (sem isso os alertas de queda calariam). Assim que o
  // segredo existir, ele passa a ser obrigatório.
  const CONN_SECRET = Deno.env.get('WHATSAPP_CONNECTION_SECRET') || ''
  if (CONN_SECRET) {
    const url = new URL(req.url)
    const provided = url.searchParams.get('secret') || req.headers.get('x-connection-secret') || ''
    if (!safeEqual(provided, CONN_SECRET)) {
      console.warn('[wa_conn_webhook_rejected] bad_secret')
      return json({ error: 'Unauthorized' }, 401)
    }
  }

  const event = String(payload?.event ?? payload?.type ?? '').toUpperCase().replace(/\./g, '_')
  // Sem segredo configurado, nunca responde ligação (evita mandar mensagem
  // para número escolhido por quem forjou o evento).
  if (!CONN_SECRET && event === 'CALL') {
    console.warn('[wa_conn_webhook_call_ignored] no_secret')
    return json({ ok: true, ignored: 'call_without_secret' })
  }
  const instance = String(payload?.instance ?? payload?.instanceName ?? 'default')
  const data = payload?.data ?? {}

  // ——— Porta 2: instância precisa ser conhecida ———
  // Sem isto qualquer um forja um evento com instância inventada e faz a Axia
  // responder por texto (evento CALL) para um telefone arbitrário.
  const { data: knownInstance } = await supabase
    .from('whatsapp_instance_health')
    .select('instance')
    .eq('instance', instance)
    .maybeSingle()
  if (!knownInstance) {
    console.warn('[wa_conn_webhook_unknown_instance]', instance)
    return json({ ok: true, ignored: 'unknown_instance' })
  }

  try {
    const { data: current } = await supabase
      .from('whatsapp_instance_health')
      .select('*')
      .eq('instance', instance)
      .maybeSingle()
    const previousState: string | null = current?.state ?? null
    const nowIso = new Date().toISOString()

    // ——— Ligação recebida ———
    if (event === 'CALL') {
      const call = Array.isArray(data) ? data[0] : data
      const phone = phoneFromRemoteJid(call?.from ?? call?.chatId ?? call?.remoteJid ?? call?.id)
      if (!phone) return json({ ok: true, ignored: 'no_phone' })

      // Não responde a mesma ligação em rajada (60s)
      const { data: recent } = await supabase
        .from('whatsapp_call_log')
        .select('id')
        .eq('phone', phone)
        .gte('created_at', new Date(Date.now() - 60_000).toISOString())
        .limit(1)
      if (recent && recent.length > 0) return json({ ok: true, deduped: true })

      const normalized = phoneVariantsForLookup(phone).canonical || phone
      const { data: prof } = await supabase
        .from('profiles')
        .select('user_id')
        .eq('phone_normalized', normalized)
        .maybeSingle()
      const known = !!prof?.user_id
      const replied = await sendText(phone, instance, callReplyText(known))
      await supabase
        .from('whatsapp_call_log')
        .insert({ instance, phone, is_known_user: known, replied })
      return json({ ok: true, event, replied })
    }

    // ——— Contador de saída ———
    if (event === 'SEND_MESSAGE') {
      const today = nowIso.slice(0, 10)
      const sameDay = current?.sent_count_date === today
      await supabase.from('whatsapp_instance_health').upsert({
        instance,
        state: current?.state ?? 'open',
        state_since: current?.state_since ?? nowIso,
        last_event_at: nowIso,
        sent_count_today: sameDay ? (current?.sent_count_today ?? 0) + 1 : 1,
        sent_count_date: today,
        updated_at: nowIso,
      })
      return json({ ok: true, event })
    }

    // ——— Eventos de sessão ———
    let state = previousState ?? 'unknown'
    let severity: Severity = 'info'
    let immediate = false
    let title = ''
    let body = ''

    if (event === 'CONNECTION_UPDATE') {
      state = normalizeState(data?.state ?? data?.connection ?? payload?.state)
      severity = state === 'open' ? 'info' : 'warning'
    } else if (event === 'QRCODE_UPDATED') {
      state = 'qr'
      severity = 'critical'
      immediate = true
      title = `WhatsApp pedindo QR Code (${instance})`
      body = 'A sessão caiu de vez: a Evolution está gerando novo QR Code. Nada entra nem sai até parear de novo.'
    } else if (event === 'LOGOUT_INSTANCE' || event === 'REMOVE_INSTANCE') {
      state = 'logout'
      severity = 'critical'
      immediate = true
      title = `WhatsApp desconectado (${instance})`
      body = event === 'REMOVE_INSTANCE'
        ? 'A instância foi removida da Evolution.'
        : 'A instância fez logout. É preciso reconectar para voltar a receber mensagens.'
    } else {
      return json({ ok: true, ignored: event || 'unknown_event' })
    }

    const changed = state !== previousState
    const stateSince = changed ? nowIso : (current?.state_since ?? nowIso)

    const patch: Record<string, unknown> = {
      instance,
      state,
      state_since: stateSince,
      last_event_at: nowIso,
      updated_at: nowIso,
    }
    if (state === 'open') {
      patch.last_connected_at = nowIso
      patch.alert_due_at = null
    } else {
      if (state === 'qr') patch.last_qr_at = nowIso
      if (previousState === 'open' || !current) patch.last_disconnect_at = nowIso
      patch.alert_due_at = immediate ? nowIso : new Date(Date.now() + GRACE_MS).toISOString()
    }
    await supabase.from('whatsapp_instance_health').upsert(patch)

    if (changed || immediate) {
      const eventId = await logEvent(supabase, instance, event, state, previousState, severity, {
        raw_state: data?.state ?? data?.connection ?? null,
      })

      // Recuperação: avisa que voltou (sem spam — só se estava alertado)
      if (state === 'open' && previousState && previousState !== 'open' && eventId) {
        await supabase.rpc('emit_admin_notification', {
          _event_type: 'whatsapp_connection',
          _entity_id: eventId,
          _title: `WhatsApp reconectado (${instance})`,
          _body: 'A conexão voltou ao normal.',
          _route: '/admin/whatsapp?tab=conexao',
          _priority: 'normal',
          _payload: { instance, state },
        })
      }

      if (immediate && eventId) {
        const last = current?.last_alert_at ? new Date(current.last_alert_at).getTime() : 0
        if (Date.now() - last > ALERT_COOLDOWN_MS) {
          await notifyAdmin(supabase, {
            eventId,
            instance,
            title,
            body,
            severity,
            state,
            since: stateSince,
            // Sessão morta (QR/logout/remoção) é grave de verdade: vai por e-mail.
            email: true,
          })
          await supabase
            .from('whatsapp_instance_health')
            .update({ last_alert_at: nowIso, alert_due_at: null })
            .eq('instance', instance)
        }
      }
    }

    return json({ ok: true, event, state, changed })
  } catch (e) {
    console.error('[wa-conn] error', (e as Error).message)
    return json({ ok: false, error: (e as Error).message })
  }
})
