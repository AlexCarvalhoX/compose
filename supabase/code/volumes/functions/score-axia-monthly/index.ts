/**
 * Score Axia — leitura mensal.
 *
 * Roda dia 1, 07h BRT (cron `score-axia-monthly`) e fecha o mês anterior de
 * cada organização elegível. Divisão de responsabilidade inegociável:
 *
 *  - O NÚMERO é fato: as seis dimensões saem de `_shared/scoreAxia.ts` sobre
 *    os fatos do RPC `build_score_facts`. A IA não calcula nada.
 *  - A IA lê o mês e devolve: ajuste contextual de no máximo ±10 pontos por
 *    dimensão SEMPRE com justificativa citando o fato, o texto da leitura,
 *    o ponto fraco, o destaque e três ações.
 *  - Uma passada, uma chamada, medida por `meterAiCost`. Falhou? grava o
 *    score determinístico com `ai_status='fallback'`. O cartão nunca fica
 *    vazio.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { logAiFailure, meterAiCost } from '../_shared/aiCostMeter.ts'
import { resolveAccessState } from '../_shared/subscriptionStatus.ts'
import { assertAiConsent } from '../_shared/aiConsent.ts'
import { currentMonthBRT } from '../_shared/dateUtils.ts'
import {
  scoreDimensions,
  computeScore,
  applyAiAdjustments,
  scoreLabel,
  AI_MAX_DELTA,
  type Dimension,
  type ScoreFacts,
} from '../_shared/scoreAxia.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const MODEL = 'google/gemini-2.5-flash-lite'
const MONTHS = [
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
]

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

/** Mês fechado padrão: o anterior ao corrente, em horário de Brasília. */
function previousMonthBRT(): string {
  const now = new Date(Date.now() - 3 * 3600_000)
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth() // 0-based; o anterior é este índice sobre o dia 1
  const d = new Date(Date.UTC(y, m, 1))
  d.setUTCMonth(d.getUTCMonth() - 1)
  return d.toISOString().slice(0, 10)
}

function monthLabel(ref: string): string {
  const [y, m] = ref.split('-').map(Number)
  return `${MONTHS[(m || 1) - 1]} de ${y}`
}

function brl(v: number): string {
  return 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function factsToScoreInput(facts: any): ScoreFacts {
  return {
    receitas: Number(facts?.receitas ?? 0),
    despesas: Number(facts?.despesas ?? 0),
    contasEmAtraso: Number(facts?.contasEmAtraso ?? 0),
    contasEmAberto: Number(facts?.contasEmAberto ?? 0),
    prevMonthReceitas: Number(facts?.prevMonthReceitas ?? 0),
    prevMonthDespesas: Number(facts?.prevMonthDespesas ?? 0),
    cartoes: Array.isArray(facts?.cartoes)
      ? facts.cartoes.map((c: any) => ({ limite: Number(c?.limite ?? 0), usado: Number(c?.usado ?? 0) }))
      : [],
    orcamentos: Array.isArray(facts?.orcamentos)
      ? facts.orcamentos.map((o: any) => ({ planned: Number(o?.planned ?? 0), actual: Number(o?.actual ?? 0) }))
      : [],
    saldo: Number(facts?.saldo ?? 0),
    pendingReceitas: Number(facts?.pendingReceitas ?? 0),
    pendingDespesas: Number(facts?.pendingDespesas ?? 0),
  }
}

const SCORE_TOOL = {
  type: 'function',
  function: {
    name: 'entregar_leitura',
    description: 'Entrega a leitura mensal do Score Axia.',
    parameters: {
      type: 'object',
      properties: {
        dimension_adjustments: {
          type: 'array',
          description: `Ajustes contextuais. Só use quando o número puro engana. Máximo ${AI_MAX_DELTA} pontos para cima ou para baixo, e SEMPRE com justificativa citando o fato recebido. Sem ajuste = lista vazia.`,
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', enum: ['ratio', 'discipline', 'cards', 'budget', 'trend', 'cashflow'] },
              delta: { type: 'integer' },
              reason: { type: 'string' },
            },
            required: ['key', 'delta', 'reason'],
          },
        },
        narrative: { type: 'string', description: 'A leitura do mês em 2 a 3 frases, na voz da Axia: direta, calorosa, sem bordão e sem jargão. Fale de números reais.' },
        weak_point: { type: 'string', description: 'O que mais pesou contra, em uma frase com o fato.' },
        highlight: { type: 'string', description: 'O que foi bem, em uma frase com o fato.' },
        actions: {
          type: 'array',
          description: 'Exatamente 3 ações para ESTE mês que começa. Cada uma é uma instrução do que fazer, amarrada a um dado real.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'A ação em uma frase no imperativo, começando por verbo. Ex.: "Segure serviços abaixo de R$ 4.500". PROIBIDO title ser só o nome de uma categoria ou um valor solto.' },
              detail: { type: 'string', description: 'Uma frase dizendo por que, citando o número do mês fechado.' },
            },
            required: ['title', 'detail'],
          },
        },
      },
      required: ['dimension_adjustments', 'narrative', 'weak_point', 'highlight', 'actions'],
    },
  },
}

function buildPrompt(orgName: string, ref: string, facts: any, dims: Dimension[], score: number, prevScore: number | null): string {
  const linhas = dims.map((d) => `- ${d.key} (${d.label}, peso ${Math.round(d.weight * 100)}%): ${d.baseScore}/100 — ${d.description}`).join('\n')
  const cartoes = (facts?.cartoes ?? []).map((c: any) => `  · ${c.nome}: ${brl(c.usado)} de ${brl(c.limite)}`).join('\n') || '  · nenhum cartão ativo'
  const orcs = (facts?.orcamentos ?? []).map((o: any) => `  · ${o.categoria}: gastou ${brl(o.actual)} de ${brl(o.planned)}`).join('\n') || '  · nenhum orçamento definido'
  const top = (facts?.topCategorias ?? []).map((t: any) => `  · ${t.categoria}: ${brl(t.total)} em ${t.itens} lançamento(s)`).join('\n') || '  · sem lançamentos'

  return [
    `Você é a Axia lendo o mês de ${monthLabel(ref)} da organização "${orgName}".`,
    '',
    'FATOS DO MÊS FECHADO (não invente nada além disto):',
    `- Receitas recebidas: ${brl(facts?.receitas)}`,
    `- Despesas pagas: ${brl(facts?.despesas)}`,
    `- Mês anterior: receitas ${brl(facts?.prevMonthReceitas)} · despesas ${brl(facts?.prevMonthDespesas)}`,
    `- Contas com vencimento no mês: ${facts?.contasEmAberto ?? 0} (em atraso: ${facts?.contasEmAtraso ?? 0})`,
    `- Saldo do mês: ${brl(facts?.saldo)} · a receber em aberto: ${brl(facts?.pendingReceitas)} · a pagar em aberto: ${brl(facts?.pendingDespesas)}`,
    'Cartões:',
    cartoes,
    'Orçamentos:',
    orcs,
    'Maiores categorias de gasto:',
    top,
    '',
    'DIMENSÕES JÁ CALCULADAS PELO SISTEMA (0-100):',
    linhas,
    `Score do mês: ${score}/1000 (${scoreLabel(score)})${prevScore != null ? ` · mês anterior: ${prevScore}/1000` : ' · sem leitura anterior'}`,
    '',
    'REGRAS:',
    `1. Você NÃO calcula o score. Pode ajustar uma dimensão em no máximo ${AI_MAX_DELTA} pontos, e só quando o número puro engana (ex.: entrada atípica como 13º, parcelamento longo concentrado no cartão, mês de férias). Todo ajuste vem com justificativa citando o fato.`,
    '2. Nunca cite dado que não está acima. Sem inventar valor, categoria ou nome.',
    '3. Nunca instrua a marcar conta como paga nem a mexer em data de vencimento — isso é do app, não da conversa.',
    '4. Tom Axia: gente falando com gente, humor leve quando couber, zero jargão de consultoria, zero bordão.',
    '5. Se o mês teve pouco movimento, diga isso com honestidade em vez de fabricar diagnóstico.',
    '',
    'Responda chamando a ferramenta entregar_leitura.',
  ].join('\n')
}

/**
 * A leitura mensal gasta do MESMO pool de unidades do plano (WhatsApp, chat,
 * tudo). Sem saldo no mês corrente — nem no plano, nem em add-on — a IA nem
 * é chamada: o número determinístico sai igual, só o texto fica de fora.
 * Falha de leitura do contador é fail-open (não vamos punir por erro nosso).
 */
async function hasUnitsLeft(admin: any, orgId: string): Promise<boolean> {
  try {
    const period = currentMonthBRT()
    const { data: counter } = await admin
      .from('usage_counters')
      .select('units_used, units_pool')
      .eq('organization_id', orgId)
      .eq('period', period)
      .maybeSingle()

    const pool = Number(counter?.units_pool ?? 0)
    const used = Number(counter?.units_used ?? 0)
    if (!counter || pool <= 0 || used < pool) return true

    const { data: addons } = await admin
      .from('credit_addons')
      .select('credits_remaining')
      .eq('organization_id', orgId)
      .eq('status', 'active')
      .gt('credits_remaining', 0)
      .gte('expires_at', new Date().toISOString())
    const addonUnits = (addons ?? []).reduce(
      (acc: number, a: any) => acc + Number(a.credits_remaining ?? 0),
      0,
    )
    return addonUnits > 0
  } catch (err) {
    console.error('[score_axia] leitura de saldo falhou (fail-open)', orgId, String(err))
    return true
  }
}

async function readMonth(admin: any, org: { id: string; name: string }, ref: string) {
  const { data: facts, error: factsError } = await admin.rpc('build_score_facts', { p_org: org.id, p_month: ref })
  if (factsError) throw new Error(`build_score_facts: ${factsError.message}`)

  const baseDims = scoreDimensions(factsToScoreInput(facts))

  const { data: prev } = await admin
    .from('score_axia_monthly')
    .select('score')
    .eq('organization_id', org.id)
    .lt('reference_month', ref)
    .order('reference_month', { ascending: false })
    .limit(1)
    .maybeSingle()
  const prevScore: number | null = prev?.score ?? null

  const baseScore = computeScore(baseDims)

  let dims = baseDims
  let narrative: string | null = null
  let weakPoint: string | null = null
  let highlight: string | null = null
  let actions: unknown[] = []
  let aiStatus = 'ok'

  const apiKey = getAiApiKey()
  const hasUnits = await hasUnitsLeft(admin, org.id)
  // Permissão de IA: a análise escrita só sai se o dono do espaço autorizou.
  // O número é fato do sistema e sai sempre, com ou sem consentimento.
  const { data: orgRow } = await admin
    .from('organizations')
    .select('created_by')
    .eq('id', org.id)
    .maybeSingle()
  const ownerConsentDenied = orgRow?.created_by
    ? await assertAiConsent(admin, orgRow.created_by, corsHeaders)
    : null
  // Plano Gratuito não usa IA: o número sai, a análise vira convite na tela.
  const { data: isFree } = await admin.rpc('org_is_free', { _org_id: org.id })
  if (isFree) {
    aiStatus = 'gratuito'
  } else if (!apiKey) {
    aiStatus = 'fallback'
  } else if (ownerConsentDenied) {
    aiStatus = 'sem_consentimento'
  } else if (!hasUnits) {
    // O número é fato do sistema e sai sempre; só a análise em texto respeita
    // o pool de unidades do plano (mesmo pool do WhatsApp e do resto).
    aiStatus = 'sem_unidades'
  } else {
    try {
      const body = {
        model: MODEL,
        messages: [{ role: 'user', content: buildPrompt(org.name || 'sua organização', ref, facts, baseDims, baseScore, prevScore) }],
        tools: [SCORE_TOOL],
        tool_choice: { type: 'function', function: { name: 'entregar_leitura' } },
      }
      const failure = { supabase: admin, trace_id: `score-${org.id}-${ref}`, organization_id: org.id, model: MODEL, operation: 'score_axia_monthly' }
      const resp = await fetchAiChat(body, { apiKey }).catch((e) => {
        logAiFailure({ ...failure, error: String(e) })
        throw e
      })
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok) {
        logAiFailure({ ...failure, status: resp.status, error: JSON.stringify(data).slice(0, 200) })
        throw new Error(`gateway ${resp.status}: ${JSON.stringify(data).slice(0, 300)}`)
      }

      meterAiCost({
        stage: 'score_axia_monthly',
        model: MODEL,
        data,
        organization_id: org.id,
        supabase: admin,
        trace_id: `score-${org.id}-${ref}`,
        operation: 'score_axia_monthly',
      })

      const call = data?.choices?.[0]?.message?.tool_calls?.[0]
      const args = call?.function?.arguments ? JSON.parse(call.function.arguments) : null
      if (!args?.narrative) throw new Error('contrato vazio')

      dims = applyAiAdjustments(baseDims, args.dimension_adjustments)
      narrative = String(args.narrative).trim()
      weakPoint = args.weak_point ? String(args.weak_point).trim() : null
      highlight = args.highlight ? String(args.highlight).trim() : null
      actions = Array.isArray(args.actions) ? args.actions.slice(0, 3) : []
    } catch (err) {
      console.error('[score_axia] IA falhou', org.id, String(err))
      aiStatus = 'fallback'
    }
  }

  const finalScore = computeScore(dims)
  if (aiStatus !== 'ok') {
    const weakest = [...dims].sort((a, b) => a.score - b.score)[0]
    const strongest = [...dims].sort((a, b) => b.score - a.score)[0]
    narrative = aiStatus === 'sem_unidades'
      ? `Leitura de ${monthLabel(ref)} fechada com ${finalScore}/1000 (${scoreLabel(finalScore)}). Os números estão todos aqui; a análise escrita ficou de fora porque as unidades do plano acabaram no mês.`
      : aiStatus === 'gratuito'
        ? `Leitura de ${monthLabel(ref)} fechada com ${finalScore}/1000 (${scoreLabel(finalScore)}). No plano Pessoal eu te conto, com calma, o que puxou esse número e onde dá pra ganhar folga.`
      : aiStatus === 'sem_consentimento'
        ? `Leitura de ${monthLabel(ref)} fechada com ${finalScore}/1000 (${scoreLabel(finalScore)}). Os números estão todos aqui; a análise escrita depende da sua autorização de uso de IA em Configurações → Acesso e segurança.`
        : `Leitura de ${monthLabel(ref)} fechada com ${finalScore}/1000 (${scoreLabel(finalScore)}). Números conferidos; a análise em texto volta na próxima leitura.`
    weakPoint = weakest ? `${weakest.label} — ${weakest.description}` : null
    highlight = strongest ? `${strongest.label} — ${strongest.description}` : null
  }

  const { error: upsertError } = await admin.from('score_axia_monthly').upsert({
    organization_id: org.id,
    reference_month: ref,
    score: finalScore,
    prev_score: prevScore,
    dimensions: dims,
    facts,
    narrative,
    weak_point: weakPoint,
    highlight,
    actions,
    ai_status: aiStatus,
    ai_model: aiStatus === 'ok' ? MODEL : null,
    trace_id: `score-${org.id}-${ref}`,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'organization_id,reference_month' })
  if (upsertError) throw new Error(`upsert: ${upsertError.message}`)

  return { organization_id: org.id, reference_month: ref, score: finalScore, ai_status: aiStatus }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  // Rotina interna é interna: cron (chave de serviço), segredo de cron ou
  // administrador do sistema. Mesmo portão das demais rotinas agendadas.
  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied


  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  try {
    const payload = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    const ref: string = payload?.reference_month || previousMonthBRT()
    const singleOrg: string | undefined = payload?.organization_id

    const { data: orgs, error } = await admin
      .from('organizations')
      .select('id, name, plan_status, trial_expires_at, stripe_subscription_id, stripe_current_period_end, payment_provider, referral_bonus_until')
    if (error) throw new Error(error.message)

    const now = new Date()
    const alvo = (orgs ?? []).filter((o: any) => {
      if (singleOrg) return o.id === singleOrg
      const state = resolveAccessState(o as any, now)
      return state === 'active' || state === 'trial' || state === 'lifetime' || state === 'grace'
    })

    const results: unknown[] = []
    let skipped = 0

    for (const org of alvo) {
      try {
        // Guard de necessidade: não refaz leitura já gravada e não gera
        // leitura de mês sem nenhum movimento.
        if (!singleOrg) {
          const { data: existing } = await admin
            .from('score_axia_monthly')
            .select('id')
            .eq('organization_id', org.id)
            .eq('reference_month', ref)
            .maybeSingle()
          if (existing) { skipped++; continue }
        }

        const { data: facts } = await admin.rpc('build_score_facts', { p_org: org.id, p_month: ref })
        const movimento = Number(facts?.lancamentosNoMes ?? 0) > 0
          || Number(facts?.receitas ?? 0) > 0
          || Number(facts?.despesas ?? 0) > 0
        if (!movimento) { skipped++; continue }

        results.push(await readMonth(admin, org as any, ref))
      } catch (err) {
        console.error('[score_axia] org falhou', org.id, String(err))
        results.push({ organization_id: org.id, error: String(err) })
      }
    }

    return json({ ok: true, reference_month: ref, processed: results.length, skipped, results })
  } catch (err) {
    console.error('[score_axia] fatal', String(err))
    return json({ ok: false, error: String(err) })
  }
})
