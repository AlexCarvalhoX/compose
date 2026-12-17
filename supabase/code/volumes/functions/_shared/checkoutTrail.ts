/**
 * Linha do tempo de um checkout Stripe, lida do próprio Stripe (fonte do fato).
 * Fonte única do texto do motivo: alerta interno e painel usam esta função.
 * Nunca "provavelmente": ou o fato está provado, ou dizemos que não foi lido.
 */
export type CheckoutVerdict = 'abandoned_no_attempt' | 'card_declined' | 'paid' | 'unread'

export interface CheckoutTrail {
  verdict: CheckoutVerdict
  sessions: number
  attempts: number
  summary: string
  declineReason: string | null
}

const brl = (cents: number | null | undefined) =>
  typeof cents === 'number' ? (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : '—'

// deno-lint-ignore no-explicit-any
export async function readCheckoutTrail(stripe: any, customerId: string): Promise<CheckoutTrail> {
  try {
    const [sessions, intents] = await Promise.all([
      stripe.checkout.sessions.list({ customer: customerId, limit: 10 }),
      stripe.paymentIntents.list({ customer: customerId, limit: 10 }),
    ])
    const ss = sessions.data ?? []
    const pis = intents.data ?? []
    const paid = ss.some((s: { payment_status?: string; status?: string }) => s.status === 'complete' || s.payment_status === 'paid')
    // deno-lint-ignore no-explicit-any
    const failed = pis.find((p: any) => p.last_payment_error)
    const amounts = ss.map((s: { amount_total?: number }) => brl(s.amount_total)).join(', ')
    if (paid) {
      return { verdict: 'paid', sessions: ss.length, attempts: pis.length, declineReason: null, summary: 'O Stripe mostra um pagamento concluído; confira a assinatura no painel.' }
    }
    if (failed) {
      const why = failed.last_payment_error?.decline_code || failed.last_payment_error?.code || failed.last_payment_error?.message || 'motivo não informado'
      return {
        verdict: 'card_declined', sessions: ss.length, attempts: pis.length, declineReason: String(why),
        summary: `A pessoa tentou pagar e o cartão foi recusado (${why}). Páginas de pagamento abertas: ${ss.length} (${amounts}).`,
      }
    }
    return {
      verdict: 'abandoned_no_attempt', sessions: ss.length, attempts: pis.length, declineReason: null,
      summary: `Abriu ${ss.length} página(s) de pagamento (${amounts || '—'}) e não chegou a enviar nenhum cartão. Nenhuma cobrança foi tentada: foi desistência, não falha do sistema.`,
    }
  } catch (_e) {
    return { verdict: 'unread', sessions: 0, attempts: 0, declineReason: null, summary: 'Não consegui ler o histórico de pagamento no Stripe agora; confira o cliente no painel do Stripe.' }
  }
}
