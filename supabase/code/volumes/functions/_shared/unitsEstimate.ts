/**
 * Unidades → mensagens estimadas. Fonte única da conta e da frase fixa.
 *
 * Espelho byte a byte: `src/lib/unitsEstimate.ts` ↔
 * `supabase/functions/_shared/unitsEstimate.ts` (guard em
 * `src/test/unitsEstimate.test.ts`).
 *
 * A mediana vem do banco (`units_per_message_estimate`): 30 dias de mensagens
 * de WhatsApp do próprio espaço quando há amostra, senão a mediana geral.
 * Aqui só se arredonda, sempre PARA BAIXO, para nunca prometer a mais.
 */

/** Frase fixa que acompanha toda estimativa em mensagens. */
export const UNITS_WEIGHT_NOTE =
  'Texto, áudio e foto têm pesos diferentes. A resposta da Axia não é cobrada à parte.'

/** Abaixo disso a amostra não sustenta um número: nada é mostrado. */
export const UNITS_ESTIMATE_MIN_SAMPLE = 10

/** A estimativa é dita de 5 em 5 ("cerca de 80 mensagens"). */
export const UNITS_ESTIMATE_STEP = 5

export type UnitsPerMessage = {
  median: number | null
  sample: number
  source: 'org' | 'global'
}

/** Lê a resposta do banco; amostra pequena ou número inválido viram "sem estimativa". */
export function parseUnitsPerMessage(raw: unknown): UnitsPerMessage {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const sample = Number(obj.sample ?? 0)
  const median = Number(obj.median)
  const safeSample = Number.isFinite(sample) && sample > 0 ? Math.floor(sample) : 0
  const valid = Number.isFinite(median) && median > 0 && safeSample >= UNITS_ESTIMATE_MIN_SAMPLE
  return {
    median: valid ? median : null,
    sample: safeSample,
    source: obj.source === 'org' ? 'org' : 'global',
  }
}

/** Quantas mensagens as unidades rendem, arredondado para baixo de 5 em 5; null sem base. */
export function estimateMessages(
  units: number | null | undefined,
  median: number | null | undefined,
): number | null {
  const u = Number(units)
  const m = Number(median)
  if (!Number.isFinite(u) || !Number.isFinite(m) || u <= 0 || m <= 0) return null
  const n = Math.floor(Math.floor(u / m) / UNITS_ESTIMATE_STEP) * UNITS_ESTIMATE_STEP
  return n >= UNITS_ESTIMATE_STEP ? n : null
}

/** "cerca de 80 mensagens" — ou null quando não há base para dizer. */
export function messagesEstimateLabel(
  units: number | null | undefined,
  median: number | null | undefined,
): string | null {
  const n = estimateMessages(units, median)
  return n == null ? null : `cerca de ${n.toLocaleString('pt-BR')} mensagens`
}
