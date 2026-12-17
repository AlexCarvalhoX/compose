/**
 * Fix 62 — Contextual recovery.
 *
 * Quando o pipeline cai num caminho de erro (`lean_unsupported`, `execute_failed`,
 * `no_active_menu`, `garbled`, `empty`), em vez de devolver a mesma copy fixa pra
 * todo mundo, pedimos pra Gemini gerar UMA resposta curta, calorosa e com 2
 * sugestões concretas que se encaixem no que o usuário tentou mandar.
 *
 * Regras inegociáveis:
 *  - 1 chamada só, gemini-2.5-flash-lite, reasoning none, max_output 220, timeout 3.5s.
 *  - Zero jargão técnico: "render", "fila", "motor", "intent", "pipeline", "modelo".
 *  - Coração apenas 🧡 (regra de marca).
 *  - Custo por porta única (`meterAiCost` + trace_id) — sem double-count.
 *  - Fallback estático determinístico se timeout/5xx/kill-switch.
 *
 * Kill-switch: `AXIA_CONTEXTUAL_RECOVERY=0`.
 */

import { meterAiCost } from '../aiCostMeter.ts'
import { fetchAiChat, getAiApiKey } from '../aiProvider.ts'
import { detectGlobalBudgetCap } from './globalBudgetCap.ts'

export type RecoveryKind =
  | 'lean_unsupported'
  | 'execute_failed'
  | 'no_active_menu'
  | 'garbled'
  | 'empty'
  | 'media_no_text'
  | 'server'
  // Camada 4 (Fix áudio Shopee 15/07): primary + retry falharam por
  // tool_call estruturalmente inválido (colapso / description ausente).
  // Mensagem honesta com transcript literal. Sem sugestão fake de comando.
  | 'ai_repair_failed'

const MODEL = 'google/gemini-2.5-flash-lite'
const TIMEOUT_MS = 3500
const MAX_OUTPUT = 220

const KIND_BRIEF: Record<RecoveryKind, string> = {
  lean_unsupported: 'não consegui processar essa mensagem específica agora',
  execute_failed: 'tentei executar a ação mas deu erro do meu lado',
  no_active_menu: 'recebi um número solto mas não tenho contexto aberto pra ele',
  garbled: 'a mensagem chegou meio truncada/embaralhada',
  empty: 'a mensagem chegou vazia',
  media_no_text: 'não consegui ler o conteúdo dessa mídia',
  server: 'tô com lentidão no servidor',
  ai_repair_failed: 'a IA devolveu resposta inválida duas vezes seguidas',
}

// Fallbacks estáticos NOVOS (sem "embolei", sem "render", sem "motor", sem "fila").
// Sempre 🧡, sempre com exemplo concreto.
const FALLBACK: Record<RecoveryKind, string> = {
  lean_unsupported:
    'Não consegui processar isso agora 🧡\n\nTenta numa frase só — por exemplo:\n• *uber 50 hoje débito*\n• *quanto gastei esse mês*',
  execute_failed:
    'Tropecei aqui ao executar 🧡\n\nMe manda de novo do jeito mais direto possível — exemplo:\n• *mercado 120 ontem crédito*\n• *recebi 3500 hoje*',
  no_active_menu:
    'Recebi só um número e não sei a qual pergunta ele responde 🧡\n\nMe diz com palavras o que você quer — tipo *ver saldo*, *gastos do mês*, ou *registrar 50 no uber*.',
  garbled:
    'Sua mensagem chegou meio truncada 🧡\n\nReescreve com outras palavras — exemplo: *uber 50 hoje débito* ou *mostra gastos da semana*.',
  empty:
    'Não chegou texto na mensagem 🧡\n\nMe manda em texto, áudio ou foto — por exemplo: *almoço 35 hoje débito*.',
  media_no_text:
    'Não consegui ler essa mídia 🧡\n\nSe puder, descreve em texto curto — tipo *farmácia 80 ontem crédito*.',
  server:
    'Tô com lentidão por aqui 🧡 Tenta de novo em alguns segundos — me manda do jeito mais direto, exemplo: *uber 50 hoje débito*.',
  // ai_repair_failed é sempre estático (nunca chama Gemini pra gerar).
  // Placeholder — o texto real com transcript vem em buildAiRepairFailedMessage().
  ai_repair_failed:
    'Não consegui processar isso agora 🧡\n\nPode reenviar em alguns segundos?',
}

/**
 * Camada 4 — mensagem honesta quando 2 chamadas IA falharam estruturalmente.
 *
 * NÃO chama Gemini (a IA acabou de falhar 2x — pedir pra ela gerar copy é teatro).
 * NÃO sugere "tente registrar como X" (isso vira invenção fake).
 * Mostra o transcript/texto LITERAL que chegou, e pede reenvio.
 *
 * Preserva IA-first absoluto: não sintetiza expense, não usa regex financeira.
 */
export function buildAiRepairFailedMessage(args: {
  originalText?: string | null
  firstName?: string | null
  mediaKind?: 'text' | 'audio' | 'image' | null
}): string {
  const name = args.firstName ? args.firstName.trim().split(/\s+/)[0] : null
  const raw = (args.originalText ?? '').trim().slice(0, 200)
  const prefix = name ? `${name}, ` : ''
  const sourceLabel = args.mediaKind === 'audio'
    ? 'Transcrição do áudio'
    : args.mediaKind === 'image'
      ? 'Texto lido da imagem'
      : 'Sua mensagem'
  if (!raw) {
    return `${prefix}não consegui processar isso agora 🧡\n\nPode reenviar em alguns segundos?`
  }
  return `${prefix}não consegui processar isso agora 🧡\n\n${sourceLabel}: _"${raw}"_\n\nPode reenviar em alguns segundos? Se preferir, mande em texto no formato *descrição valor* (ex: *shopee 109 hoje débito*).`
}


export type ContextualRecoveryInput = {
  kind: RecoveryKind
  originalText?: string | null
  hasMedia?: boolean
  lastTopic?: string | null
  firstName?: string | null
  trace_id?: string | null
  organization_id?: string | null
  phone?: string | null
}

// Higienização de flags: recuperação contextual é comportamento fixo.
function isKillSwitched(): boolean {
  return false
}

function clean(text: string, name: string | null): string {
  let out = (text || '').trim()
  // Substitui qualquer coração não-laranja por 🧡.
  out = out.replace(/[\u{1F49A}\u{1F499}\u{1F49C}\u{1F49B}\u{2764}\u{FE0F}\u{1F5A4}\u{1F90D}\u{1F90E}]+/gu, '🧡')
  // Remove emojis explicitamente banidos de saudação.
  out = out.replace(/[\u{1F44B}\u{1F60A}\u{1F64C}]+/gu, '').trim()
  // Bloqueia leak técnico — se aparecer, devolve vazio pra cair no fallback.
  if (/\b(render|pipeline|intent|motor|fila|gateway|stage|payload|modelo de ia)\b/i.test(out)) {
    return ''
  }
  // REGRA DE PRODUTO INVIOLÁVEL: WhatsApp NUNCA sugere mudança de status de
  // pagamento. Se o Gemini insistir em "pagar agora", "marcar como pago",
  // "quitar", "estornar", "receber agora", devolvemos vazio pra cair no
  // fallback estático (que só tem exemplos de registro/consulta).
  if (/\b(pagar agora|quero pagar|quitar|estornar|liquidar|dar baixa|cancelar pagamento|receber agora)\b|\bmarcar\s+(?:todas?\s+|todos?\s+|as\s+|os\s+)?(?:faturas?|contas?|lan[çc]amentos?|transa[çc][õo]es?)?\s*(?:como\s+)?(?:pago|paga|pagas|pagos|recebido|recebida|recebidos|recebidas)\b/i.test(out)) {
    console.warn('[contextual_recovery_blocked_payment_verb]', JSON.stringify({
      preview: out.slice(0, 120),
    }))
    return ''
  }
  // Limita tamanho.
  if (out.length > 480) out = out.slice(0, 480).trim()
  // Garante prefixo com nome quando aplicável.
  if (name && !out.toLowerCase().includes(name.toLowerCase())) {
    out = `${name}, ${out.charAt(0).toLowerCase()}${out.slice(1)}`
  }
  return out
}

function buildPrompt(args: ContextualRecoveryInput): string {
  const name = args.firstName ? args.firstName.trim().split(/\s+/)[0] : null
  const brief = KIND_BRIEF[args.kind] ?? KIND_BRIEF.execute_failed
  const original = (args.originalText || '').trim().slice(0, 280)
  const last = (args.lastTopic || '').trim().slice(0, 60)

  return [
    'Você é a Axia, assistente financeira no WhatsApp. Tom: próximo, caloroso, direto.',
    'O usuário enviou algo e o sistema falhou em processar. Escreva UMA resposta curta que:',
    '  1. Reconhece em UMA frase, com leveza, que algo não rolou (sem se desculpar demais).',
    '  2. Propõe DUAS alternativas concretas e plausíveis com base na mensagem original.',
    '     As alternativas devem ser exemplos prontos que o usuário pode copiar — formatados',
    '     em itálico WhatsApp com asterisco simples (*assim*) — não perguntas abertas.',
    '  3. Termina natural, sem CTA mecânica.',
    '',
    'REGRAS DURAS:',
    '- Máximo 4 linhas, máximo 320 caracteres.',
    '- PROIBIDO: "render", "fila", "motor", "intent", "pipeline", "modelo", "gateway", "embolei", "tropeço aqui", "tropecei aqui" (clichê).',
    '- PROIBIDO emoji de coração de outra cor que não 🧡. Use no máximo 1 emoji (🧡 ou nenhum).',
    '- PROIBIDO saudação ("Oi", "Olá", "E aí", "Ih", "Opa", "Hmm", "Eita").',
    '- PROIBIDO menu numerado (1️⃣ 2️⃣ 3️⃣). É texto corrido com bullets `•`.',
    '- PROIBIDO ABSOLUTO sugerir qualquer ação que mude STATUS FINANCEIRO: "pagar", "pago", "marcar como pago/recebido", "quitar", "estornar", "cancelar pagamento", "receber agora", "dar baixa", "liquidar". Marcação de status é EXCLUSIVA do app web (app-axia.com.br/transacoes). Alternativas devem ser de REGISTRO (ex.: *uber 50 hoje débito*), CONSULTA (*quanto gastei esse mês*, *minhas faturas*) ou NAVEGAÇÃO ao app — NUNCA mudar status.',
    '- Use o nome do usuário no máximo UMA vez, e só se houver.',
    '',
    `NOME DO USUÁRIO: ${name ?? '(sem nome — não use)'}`,
    `TIPO DE FALHA: ${brief}`,
    `MENSAGEM ORIGINAL: ${original ? `"${original}"` : '(sem texto — provavelmente mídia)'}`,
    args.hasMedia ? 'CONTEXTO: veio áudio ou imagem.' : '',
    last ? `ÚLTIMO TÓPICO ATIVO: ${last}` : '',
    '',
    'Responda APENAS com o texto final pro usuário — sem aspas, sem prefixo, sem JSON.',
  ].filter(Boolean).join('\n')
}

async function callGemini(prompt: string, traceId?: string | null, orgId?: string | null, phone?: string | null): Promise<string | null> {
  const apiKey = getAiApiKey()
  if (!apiKey) return null

  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const resp = await fetchAiChat({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: MAX_OUTPUT,
      reasoning: { effort: 'none' },
    }, { apiKey, signal: ctl.signal })
    if (!resp.ok) {
      console.warn('[contextual_recovery_fallback]', JSON.stringify({ reason: `http_${resp.status}` }))
      return null
    }
    const data = await resp.json()
    meterAiCost({
      stage: 'wa_contextual_recovery',
      operation: 'contextual_recovery',
      model: MODEL,
      data,
      organization_id: orgId ?? null,
      phone: phone ?? null,
      trace_id: traceId ?? null,
    })
    const text = data?.choices?.[0]?.message?.content as string | undefined
    return (text ?? '').trim() || null
  } catch (e) {
    const reason = (e as Error).name === 'AbortError' ? 'timeout' : 'exception'
    console.warn('[contextual_recovery_fallback]', JSON.stringify({ reason, msg: (e as Error).message }))
    return null
  } finally {
    clearTimeout(t)
  }
}

export async function buildContextualRecovery(input: ContextualRecoveryInput): Promise<string> {
  // Camada 4 — IA falhou 2x estruturalmente. NUNCA chama Gemini pra gerar copy
  // (a IA acabou de falhar; pedir pra ela sugerir alternativas é teatro e vira
  // "tente registrar como Shopee 109 hoje débito", que é uma sugestão fake).
  // Devolve mensagem honesta com o transcript literal.
  if (input.kind === 'ai_repair_failed') {
    console.info('[contextual_recovery_ai_repair_failed]', JSON.stringify({
      trace_id: input.trace_id ?? null,
      has_text: !!(input.originalText ?? '').trim(),
      has_media: !!input.hasMedia,
    }))
    return buildAiRepairFailedMessage({
      originalText: input.originalText,
      firstName: input.firstName,
      mediaKind: input.hasMedia ? 'audio' : 'text',
    })
  }

  const originalText = (input.originalText || '').trim()
  if (originalText) {
    if (/\b(cancela(?:r)?|apaga(?:r)?|remove(?:r)?|tira(?:r)?|exclui(?:r)?|deleta(?:r)?)\b/i.test(originalText)) {
      return [
        'Entendi que você quer cancelar lançamento(s) 🧡',
        '',
        'Se for recente, me diga exatamente o alvo: *cancela o último*, *cancela 1 e 3* ou *cancela todos*.',
        'Se for antigo, ajuste com segurança em *app-axia.com.br/transacoes*.',
      ].join('\n')
    }
    const cap = detectGlobalBudgetCap(originalText)
    if (cap.matched) {
      console.info('[contextual_recovery_budget_redirect]', JSON.stringify({
        kind: input.kind,
        signals: cap.signals,
        preview: originalText.slice(0, 120),
      }))
      return [
        'Orçamento (geral ou por categoria) eu cuido lá no app — monto certinho pra você em segundos e já ativo os avisos. 🧡',
        '',
        '👉 *app-axia.com.br/orcamentos*',
      ].join('\n')
    }
  }


  const fallback = FALLBACK[input.kind] ?? FALLBACK.execute_failed

  if (isKillSwitched()) {
    console.info('[contextual_recovery_fallback]', JSON.stringify({ kind: input.kind, reason: 'kill_switch' }))
    return fallback
  }

  const started = Date.now()
  const raw = await callGemini(buildPrompt(input), input.trace_id, input.organization_id, input.phone)
  if (!raw) return fallback

  const name = input.firstName ? input.firstName.trim().split(/\s+/)[0] : null
  const cleaned = clean(raw, name)
  if (!cleaned || cleaned.length < 20) {
    console.warn('[contextual_recovery_fallback]', JSON.stringify({ kind: input.kind, reason: 'cleaned_empty' }))
    return fallback
  }

  console.info('[contextual_recovery_ok]', JSON.stringify({
    kind: input.kind,
    latency_ms: Date.now() - started,
    length: cleaned.length,
  }))
  return cleaned
}
