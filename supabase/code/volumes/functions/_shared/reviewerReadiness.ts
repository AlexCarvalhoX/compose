// Skill publicacao-apps-lojas, regras 14 e 18: antes de montar QUALQUER loja,
// a conta de revisor de compra (que é também a conta Gratuito) precisa estar
// confirmada, com espaço, sem compra de loja vigente e sem plano pago/teste.
// iPhone e Android usam esta mesma função — nunca uma cópia por gatilho.

export const PURCHASE_REVIEWER_ID = "a7455958-3678-4f89-a34e-7cdb88931284"; // revisor.expirado

// Situações em que o espaço não tem acesso pago/teste = Gratuito.
const FREE_STATUSES = new Set(["free", "gratuito", "suspended", "expired", "canceled", "cancelled"]);

export interface BuyerSnapshot {
  hasSpace: boolean;
  emailConfirmed: boolean;
  planStatus: string | null;
  subscriptionSource: string | null;
}

/** Regra pura: lista os motivos (em português) que impedem a montagem. */
export function reviewerBuyerProblems(s: BuyerSnapshot): string[] {
  const p: string[] = [];
  if (!s.hasSpace) p.push("conta de compra sem espaço");
  if (!s.emailConfirmed) p.push("e-mail não confirmado");
  if (s.subscriptionSource === "apple" || s.subscriptionSource === "google") {
    p.push(`compra ${s.subscriptionSource === "apple" ? "Apple" : "Google"} vigente`);
  }
  if (s.hasSpace && s.planStatus && !FREE_STATUSES.has(s.planStatus)) {
    p.push(`plano ativo (${s.planStatus}) — a conta precisa estar no Gratuito`);
  }
  return p;
}

// deno-lint-ignore no-explicit-any
export async function checkReviewerBuyer(sbService: any): Promise<string[]> {
  const { data: buyer } = await sbService
    .from("profiles")
    .select("user_id, organization_id, organizations:organization_id(plan_status, subscription_source)")
    .eq("user_id", PURCHASE_REVIEWER_ID)
    .maybeSingle();
  const { data: buyerAuth } = await sbService.auth.admin.getUserById(PURCHASE_REVIEWER_ID);
  const org = buyer?.organizations ?? null;
  return reviewerBuyerProblems({
    hasSpace: !!buyer && !!org,
    emailConfirmed: !!buyerAuth?.user?.email_confirmed_at,
    planStatus: org?.plan_status ?? null,
    subscriptionSource: org?.subscription_source ?? null,
  });
}
