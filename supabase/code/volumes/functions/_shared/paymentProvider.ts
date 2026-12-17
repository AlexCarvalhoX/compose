/**
 * Sincronia entre os dois meios de cobrança (cartão Stripe ↔ PIX Mercado Pago).
 *
 * Regra única: `organizations.payment_provider` diz quem cobra a org HOJE.
 * Nenhum handler pode suspender uma org por evento do provedor ANTIGO —
 * é exatamente assim que quem migrou de cartão para PIX era suspenso dias
 * depois do pagamento aprovado.
 */
import { effectiveExpiry, isPaidPlan } from "./subscriptionStatus.ts";

export type PaymentProvider = "stripe" | "pix" | "apple" | "google" | "none";

export interface ProviderOrgRow {
  plan_status?: string | null;
  trial_expires_at?: string | null;
  stripe_subscription_id?: string | null;
  stripe_current_period_end?: string | null;
  payment_provider?: string | null;
}

export const PROVIDER_ORG_COLUMNS =
  "plan_status, trial_expires_at, stripe_subscription_id, stripe_current_period_end, payment_provider";

/**
 * A org já está coberta por um PIX pago e vigente? Se sim, eventos residuais
 * do Stripe (cancelamento agendado na migração, fatura não paga do ciclo
 * antigo) NÃO podem derrubar o acesso.
 */
export function isCoveredByPix(
  org: ProviderOrgRow | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!org) return false;
  // PIX ou loja do aparelho (Apple/Google) cobrando hoje: evento residual do
  // Stripe nunca derruba quem paga por outro meio.
  if (!["pix", "apple", "google"].includes(org.payment_provider ?? "")) return false;
  if (!isPaidPlan(org.plan_status ?? null)) return false;
  const expiry = effectiveExpiry({
    plan_status: org.plan_status,
    trial_expires_at: org.trial_expires_at,
    stripe_current_period_end: org.stripe_current_period_end,
    payment_provider: org.payment_provider,
    stripe_subscription_id: org.stripe_subscription_id,
  });
  return !!expiry && expiry.getTime() > now.getTime();
}

/** Lê a org com as colunas de provedor. */
export async function fetchProviderOrg(
  supabase: any,
  orgId: string,
): Promise<ProviderOrgRow | null> {
  const { data } = await supabase
    .from("organizations")
    .select(PROVIDER_ORG_COLUMNS)
    .eq("id", orgId)
    .maybeSingle();
  return (data as ProviderOrgRow) ?? null;
}
