import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { todayBRT, toDateStringBRT } from '../_shared/dateUtils.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key, x-user-plan',
}
async function sha256(message: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(message)
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('')
}

async function validateApiKey(supabase: any, apiKey: string) {
  const keyHash = await sha256(apiKey)
  const { data, error } = await supabase
    .from('api_keys')
    .select('id, user_id, organization_id, is_active')
    .eq('key_hash', keyHash)
    .single()

  if (error || !data || !data.is_active) return null

  // Chave de API é ferramenta interna: só vale se o dono for da equipe (sys_admin).
  const { data: roleRow } = await supabase
    .from('user_roles')
    .select('role')
    .eq('user_id', data.user_id)
    .eq('role', 'sys_admin')
    .maybeSingle()
  if (!roleRow) return null

  return data
}

async function handleDashboard(supabase: any, orgId: string) {
  const now = new Date()
  const monthStart = todayBRT().slice(0, 8) + '01'
  const monthEnd = toDateStringBRT(new Date(now.getFullYear(), now.getMonth() + 1, 0))

  const [receitas, despesas, pendentes, vencer7dias] = await Promise.all([
    supabase
      .from('contas_receber')
      .select('valor')
      .eq('organization_id', orgId)
      .eq('status', 'recebido')
      .gte('data_recebimento', monthStart)
      .lte('data_recebimento', monthEnd),
    supabase
      .from('contas_pagar')
      .select('valor')
      .eq('organization_id', orgId)
      .eq('status', 'pago')
      .gte('data_pagamento', monthStart)
      .lte('data_pagamento', monthEnd),
    supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('status', 'pending'),
    supabase
      .from('contas_pagar')
      .select('id, descricao, valor, data_vencimento, status')
      .eq('organization_id', orgId)
      .in('status', ['pendente', 'vencido'])
      .gte('data_vencimento', todayBRT())
      .lte('data_vencimento', toDateStringBRT(new Date(now.getTime() + 7 * 86400000)))
      .order('data_vencimento', { ascending: true }),
  ])

  const totalReceitas = (receitas.data || []).reduce((s: number, r: any) => s + Number(r.valor), 0)
  const totalDespesas = (despesas.data || []).reduce((s: number, r: any) => s + Number(r.valor), 0)

  return {
    receitas: totalReceitas,
    despesas: totalDespesas,
    saldo: totalReceitas - totalDespesas,
    pendentes: pendentes.count || 0,
    contas_vencer_7dias: vencer7dias.data || [],
  }
}

async function handleContasPagar(supabase: any, orgId: string, params: URLSearchParams) {
  const status = params.get('status')
  const limit = Math.min(Number(params.get('limit') || 50), 100)
  const offset = Number(params.get('offset') || 0)

  let query = supabase
    .from('contas_pagar')
    .select('*', { count: 'exact' })
    .eq('organization_id', orgId)
    .order('data_vencimento', { ascending: true })
    .range(offset, offset + limit - 1)

  if (status) query = query.eq('status', status)

  const { data, count, error } = await query
  if (error) throw error
  return { data, total: count, limit, offset }
}

async function handleContasReceber(supabase: any, orgId: string, params: URLSearchParams) {
  const status = params.get('status')
  const limit = Math.min(Number(params.get('limit') || 50), 100)
  const offset = Number(params.get('offset') || 0)

  let query = supabase
    .from('contas_receber')
    .select('*', { count: 'exact' })
    .eq('organization_id', orgId)
    .order('data_vencimento', { ascending: true })
    .range(offset, offset + limit - 1)

  if (status) query = query.eq('status', status)

  const { data, count, error } = await query
  if (error) throw error
  return { data, total: count, limit, offset }
}

async function handleTransactions(supabase: any, orgId: string, params: URLSearchParams) {
  const status = params.get('status')
  const category = params.get('category')
  const limit = Math.min(Number(params.get('limit') || 50), 100)
  const offset = Number(params.get('offset') || 0)

  let query = supabase
    .from('transactions')
    .select('*', { count: 'exact' })
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)

  if (status) query = query.eq('status', status)
  if (category) query = query.eq('category', category)

  const { data, count, error } = await query
  if (error) throw error
  return { data, total: count, limit, offset }
}

async function handleCategories(supabase: any, orgId: string) {
  const { data, error } = await supabase
    .from('categorias')
    .select('id, nome, tipo')
    .eq('organization_id', orgId)
    .order('nome', { ascending: true })

  if (error) throw error
  return { data }
}

const actions: Record<string, (supabase: any, orgId: string, params: URLSearchParams) => Promise<any>> = {
  'dashboard': (s, o, _p) => handleDashboard(s, o),
  'contas-pagar': handleContasPagar,
  'contas-receber': handleContasReceber,
  'transactions': handleTransactions,
  'categories': (s, o, _p) => handleCategories(s, o),
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  if (req.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const apiKey = req.headers.get('x-api-key')
  const ip = req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip') || 'unknown'
  const url = new URL(req.url)
  const action = url.searchParams.get('action')

  if (!apiKey) {
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Missing x-api-key', ip_address: ip })
    return new Response(JSON.stringify({ error: 'Missing x-api-key header' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const keyData = await validateApiKey(supabase, apiKey)
  if (!keyData) {
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Invalid or inactive API key', ip_address: ip })
    return new Response(JSON.stringify({ error: 'Invalid or inactive API key' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  if (!keyData.organization_id) {
    return new Response(JSON.stringify({ error: 'API key has no organization' }), {
      status: 403,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Fetch plan from DB instead of trusting client header
  let userPlan = 'basico'
  if (keyData.organization_id) {
    const { data: orgData } = await supabase
      .from('organizations')
      .select('plan_status')
      .eq('id', keyData.organization_id)
      .single()
    if (orgData?.plan_status) userPlan = orgData.plan_status
  }

  if (!action || !actions[action]) {
    return new Response(JSON.stringify({ error: 'Invalid action', valid_actions: Object.keys(actions) }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  try {
    const result = await actions[action](supabase, keyData.organization_id, url.searchParams)

    // Update last_used_at
    await supabase.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', keyData.id)

    // Log success
    await supabase.from('webhooks_log').insert({
      api_key_id: keyData.id,
      organization_id: keyData.organization_id,
      status_code: 200,
      ip_address: ip,
      payload: { action, params: Object.fromEntries(url.searchParams) },
    })

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    await supabase.from('webhooks_log').insert({
      api_key_id: keyData.id,
      organization_id: keyData.organization_id,
      status_code: 500,
      error_message: err instanceof Error ? err.message : String(err),
      ip_address: ip,
    })

    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
