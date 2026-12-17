// admin-funnel-overview
// Lista usuários com dados de funil de checkout. Apenas sys_admin.
// Modos:
//   - sem ?user_id: lista paginada agregada (50/pág)
//   - com ?user_id=...: detalhe completo (timeline + sessões Stripe)

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import Stripe from "https://esm.sh/stripe@18.5.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

interface OverviewRow {
  user_id: string;
  email: string;
  full_name: string | null;
  phone: string | null;
  signup_at: string;
  last_sign_in_at: string | null;
  last_active_at: string | null;
  organization_id: string | null;
  plan_status: string | null;
  trial_expires_at: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_current_period_end: string | null;
  last_wa_at: string | null;
  wa_total: number;
  wa_from_user: number;
  funnel_stage: string;
  viewed_pricing_at: string | null;
  clicked_subscribe_at: string | null;
  opened_checkout_at: string | null;
  checkout_failed_at: string | null;
  pix_generated_at: string | null;
  paid_at: string | null;
  funnel_events_count: number;
}

function deriveStage(r: Partial<OverviewRow>): string {
  if (r.paid_at) return "paid";
  if (r.plan_status === "expired_trial" || r.plan_status === "suspended" || r.plan_status === "canceled") return "expired";
  if (r.pix_generated_at) return "pix_pending";
  if (r.opened_checkout_at) return "checkout_abandoned";
  if (r.clicked_subscribe_at) return "clicked_subscribe";
  if (r.viewed_pricing_at) return "viewed_pricing";
  if (r.last_wa_at) return "active_app";
  if (r.last_sign_in_at) return "signed_up";
  return "signed_up";
}

async function listOverview(supabase: any, params: URLSearchParams) {
  const limit = Math.min(100, Number(params.get("limit") || 50));
  const offset = Number(params.get("offset") || 0);
  const stageFilter = params.get("stage"); // optional
  const since = params.get("since"); // ISO date
  const search = (params.get("search") || "").trim().toLowerCase();

  // 1. Pega lista base de usuários (auth.users via service role)
  let q = supabase
    .schema("auth")
    .from("users")
    .select("id, email, created_at, last_sign_in_at, raw_user_meta_data", { count: "exact" })
    .order("created_at", { ascending: false });

  if (since) q = q.gte("created_at", since);
  if (search) q = q.ilike("email", `%${search}%`);

  // Pegamos um pool maior pois stage filter é client-side
  const poolSize = stageFilter ? 1000 : limit;
  const { data: authUsers, count } = await q.range(0, poolSize - 1);

  if (!authUsers || authUsers.length === 0) {
    return { rows: [], total: count || 0 };
  }

  const userIds = authUsers.map((u: any) => u.id);

  // 2. Profiles
  const { data: profiles } = await supabase
    .from("profiles")
    .select("user_id, full_name, phone, phone_normalized, organization_id, last_active_at")
    .in("user_id", userIds);
  const profileMap = new Map<string, any>((profiles || []).map((p: any) => [p.user_id, p]));

  // 3. Organizations
  const orgIds = [...new Set((profiles || []).map((p: any) => p.organization_id).filter(Boolean))] as string[];
  const { data: orgs } = orgIds.length
    ? await supabase
        .from("organizations")
        .select("id, plan_status, trial_expires_at, stripe_customer_id, stripe_subscription_id")
        .in("id", orgIds)
    : { data: [] as any[] };
  const orgMap = new Map<string, any>((orgs || []).map((o: any) => [o.id, o]));

  // 4. WhatsApp (agrega por organization_id)
  const waMap = new Map<string, { last: string; total: number; from_user: number }>();
  if (orgIds.length) {
    const { data: waRows } = await supabase
      .from("whatsapp_conversations")
      .select("organization_id, role, created_at")
      .in("organization_id", orgIds);
    for (const w of (waRows || []) as any[]) {
      const cur = waMap.get(w.organization_id) || { last: "", total: 0, from_user: 0 };
      cur.total++;
      if (w.role === "user") cur.from_user++;
      if (!cur.last || w.created_at > cur.last) cur.last = w.created_at;
      waMap.set(w.organization_id, cur);
    }
  }

  // 5. Funnel events agregados
  const funnelMap = new Map<string, any>();
  if (userIds.length) {
    const { data: events } = await supabase
      .from("funnel_events")
      .select("user_id, event_type, created_at")
      .in("user_id", userIds)
      .order("created_at", { ascending: true });
    for (const e of (events || []) as any[]) {
      const cur = funnelMap.get(e.user_id) || { count: 0 };
      cur.count++;
      // armazena PRIMEIRA ocorrência de cada tipo (clientes voltam várias vezes)
      const key = e.event_type + "_at";
      if (!cur[key]) cur[key] = e.created_at;
      funnelMap.set(e.user_id, cur);
    }
  }

  // 6. Payment history (paid_at)
  const paidMap = new Map<string, string>();
  if (orgIds.length) {
    const { data: payments } = await supabase
      .from("payment_history")
      .select("organization_id, paid_at, status, created_at")
      .in("organization_id", orgIds)
      .order("created_at", { ascending: true });
    for (const p of (payments || []) as any[]) {
      if (p.status === "paid" || p.status === "approved") {
        const ts = p.paid_at || p.created_at;
        if (!paidMap.has(p.organization_id)) paidMap.set(p.organization_id, ts);
      }
    }
  }

  // 7. Monta rows
  const rows: OverviewRow[] = authUsers.map((u: any) => {
    const profile = profileMap.get(u.id);
    const org = profile?.organization_id ? orgMap.get(profile.organization_id) : null;
    const wa = profile?.organization_id ? waMap.get(profile.organization_id) : null;
    const funnel = funnelMap.get(u.id) || {};
    const paidAt = profile?.organization_id ? paidMap.get(profile.organization_id) || null : null;

    const base: OverviewRow = {
      user_id: u.id,
      email: u.email,
      full_name: profile?.full_name || u.raw_user_meta_data?.full_name || null,
      phone: profile?.phone_normalized || profile?.phone || null,
      signup_at: u.created_at,
      last_sign_in_at: u.last_sign_in_at,
      last_active_at: profile?.last_active_at || null,
      organization_id: profile?.organization_id || null,
      plan_status: org?.plan_status || null,
      trial_expires_at: org?.trial_expires_at || null,
      stripe_customer_id: org?.stripe_customer_id || null,
      stripe_subscription_id: org?.stripe_subscription_id || null,
      last_wa_at: wa?.last || null,
      wa_total: wa?.total || 0,
      wa_from_user: wa?.from_user || 0,
      funnel_events_count: funnel.count || 0,
      viewed_pricing_at: funnel.viewed_pricing_at || null,
      clicked_subscribe_at: funnel.clicked_subscribe_at || null,
      opened_checkout_at: funnel.opened_checkout_at || null,
      checkout_failed_at: funnel.checkout_redirect_failed_at || null,
      pix_generated_at: funnel.pix_generated_at || null,
      paid_at: paidAt,
      funnel_stage: "",
    };
    base.funnel_stage = deriveStage(base);
    return base;
  });

  let filtered = rows;
  if (stageFilter) filtered = rows.filter((r) => r.funnel_stage === stageFilter);
  if (search) {
    filtered = filtered.filter((r) =>
      r.email.toLowerCase().includes(search) ||
      (r.full_name || "").toLowerCase().includes(search) ||
      (r.phone || "").includes(search)
    );
  }

  return {
    rows: filtered.slice(offset, offset + limit),
    total: stageFilter ? filtered.length : count || filtered.length,
  };
}

async function getUserDetail(supabase: any, stripe: Stripe | null, userId: string) {
  const { data: user } = await supabase.schema("auth").from("users").select("id, email, created_at, last_sign_in_at, raw_user_meta_data").eq("id", userId).maybeSingle();
  if (!user) return { error: "user_not_found" };

  const { data: profile } = await supabase.from("profiles").select("*").eq("user_id", userId).maybeSingle();
  const orgId = profile?.organization_id || null;
  const { data: org } = orgId ? await supabase.from("organizations").select("*").eq("id", orgId).maybeSingle() : { data: null };

  const [waRes, funnelRes, payRes, pixRes, emailRes] = await Promise.all([
    orgId ? supabase.from("whatsapp_conversations").select("role, content, message_type, created_at").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(50) : { data: [] },
    supabase.from("funnel_events").select("event_type, metadata, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(100),
    orgId ? supabase.from("payment_history").select("amount, currency, status, paid_at, payment_method, created_at, stripe_invoice_id").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(50) : { data: [] },
    orgId ? supabase.from("pix_payments").select("amount, status, plan_key, created_at, expires_at, paid_at, mercadopago_payment_id").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(20) : { data: [] },
    supabase.from("email_send_log").select("template_name, status, created_at").eq("recipient_email", user.email).order("created_at", { ascending: false }).limit(50),
  ]);

  // Stripe sessions
  let stripeSessions: any[] = [];
  if (stripe && org?.stripe_customer_id) {
    try {
      const sessions = await stripe.checkout.sessions.list({ customer: org.stripe_customer_id, limit: 20 });
      stripeSessions = sessions.data.map((s: any) => ({
        id: s.id,
        created: new Date(s.created * 1000).toISOString(),
        status: s.status,
        payment_status: s.payment_status,
        mode: s.mode,
        amount_total: s.amount_total ? s.amount_total / 100 : null,
        currency: s.currency,
        url: s.url,
        expires_at: s.expires_at ? new Date(s.expires_at * 1000).toISOString() : null,
      }));
    } catch (e) {
      stripeSessions = [{ error: String((e as Error).message) }];
    }
  }

  // WA summary
  const wa = (waRes.data || []) as any[];
  const waSummary = {
    total: wa.length,
    from_user: wa.filter((m) => m.role === "user").length,
    last_at: wa[0]?.created_at || null,
    first_at: wa[wa.length - 1]?.created_at || null,
    recent: wa.slice(0, 10),
  };

  return {
    user: {
      id: user.id,
      email: user.email,
      full_name: profile?.full_name || user.raw_user_meta_data?.full_name || null,
      phone: profile?.phone_normalized || profile?.phone || null,
      signup_at: user.created_at,
      last_sign_in_at: user.last_sign_in_at,
      last_active_at: profile?.last_active_at || null,
    },
    organization: org,
    wa_summary: waSummary,
    funnel_events: funnelRes.data || [],
    payments: payRes.data || [],
    pix_payments: pixRes.data || [],
    stripe_sessions: stripeSessions,
    emails: emailRes.data || [],
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "missing_auth" }, 200);
    const token = authHeader.replace("Bearer ", "");

    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: `Bearer ${token}` } } });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "unauthorized" }, 200);

    // Check sys_admin role
    const { data: hasRole } = await userClient.rpc("has_role", { _user_id: user.id, _role: "sys_admin" });
    if (!hasRole) return json({ error: "forbidden", message: "sys_admin required" }, 200);

    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY, { apiVersion: "2025-08-27.basil" }) : null;

    const url = new URL(req.url);
    const userId = url.searchParams.get("user_id");

    if (userId) {
      const detail = await getUserDetail(admin, stripe, userId);
      return json(detail);
    }

    const overview = await listOverview(admin, url.searchParams);
    return json(overview);
  } catch (e) {
    console.error("[admin-funnel-overview] error", e);
    return json({ error: "internal", message: String((e as Error).message) }, 200);
  }
});
