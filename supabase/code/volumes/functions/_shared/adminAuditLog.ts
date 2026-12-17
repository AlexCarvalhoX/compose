// Central helper to write plan transitions into admin_plan_change_log so the
// admin panel and support can trace who moved between statuses/plans, when
// and why. Best-effort: never throws.
//
// changed_by defaults to the org owner (created_by) since webhooks run as
// service_role and don't carry an acting user.

export interface AuditPlanChangeInput {
  orgId: string;
  previousStatus: string | null;
  newStatus: string;
  previousExpiresAt?: string | null;
  newExpiresAt?: string | null;
  reasonPreset: string;   // e.g. "stripe_new", "stripe_renewed", "pix_new", "pix_renewed", "refund_stripe", "refund_pix", "migrated_to_stripe", "migrated_to_pix", "cron_expired_trial", "cron_expired_paid", "dispute_lost"
  reasonNote?: string;
}

export async function logPlanChange(
  supabase: any,
  input: AuditPlanChangeInput,
): Promise<void> {
  try {
    const { data: org } = await supabase
      .from("organizations")
      .select("created_by")
      .eq("id", input.orgId)
      .maybeSingle();

    const changedBy = org?.created_by ?? "00000000-0000-0000-0000-000000000000";

    await supabase.from("admin_plan_change_log").insert({
      organization_id: input.orgId,
      changed_by: changedBy,
      previous_status: input.previousStatus,
      new_status: input.newStatus,
      previous_expires_at: input.previousExpiresAt ?? null,
      new_expires_at: input.newExpiresAt ?? null,
      reason_preset: input.reasonPreset,
      reason_note: input.reasonNote ?? null,
    });
  } catch (e) {
    console.warn("[adminAuditLog] insert failed", input.orgId, (e as Error).message);
  }
}
