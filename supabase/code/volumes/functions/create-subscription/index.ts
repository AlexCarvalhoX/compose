import Stripe from "https://esm.sh/stripe@18.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { logPlanChange } from "../_shared/adminAuditLog.ts";
import { resolveAllowedRedirectUrl } from "../_shared/allowedOrigins.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
      apiVersion: "2025-04-30.basil",
    });

    const serviceClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Validate user
    const token = req.headers.get("Authorization")?.replace("Bearer ", "");
    if (!token) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: userData, error: userError } = await serviceClient.auth.getUser(token);
    if (userError || !userData?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userId = userData.user.id;
    const userEmail = userData.user.email;

    const { data: profile } = await serviceClient
      .from("profiles")
      .select("organization_id")
      .eq("user_id", userId)
      .single();

    if (!profile?.organization_id) {
      return new Response(JSON.stringify({ error: "No organization found" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { plan_key, billing_period, success_url, cancel_url, promo_code, referral_code } = await req.json();
    const period = billing_period || "monthly";

    // Get stripe price for this plan + billing period
    const { data: stripeConfig } = await serviceClient
      .from("stripe_config")
      .select("stripe_price_id")
      .eq("plan_key", plan_key)
      .eq("billing_period", period)
      .single();

    if (!stripeConfig?.stripe_price_id) {
      return new Response(JSON.stringify({ error: "Plan not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get or create org record with stripe_customer_id
    const { data: org } = await serviceClient
      .from("organizations")
      .select("id, stripe_customer_id, stripe_subscription_id, plan_status, trial_expires_at, payment_provider")
      .eq("id", profile.organization_id)
      .single();

    // Migração PIX → cartão: em vez de recusar (e antes até de descartar
    // silenciosamente o saldo), os dias já pagos no PIX viram dias livres no
    // primeiro ciclo do cartão. Ninguém paga duas vezes pelo mesmo período.
    const trialFuture = org?.trial_expires_at ? new Date(org.trial_expires_at) : null;
    const isLifetimeAccess = !!trialFuture && trialFuture.getFullYear() >= 2099;
    const pixIsCurrent =
      !org?.stripe_subscription_id &&
      org?.payment_provider !== "stripe" &&
      !!trialFuture &&
      !isLifetimeAccess &&
      trialFuture.getTime() > Date.now() &&
      !!org?.plan_status &&
      !["suspended", "expired_trial", "trial"].includes(org.plan_status);

    // Acesso vitalício não vira assinatura paga por engano.
    if (isLifetimeAccess) {
      return new Response(
        JSON.stringify({
          error: "Sua organização já tem acesso vitalício — não é preciso assinar.",
          code: "lifetime_access",
        }),
        { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    let pixCreditDays = 0;
    if (pixIsCurrent && trialFuture) {
      pixCreditDays = Math.max(
        0,
        Math.ceil((trialFuture.getTime() - Date.now()) / 86400000),
      );
      console.log(`PIX→cartão: aproveitando ${pixCreditDays} dia(s) já pagos`);
    }

    let customerId = org?.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: userEmail as string,
        metadata: { project: "axia", organization_id: profile.organization_id },
      });
      customerId = customer.id;

      await serviceClient
        .from("organizations")
        .update({ stripe_customer_id: customerId })
        .eq("id", profile.organization_id);
    }

    // --- Promo code validation ---
    let trialDays = 0;
    let promoIsLifetime = false;
    let promoGrantedPlan: string | null = null;
    let sessionParams_priceOverride: string | null = null;
    let stripeCouponId: string | undefined;
    if (promo_code && typeof promo_code === "string" && promo_code.trim()) {
      const code = promo_code.trim().toUpperCase();
      const { data: promo } = await serviceClient
        .from("promo_codes")
        .select("*")
        .ilike("code", code)
        .eq("is_active", true)
        .maybeSingle();

      if (!promo) {
        return new Response(JSON.stringify({ error: "Código promocional inválido" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Check expiration
      if (promo.expires_at && new Date(promo.expires_at) < new Date()) {
        return new Response(JSON.stringify({ error: "Código promocional expirado" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Check usage limit
      if (promo.max_uses !== null && promo.used_count >= promo.max_uses) {
        return new Response(JSON.stringify({ error: "Código promocional esgotado" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Check if user already redeemed
      const { data: existingRedemption } = await serviceClient
        .from("promo_code_redemptions")
        .select("id")
        .eq("promo_code_id", promo.id)
        .eq("user_id", userId)
        .maybeSingle();

      if (existingRedemption) {
        return new Response(JSON.stringify({ error: "Você já utilizou este código" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      promoIsLifetime = promo.is_lifetime || false;
      promoGrantedPlan = promo.granted_plan || null;

      // If lifetime promo, activate directly in DB and skip Stripe checkout
      if (promoIsLifetime) {
        // Record redemption
        await serviceClient.from("promo_codes").update({ used_count: promo.used_count + 1 }).eq("id", promo.id);
        await serviceClient.from("promo_code_redemptions").insert({
          promo_code_id: promo.id,
          user_id: userId,
          organization_id: profile.organization_id,
        });

        // Activate plan directly
        const updateData: any = {
          trial_expires_at: "2099-12-31T23:59:59Z",
          plan_status: promoGrantedPlan || "trial",
        };
        await serviceClient.from("organizations").update(updateData).eq("id", profile.organization_id);

        // Grant roles if defined
        if (promo.grant_roles && Array.isArray(promo.grant_roles)) {
          for (const role of promo.grant_roles) {
            await serviceClient.from("user_roles").upsert(
              { user_id: userId, role },
              { onConflict: "user_id,role" }
            );
          }
        }

        console.log(`Lifetime promo code ${code} applied for user ${userId}, plan: ${promoGrantedPlan}`);
        return new Response(JSON.stringify({ 
          lifetime: true, 
          message: "Acesso vitalício ativado com sucesso!" 
        }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Detect discount-only promo: skip trial days calculation
      const isDiscountOnly = (promo.discount_percent && promo.discount_percent > 0)
        && !promo.trial_days
        && !promo.free_months
        && !promo.is_lifetime;

      if (!isDiscountOnly) {
        // Calculate trial days for non-lifetime promos
        if (promo.trial_days) {
          trialDays = promo.trial_days;
        } else {
          const now = new Date();
          const future = new Date(now);
          future.setMonth(future.getMonth() + (promo.free_months || 3));
          trialDays = Math.ceil((future.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
        }
      }

      // Increment used_count and record redemption
      await serviceClient.from("promo_codes").update({ used_count: promo.used_count + 1 }).eq("id", promo.id);
      await serviceClient.from("promo_code_redemptions").insert({
        promo_code_id: promo.id,
        user_id: userId,
        organization_id: profile.organization_id,
      });

      // Grant roles if defined
      if (promo.grant_roles && Array.isArray(promo.grant_roles)) {
        for (const role of promo.grant_roles) {
          await serviceClient.from("user_roles").upsert(
            { user_id: userId, role },
            { onConflict: "user_id,role" }
          );
        }
      }

      // --- Promo discount percent ---
      if (promo.discount_percent && promo.discount_percent > 0) {
        const couponParams: any = {
          percent_off: promo.discount_percent,
          name: `Promo ${code} - ${promo.discount_percent}% off`,
          metadata: { project: "axia", promo_code: code },
        };

        if (promo.discount_duration === 'forever') {
          couponParams.duration = 'forever';
        } else if (promo.discount_duration === 'repeating' && promo.discount_duration_months) {
          couponParams.duration = 'repeating';
          couponParams.duration_in_months = promo.discount_duration_months;
        } else {
          couponParams.duration = 'once';
        }

        const promoCoupon = await stripe.coupons.create(couponParams);
        stripeCouponId = promoCoupon.id;
        console.log(`Promo discount coupon created: ${promo.discount_percent}% off, duration: ${promo.discount_duration}`);
      }

      // If promo has a granted_plan, use that plan's price instead
      if (promoGrantedPlan) {
        const { data: promoPlanConfig } = await serviceClient
          .from("stripe_config")
          .select("stripe_price_id")
          .eq("plan_key", promoGrantedPlan)
          .eq("billing_period", period)
          .maybeSingle();
        
        if (promoPlanConfig?.stripe_price_id) {
          // Override the price with the promo's plan price
          sessionParams_priceOverride = promoPlanConfig.stripe_price_id;
        }
      }

      console.log(`Promo code ${code} applied: ${trialDays} trial days for user ${userId}`);
    }

    // --- Referral code discount (only if no promo discount already set) ---
    if (!stripeCouponId && referral_code && typeof referral_code === "string" && referral_code.trim()) {
      const refCode = referral_code.trim();
      const { data: referrerProfile } = await serviceClient
        .from("profiles")
        .select("user_id")
        .ilike("referral_code", refCode.replace(/[%_\\]/g, ""))
        .maybeSingle();

      if (referrerProfile && referrerProfile.user_id !== userId) {
        // Check if this user already has a referral
        const { data: existingRef } = await serviceClient
          .from("referrals")
          .select("id, referred_discount_percent")
          .eq("referred_user_id", userId)
          .eq("status", "pending")
          .maybeSingle();

        const discountPercent = existingRef?.referred_discount_percent || 20;

        // Create Stripe coupon for 20% off first month
        const coupon = await stripe.coupons.create({
          percent_off: discountPercent,
          duration: "once",
          name: `Indicação ${discountPercent}% off - ${refCode}`,
          metadata: { project: "axia", referral_code: refCode },
        });
        stripeCouponId = coupon.id;

        console.log(`Referral discount applied: ${discountPercent}% for user ${userId}`);
      }
    }

    // Create checkout session — use promo plan price override if available
    const finalPriceId = sessionParams_priceOverride || stripeConfig.stripe_price_id;
    const sessionParams: any = {
      customer: customerId,
      line_items: [{ price: finalPriceId, quantity: 1 }],
      mode: "subscription",
      success_url: resolveAllowedRedirectUrl(
        success_url,
        req.headers.get("origin"),
        "/dashboard?checkout=success",
      ),
      cancel_url: resolveAllowedRedirectUrl(
        cancel_url,
        req.headers.get("origin"),
        "/dashboard?checkout=cancel",
      ),
      subscription_data: {
        metadata: { project: "axia", organization_id: profile.organization_id, plan_key },
      },
    };

    // Saldo do PIX e brinde de cupom NÃO se somam: vale o maior (piso).
    const effectiveTrialDays = Math.max(trialDays, pixCreditDays);
    if (effectiveTrialDays > 0) {
      sessionParams.subscription_data.trial_period_days = effectiveTrialDays;
    }
    if (pixCreditDays > 0) {
      sessionParams.subscription_data.metadata.pix_credit_days = String(pixCreditDays);
      sessionParams.subscription_data.metadata.migrated_from = "pix";
      await logPlanChange(serviceClient, {
        orgId: profile.organization_id,
        previousStatus: org?.plan_status ?? null,
        newStatus: plan_key,
        previousExpiresAt: org?.trial_expires_at ?? null,
        reasonPreset: "pix_credit_to_stripe",
        reasonNote: `dias_aproveitados=${pixCreditDays}`,
      });
    }

    if (stripeCouponId) {
      sessionParams.discounts = [{ coupon: stripeCouponId }];
    }

    const session = await stripe.checkout.sessions.create(sessionParams);

    return new Response(JSON.stringify({ url: session.url }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Error creating subscription:", error);
    const message = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
