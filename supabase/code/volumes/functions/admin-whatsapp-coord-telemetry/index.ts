// PR-F — Telemetria do Turno Coordenado (últimas 24h).
//
// Endpoint admin-only que conta logs estruturados emitidos pelos helpers PR-D/E:
//   - [coordinated_turn_persisted]
//   - [coordinated_turn_edit_resolved]
//   - [coordinated_turn_edit_miss]
//   - [coordinated_turn_edit_applied]
//   - [coordinated_turn_item_cancelled]
//   - [turn_lock_busy]
//   - [turn_lock_acquired]
//
// Implementação leve: usa `function_edge_logs` (já disponível) via
// `supabase.analytics_query` no client da edge function. Fail-safe: se o
// schema mudar, devolve zero em vez de quebrar a UI.

import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { fetchAllRows } from '../_shared/fetchAllRows.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

type CounterKey =
  | 'snapshots'
  | 'resolved'
  | 'applied'
  | 'ambiguous'
  | 'miss'
  | 'cancelled'
  | 'lock_busy'
  | 'lock_acquired'
  // Fase 1 — V3 absorve tudo. Variantes _v3 contam adoção V3 do mesmo evento.
  | 'resolved_v3'
  | 'applied_v3'
  | 'ambiguous_v3'
  | 'miss_v3'
  | 'cancelled_v3'

interface Result {
  window_hours: number
  fetched_at: string
  counts: Record<CounterKey, number>
  notes?: string
}

const TAGS: Record<CounterKey, string> = {
  snapshots: '[coordinated_turn_persisted]',
  resolved: '[coordinated_turn_edit_resolved]',
  applied: '[coordinated_turn_edit_applied]',
  ambiguous: '[coordinated_turn_edit_miss]', // outcome.status=ambiguous compartilha tag base; UI separa por substring
  miss: '[coordinated_turn_edit_miss]',
  cancelled: '[coordinated_turn_item_cancelled]',
  lock_busy: '[turn_lock_busy]',
  lock_acquired: '[turn_lock_acquired]',
  // V3 emite tags próprias — `_v3` distingue origem no painel admin.
  resolved_v3: '[coordinated_turn_action_routed_v3]',
  applied_v3: '[coordinated_turn_edit_applied_v3]',
  ambiguous_v3: '[coordinated_turn_action_ambiguous_v3]',
  miss_v3: '[coordinated_turn_action_miss_v3]',
  cancelled_v3: '[coordinated_turn_item_cancelled_v3]',
}


Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false },
    })

    // Auth gate: só sys_admin. Fail-closed — sem token válido, 401.
    const authHeader = req.headers.get('Authorization') ?? ''
    const jwt = authHeader.replace(/^Bearer\s+/i, '').trim()
    if (!jwt) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    const { data: userData, error: userErr } = await supabase.auth.getUser(jwt)
    const uid = userData?.user?.id
    if (userErr || !uid) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    const { data: roles } = await supabase
      .from('user_roles')
      .select('role')
      .eq('user_id', uid)
    const isAdmin = (roles ?? []).some((r) => r.role === 'sys_admin')
    if (!isAdmin) {
      return new Response(JSON.stringify({ error: 'forbidden' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const counts: Record<CounterKey, number> = {
      snapshots: 0,
      resolved: 0,
      applied: 0,
      ambiguous: 0,
      miss: 0,
      cancelled: 0,
      lock_busy: 0,
      lock_acquired: 0,
      resolved_v3: 0,
      applied_v3: 0,
      ambiguous_v3: 0,
      miss_v3: 0,
      cancelled_v3: 0,
    }


    // function_edge_logs não é uma tabela pública diretamente queryável via PostgREST.
    // Estratégia fail-safe: tentamos via analytics_query (RPC); se falhar, devolvemos
    // contadores zerados + um campo `notes` explicando que a fonte ainda precisa ser
    // configurada. A UI tolera ambos os caminhos.
    let notes: string | undefined

    try {
      // RPC genérica — se o projeto expuser uma view "v_edge_function_logs", usamos.
      // Caso contrário, caímos no fallback abaixo.
      const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      const uniqueTags = Array.from(new Set(Object.values(TAGS)))
      const { data, error } = await fetchAllRows(() => supabase
        .from('v_edge_function_logs')
        .select('event_message')
        .gte('timestamp', sinceIso)
        .order('timestamp'), { maxRows: 50_000 })
      if (error) throw error
      const rows = (data ?? []) as Array<{ event_message: string | null }>
      for (const row of rows) {
        const m = String(row.event_message ?? '')
        for (const tag of uniqueTags) {
          if (m.includes(tag)) {
            for (const [k, v] of Object.entries(TAGS) as [CounterKey, string][]) {
              if (v === tag) {
                // Heurística pra separar ambiguous de miss dentro do mesmo tag.
                if (k === 'ambiguous' && !m.includes('ambiguous')) continue
                if (k === 'miss' && m.includes('ambiguous')) continue
                counts[k] += 1
              }
            }
          }
        }
      }
    } catch (_e) {
      notes = 'view v_edge_function_logs indisponível — contadores zerados. Configure a view ou plug aqui um analytics_query.'
    }

    const out: Result = {
      window_hours: 24,
      fetched_at: new Date().toISOString(),
      counts,
      notes,
    }

    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), {
      status: 200, // mantém UI viva
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
