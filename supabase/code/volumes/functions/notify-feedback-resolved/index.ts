// Avisa a pessoa, uma única vez, quando o aviso de problema dela é concluído.
// Chamado pelo gatilho de feedback_reports (via cron_invoke, service role).
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { z } from 'npm:zod@3.23.8'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { resolveInstanceName } from '../_shared/evolutionUrl.ts'
import { sendAppEmail } from '../_shared/appEmail.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}
const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied
  const parsed = z.object({ report_id: z.string().uuid() }).safeParse(await req.json().catch(() => ({})))
  if (!parsed.success) return new Response(JSON.stringify({ error: 'invalid_body' }), { status: 400, headers: corsHeaders })
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

  const { data: r } = await sb.from('feedback_reports').select('id, user_id, contact_email, status').eq('id', parsed.data.report_id).maybeSingle()
  if (!r || r.status !== 'done') return json({ skipped: 'not_done' })

  let first: string | null = null; let phone = ''; let orgId: string | null = null
  if (r.user_id) {
    const { data: p } = await sb.from('profiles').select('full_name, phone, phone_normalized, organization_id').eq('user_id', r.user_id).maybeSingle()
    first = String(p?.full_name || '').trim().split(/\s+/)[0] || null
    phone = String(p?.phone_normalized || p?.phone || '').replace(/\D/g, '')
    orgId = p?.organization_id ?? null
  }
  const text = `Oi${first ? `, ${first}` : ''}! O problema que você nos avisou foi resolvido. Obrigado por avisar, isso ajuda a Axia a melhorar.`

  let waOk = false
  const url = Deno.env.get('EVOLUTION_API_URL'); const key = Deno.env.get('EVOLUTION_API_KEY')
  if (phone && url && key) {
    const instance = await resolveInstanceName(sb, { phone, organizationId: orgId })
    if (instance) {
      try {
        const resp = await fetch(`${new URL(url).origin}/message/sendText/${instance}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', apikey: key },
          body: JSON.stringify({ number: phone, text, delay: 800 }),
        })
        waOk = resp.ok
      } catch { /* cai para o e-mail */ }
    }
  }
  let mailOk = false
  if (!waOk) {
    let email = r.contact_email as string | null
    if (!email && r.user_id) { try { email = (await sb.auth.admin.getUserById(r.user_id)).data?.user?.email ?? null } catch { /* */ } }
    if (email) {
      const res = await sendAppEmail({ templateName: 'feedback-resolved', recipientEmail: email,
        idempotencyKey: `feedback-resolved-${r.id}`, templateData: { name: first ?? undefined } })
      mailOk = res.sent
    }
  }
  return json({ whatsapp: waOk, email: mailOk })
})
