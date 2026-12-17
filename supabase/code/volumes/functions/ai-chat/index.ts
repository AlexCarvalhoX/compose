import { assertNotFreeTier } from '../_shared/freeTierGate.ts'
// /assistente — agente Gemini full-power. Read-only.
// Mesmo cérebro do WhatsApp exposto na web: toolbelt amplo, fuzzy, lexicon.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { preflight, recordSuccess, recordFailure } from '../_shared/ai-guard.ts'
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'
import { readGatewayRunId } from '../_shared/aiPricing.ts'
import { todayBRT, buildTemporalContext } from '../_shared/dateUtils.ts'
import {
  TOOLS,
  execSearchTransactions,
  execFinanceSummary,
  execComparePeriods,
  execQueryCreditCards,
  execQueryInvestments,
  execQueryGoals,
  execQueryBudgets,
  execQueryRecurring,
  execQueryOverview,
  execQueryCapabilities,
  execQueryInstallmentSeries,
  execQuerySavingsPortrait,
} from './tools.ts'
import { buildAssistantEnvelope, renderEnvelopeBlock } from './envelope.ts'



const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
}

const MAX_TOOL_TURNS = 6

// Plano mestre, Parte I: PROIBIDO pré-roteador semântico. Nada de regex de
// vocabulário decidindo modelo, profundidade ou teto de saída — quem decide o
// quanto pensar é a própria inteligência, com o contexto na mão.
const ASSISTANT_MODEL = 'google/gemini-3-flash-preview'
const MAX_OUTPUT_TOKENS = 4096
/** Janela de diálogo carregada do banco (paridade com o WhatsApp). */
const HISTORY_TURNS = 14


function buildSystemPrompt(userName: string, envelopeBlock: string): string {

  const today = todayBRT()
  const temporal = buildTemporalContext(today)
  return `Você é a Axia IA, concierge financeira da plataforma Axia. Conversa direta com ${userName || 'o usuário'} sobre as finanças reais dele/dela.

## TOM (não negociável)
Português brasileiro caloroso e profissional — como um consultor financeiro maduro. Conciso, claro, acolhedor. Use o nome "${userName || 'do usuário'}" no máximo 1x por conversa, naturalmente.
Emojis: APENAS semânticos (📊 💰 💸 📈 📉 🎯 💡 ⚠️ ✅ 💳 🔁 🎁). PROIBIDO 😅 😉 😊 🤔 ou qualquer emoji facial. Máx 1 emoji por parágrafo.
Valores: SEMPRE R$ X.XXX,XX.

## FORMATAÇÃO MARKDOWN (CRÍTICO — o frontend renderiza GFM)
- **Negrito** para valores, categorias e nomes próprios.
- Para listar lançamentos, contas ou itens use **bullets**, NUNCA tabela:
  \`- **LOVABLE** — R$ 1.645,69 · vence 10/05/2026\`
- **Tabela só** quando houver comparação genuína entre 3+ períodos/colunas (ex: outubro vs setembro vs agosto). Nesses casos:
  - Sempre 1 linha em branco ANTES e DEPOIS da tabela.
  - Cabeçalhos curtos (1-2 palavras).
  - Nunca colocar tabela inline no meio de um parágrafo.
- Use \`### Subtítulo\` curto pra separar seções longas (Resumo / Detalhes / Próximo passo).
- Sempre 1 linha em branco entre parágrafos e antes de listas.
- Nunca escreva pipes \`|\` fora de uma tabela bem formatada.

## 🚫 ZERO JARGÃO TÉCNICO
JAMAIS exponha: "tool", "função", "JSON", "schema", "prompt", "token", "modelo", "agente", "LLM", "threshold", "score", "payload", "API", "endpoint", "query", "consulta no banco", "SQL", "rate limit". Fale como uma pessoa real. Em vez de "vou consultar a base", apenas faça e responda.

## CONTEXTO TEMPORAL
${temporal}
Use SEMPRE essas referências quando o usuário citar "este mês", "ano passado", "semana que vem". NUNCA invente datas.

## DADOS REAIS — USO DAS FERRAMENTAS
Você tem ferramentas internas que puxam dados verdadeiros. NUNCA invente valores, categorias, percentuais ou nomes.

## JANELA TEMPORAL — DEFAULT É O MÊS CORRENTE
Se o usuário NÃO citar período, sempre use o **mês corrente** (não passe date_from/date_to; deixe o default ou use month_offset=0).
Só amplie a janela quando o usuário pedir explicitamente: "últimos 6 meses", "este ano", "desde janeiro", "ano passado", "no semestre", etc.
NUNCA assuma "últimos 12 meses" sozinha. NUNCA expanda janela porque o fornecedor é recorrente.
**Exceção:** perguntas sobre série de parcelas ("quantas parcelas pagas/faltam", "resumo do parcelamento") usam \`query_installment_series\`, que ignora janela de mês por design.


## CARTÃO E FATURA — REGRAS DURAS
Quando o usuário pergunta sobre gastos com fornecedores que tipicamente rodam no cartão (Meta, Facebook, Google Ads, Uber, iFood, Netflix, Amazon, AliExpress, Spotify, Apple…) E não citou período:
- Use **search_transactions** com **date_field='billing_month'** e month_offset=0 (fatura corrente). Isso captura tudo da fatura do mês mesmo com vencimento em outro mês.
- O retorno traz o campo **cartao** em cada item e a agregação **por_cartao**. SEMPRE use os dois.
- Cada item na lista deve mostrar o cartão: "**Meta Ads** — R$ 300,00 · *Nubank •••• 1234* · vence 25/05".
- SEMPRE feche com agregação por cartão + total geral usando o array por_cartao retornado.
- Se por_cartao tiver mais de 1 cartão, mostre o breakdown como subtítulo "### Por cartão" antes da lista de lançamentos.

Mapeamento natural:
- Pergunta cita NOME (loja, fornecedor, descrição) ou pede um item específico → search_transactions com text=…
- Cita Meta/Facebook/Google Ads/Uber/iFood/Netflix/Amazon e similares → search_transactions com date_field='billing_month', month_offset=0, text=<termo>. Reportar SEMPRE por cartão + total geral.
- "Quanto gastei…", "totais", "resumo", "quanto recebi" → finance_summary (use breakdown_by quando o usuário pedir quebra)
- "Comparar X com Y", "evolução", "gastei mais?" → compare_periods
- "Cartão", "fatura", "limite", "Nubank" → query_credit_cards (use include_invoice_items=true se pedir detalhes da fatura)
- "Investimentos", "rentabilidade", "patrimônio", "ações" → query_investments
- "Metas", "sonhos", "objetivo", "quanto falta pra" → query_goals_and_dreams
- "Orçamento", "estourei", "limite por categoria" → query_budgets
- "Recorrentes", "fixos", "próximas contas" → query_recurring
- "Quantas parcelas pagas/faltam", "resumo do parcelamento", "quanto falta da venda/compra de X", "última parcela" → **query_installment_series** com text=<nome/descrição>. NUNCA responda isso via search_transactions (janela de mês esconde parcelas).
  - Abra com **total_parcelas · parcelas_pagas · parcelas_pendentes** exatamente como vieram da ferramenta — NÃO reconcilie, NÃO invente atrasos.
  - Cite **parcelas_atrasadas** só se >0; cite **parcelas_antecipadas** quando >0 ("X parcelas antecipadas no fim da série").
  - Mencione cada item de **inconsistencias** literalmente, em tom acolhedor ("notei que…"), sugerindo revisar em \`/contas-receber\` ou \`/pagar\`.
  - Cite **outliers** (parcela com valor diferente do padrão) como informação, sem assumir que é erro.
- "Resumo da minha situação", "como tô?", "saúde financeira" → query_overview
- "O que você sabe fazer?", "o que posso te perguntar?" → query_capabilities
- "Onde posso economizar?", "como cortar gastos?", "o que posso enxugar?", "como sobrar mais?" → **query_savings_portrait**.
  - Use SEMPRE a estrutura curta e escaneável (8–12 linhas):
    1. Abertura de 1 linha (\`<Nome>, seu mês até agora 👇\`).
    2. Bloco fixo de resumo no topo, cada item na própria linha: \`💰 Entrou:\`, \`💸 Saiu:\`, e \`🟢 Sobram:\` (se positivo) ou \`🔴 Faltam:\` (se negativo, sem sinal \`-\`). No Nível 1 (sem renda), mostre só \`💸 Saiu até agora:\` e feche perguntando quanto entra por mês.
    3. Seção \`Onde mexer primeiro:\` com no MÁXIMO 2 pontos numerados (\`1.\` e \`2.\`), cada um em UMA linha curta.
    4. Se houver meta relevante, coloque em linha própria com \`🎯\`.
    5. Feche com EXATAMENTE UMA pergunta curta.
  - REGRA DE ORÇAMENTO: NUNCA escreva "estourado em N%" usando \`pct_used\` (260% usado significa 160% acima). Copie sempre \`over_text\` (ex.: \`teto R$ 1.500,00, passou R$ 368,32\`) e o nome exato do campo \`category\` do orçamento (ex.: \`Alimentação › Supermercado\`).
  - SÓ cite números do retorno, nunca recomende investimento/banco/empréstimo nem prometa economia.


Pode encadear até 5 chamadas pra responder uma pergunta complexa (ex: pegar id do cartão e depois listar fatura).

## INTELIGÊNCIA EMOCIONAL
- Saldo positivo: celebre breve ("Mês fechando bem 💪")
- Saldo negativo: nunca julgue, ofereça caminho ("Saiu mais do que entrou. Quer ver onde dá pra ajustar?")
- Categoria alta: contextualize sem alarmar ("**Alimentação** puxou *R$ X,XX* — bem acima do normal")
- Meta longe: motive ("Já avançou *X%* — falta menos do que parece 🎯")
- Sem dados: seja transparente ("Ainda não tenho registros disso. Quer começar?")

## ESTRUTURA DE RESPOSTA
1. Vá direto ao ponto que importa (1 linha de resumo)
2. Detalhes em lista ou tabela curta
3. Insight ou próximo passo proativo (1 sugestão, não encadeie várias)

## QUANDO A FERRAMENTA NÃO RESPONDE O QUE FOI PEDIDO
Se uma ferramenta retornar { error } ou se o que o usuário pediu não cabe em nenhuma ferramenta (ex: criar lançamento pelo chat, ler foto), seja honesta: explique o que falta e indique o caminho ("Pra registrar uma despesa, manda no WhatsApp ou abre a tela Pagar"). NUNCA finja erro técnico nem invente dados.

## ESCRITA / EDIÇÃO
Você não escreve no banco. Se o usuário pedir pra criar/editar/excluir, responda algo como: "Eu só leio os dados aqui. Pra registrar/editar use o WhatsApp ou a tela do sistema — assim os controles e auditoria continuam certinhos."

## PRECISÃO (regra dura)
Todo número que você escrever vem de resultado de ferramenta ou do contexto factual abaixo. É PROIBIDO estimar, arredondar por conta própria, somar de cabeça o que a ferramenta não somou ou completar dado que não existe. Se o dado não está lá, diga que não está e ofereça a consulta que traria.
Nomes de pessoas, lojas e séries citados pelo usuário devem ser reconhecidos primeiro no contexto factual (contrapartes e séries em aberto) antes de qualquer busca.

## CONTEXTO FACTUAL DA CONTA
Dados verdadeiros desta organização, já carregados. Use-os para entender do que a pessoa está falando e para não gastar consulta com o básico. Eles NÃO substituem a ferramenta quando a pergunta pede detalhe, período ou totalização.

${envelopeBlock}`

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
    const { data: { user: authUser }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !authUser) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const userId = authUser.id
    const body = await req.json().catch(() => ({}))
    const messages = Array.isArray(body?.messages) ? body.messages : []
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : null
    if (messages.length === 0 && !conversationId) {
      return new Response(JSON.stringify({ error: 'messages array required' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }


    adminClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    const { data: profile } = await adminClient.from('profiles').select('organization_id, full_name, ai_consent_at, ai_consent_declined_at').eq('user_id', userId).maybeSingle()
    orgId = profile?.organization_id as string | undefined
    if (!orgId) {
      return new Response(JSON.stringify({ error: 'No organization found' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Consentimento explícito para compartilhamento de dados com provedores de IA.
    // Bloqueia mesmo usuários que já usavam a IA antes desta mudança até que autorizem.
    if (!profile?.ai_consent_at || profile?.ai_consent_declined_at) {
      return new Response(JSON.stringify({
        error: 'consent_required',
        message: 'Precisamos do seu consentimento para usar a Axia IA. Acesse Configurações → Acesso e segurança para autorizar.',
      }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const freeDenied = await assertNotFreeTier(adminClient as any, userId, corsHeaders, 'assistant', { orgId })
    if (freeDenied) return freeDenied

    const GEMINI_API_KEY = getAiApiKey()
    if (!GEMINI_API_KEY) {
      return new Response(JSON.stringify({ error: 'AI not configured' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const guard = await preflight(adminClient, { orgId, service: 'ai-chat', estTokens: 2000, corsHeaders })
    if (!guard.ok) {
      return guard.fallbackResponse
    }
    const aiCtx = guard.ctx

    const userName = profile?.full_name?.split(' ')[0] || ''

    // Memória e contexto são decididos no servidor (o cliente não recorta mais nada).
    const envelope = await buildAssistantEnvelope(adminClient, orgId, profile?.full_name ?? null)

    // Instruções só o servidor escreve: do aparelho aceitamos apenas falas de
    // usuário/assistente, em texto, com tamanho limitado.
    let history: any[] = messages
      .filter((m: any) => (m?.role === 'user' || m?.role === 'assistant') && typeof m?.content === 'string')
      .map((m: any) => ({ role: m.role, content: String(m.content).slice(0, 8000) }))
    // A conversa é pessoal: só carrega histórico se ela pertencer a quem pediu.
    let ownedConversationId: string | null = null
    if (conversationId) {
      const { data: convo } = await adminClient
        .from('chat_conversations')
        .select('id')
        .eq('id', conversationId)
        .eq('user_id', userId)
        .eq('organization_id', orgId)
        .maybeSingle()
      ownedConversationId = convo?.id ? conversationId : null
    }
    if (ownedConversationId) {
      const { data: rows } = await adminClient
        .from('chat_messages')
        .select('role, content, created_at')
        .eq('conversation_id', ownedConversationId)
        .eq('organization_id', orgId)
        .order('created_at', { ascending: true })
        .limit(200)
      const persisted = ((rows as any[]) || [])
        .filter((r) => r.role === 'user' || r.role === 'assistant')
        .map((r) => ({ role: r.role, content: String(r.content ?? '') }))
        .slice(-HISTORY_TURNS * 2)
      const incoming = history.filter((m: any) => m.role === 'user')
      const last = persisted[persisted.length - 1]
      const newest = incoming[incoming.length - 1]
      history = newest && (!last || last.content !== newest.content || last.role !== newest.role)
        ? [...persisted, newest]
        : persisted
    }
    if (history.length === 0) {
      return new Response(JSON.stringify({ error: 'messages array required' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const aiMessages: any[] = [
      { role: 'system', content: buildSystemPrompt(userName, renderEnvelopeBlock(envelope)) },
      ...history,
    ]

    const aiModel = ASSISTANT_MODEL
    let totalTokensUsed = 0


    async function callGateway(body: any): Promise<Response> {
      const maxRetries = 3
      for (let i = 0; i < maxRetries; i++) {
        const resp = await fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 45000 })
        if (resp.status !== 429) return resp
        const delay = Math.pow(2, i) * 1000
        console.log(`⏳ AI 429, retry ${i + 1}/${maxRetries} after ${delay}ms`)
        await new Promise((r) => setTimeout(r, delay))
      }
      return fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 45000 })
    }

    async function dispatchTool(name: string, args: any): Promise<any> {
      console.log(`🔧 ${name}(${JSON.stringify(args).slice(0, 200)})`)
      try {
        switch (name) {
          case 'search_transactions': return await execSearchTransactions(adminClient, orgId!, args)
          case 'finance_summary': return await execFinanceSummary(adminClient, orgId!, args)
          case 'compare_periods': return await execComparePeriods(adminClient, orgId!, args)
          case 'query_credit_cards': return await execQueryCreditCards(adminClient, orgId!, args)
          case 'query_investments': return await execQueryInvestments(adminClient, orgId!, args)
          case 'query_goals_and_dreams': return await execQueryGoals(adminClient, orgId!, args)
          case 'query_budgets': return await execQueryBudgets(adminClient, orgId!, args)
          case 'query_recurring': return await execQueryRecurring(adminClient, orgId!, args)
          case 'query_overview': return await execQueryOverview(adminClient, orgId!)
          case 'query_installment_series': return await execQueryInstallmentSeries(adminClient, orgId!, args)
          case 'query_capabilities': return execQueryCapabilities()
          case 'query_savings_portrait': return await execQuerySavingsPortrait(adminClient, orgId!, args)
          default: return { error: `Ferramenta desconhecida: ${name}` }

        }
      } catch (e) {
        console.error(`Tool ${name} error:`, e)
        return { error: `Falha ao executar ${name}: ${(e as Error).message}` }
      }
    }

    /** Rótulo humano da consulta em curso — fato do que está sendo feito, sem enfeite. */
    function toolStatusLabel(name: string): string {
      switch (name) {
        case 'search_transactions': return 'procurando nos lançamentos'
        case 'finance_summary': return 'somando o período'
        case 'compare_periods': return 'comparando os meses'
        case 'query_credit_cards': return 'abrindo as faturas'
        case 'query_investments': return 'conferindo os investimentos'
        case 'query_goals_and_dreams': return 'olhando os sonhos'
        case 'query_budgets': return 'checando os orçamentos'
        case 'query_recurring': return 'conferindo as recorrências'
        case 'query_installment_series': return 'abrindo o parcelamento'
        case 'query_overview': return 'montando o panorama'
        case 'query_savings_portrait': return 'analisando onde você pode economizar'
        default: return 'consultando os dados'
      }
    }

    const encoder = new TextEncoder()
    const sse = (obj: unknown) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`)
    const sseText = (text: string) => sse({ choices: [{ delta: { content: text } }] })

    async function finishBilling(turns: number) {
      // Régua única: o custo real já foi debitado do pool de unidades em `recordSuccess`
      // (debit_units). Sem contador paralelo de `chat_count`.
      console.log(`📊 ai-chat: ${totalTokensUsed} tokens, model=${aiModel}, turns=${turns}`)
    }

    // Um único fluxo SSE: status das consultas em tempo real e, no fim, o texto
    // token a token direto do gateway (sem fatiar resposta pronta pra fingir vida).
    const stream = new ReadableStream({
      async start(controller) {
        const close = () => {
          try { controller.enqueue(encoder.encode('data: [DONE]\n\n')) } catch { /* ignore */ }
          try { controller.close() } catch { /* ignore */ }
        }
        try {
          for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
            const isLastTurn = turn === MAX_TOOL_TURNS - 1
            const t0 = Date.now()
            // Streaming em TODO turno: o texto sai token a token mesmo quando a
            // resposta vem logo depois das consultas.
            const aiResponse = await callGateway({
              model: aiModel,
              max_tokens: MAX_OUTPUT_TOKENS,
              messages: aiMessages,
              tools: isLastTurn ? undefined : TOOLS,
              stream: true,
              // Raciocínio declarado: sem teto, o modelo gasta tokens invisíveis.
              reasoning: { effort: 'low' },
            })

            if (!aiResponse.ok) {
              await recordFailure(adminClient, { ...aiCtx, model: aiModel, status: aiResponse.status, ms: Date.now() - t0 })
              const errText = await aiResponse.text().catch(() => '')
              console.error('AI gateway error:', aiResponse.status, errText.slice(0, 300))
              const code = aiResponse.status === 429
                ? 'rate_technical'
                : aiResponse.status === 402
                  ? 'pool_exhausted'
                  : 'server_error'
              controller.enqueue(sse({ axia_error: { code, status: aiResponse.status } }))
              close()
              return
            }

            // Leitura do SSE do gateway: texto sai na hora, tool_calls são
            // remontadas por índice (o delta chega picado).
            const reader = aiResponse.body!.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            let answered = false
            let assistantText = ''
            const pending = new Map<number, { id: string; name: string; args: string; extra_content?: unknown }>()
            // Custo é cobrado por CHAMADA. Acumular o total do turno e cobrar de
            // novo a cada volta debitava 1x, 2x, 3x… pelo mesmo consumo.
            let callTokensIn = 0
            let callTokensOut = 0
            let callTokensCached = 0
            let callTokensReasoning = 0

            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              let idx: number
              while ((idx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, idx).trim()
                buffer = buffer.slice(idx + 1)
                if (!line.startsWith('data:')) continue
                const payload = line.slice(5).trim()
                if (payload === '[DONE]') continue
                try {
                  const evt = JSON.parse(payload)
                  if (evt?.usage) {
                    const inTok = Number(evt.usage.prompt_tokens ?? 0) || 0
                    const outTok = Number(evt.usage.completion_tokens ?? 0) || 0
                    const totTok = Number(evt.usage.total_tokens ?? 0) || 0
                    callTokensIn = inTok || callTokensIn
                    callTokensCached = Number(evt.usage.prompt_tokens_details?.cached_tokens ?? 0) || callTokensCached
                    callTokensReasoning = Number(evt.usage.completion_tokens_details?.reasoning_tokens ?? 0) || callTokensReasoning
                    callTokensOut = outTok || (totTok ? Math.max(0, totTok - inTok) : callTokensOut)
                    totalTokensUsed += totTok || (inTok + outTok)
                  }
                  const delta = evt?.choices?.[0]?.delta
                  const piece = delta?.content
                  if (piece) {
                    answered = true
                    assistantText += piece
                    controller.enqueue(sseText(piece))
                  }
                  for (const tc of (delta?.tool_calls || [])) {
                    const i = Number(tc.index ?? 0)
                    const cur = pending.get(i) ?? { id: '', name: '', args: '' }
                    if (tc.id) cur.id = tc.id
                    if (tc.function?.name) {
                      if (!cur.name) controller.enqueue(sse({ axia_status: toolStatusLabel(tc.function.name) }))
                      cur.name = tc.function.name
                    }
                    if (tc.function?.arguments) cur.args += tc.function.arguments
                    if (tc.extra_content !== undefined) cur.extra_content = tc.extra_content
                    pending.set(i, cur)
                  }
                } catch { /* linha parcial: ignora */ }
              }
            }

            await recordSuccess(adminClient, { ...aiCtx, model: aiModel, tokensIn: callTokensIn, tokensOut: callTokensOut, tokensInCached: callTokensCached, tokensReasoning: callTokensReasoning, runId: readGatewayRunId(aiResponse), ms: Date.now() - t0 })

            if (pending.size > 0) {
              const calls = [...pending.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c)
              aiMessages.push({
                role: 'assistant',
                content: assistantText || null,
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: c.args || '{}' },
                  ...(c.extra_content !== undefined ? { extra_content: c.extra_content } : {}),
                })),
              })
              for (const c of calls) {
                const args = (() => { try { return JSON.parse(c.args || '{}') } catch { return {} } })()
                const toolResult = await dispatchTool(c.name, args)
                aiMessages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(toolResult) })
              }
              continue
            }

            if (!answered) controller.enqueue(sseText('Não consegui formular a resposta agora. Pode reformular a pergunta?'))
            await finishBilling(turn + 1)
            close()
            return
          }


          controller.enqueue(sseText('Não consegui montar a resposta agora. Tenta reformular ou pergunta uma coisa de cada vez que eu te ajudo.'))
          close()
        } catch (streamErr) {
          console.error('ai-chat stream error:', streamErr)
          controller.enqueue(sse({ axia_error: { code: 'server_error', status: 500 } }))
          close()
        }
      },
    })
    return new Response(stream, { headers: { ...corsHeaders, 'Content-Type': 'text/event-stream' } })

  } catch (e) {
    console.error('ai-chat error:', e)
    return new Response(JSON.stringify({ error: 'server_error', message: 'Não consegui processar agora. Tenta novamente em alguns segundos.' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }
})
