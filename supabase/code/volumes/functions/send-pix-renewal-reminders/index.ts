import { sendAppEmail } from '../_shared/appEmail.ts'
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { requireCronAuth } from "../_shared/cronAuth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

const log = (step: string, details?: any) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[PIX-RENEWAL] ${step}${d}`);
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const now = new Date();
    // Janela ampla: pega tudo que expira nos próximos 8 dias.
    // Depois filtramos por daysLeft ∈ {7, 3, 1} pra cadência precisa.
    const upperBound = new Date(now);
    upperBound.setDate(upperBound.getDate() + 8);

    // Inclui trial + PIX pago. Exclui apenas suspended/expired_trial (já sem acesso)
    // e quem tem Stripe (gestão automática).
    const { data: orgs, error } = await supabase
      .from("organizations")
      .select("id, name, plan_status, trial_expires_at")
      .is("stripe_subscription_id", null)
      .not("plan_status", "in", '("suspended","expired_trial")')
      .not("trial_expires_at", "is", null)
      .lte("trial_expires_at", upperBound.toISOString())
      .gt("trial_expires_at", now.toISOString());

    if (error) {
      log("Error fetching orgs", { error: error.message });
      return new Response("OK", { status: 200 });
    }

    log("Found orgs in expiry window", { count: orgs?.length || 0 });

    const REMINDER_OFFSETS = new Set([7, 3, 1]);

    for (const org of orgs || []) {
      // Skip lifetime plans
      if (org.trial_expires_at && new Date(org.trial_expires_at).getFullYear() >= 2099) continue;

      const daysLeft = Math.ceil(
        (new Date(org.trial_expires_at!).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
      );

      // Só dispara nos checkpoints 7, 3, 1
      if (!REMINDER_OFFSETS.has(daysLeft)) continue;

      const isTrial = org.plan_status === "trial";
      const dedupeTag = `[D-${daysLeft}]`;

      // Get org members
      const { data: profiles } = await supabase
        .from("profiles")
        .select("user_id, full_name")
        .eq("organization_id", org.id);

      if (!profiles?.length) continue;

      for (const profile of profiles) {
        // Dedup por (user, offset) — uma vez por checkpoint, não uma vez por dia
        const { data: existing } = await supabase
          .from("notifications")
          .select("id")
          .eq("user_id", profile.user_id)
          .eq("type", "reminder")
          .ilike("message", `%${dedupeTag}%`)
          .limit(1);

        if (existing?.length) continue;

        const title = daysLeft === 1
          ? "🧡 Último dia do seu acesso"
          : daysLeft === 3
            ? "⏰ Faltam 3 dias do seu acesso"
            : "📅 Seu acesso expira em 7 dias";

        const message = isTrial
          ? `${dedupeTag} Sua avaliação termina em ${daysLeft} dia(s). Escolha um plano em /reativar (cartão ou PIX) pra continuar.`
          : `${dedupeTag} Seu plano via PIX expira em ${daysLeft} dia(s). Renove em Configurações pra não perder o acesso.`;

        await supabase.from("notifications").insert({
          user_id: profile.user_id,
          organization_id: org.id,
          title,
          message,
          type: "reminder",
        });

        log("Notification sent", { userId: profile.user_id, orgId: org.id, daysLeft, isTrial });

        // Send email via send-transactional-email (renders template properly)
        try {
          const { data: authUser } = await supabase.auth.admin.getUserById(profile.user_id);
          const ownerEmail = authUser?.user?.email;

          if (ownerEmail) {
            await sendAppEmail({
                templateName: "trial-expiring",
                recipientEmail: ownerEmail,
                idempotencyKey: `trial-expiring-${org.id}-${profile.user_id}-d${daysLeft}`,
                templateData: {
                  daysLeft,
                  days_left: daysLeft,
                  firstName: profile.full_name ?? undefined,
                  payment_method: isTrial ? "trial" : "pix",
                  org_name: org.name,
                },
              });
            log("Email queued", { userId: profile.user_id, email: ownerEmail, daysLeft });
          } else {
            log("No email found for user", { userId: profile.user_id });
          }
        } catch (e) {
          log("Failed to send email", { error: (e as Error).message });
        }
      }
    }

    log("Done");
    return new Response("OK", { status: 200 });
  } catch (err) {
    log("ERROR", { message: (err as Error).message });
    return new Response("OK", { status: 200 });
  }
});
