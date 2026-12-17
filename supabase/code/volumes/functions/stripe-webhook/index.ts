import { sendAppEmail } from '../_shared/appEmail.ts'
import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { resolveLatestSubscriptionCharge } from "../_shared/stripeCharge.ts";
import {
  notifyPaymentFailed,
  notifyPaymentRetrying,
  notifyCardExpiring,
  notifyRefundConfirmed,
  notifyAdmin,
  notifyRenewalUpcoming,
  notifyRenewalConfirmed,
  notifyCancellationScheduled,
} from "../_shared/subscriptionNotify.ts";
import { scheduleOrgExpiration } from "../_shared/scheduleOrgExpiration.ts";
import { logPlanChange } from "../_shared/adminAuditLog.ts";
import { processReferralReward } from "../_shared/referralReward.ts";
import { enqueueFarewellImmediate as enqueueFarewellShared } from "../_shared/enqueueFarewell.ts";
import { collectFarewellJourneyFacts } from "../_shared/lifecycle/farewellFacts.ts";
import { fetchProviderOrg, isCoveredByPix } from "../_shared/paymentProvider.ts";
import { resolvePlanChange } from "../_shared/planDirection.ts";
import { claimPaymentEvent, settlePaymentEvent } from "../_shared/paymentEvents.ts";
import { grantCreditAddonIdempotent } from "../_shared/creditAddonFulfillment.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const log = (step: string, details?: any) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[STRIPE-WEBHOOK] ${step}${d}`);
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // Registro central do aviso — visível no catch para gravar o motivo real.
  let eventRowId: string | null = null;
  let eventClient: any = null;

  try {
    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
      apiVersion: "2025-04-30.basil",
    });

    const body = await req.text();
    const signature = req.headers.get("stripe-signature");
    const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");

    if (!webhookSecret) {
      console.error("[STRIPE-WEBHOOK] STRIPE_WEBHOOK_SECRET not configured");
      return new Response("Server misconfiguration", { status: 500 });
    }
    if (!signature) {
      return new Response("Missing stripe-signature", { status: 400 });
    }

    let event: Stripe.Event;
    try {
      event = await stripe.webhooks.constructEventAsync(body, signature, webhookSecret);
    } catch (err) {
      console.error("[STRIPE-WEBHOOK] Signature verification failed", (err as Error).message);
      return new Response("Invalid signature", { status: 401 });
    }

    log("Event received", { type: event.type, id: event.id });

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Portão de idempotência: retentativa do Stripe nunca repete efeito.
    eventClient = supabase;
    const claim = await claimPaymentEvent(supabase, {
      provider: "stripe",
      eventId: event.id,
      eventType: event.type,
      payload: { type: event.type, created: event.created },
    });
    if (!claim.fresh) {
      log("Duplicate event ignored", { id: event.id, type: event.type });
      return new Response(JSON.stringify({ received: true, duplicate: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    eventRowId = claim.rowId;


    // Helper: resolve plan_key from subscription's current price_id via stripe_config
    async function resolvePlanKey(subscription: Stripe.Subscription): Promise<string | null> {
      const priceId = subscription.items?.data?.[0]?.price?.id;
      log("resolvePlanKey", { priceId });
      if (!priceId) return subscription.metadata?.plan_key || null;

      const { data } = await supabase
        .from("stripe_config")
        .select("plan_key")
        .eq("stripe_price_id", priceId)
        .maybeSingle();

      if (data?.plan_key) {
        log("resolvePlanKey found in stripe_config", { plan_key: data.plan_key });
        return data.plan_key;
      }

      // Fallback to metadata
      const fallback = subscription.metadata?.plan_key || null;
      log("resolvePlanKey fallback to metadata", { plan_key: fallback });
      return fallback;
    }

    // Helper: check if the subscription belongs to this project by verifying price_id in stripe_config
    async function isOurSubscription(subscription: Stripe.Subscription): Promise<boolean> {
      const priceId = subscription.items?.data?.[0]?.price?.id;
      if (!priceId) return false;

      const { data } = await supabase
        .from("stripe_config")
        .select("id")
        .eq("stripe_price_id", priceId)
        .maybeSingle();

      return !!data;
    }

    // Helper: resolve orgId from metadata, stripe_subscription_id, or stripe_customer_id
    async function resolveOrgId(
      metadata: Record<string, string>,
      subscriptionId?: string,
      customerId?: string
    ): Promise<string | null> {
      // 1. Try metadata
      if (metadata?.organization_id) {
        log("resolveOrgId from metadata", { orgId: metadata.organization_id });
        return metadata.organization_id;
      }

      // 2. Try stripe_subscription_id
      if (subscriptionId) {
        const { data } = await supabase
          .from("organizations")
          .select("id")
          .eq("stripe_subscription_id", subscriptionId)
          .maybeSingle();
        if (data?.id) {
          log("resolveOrgId from stripe_subscription_id", { orgId: data.id });
          return data.id;
        }
      }

      // 3. Try stripe_customer_id
      if (customerId) {
        const { data } = await supabase
          .from("organizations")
          .select("id")
          .eq("stripe_customer_id", customerId)
          .maybeSingle();
        if (data?.id) {
          log("resolveOrgId from stripe_customer_id", { orgId: data.id });
          return data.id;
        }
      }

      log("resolveOrgId: could not find org");
      return null;
    }

    // Helper: enqueue farewell_immediate parent event for the lifecycle orchestrator.
    // Idempotent via unique (user_id, moment_type, period_key, channel) — same
    // subscription cancellation will never produce two events.
    async function enqueueFarewellImmediate(
      sb: any,
      orgId: string,
      subscriptionId: string
    ): Promise<void> {
      try {
        // Owner of the org receives the farewell. For couple/team plans this is
        // the account holder — partners aren't pinged on cancellation.
        const { data: org } = await sb
          .from("organizations")
          .select("created_by, created_at")
          .eq("id", orgId)
          .maybeSingle();

        const userId = org?.created_by as string | undefined;
        if (!userId) {
          log("enqueueFarewellImmediate: no created_by, skipping", { orgId });
          return;
        }

        // Compute relationship age (months_total) — used by template copy.
        let monthsTotal = 0;
        if (org?.created_at) {
          const ms = Date.now() - new Date(org.created_at).getTime();
          monthsTotal = Math.max(0, Math.floor(ms / (1000 * 60 * 60 * 24 * 30)));
        }

        // Count realized dreams for the optional stat line.
        const { count: dreamsCount } = await sb
          .from("goals")
          .select("id", { count: "exact", head: true })
          .eq("organization_id", orgId)
          .eq("is_completed", true);

        // Fetch first name for personalized copy.
        const { data: profile } = await sb
          .from("profiles")
          .select("full_name")
          .eq("id", userId)
          .maybeSingle();

        const firstName = profile?.full_name
          ? String(profile.full_name).trim().split(/\s+/)[0]
          : null;

        // Fato da jornada: a despedida fala do que a pessoa construiu.
        const journey = await collectFarewellJourneyFacts(sb, orgId);


        const { error: insertErr } = await sb
          .from("lifecycle_events")
          .insert({
            user_id: userId,
            organization_id: orgId,
            moment_type: "farewell_immediate",
            // period_key = subscriptionId garante 1 farewell por cancelamento.
            period_key: subscriptionId,
            channel: "orchestrated",
            status: "queued",
            scheduled_for: new Date().toISOString(),
            payload: {
              first_name: firstName,
              months_total: monthsTotal,
              dreams_realized_count: dreamsCount ?? 0,
              entries_count: journey.entries_count,
              top_category: journey.top_category,
              year: new Date().getFullYear(),
              cancelled_subscription_id: subscriptionId,
            },
          });

        if (insertErr) {
          // Conflict (duplicate) is fine — webhook may retry.
          if (insertErr.code === "23505") {
            log("enqueueFarewellImmediate: already queued (idempotent)", { orgId, subscriptionId });
          } else {
            log("enqueueFarewellImmediate: insert failed", { orgId, error: insertErr.message });
          }
          return;
        }

        log("enqueueFarewellImmediate: queued", { userId, orgId, subscriptionId, monthsTotal, dreamsCount });
      } catch (e: any) {
        // Never block the webhook on lifecycle failure.
        log("enqueueFarewellImmediate: unexpected error", { error: e?.message });
      }
    }

    // Helper: revert couple org to individual when leaving pf_casal
    async function revertCoupleIfNeeded(orgId: string, planKey: string | null) {
      if (planKey === "pf_casal") return; // staying on couple plan

      const { data: currentOrg } = await supabase
        .from("organizations")
        .select("type, created_by")
        .eq("id", orgId)
        .single();

      if (!currentOrg || currentOrg.type !== "couple") return;

      log("revertCoupleIfNeeded: reverting couple→individual", { orgId });

      // Update org type
      await supabase
        .from("organizations")
        .update({ type: "individual" })
        .eq("id", orgId);

      // Find all profiles in this org except the creator
      const ownerId = currentOrg.created_by;
      if (ownerId) {
        const { data: members } = await supabase
          .from("profiles")
          .select("user_id")
          .eq("organization_id", orgId)
          .neq("user_id", ownerId);

        if (members && members.length > 0) {
          for (const member of members) {
            // Unlink partner from org
            await supabase
              .from("profiles")
              .update({ organization_id: null })
              .eq("user_id", member.user_id)
              .eq("organization_id", orgId);

            // Remove partner's org_owner role for this org
            await supabase
              .from("user_roles")
              .delete()
              .eq("user_id", member.user_id)
              .eq("role", "org_owner");

            log("revertCoupleIfNeeded: unlinked partner", { userId: member.user_id, orgId });
          }
        }
      }
    }

    const getMetadata = (obj: any) => obj?.metadata || {};

    switch (event.type) {
      // Linha do tempo do checkout: página venceu ou pagamento assíncrono falhou.
      case "checkout.session.expired":
      case "checkout.session.async_payment_failed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const meta = getMetadata(session);
        if (meta.project !== "axia") break;
        let declineReason: string | null = null;
        if (session.payment_intent) {
          try {
            const pi = await stripe.paymentIntents.retrieve(session.payment_intent as string);
            const e = pi.last_payment_error;
            declineReason = e?.decline_code || e?.code || e?.message || null;
          } catch (_e) { /* best-effort */ }
        }
        await supabase.from("funnel_events").insert({
          organization_id: meta.organization_id || null,
          user_id: meta.user_id || null,
          event_type: event.type === "checkout.session.expired" ? "checkout_expired" : "checkout_payment_failed",
          metadata: {
            session_id: session.id,
            plan_key: meta.plan_key || null,
            amount_cents: session.amount_total ?? null,
            payment_status: session.payment_status,
            decline_reason: declineReason,
          },
        });
        log(event.type, { orgId: meta.organization_id, sessionId: session.id });
        break;
      }
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const meta = getMetadata(session);
        if (meta.project !== "axia") break;

        if (meta.kind === "credit_addon") {
          if (session.payment_status !== "paid") {
            log("checkout.session.completed credit_addon not paid yet", { sessionId: session.id, status: session.payment_status });
            break;
          }
          const orgId = meta.organization_id;
          const userId = meta.user_id || "00000000-0000-0000-0000-000000000000";
          const packKey = meta.pack_key || "pack_1000";
          if (!orgId) {
            log("checkout.session.completed credit_addon missing orgId", { sessionId: session.id });
            break;
          }
          const granted = await grantCreditAddonIdempotent(supabase, {
            organizationId: orgId,
            userId,
            packKey,
            paymentId: session.id,
            provider: "stripe",
            amountPaidBrl: typeof session.amount_total === "number" ? session.amount_total / 100 : undefined,
          });
          log("checkout.session.completed credit_addon fulfilled", {
            orgId,
            sessionId: session.id,
            packKey,
            ...granted,
          });
          break;
        }

        const subscriptionId = session.subscription as string;
        const orgId = meta.organization_id;

        if (orgId && subscriptionId) {
          const sub = await stripe.subscriptions.retrieve(subscriptionId);
          const planKey = await resolvePlanKey(sub);

          log("checkout.session.completed", { orgId, planKey, subscriptionId });

          // 1.2 — read previous state so we can detect PIX→Stripe migration and audit-log the transition.
          const { data: prevOrg } = await supabase
            .from("organizations")
            .select("plan_status, trial_expires_at, stripe_subscription_id")
            .eq("id", orgId)
            .maybeSingle();
          const prevStatus = prevOrg?.plan_status ?? null;
          const prevExpiresAt = prevOrg?.trial_expires_at ?? null;

          const updatePayload: Record<string, any> = {
            stripe_subscription_id: subscriptionId,
            plan_status: planKey || "pf_essencial",
            // Cartão passa a ser a fonte única de cobrança desta org.
            payment_provider: "stripe",
            trial_expires_at: null,
            stripe_current_period_end: sub.current_period_end
              ? new Date((sub.current_period_end as number) * 1000).toISOString()
              : null,
            expired_at: null,
            data_deletion_scheduled_at: null,
          };
          if (planKey === "pf_casal") {
            updatePayload.type = "couple";
            log("checkout: migrating org to couple", { orgId });
          }
          await supabase.from("organizations").update(updatePayload).eq("id", orgId);

          // 1.2 — cancel any lingering pending PIX (webhook competition guard).
          const { data: cancelledPix } = await supabase
            .from("pix_payments")
            .update({ status: "cancelled" })
            .eq("organization_id", orgId)
            .eq("status", "pending")
            .or("addon_type.is.null,addon_type.eq.subscription")
            .select("id");
          if (cancelledPix?.length) {
            log("checkout: cancelled lingering PIX", { count: cancelledPix.length, orgId });
          }

          // Record in payment_history (unified payment ledger)
          const resolved = await resolveLatestSubscriptionCharge(stripe, subscriptionId);
          log("checkout: resolved charge", {
            chargeId: resolved.chargeId,
            paymentIntentId: resolved.paymentIntentId,
            invoiceId: resolved.invoiceId,
          });

          await supabase.from("payment_history").upsert(
            {
              organization_id: orgId,
              user_id: meta.user_id || "00000000-0000-0000-0000-000000000000",
              payment_method: "stripe",
              payment_type: "subscription",
              amount: resolved.amountPaidCents / 100,
              external_payment_id:
                resolved.chargeId ||
                resolved.paymentIntentId ||
                resolved.invoiceId ||
                subscriptionId,
            },
            { onConflict: "external_payment_id,payment_type", ignoreDuplicates: true },
          );
          log("payment_history recorded (stripe)", { orgId, amount: resolved.amountPaidCents / 100 });

          // Send plan-confirmed email
          const { data: orgOwnerProfile } = await supabase
            .from("profiles")
            .select("user_id")
            .eq("organization_id", orgId)
            .limit(1)
            .maybeSingle();
          let ownerEmailForAdmin: string | null = null;
          if (orgOwnerProfile?.user_id) {
            const { data: { user: ownerUser } } = await supabase.auth.admin.getUserById(orgOwnerProfile.user_id);
            if (ownerUser?.email) {
              ownerEmailForAdmin = ownerUser.email;
              await sendAppEmail({
                  templateName: "plan-confirmed",
                  recipientEmail: ownerUser.email,
                  idempotencyKey: `plan-confirmed-${subscriptionId}`,
                  templateData: { planName: planKey || "Essencial" },
                });
            }
          }

          // Admin notification — nova assinatura (cartão) via porta única
          // `notifyAdmin` → template `admin-subscription-event` (mesmo formato
          // usado pra renewed/upgrade/downgrade/cancelled/dispute).
          await notifyAdmin(supabase, {
            eventType: "new_subscription",
            orgId,
            planKey,
            paymentMethod: "stripe",
            amount: resolved.amountPaidCents / 100,
            idempotencyKey: `admin-newsub-stripe-${subscriptionId}`,
          });


          // Was this a PIX → Stripe migration? Signal admin explicitly.
          const wasPixMigration =
            !!prevExpiresAt && (!prevOrg?.stripe_subscription_id || prevOrg.stripe_subscription_id === null);
          if (wasPixMigration) {
            await notifyAdmin(supabase, {
              // Troca de meio de pagamento não é upgrade de plano.
              eventType: "plan_change",
              orgId,
              planKey,
              previousPlan: prevStatus,
              paymentMethod: "stripe",
              reason: "migrated_from_pix",
              idempotencyKey: `admin-migrate-pix-to-stripe-${subscriptionId}`,
            });
          }

          // 3.2 — audit
          await logPlanChange(supabase, {
            orgId,
            previousStatus: prevStatus,
            newStatus: planKey || "pf_essencial",
            previousExpiresAt: prevExpiresAt,
            newExpiresAt: null,
            reasonPreset: wasPixMigration ? "migrated_to_stripe" : "stripe_new",
            reasonNote: `subscription=${subscriptionId}`,
          });

          // Revert couple if leaving pf_casal
          await revertCoupleIfNeeded(orgId, planKey);

          // 2.3-parity — extracted referral flow (used by both Stripe + PIX).
          await processReferralReward(supabase, orgId);
        }
        break;
      }


      case "customer.subscription.updated": {
        const subscription = event.data.object as Stripe.Subscription;
        const meta = getMetadata(subscription);

        // Instead of requiring meta.project === "axia", check if price_id is ours
        const ours = meta.project === "axia" || await isOurSubscription(subscription);
        if (!ours) {
          log("subscription.updated: not our subscription, skipping");
          break;
        }

        const planKey = await resolvePlanKey(subscription);
        const orgId = await resolveOrgId(
          meta,
          subscription.id,
          subscription.customer as string
        );

        log("subscription.updated", { orgId, planKey, status: subscription.status });

        if (orgId) {
          // Read previous state to detect first-time transitions and downgrades.
          const { data: prevOrg } = await supabase
            .from("organizations")
            .select("plan_status")
            .eq("id", orgId)
            .maybeSingle();
          const prevStatus: string | null = prevOrg?.plan_status ?? null;

          const statusMap: Record<string, string> = {
            active: planKey || "pf_essencial",
            trialing: planKey || "pf_essencial",
            past_due: "suspended",
            canceled: "suspended",
            unpaid: "suspended",
          };

          const newStatus = statusMap[subscription.status] || planKey || "pf_essencial";

          const periodEndTs = (subscription as any).current_period_end as number | null;

          // Sincronia de provedor: se a org já migrou para PIX e está paga,
          // um evento residual do cartão antigo não pode suspendê-la.
          const providerOrg = await fetchProviderOrg(supabase, orgId);
          if (newStatus === "suspended" && isCoveredByPix(providerOrg)) {
            log("subscription.updated: ignorado, org coberta por PIX", { orgId, status: subscription.status });
            await logPlanChange(supabase, {
              orgId,
              previousStatus: prevStatus,
              newStatus: prevStatus ?? "unknown",
              reasonPreset: "stripe_event_ignored_pix_active",
              reasonNote: `subscription=${subscription.id} status=${subscription.status}`,
            });
            break;
          }

          await supabase
            .from("organizations")
            .update({
              plan_status: newStatus,
              stripe_subscription_id: subscription.id,
              payment_provider: newStatus === "suspended" ? "none" : "stripe",
              stripe_current_period_end: periodEndTs ? new Date(periodEndTs * 1000).toISOString() : null,
            })
            .eq("id", orgId);

          log("subscription.updated: org updated", { orgId, newStatus, prevStatus });

          // Revert couple if leaving pf_casal
          await revertCoupleIfNeeded(orgId, planKey);

          // Valor REAL da assinatura em jogo (centavos → BRL). Sem isso o e-mail
          // interno imprimia "R$ 0,00" numa cobrança que não era de zero real.
          const subItem = (subscription as any).items?.data?.[0];
          const subUnitCents = subItem?.price?.unit_amount as number | undefined;
          const subAmount = Number.isFinite(subUnitCents) ? (subUnitCents as number) / 100 : undefined;
          const subInterval = subItem?.price?.recurring?.interval as string | undefined;
          const subBillingPeriod = subInterval === "year" ? "annual" : subInterval === "month" ? "monthly" : undefined;

          // C1 + C10: first flip to suspended → schedule expiration + notify.
          if (newStatus === "suspended" && prevStatus !== "suspended") {
            await scheduleOrgExpiration(supabase, orgId, { source: "subscription.updated" });
            await notifyPaymentFailed(supabase, {
              orgId,
              reason: `subscription_${subscription.status}`,
              subscriptionId: subscription.id,
              planKey: prevStatus,
              amount: subAmount,
              billingPeriod: subBillingPeriod,
            });
            await logPlanChange(supabase, {
              orgId,
              previousStatus: prevStatus,
              newStatus,
              reasonPreset: `stripe_${subscription.status}`,
              reasonNote: `subscription=${subscription.id}`,
            });
          }

          // C12: mudança real de plano. Apelido (`pf_casal` ≡ `casal`) NÃO é
          // notícia — `resolvePlanChange` devolve null e nada é enviado.
          // Direção sai da grade/preço, nunca de comparação alfabética.
          if (
            newStatus !== "suspended" &&
            prevStatus &&
            prevStatus !== "suspended" &&
            prevStatus !== "expired_trial" &&
            prevStatus !== "trial" &&
            prevStatus !== newStatus
          ) {
            const direction = resolvePlanChange(prevStatus, newStatus);
            if (!direction) {
              await logPlanChange(supabase, {
                orgId,
                previousStatus: prevStatus,
                newStatus,
                reasonPreset: "stripe_alias_rewrite",
                reasonNote: `subscription=${subscription.id}`,
              });
            } else {
              await notifyAdmin(supabase, {
                eventType: direction,
                orgId,
                planKey: newStatus,
                previousPlan: prevStatus,
                paymentMethod: "stripe",
                amount: subAmount,
                billingPeriod: subBillingPeriod,
                idempotencyKey: `admin-planchange-${subscription.id}-${newStatus}`,
              });
              await logPlanChange(supabase, {
                orgId,
                previousStatus: prevStatus,
                newStatus,
                reasonPreset: `stripe_${direction}`,
                reasonNote: `subscription=${subscription.id}`,
              });
            }
          }

          // Bloco F — cancelamento voluntário via Customer Portal:
          // subscription ainda ativa, mas com `cancel_at_period_end=true`.
          // Notifica user (email + WA + in-app) e audita como voluntary_cancel.
          // Farewell dispara depois em `subscription.deleted` (fim do ciclo).
          const cancelAtTs = (subscription as any).cancel_at as number | null;
          if (
            (subscription as any).cancel_at_period_end === true &&
            subscription.status === "active" &&
            cancelAtTs
          ) {
            const cancelAtIso = new Date(cancelAtTs * 1000).toISOString();
            await notifyCancellationScheduled(supabase, {
              orgId,
              subscriptionId: subscription.id,
              cancelAt: cancelAtIso,
              planKey: newStatus,
            });
            await logPlanChange(supabase, {
              orgId,
              previousStatus: prevStatus,
              newStatus,
              reasonPreset: "voluntary_cancel",
              reasonNote: `subscription=${subscription.id} cancel_at=${cancelAtIso}`,
            });
          }
        }
        break;
      }


      case "customer.subscription.deleted": {
        const subscription = event.data.object as Stripe.Subscription;
        const meta = getMetadata(subscription);

        const ours = meta.project === "axia" || await isOurSubscription(subscription);
        if (!ours) {
          log("subscription.deleted: not our subscription, skipping");
          break;
        }

        const orgId = await resolveOrgId(
          meta,
          subscription.id,
          subscription.customer as string
        );

        log("subscription.deleted", { orgId });

        if (orgId) {
          const prevOrg = await fetchProviderOrg(supabase, orgId);

          // Migração cartão → PIX: o cancelamento é o FIM do ciclo antigo,
          // não uma perda de acesso. Quem paga hoje é o PIX.
          if (isCoveredByPix(prevOrg)) {
            log("subscription.deleted: ignorado, org migrada para PIX", { orgId });
            await supabase
              .from("organizations")
              .update({ stripe_subscription_id: null, stripe_current_period_end: null })
              .eq("id", orgId);
            await logPlanChange(supabase, {
              orgId,
              previousStatus: prevOrg?.plan_status ?? null,
              newStatus: prevOrg?.plan_status ?? "unknown",
              reasonPreset: "stripe_closed_after_pix_migration",
              reasonNote: `subscription=${subscription.id}`,
            });
            break;
          }

          await supabase
            .from("organizations")
            .update({
              plan_status: "suspended",
              stripe_subscription_id: null,
              stripe_current_period_end: null,
              payment_provider: "none",
            })
            .eq("id", orgId);

          await scheduleOrgExpiration(supabase, orgId, { source: "subscription.deleted" });
          log("subscription.deleted: org suspended + retention scheduled", { orgId });

          await enqueueFarewellImmediate(supabase, orgId, subscription.id);

          await notifyPaymentFailed(supabase, {
            orgId,
            reason: "subscription_deleted",
            subscriptionId: subscription.id,
          });
          await notifyAdmin(supabase, {
            eventType: "cancelled",
            orgId,
            paymentMethod: "stripe",
            reason: "subscription_deleted",
            idempotencyKey: `admin-cancelled-${subscription.id}`,
          });
          await logPlanChange(supabase, {
            orgId,
            previousStatus: prevOrg?.plan_status ?? null,
            newStatus: "suspended",
            reasonPreset: "stripe_cancelled",
            reasonNote: `subscription=${subscription.id}`,
          });
        }
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        const subscriptionId = invoice.subscription as string | null;

        // Bloco 1.2 — invoice.subscription_details is often null; fall back
        // to retrieving the subscription and checking isOurSubscription().
        let orgId: string | null = null;
        let planKey: string | null = null;
        try {
          if (subscriptionId) {
            const sub = await stripe.subscriptions.retrieve(subscriptionId);
            const ours = (sub.metadata?.project === "axia") || await isOurSubscription(sub);
            if (!ours) {
              log("invoice.payment_failed: not our subscription, skipping");
              break;
            }
            orgId = await resolveOrgId(sub.metadata as any, subscriptionId, sub.customer as string);
            planKey = await resolvePlanKey(sub);
          } else {
            const meta = getMetadata(invoice.subscription_details);
            if (meta.project !== "axia") break;
            orgId = meta.organization_id;
          }
        } catch (e) {
          log("invoice.payment_failed: sub retrieve failed", { error: (e as Error).message });
          break;
        }

        if (orgId) {
          // Soft dunning (Gap D): if Stripe will retry (next_payment_attempt != null),
          // warn without suspending. Only suspend when Stripe is done retrying.
          const nextAttempt = (invoice as any).next_payment_attempt as number | null;
          const attemptCount = (invoice as any).attempt_count as number | undefined;
          const willRetry = !!nextAttempt;

          if (willRetry) {
            log("invoice.payment_failed: soft dunning (will retry)", { orgId, nextAttempt, attemptCount });
            await notifyPaymentRetrying(supabase, {
              orgId,
              invoiceId: invoice.id,
              subscriptionId: subscriptionId || undefined,
              amount: (invoice.amount_due ?? 0) / 100,
              planKey,
              attemptCount: attemptCount ?? 1,
              nextAttemptAt: nextAttempt,
            });
            break;
          }

          // Final failure — Stripe exhausted retries. Suspend + notify.
          const prev = await fetchProviderOrg(supabase, orgId);

          // Fatura do ciclo antigo do cartão não derruba quem já paga por PIX.
          if (isCoveredByPix(prev)) {
            log("invoice.payment_failed: ignorado, org coberta por PIX", { orgId });
            break;
          }

          await supabase
            .from("organizations")
            .update({ plan_status: "suspended", payment_provider: "none" })
            .eq("id", orgId);

          log("invoice.payment_failed: org suspended (final)", { orgId });

          if (prev?.plan_status !== "suspended") {
            await scheduleOrgExpiration(supabase, orgId, { source: "invoice.payment_failed" });
            await notifyPaymentFailed(supabase, {
              orgId,
              reason: "invoice_payment_failed",
              subscriptionId: subscriptionId || undefined,
              invoiceId: invoice.id,
              amount: (invoice.amount_due ?? 0) / 100,
              planKey: planKey ?? prev?.plan_status ?? null,
            });
            await logPlanChange(supabase, {
              orgId,
              previousStatus: prev?.plan_status ?? null,
              newStatus: "suspended",
              reasonPreset: "stripe_invoice_failed",
              reasonNote: `invoice=${invoice.id}`,
            });
          }
        }
        break;
      }

      case "invoice.payment_succeeded": {
        // C2: recurring renewal charges land here. First checkout is also here
        // but the payment_history upsert dedups by external_payment_id.
        const invoice = event.data.object as Stripe.Invoice;
        const subscriptionId = invoice.subscription as string | null;
        if (!subscriptionId) {
          log("invoice.payment_succeeded: no subscription, skipping");
          break;
        }

        // Only ours
        try {
          const sub = await stripe.subscriptions.retrieve(subscriptionId);
          const ours = (sub.metadata?.project === "axia") || await isOurSubscription(sub);
          if (!ours) break;

          const planKey = await resolvePlanKey(sub);
          const orgId = await resolveOrgId(sub.metadata as any, subscriptionId, sub.customer as string);
          if (!orgId) {
            log("invoice.payment_succeeded: org not resolved", { subscriptionId });
            break;
          }

          const chargeId = (invoice as any).charge as string | null;
          const paymentIntentId = (invoice as any).payment_intent as string | null;
          const externalId = chargeId || paymentIntentId || invoice.id || subscriptionId;

          const { data: ownerProfile } = await supabase
            .from("profiles")
            .select("user_id")
            .eq("organization_id", orgId)
            .limit(1)
            .maybeSingle();

          await supabase.from("payment_history").upsert(
            {
              organization_id: orgId,
              user_id: ownerProfile?.user_id || "00000000-0000-0000-0000-000000000000",
              payment_method: "stripe",
              payment_type: "subscription",
              amount: (invoice.amount_paid ?? 0) / 100,
              external_payment_id: externalId,
            },
            { onConflict: "external_payment_id,payment_type", ignoreDuplicates: true },
          );

          // Recurring renewals (billing_reason = subscription_cycle) → user recibo + admin.
          if ((invoice as any).billing_reason === "subscription_cycle") {
            const billingPeriod =
              sub.items?.data?.[0]?.price?.recurring?.interval === "year" ? "annual" : "monthly";
            await notifyRenewalConfirmed(supabase, {
              orgId,
              planKey,
              amount: (invoice.amount_paid ?? 0) / 100,
              paymentMethod: "stripe",
              billingPeriod,
              externalId,
            });
            await notifyAdmin(supabase, {
              eventType: "renewed",
              orgId,
              planKey,
              paymentMethod: "stripe",
              amount: (invoice.amount_paid ?? 0) / 100,
              idempotencyKey: `admin-renewed-${externalId}`,
            });
            await logPlanChange(supabase, {
              orgId,
              previousStatus: planKey,
              newStatus: planKey || "pf_essencial",
              reasonPreset: "stripe_renewed",
              reasonNote: `invoice=${invoice.id}`,
            });
          }

          log("invoice.payment_succeeded: ledger + admin", { orgId, externalId });
        } catch (e) {
          log("invoice.payment_succeeded: error", { subscriptionId, error: (e as Error).message });
        }
        break;
      }


      case "invoice.upcoming": {
        // C9: heads-up ~7 days before renewal so users can update card.
        const invoice = event.data.object as Stripe.Invoice;
        const subscriptionId = invoice.subscription as string | null;
        if (!subscriptionId) break;
        try {
          const sub = await stripe.subscriptions.retrieve(subscriptionId);
          const ours = (sub.metadata?.project === "axia") || await isOurSubscription(sub);
          if (!ours) break;
          const orgId = await resolveOrgId(sub.metadata as any, subscriptionId, sub.customer as string);
          if (!orgId) break;
          const planKey = await resolvePlanKey(sub);
          const daysUntil = Math.max(
            0,
            Math.ceil(((invoice.next_payment_attempt || 0) * 1000 - Date.now()) / (1000 * 60 * 60 * 24)),
          ) || 7;
          await notifyRenewalUpcoming(supabase, {
            orgId,
            daysUntil,
            amount: (invoice.amount_due ?? 0) / 100,
            planKey,
            subscriptionId,
          });
        } catch (e) {
          log("invoice.upcoming: error", { error: (e as Error).message });
        }
        break;
      }

      case "customer.subscription.trial_will_end": {
        // Stub for future Stripe-managed trials; Axia trials live in DB.
        log("subscription.trial_will_end received (no-op)");
        break;
      }

      case "charge.dispute.created": {
        // C11: alert admin, keep access active until dispute closes.
        // Bloco 1.3 — dispute.charge is a STRING (charge id), not object.
        // Fall back to charge retrieve when dispute.customer isn't set.
        const dispute = event.data.object as any;
        let customerId: string | null = dispute.customer || null;
        if (!customerId && typeof dispute.charge === "string") {
          try {
            const ch = await stripe.charges.retrieve(dispute.charge);
            customerId = (ch.customer as string) || null;
          } catch (e) {
            log("charge.dispute.created: charge retrieve failed", { error: (e as Error).message });
          }
        }
        if (!customerId) break;
        const { data: dOrg } = await supabase
          .from("organizations")
          .select("id, plan_status")
          .eq("stripe_customer_id", customerId)
          .maybeSingle();
        if (dOrg?.id) {
          await notifyAdmin(supabase, {
            eventType: "dispute_opened",
            orgId: dOrg.id,
            planKey: dOrg.plan_status,
            paymentMethod: "stripe",
            amount: (dispute.amount ?? 0) / 100,
            reason: dispute.reason,
            idempotencyKey: `admin-dispute-open-${dispute.id}`,
            extra: { dispute_id: dispute.id, charge: dispute.charge },
          });
        }
        break;
      }

      case "charge.dispute.closed": {
        const dispute = event.data.object as any;
        let customerId: string | null = dispute.customer || null;
        if (!customerId && typeof dispute.charge === "string") {
          try {
            const ch = await stripe.charges.retrieve(dispute.charge);
            customerId = (ch.customer as string) || null;
          } catch (e) {
            log("charge.dispute.closed: charge retrieve failed", { error: (e as Error).message });
          }
        }
        if (!customerId) break;
        const { data: dOrg } = await supabase
          .from("organizations")
          .select("id, plan_status")
          .eq("stripe_customer_id", customerId)
          .maybeSingle();
        if (dOrg?.id) {
          if (dispute.status === "lost") {
            await supabase
              .from("organizations")
              .update({ plan_status: "suspended", stripe_subscription_id: null })
              .eq("id", dOrg.id);
            await scheduleOrgExpiration(supabase, dOrg.id, { source: "dispute_lost" });
            await enqueueFarewellShared(supabase, dOrg.id, `dispute-${dispute.id}`);
            await logPlanChange(supabase, {
              orgId: dOrg.id,
              previousStatus: dOrg.plan_status,
              newStatus: "suspended",
              reasonPreset: "dispute_lost",
              reasonNote: `dispute=${dispute.id}`,
            });
          }
          await notifyAdmin(supabase, {
            eventType: "dispute_lost",
            orgId: dOrg.id,
            planKey: dOrg.plan_status,
            paymentMethod: "stripe",
            amount: (dispute.amount ?? 0) / 100,
            reason: `dispute_${dispute.status}`,
            idempotencyKey: `admin-dispute-closed-${dispute.id}`,
            extra: { dispute_id: dispute.id, status: dispute.status },
          });
        }
        break;
      }

      case "charge.refunded": {
        const charge = event.data.object as any;
        const customerId = charge.customer as string;

        if (!customerId) {
          log("charge.refunded: no customer id, skipping");
          break;
        }

        const { data: refundOrg } = await supabase
          .from("organizations")
          .select("id, plan_status")
          .eq("stripe_customer_id", customerId)
          .maybeSingle();

        if (refundOrg?.id) {
          await supabase
            .from("refund_requests")
            .update({ status: "completed" })
            .eq("organization_id", refundOrg.id)
            .eq("status", "requested");

          // Estorno do ciclo antigo no cartão não tira o acesso de quem já
          // está pago por PIX — só encerra o vínculo com o Stripe.
          const refundProviderOrg = await fetchProviderOrg(supabase, refundOrg.id);
          if (isCoveredByPix(refundProviderOrg)) {
            log("charge.refunded: acesso mantido, org coberta por PIX", { orgId: refundOrg.id });
            await supabase
              .from("organizations")
              .update({ stripe_subscription_id: null, stripe_current_period_end: null })
              .eq("id", refundOrg.id);
            break;
          }

          await supabase
            .from("organizations")
            .update({
              plan_status: "suspended",
              stripe_subscription_id: null,
              stripe_current_period_end: null,
              payment_provider: "none",
            })
            .eq("id", refundOrg.id);

          await scheduleOrgExpiration(supabase, refundOrg.id, { source: "charge.refunded" });
          log("charge.refunded: org suspended + retention scheduled", { orgId: refundOrg.id });

          // Bloco 2.2 — enqueue farewell lifecycle on refund (parity with cancellation).
          await enqueueFarewellShared(supabase, refundOrg.id, `stripe-refund-${charge.id}`);

          await notifyRefundConfirmed(supabase, {
            orgId: refundOrg.id,
            chargeId: charge.id,
            amount: (charge.amount_refunded ?? charge.amount ?? 0) / 100,
            paymentMethod: "stripe",
          });
          await logPlanChange(supabase, {
            orgId: refundOrg.id,
            previousStatus: refundOrg.plan_status,
            newStatus: "suspended",
            reasonPreset: "refund_stripe",
            reasonNote: `charge=${charge.id}`,
          });
          try {
            await supabase
              .from("payment_history")
              .update({ refund_status: "refunded", refund_id: charge.id })
              .eq("organization_id", refundOrg.id)
              .eq("external_payment_id", charge.id);
          } catch (e) {
            log("payment_history refund mark failed", { error: (e as Error).message });
          }
        } else {
          log("charge.refunded: no org found for customer", { customerId });
        }
        break;
      }


      case "customer.source.expiring":
      case "payment_method.updated": {
        // Card expiring soon — proactive warning ~30d before expiry so next renewal doesn't fail.
        const src = event.data.object as any;
        const customerId = (src.customer as string) || null;
        if (!customerId) break;
        try {
          const { data: expOrg } = await supabase
            .from("organizations")
            .select("id, plan_status")
            .eq("stripe_customer_id", customerId)
            .maybeSingle();
          if (!expOrg?.id) break;

          // For payment_method.updated: only fire if card expiry is within the next 45 days.
          if (event.type === "payment_method.updated") {
            const card = src.card as any;
            if (!card?.exp_month || !card?.exp_year) break;
            const expiryTs = new Date(card.exp_year, card.exp_month, 0).getTime();
            const daysToExpiry = Math.ceil((expiryTs - Date.now()) / (1000 * 60 * 60 * 24));
            if (daysToExpiry > 45 || daysToExpiry < 0) break;
          }

          const card = (src.card as any) || src;
          await notifyCardExpiring(supabase, {
            orgId: expOrg.id,
            last4: card?.last4 ?? null,
            brand: card?.brand ?? null,
            expMonth: card?.exp_month ?? null,
            expYear: card?.exp_year ?? null,
            sourceId: src.id,
          });
        } catch (e) {
          log("card.expiring: error", { error: (e as Error).message });
        }
        break;
      }

      default:
        log(`Unhandled event type: ${event.type}`);
    }

    await settlePaymentEvent(supabase, eventRowId, "processed");
    return new Response(JSON.stringify({ received: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Webhook error:", message);
    // O 400 é o mecanismo oficial de retentativa do Stripe e continua.
    // O que muda: a falha fica registrada e rastreável em payment_events,
    // e a retentativa não duplica efeito por causa do portão acima.
    if (eventClient) {
      await settlePaymentEvent(eventClient, eventRowId, "failed", {
        failureReason: message,
      });
    }
    return new Response(JSON.stringify({ error: message }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
