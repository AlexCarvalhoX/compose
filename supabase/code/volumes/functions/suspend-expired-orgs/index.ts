import { sendAppEmail } from '../_shared/appEmail.ts'
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { requireCronAuth } from "../_shared/cronAuth.ts";
import { scheduleOrgExpiration } from "../_shared/scheduleOrgExpiration.ts";
import { logPlanChange } from "../_shared/adminAuditLog.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SUSPEND-EXPIRED] ${step}${d}`);
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Bloco 2.5 — respect global kill switch for outbound subscription emails.
    let emailsGloballyEnabled = true;
    try {
      const { data: ks } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", "subscription_notifications_enabled")
        .maybeSingle();
      emailsGloballyEnabled = ks?.value === false ? false : true;
    } catch {
      emailsGloballyEnabled = true;
    }
    if (!emailsGloballyEnabled) {
      log("global kill switch is OFF — will skip outbound emails this run");
    }

    // 1. Suspend orgs whose PIX-paid plan expired (no Stripe sub, not lifetime)
    // Frente 2 — telemetria detalhada. Antes só logava contagem; se a RPC
    // devolvesse [], "Orgs suspended count=0" e ninguém sabia por quê.
    log("cron_run_started", { started_at: new Date().toISOString() });
    const { data: suspended, error: suspendErr } = await supabase.rpc("suspend_expired_pix_orgs");
    if (suspendErr) {
      log("Suspend error", { error: suspendErr.message, code: (suspendErr as any).code, details: (suspendErr as any).details });
    } else {
      const suspendedCount = suspended?.length || 0;
      log("Orgs suspended", {
        count: suspendedCount,
        by_reason: (suspended || []).reduce((acc: Record<string, number>, r: any) => {
          const k = String(r?.reason || 'unknown');
          acc[k] = (acc[k] || 0) + 1;
          return acc;
        }, {}),
        ids: (suspended || []).map((r: any) => r?.suspended_org_id).slice(0, 50),
      });
      if (suspendedCount === 0) {
        // Confirma se a RPC realmente não vê candidatos (útil pra separar
        // "sem backlog" de "auth OK mas RPC bugada").
        try {
          const { count } = await supabase
            .from('organizations')
            .select('id', { count: 'exact', head: true })
            .eq('plan_status', 'trial')
            .lt('trial_expires_at', new Date().toISOString());
          log("no_suspend_but_trials_vencidos_detected", { open_backlog_estimate: count ?? null });
        } catch (probeErr) {
          log("no_suspend_backlog_probe_failed", { error: (probeErr as Error).message });
        }
      }

      // Notify each suspended owner (space goes to the Gratuito plan; nothing is deleted).
      // The RPC returns `reason` per row: 'expired_paid' vs 'expired_trial'.
      // Copy is branched so a trial user never gets "renove via PIX" (C4).
      for (const row of suspended || []) {
        const orgId = (row as any).suspended_org_id;
        const reason = String((row as any).reason || "expired_paid");
        const isTrial = reason === "expired_trial";
        try {
          // 2.1 — centralized retention scheduling.
          await scheduleOrgExpiration(supabase, orgId, { source: "cron_suspend" });

          const { data: org } = await supabase
            .from("organizations")
            .select("created_by, name, plan_status")
            .eq("id", orgId)
            .maybeSingle();
          if (!org?.created_by) continue;

          // Fim de acesso = plano Gratuito (todo tipo de espaço); nada é apagado.
          const title = isTrial ? "🧡 Seu teste grátis terminou" : "Sua assinatura terminou";
          const message = isTrial
            ? "Seu teste terminou. Você segue no plano Gratuito, anotando pelo app, com tudo guardado. Para ter o WhatsApp e a IA de volta, escolha um plano em /reativar."
            : "Seu plano não foi renovado. Você segue no plano Gratuito, anotando pelo app, com tudo guardado. Para ter o WhatsApp e a IA de volta, renove em /reativar.";

          await supabase.from("notifications").insert({
            user_id: org.created_by,
            organization_id: orgId,
            title,
            message,
            type: isTrial ? "info" : "error",
          });

          // Bloco 3.3 — respect user opt-out (in-app already sent above).
          // Bloco 2.5 — respect global kill switch.
          const { data: pref } = await supabase
            .from("lifecycle_preferences")
            .select("enable_billing_recovery")
            .eq("user_id", org.created_by)
            .maybeSingle();
          const emailOptIn = pref?.enable_billing_recovery !== false;

          if (emailOptIn && emailsGloballyEnabled) {
            const { data: authUser } = await supabase.auth.admin.getUserById(org.created_by);
            if (authUser?.user?.email) {
              await sendAppEmail({
                  templateName: "trial-expired",
                  recipientEmail: authUser.user.email,
                  idempotencyKey: `trial-expired-${orgId}-${new Date().toISOString().slice(0, 10)}`,
                  templateData: {
                    org_name: org.name,
                    payment_method: isTrial ? "trial" : "pix",
                    reason,
                  },
                });
            }
          } else if (!emailsGloballyEnabled) {
            log("trial-expired email skipped (kill switch)", { orgId });
          }

          // 3.2 — audit trail.
          await logPlanChange(supabase, {
            orgId,
            previousStatus: org.plan_status ?? null,
            newStatus: "suspended",
            reasonPreset: isTrial ? "cron_expired_trial" : "cron_expired_paid",
          });
        } catch (e) {
          log("Notify failed", { orgId, error: (e as Error).message });
        }
      }
    }

    // 3.1 — expire pending PIX rows that timed out.
    try {
      const { data: expiredPix } = await supabase
        .from("pix_payments")
        .update({ status: "expired" })
        .eq("status", "pending")
        .lt("expires_at", new Date().toISOString())
        .select("id");
      if (expiredPix?.length) {
        log("Expired stale PIX", { count: expiredPix.length });
      }
    } catch (e) {
      log("PIX expire failed", { error: (e as Error).message });
    }


    // 2. Expire PIX-only retention addons whose paid month ended
    const { data: expired, error: expireErr } = await supabase.rpc("expire_retention_addons");
    if (expireErr) {
      log("Retention expire error", { error: expireErr.message });
    } else {
      log("Retention addons expired", { count: expired || 0 });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    log("ERROR", { message: (err as Error).message });
    return new Response("OK", { status: 200 });
  }
});
