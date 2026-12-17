/**
 * lifecycle-token — emite, valida e consome tokens únicos do Lovecycle.
 *
 * Endpoints (verify_jwt=false; auth via SERVICE_ROLE para mutações):
 *   POST /lifecycle-token            → cria token  (requer SERVICE_ROLE)
 *   GET  /lifecycle-token?token=XYZ  → valida sem consumir (público, só dados de exibição)
 *   POST /lifecycle-token/consume    → marca used_at (requer sessão do dono ou SERVICE_ROLE)
 *
 * Purposes válidos: wrapped | farewell | comeback | share_card
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { extractBearer, isBearerEqual } from '../_shared/safeEqual.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const APP_BASE = 'https://app-axia.com.br'
const VALID_PURPOSES = new Set(['wrapped', 'farewell', 'comeback', 'share_card'])

/** Filtra o payload para expor apenas dados seguros de exibição (nunca IDs ou resumo financeiro). */
function sanitizePublicPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {}
  const src = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (typeof src.gift_days === 'number' && Number.isFinite(src.gift_days)) out.gift_days = src.gift_days
  if (typeof src.year === 'number' && Number.isFinite(src.year)) out.year = src.year
  return out
}

function buildPublicUrl(purpose: string, token: string, payload: Record<string, any>): string {
  switch (purpose) {
    case 'wrapped': {
      const year = payload?.year || new Date().getFullYear()
      return `${APP_BASE}/wrapped/${year}?t=${token}`
    }
    case 'farewell':
      return `${APP_BASE}/despedida?t=${token}`
    case 'comeback':
      return `${APP_BASE}/voltar?t=${token}`
    case 'share_card':
      return `${APP_BASE}/wrapped?share=${token}`
    default:
      return `${APP_BASE}/?t=${token}`
  }
}

function generateToken(): string {
  // 32 chars hex sem hifens — URL-friendly, baixo risco de colisão
  const buf = new Uint8Array(16)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const verifyKey = Deno.env.get('SUPABASE_ANON_KEY')
    || Deno.env.get('SUPABASE_PUBLISHABLE_KEY')
    || serviceKey
  const supabase = createClient(supabaseUrl, serviceKey)

  const url = new URL(req.url)
  const isConsume = url.pathname.endsWith('/consume')

  // ─── GET: validar (público, sem consumir) ───
  if (req.method === 'GET') {
    const token = url.searchParams.get('token')
    if (!token) {
      return new Response(JSON.stringify({ valid: false, reason: 'missing_token' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const { data: row } = await supabase
      .from('lifecycle_tokens')
      .select('token, user_id, purpose, payload, expires_at, used_at')
      .eq('token', token)
      .maybeSingle()

    if (!row) {
      return new Response(JSON.stringify({ valid: false, reason: 'not_found' }), {
        status: 410,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (row.used_at) {
      return new Response(JSON.stringify({ valid: false, reason: 'already_used', used_at: row.used_at }), {
        status: 410,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (row.expires_at && new Date(row.expires_at) < new Date()) {
      return new Response(JSON.stringify({ valid: false, reason: 'expired' }), {
        status: 410,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    return new Response(
      JSON.stringify({
        valid: true,
        purpose: row.purpose,
        payload: sanitizePublicPayload(row.payload),
        expires_at: row.expires_at,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }

  // ─── POST /consume: marca used_at (requer sessão do próprio dono ou SERVICE_ROLE) ───
  if (req.method === 'POST' && isConsume) {
    const isService = isBearerEqual(req, serviceKey)
    let callerUserId: string | null = null
    if (!isService) {
      const bearer = extractBearer(req)
      if (!bearer) {
        return new Response(JSON.stringify({ ok: false, reason: 'unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const authClient = createClient(supabaseUrl, verifyKey)
      const { data: uData, error: uErr } = await authClient.auth.getUser(bearer)
      if (uErr || !uData?.user?.id) {
        return new Response(JSON.stringify({ ok: false, reason: 'unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      callerUserId = uData.user.id
    }

    let body: { token?: string }
    try {
      body = await req.json()
    } catch {
      return new Response(JSON.stringify({ ok: false, reason: 'invalid_json' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    const token = body?.token
    if (!token) {
      return new Response(JSON.stringify({ ok: false, reason: 'missing_token' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    let updateQuery = supabase
      .from('lifecycle_tokens')
      .update({ used_at: new Date().toISOString() })
      .eq('token', token)
      .is('used_at', null)
    if (!isService && callerUserId) {
      updateQuery = updateQuery.eq('user_id', callerUserId)
    }
    const { data, error } = await updateQuery.select('purpose, payload').maybeSingle()

    if (error) {
      return new Response(JSON.stringify({ ok: false, reason: error.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (!data) {
      return new Response(JSON.stringify({ ok: false, reason: 'not_found_or_already_used' }), {
        status: 410,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    return new Response(
      JSON.stringify({ ok: true, purpose: data.purpose, payload: sanitizePublicPayload(data.payload) }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }

  // ─── POST: criar token (server-to-server) ───
  if (req.method === 'POST') {
    if (!isBearerEqual(req, serviceKey)) {
      return new Response(JSON.stringify({ ok: false, reason: 'unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    let body: { user_id?: string; purpose?: string; payload?: any; ttl_hours?: number }
    try {
      body = await req.json()
    } catch {
      return new Response(JSON.stringify({ ok: false, reason: 'invalid_json' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (!body?.user_id || !body?.purpose || !VALID_PURPOSES.has(body.purpose)) {
      return new Response(JSON.stringify({ ok: false, reason: 'missing_or_invalid_fields' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const ttlHours = Math.max(1, Math.min(24 * 90, Number(body.ttl_hours ?? 24 * 30)))
    const expiresAt = new Date(Date.now() + ttlHours * 3600_000).toISOString()
    const token = generateToken()
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}

    const { error } = await supabase.from('lifecycle_tokens').insert({
      token,
      user_id: body.user_id,
      purpose: body.purpose,
      payload,
      expires_at: expiresAt,
    })

    if (error) {
      return new Response(JSON.stringify({ ok: false, reason: error.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    return new Response(
      JSON.stringify({
        ok: true,
        token,
        url: buildPublicUrl(body.purpose, token, payload),
        expires_at: expiresAt,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }

  return new Response(JSON.stringify({ ok: false, reason: 'method_not_allowed' }), {
    status: 405,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
})
