import { requireCronAuth } from '../_shared/cronAuth.ts'
// Fix 56.33 — bootstrap automático: espelha SUPABASE_SERVICE_ROLE_KEY (env var
// injetada pelo Supabase em toda edge function) para dentro do Vault sob o nome
// `service_role_key_current`. O cron de redelivery lê desse nome e envia como
// Bearer em `trigger_redeliver_whatsapp()`. Zero input humano de segredo,
// rotação automática a cada chamada.
//
// Só servidor, agendador ou sys_admin (requireCronAuth): gravar no cofre é
// operação privilegiada, mesmo sem input do chamador.
//
// Idempotente. Retorna `action: 'created' | 'updated' | 'unchanged'`.

import { createClient } from 'npm:@supabase/supabase-js@2.95.3'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
  if (req.method !== 'POST') return jsonResp({ ok: false, error: 'method_not_allowed' }, 405)
  // Só a chave do servidor, o agendador ou um sys_admin podem disparar.
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  if (!SUPABASE_SERVICE_ROLE_KEY || SUPABASE_SERVICE_ROLE_KEY.length < 20) {
    console.error('[service_key_sync_misconfigured]', 'SUPABASE_SERVICE_ROLE_KEY missing in env')
    return jsonResp({ ok: false, error: 'service_role_key_missing_in_env' }, 500)
  }

  try {
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    const { data, error } = await admin.rpc('upsert_vault_service_role_key', {
      p_value: SUPABASE_SERVICE_ROLE_KEY,
    })
    if (error) {
      console.error('[service_key_sync_error]', error.message)
      return jsonResp({ ok: false, error: error.message }, 500)
    }

    const action = (data as string) ?? 'unknown'
    console.log('[service_key_synced]', JSON.stringify({ action }))
    return jsonResp({ ok: true, action, ts: new Date().toISOString() })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[service_key_sync_exception]', msg)
    return jsonResp({ ok: false, error: msg }, 500)
  }
})
