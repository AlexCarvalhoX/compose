// Mensagem pessoal de reconquista, autorizada pelo Alex, enviada uma única vez
// por chave (funnel_events event_type = 'direct_recovery:<key>').
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { z } from 'npm:zod@3.23.8'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { maskPhone } from '../_shared/logMask.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}
const Body = z.object({ user_id: z.string().uuid(), key: z.string().min(3).max(60), text: z.string().min(10).max(1500) })
const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied
  const parsed = Body.safeParse(await req.json().catch(() => ({})))
  if (!parsed.success) return json({ ok: false, error: parsed.error.flatten().fieldErrors })
  const { user_id, key, text } = parsed.data
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const ev = `direct_recovery:${key}`
  const { data: done } = await sb.from('funnel_events').select('id').eq('user_id', user_id).eq('event_type', ev).limit(1)
  if (done?.length) return json({ ok: true, skipped: 'already_sent' })
  const { data: p } = await sb.from('profiles').select('phone, phone_normalized, organization_id').eq('user_id', user_id).maybeSingle()
  const phone = String(p?.phone_normalized || p?.phone || '').replace(/\D/g, '')
  if (!phone) return json({ ok: false, error: 'no_phone' })
  const instance = await resolveInstanceName(sb, { phone, organizationId: p?.organization_id })
  const url = Deno.env.get('EVOLUTION_API_URL'); const apikey = Deno.env.get('EVOLUTION_API_KEY')
  if (!instance || !url || !apikey) return json({ ok: false, error: 'no_instance' })
  const r = await fetch(`${new URL(url).origin}/message/sendText/${instance}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', apikey },
    body: JSON.stringify({ number: phone, text, delay: 800 }),
  })
  if (!r.ok) { console.warn('[direct-recovery] fail', maskPhone(phone), r.status); return json({ ok: false, status: r.status }) }
  await sb.from('funnel_events').insert({ user_id, organization_id: p?.organization_id, event_type: ev, metadata: { channel: 'whatsapp' } })
  return json({ ok: true })
})
