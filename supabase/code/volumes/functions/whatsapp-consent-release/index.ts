// Libera, em ordem (FIFO), as mensagens do WhatsApp guardadas antes do
// consentimento de IA. Chamado pelo app logo após "Permitir" ou "Agora não".
// Também aceita chamada de servidor (service role) com { user_id }.
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { corsHeaders } from 'npm:@supabase/supabase-js@2.95.3/cors'
import { buildEvolutionEndpoint, resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { safeEqual } from '../_shared/safeEqual.ts'
import { aiConsentReleasedNotice, aiConsentDeclinedNotice, CONSENT_NOTICE_VERSION } from '../_shared/whatsapp/consentNotice.ts'
import { markConsentAsked, CONSENT_DECLINED_NOTICE_TTL_SECONDS } from '../_shared/whatsapp/consentReply.ts'
import { claimNotice } from '../_shared/whatsapp/noticeMemory.ts'
import { CONSENT_MEDIA_BUCKET, storeConsentMedia } from '../_shared/whatsapp/consentMedia.ts'

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

async function sendText(phone: string, instance: string | null, text: string) {
  const url = buildEvolutionEndpoint(Deno.env.get('EVOLUTION_API_URL'), 'message/sendText', instance || '')
  const key = Deno.env.get('EVOLUTION_API_KEY')
  if (!url || !key) return false
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: key }, body: JSON.stringify({ number: phone, text }) })
    return r.ok
  } catch { return false }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const url = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const svc = createClient(url, serviceKey)

  let body: { user_id?: string } = {}
  try { body = await req.json() } catch { /* vazio */ }

  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  let userId: string | null = null
  if (safeEqual(token, serviceKey) && typeof body.user_id === 'string') {
    userId = body.user_id
  } else if (token) {
    const { data } = await svc.auth.getUser(token)
    userId = data.user?.id ?? null
  }
  if (!userId) return json({ error: 'unauthorized' })

  const { data: profile, error: profileError } = await svc.from('profiles').select('ai_consent_at, ai_consent_declined_at').eq('user_id', userId).maybeSingle()
  if (profileError) return json({ error: 'consent_lookup_failed' })
  const granted = !!profile?.ai_consent_at && !profile?.ai_consent_declined_at
  const declined = !!profile?.ai_consent_declined_at

  if (!granted && !declined) return json({ success: true, released: 0, reason: 'no_decision' })
  const { data: pending, error: pendingError } = await svc.from('whatsapp_consent_holds').select('*')
    .eq('user_id', userId).is('queued_at', null).is('release_outcome', null)
    .order('received_at', { ascending: true }).order('id', { ascending: true }).limit(1000)
  if (pendingError) return json({ error: 'hold_lookup_failed' })
  // Com aceite, a RPC também reabre jobs barrados que nunca viraram guarda.
  if (!pending?.length && declined) return json({ success: true, released: 0 })
  if (pending.length === 1000) return json({ error: 'consent_hold_batch_limit', retryable: true })

  if (declined) {
    // I.41 — recusa NÃO encerra a guarda: a mensagem fica sem leitura até
    // vencer (7 dias). Se a pessoa autorizar nesse prazo, ela é lida.
    const phone = pending[0].phone as string
    const orgId = pending[0].organization_id as string | null
    const { data: prof } = await svc.from('profiles').select('full_name, phone_verified_at').eq('user_id', userId).maybeSingle()
    // A fala diz "responda *1*": só sai para número confirmado (o banco recusa
    // o aceite dos demais) e sempre grava o pedido, para o "1" valer na hora.
    const mayTalk = orgId && prof?.phone_verified_at ? await claimNotice(svc, { organization_id: orgId, phone, key: 'consent_declined', ttlSeconds: CONSENT_DECLINED_NOTICE_TTL_SECONDS, scope: 'phone' }) : false
    if (mayTalk) {
      const instance = pending[0].instance_name || await resolveInstanceName(svc, { phone, organizationId: orgId })
      if (await sendText(phone, instance, aiConsentDeclinedNotice(prof?.full_name))) await markConsentAsked(svc, userId, CONSENT_NOTICE_VERSION.request)
      else console.error('[consent_release] decline notice delivery failed')
    }
    return json({ success: true, released: 0, held: pending.length })
  }

  // O legado (mídia anterior ao armazenamento privado) precisa ser recuperado
  // antes de enfileirar. Nunca fingir leitura de um link vencido.
  for (const hold of pending) {
    if (!['audio', 'image'].includes(hold.message_type) || hold.media_path) continue
    const key = hold.raw_payload?.key || hold.raw_payload?.data?.key
    const evolutionOrigin = Deno.env.get('EVOLUTION_API_URL')
    const evolutionKey = Deno.env.get('EVOLUTION_API_KEY')
    let saved = false
    if (key && evolutionOrigin && evolutionKey && hold.instance_name && hold.message_id) {
      try {
        const response = await fetch(`${new URL(evolutionOrigin).origin}/chat/getBase64FromMediaMessage/${hold.instance_name}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', apikey: evolutionKey },
          body: JSON.stringify({ message: { key }, convertToMp4: false }), signal: AbortSignal.timeout(10000),
        })
        if (response.ok) {
          const media = await response.json()
          const base64 = media.base64 || media.data?.base64
          const mime = media.mimetype || media.data?.mimetype
          if (base64 && mime) {
            const stored = await storeConsentMedia(svc, userId, hold.message_id, base64.startsWith('data:') ? base64 : `data:${mime};base64,${base64}`)
            const { error } = await svc.from('whatsapp_consent_holds').update({ media_path: stored.path, media_mime: stored.mime }).eq('id', hold.id)
            if (error) throw error
            saved = true
          }
        }
      } catch (error) { console.error('[consent_legacy_media_recovery]', hold.id, error) }
    }
    if (!saved) {
      console.error('[consent_legacy_media_unavailable]', hold.id)
      const notified = await sendText(hold.phone, hold.instance_name, 'Não consegui recuperar um áudio ou imagem que você mandou antes da autorização. Desculpe. Pode enviar esse arquivo de novo? 🧡')
      if (!notified) return json({ error: 'media_failure_notice_not_delivered' })
      const { error } = await svc.from('whatsapp_consent_holds').update({ release_outcome: 'media_unavailable', released_at: new Date().toISOString() }).eq('id', hold.id).is('release_outcome', null)
      if (error) return json({ error: 'media_failure_not_recorded' })
    }
  }

  // A RPC bloqueia as linhas em ordem estável e insere cada job na MESMA
  // transação. A chave (phone,message_id) impede repetição até com dois callers.
  const { data: queued, error: enqueueError } = await svc.rpc('enqueue_whatsapp_consent_holds', { p_user_id: userId })
  if (enqueueError) { console.error('[consent_release] enqueue failed', enqueueError); return json({ error: 'enqueue_failed' }) }
  const rows = queued || []
  if (!rows.length) return json({ success: true, released: 0 })
  const phone = rows[0].held_phone as string
  const instance = rows[0].held_instance || await resolveInstanceName(svc, { phone })
  if (!await sendText(phone, instance, aiConsentReleasedNotice(rows.length))) {
    console.error('[consent_release] confirmation delivery failed; queued jobs will still be processed')
  }

  const worker = fetch(`${url}/functions/v1/queue-worker`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serviceKey}` },
    body: JSON.stringify({ trigger: 'consent_release' }),
  }).catch((error) => console.error('[consent_release_worker_wake]', error))
  // A fila também tem cron próprio como rede de segurança.
  await worker

  return json({ success: true, released: rows.length })
})
