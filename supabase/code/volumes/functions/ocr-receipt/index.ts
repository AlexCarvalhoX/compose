import { isPublicHttpsUrl } from '../_shared/safeUrl.ts'
import { assertNotFreeTier } from '../_shared/freeTierGate.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { preflight, recordSuccess, recordFailure } from '../_shared/ai-guard.ts'
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'
import { assertAiConsent } from '../_shared/aiConsent.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(JSON.stringify({ error: 'Não autorizado' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )

    const token = authHeader.replace('Bearer ', '')
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) {
      return new Response(JSON.stringify({ error: 'Não autorizado' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // --- Plan gate ---
    const svcClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    const { data: profile } = await svcClient
      .from('profiles')
      .select('organization_id')
      .eq('user_id', user.id)
      .maybeSingle()

    if (!profile?.organization_id) {
      return new Response(JSON.stringify({ error: 'Organização não encontrada' }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const orgId = profile.organization_id

    // Permissão de IA: sem consentimento gravado, nada vai para o AI Gateway.
    const consentDenied = await assertAiConsent(svcClient, user.id, corsHeaders)
    if (consentDenied) return consentDenied
    const freeDenied = await assertNotFreeTier(svcClient as any, user.id, corsHeaders, 'receipt')
    if (freeDenied) return freeDenied

    const { image_base64, image_url } = await req.json()
    if (!image_base64 && image_url && !isPublicHttpsUrl(String(image_url))) {
      return new Response(JSON.stringify({ error: 'image_url precisa ser https público' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    if (!image_base64 && !image_url) {
      return new Response(JSON.stringify({ error: 'Forneça image_base64 ou image_url' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const GEMINI_API_KEY = getAiApiKey()
    if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not configured')

    // Enterprise guard: kill-switch / circuit / budget / rate-limit / pool de unidades
    const guard = await preflight(svcClient, { orgId, service: 'ocr-receipt', estTokens: 1500, corsHeaders })
    if (!guard.ok) {
      return guard.fallbackResponse
    }
    const aiCtx = guard.ctx

    const userContent: any[] = [
      { type: 'text', text: 'Extraia do comprovante/nota fiscal: descrição do gasto, valor em reais, data (formato YYYY-MM-DD), fornecedor/estabelecimento. Use a função extract_receipt.' },
    ]

    if (image_base64) {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${image_base64}` },
      })
    } else if (image_url) {
      userContent.push({
        type: 'image_url',
        image_url: { url: image_url },
      })
    }

    // fetchWithRetry with exponential backoff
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
    const response = await fetchWithRetry({
      model: aiModel,
      messages: [
        {
          role: 'system',
          content: 'Você é um especialista em OCR de comprovantes financeiros brasileiros. Analise a imagem e extraia os dados do comprovante/nota/recibo. Se não conseguir identificar algum campo, retorne string vazia para texto e 0 para valores.',
        },
        { role: 'user', content: userContent },
      ],
      tools: [{
        type: 'function',
        function: {
          name: 'extract_receipt',
          description: 'Extrai dados de um comprovante/recibo/nota fiscal',
          parameters: {
            type: 'object',
            properties: {
              descricao: { type: 'string', description: 'Descrição do gasto/serviço' },
              valor: { type: 'number', description: 'Valor total em reais' },
              data: { type: 'string', description: 'Data no formato YYYY-MM-DD' },
              fornecedor: { type: 'string', description: 'Nome do estabelecimento/fornecedor' },
              categoria_sugerida: { type: 'string', description: 'Categoria sugerida (Alimentação, Transporte, Moradia, etc.)' },
            },
            required: ['descricao', 'valor', 'data', 'fornecedor', 'categoria_sugerida'],
            additionalProperties: false,
          },
        },
      }],
      tool_choice: { type: 'function', function: { name: 'extract_receipt' } },
    })

    if (!response.ok) {
      const status = response.status
      const ms = Date.now() - t0
      await recordFailure(svcClient, { ...aiCtx, model: aiModel, status, ms })

      if (status === 429) return new Response(JSON.stringify({ error: 'Estamos processando muitas notas agora. Tenta de novo em alguns segundos.' }), { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      if (status === 402) return new Response(JSON.stringify({ error: 'Suas unidades de IA deste mês chegaram ao limite. Você pode adicionar um pacote extra ou ajustar seu plano.', cta_url: '/upgrade' }), { status: 402, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      const text = await response.text()
      console.error('AI gateway error:', status, text)
      return new Response(JSON.stringify({ error: 'Não consegui ler o comprovante agora. Tenta novamente em alguns segundos.' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const data = await response.json()
    const ms = Date.now() - t0

    // Record AI success (porta única: registra ai_call_log + debita unidades do pool oficial)
    await recordSuccess(svcClient, {
      ...aiCtx, model: aiModel,
      tokensIn: data.usage?.prompt_tokens || 0,
      tokensOut: data.usage?.completion_tokens || 0,
      ms,
    })

    const toolCall = data.choices?.[0]?.message?.tool_calls?.[0]
    if (!toolCall) {
      return new Response(JSON.stringify({ error: 'Não consegui extrair dados do comprovante. Tenta com uma foto mais nítida.' }), {
        status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const result = JSON.parse(toolCall.function.arguments)
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    console.error('ocr-receipt error:', e)
    return new Response(JSON.stringify({ error: 'Não consegui processar o comprovante agora. Tenta novamente em alguns segundos.' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
