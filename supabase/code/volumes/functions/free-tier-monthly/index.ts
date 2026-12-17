// Dia 1, 07h BRT: e-mail do plano Gratuito (contador de lançamentos do mês
// anterior + o que o Pessoal faria). Sem IA, sem dado financeiro.
import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { sendAppEmail } from '../_shared/appEmail.ts'
import { currentMonthBRT } from '../_shared/dateUtils.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  try {
    const { data: rows, error } = await admin.rpc('free_tier_monthly_recipients')
    if (error) return json({ ok: false, error: error.message })
    const period = currentMonthBRT()
    let sent = 0
    for (const r of (rows ?? []) as Array<{ organization_id: string; email: string; first_name: string | null; entries: number }>) {
      if (!r.email) continue
      const res = await sendAppEmail({
        templateName: 'free-tier-monthly',
        recipientEmail: r.email,
        templateData: { firstName: r.first_name ?? undefined, entries: r.entries },
        idempotencyKey: `free-tier-monthly:${r.organization_id}:${period}`,
      })
      if (res.sent) sent++
    }
    return json({ ok: true, sent, total: rows?.length ?? 0 })
  } catch (e) {
    return json({ ok: false, error: String(e) })
  }
})
