/**
 * Guard de contrato: todo body enviado ao Lovable AI Gateway em um modelo da
 * família `gemini-2.5-*-lite` PRECISA declarar raciocínio.
 *
 * Incidente 06–07/08/2026: o provedor passou a exigir `reasoning` nesse modelo
 * e todos os callsites que não mandavam o campo começaram a devolver
 * `400 thinking_budget is out of range`. Os turnos caíam no degrau de fallback
 * (`gemini-3-flash-preview`, ~7x mais caro por token).
 *
 * Aceito no body: `withReasoningDefault(...)` (ponto único em
 * `_shared/aiRequestBody.ts`) OU `reasoning` / `reasoning_effort` literal.
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { walk } from 'https://deno.land/std@0.224.0/fs/walk.ts'
import { withReasoningDefault, modelRequiresReasoning } from '../aiRequestBody.ts'
import { prepareAiChatBody } from '../aiProvider.ts'

const FUNCTIONS_DIR = new URL('../../', import.meta.url).pathname

/** Recorta o trecho de código do body a partir de `body: JSON.stringify(`. */
function bodySlices(src: string): string[] {
  const out: string[] = []
  const marker = 'body: JSON.stringify('
  let idx = src.indexOf(marker)
  while (idx !== -1) {
    let depth = 0
    let i = idx + marker.length - 1
    for (; i < src.length; i++) {
      const ch = src[i]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') {
        depth--
        if (depth === 0) break
      }
    }
    out.push(src.slice(idx, i + 1))
    idx = src.indexOf(marker, i + 1)
  }
  return out
}

Deno.test('todo body em gemini-2.5-*-lite declara reasoning', async () => {
  const offenders: string[] = []

  for await (const entry of walk(FUNCTIONS_DIR, { exts: ['.ts'], includeDirs: false })) {
    if (entry.path.includes('/__tests__/') || entry.path.endsWith('_test.ts')) continue
    const src = await Deno.readTextFile(entry.path)
    if (!src.includes('ai.gateway.lovable.dev') && !src.includes('generativelanguage.googleapis.com')) continue

    for (const slice of bodySlices(src)) {
      // Só interessa body que declara um modelo literal da família afetada.
      const literal = /model:\s*['"]([^'"]+)['"]/.exec(slice)?.[1]
      if (!literal || !modelRequiresReasoning(literal)) continue
      const declares = slice.includes('withReasoningDefault')
        || /\breasoning\s*:/.test(slice)
        || /\breasoning_effort\s*:/.test(slice)
      if (!declares) {
        offenders.push(`${entry.path.replace(FUNCTIONS_DIR, '')} → ${literal}`)
      }
    }
  }

  assertEquals(
    offenders,
    [],
    `Body em gemini-2.5-*-lite sem reasoning (o gateway devolve 400). ` +
      `Passe o body por withReasoningDefault() de _shared/aiRequestBody.ts:\n` +
      offenders.join('\n'),
  )
})

Deno.test('withReasoningDefault: injeta só onde precisa e é idempotente', () => {
  // Família afetada, sem reasoning → injeta.
  assertEquals(
    withReasoningDefault({ model: 'google/gemini-2.5-flash-lite', messages: [] }),
    { model: 'google/gemini-2.5-flash-lite', messages: [], reasoning: { effort: 'none' } },
  )

  // Já declara → passa intacto (turnResolver / longAudioSource não mudam).
  const already = { model: 'google/gemini-2.5-flash-lite', reasoning: { effort: 'low' } }
  assertEquals(withReasoningDefault(already), already)

  const snake = { model: 'google/gemini-2.5-flash-lite', reasoning_effort: 'none' }
  assertEquals(withReasoningDefault(snake), snake)

  // Modelos saudáveis → nada muda.
  for (const model of [
    'google/gemini-3-flash-preview',
    'google/gemini-3.1-flash-lite',
    'google/gemini-2.5-flash',
    'google/gemini-2.5-pro',
    'openai/gpt-5.4-nano',
  ]) {
    const body = { model, messages: [] }
    assertEquals(withReasoningDefault(body), body, `não deveria tocar em ${model}`)
  }
})

Deno.test('prepareAiChatBody: normaliza prefixo google/, injeta reasoning_effort e stream_options', () => {
  assertEquals(
    prepareAiChatBody({ model: 'google/gemini-2.5-flash-lite', messages: [] }),
    { model: 'gemini-2.5-flash-lite', messages: [], reasoning_effort: 'none' },
  )
  assertEquals(
    prepareAiChatBody({
      model: 'google/gemini-3-flash-preview',
      messages: [],
      reasoning: { effort: 'low' },
      stream: true,
    }),
    {
      model: 'gemini-3-flash-preview',
      messages: [],
      reasoning_effort: 'low',
      stream: true,
      stream_options: { include_usage: true },
    },
  )
})
