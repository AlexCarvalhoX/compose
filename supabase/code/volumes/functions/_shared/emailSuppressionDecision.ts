/**
 * emailSuppressionDecision — regra pura de "manda ou não manda".
 *
 * Existe separada da função de envio para poder ser testada sem rede e para
 * que a decisão viva num lugar só. Quem envia apenas obedece.
 *
 * Dois níveis:
 *  - scope='optional' → descadastro voluntário: bloqueia só engajamento.
 *  - scope='all'      → endereço morto (bounce/complaint): bloqueia tudo, e o
 *                       essencial abre fallback multicanal (app + suporte).
 */

export type TemplateTier = 'essential' | 'optional'
export type SuppressionScope = 'all' | 'optional'

export interface SuppressionRecord {
  scope?: string | null
  reason?: string | null
}

export interface SuppressionDecision {
  blocked: boolean
  tier: TemplateTier
  scope: SuppressionScope
  reason: string
  /** Só existe quando um essencial foi bloqueado por endereço morto. */
  fallback: 'in_app_and_support' | 'none'
}

export function decideSuppression(
  tier: TemplateTier,
  suppressed: SuppressionRecord | null | undefined,
): SuppressionDecision {
  // Registro sem escopo explícito é tratado como o pior caso ('all'):
  // nunca insistir num endereço que já deu problema.
  const scope = (suppressed?.scope ?? 'all') as SuppressionScope
  const blocked = !!suppressed && (scope === 'all' || tier === 'optional')
  return {
    blocked,
    tier,
    scope,
    reason: suppressed?.reason ?? 'unknown',
    fallback: blocked && tier === 'essential' ? 'in_app_and_support' : 'none',
  }
}
