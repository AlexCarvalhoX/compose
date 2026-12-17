import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Missing authorization" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Accept target emails from request body
    const body = await req.json().catch(() => null);
    const emails: string[] = body?.emails;
    if (!Array.isArray(emails) || emails.length === 0 || emails.length > 20) {
      return new Response(
        JSON.stringify({ error: "Provide 1-20 emails in request body" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Basic email format validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emails.every(e => typeof e === "string" && emailRegex.test(e))) {
      return new Response(
        JSON.stringify({ error: "Invalid email format" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Verify caller is sys_admin
    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userError } = await supabaseAdmin.auth.getUser(token);
    if (userError || !user) {
      return new Response(
        JSON.stringify({ error: "Invalid token" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const { data: roleData } = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .eq("role", "sys_admin")
      .maybeSingle();

    if (!roleData) {
      return new Response(
        JSON.stringify({ error: "Permission denied" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const results: Array<{ email: string; status: string; error?: string }> = [];

    for (const email of emails) {
      try {
        const { data: { users }, error: usersError } = await supabaseAdmin.auth.admin.listUsers();
        if (usersError) throw usersError;

        const targetUser = users.find((u: any) => u.email?.toLowerCase() === email.toLowerCase());
        if (!targetUser) {
          results.push({ email, status: "skipped", error: "User not found" });
          continue;
        }

        const hasEmailIdentity = targetUser.identities?.some((i: any) => i.provider === "email");
        if (hasEmailIdentity) {
          results.push({ email, status: "skipped", error: "Already has email identity" });
          continue;
        }

        const randomPassword = crypto.randomUUID() + "Aa1!";

        const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(
          targetUser.id,
          { password: randomPassword, email_confirm: true }
        );

        if (updateError) {
          results.push({ email, status: "error", error: updateError.message });
          continue;
        }

        const { error: linkError } = await supabaseAdmin.auth.admin.generateLink({
          type: "recovery",
          email: email,
          options: {
            redirectTo: `${(Deno.env.get("PUBLIC_APP_URL") || "https://app-axia.com.br").replace(/\/+$/, "")}/reset-password`,
          },
        });

        if (linkError) {
          results.push({ email, status: "identity_linked", error: `Recovery link failed: ${linkError.message}` });
          continue;
        }

        results.push({ email, status: "success", error: undefined });
      } catch (err: any) {
        results.push({ email, status: "error", error: err.message });
      }
    }

    return new Response(
      JSON.stringify({ results }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    console.error("migrate-apple-users error:", err);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
