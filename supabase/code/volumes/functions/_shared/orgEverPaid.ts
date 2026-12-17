// Fato único: este espaço já pagou alguma vez? (cartão, PIX ou loja).
// Cupom e cortesia gravam um plano pago em `plan_status` sem cobrança — por isso
// o nome do plano NUNCA prova pagamento. Usado para não dizer "sua assinatura
// terminou" a quem só ganhou dias de teste.
// Devolve null quando não deu para conferir (a fala fica neutra, nunca chuta).
// deno-lint-ignore no-explicit-any
export async function orgEverPaid(supabase: any, orgId: string): Promise<boolean | null> {
  try {
    const [org, pay, store] = await Promise.all([
      supabase.from('organizations').select('stripe_subscription_id').eq('id', orgId).maybeSingle(),
      supabase.from('payment_history').select('id', { count: 'exact', head: true }).eq('organization_id', orgId),
      supabase.from('store_subscriptions').select('id', { count: 'exact', head: true }).eq('organization_id', orgId),
    ])
    if (org.error || pay.error || store.error) return null
    return !!org.data?.stripe_subscription_id || (pay.count ?? 0) > 0 || (store.count ?? 0) > 0
  } catch {
    return null
  }
}
