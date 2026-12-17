// Shared helper: enqueue a farewell_immediate lifecycle event so the user
// receives the goodbye message on cancellation or refund. Idempotent via the
// unique index on (user_id, moment_type, period_key, channel) — the same
// subscription cancellation / refund will never produce two events.
//
// Used by stripe-webhook (subscription.deleted, charge.refunded) and
// mercadopago-webhook (refund).

import { collectFarewellJourneyFacts } from "./lifecycle/farewellFacts.ts";

export async function enqueueFarewellImmediate(
  supabase: any,
  orgId: string,
  periodKey: string,
): Promise<void> {
  try {
    const { data: org } = await supabase
      .from("organizations")
      .select("created_by, created_at")
      .eq("id", orgId)
      .maybeSingle();

    const userId = org?.created_by as string | undefined;
    if (!userId) {
      console.log(`[enqueueFarewellImmediate] no created_by, skipping org=${orgId}`);
      return;
    }

    let monthsTotal = 0;
    if (org?.created_at) {
      const ms = Date.now() - new Date(org.created_at).getTime();
      monthsTotal = Math.max(0, Math.floor(ms / (1000 * 60 * 60 * 24 * 30)));
    }

    const { count: dreamsCount } = await supabase
      .from("goals")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", orgId)
      .eq("is_completed", true);

    const { data: profile } = await supabase
      .from("profiles")
      .select("full_name")
      .eq("id", userId)
      .maybeSingle();

    const firstName = profile?.full_name
      ? String(profile.full_name).trim().split(/\s+/)[0]
      : null;

    // Fato da jornada: sem isso a despedida cai em frase de efeito.
    const journey = await collectFarewellJourneyFacts(supabase, orgId);


    const { error: insertErr } = await supabase.from("lifecycle_events").insert({
      user_id: userId,
      organization_id: orgId,
      moment_type: "farewell_immediate",
      period_key: periodKey,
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
        farewell_ref: periodKey,
      },
    });

    if (insertErr && insertErr.code !== "23505") {
      console.warn(`[enqueueFarewellImmediate] insert failed org=${orgId}`, insertErr.message);
    }
  } catch (e) {
    console.warn(`[enqueueFarewellImmediate] unexpected error org=${orgId}`, (e as Error).message);
  }
}
