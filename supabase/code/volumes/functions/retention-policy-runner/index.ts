import { sendAppEmail } from '../_shared/appEmail.ts'
// Edge function: retention-policy-runner
// Daily cron. Sends data deletion warnings at D-30, D-7, D-1 and purges org at D-0.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { requireCronAuth } from "../_shared/cronAuth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

const log = (s: string, d?: unknown) => console.log(`[RETENTION] ${s}${d ? " - " + JSON.stringify(d) : ""}`);

function fmt(d: Date) {
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const result = { warnings_30d: 0, warnings_7d: 0, warnings_1d: 0, purged: 0, errors: [] as string[] };

  const sendEmail = async (template: string, email: string, data: Record<string, unknown>) => {
    try {
      await sendAppEmail({ templateName: template, recipientEmail: email, templateData: data });
    } catch (e) {
      result.errors.push(`${template}:${email}:${(e as Error).message}`);
    }
  };

  const getOwnerEmail = async (created_by: string | null): Promise<string | null> => {
    if (!created_by) return null;
    try {
      const { data } = await supabase.auth.admin.getUserById(created_by);
      return data?.user?.email ?? null;
    } catch { return null; }
  };

  const { data: orgs, error } = await supabase
    .from("organizations")
    .select("id, name, type, created_by, expired_at, data_deletion_scheduled_at, data_deletion_warning_sent_30d, data_deletion_warning_sent_7d, data_deletion_warning_sent_1d, plan_status")
    .not("data_deletion_scheduled_at", "is", null);

  if (error) {
    log("query error", { error: error.message });
    return new Response(JSON.stringify({ ok: false, error: error.message }), { status: 200, headers: corsHeaders });
  }

  const now = Date.now();

  for (const org of orgs || []) {
    try {
      // skip reactivated orgs (defense-in-depth; trigger should already clear fields)
      if (["active", "trialing", "trial"].includes(org.plan_status)) continue;
      // Todo espaço vencido (Pessoal, Casal, Empresa) vira Gratuito: dado NUNCA
      // é apagado por vencimento (23/11/2026). Agendamento antigo é desfeito,
      // nunca executado — exclusão só quando a própria pessoa pede.
      await supabase.from("organizations")
        .update({ data_deletion_scheduled_at: null })
        .eq("id", org.id);
    } catch (e) {
      result.errors.push(`${org.id}:${(e as Error).message}`);
    }
  }

  log("done", result);
  return new Response(JSON.stringify({ ok: true, ...result }), {
    status: 200,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});
