/**
 * Renderiza o CAPABILITY_MAP como bloco Markdown compacto pro prompt do Gemini.
 *
 * Formato otimizado pra token-efficiency: agrupa por família, usa abreviações
 * estáveis, evita repetição. Total ~3-5KB pra 35 capacidades.
 *
 * O bloco vai dentro de <MAPA_DE_CAPACIDADES>...</MAPA_DE_CAPACIDADES> no
 * INTENT_SYSTEM_PROMPT, e é a fonte ÚNICA do que o Gemini sabe devolver.
 */

import {
  CAPABILITY_MAP,
  CAPABILITY_VERSION,
  capabilitySurface,
  type Capability,
  type CapabilityCategory,
} from './capabilityMap.ts'

const CATEGORY_LABEL: Record<CapabilityCategory, string> = {
  finance: 'FINANCE — registro',
  edit: 'EDIT — alteração',
  cancel: 'CANCEL — cancelamento',
  query: 'QUERY — consulta',
  goal: 'GOAL — sonhos/metas',
  budget: 'BUDGET — orçamentos',
  social: 'SOCIAL — personalidade',
  escalation: 'ESCALATION — saída pro app',
  resolution: 'RESOLUTION — resposta a pergunta pendente',
  preferences: 'PREFERENCES — preferências do usuário',
  media: 'MEDIA — áudio, imagem e PDF',
  app_only: 'APP_ONLY — só no app (acolher + direcionar)',
}

const CATEGORY_ORDER: CapabilityCategory[] = [
  'finance', 'edit', 'cancel', 'query', 'goal', 'budget', 'media', 'social', 'resolution', 'escalation', 'preferences', 'app_only',
]

function renderIntentSelector(c: Capability): string {
  if (!c.intent_type) return `surface=${capabilitySurface(c)} (não executável por WhatsApp)`
  const parts: string[] = [`type=${c.intent_type}`]
  if (c.intent_action) parts.push(`action=${c.intent_action}`)
  if (c.intent_subtype) parts.push(`subtype=${c.intent_subtype}`)
  if (c.intent_topic) parts.push(`topic=${c.intent_topic}`)
  return parts.join(' ')
}

function renderCapability(c: Capability): string {
  const lines: string[] = []
  lines.push(`[${c.id}] ${renderIntentSelector(c)}`)
  // Trigger examples — limita a 3 pra economizar tokens
  const ex = c.trigger_examples.slice(0, 3).map((e) => `"${e}"`).join(' · ')
  lines.push(`  Dispara: ${ex}`)
  // Payload
  const req = c.required_payload.length ? c.required_payload.join(', ') : '—'
  const opt = c.optional_payload.length ? ` · Opc: ${c.optional_payload.join(', ')}` : ''
  lines.push(`  Obrig: ${req}${opt}`)
  // Regras (todas — são o coração do contrato)
  for (const rule of c.behavior_rules) {
    lines.push(`  • ${rule}`)
  }
  // Fix 34 — Frases sugeridas pelo bot (auto-anchor pro NLP do Gemini).
  // Toda variação semântica que casa com esse padrão deve cair no MESMO intent.
  if (c.suggested_phrases && c.suggested_phrases.length) {
    const phrases = c.suggested_phrases.map((p) => `"${p}"`).join(' · ')
    lines.push(`  💬 Frases sugeridas pelo bot: ${phrases}`)
  }
  // Fix 34 — Estratégia de baixa confiança (consumida pelo lowConfidenceResolver).
  if (c.low_confidence_strategy) {
    const labels: Record<string, string> = {
      clarify_first: 'clarify_first (SEMPRE pergunta antes — destrutivo)',
      try_with_undo: 'try_with_undo (executa + oferece desfazer)',
      ask_micro: 'ask_micro (micro-pergunta única)',
    }
    lines.push(`  ⚠️ Baixa confiança → ${labels[c.low_confidence_strategy] ?? c.low_confidence_strategy}`)
  }
  // Escalonamento se houver
  if (c.escalation_rule) {
    lines.push(`  ⤴ Escala: ${c.escalation_rule}`)
  }
  if (c.app_url) lines.push(`  🔗 Link do app: ${c.app_url}`)
  if (c.whatsapp_shortcut) lines.push(`  ⚡ Atalho por WhatsApp: ${c.whatsapp_shortcut}`)
  return lines.join('\n')
}

/**
 * Renderiza o mapa completo agrupado por categoria, dentro de uma tag
 * <MAPA_DE_CAPACIDADES> que o INTENT_SYSTEM_PROMPT injeta.
 */
export function renderCapabilityMapBlock(): string {
  const sections: string[] = []
  sections.push(`<MAPA_DE_CAPACIDADES versao="${CAPABILITY_VERSION}">`)
  sections.push(
    'Este é o catálogo COMPLETO do que o sistema sabe executar. Cada [id] abaixo é uma capacidade real, com seu seletor de intent, gatilhos e regras. Use SEMPRE este mapa pra decidir o que devolver no tool call. Se a mensagem do usuário não casar com nenhuma capacidade, devolva `clarification` com `awaiting_field` claro — NÃO invente intents fora do mapa.',
  )
  sections.push(
    'INSTRUÇÃO NLP (Fix 34): As "💬 Frases sugeridas pelo bot" são ANCHORS — variações semânticas naturais do usuário ("me mostra os gastos de mercado" vs anchor "liste as compras de {categoria}") DEVEM cair no MESMO intent via generalização linguística. Não exija frase literal. Quando sua confiança for < 0.6, consulte o campo "⚠️ Baixa confiança" da capacidade pra decidir entre clarify_first (sempre perguntar), try_with_undo (executar + desfazer) ou ask_micro (micro-pergunta única).',
  )
  for (const cat of CATEGORY_ORDER) {
    const items = CAPABILITY_MAP.filter((c) => c.category === cat)
    if (!items.length) continue
    sections.push('')
    sections.push(`═══ ${CATEGORY_LABEL[cat]} (${items.length}) ═══`)
    for (const c of items) {
      sections.push(renderCapability(c))
    }
  }
  sections.push('</MAPA_DE_CAPACIDADES>')
  return sections.join('\n')
}

/** Tamanho aproximado do bloco renderizado (debug/observability). */
export function capabilityMapBlockSize(): { chars: number; approx_tokens: number } {
  const block = renderCapabilityMapBlock()
  return { chars: block.length, approx_tokens: Math.ceil(block.length / 4) }
}

// ────────────────────────────────────────────────────────────────────────────
// <ALCANCE_DA_AXIA> — bloco enxuto derivado do MESMO mapa.
//
// Sem enum de motivo de redirecionamento: a essência (o que eu faço aqui, o
// que é no app, qual link, qual atalho) vai pro prompt e o modelo escreve com
// naturalidade. O renderer só garante a anatomia (reconhece → explica → link).
// ────────────────────────────────────────────────────────────────────────────

/** Todos os links canônicos que a Axia pode citar — usado por guard/teste. */
export function knownAppUrls(): string[] {
  const urls = new Set<string>()
  for (const c of CAPABILITY_MAP) if (c.app_url) urls.add(c.app_url)
  return [...urls]
}

export function renderAxiaScopeBlock(): string {
  const here: string[] = []
  const app: string[] = []

  for (const c of CAPABILITY_MAP) {
    const surface = capabilitySurface(c)
    if (surface === 'whatsapp') continue
    const label = c.trigger_examples[0] ?? c.id
    if (surface === 'both') {
      here.push(
        `• ${label} → ${c.whatsapp_shortcut ?? 'funciona por aqui'}; ajustar/ativar é em ${c.app_url}`,
      )
    } else {
      const shortcut = c.whatsapp_shortcut ? ` (atalho por aqui: ${c.whatsapp_shortcut})` : ''
      app.push(`• ${label} → ${c.app_url}${shortcut}`)
    }
  }

  return [
    '<ALCANCE_DA_AXIA>',
    'Você registra, edita, cancela e consulta finanças por aqui — inclusive por áudio, foto de cupom e PDF de fatura.',
    '',
    'HÍBRIDO (acontece aqui, mas se configura no app):',
    ...here,
    '',
    'SÓ NO APP (você NÃO executa — acolhe e direciona):',
    ...app,
    '',
    'ANATOMIA OBRIGATÓRIA quando o pedido é "só no app" (ação=conversar):',
    '1) Reconheça o pedido com as palavras do usuário (nunca "não consigo" seco).',
    '2) Diga em uma frase por que é no app e, se existir, ofereça o atalho por aqui.',
    '3) Termine com o link exato desta lista, no formato: 👉 *<link>*',
    'Nunca invente link, tela, prazo ou preço. Nunca prometa fazer depois o que é do app.',
    '</ALCANCE_DA_AXIA>',
  ].join('\n')
}
