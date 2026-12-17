// Robust resolver for the Stripe charge associated with a subscription's
// latest invoice. In API version 2025-04-30.basil and later, `invoice.charge`
// was removed — the charge now lives under the invoice's payment_intent
// (`latest_payment_intent.latest_charge`) or via `stripe.charges.search`.
//
// Returns { chargeId, paymentIntentId, invoiceId, amountPaidCents } so the
// caller can persist everything needed for a future refund.

import type Stripe from "npm:stripe@18.5.0";

export interface ResolvedStripeCharge {
  chargeId: string | null;
  paymentIntentId: string | null;
  invoiceId: string | null;
  amountPaidCents: number;
}

export async function resolveLatestSubscriptionCharge(
  stripe: Stripe,
  subscriptionId: string,
): Promise<ResolvedStripeCharge> {
  const out: ResolvedStripeCharge = {
    chargeId: null,
    paymentIntentId: null,
    invoiceId: null,
    amountPaidCents: 0,
  };

  // 1. Most recent paid invoice for the subscription (expand payment_intent).
  let invoice: Stripe.Invoice | undefined;
  try {
    const list = await stripe.invoices.list({
      subscription: subscriptionId,
      limit: 1,
      expand: ["data.payment_intent", "data.charge"],
    } as any);
    invoice = list.data?.[0];
  } catch (err) {
    console.warn("[stripeCharge] invoices.list failed", (err as Error).message);
  }

  if (invoice) {
    out.invoiceId = invoice.id ?? null;
    out.amountPaidCents = invoice.amount_paid ?? 0;

    // a) Some API versions still expose `charge` directly.
    const legacyCharge = (invoice as any).charge;
    if (typeof legacyCharge === "string") out.chargeId = legacyCharge;
    else if (legacyCharge?.id) out.chargeId = legacyCharge.id;

    // b) Newer API: latest_payment_intent → latest_charge.
    const pi = (invoice as any).payment_intent;
    if (pi) {
      if (typeof pi === "string") out.paymentIntentId = pi;
      else {
        out.paymentIntentId = pi.id ?? null;
        const lc = pi.latest_charge;
        if (!out.chargeId) {
          if (typeof lc === "string") out.chargeId = lc;
          else if (lc?.id) out.chargeId = lc.id;
        }
      }
    }
  }

  // 2. If we have a payment intent but still no charge, expand it.
  if (!out.chargeId && out.paymentIntentId) {
    try {
      const pi = await stripe.paymentIntents.retrieve(out.paymentIntentId, {
        expand: ["latest_charge"],
      });
      const lc = (pi as any).latest_charge;
      if (typeof lc === "string") out.chargeId = lc;
      else if (lc?.id) out.chargeId = lc.id;
    } catch (err) {
      console.warn("[stripeCharge] paymentIntents.retrieve failed", (err as Error).message);
    }
  }

  // 3. Last resort: search charges by payment_intent.
  if (!out.chargeId && out.paymentIntentId) {
    try {
      const search = await stripe.charges.search({
        query: `payment_intent:"${out.paymentIntentId}"`,
        limit: 1,
      });
      if (search.data?.[0]?.id) out.chargeId = search.data[0].id;
    } catch (err) {
      console.warn("[stripeCharge] charges.search failed", (err as Error).message);
    }
  }

  return out;
}
