/**
 * Contrato de body do Lovable AI Gateway — ponto único.
 *
 * Incidente 06–07/08/2026: o provedor passou a EXIGIR o campo `reasoning` nas
 * chamadas a `google/gemini-2.5-flash-lite`. Sem ele o gateway devolve
 * `400 thinking_budget is out of range; supported values are integers from 512
 * to 24576`. Confirmado por teste direto no gateway: só essa família é
 * afetada — 2.5-flash, 2.5-pro, 3-flash-preview, 3.1-flash-lite e 3.6-flash
 * respondem 200 sem o campo.
 *
 * Regra de ouro: a regra de qual modelo exige o campo mora AQUI e em nenhum
 * outro lugar. Callsite novo passa o body por `withReasoningDefault` e pronto.
 *
 * `effort: 'none'` NÃO liga raciocínio — é o mesmo parâmetro que o
 * `turnResolver` e o `longAudioSource` já mandam em produção hoje. Isto
 * restaura o contrato do body, não muda comportamento de modelo.
 */

/** Famílias que exigem `reasoning` explícito no body. */
export function modelRequiresReasoning(model: unknown): boolean {
  if (typeof model !== 'string' || model.length === 0) return false
  const m = model.toLowerCase()
  return m.includes('gemini-2.5') && m.includes('lite')
}

/**
 * Injeta `reasoning: { effort: 'none' }` SOMENTE quando o `model` do próprio
 * body exige e o body ainda não traz raciocínio declarado.
 *
 * Idempotente: body que já manda `reasoning` (ou `reasoning_effort`) passa
 * intacto — quem já está verde em produção não muda um byte.
 */
export function withReasoningDefault<T extends Record<string, unknown>>(body: T): T {
  if (!body || typeof body !== 'object') return body
  if (!modelRequiresReasoning((body as Record<string, unknown>).model)) return body
  if (body.reasoning !== undefined) return body
  if ((body as Record<string, unknown>).reasoning_effort !== undefined) return body
  return { ...body, reasoning: { effort: 'none' } }
}
