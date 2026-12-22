import { assertNotFreeTier } from '../_shared/freeTierGate.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { extractText, getDocumentProxy } from 'https://esm.sh/unpdf@0.12.1'
import { preflight, recordSuccess, recordFailure } from '../_shared/ai-guard.ts'
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'
import { assertAiConsent } from '../_shared/aiConsent.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
}

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    // ── Auth ──
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return jsonResponse({ error: 'Unauthorized' }, 401)
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )

    const token = authHeader.replace('Bearer ', '')
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) {
      return jsonResponse({ error: 'Unauthorized' }, 401)
    }

    // ── Plan gate ──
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
      return jsonResponse({ error: 'Organização não encontrada' }, 403)
    }

    // Permissão de IA: sem consentimento gravado, nada vai para o AI Gateway.
    const consentDenied = await assertAiConsent(svcClient, user.id, corsHeaders)
    if (consentDenied) return consentDenied
    const freeDenied = await assertNotFreeTier(svcClient as any, user.id, corsHeaders, 'invoice_import')
    if (freeDenied) return freeDenied

    const { data: org } = await svcClient
      .from('organizations')
      .select('plan_status')
      .eq('id', profile.organization_id)
      .maybeSingle()

    const plan = org?.plan_status || 'suspended'
    if (plan === 'suspended' || plan === 'gratuito') {
      return jsonResponse({ error: 'Importação de faturas disponível em qualquer plano pago da Axia.', code: 'PLAN_BLOCKED' }, 403)
    }

    // ── Input ──
    const { pdf_base64, password } = await req.json()
    if (!pdf_base64) {
      return jsonResponse({ error: 'Forneça pdf_base64' }, 400)
    }

    if (pdf_base64.length > 7_000_000) {
      return jsonResponse({ error: 'PDF muito grande (máximo 5MB)', code: 'FILE_TOO_LARGE' }, 400)
    }

    // ── Decrypt & extract text ──
    const pdfBytes = Uint8Array.from(atob(pdf_base64), c => c.charCodeAt(0))
    let extractedText: string

    try {
      const doc = await getDocumentProxy(pdfBytes, { password: password || undefined })
      const { text } = await extractText(doc, { mergePages: true })
      extractedText = text
    } catch (pdfError: any) {
      const msg = (pdfError?.message || '').toLowerCase()
      console.error('PDF open error:', pdfError?.message)

      if (msg.includes('incorrect password') || msg.includes('invalid password') || msg.includes('wrong password')) {
        if (!password) {
          return jsonResponse({ error: 'Este PDF está protegido por senha. Digite a senha e tente novamente.', code: 'PASSWORD_REQUIRED' })
        }
        return jsonResponse({ error: 'Senha incorreta. Verifique e tente novamente.', code: 'WRONG_PASSWORD' })
      }

      if (msg.includes('password') || msg.includes('encrypted')) {
        if (!password) {
          return jsonResponse({ error: 'Este PDF está protegido por senha. Digite a senha e tente novamente.', code: 'PASSWORD_REQUIRED' })
        }
        return jsonResponse({ error: 'Senha incorreta. Verifique e tente novamente.', code: 'WRONG_PASSWORD' })
      }

      return jsonResponse({ error: 'Não foi possível ler este PDF. O arquivo pode estar corrompido ou em formato não suportado.', code: 'PDF_UNREADABLE' })
    }

    if (!extractedText || extractedText.trim().length < 20) {
      return jsonResponse({ error: 'Não foi possível extrair texto do PDF. O arquivo pode ser uma imagem escaneada.', code: 'PDF_UNREADABLE' })
    }

    // ── Enterprise guard: kill-switch / circuit / budget / rate-limit / pool de unidades ──
    const guard = await preflight(svcClient, { orgId: profile.organization_id, service: 'parse-invoice-pdf', estTokens: 4000, corsHeaders })
    if (!guard.ok) {
      return guard.fallbackResponse
    }
    const aiCtx = guard.ctx

    // ── AI extraction ──
    const GEMINI_API_KEY = getAiApiKey()
    if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not configured')

    async function fetchWithRetry(body: Record<string, unknown>, maxRetries = 3): Promise<Response> {
      for (let i = 0; i < maxRetries; i++) {
        const resp = await fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 60000 })
        if (resp.status !== 429) return resp
        const delay = Math.pow(2, i) * 1000
        console.log(`⏳ AI gateway 429, retry ${i + 1}/${maxRetries} after ${delay}ms`)
        await new Promise(r => setTimeout(r, delay))
      }
      return fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 60000 })
    }

    const systemPrompt = `Você é um especialista em extrair lançamentos de faturas de cartão de crédito brasileiras.
Analise o TEXTO extraído de uma fatura de cartão e extraia a ESTRUTURA COMPLETA da fatura.

## ESTRUTURA DA FATURA
Toda fatura de cartão possui:
1. CABEÇALHO/RESUMO: dados gerais (período, vencimento, totais)
2. SEÇÃO DE TRANSAÇÕES: lista de compras e estornos/devoluções do período
3. SEÇÃO DE PAGAMENTOS/ENCARGOS: pagamento anterior, IOF, juros, saldo anterior — NÃO SÃO TRANSAÇÕES

## METADADOS OBRIGATÓRIOS (extraia do cabeçalho/resumo)
- invoice_month: mês de referência (YYYY-MM). Ex: "Fatura de Março/2026" → "2026-03"
- billing_period_start: data de início do período de transações (YYYY-MM-DD)
- billing_period_end: data de fim do período de transações (YYYY-MM-DD)
- invoice_due_date: data de vencimento da fatura (YYYY-MM-DD)
- total_compras: soma das compras do período (valor positivo). Procure por "Total de compras", "Total das compras", "Total de transações". Se não encontrar, some manualmente as compras.
- total_creditos: soma de estornos/devoluções do período (valor positivo). 0 se não houver.
- total_fatura: valor total a pagar na fatura (pode incluir saldo anterior, encargos etc.)
- pagamento_anterior: valor do pagamento da fatura anterior, se informado. null se não encontrado.

## REGRAS DE CLASSIFICAÇÃO (CRÍTICO)
Cada lançamento DEVE ter um entry_type:

- "purchase": compras normais, assinaturas, parcelamentos. A GRANDE MAIORIA dos lançamentos são purchases.
- "credit": SOMENTE estornos, devoluções, reembolsos, cancelamentos. Palavras-chave: "estorno", "devolução", "reembolso", "crédito de", "cancelamento", "chargeback". EM CASO DE DÚVIDA, classifique como "purchase".
- "payment": pagamento da fatura anterior, pagamento mínimo, pagamento parcial. NUNCA INCLUA ESTES.
- "fee": IOF, juros rotativos, encargos financeiros, anuidade, multa, mora. NUNCA INCLUA ESTES.

REGRA DE OURO: Se um item aparece na seção de transações/compras do extrato e NÃO contém palavras como "estorno", "devolução", "reembolso", "crédito de", "cancelamento" ou "chargeback", ele é um "purchase". NÃO invente créditos.

## REGRAS DE VALORES (CRÍTICO)
- TODOS os valores (amount) devem ser POSITIVOS, independente do tipo.
- Uma compra de R$ 50,00 → amount: 50.00, entry_type: "purchase"
- Um estorno de R$ 30,00 → amount: 30.00, entry_type: "credit"
- O sinal é determinado pelo entry_type, NÃO pelo valor numérico.

## PARCELAS
- Preserve EXATAMENTE como aparecem no PDF: "Parcela 5/5" → installment_current: 5, installment_total: 5
- Se não houver parcela, ambos devem ser null.

## DATAS
- purchase_date: a data que aparece ao lado do lançamento no PDF (YYYY-MM-DD). É a data da compra/transação.

## REGRA DE EXCLUSÃO
NÃO inclua nas lines:
- Pagamento recebido / pagamento da fatura anterior
- IOF, juros rotativos, encargos financeiros, multa, mora
- Saldo anterior, saldo devedor
- Parcelamento da fatura, crédito rotativo
- Linhas de resumo ("Total da fatura", "Total a pagar")
- Anuidade (a menos que seja uma cobrança real no extrato de transações)

## CONTAGEM
line_count deve ser o número total de itens em lines[].`

    const userText = `Extraia a estrutura completa desta fatura de cartão de crédito usando a função extract_invoice_structure.\n\nTexto da fatura:\n\n${extractedText}`

    const t0 = Date.now()
    const response = await fetchWithRetry({
      model: 'google/gemini-2.5-flash-lite',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userText },
      ],
      tools: [{
          type: 'function',
          function: {
            name: 'extract_invoice_structure',
            description: 'Extrai a estrutura completa de uma fatura de cartão de crédito brasileiro',
            parameters: {
              type: 'object',
              properties: {
                invoice_month: { type: 'string', description: 'Mês de referência da fatura no formato YYYY-MM' },
                billing_period_start: { type: 'string', description: 'Data de início do período de transações (YYYY-MM-DD)' },
                billing_period_end: { type: 'string', description: 'Data de fim do período de transações (YYYY-MM-DD)' },
                invoice_due_date: { type: 'string', description: 'Data de vencimento da fatura (YYYY-MM-DD)' },
                total_compras: { type: 'number', description: 'Total de compras do período (positivo). Extrair do resumo oficial do PDF.' },
                total_creditos: { type: 'number', description: 'Total de créditos/estornos do período (positivo). 0 se não houver.' },
                total_fatura: { type: 'number', description: 'Valor total a pagar na fatura (pode incluir saldo anterior, encargos etc.)' },
                pagamento_anterior: { type: 'number', description: 'Valor do pagamento da fatura anterior. Null se não encontrado.' },
                line_count: { type: 'number', description: 'Quantidade total de lançamentos extraídos em lines[]' },
                lines: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      purchase_date: { type: 'string', description: 'Data da compra/transação no formato YYYY-MM-DD' },
                      description: { type: 'string', description: 'Descrição do lançamento (incluindo Parcela X/Y se houver)' },
                      amount: { type: 'number', description: 'Valor POSITIVO em reais. O sinal é determinado por entry_type, não pelo valor.' },
                      entry_type: { type: 'string', enum: ['purchase', 'credit'], description: 'purchase = compra normal. credit = estorno/devolução/reembolso.' },
                      installment_current: { type: 'number', description: 'Número da parcela atual (ex: 3 de "Parcela 3/12"). Null se não parcelado.' },
                      installment_total: { type: 'number', description: 'Total de parcelas (ex: 12 de "Parcela 3/12"). Null se não parcelado.' },
                    },
                    required: ['purchase_date', 'description', 'amount', 'entry_type'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['invoice_month', 'lines', 'line_count', 'total_compras'],
              additionalProperties: false,
            },
          },
        }],
      tool_choice: { type: 'function', function: { name: 'extract_invoice_structure' } },
    })

    const resolvedModel = response.headers.get('x-axia-resolved-model') || 'google/gemini-2.5-flash-lite'

    if (!response.ok) {
      const status = response.status
      const ms = Date.now() - t0
      await recordFailure(svcClient, { ...aiCtx, model: resolvedModel, status, ms })

      if (status === 429) return jsonResponse({ error: 'Estamos processando muitas faturas agora. Tenta de novo em alguns segundos.' }, 429)
      if (status === 402) return jsonResponse({ error: 'Suas unidades de IA deste mês chegaram ao limite. Você pode adicionar um pacote extra ou ajustar seu plano.', code: 'PLAN_BLOCKED', cta_url: '/upgrade' }, 402)
      const text = await response.text()
      console.error('AI gateway error:', status, text)
      return jsonResponse({ error: 'Não consegui processar a fatura agora. Tenta novamente em alguns segundos.', code: 'PARSE_FAILED' }, 500)
    }

    const data = await response.json()
    const ms = Date.now() - t0

    // Record AI success (porta única: registra ai_call_log + debita unidades do pool oficial)
    await recordSuccess(svcClient, {
      ...aiCtx, model: resolvedModel,
      tokensIn: data.usage?.prompt_tokens || 0,
      tokensOut: data.usage?.completion_tokens || 0,
      tokensInCached: data.usage?.prompt_tokens_details?.cached_tokens || 0,
      ms,
    })

    const toolCall = data.choices?.[0]?.message?.tool_calls?.[0]

    if (!toolCall) {
      return jsonResponse({
        error: 'Não foi possível extrair lançamentos do PDF.',
        code: 'PARSE_FAILED',
      })
    }

    const result = JSON.parse(toolCall.function.arguments)

    // ── Backend filtering: keep only purchase and credit ──
    interface RawLine {
      purchase_date: string
      description: string
      amount: number
      entry_type: string
      installment_current?: number | null
      installment_total?: number | null
    }

    const allLines: RawLine[] = result.lines || []
    const importableLines = allLines.filter(
      (l) => l.entry_type === 'purchase' || l.entry_type === 'credit'
    )

    // Force all amounts positive
    const normalizedLines = importableLines.map((l) => ({
      ...l,
      amount: Math.abs(l.amount),
    }))

    // Calculate backend totals for validation
    const importable_purchases_total = normalizedLines
      .filter((l) => l.entry_type === 'purchase')
      .reduce((s, l) => s + l.amount, 0)

    const importable_credits_total = normalizedLines
      .filter((l) => l.entry_type === 'credit')
      .reduce((s, l) => s + l.amount, 0)

    const importable_net_total = importable_purchases_total - importable_credits_total

    // Count excluded items for transparency
    const excluded_payments = allLines.filter((l) => l.entry_type === 'payment').length
    const excluded_fees = allLines.filter((l) => l.entry_type === 'fee').length

    return jsonResponse({
      invoice_month: result.invoice_month,
      billing_period_start: result.billing_period_start || null,
      billing_period_end: result.billing_period_end || null,
      invoice_due_date: result.invoice_due_date || null,
      total_compras: result.total_compras ?? null,
      total_creditos: result.total_creditos ?? 0,
      total_fatura: result.total_fatura ?? null,
      pagamento_anterior: result.pagamento_anterior ?? null,
      line_count: normalizedLines.length,
      lines: normalizedLines,
      // Validation totals computed server-side
      importable_purchases_total: Math.round(importable_purchases_total * 100) / 100,
      importable_credits_total: Math.round(importable_credits_total * 100) / 100,
      importable_net_total: Math.round(importable_net_total * 100) / 100,
      excluded_payments,
      excluded_fees,
    })
  } catch (e) {
    console.error('parse-invoice-pdf error:', e)
    return jsonResponse({
      error: 'server_error',
      message: 'Não consegui processar a fatura agora. Tenta novamente em alguns segundos.',
    }, 500)
  }
})
