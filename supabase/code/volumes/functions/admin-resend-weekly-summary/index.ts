/**
 * admin-resend-weekly-summary — reenvio manual do informe semanal
 * (segunda ou sexta) para todos os planos ativos elegíveis.
 *
 * Chama internamente `send-reminders` com body `{ kind }`. A elegibilidade
 * ("operational" → só ativos/trial) é enforce pela própria send-reminders.
 * A dedup por ISO week também: se a semana atual já recebeu, nada dispara.
 *
 * Autorização: sys_admin (via JWT).
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
}

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization') || ''
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      return json({ error: 'Não autorizado' }, 401)
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!

    const token = authHeader.slice(7).trim()
    const sbAnon = createClient(supabaseUrl, anonKey)
    const { data: userData, error: userErr } = await sbAnon.auth.getUser(token)
    if (userErr || !userData?.user) return json({ error: 'Usuário inválido' }, 401)

    const sbAdmin = createClient(supabaseUrl, serviceKey)
    const { data: roleRow } = await sbAdmin
      .from('user_roles')
      .select('role')
      .eq('user_id', userData.user.id)
      .eq('role', 'sys_admin')
      .maybeSingle()
    if (!roleRow) return json({ error: 'Acesso negado (sys_admin apenas)' }, 403)

    const body = await req.json().catch(() => ({}))
    const kind = (body as any)?.kind as 'monday_ahead' | 'friday_close' | undefined
    if (kind !== 'monday_ahead' && kind !== 'friday_close') {
      return json({ error: "kind deve ser 'monday_ahead' ou 'friday_close'" }, 400)
    }
    const organizationIds = Array.isArray((body as any)?.organization_ids)
      ? ((body as any).organization_ids as unknown[]).filter((x) => typeof x === 'string')
      : null

    const started = Date.now()
    const resp = await fetch(`${supabaseUrl}/functions/v1/send-reminders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({ kind, ...(organizationIds && organizationIds.length > 0 ? { organization_ids: organizationIds } : {}) }),
    })
    const text = await resp.text()
    let parsed: unknown = text
    try { parsed = JSON.parse(text) } catch { /* keep raw */ }

    console.log('[admin-resend-weekly-summary]', {
      kind,
      status: resp.status,
      elapsed_ms: Date.now() - started,
      by: userData.user.id,
    })

    return json({
      ok: resp.ok,
      status: resp.status,
      kind,
      result: parsed,
    }, resp.ok ? 200 : 502)
  } catch (err) {
    console.error('[admin-resend-weekly-summary] error', err)
    return json({ error: (err as Error).message }, 500)
  }
})
