/**
 * Fronteira Zod contra vazamento estrutural da IA em campos de texto natural
 * (`description`, `observation`).
 *
 * Contexto do bug (2026-07-01, trace d7d550e2-…):
 *   O Gemini emitiu o tool-call `classify_unified` com
 *     "description": "Mercado\n</code>,type:"
 *   O schema aceitava porque `z.string().min(1)` não valida conteúdo. O lixo
 *   foi gravado em `contas_pagar.descricao` e renderizado no recibo do WhatsApp.
 *
 * Escopo desta correção:
 *   • Fecha o furo APENAS no ponto único onde a IA entrega os dados (Zod).
 *   • Vale por construção pra Expense, Income, Batch item e edição.
 *   • Não toca em render, sanitizer semântico, prompt principal, persistência.
 *
 * Filosofia:
 *   • Detecta assinaturas de vazamento estrutural (tags/schema/JSON/control),
 *     nunca conteúdo natural.
 *   • Preserva & * / - acentos aspas simples, tokens tipo IG*CF1693328935,
 *     "Ração p/ Nina", "Uber (aeroporto)", "S&P Market".
 *   • Nunca faz split por linha — descrição multi-linha legítima segue intacta.
 *   • `observation` passa pelo mesmo helper (paridade), mas cada campo é
 *     independente no schema — nada é misturado entre eles.
 *
 * Comportamento em runtime:
 *   1. Se não tem assinatura técnica → passa direto (fast-path).
 *   2. Se tem, tenta remover só os fragmentos técnicos.
 *   3. Se o que sobra é vazio, curtíssimo (<2), ou ainda contém assinatura →
 *      dispara issue custom `description_ai_leak`. O pipeline de intent trata
 *      como `zod_invalid` e cai no retry já existente.
 *
 * Kill-switch: `AXIA_DESCRIPTION_AI_LEAK_GUARD=0` desabilita (mantém string cru).
 */

import { z } from 'npm:zod@3.25.76'

// ─── Detectores de assinatura técnica ────────────────────────────────────────
// Cada regex captura uma classe distinta pra facilitar telemetria (`pattern_hit`).

const CONTROL_CHARS_RX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]|<ctrl\d+>/g

// Tags XML/HTML abertas ou fechadas (`<code>`, `</code>`, `</tool>`, `<function ...>`)
// Restringimos a nomes começados com letra pra não capturar `<50` etc.
const XML_TAG_RX = /<\/?[a-zA-Z][a-zA-Z0-9_-]{0,40}(?:\s+[^<>]{0,120})?\/?>/g

// Blocos de código markdown: ```json ... ``` ou ```lang\n...\n```
const CODE_FENCE_RX = /```[a-zA-Z]*\n?[\s\S]*?```/g

// Fragmentos JSON de schema: chave entre aspas seguida de dois pontos
// Ex: "type":"expense" | ,"type": | \"description\":
const JSON_KEY_RX = /,?\s*\\?"(?:type|description|category|subcategory|amount|card|date|installments|observation|confidence|action|field_id|new_value)\\?"\s*:\s*\\?"?[^,}\n]{0,80}\\?"?/g

// Marcadores de esquema órfãos: `type:`, `type:*`, `,type:` fora de contexto natural
// (dois pontos logo depois da palavra sem espaço plausível de texto humano)
const SCHEMA_MARKER_RX = /(?:^|[\s,*])(?:type|description|category|subcategory|amount|card|action|field_id)\s*:\s*[*"']?[a-zA-Z_]{0,20}[*"']?/g

// Chaves/colchetes de objeto/array soltos no final ou em linha isolada
const STRAY_BRACES_RX = /(?:^|\n)\s*[{}[\]]+\s*(?=\n|$)/g

interface LeakDetection {
  hit: boolean
  patterns: string[]
}

function detectLeak(s: string): LeakDetection {
  const patterns: string[] = []
  if (CONTROL_CHARS_RX.test(s)) patterns.push('control_chars')
  if (XML_TAG_RX.test(s)) patterns.push('xml_tag')
  if (CODE_FENCE_RX.test(s)) patterns.push('code_fence')
  if (JSON_KEY_RX.test(s)) patterns.push('json_key')
  if (SCHEMA_MARKER_RX.test(s)) patterns.push('schema_marker')
  if (STRAY_BRACES_RX.test(s)) patterns.push('stray_braces')
  // Reset lastIndex nos globals pra que detecções seguintes não pulem chars.
  CONTROL_CHARS_RX.lastIndex = 0
  XML_TAG_RX.lastIndex = 0
  CODE_FENCE_RX.lastIndex = 0
  JSON_KEY_RX.lastIndex = 0
  SCHEMA_MARKER_RX.lastIndex = 0
  STRAY_BRACES_RX.lastIndex = 0
  return { hit: patterns.length > 0, patterns }
}

function stripLeak(s: string): string {
  return s
    .replace(CODE_FENCE_RX, ' ')
    .replace(XML_TAG_RX, ' ')
    .replace(JSON_KEY_RX, ' ')
    .replace(SCHEMA_MARKER_RX, ' ')
    .replace(STRAY_BRACES_RX, ' ')
    .replace(CONTROL_CHARS_RX, ' ')
    // Colapsa espaços/newlines gerados pela remoção.
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n').map((l) => l.trim()).filter((l) => l.length > 0).join('\n')
    .trim()
}

// Higienização de flags: o guard anti-vazamento é comportamento fixo (nunca
// foi desligado em produção). Sem alavanca = sem risco de desligar sem querer.
function envDisabled(): boolean {
  return false
}

export interface SafeDescriptionOptions {
  /** `min` mínimo de caracteres úteis após limpeza. Default 1. */
  min?: number
  /** `max` opcional (bate com `.max()` do schema anterior). */
  max?: number
  /** Nome do campo pra telemetria (`description` | `observation`). */
  field?: string
}

/**
 * Cria um schema Zod `string` com barreira anti-vazamento técnico.
 *
 * Uso:
 *   description: makeSafeDescriptionSchema({ min: 1, field: 'description' })
 *   observation: makeSafeDescriptionSchema({ min: 1, max: 140, field: 'observation' }).optional()
 */
export function makeSafeDescriptionSchema(opts: SafeDescriptionOptions = {}) {
  const min = opts.min ?? 1
  const max = opts.max
  const field = opts.field ?? 'description'

  let base = z.string()
  if (max != null) base = base.max(max)

  return base.transform((raw, ctx) => {
    const input = (raw ?? '').toString()

    if (envDisabled()) {
      // Kill-switch: valida só o `min` original, retorna cru.
      if (input.trim().length < min) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_small,
          minimum: min,
          type: 'string',
          inclusive: true,
          message: `String must contain at least ${min} character(s)`,
        })
        return z.NEVER
      }
      return input
    }

    const detection = detectLeak(input)
    if (!detection.hit) {
      // Fast-path: nada suspeito, valida só o `min`.
      if (input.trim().length < min) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_small,
          minimum: min,
          type: 'string',
          inclusive: true,
          message: `String must contain at least ${min} character(s)`,
        })
        return z.NEVER
      }
      return input
    }

    const cleaned = stripLeak(input)
    const stillLeaking = detectLeak(cleaned).hit
    // Resíduo estrutural: sobrou só pontuação/chaves/aspas (ex.: `{"type":"x"}`
    // vira `{ }`). Sem letra ou dígito não existe descrição humana — rejeita.
    const meaningful = cleaned.replace(/[^\p{L}\p{N}]/gu, '')

    if (cleaned.length < Math.max(min, 2) || meaningful.length < Math.max(min, 2) || stillLeaking) {
      // Não foi possível recuperar — força retry via zod_invalid.
      try {
        console.warn('[description_ai_leak_rejected]', JSON.stringify({
          field,
          patterns: detection.patterns,
          before_preview: input.slice(0, 160),
          after_preview: cleaned.slice(0, 160),
          still_leaking: stillLeaking,
        }))
      } catch { /* noop */ }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        params: { reason: 'description_ai_leak', patterns: detection.patterns, field },
        message: `AI response leaked structural tokens into "${field}" (patterns: ${detection.patterns.join(',')})`,
      })
      return z.NEVER
    }

    try {
      console.info('[description_ai_leak_stripped]', JSON.stringify({
        field,
        patterns: detection.patterns,
        before_preview: input.slice(0, 160),
        after_preview: cleaned.slice(0, 160),
      }))
    } catch { /* noop */ }
    return cleaned
  })
}

/** Test-only exports. */
export const __test = {
  detectLeak,
  stripLeak,
  CONTROL_CHARS_RX,
  XML_TAG_RX,
  CODE_FENCE_RX,
  JSON_KEY_RX,
  SCHEMA_MARKER_RX,
  STRAY_BRACES_RX,
}
