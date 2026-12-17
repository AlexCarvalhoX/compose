import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'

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

async function enrichWithAI(supabase: any, txId: string, description: string | null, rawMessage: string | null, aiSummary: string | null, organizationId: string | null = null) {
  try {
    const GEMINI_API_KEY = getAiApiKey()
    if (!GEMINI_API_KEY) return

    const textToAnalyze = rawMessage || description || aiSummary
    if (!textToAnalyze) return

    const response = await fetchAiChat({
      model: 'google/gemini-2.5-flash-lite',
      messages: [
        {
          role: 'system',
          content: `Voce e um classificador de despesas financeiras. Analise o texto da transacao e extraia a categoria e um resumo claro em portugues.

Categorias validas: alimentacao, transporte, veiculo, moradia, saude, educacao, lazer, vestuario, servicos, impostos, seguros, pessoal, material, hospedagem, financeiro, outros.

Use a funcao classify_transaction para retornar os dados.`
        },
        { role: 'user', content: textToAnalyze }
      ],
      tools: [{
        type: 'function',
        function: {
          name: 'classify_transaction',
          description: 'Classifica uma transacao financeira',
          parameters: {
            type: 'object',
            properties: {
              category: {
                type: 'string',
                enum: ['alimentacao', 'transporte', 'moradia', 'saude', 'educacao', 'lazer', 'compras', 'servicos', 'impostos', 'seguros', 'pessoal', 'pet', 'material', 'financeiro', 'outros']
              },
              ai_summary: {
                type: 'string',
                description: 'Resumo claro e conciso da transacao em portugues, maximo 100 caracteres'
              }
            },
            required: ['category', 'ai_summary'],
            additionalProperties: false
          }
        }
      }],
      tool_choice: { type: 'function', function: { name: 'classify_transaction' } },
    }, { apiKey: GEMINI_API_KEY })

    if (!response.ok) return

    const data = await response.json()
    // Telemetria de custo (ai_cost_daily + log [ai_cost]).
    try {
      const { meterAiCost } = await import('../_shared/aiCostMeter.ts')
      meterAiCost({
        stage: 'receive_transaction_enrich',
        model: 'google/gemini-2.5-flash-lite',
        data,
        supabase,
        organization_id: organizationId,
        // PR-C4 — trace_id sintético permite gravação em ai_call_log/ai_cost_daily
        // e habilita débito de units nesta rota fora do pipeline WhatsApp.
        trace_id: (globalThis.crypto?.randomUUID?.() as string | undefined) ?? `rt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        operation: 'receive_transaction_enrich',
      })
    } catch (_e) { /* noop */ }
    const toolCall = data.choices?.[0]?.message?.tool_calls?.[0]
    if (!toolCall) return

    const args = JSON.parse(toolCall.function.arguments)

    const updateData: any = {}
    if (args.category) updateData.category = args.category
    if (args.ai_summary) updateData.ai_summary = args.ai_summary

    if (Object.keys(updateData).length > 0) {
      await supabase.from('transactions').update(updateData).eq('id', txId)
    }
  } catch (e) {
    console.error('AI enrichment failed (non-blocking):', e)
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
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

  try {

  let body: any
  try {
    body = await req.json()
  } catch {
    await supabase.from('webhooks_log').insert({ status_code: 400, error_message: 'Invalid JSON', ip_address: ip, payload: null })
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  if (!apiKey) {
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Missing x-api-key header', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'Missing x-api-key header' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const keyHash = await sha256(apiKey)

  const { data: keyData, error: keyError } = await supabase
    .from('api_keys')
    .select('id, user_id, organization_id, is_active')
    .eq('key_hash', keyHash)
    .single()

  // Chave de API é ferramenta interna: só vale se o dono for da equipe (sys_admin).
  let keyOwnerIsAdmin = false
  if (keyData?.user_id) {
    const { data: roleRow } = await supabase
      .from('user_roles')
      .select('role')
      .eq('user_id', keyData.user_id)
      .eq('role', 'sys_admin')
      .maybeSingle()
    keyOwnerIsAdmin = !!roleRow
  }

  if (keyError || !keyData || !keyData.is_active || !keyOwnerIsAdmin) {
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Invalid or inactive API key', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'Invalid or inactive API key' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Fetch plan from DB instead of trusting client header
  let userPlan = 'basico'
  if (keyData.organization_id) {
    const { data: planData } = await supabase
      .from('organizations')
      .select('plan_status')
      .eq('id', keyData.organization_id)
      .single()
    if (planData?.plan_status) userPlan = planData.plan_status
  }

  // Plan-based access control for write operations
  if (userPlan === 'suspended') {
    await supabase.from('webhooks_log').insert({ api_key_id: keyData.id, organization_id: keyData.organization_id, status_code: 403, error_message: 'plan_not_allowed: suspended', ip_address: ip, payload: body })
    return new Response(JSON.stringify({
      error: 'plan_not_allowed',
      message: 'Sua assinatura está suspensa. Reative seu plano para continuar.',
    }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }

  // Fetch org type for auto-approve logic
  let orgType = 'individual'
  if (keyData.organization_id) {
    const { data: orgData } = await supabase
      .from('organizations')
      .select('type')
      .eq('id', keyData.organization_id)
      .single()
    if (orgData) orgType = orgData.type
  }

  const { amount, category, description, ai_summary, sender_name, image_url, audio_url, confidence_score, source, raw_message, submitted_by_phone, date } = body

  if (!amount || typeof amount !== 'number') {
    await supabase.from('webhooks_log').insert({ api_key_id: keyData.id, status_code: 400, error_message: 'Missing or invalid amount', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'amount is required and must be a number' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Resolve submitted_by_phone -> user_id
  let resolvedUserId = keyData.user_id
  if (submitted_by_phone && keyData.organization_id) {
    const { data: phoneProfile } = await supabase
      .from('profiles')
      .select('user_id')
      .eq('phone', submitted_by_phone)
      .eq('organization_id', keyData.organization_id)
      .maybeSingle()
    if (phoneProfile?.user_id) {
      resolvedUserId = phoneProfile.user_id
    }
  }

  // Status base resolvido pela membership do usuário (owner=approved; member segue policy).
  // Fallback: se não houver membership (ex.: chamada via API key sem user vinculado),
  // mantém a regra legada baseada no tipo da org pra não quebrar integrações existentes.
  const { resolveTransactionStatus: resolveStatusFromMembership } = await import('../_shared/transactionStatus.ts')
  const score = typeof confidence_score === 'number' ? confidence_score : null
  const isPersonalOrg = ['individual', 'couple', 'family'].includes(orgType)

  let txStatus: 'approved' | 'pending'
  if (resolvedUserId && keyData.organization_id) {
    txStatus = await resolveStatusFromMembership(
      supabase,
      resolvedUserId,
      keyData.organization_id,
      amount,
    )
  } else {
    txStatus = isPersonalOrg ? 'approved' : 'pending'
  }

  // Camada extra de segurança em orgs PJ: se a IA estiver com baixa confiança,
  // força pending mesmo que a policy aprovaria. Não afeta orgs pessoais.
  if (txStatus === 'approved' && !isPersonalOrg && score !== null && score < 0.85) {
    txStatus = 'pending'
  }

  const { data: txData, error: txError } = await supabase.from('transactions').insert({
    amount,
    category: category || 'outros',
    description: description || null,
    ai_summary: ai_summary || null,
    sender_name: sender_name || null,
    image_url: image_url || null,
    audio_url: audio_url || null,
    user_id: resolvedUserId,
    organization_id: keyData.organization_id || null,
    status: txStatus,
    confidence_score: score,
    source: source || 'api',
    raw_message: raw_message || null,
    submitted_by_phone: submitted_by_phone || null,
    ...(date ? { created_at: new Date(date).toISOString() } : {}),
    ...(txStatus === 'approved' ? { approved_at: new Date().toISOString(), approved_by: keyData.user_id } : {}),
  }).select('id').single()

  if (txError) {
    await supabase.from('webhooks_log').insert({ api_key_id: keyData.id, status_code: 500, error_message: txError.message, ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'Failed to create transaction' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Fire-and-forget: AI enrichment when category is generic or missing
  const needsEnrichment = !category || category === 'outros'
  if (needsEnrichment && txData?.id) {
    // Don't await - fire and forget
    enrichWithAI(supabase, txData.id, description, raw_message, ai_summary, keyData.organization_id || null).catch(e => console.error('[AI-ENRICH] failed:', e.message))
  }

  // Update last_used_at
  await supabase.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', keyData.id)

  // Log success
  await supabase.from('webhooks_log').insert({ api_key_id: keyData.id, organization_id: keyData.organization_id, status_code: 200, ip_address: ip, payload: body })

  return new Response(JSON.stringify({ success: true, transaction_id: txData.id, status: txStatus }), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

  } catch (err) {
    console.error('[RECEIVE-TX] Unhandled error:', err)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
