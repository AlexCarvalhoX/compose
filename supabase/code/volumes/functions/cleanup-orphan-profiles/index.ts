import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { requireCronAuth } from "../_shared/cronAuth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  const denied = await requireCronAuth(req, corsHeaders);
  if (denied) return denied;

  const startedAt = Date.now();
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Find orphan profiles older than 30 days
    const thirtyDaysAgo = new Date(
      Date.now() - 30 * 24 * 60 * 60 * 1000
    ).toISOString();

    console.log(`[cleanup-orphan] start, threshold=${thirtyDaysAgo}`);

    const { data: orphans, error: fetchError } = await supabase
      .from("profiles")
      .select("id, user_id, full_name, created_at")
      .is("organization_id", null)
      .lt("created_at", thirtyDaysAgo);

    if (fetchError) throw fetchError;

    if (!orphans || orphans.length === 0) {
      const elapsed = Date.now() - startedAt;
      console.log(`[cleanup-orphan] done, found=0, deleted=0, elapsed=${elapsed}ms`);
      return new Response(
        JSON.stringify({ message: "No orphan profiles to clean up", found: 0, deleted: 0 }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    console.log(`[cleanup-orphan] found=${orphans.length} eligible profiles, processing...`);

    let deleted = 0;
    const errors: string[] = [];

    for (const orphan of orphans) {
      // Single root for user removal: clears audit references before auth.users.
      const { error: deleteError } = await supabase.rpc("purge_user_account", {
        p_user_id: orphan.user_id,
        p_reason: "orphan_profile_cleanup",
      });

      if (deleteError) {
        errors.push(`${orphan.user_id}: ${deleteError.message}`);
        console.error(`[cleanup-orphan] delete failed user=${orphan.user_id}: ${deleteError.message}`);
      } else {
        deleted++;
      }
    }

    const elapsed = Date.now() - startedAt;
    console.log(
      `[cleanup-orphan] done, found=${orphans.length}, deleted=${deleted}, errors=${errors.length}, elapsed=${elapsed}ms`
    );

    return new Response(
      JSON.stringify({
        message: `Cleanup complete`,
        found: orphans.length,
        deleted,
        errors: errors.length > 0 ? errors : undefined,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    console.error("[cleanup-orphan] error:", err.message);
    return new Response(
      JSON.stringify({ error: err.message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
