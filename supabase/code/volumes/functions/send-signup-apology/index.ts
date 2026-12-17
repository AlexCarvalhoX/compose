// Envio único do pedido de desculpas às pessoas que travaram no cadastro
// (erro trial_expires_at, 04–09/12/2026). Idempotente pela chave única de
// lifecycle_events (user_id, moment_type, period_key, channel).
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { sendAppEmail } from '../_shared/appEmail.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}
const MOMENT = 'apology_signup_bug'
const PERIOD = '2026-12'

function message(first: string): string {
  return `Oi, ${first}! Aqui é a Axia. Quando você criou sua conta, um erro nosso travou o cadastro na escolha do espaço. A culpa foi nossa, e pedimos desculpas.\n\nJá está resolvido: seu espaço está pronto e você ganhou 30 dias de cortesia, até 09/01.\n\nPara começar, me manda um áudio contando um gasto, ou uma foto do cupom, que eu anoto com categoria e tudo.\n\nPrefere o app? Baixe aqui: app-axia.com.br/app`
}

async function sendText(instance: string, phone: string, text: string): Promise<boolean> {
  const url = Deno.env.get('EVOLUTION_API_URL'); const key = Deno.env.get('EVOLUTION_API_KEY')
  if (!url || !key) return false
  try {
    const r = await fetch(`${new URL(url).origin}/message/sendText/${instance}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', apikey: key },
      body: JSON.stringify({ number: phone, text, delay: 800 }),
    })
    if (!r.ok) console.warn('[apology] send failed', r.status, (await r.text()).slice(0, 200))
    return r.ok
  } catch (e) { console.warn('[apology] send error', e); return false }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

  const { data: orgs } = await sb.from('organizations').select('id')
    .eq('plan_status', 'trial').gte('trial_expires_at', '2027-01-09').lt('trial_expires_at', '2027-01-10')
  const orgIds = (orgs ?? []).map((o: any) => o.id)
  const { data: people } = await sb.from('profiles')
    .select('user_id, full_name, phone, phone_normalized, organization_id').in('organization_id', orgIds)

  const results: any[] = []
  for (const p of people ?? []) {
    const first = String(p.full_name || '').trim().split(/\s+/)[0] || 'tudo bem'
    const name = first.charAt(0).toUpperCase() + first.slice(1)
    const { data: claim, error: claimErr } = await sb.from('lifecycle_events').insert({
      user_id: p.user_id, organization_id: p.organization_id, moment_type: MOMENT, period_key: PERIOD,
      channel: 'orchestrated', status: 'queued', payload: {}, scheduled_for: new Date().toISOString(),
    }).select('id').maybeSingle()
    if (claimErr || !claim) { results.push({ name, skipped: 'already_sent' }); continue }

    const phone = String(p.phone_normalized || p.phone || '').replace(/\D/g, '')
    const instance = phone ? await resolveInstanceName(sb, { phone, organizationId: p.organization_id }) : null
    const waOk = instance ? await sendText(instance, phone, message(name)) : false

    let email: string | null = null
    try { email = (await sb.auth.admin.getUserById(p.user_id)).data?.user?.email ?? null } catch { /* */ }
    let mailOk = false
    if (email) {
      const r: any = await sendAppEmail({ templateName: 'welcome', recipientEmail: email,
        idempotencyKey: `welcome-${p.user_id}`, templateData: { name } }).catch(() => null)
      mailOk = !!r?.sent || !!r?.success
    }
    await sb.from('lifecycle_events').update({
      status: waOk || mailOk ? 'sent' : 'failed', sent_at: new Date().toISOString(),
      payload: { whatsapp: waOk, email: mailOk },
    }).eq('id', claim.id)
    results.push({ name, whatsapp: waOk, email: mailOk })
  }
  return new Response(JSON.stringify({ results }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
})
