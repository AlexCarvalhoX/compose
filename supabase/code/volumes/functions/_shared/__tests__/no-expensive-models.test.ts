/**
 * COST FLOOR — `gemini-2.5-flash` (full) é proibido.
 *
 * `flash-lite` é o piso obrigatório do sistema. O modelo full custa ~3x e
 * nunca foi aprovado como padrão. Preview de geração nova (flash-preview,
 * pro-preview) continua permitido — o que este guard trava é o downgrade
 * silencioso pro full caro.
 */
import { assert } from 'https://deno.land/std@0.224.0/assert/mod.ts'

const FUNCTIONS_DIR = new URL('../../', import.meta.url).pathname
// Só CALLSITE conta: `model: 'google/gemini-2.5-flash'` ou `gateway('...')`.
// Tabela de preço e comentário citando o modelo caro são legítimos.
const BANNED = /(?:model\s*:\s*|gateway\(\s*)['"`]google\/gemini-2\.5-flash(?!-lite)/

async function* walk(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue
      yield* walk(path)
    } else if (entry.name.endsWith('.ts')) {
      yield path
    }
  }
}

Deno.test('cost floor: nenhum callsite usa google/gemini-2.5-flash (full)', async () => {
  const offenders: string[] = []
  for await (const file of walk(FUNCTIONS_DIR)) {
    const src = await Deno.readTextFile(file)
    if (BANNED.test(src)) offenders.push(file.replace(FUNCTIONS_DIR, ''))
  }
  assert(
    offenders.length === 0,
    `Modelo caro detectado (use gemini-2.5-flash-lite): ${offenders.join(', ')}`,
  )
})
