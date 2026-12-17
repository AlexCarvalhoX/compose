import { assertNotFreeTier } from '../_shared/freeTierGate.ts'
import { sendAppEmail } from '../_shared/appEmail.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { preflight, recordSuccess, recordFailure } from '../_shared/ai-guard.ts'
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'
import { refundCredits, maybeAlertAiCreditThreshold } from '../_shared/ai-billing.ts'
import { assertAiConsent } from '../_shared/aiConsent.ts'
import { CREDIT_ADDON_MIN_PRICE_BRL } from '../_shared/pricing.ts'
import { currentMonthBRT } from '../_shared/dateUtils.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
}

const GENERATOR_VERSION = 3

function formatBRL(v: number): string {
  return 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

interface Fact {
  text: string
  type: 'positive' | 'negative' | 'neutral' | 'warning'
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  let orgId: string | undefined
  let adminClient: any
  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )

    const token = authHeader.replace('Bearer ', '')
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims(token)
    if (claimsError || !claimsData?.claims?.sub) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }
    const user = { id: claimsData.claims.sub as string }

    const userId = user.id
    adminClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

    const { data: profile } = await adminClient.from('profiles').select('organization_id').eq('user_id', userId).maybeSingle()
    orgId = profile?.organization_id as string | undefined
    if (!orgId) {
      return new Response(JSON.stringify({ error: 'No organization found' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // ===== GET: Return cached insights (only version 2+) =====
    if (req.method === 'GET') {
      // Leitura do que ficou guardado também é recurso pago.
      const freeDeniedGet = await assertNotFreeTier(adminClient as any, userId, corsHeaders, 'insights')
      if (freeDeniedGet) return freeDeniedGet
      const { data: cached } = await adminClient
        .from('cached_insights')
        .select('*')
        .eq('organization_id', orgId)
        .gt('expires_at', new Date().toISOString())
        .order('generated_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      // Only return cached data from current generator version
      const cachedInsights = cached?.insights as any
      if (cached && cachedInsights?._version >= GENERATOR_VERSION) {
        const { _version, ...cleanInsights } = cachedInsights
        return new Response(JSON.stringify({
          insights: cleanInsights,
          generated_at: cached.generated_at,
          cached: true,
          refresh_attempts: cached.refresh_attempts,
        }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }

      return new Response(JSON.stringify({ insights: null, cached: false }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // ===== POST: Generate new insights =====

    // Permissão de IA: sem consentimento gravado, nada vai para o AI Gateway.
    // (GET de insights em cache não chama IA e segue liberado.)
    const consentDenied = await assertAiConsent(adminClient, userId, corsHeaders)
    if (consentDenied) return consentDenied
    const freeDenied = await assertNotFreeTier(adminClient as any, userId, corsHeaders, 'insights')
    if (freeDenied) return freeDenied

    // Cooldown check
    const { data: existing } = await adminClient
      .from('cached_insights')
      .select('id, generated_at, refresh_attempts, last_refresh_attempt')
      .eq('organization_id', orgId)
      .order('generated_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (existing) {
      const now = Date.now()
      const lastAttempt = existing.last_refresh_attempt ? new Date(existing.last_refresh_attempt).getTime() : 0
      const generatedAt = new Date(existing.generated_at).getTime()
      const attempts = existing.refresh_attempts || 0
      const COOLDOWN_MINUTES = attempts <= 1 ? 30 : attempts <= 2 ? 60 : 120
      const cooldownMs = COOLDOWN_MINUTES * 60 * 1000
      const referenceTime = lastAttempt || generatedAt
      const remaining = cooldownMs - (now - referenceTime)

      if (remaining > 0) {
        await adminClient
          .from('cached_insights')
          .update({ refresh_attempts: attempts + 1, last_refresh_attempt: new Date().toISOString() })
          .eq('id', existing.id)

        const minutesLeft = Math.ceil(remaining / 60000)
        return new Response(JSON.stringify({
          error: 'cooldown',
          message: `Seus insights foram gerados há pouco. Próxima atualização em ${minutesLeft} ${minutesLeft === 1 ? 'minuto' : 'minutos'}.`,
          retry_after_minutes: minutesLeft,
        }), { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
    }

    // Plan limits
    const { data: orgData } = await adminClient.from('organizations').select('plan_status').eq('id', orgId).single()
    const planStatus = orgData?.plan_status || 'basico'
    const { data: planLimits } = await adminClient.from('plan_limits').select('insights_limit').eq('plan_key', planStatus).maybeSingle()
    const insightsLimit = planLimits?.insights_limit ?? 0

    // Pre-check: verify at least 1 credit is available
    const { data: allowed, error: usageError } = await adminClient.rpc('increment_usage', { p_org_id: orgId, p_counter: 'insights_count', p_limit: insightsLimit })
    if (usageError) console.error('increment_usage error:', usageError)
    if (allowed === false) {
      return new Response(JSON.stringify({
        error: 'plan_limit',
        resource: 'insights_count',
        message: `Limite mensal atingido. Você usou todos os seus insights deste mês — pode adicionar um pacote extra a partir de ${formatBRL(CREDIT_ADDON_MIN_PRICE_BRL)} ou ajustar seu plano.`,
        cta_url: 'https://app-axia.com.br/upgrade',
      }), { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }
    // 1 credit consumed by pre-check; remaining added post-AI

    // Fetch data — current month for facts, 3 months for trends
    const now = new Date()
    const currentMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1)
    const currentMonthEnd = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, '0')}-01`
    const threeMonthsAgo = new Date()
    threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3)
    const since = threeMonthsAgo.toISOString().split('T')[0]

    const [pagarCurrentRes, pagarHistRes, receberCurrentRes, receberHistRes, summariesRes, investRes, goalsRes] = await Promise.all([
      // Current month data for facts
      adminClient.from('contas_pagar').select('valor, categoria, status, data_vencimento').eq('organization_id', orgId).gte('data_vencimento', currentMonthStart).lt('data_vencimento', currentMonthEnd).limit(500),
      // 3-month history for trends only
      adminClient.from('contas_pagar').select('valor, categoria, status, data_vencimento').eq('organization_id', orgId).gte('data_vencimento', since).lt('data_vencimento', currentMonthStart).limit(500),
      adminClient.from('contas_receber').select('valor, categoria, status, data_vencimento, data_recebimento').eq('organization_id', orgId).gte('data_vencimento', currentMonthStart).lt('data_vencimento', currentMonthEnd).limit(500),
      adminClient.from('contas_receber').select('valor, categoria, status, data_vencimento, data_recebimento').eq('organization_id', orgId).gte('data_vencimento', since).lt('data_vencimento', currentMonthStart).limit(500),
      adminClient.from('financial_summaries').select('*').eq('organization_id', orgId).eq('period', 'monthly').order('period_date', { ascending: false }).limit(6),
      adminClient.from('investments').select('type, current_value, initial_value, is_active, category').eq('organization_id', orgId).eq('is_active', true).limit(50),
      adminClient.from('goals').select('title, target_amount, current_amount, deadline, is_completed').eq('organization_id', orgId).eq('is_completed', false).limit(10),
    ])

    const contasPagarCurrent: any[] = pagarCurrentRes.data || []
    const contasReceberCurrent: any[] = receberCurrentRes.data || []
    const investments: any[] = investRes.data || []
    const goals: any[] = goalsRes.data || []
    const summaries: any[] = summariesRes.data || []

    // ===== FACTS-FIRST: Pre-calculate deterministic facts (CURRENT MONTH ONLY) =====
    const billsPaid = contasPagarCurrent.filter(cp => cp.status === 'pago').reduce((s, cp) => s + Number(cp.valor), 0)
    const billsPending = contasPagarCurrent.filter(cp => cp.status === 'pendente').reduce((s, cp) => s + Number(cp.valor), 0)
    const billsOverdue = contasPagarCurrent.filter(cp => cp.status === 'vencido').reduce((s, cp) => s + Number(cp.valor), 0)
    const incomeReceived = contasReceberCurrent.filter(cr => cr.status === 'recebido').reduce((s, cr) => s + Number(cr.valor), 0)
    const incomePending = contasReceberCurrent.filter(cr => cr.status === 'pendente').reduce((s, cr) => s + Number(cr.valor), 0)

    // Top expense categories (current month only)
    const expByCat: Record<string, number> = {}
    for (const cp of contasPagarCurrent) {
      if (!cp.categoria) continue
      expByCat[cp.categoria] = (expByCat[cp.categoria] || 0) + Number(cp.valor)
    }
    const totalExpenses = billsPaid + billsPending + billsOverdue
    const topCategories = Object.entries(expByCat)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .filter(([, v]) => v > 0)

    // Portfolio
    const portfolioValue = investments.reduce((s, inv) => s + Number(inv.current_value || 0), 0)
    const portfolioCost = investments.reduce((s, inv) => s + Number(inv.initial_value || 0), 0)
    const portfolioReturn = portfolioCost > 0 ? ((portfolioValue - portfolioCost) / portfolioCost) * 100 : 0

    // Monthly trend (need at least 2 months)
    const sortedSummaries = [...summaries].sort((a, b) => a.period_date.localeCompare(b.period_date))

    // Build facts list
    const facts: Fact[] = []

    // Income facts (current month)
    if (incomeReceived > 0) {
      facts.push({ text: `Receitas recebidas este mês: ${formatBRL(incomeReceived)}.`, type: 'positive' })
    }
    if (incomePending > 0) {
      facts.push({ text: `Receitas pendentes este mês: ${formatBRL(incomePending)}.`, type: 'neutral' })
    }

    // Expense facts (current month)
    if (billsPaid > 0) {
      facts.push({ text: `Despesas pagas este mês: ${formatBRL(billsPaid)}.`, type: 'neutral' })
    }
    if (billsPending > 0) {
      facts.push({ text: `Despesas pendentes este mês: ${formatBRL(billsPending)}.`, type: 'warning' })
    }
    if (billsOverdue > 0) {
      facts.push({ text: `Despesas vencidas este mês: ${formatBRL(billsOverdue)}.`, type: 'negative' })
    }

    // Balance (current month)
    if (incomeReceived > 0 && billsPaid > 0) {
      const balance = incomeReceived - billsPaid
      facts.push({
        text: `Saldo efetivo do mês (recebido - pago): ${formatBRL(balance)}.`,
        type: balance >= 0 ? 'positive' : 'negative'
      })
    }

    // Top categories (only if we have real data)
    if (topCategories.length > 0 && totalExpenses > 0) {
      const topCatText = topCategories
        .map(([cat, val]) => `${cat}: ${formatBRL(val)} (${Math.round((val / totalExpenses) * 100)}%)`)
        .join('; ')
      facts.push({ text: `Maiores categorias de despesa este mês: ${topCatText}.`, type: 'neutral' })
    }

    // Monthly trend
    if (sortedSummaries.length >= 2) {
      const latest = sortedSummaries[sortedSummaries.length - 1]
      const previous = sortedSummaries[sortedSummaries.length - 2]
      const expChange = (Number(latest.total_despesas) || 0) - (Number(previous.total_despesas) || 0)
      if (Math.abs(expChange) > 0) {
        facts.push({
          text: `Despesas ${expChange > 0 ? 'aumentaram' : 'diminuíram'} ${formatBRL(Math.abs(expChange))} em relação ao mês anterior.`,
          type: expChange > 0 ? 'negative' : 'positive'
        })
      }
    }

    // Investments (only if they exist)
    if (investments.length > 0 && portfolioValue > 0) {
      facts.push({
        text: `Carteira de investimentos: ${formatBRL(portfolioValue)} (${portfolioReturn >= 0 ? '+' : ''}${portfolioReturn.toFixed(1)}% retorno). ${investments.length} ativo(s).`,
        type: portfolioReturn >= 0 ? 'positive' : 'negative'
      })
    }

    // Goals (only with real progress)
    const activeGoals = goals.filter(g => Number(g.target_amount) > 0)
    if (activeGoals.length > 0) {
      const goalsText = activeGoals.slice(0, 2).map(g => {
        const pct = Math.round((Number(g.current_amount) / Number(g.target_amount)) * 100)
        return `"${g.title}" ${pct}% concluída`
      }).join('; ')
      facts.push({ text: `Metas ativas: ${goalsText}.`, type: 'neutral' })
    }

    // If insufficient data, return neutral message (Phase 2.4: skip AI when <3 facts)
    if (facts.length < 3) {
      const neutralInsights = {
        _version: GENERATOR_VERSION,
        trends: [{ title: 'Vamos começar juntos', description: 'Ainda não tenho movimentações suficientes para gerar análises confiáveis. Registre algumas receitas e despesas que eu volto com insights personalizados.', type: 'neutral' }],
        alerts: [],
        suggestion: 'Registre suas próximas receitas e despesas — pelo app ou pelo WhatsApp. Em poucos lançamentos eu já consigo te mostrar padrões valiosos.',
        forecast_summary: '',
      }

      await adminClient.from('cached_insights').delete().eq('organization_id', orgId)
      await adminClient.from('cached_insights').insert({
        organization_id: orgId,
        insights: neutralInsights,
        generated_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        refresh_attempts: 0,
        last_refresh_attempt: new Date().toISOString(),
      })

      const { _version, ...clean } = neutralInsights
      return new Response(JSON.stringify({ insights: clean, generated_at: new Date().toISOString(), cached: false }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // Build prompt with only verified facts
    const factsText = facts.map((f, i) => `${i + 1}. [${f.type}] ${f.text}`).join('\n')

    const GEMINI_API_KEY = getAiApiKey()
    if (!GEMINI_API_KEY) {
      return new Response(JSON.stringify({ error: 'AI not configured' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Enterprise guard: kill-switch / circuit / budget / rate-limit
    const guard = await preflight(adminClient, { orgId, service: 'ai-insights', estTokens: 2500, corsHeaders })
    if (!guard.ok) return guard.fallbackResponse
    const aiCtx = guard.ctx

    async function fetchWithRetry(body: Record<string, unknown>, maxRetries = 3): Promise<Response> {
      for (let i = 0; i < maxRetries; i++) {
        const resp = await fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 30000 })
        if (resp.status !== 429) return resp
        const delay = Math.pow(2, i) * 1000
        await new Promise(r => setTimeout(r, delay))
      }
      return fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 30000 })
    }

    const aiModel = 'google/gemini-2.5-flash-lite'
    const tAi0 = Date.now()
    const aiResponse = await fetchWithRetry({
      model: aiModel,
      max_tokens: 2048,
      messages: [
          {
            role: 'system',
            content: `Você é a Axia, redatora financeira que transforma fatos do mês em insights claros e úteis. Tom: caloroso, profissional, brasileiro — uma consultora madura que respeita o tempo do leitor.

REGRAS DE VOZ:
- Português brasileiro natural. Frases curtas e diretas.
- Tom acolhedor mesmo em alertas: nunca alarme, nunca julgue. Sempre ofereça caminho.
- Em variações negativas: contextualize ("Os gastos subiram **R$X** — vale uma olhada nas categorias maiores").
- Em positivos: celebre brevemente, sem exagero ("Mês fechando bem 💪").
- Use **negrito** em valores e categorias.
- Emojis: APENAS semânticos (📊 💰 💸 📈 📉 🎯 💡 ⚠️ ✅). PROIBIDO 😅 😉 😊 🤔 ou qualquer emoji facial. Máx 1 por insight.
- ZERO jargão técnico: nada de "análise indica", "tendência detectada", "sistema observou", "requisição", "rate limit".

REGRAS DE PRECISÃO (não negociáveis):
1. Use APENAS os fatos fornecidos. NÃO invente dados, categorias, valores ou percentuais.
2. NÃO adicione informações que não estejam nos fatos. NÃO faça previsões sem histórico.
3. NÃO mencione investimentos/metas se não houver fato sobre eles.
4. Títulos: máx 35 caracteres. Descrições: máx 100 caracteres.
5. Máximo 3 trends e 2 alerts. Menos é melhor.
6. Valores em R$ formatados como já vêm nos fatos (não arredonde).
7. forecast_summary: vazio ("") se não houver tendência histórica clara.
8. suggestion: 1 ação concreta e gentil baseada nos fatos. Ex: "Vale revisar **Alimentação** essa semana — foi sua maior categoria."`
          },
          {
            role: 'user',
            content: `Reescreva SOMENTE estes fatos como insights financeiros:\n\n${factsText}`
          }
        ],
        tools: [{
          type: 'function',
          function: {
            name: 'generate_insights',
            description: 'Gera insights reescrevendo exclusivamente os fatos fornecidos',
            parameters: {
              type: 'object',
              properties: {
                trends: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      title: { type: 'string' },
                      description: { type: 'string' },
                      type: { type: 'string', enum: ['positive', 'negative', 'neutral'] }
                    },
                    required: ['title', 'description', 'type'],
                    additionalProperties: false
                  },
                },
                alerts: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      message: { type: 'string' },
                      severity: { type: 'string', enum: ['info', 'warning', 'critical'] }
                    },
                    required: ['message', 'severity'],
                    additionalProperties: false
                  },
                },
                suggestion: { type: 'string' },
                forecast_summary: { type: 'string' }
              },
              required: ['trends', 'alerts', 'suggestion', 'forecast_summary'],
              additionalProperties: false
            }
          }
        }],
        tool_choice: { type: 'function', function: { name: 'generate_insights' } },
    })

    if (!aiResponse.ok) {
      await recordFailure(adminClient, { ...aiCtx, model: aiModel, status: aiResponse.status, ms: Date.now()-tAi0 })
      // Silent refund on gateway failure (500+)
      if (aiResponse.status >= 500) {
        await refundCredits(adminClient, { orgId, counter: 'insights_count' })
      }
      if (aiResponse.status === 429) {
        return new Response(JSON.stringify({ error: 'rate_technical', message: 'Muitas solicitações em sequência. Tenta atualizar em alguns segundos.' }), { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
      if (aiResponse.status === 402) {
        return new Response(JSON.stringify({ error: 'plan_limit', resource: 'insights_count', message: `Suas unidades de IA deste mês chegaram ao limite. Você pode adicionar um pacote extra a partir de ${formatBRL(CREDIT_ADDON_MIN_PRICE_BRL)} ou ajustar seu plano.`, cta_url: 'https://app-axia.com.br/upgrade' }), { status: 402, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
      const text = await aiResponse.text()
      console.error('AI gateway error:', aiResponse.status, text)
      return new Response(JSON.stringify({ error: 'server_error', message: 'Não consegui gerar os insights agora. Tenta novamente em alguns segundos.' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const aiData = await aiResponse.json()
    // Fix 56.27 PR1.2 — instrumenta custo (logs [ai_cost] + ai_cost_daily).
    try {
      const { meterAiCost } = await import('../_shared/aiCostMeter.ts')
      meterAiCost({ stage: 'ai_insights', model: aiModel, data: aiData, supabase: adminClient, organization_id: orgId, operation: 'insights' })
    } catch (_e) { /* noop */ }
    // Dynamic credit calculation post-AI
    const totalTokens = aiData.usage?.total_tokens || 0
    await recordSuccess(adminClient, {
      ...aiCtx, model: aiModel,
      tokensIn: aiData.usage?.prompt_tokens || 0,
      tokensOut: aiData.usage?.completion_tokens || 0,
      ms: Date.now()-tAi0,
    })
    // Régua única de cobrança: o custo real já foi medido por meterAiCost/recordSuccess
    // (pool de unidades). `insights_count` fica SÓ como gate de plano — 1 por geração.
    // PROIBIDO bumpar contador legado por token aqui (double-count).
    console.log(`📊 ai-insights: ${totalTokens} tokens (cobrança pelo pool de unidades)`)


    // ─── 80% USAGE WARNING (Email) ───
    try {
      const period = currentMonthBRT()
      const { data: updatedUsage } = await adminClient
        .from('usage_counters')
        .select('insights_count')
        .eq('organization_id', orgId)
        .eq('period', period)
        .maybeSingle()
      const updatedCount = updatedUsage?.insights_count || 0
      const threshold80 = Math.floor(insightsLimit * 0.8)
      if (updatedCount >= threshold80 && updatedCount < insightsLimit) {
        const idempKey = `warn80-insights-${orgId}-${period}`
        // Get user email from profile
        const { data: userProfile } = await adminClient.from('profiles').select('full_name').eq('user_id', userId).maybeSingle()
        const { data: authUserData } = await adminClient.auth.admin.getUserById(userId)
        const userEmail = authUserData?.user?.email
        if (userEmail) {
          await sendAppEmail({
              templateName: 'usage-warning',
              recipientEmail: userEmail,
              idempotencyKey: idempKey,
              templateData: { name: userProfile?.full_name || '', resource: 'insights_count', limit: insightsLimit, current: updatedCount },
            })
          console.log(`⚠️ 80% insights usage warning sent: ${updatedCount}/${insightsLimit}`)
        }
      }
    } catch (warnErr) {
      console.error('📧 Failed to send 80% insights usage warning:', warnErr)
    }

    // Push alert 80% (best-effort)
    try {
      await maybeAlertAiCreditThreshold(adminClient, { orgId, userId, counter: 'insights_count', limit: insightsLimit })
    } catch (pushErr) {
      console.error('🔔 80% insights push alert failed:', pushErr)
    }

    const toolCall = aiData.choices?.[0]?.message?.tool_calls?.[0]
    if (!toolCall) {
      return new Response(JSON.stringify({ error: 'server_error', message: 'Não consegui formular insights agora. Tenta atualizar em alguns segundos.' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const insights = JSON.parse(toolCall.function.arguments)

    // Enforce limits
    if (insights.trends?.length > 3) insights.trends = insights.trends.slice(0, 3)
    if (insights.alerts?.length > 2) insights.alerts = insights.alerts.slice(0, 2)

    // Remove forecast if no historical trend was provided in facts
    if (sortedSummaries.length < 2) {
      insights.forecast_summary = ''
    }

    // Tag with version for cache filtering
    const insightsWithVersion = { ...insights, _version: GENERATOR_VERSION }

    // Save to cache
    await adminClient.from('cached_insights').delete().eq('organization_id', orgId)
    await adminClient.from('cached_insights').insert({
      organization_id: orgId,
      insights: insightsWithVersion,
      generated_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
      refresh_attempts: 0,
      last_refresh_attempt: new Date().toISOString(),
    })

    return new Response(JSON.stringify({
      insights,
      generated_at: new Date().toISOString(),
      cached: false,
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    console.error('ai-insights error:', e)
    // Silent refund on exception
    if (orgId) {
      const refundClient = adminClient ?? createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
      await refundCredits(refundClient, { orgId, counter: 'insights_count' })
    }
    return new Response(JSON.stringify({ error: 'server_error', message: 'Não consegui gerar os insights agora. Tenta novamente em alguns segundos.' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
