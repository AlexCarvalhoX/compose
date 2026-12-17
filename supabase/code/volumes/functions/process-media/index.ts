import { isPublicHttpsUrl } from '../_shared/safeUrl.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { preflight, recordSuccess, recordFailure } from '../_shared/ai-guard.ts'
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'
import { assertAiConsent } from '../_shared/aiConsent.ts'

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

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 8192
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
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

  let body: any
  try {
    body = await req.json()
  } catch {
    await supabase.from('webhooks_log').insert({ status_code: 400, error_message: 'Invalid JSON', ip_address: ip, payload: null })
    return new Response(JSON.stringify({ error: 'Corpo da requisição inválido' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Validate API key
  if (!apiKey) {
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Missing x-api-key header', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'Chave de API ausente' }), {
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

  // Chave de API é ferramenta interna: só vale se o dono for sys_admin.
  let keyOwnerIsAdmin = false
  if (keyData?.user_id) {
    const { data: roleRow } = await supabase
      .from('user_roles').select('role')
      .eq('user_id', keyData.user_id).eq('role', 'sys_admin').maybeSingle()
    keyOwnerIsAdmin = !!roleRow
  }

  if (keyError || !keyData || !keyData.is_active || !keyOwnerIsAdmin) {
    await supabase.from('webhooks_log').insert({ status_code: 401, error_message: 'Invalid or inactive API key', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'Chave de API inválida ou inativa' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // Permissão de IA: sem consentimento gravado, nada vai para o AI Gateway.
  if (keyData.user_id) {
    const consentDenied = await assertAiConsent(supabase, keyData.user_id, corsHeaders)
    if (consentDenied) {
      await supabase.from('webhooks_log').insert({ api_key_id: keyData.id, organization_id: keyData.organization_id, status_code: 403, error_message: 'consent_required', ip_address: ip, payload: body })
      return consentDenied
    }
  }

  // Bloqueia apenas espaços suspensos/gratuitos; o limite real é o saldo de unidades em preflight().
  const orgId = keyData.organization_id
  if (orgId) {
    const { data: orgData } = await supabase.from('organizations').select('plan_status').eq('id', orgId).single()
    const planStatus = orgData?.plan_status || 'suspended'
    if (planStatus === 'suspended' || planStatus === 'gratuito') {
      await supabase.from('webhooks_log').insert({ api_key_id: keyData.id, organization_id: orgId, status_code: 403, error_message: 'Acesso pago necessário para processamento de mídia', ip_address: ip, payload: body })
      return new Response(JSON.stringify({ error: 'Leitura de áudio e foto disponível em qualquer plano pago da Axia.' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }
  }

  const { media_url, media_type, caption, sender_name } = body

  if (media_url && !isPublicHttpsUrl(String(media_url))) {
    return new Response(JSON.stringify({ error: 'media_url precisa ser https público' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
  if (!media_url) {
    await supabase.from('webhooks_log').insert({ api_key_id: keyData.id, status_code: 400, error_message: 'Missing media_url', ip_address: ip, payload: body })
    return new Response(JSON.stringify({ error: 'media_url é obrigatório' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const type = media_type || 'image'

  try {
    // Enterprise guard: kill-switch / circuit / budget / rate-limit
    const guard = await preflight(supabase, { orgId: orgId ?? null, service: 'process-media', estTokens: 1500, corsHeaders })
    if (!guard.ok) {
      return guard.fallbackResponse
    }
    const aiCtx = guard.ctx

    // Download media (with timeout + size limit)
    console.log(`Downloading media from: ${media_url.substring(0, 80)}...`)
    const mediaResponse = await fetch(media_url, { signal: AbortSignal.timeout(10000), redirect: 'error' })
    if (!mediaResponse.ok) {
      throw new Error(`Failed to download media: ${mediaResponse.status} ${mediaResponse.statusText}`)
    }
    const clength = parseInt(mediaResponse.headers.get('content-length') || '0')
    if (clength > 10 * 1024 * 1024) throw new Error('Media too large (>10MB)')

    const mediaBytes = new Uint8Array(await mediaResponse.arrayBuffer())
    if (mediaBytes.length > 10 * 1024 * 1024) throw new Error('Media too large (>10MB)')
    const base64Data = uint8ArrayToBase64(mediaBytes)
    const contentType = mediaResponse.headers.get('content-type') || (type === 'audio' ? 'audio/ogg' : 'image/jpeg')

    console.log(`Media downloaded: ${mediaBytes.length} bytes, type: ${contentType}`)

    // Build AI request
    const GEMINI_API_KEY = getAiApiKey()
    if (!GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY is not configured')
    }

    const systemPrompt = `Voce e um especialista em extracao de dados financeiros a partir de imagens e audios. 
Analise o conteudo enviado e extraia informacoes financeiras.

Para IMAGENS: procure por valores monetarios, nomes de estabelecimentos, datas, e tipo de transacao (nota fiscal, comprovante de pagamento, recibo, etc).
Para AUDIOS: transcreva o conteudo e extraia mencoes a valores, gastos, pagamentos, etc.

Categorias de DESPESA validas: alimentacao, transporte, moradia, saude, educacao, lazer, compras, servicos, impostos, seguros, pessoal, pet, material, financeiro, outros.
Categorias de RECEITA validas: salario, freelance, vendas, investimentos, receita, recebimento, outros_receita.

Se houver legenda do usuario, use-a como contexto adicional.
Se nao conseguir identificar um valor, use 0 e coloque confidence_score baixo.

REGRAS DE MERCHANT (descricao):
- ADQUIRENTES / MAQUININHAS nao sao merchant. Se o cupom tiver logo/cabecalho de PagBank, Cielo, Rede, Stone, GetNet, SafraPay, SumUp, Ton, InfinitePay ou Mercado Pago Point, isso e a MAQUININHA — o merchant e o TITULAR / RAZAO SOCIAL listado no corpo do cupom (ex: "SIMONE GALLIO MARTINS", "PADARIA DO ZE LTDA") ou, se nao houver nome, o CNPJ formatado.
- Em cupom de POS com "COMPRA CREDITO/DEBITO MASTERCARD/VISA": o merchant NUNCA e a bandeira (Mastercard/Visa/Elo) nem o adquirente. Se houver "LABEL: <algo> <banco>", esse banco e o cartao emissor, nao o merchant.
- BANCOS / CARTOES tambem nao sao merchant (Nubank, Inter, Itau, Bradesco, C6, etc). Em notificacao "Compra de R$ X em LOJA", o merchant e LOJA.

MARCAS BRASILEIRAS (audio): se ouvir foneticamente proximo, use o nome canonico. Exemplos: "shopi" -> "Shopee"; "aifudi" -> "iFood"; "rapi" -> "Rappi"; "aliexpres" -> "AliExpress"; "magalu" -> "Magalu"; "xein" -> "Shein"; "temu" -> "Temu"; "pao-de-acucar" -> "Pao de Acucar"; "nubanki" -> "Nubank"; "pagbanki" -> "PagBank"; "mercadolivre" -> "Mercado Livre"; "uber ites" -> "Uber Eats"; "noventa e nove" -> "99". Se houver ambiguidade real, preserve o que foi dito.

Use a funcao extract_financial_data para retornar os dados.`

    const userContent: any[] = []

    if (type === 'image') {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:${contentType};base64,${base64Data}` }
      })
    } else if (type === 'audio') {
      userContent.push({
        type: 'input_audio',
        input_audio: { data: base64Data, format: contentType.includes('ogg') ? 'ogg' : 'wav' }
      })
    }

    if (caption) {
      userContent.push({ type: 'text', text: `Legenda do usuario: ${caption}` })
    }
    if (sender_name) {
      userContent.push({ type: 'text', text: `Enviado por: ${sender_name}` })
    }
    if (userContent.every((c: any) => c.type !== 'text')) {
      userContent.push({ type: 'text', text: 'Extraia os dados financeiros desta midia.' })
    }

    // fetchWithRetry with exponential backoff for AI gateway
    async function fetchWithRetry(body: Record<string, unknown>, maxRetries = 3): Promise<Response> {
      for (let i = 0; i < maxRetries; i++) {
        const resp = await fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 30000 })
        if (resp.status !== 429) return resp
        const delay = Math.pow(2, i) * 1000
        console.log(`⏳ AI gateway 429, retry ${i + 1}/${maxRetries} after ${delay}ms`)
        await new Promise(r => setTimeout(r, delay))
      }
      return fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 30000 })
    }

    const aiModel = 'google/gemini-2.5-flash-lite'
    const t0 = Date.now()
    const aiResponse = await fetchWithRetry({
      model: aiModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      tools: [{
          type: 'function',
          function: {
            name: 'extract_financial_data',
            description: 'Extrai dados financeiros estruturados de uma imagem ou audio',
            parameters: {
              type: 'object',
              properties: {
                amount: { type: 'number', description: 'Valor monetario em reais (ex: 45.90). Use 0 se nao identificado.' },
                category: {
                  type: 'string',
                  enum: ['alimentacao', 'transporte', 'moradia', 'saude', 'educacao', 'lazer', 'compras', 'servicos', 'impostos', 'seguros', 'pessoal', 'pet', 'material', 'financeiro', 'outros', 'salario', 'investimentos', 'receita', 'recebimento', 'outros_receita']
                },
                description: { type: 'string', description: 'Nome do estabelecimento ou descricao curta da transacao' },
                ai_summary: { type: 'string', description: 'Resumo claro da transacao em portugues, maximo 120 caracteres' },
                confidence_score: { type: 'number', description: 'Confianca na extracao de 0.0 a 1.0' },
              },
              required: ['amount', 'category', 'description', 'ai_summary', 'confidence_score'],
              additionalProperties: false,
            },
          },
        }],
      tool_choice: { type: 'function', function: { name: 'extract_financial_data' } },
    })

    if (!aiResponse.ok) {
      const errText = await aiResponse.text()
      const ms = Date.now() - t0
      console.error('AI gateway error:', aiResponse.status, errText)
      await recordFailure(supabase, { ...aiCtx, model: aiModel, status: aiResponse.status, ms })

      if (aiResponse.status === 429) {
        supabase.from('webhooks_log').insert({ api_key_id: keyData.id, organization_id: keyData.organization_id, status_code: 429, error_message: 'AI rate limit exceeded', ip_address: ip, payload: body }).then(() => {}, () => {})
        return new Response(JSON.stringify({ error: 'Estamos com muita demanda agora. Tenta de novo em alguns segundos.' }), {
          status: 429,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      throw new Error(`AI gateway error: ${aiResponse.status}`)
    }

    const aiData = await aiResponse.json()
    const ms = Date.now() - t0
    const totalTokens = aiData.usage?.total_tokens || 0

    // Record AI success
    await recordSuccess(supabase, {
      ...aiCtx, model: aiModel,
      tokensIn: aiData.usage?.prompt_tokens || 0,
      tokensOut: aiData.usage?.completion_tokens || 0,
      ms,
    })

    const toolCall = aiData.choices?.[0]?.message?.tool_calls?.[0]

    if (!toolCall) {
      throw new Error('AI did not return structured data')
    }

    const extracted = JSON.parse(toolCall.function.arguments)

    // Post-AI category validation
    const VALID_CATEGORIES_MEDIA = new Set([
      'alimentacao', 'transporte', 'moradia', 'saude', 'educacao',
      'lazer', 'compras', 'servicos', 'impostos', 'seguros', 'pessoal',
      'pet', 'material', 'financeiro', 'outros',
      'salario', 'investimentos', 'receita',
      'recebimento', 'outros_receita'
    ])
    if (!VALID_CATEGORIES_MEDIA.has(extracted.category)) {
      console.log(`⚠️ process-media: invalid category "${extracted.category}", falling back to "outros"`)
      extracted.category = 'outros'
    }

    // Log success (fire-and-forget)
    supabase.from('webhooks_log').insert({
      api_key_id: keyData.id,
      organization_id: keyData.organization_id,
      status_code: 200,
      ip_address: ip,
      payload: { ...body, extracted },
    }).then(() => {}, () => {})

    // Update last_used_at (fire-and-forget)
    supabase.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', keyData.id).then(() => {}, () => {})

    return new Response(JSON.stringify({ success: true, extracted }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    console.error('process-media error:', e)
    await supabase.from('webhooks_log').insert({
      api_key_id: keyData.id,
      organization_id: keyData.organization_id,
      status_code: 500,
      error_message: e instanceof Error ? e.message : 'Unknown error',
      ip_address: ip,
      payload: body,
    })
    const userMsg = type === 'audio'
      ? 'Não consegui entender o áudio agora. Tenta digitar ou mandar de novo.'
      : 'Não consegui processar a imagem agora. Tenta de novo com mais luz ou nitidez.'
    return new Response(JSON.stringify({ error: userMsg }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
