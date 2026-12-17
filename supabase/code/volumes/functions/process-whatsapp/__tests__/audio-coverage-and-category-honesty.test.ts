/**
 * Guards estruturais da onda "áudio longo + categorização honesta" (05/08/2026).
 *
 * Três invariantes caros de reintroduzir por acidente:
 *  1. cobertura de áudio nunca bloqueia commit nem gera retry;
 *  2. `retarget_category` nunca sobrescreve L1 presente no catálogo;
 *  3. áudio longo tem uma fonte canônica imutável e nunca relê a mídia.
 */
import { assert } from 'https://deno.land/std@0.224.0/assert/mod.ts'

const DIR = new URL('../', import.meta.url).pathname

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(`${DIR}${rel}`)
}

Deno.test('coverage_incomplete não bloqueia commit nem vira retry', async () => {
  const executor = await read('pipeline/turnExecutor.ts')
  assert(
    !/reason:\s*'coverage_incomplete'/.test(executor),
    'planIsSafeToExecute voltou a descartar lote por cobertura incompleta',
  )
  const pipeline = await read('unified-pipeline.ts')
  assert(
    !/safety\.reason\s*===\s*'coverage_incomplete'/.test(pipeline),
    'coverage_incomplete voltou pra lista de retryable (resposta duplicada + custo dobrado)',
  )
})

Deno.test('dúvida de categoria vira disputa declarada, nunca outra chamada de modelo', async () => {
  const resolver = await read('pipeline/turnResolver.ts')
  assert(
    !/refineEstimatedSubcategories|repairItemTitles/.test(resolver),
    'o resolver voltou a chamar módulo de conserto',
  )
  const prompt = (await read('prompts/turn-prompt.ts')) + (await read('prompts/turn-action-tools.ts'))
  assert(
    /classification_dispute/.test(prompt),
    'o contrato perdeu a saída legítima da dúvida (classification_dispute)',
  )
})

Deno.test('áudio longo usa uma fonte canônica e nunca relê a mídia', async () => {
  let hasCoverageModule = true
  try {
    await Deno.stat(`${DIR}pipeline/audioCoverage.ts`)
  } catch {
    hasCoverageModule = false
  }
  assert(
    !hasCoverageModule,
    'audioCoverage.ts voltou: STT de conferência + inventário + merge custavam 86% do turno e inflaram 39 itens em 52',
  )

  const resolver = await read('pipeline/turnResolver.ts')
  const source = await read('pipeline/longAudioSource.ts')
  assert(
    /loadOrCreateCanonicalAudioSource/.test(resolver),
    'turnResolver deixou de materializar a fonte canônica antes do mapa',
  )
  assert(
    /messageType:\s*'text'/.test(resolver) && /mediaDataUri:\s*null/.test(resolver),
    'o mapa financeiro voltou a receber a mídia original em vez do texto persistido',
  )
  assert(
    /source_state:\s*'transcribed'/.test(source) && /media_hash/.test(source),
    'a fonte precisa ser persistida por hash antes da extração financeira',
  )
  assert(
    !/splitAudioDataUri|AUDIO_SEGMENT_MAX_ATTEMPTS|audio_checkpoint/.test(resolver),
    'releitura segmentada/checkpoint legado voltou ao caminho de áudio longo',
  )
})

Deno.test('item carrega identidade posicional seq', async () => {
  const prompt = (await read('prompts/turn-prompt.ts')) + (await read('prompts/turn-action-tools.ts'))
  assert(
    /required:\s*\['seq',/.test(prompt),
    'seq deixou de ser obrigatório no item — sem ele a continuação não sabe onde parou',
  )
})

Deno.test('áudio longo tem orçamento fixo de uma leitura e um mapa', async () => {
  const resolver = await read('pipeline/turnResolver.ts')
  const source = await read('pipeline/longAudioSource.ts')
  assert(
    /canonicalAudioMapping\s*\?\s*0\s*:\s*TRUNCATION_RETRIES/.test(resolver),
    'o mapa canônico voltou a repetir a extração quando a saída é truncada',
  )
  assert(
    /canonical_mapping_money_incomplete/.test(resolver),
    'mapa longo incompleto voltou a permitir commit parcial de dinheiro',
  )
  assert(
    /source_state:\s*'transcribing'/.test(source) && /source_state:\s*'resolved'/.test(source),
    'o artefato perdeu o ciclo transcribing → transcribed → resolved',
  )
  assert(
    /TRANSCRIPT_VERSION/.test(source) && /artifactTurnId/.test(source),
    'cache da transcrição precisa ser versionado e reutilizável',
  )
})

Deno.test('entrega: até 10 inline, 11+ Magic Link', async () => {
  const pipeline = await read('unified-pipeline.ts')
  assert(
    /MAGIC_LINK_MIN_ITEMS\s*=\s*11/.test(pipeline),
    'o limiar do Magic Link saiu de 11 — lote grande volta a virar lista ilegível no WhatsApp',
  )
  assert(
    /registered\.length\s*>=\s*MAGIC_LINK_MIN_ITEMS/.test(pipeline),
    'o gatilho precisa ser >= 11, não > 11',
  )
})

