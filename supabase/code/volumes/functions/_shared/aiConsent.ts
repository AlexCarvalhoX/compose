// Fonte única da permissão de IA no servidor.
// Toda edge function que envia dado do usuário para o AI Gateway DEVE chamar
// assertAiConsent ANTES de qualquer chamada de IA. Sem permissão gravada
// (profiles.ai_consent_at) ou com recusa (ai_consent_declined_at), nada é enviado.
// Guard de CI: src/test/security/aiConsentServerGate.contract.test.ts

// Cada função importa o supabase-js de um lugar diferente (esm.sh vs npm:) e
// os tipos nomeados não casam entre si — por isso o client entra como uma
// assinatura mínima, sem arrastar os genéricos do SupabaseClient.
// deno-lint-ignore no-explicit-any
type ProfileReader = { from: (table: string) => any }

export const AI_CONSENT_REQUIRED_ERROR = 'consent_required'

export const AI_CONSENT_REQUIRED_MESSAGE =
  'Precisamos do seu consentimento para usar a Axia IA. Acesse Configurações → Acesso e segurança para autorizar.'

/**
 * Retorna null quando o usuário autorizou o uso de IA.
 * Retorna uma Response 403 { error: 'consent_required' } quando não autorizou —
 * o callsite deve devolvê-la imediatamente, sem tocar no AI Gateway.
 */
export async function assertAiConsent(
  svcClient: ProfileReader,
  userId: string,
  corsHeaders: Record<string, string>,
): Promise<Response | null> {
  const { data: profile } = await svcClient
    .from('profiles')
    .select('ai_consent_at, ai_consent_declined_at')
    .eq('user_id', userId)
    .maybeSingle()

  if (!profile?.ai_consent_at || profile?.ai_consent_declined_at) {
    return new Response(
      JSON.stringify({ error: AI_CONSENT_REQUIRED_ERROR, message: AI_CONSENT_REQUIRED_MESSAGE }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }
  return null
}
