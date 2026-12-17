// Fonte única da DIREÇÃO de uma mudança de plano.
//
// Regra inviolável: apelido não é notícia. `pf_casal` e `casal` são a MESMA
// coisa (`PLAN_KEY_ALIASES`), então uma reescrita de chave não pode virar
// "upgrade" no e-mail interno. E direção NUNCA sai de comparação de texto
// (`localeCompare`) — sai da ordem real da grade e, no empate, do preço.

import { canonicalPlanKey, PLAN_PRICES, PLAN_SHORT_LABELS } from "./pricing.ts";

export type PlanChangeDirection = "upgrade" | "downgrade" | "plan_change";

/** Ordem real da grade V8, por trilha. Índice maior = plano mais alto. */
const PF_RANK: readonly string[] = ["pessoal", "pessoal_plus", "casal", "casal_plus"];
const PJ_RANK: readonly string[] = ["empresarial", "empresarial_plus"];

function rankOf(key: string): { track: "pf" | "pj"; index: number } | null {
  const pf = PF_RANK.indexOf(key);
  if (pf >= 0) return { track: "pf", index: pf };
  const pj = PJ_RANK.indexOf(key);
  if (pj >= 0) return { track: "pj", index: pj };
  return null;
}

/**
 * Resolve a mudança entre duas chaves de plano.
 * Devolve `null` quando as chaves são o MESMO plano (apelido/rewrite) —
 * nesse caso nenhum evento deve ser emitido.
 */
export function resolvePlanChange(
  previousKey: string | null | undefined,
  nextKey: string | null | undefined,
): PlanChangeDirection | null {
  if (!previousKey || !nextKey) return null;
  const prev = canonicalPlanKey(previousKey);
  const next = canonicalPlanKey(nextKey);
  if (prev === next) return null;

  const rPrev = rankOf(prev);
  const rNext = rankOf(next);
  if (rPrev && rNext && rPrev.track === rNext.track) {
    return rNext.index > rPrev.index ? "upgrade" : "downgrade";
  }

  const pPrev = PLAN_PRICES[prev];
  const pNext = PLAN_PRICES[next];
  if (Number.isFinite(pPrev) && Number.isFinite(pNext) && pPrev !== pNext) {
    return pNext > pPrev ? "upgrade" : "downgrade";
  }

  // Trilhas diferentes e sem preço comparável: honestidade em vez de chute.
  return "plan_change";
}

/** Rótulo humano de plano ("pf_casal" → "Casal"). Nunca devolve slug cru. */
export function planLabel(key: string | null | undefined): string {
  if (!key) return "—";
  return PLAN_SHORT_LABELS[key] ?? PLAN_SHORT_LABELS[canonicalPlanKey(key)] ?? key;
}

/** Motivo técnico → frase em português. O código fica entre parênteses. */
const REASON_LABELS: Record<string, string> = {
  subscription_past_due: "Renovação recusada — assinatura em atraso",
  subscription_unpaid: "Renovação recusada — fatura não paga",
  subscription_incomplete_expired: "Primeira cobrança não concluída",
  subscription_canceled: "Assinatura encerrada no Stripe",
  subscription_deleted: "Assinatura encerrada no Stripe",
  invoice_payment_failed: "Fatura recusada pelo emissor",
  card_declined: "Cartão recusado",
  insufficient_funds: "Saldo insuficiente",
  expired_card: "Cartão vencido",
  user_portal_cancel: "Cancelamento pelo próprio cliente",
  migrated_from_pix: "Migração de PIX para cartão",
  pix_expired: "PIX não pago dentro do prazo",
};

export function reasonLabel(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  const human = REASON_LABELS[reason];
  return human ? `${human} (${reason})` : reason;
}
