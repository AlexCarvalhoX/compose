import { sendAppEmail } from './appEmail.ts'
// Shared helpers for subscription-lifecycle notifications used by stripe-webhook
// and mercadopago-webhook. Keeps user + admin communication consistent.
//
// Every helper is best-effort: it swallows errors so a failed email/WA never blocks
// the webhook or leaves the DB half-updated.
//
// Two global gates before sending USER emails/WhatsApp:
//   1) app_settings.subscription_notifications_enabled = false  → skip all sends
//      (in-app notifications still go through — kill switch is for outbound only).
// NÃO existe opt-out de usuário aqui: TODO evento neste arquivo é contratual
// (pagamento confirmado/recusado, retentativa, renovação, cartão expirando,
// cancelamento, reembolso). `lifecycle_preferences.enable_billing_recovery`
// só vale para a RÉGUA DE RECUPERAÇÃO DE VENDA (checkout abandonado / trial
// expirado, em lifecycle-scheduler e suspend-expired-orgs) — nunca aqui.
// Admin emails ignoram o kill switch — o dono da plataforma sempre precisa saber.

import { buildEvolutionEndpoint } from "./evolutionUrl.ts";
import { sendFinancialPush, cleanMarkdownForPush } from "./financialPushAlert.ts";
import { adminAlertEmail } from "./adminAlertRecipient.ts";
import { planLabel, reasonLabel } from "./planDirection.ts";


const REACTIVATE_URL = "https://app-axia.com.br/reativar";

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SUBS-NOTIFY] ${step}${d}`);
};

// Cached per-invocation kill-switch value (webhooks are single-shot so this
// stays hot for the duration of one request).
let killSwitchCache: { value: boolean; at: number } | null = null;
const KILL_SWITCH_TTL_MS = 30_000;

async function isGlobalNotificationsEnabled(supabase: any): Promise<boolean> {
  const now = Date.now();
  if (killSwitchCache && now - killSwitchCache.at < KILL_SWITCH_TTL_MS) {
    return killSwitchCache.value;
  }
  try {
    const { data } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "subscription_notifications_enabled")
      .maybeSingle();
    // Default enabled (fail-safe: incident kill switch, opt-in disable).
    const enabled = data?.value === false ? false : true;
    killSwitchCache = { value: enabled, at: now };
    return enabled;
  } catch (e) {
    log("kill-switch read failed, defaulting to enabled", { error: (e as Error).message });
    return true;
  }
}

async function getOrgOwner(supabase: any, orgId: string): Promise<{
  userId: string | null;
  email: string | null;
  orgName: string | null;
  phone: string | null;
}> {
  try {
    const { data: org } = await supabase
      .from("organizations")
      .select("created_by, name")
      .eq("id", orgId)
      .maybeSingle();
    const userId = org?.created_by ?? null;
    if (!userId) return { userId: null, email: null, orgName: org?.name ?? null, phone: null };
    const { data: authUser } = await supabase.auth.admin.getUserById(userId);
    // Resolve phone from profiles
    let phone: string | null = null;
    try {
      const { data: prof } = await supabase
        .from("profiles")
        .select("phone_normalized, phone")
        .eq("user_id", userId)
        .eq("organization_id", orgId)
        .maybeSingle();
      phone = prof?.phone_normalized || prof?.phone || null;
    } catch {}
    return {
      userId,
      email: authUser?.user?.email ?? null,
      orgName: org?.name ?? null,
      phone,
    };
  } catch (e) {
    log("getOrgOwner error", { orgId, error: (e as Error).message });
    return { userId: null, email: null, orgName: null, phone: null };
  }
}

/** Best-effort push helper for billing events. Reuses financial push infrastructure. */
async function sendBillingPush(
  supabase: any,
  userId: string | null,
  orgId: string,
  title: string,
  body: string,
  dedupKey: string,
  route = "/configuracoes",
): Promise<void> {
  if (!userId) return;
  await sendFinancialPush({
    supabase,
    orgId,
    userId,
    title: cleanMarkdownForPush(title),
    body: cleanMarkdownForPush(body),
    category: "billing",
    dedup_key: dedupKey,
    route,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Bloco A — WhatsApp bridge for subscription events. Same gates as email,
// same essência Axia. Idempotência via `notifications` (type=whatsapp_billing_*).
// ─────────────────────────────────────────────────────────────────────────────

type WaEvent =
  | "refund_confirmed"
  | "payment_failed"
  | "payment_retrying"
  | "renewal_confirmed"
  | "renewal_upcoming"
  | "card_expiring"
  | "plan_confirmed";

function waCopyFor(
  event: WaEvent,
  opts: { amount?: number; planKey?: string | null; daysUntil?: number; last4?: string | null; brand?: string | null; attempt?: number },
): string {
  const amt = opts.amount ? `R$ ${opts.amount.toFixed(2).replace(".", ",")}` : "";
  switch (event) {
    case "refund_confirmed":
      return `💸 Estorno${amt ? ` de ${amt}` : ""} confirmado. O valor cai no cartão em até 10 dias úteis.\n\nSe mudar de ideia, é só voltar em ${REACTIVATE_URL} — a gente tá aqui 🧡`;
    case "payment_failed":
      return `🚨 A cobrança não passou e teu plano pago foi pausado. Você segue no plano Gratuito, com tudo guardado.\n\nAtualiza o cartão em ${REACTIVATE_URL} pra ter o WhatsApp e a IA de volta 🧡`;
    case "payment_retrying":
      return `⚠️ A cobrança${amt ? ` de ${amt}` : ""} não passou dessa vez, mas o sistema vai tentar de novo automaticamente.\n\nPra evitar surpresa, atualiza o cartão em ${REACTIVATE_URL} → Gerenciar Assinatura. Teu acesso segue liberado 🧡`;
    case "renewal_confirmed":
      return `🔁 Renovação${amt ? ` de ${amt}` : ""} confirmada. Tá tudo rodando, sem pausas ✨`;
    case "renewal_upcoming": {
      const dias = opts.daysUntil ?? 7;
      return `🔁 Tua assinatura Axia${amt ? ` (${amt})` : ""} renova automaticamente em ${dias} dia(s).\n\nSe precisar trocar de cartão, é em ${REACTIVATE_URL} → Gerenciar Assinatura. Se tá tudo certo, pode relaxar 🧡`;
    }
    case "card_expiring": {
      const cardLabel = opts.last4 ? `${opts.brand ? opts.brand + " " : ""}•••• ${opts.last4}` : "teu cartão";
      return `💳 ${cardLabel} tá pra vencer no próximo mês.\n\nAtualiza em ${REACTIVATE_URL} → Gerenciar Assinatura pra próxima renovação não travar. Leva 1 minuto 🧡`;
    }
    case "plan_confirmed":
      return `✅ Plano ativo! Bora continuar cuidando da grana 🧡`;
  }
}

export async function enqueueSubscriptionWhatsApp(supabase: any, opts: {
  orgId: string;
  event: WaEvent;
  planKey?: string | null;
  amount?: number;
  externalId: string; // subscriptionId | invoiceId | chargeId | paymentId
  daysUntil?: number;
  last4?: string | null;
  brand?: string | null;
}): Promise<void> {
  const { userId, phone, orgName } = await getOrgOwner(supabase, opts.orgId);
  if (!userId || !phone) {
    log("WA skipped: no user/phone", { orgId: opts.orgId, event: opts.event });
    return;
  }

  const globallyEnabled = await isGlobalNotificationsEnabled(supabase);
  if (!globallyEnabled) {
    log("WA skipped: kill switch", { orgId: opts.orgId, event: opts.event });
    return;
  }

  const notifType = `whatsapp_billing_${opts.event}`;
  const dedupKey = `${opts.event}-${opts.orgId}-${opts.externalId}`;

  // Idempotency: check if we already sent this exact event via notifications table.
  try {
    const { data: existing } = await supabase
      .from("notifications")
      .select("id")
      .eq("user_id", userId)
      .eq("type", notifType)
      .contains("metadata", { dedup_key: dedupKey })
      .limit(1);
    if (existing && existing.length > 0) {
      log("WA skipped: already sent", { dedupKey });
      return;
    }
  } catch {}

  // Resolve instance_name from most recent message_queue entry for this phone.
  const { data: lastMsg } = await supabase
    .from("message_queue")
    .select("instance_name")
    .eq("phone", phone)
    .not("instance_name", "is", null)
    .order("created_at", { ascending: false })
    .limit(1);
  const instanceName = lastMsg?.[0]?.instance_name;

  const evolutionUrl = Deno.env.get("EVOLUTION_API_URL");
  const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
  if (!instanceName || !evolutionUrl || !evolutionKey) {
    log("WA skipped: no instance/env", { orgId: opts.orgId, hasInstance: !!instanceName });
    return;
  }

  const text = waCopyFor(opts.event, { amount: opts.amount, planKey: opts.planKey, daysUntil: opts.daysUntil, last4: opts.last4, brand: opts.brand });

  try {
    const sendUrl = buildEvolutionEndpoint(evolutionUrl, "message/sendText", instanceName);
    if (!sendUrl) {
      log("WA send skipped", { orgId: opts.orgId, reason: "invalid_evolution_url" });
      return;
    }
    const startedAt = Date.now();
    let res: Response;
    try {
      res = await fetch(sendUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: evolutionKey,
        },
        body: JSON.stringify({
          number: phone,
          text,
        }),
      });
    } catch (e) {
      console.log("[SUBS-NOTIFY]", JSON.stringify({
        marker: "evolution.send_text.response",
        ok: false,
        http_status: 0,
        latency_ms: Date.now() - startedAt,
        org_id: opts.orgId,
        error: (e as Error).message,
      }));
      throw e;
    }
    console.log("[SUBS-NOTIFY]", JSON.stringify({
      marker: "evolution.send_text.response",
      ok: res.ok,
      http_status: res.status,
      latency_ms: Date.now() - startedAt,
      org_id: opts.orgId,
    }));
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      log("WA send failed", { orgId: opts.orgId, status: res.status, body: errBody.slice(0, 200) });
      return;
    }
  } catch (e) {
    log("WA send exception", { orgId: opts.orgId, error: (e as Error).message });
    return;
  }


  // Log for dedup + analytics.
  try {
    await supabase.from("notifications").insert({
      user_id: userId,
      organization_id: opts.orgId,
      type: notifType,
      title: `WhatsApp billing (${opts.event})`,
      message: text.slice(0, 500),
      metadata: { dedup_key: dedupKey, org_name: orgName ?? null, plan_key: opts.planKey ?? null },
    });
  } catch (e) {
    log("WA dedup insert failed (non-fatal)", { error: (e as Error).message });
  }

  log("WA sent", { orgId: opts.orgId, event: opts.event, dedupKey });
}

const BRL = (v: number) => `R$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

/**
 * Contexto factual do assinante, montado do que o banco já sabe:
 * desde quando é cliente, último pagamento e o que acontece com o acesso.
 * Nenhuma opinião — só fato consultável.
 */
async function buildAdminContext(supabase: any, orgId: string): Promise<{
  sentence: string;
  accessState: string;
}> {
  let sentence = "";
  let accessState = "—";
  try {
    const { data: org } = await supabase
      .from("organizations")
      .select("plan_status, payment_provider, stripe_current_period_end, created_at")
      .eq("id", orgId)
      .maybeSingle();

    const { data: pays } = await supabase
      .from("payment_history")
      .select("amount, paid_at")
      .eq("organization_id", orgId)
      .order("paid_at", { ascending: false })
      .limit(1);

    const first = org?.created_at ? shortDate(org.created_at) : null;
    const last = pays?.[0];
    const parts: string[] = [];
    if (first) parts.push(`Cliente desde ${first}`);
    if (last?.paid_at) parts.push(`último pagamento ${BRL(Number(last.amount))} em ${shortDate(last.paid_at)}`);
    sentence = parts.join(", ") + (parts.length ? "." : "");

    const status = org?.plan_status;
    if (status === "suspended") accessState = "pausado";
    else if (status === "trial") accessState = "teste";
    else if (org?.stripe_current_period_end) accessState = `ativo até ${shortDate(org.stripe_current_period_end)}`;
    else if (status) accessState = "ativo";
  } catch (e) {
    log("admin context failed (non-fatal)", { orgId, error: (e as Error).message });
  }
  return { sentence, accessState };
}

async function sendAdminEvent(supabase: any, params: {
  eventType: string;
  orgId: string;
  planName?: string | null;
  previousPlan?: string | null;
  paymentMethod?: string;
  amount?: number;
  reason?: string;
  billingPeriod?: string;
  subscriberEmail?: string | null;
  idempotencyKey: string;
  extra?: Record<string, string | number | undefined>;
}): Promise<void> {
  const adminEmail = adminAlertEmail();
  if (!adminEmail) return;

  const { sentence, accessState } = await buildAdminContext(supabase, params.orgId);

  try {
    await sendAppEmail({
        templateName: "admin-subscription-event",
        recipientEmail: adminEmail,

        idempotencyKey: params.idempotencyKey,
        templateData: {
          eventType: params.eventType,
          // Rótulo humano: nunca slug cru no e-mail.
          planName: planLabel(params.planName),
          planKeyRaw: params.planName || undefined,
          previousPlan: params.previousPlan ? planLabel(params.previousPlan) : undefined,
          paymentMethod: params.paymentMethod || "—",
          // Ausência de valor é `undefined` (vira "—"), nunca 0 — zero real é outro fato.
          amount: Number.isFinite(params.amount) ? params.amount : undefined,
          reason: reasonLabel(params.reason),
          billingPeriod: params.billingPeriod,
          subscriberEmail: params.subscriberEmail || undefined,
          organizationId: params.orgId,
          occurredAt: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }),
          contextLine: sentence || undefined,
          accessState,
          extra: params.extra,
        },
      });
    log("admin event sent", { event: params.eventType, orgId: params.orgId });
  } catch (e) {
    log("admin event failed", { event: params.eventType, orgId: params.orgId, error: (e as Error).message });
  }
}

/** User-facing: payment failed (Stripe subscription flip → suspended). */
export async function notifyPaymentFailed(supabase: any, opts: {
  orgId: string;
  reason: string; // e.g. "subscription_past_due" | "invoice_payment_failed" | "subscription_deleted"
  subscriptionId?: string;
  invoiceId?: string;
  amount?: number;
  billingPeriod?: string;
  planKey?: string | null;
}): Promise<void> {
  const { userId, email, orgName } = await getOrgOwner(supabase, opts.orgId);
  const idem = `payment-failed-${opts.orgId}-${opts.invoiceId || opts.subscriptionId || opts.reason}`;

  if (userId) {
    try {
      await supabase.from("notifications").insert({
        user_id: userId,
        organization_id: opts.orgId,
        title: "🚨 Cobrança recusada",
        message: "Não conseguimos processar sua cobrança e seu plano pago foi pausado. Você segue no plano Gratuito, com tudo guardado. Atualize seu cartão em /reativar → Gerenciar Assinatura para retomar.",
        type: "error",
      });
    } catch (e) {
      log("notify insert failed", { orgId: opts.orgId, error: (e as Error).message });
    }
  }

  const globallyEnabled = await isGlobalNotificationsEnabled(supabase);

  if (email && globallyEnabled) {
    try {
      await sendAppEmail({
          templateName: "payment-failed",
          recipientEmail: email,
          idempotencyKey: idem,
          templateData: {
            org_name: orgName,
            plan_key: opts.planKey,
            amount: opts.amount ?? 0,
            reason: opts.reason,
          },
        });
    } catch (e) {
      log("payment-failed email failed", { orgId: opts.orgId, error: (e as Error).message });
    }
  } else if (!globallyEnabled) {

    log("payment-failed email skipped (kill switch)", { orgId: opts.orgId });
  }

  // Bloco A — WhatsApp bridge (same gates apply inside).
  await enqueueSubscriptionWhatsApp(supabase, {
    orgId: opts.orgId,
    event: "payment_failed",
    planKey: opts.planKey,
    amount: opts.amount,
    externalId: opts.invoiceId || opts.subscriptionId || opts.reason,
  });

  // Bloco B — Push.
  await sendBillingPush(
    supabase,
    userId,
    opts.orgId,
    "🚨 Cobrança recusada",
    "Não conseguimos processar sua cobrança e seu acesso foi pausado. Atualize o cartão para retomar.",
    `payment-failed-push:${idem}`,
    "/reativar",
  );

  await sendAdminEvent(supabase, {
    eventType: "payment_failed",
    orgId: opts.orgId,
    planName: opts.planKey || null,
    paymentMethod: "stripe",
    amount: opts.amount,
    billingPeriod: opts.billingPeriod,
    reason: opts.reason,
    subscriberEmail: email,
    idempotencyKey: `admin-${idem}`,
    extra: { subscription: opts.subscriptionId || "—", invoice: opts.invoiceId || "—" },
  });
}

/** User-facing: refund confirmed (Stripe charge.refunded or MP refund). */
export async function notifyRefundConfirmed(supabase: any, opts: {
  orgId: string;
  chargeId: string;
  amount?: number;
  planKey?: string | null;
  paymentMethod?: "stripe" | "pix";
}): Promise<void> {
  const { userId, email, orgName } = await getOrgOwner(supabase, opts.orgId);
  const idem = `refund-confirmed-${opts.chargeId}`;

  const globallyEnabled = await isGlobalNotificationsEnabled(supabase);

  if (email && globallyEnabled) {
    try {
      await sendAppEmail({
          templateName: "refund-confirmed",
          recipientEmail: email,
          idempotencyKey: idem,
          templateData: {
            org_name: orgName,
            amount: opts.amount ?? 0,
            plan_key: opts.planKey,
            method: opts.paymentMethod || "stripe",
          },
        });
    } catch (e) {
      log("refund-confirmed email failed", { orgId: opts.orgId, error: (e as Error).message });
    }
  }

  // Bloco A — WhatsApp bridge.
  await enqueueSubscriptionWhatsApp(supabase, {
    orgId: opts.orgId,
    event: "refund_confirmed",
    planKey: opts.planKey,
    amount: opts.amount,
    externalId: opts.chargeId,
  });

  await sendAdminEvent(supabase, {
    eventType: "refunded",
    orgId: opts.orgId,
    planName: opts.planKey || null,
    paymentMethod: opts.paymentMethod || "stripe",
    amount: opts.amount,
    reason: "charge_refunded",
    subscriberEmail: email,
    idempotencyKey: `admin-${idem}`,
    extra: { charge: opts.chargeId },
  });
}

/** User-facing: successful renewal (Stripe subscription_cycle or PIX 2nd+ payment). */
export async function notifyRenewalConfirmed(supabase: any, opts: {
  orgId: string;
  planKey?: string | null;
  amount?: number;
  paymentMethod?: "stripe" | "pix";
  billingPeriod?: "monthly" | "annual" | string;
  externalId: string; // invoiceId or paymentId — anchors idempotency
}): Promise<void> {
  const { userId, email } = await getOrgOwner(supabase, opts.orgId);
  const idem = `subscription-renewed-${opts.externalId}`;
  const globallyEnabled = await isGlobalNotificationsEnabled(supabase);

  if (email && globallyEnabled) {
    try {
      await sendAppEmail({
          templateName: "subscription-renewed",
          recipientEmail: email,
          idempotencyKey: idem,
          templateData: {
            planName: opts.planKey || "Axia",
            amount: opts.amount ?? 0,
            paymentMethod: opts.paymentMethod || "stripe",
            billingPeriod: opts.billingPeriod || "monthly",
          },
        });
      log("renewal email sent", { orgId: opts.orgId, externalId: opts.externalId });
    } catch (e) {
      log("renewal email failed", { orgId: opts.orgId, error: (e as Error).message });
    }
  }

  // Bloco A — WhatsApp bridge.
  await enqueueSubscriptionWhatsApp(supabase, {
    orgId: opts.orgId,
    event: "renewal_confirmed",
    planKey: opts.planKey,
    amount: opts.amount,
    externalId: opts.externalId,
  });

  // Bloco B — Push.
  const periodLabel = opts.billingPeriod === "annual" ? "anual" : "mensal";
  const amountText = opts.amount
    ? ` de ${Number(opts.amount).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}`
    : "";
  await sendBillingPush(
    supabase,
    userId,
    opts.orgId,
    "🔁 Assinatura renovada",
    `Sua assinatura${amountText} (${periodLabel}) foi renovada com sucesso.`,
    `renewal-confirmed-push:${opts.externalId}`,
    "/dashboard",
  );
}

/** User-facing: plan reactivated (post-checkout "Verificar agora" success). */
export async function notifyPlanConfirmed(supabase: any, opts: {
  orgId: string;
  planKey?: string | null;
  paymentMethod?: "stripe" | "pix";
  externalId: string;
}): Promise<void> {
  const { userId, email } = await getOrgOwner(supabase, opts.orgId);
  if (!email && !userId) return;
  const globallyEnabled = await isGlobalNotificationsEnabled(supabase);
  if (email && globallyEnabled) {
    try {
      await sendAppEmail({
          templateName: "plan-confirmed",
          recipientEmail: email,
          idempotencyKey: `plan-confirmed-${opts.externalId}`,
          templateData: {
            planName: opts.planKey || "Axia",
            payment_method: opts.paymentMethod || "stripe",
          },
        });
    } catch (e) {
      log("plan-confirmed email failed", { orgId: opts.orgId, error: (e as Error).message });
    }
  }

  // Bloco A — WhatsApp bridge.
  await enqueueSubscriptionWhatsApp(supabase, {
    orgId: opts.orgId,
    event: "plan_confirmed",
    planKey: opts.planKey,
    externalId: opts.externalId,
  });

  // Bloco B — Push.
  await sendBillingPush(
    supabase,
    userId,
    opts.orgId,
    "✅ Plano Axia confirmado",
    `Seu pagamento do plano ${opts.planKey || "Axia"} foi aprovado. Aproveite!`,
    `plan-confirmed-push:${opts.externalId}`,
    "/dashboard",
  );
}

/**
 * Bloco F — Voluntary cancellation via Customer Portal (cancel_at_period_end=true).
 * User keeps access until current_period_end; farewell dispara depois em subscription.deleted.
 */
export async function notifyCancellationScheduled(supabase: any, opts: {
  orgId: string;
  subscriptionId: string;
  cancelAt: string; // ISO
  planKey?: string | null;
}): Promise<void> {
  const { userId, email, orgName } = await getOrgOwner(supabase, opts.orgId);
  const idem = `cancel-scheduled-${opts.subscriptionId}-${opts.cancelAt}`;

  if (userId) {
    try {
      await supabase.from("notifications").insert({
        user_id: userId,
        organization_id: opts.orgId,
        title: "🕊️ Cancelamento agendado",
        message: `Sua assinatura foi cancelada e ficará ativa até ${new Date(opts.cancelAt).toLocaleDateString("pt-BR")}. Depois disso, você segue no plano Gratuito, com tudo guardado.`,
        type: "info",
      });
    } catch (e) {
      log("cancel-scheduled notify insert failed", { orgId: opts.orgId, error: (e as Error).message });
    }
  }

  const globallyEnabled = await isGlobalNotificationsEnabled(supabase);

  if (email && globallyEnabled) {
    try {
      await sendAppEmail({
          templateName: "subscription-cancelled",
          recipientEmail: email,
          idempotencyKey: idem,
          templateData: {
            org_name: orgName,
            plan_key: opts.planKey,
            cancel_at: opts.cancelAt,
            reactivate_url: REACTIVATE_URL,
          },
        });
    } catch (e) {
      log("subscription-cancelled email failed", { orgId: opts.orgId, error: (e as Error).message });
    }
  }

  await sendAdminEvent(supabase, {
    eventType: "cancelled",
    orgId: opts.orgId,
    planName: opts.planKey || null,
    paymentMethod: "stripe",
    reason: "user_portal_cancel",
    subscriberEmail: email,
    idempotencyKey: `admin-${idem}`,
    extra: { subscription: opts.subscriptionId, cancel_at: opts.cancelAt },
  });
}


/** Admin-only broadcast helper (cancellation, dispute, upgrade/downgrade, etc.). */
export async function notifyAdmin(supabase: any, params: {
  eventType: "cancelled" | "downgrade" | "upgrade" | "plan_change" | "dispute_opened" | "dispute_lost" | "renewed" | "new_subscription";
  orgId: string;
  planKey?: string | null;
  previousPlan?: string | null;
  paymentMethod?: string;
  amount?: number;
  reason?: string;
  billingPeriod?: string;
  idempotencyKey: string;
  extra?: Record<string, string | number | undefined>;
}): Promise<void> {
  const { email } = await getOrgOwner(supabase, params.orgId);
  await sendAdminEvent(supabase, {
    eventType: params.eventType,
    orgId: params.orgId,
    planName: params.planKey || null,
    previousPlan: params.previousPlan || undefined,
    paymentMethod: params.paymentMethod || "stripe",
    amount: params.amount,
    reason: params.reason,
    billingPeriod: params.billingPeriod,
    subscriberEmail: email,
    idempotencyKey: params.idempotencyKey,
    extra: params.extra,
  });
}

/** Upcoming renewal (Stripe invoice.upcoming) — user notification. */
export async function notifyRenewalUpcoming(supabase: any, opts: {
  orgId: string;
  daysUntil: number;
  amount?: number;
  planKey?: string | null;
  subscriptionId?: string;
}): Promise<void> {
  const { userId } = await getOrgOwner(supabase, opts.orgId);
  if (!userId) return;
  try {
    await supabase.from("notifications").insert({
      user_id: userId,
      organization_id: opts.orgId,
      title: `🔁 Renovação em ${opts.daysUntil} dia(s)`,
      message: `Sua assinatura Axia será renovada automaticamente em ${opts.daysUntil} dia(s). Precisa atualizar o cartão? Vá em /reativar → Gerenciar Assinatura.`,
      type: "info",
    });
  } catch (e) {
    log("renewal-upcoming notification failed", { orgId: opts.orgId, error: (e as Error).message });
  }

  // Bloco A — WhatsApp bridge (régua 3 toques D-7/D-3/D-1; idempotência por daysUntil).
  await enqueueSubscriptionWhatsApp(supabase, {
    orgId: opts.orgId,
    event: "renewal_upcoming",
    planKey: opts.planKey,
    amount: opts.amount,
    daysUntil: opts.daysUntil,
    externalId: `${opts.subscriptionId || opts.orgId}-d${opts.daysUntil}`,
  });

  // Bloco B — Push.
  const amountText = opts.amount
    ? ` (${Number(opts.amount).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })})`
    : "";
  await sendBillingPush(
    supabase,
    userId,
    opts.orgId,
    `🔁 Renovação em ${opts.daysUntil} dia(s)`,
    `Sua assinatura Axia${amountText} será renovada automaticamente em ${opts.daysUntil} dia(s). Atualize o cartão se precisar.`,
    `renewal-upcoming-push:${opts.orgId}:${opts.daysUntil}`,
    "/reativar",
  );
}

/**
 * Soft dunning: Stripe payment attempt failed but will retry (invoice.next_payment_attempt != null).
 * Warns user in-app + WhatsApp + push WITHOUT suspending. Access stays active until final failure.
 */
export async function notifyPaymentRetrying(supabase: any, opts: {
  orgId: string;
  invoiceId: string;
  subscriptionId?: string;
  amount?: number;
  planKey?: string | null;
  attemptCount: number;
  nextAttemptAt: number | null; // unix seconds
}): Promise<void> {
  const { userId } = await getOrgOwner(supabase, opts.orgId);
  if (!userId) return;
  const idem = `payment-retrying-${opts.invoiceId}-attempt${opts.attemptCount}`;
  const nextText = opts.nextAttemptAt
    ? ` Próxima tentativa: ${new Date(opts.nextAttemptAt * 1000).toLocaleDateString("pt-BR")}.`
    : "";

  try {
    await supabase.from("notifications").insert({
      user_id: userId,
      organization_id: opts.orgId,
      title: "⚠️ Cobrança recusada — vamos tentar de novo",
      message: `Não conseguimos processar sua cobrança dessa vez, mas o sistema tenta novamente automaticamente.${nextText} Se puder, atualize o cartão em /reativar → Gerenciar Assinatura pra evitar interrupção.`,
      type: "warning",
    });
  } catch (e) {
    log("payment-retrying notification failed", { orgId: opts.orgId, error: (e as Error).message });
  }

  await enqueueSubscriptionWhatsApp(supabase, {
    orgId: opts.orgId,
    event: "payment_retrying",
    planKey: opts.planKey,
    amount: opts.amount,
    externalId: idem,
  });

  await sendBillingPush(
    supabase,
    userId,
    opts.orgId,
    "⚠️ Cobrança recusada — vamos tentar de novo",
    `Sua cobrança falhou mas será tentada de novo automaticamente.${nextText} Atualize o cartão pra evitar interrupção.`,
    `payment-retrying-push:${idem}`,
    "/reativar",
  );
}

/**
 * Card expiring soon (Stripe `customer.source.expiring` — fires ~1 month before expiry).
 * Proactive warning so the next renewal doesn't fail. Never suspends.
 */
export async function notifyCardExpiring(supabase: any, opts: {
  orgId: string;
  last4?: string | null;
  brand?: string | null;
  expMonth?: number | null;
  expYear?: number | null;
  sourceId: string;
}): Promise<void> {
  const { userId } = await getOrgOwner(supabase, opts.orgId);
  if (!userId) return;
  const idem = `card-expiring-${opts.sourceId}`;
  const cardLabel = opts.last4 ? `${opts.brand ? opts.brand + " " : ""}•••• ${opts.last4}` : "seu cartão";
  const expText = opts.expMonth && opts.expYear
    ? ` (vence em ${String(opts.expMonth).padStart(2, "0")}/${opts.expYear})`
    : "";

  try {
    await supabase.from("notifications").insert({
      user_id: userId,
      organization_id: opts.orgId,
      title: "💳 Cartão vai vencer",
      message: `${cardLabel}${expText} está prestes a expirar. Atualize em /reativar → Gerenciar Assinatura pra próxima renovação não travar.`,
      type: "warning",
    });
  } catch (e) {
    log("card-expiring notification failed", { orgId: opts.orgId, error: (e as Error).message });
  }

  await enqueueSubscriptionWhatsApp(supabase, {
    orgId: opts.orgId,
    event: "card_expiring",
    externalId: idem,
    last4: opts.last4,
    brand: opts.brand,
  });

  await sendBillingPush(
    supabase,
    userId,
    opts.orgId,
    "💳 Cartão vai vencer",
    `${cardLabel}${expText} vai expirar. Atualize antes da próxima renovação.`,
    `card-expiring-push:${idem}`,
    "/reativar",
  );
}
