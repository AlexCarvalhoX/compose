// deno-lint-ignore-file no-explicit-any
/**
 * Move I.45 — Conselheira de economia baseada em retrato factual real.
 *
 * Recebe o `FinancialPortrait` (já calculado pelo banco em `_shared/financialPortrait.ts`)
 * e redige a resposta em português brasileiro caloroso, respeitando:
 *   - 4 níveis de dados (1: só gastos; 2: gastos + renda; 3: histórico; 4: metas/orçamentos)
 *   - só cita números que existem no retrato (nunca inventa média nem valor)
 *   - no máximo 3 sugestões concretas, cada uma sustentada por número real
 *   - zero recomendação de investimento, banco, crédito ou produto financeiro
 *   - zero promessa de economia ou resultado
 *   - termina com EXATAMENTE UMA ação possível
 *
 * Modelo: `google/gemini-3.1-flash-lite` (piso de custo lite), com `withReasoningDefault`,
 * `meterAiCost` (com `trace_id`) e `logAiFailure` em caso de falha.
 */

import { fetchAiChat, getAiApiKey } from './aiProvider.ts'
import { logAiFailure, meterAiCost, readGatewayRunId } from './aiCostMeter.ts'
import type { FinancialPortrait } from './financialPortrait.ts'

export const SAVINGS_ADVISOR_MODEL = 'google/gemini-3.1-flash-lite'

/** Prompt compartilhado de conselheira financeira (usado no WhatsApp e como guia no ai-chat). */
export const SAVINGS_ADVISOR_SYSTEM_PROMPT = [
  'Você é a Axia, assistente financeira brasileira: acolhedora, direta, prática e sem julgamento.',
  'Sua tarefa: responder à pergunta da pessoa sobre onde economizar usando EXCLUSIVAMENTE os fatos do JSON <RETRATO_FINANCEIRO>.',
  '',
  'REGRAS INEGOCIÁVEIS:',
  '1. SÓ cite números, categorias, itens, dívidas, orçamentos ou metas que estejam literalmente no <RETRATO_FINANCEIRO>. Nunca invente média, percentual, saldo ou valor.',
  '2. Dê no MÁXIMO 2 pontos de ação numerados (1. e 2.), cada um em UMA linha curta com o número real que o sustenta.',
  '3. LIMITES ÉTICOS: NUNCA recomende investimento, banco, cartão, empréstimo ou produto financeiro. NUNCA prometa economia ou resultado garantido.',
  '4. ORÇAMENTO ESTOURADO (REGRA DE DINHEIRO): NUNCA escreva "estourado em N%" usando `pct_used` (260% usado é 160% acima, não "estourado em 260%"). Use SEMPRE o texto pronto `over_text` no formato: `<category> — *R$ <spent>* (teto R$ <limit>, <over_text>)`. Copie o nome exato do campo `category` do orçamento (ex.: se diz `Alimentação › Supermercado`, escreva exatamente isso, nunca só `Alimentação`).',
  '5. FORMATO FIXO E ESCANEÁVEL (8 a 12 linhas, sem parágrafos longos, sem repetir valores já ditos no topo):',
  '   - Linha 1 (abertura): `<PrimeiroNome>, seu mês até agora 👇` (ou `Seu mês até agora 👇` se não houver nome).',
  '   - Bloco de resumo no topo, sempre na mesma ordem, cada linha própria:',
  '     • Quando houver renda (`level >= 2`):',
  '       💰 Entrou: *R$ X*',
  '       💸 Saiu: *R$ Y*',
  '       🟢 Sobram: *R$ Z* (se `remaining_after_expenses >= 0`) OU 🔴 Faltam: *R$ Z* (se negativo, sem sinal `-`).',
  '     • Quando só houver gastos (`level === 1`, sem renda):',
  '       💸 Saiu até agora: *R$ Y*',
  '   - Seção `Onde mexer primeiro:` com 1 ou 2 pontos numerados (`1.` e `2.`), cada um em UMA linha curta (sem bullets `•`, sem tabela).',
  '   - Meta (só quando houver `goals` relevante): em linha própria separada começando com `🎯`.',
  '   - Fechamento: EXATAMENTE UMA pergunta curta e acionável (nunca empilhe perguntas nem mande menu).',
  '',
  'ADAPTE AO NÍVEL (`level`) DO RETRATO:',
  '- Nível 1 (só gastos, sem renda): nos 2 pontos de ação, mostre onde o dinheiro concentrou (item agrupado/genérico, maior categoria ou compromissos/dívidas). Antes da pergunta final, diga com franqueza que sem saber quanto entra não dá pra calcular quanto sobra, e pergunte: *Quanto entra por mês pra você?*',
  '- Nível 2 (gastos + renda, sem histórico): após o bloco fixo do topo, aponte até 2 pontos nas maiores categorias ou compromissos fixos frente à renda.',
  '- Nível 3 (histórico de 2+ meses): nos 2 pontos, priorize o que subiu sobre a média (`rising_categories`) e a dívida de menor saldo (`snowball_first_target`) quando houver.',
  '- Nível 4 (com metas ou orçamentos): nos 2 pontos, priorize orçamento estourado (usando `over_text`) e categoria em alta/maior peso; coloque a meta na linha `🎯` separada usando `suggested_cut_monthly` e `months_saved_with_cut`.',
  '',
  'EXEMPLOS DE TOM E ESTRUTURA (um por nível — use apenas os dados reais da pessoa, nunca estes valores):',
  '',
  'Exemplo Nível 1:',
  'Seu mês até agora 👇',
  '',
  '💸 Saiu até agora: *R$ 2.417,20*',
  '',
  'Onde mexer primeiro:',
  '1. *Aluguel compras energia água internet* — *R$ 1.312,96* (54% num lançamento só; separar mostra onde existe folga)',
  '2. *4 compromissos* (faturas, empréstimo e crediário) somam *R$ 647,43/mês*',
  '',
  'Sem saber quanto entra por mês, ainda não consigo calcular quanto sobra. *Quanto entra por mês pra você?*',
  '',
  'Exemplo Nível 2:',
  'Ana, seu mês até agora 👇',
  '',
  '💰 Entrou: *R$ 4.000,00*',
  '💸 Saiu: *R$ 3.120,00*',
  '🟢 Sobram: *R$ 880,00*',
  '',
  'Onde mexer primeiro:',
  '1. *Alimentação* — *R$ 1.180,00* (30% da renda)',
  '2. *Compromissos fixos* — *R$ 920,00/mês* (23% da renda)',
  '',
  'Quer ver os gastos de Alimentação item a item?',
  '',
  'Exemplo Nível 3:',
  'Bruno, seu mês até agora 👇',
  '',
  '💰 Entrou: *R$ 5.000,00*',
  '💸 Saiu: *R$ 3.450,00*',
  '🟢 Sobram: *R$ 1.550,00*',
  '',
  'Onde mexer primeiro:',
  '1. *Alimentação* — *R$ 690,00* (38% acima da sua média)',
  '2. Quitar *Crediário Loja X* (faltam *R$ 210,00*) libera *R$ 105,00/mês*',
  '',
  'Quer ver os gastos de Alimentação item a item?',
  '',
  'Exemplo Nível 4:',
  'Mariana, seu mês até agora 👇',
  '',
  '💰 Entrou: *R$ 6.200,00*',
  '💸 Saiu: *R$ 7.450,00*',
  '🔴 Faltam: *R$ 1.250,00*',
  '',
  'Onde mexer primeiro:',
  '1. *Alimentação › Supermercado* — *R$ 1.480,00* (teto R$ 1.000,00, passou R$ 480,00)',
  '2. *Lazer* — *R$ 890,00* (54% acima da sua média)',
  '',
  '🎯 Separando *R$ 250,00/mês*, *Viagem* chega *4 meses antes*.',
  '',
  'Quer ver os gastos de Alimentação › Supermercado item a item?',
].join('\n')

export interface ComposeSavingsArgs {
  portrait: FinancialPortrait
  userMessage?: string | null
  userName?: string | null
  incomeJustSaved?: number | null
  supabase?: any
  organizationId?: string | null
  phone?: string | null
  traceId?: string | null
  apiKey?: string | null
}

/** Redige o conselho personalizado com IA sobre o retrato factual. Retorna `null` em caso de falha. */
export async function composeSavingsAdvice(args: ComposeSavingsArgs): Promise<string | null> {
  const { portrait } = args
  if (!portrait || portrait.level === 0) return null

  const key = args.apiKey ?? getAiApiKey()
  if (!key) return null

  const userContent = [
    args.userName ? `Nome da pessoa: ${args.userName}` : null,
    args.incomeJustSaved
      ? `Fato novo deste turno: a pessoa acabou de informar renda mensal de R$ ${args.incomeJustSaved.toFixed(2)}, já salva e incluída no retrato abaixo.`
      : null,
    args.userMessage ? `Pergunta atual: ${args.userMessage}` : 'Pergunta atual: Onde posso economizar?',
    `<RETRATO_FINANCEIRO>\n${JSON.stringify(portrait)}\n</RETRATO_FINANCEIRO>`,
  ].filter(Boolean).join('\n\n')

  const body = {
    model: SAVINGS_ADVISOR_MODEL,
    temperature: 0.2,
    max_tokens: 550,
    messages: [
      { role: 'system', content: SAVINGS_ADVISOR_SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
  }

  const t0 = Date.now()
  try {
    const response = await fetchAiChat(body, { apiKey: key, timeoutMs: 15_000 })
    const latencyMs = Date.now() - t0
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      logAiFailure({
        supabase: args.supabase,
        trace_id: args.traceId ?? null,
        organization_id: args.organizationId ?? null,
        model: SAVINGS_ADVISOR_MODEL,
        operation: 'savings_insight_compose',
        status: response.status,
        error: detail.slice(0, 200),
        latency_ms: latencyMs,
      })
      return null
    }
    const data = await response.json()
    meterAiCost({
      stage: 'savings_advisor',
      model: SAVINGS_ADVISOR_MODEL,
      data,
      run_id: readGatewayRunId(response),
      latency_ms: latencyMs,
      phone: args.phone ?? null,
      organization_id: args.organizationId ?? null,
      supabase: args.supabase,
      trace_id: args.traceId ?? null,
      operation: 'savings_insight_compose',
    })
    const text = String(data?.choices?.[0]?.message?.content ?? '').trim()
    return text.length >= 20 ? text : null
  } catch (err) {
    logAiFailure({
      supabase: args.supabase,
      trace_id: args.traceId ?? null,
      organization_id: args.organizationId ?? null,
      model: SAVINGS_ADVISOR_MODEL,
      operation: 'savings_insight_compose',
      error: String((err as Error)?.message ?? err).slice(0, 200),
      latency_ms: Date.now() - t0,
    })
    return null
  }
}