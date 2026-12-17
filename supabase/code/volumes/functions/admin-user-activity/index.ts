/**
 * admin-user-activity — a ficha completa de uma pessoa, em ordem.
 *
 * Só sys_admin alcança. Dois modos:
 *   - ?search=texto  → lista de contas (e-mail, nome ou telefone)
 *   - ?user_id=uuid  → ficha: cadastro, plano, bloqueio, chaves, pagamentos,
 *                      e-mails, WhatsApp, lançamentos, consumo de IA e exclusões,
 *                      tudo somado numa linha do tempo única.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

interface TimelineItem {
  ts: string;
  kind: string;
  title: string;
  detail?: string | null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Não autorizado" }, 401);

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: { user }, error: userErr } = await admin.auth.getUser(authHeader.replace("Bearer ", ""));
    if (userErr || !user) return json({ error: "Não autenticado" }, 401);

    const { data: roleRow } = await admin
      .from("user_roles").select("role").eq("user_id", user.id).eq("role", "sys_admin").maybeSingle();
    if (!roleRow) return json({ error: "Acesso negado" }, 403);

    const url = new URL(req.url);
    const userId = url.searchParams.get("user_id");

    // ─── Modo lista ────────────────────────────────────────────────────────
    if (!userId) {
      const search = (url.searchParams.get("search") || "").trim().toLowerCase();
      const filter = (url.searchParams.get("filter") || "all").trim().toLowerCase();
      const digits = search.replace(/\D/g, "");

      // Usa a API administrativa oficial de auth (PostgREST não expõe schema `auth`).
      const authUsersAll: any[] = [];
      for (let page = 1; page <= 5; page++) {
        const { data: listed, error: listErr } = await admin.auth.admin.listUsers({
          page,
          perPage: 200,
        });
        if (listErr) {
          console.error("[ADMIN-USER-ACTIVITY] listUsers failed:", listErr.message);
          break;
        }
        const batch = listed?.users || [];
        authUsersAll.push(...batch);
        if (batch.length < 200) break;
      }

      authUsersAll.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));

      const ids = authUsersAll.map((r) => r.id);
      const weekAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const dayAgoMs = Date.now() - 24 * 60 * 60 * 1000;
      const [{ data: profiles }, { data: recentAttempts }] = await Promise.all([
        ids.length > 0
          ? admin
              .from("profiles")
              .select("user_id, full_name, phone, phone_normalized, phone_verified_at, organization_id")
              .in("user_id", ids)
          : Promise.resolve({ data: [] }),
        admin
          .from("signup_attempts")
          .select("ip_hash, device_id, user_id, blocked, created_at")
          .gte("created_at", weekAgoIso)
          .order("created_at", { ascending: false })
          .limit(500),
      ]);
      const pMap = new Map((profiles || []).map((p: any) => [p.user_id, p]));

      // Agrupa tentativas recentes por rede (ip_hash) para apontar sinais de abuso
      const byIp = new Map<string, {
        ip_hash: string;
        attempts_24h: number;
        attempts_7d: number;
        blocked_count: number;
        user_ids: Set<string>;
      }>();
      const userIpMap = new Map<string, string>();
      for (const a of (recentAttempts || []) as any[]) {
        const key = String(a.ip_hash || "");
        if (!key) continue;
        let bucket = byIp.get(key);
        if (!bucket) {
          bucket = { ip_hash: key, attempts_24h: 0, attempts_7d: 0, blocked_count: 0, user_ids: new Set() };
          byIp.set(key, bucket);
        }
        bucket.attempts_7d += 1;
        if (Date.parse(a.created_at) >= dayAgoMs) bucket.attempts_24h += 1;
        if (a.blocked) bucket.blocked_count += 1;
        if (a.user_id) {
          bucket.user_ids.add(String(a.user_id));
          if (!userIpMap.has(String(a.user_id))) userIpMap.set(String(a.user_id), key);
        }
      }

      const allMapped = authUsersAll.map((r: any) => {
        const prof = pMap.get(r.id);
        const phone = prof?.phone_normalized || prof?.phone || r.phone || null;
        const ipKey = userIpMap.get(r.id) || null;
        const ipStats = ipKey ? byIp.get(ipKey) : null;
        const sameNetworkAttempts = ipStats?.attempts_7d ?? 0;
        const sameNetworkUsers = ipStats?.user_ids.size ?? 0;
        const abuseSignal = (!phone && (sameNetworkAttempts >= 3 || sameNetworkUsers >= 2)) || (ipStats?.blocked_count ?? 0) > 0;
        return {
          user_id: r.id,
          email: r.email,
          full_name: prof?.full_name || null,
          phone,
          phone_verified_at: prof?.phone_verified_at || null,
          no_phone: !phone,
          organization_id: prof?.organization_id || null,
          created_at: r.created_at,
          last_sign_in_at: r.last_sign_in_at,
          banned: !!r.banned_until && new Date(r.banned_until as string) > new Date(),
          same_network_attempts_7d: sameNetworkAttempts,
          same_network_users_7d: sameNetworkUsers,
          abuse_signal: abuseSignal,
        };
      });

      const allItems = search
        ? allMapped.filter((u) => {
            const emailMatch = (u.email || "").toLowerCase().includes(search);
            const nameMatch = (u.full_name || "").toLowerCase().includes(search);
            const phoneMatch = digits.length >= 4 && String(u.phone || "").replace(/\D/g, "").includes(digits);
            return emailMatch || nameMatch || phoneMatch;
          })
        : allMapped;

      const items = filter === "no_phone"
        ? allItems.filter((u) => u.no_phone).slice(0, 100)
        : filter === "abuse"
          ? allItems.filter((u) => u.abuse_signal).slice(0, 100)
          : allItems.slice(0, 100);

      const networkClusters = Array.from(byIp.values())
        .filter((b) => b.attempts_7d >= 3 || b.blocked_count > 0 || b.user_ids.size >= 2)
        .map((b) => ({
          ip_hash: b.ip_hash.slice(0, 10),
          attempts_24h: b.attempts_24h,
          attempts_7d: b.attempts_7d,
          blocked_count: b.blocked_count,
          distinct_users: b.user_ids.size,
        }))
        .sort((a, b) => b.attempts_24h - a.attempts_24h || b.attempts_7d - a.attempts_7d)
        .slice(0, 10);

      return json({
        items,
        summary: {
          total_listed: allItems.length,
          without_phone: allItems.filter((u) => u.no_phone).length,
          abuse_signals: allItems.filter((u) => u.abuse_signal).length,
          network_clusters: networkClusters,
        },
      });
    }

    // ─── Modo ficha ────────────────────────────────────────────────────────
    const { data: authUser } = await admin.auth.admin.getUserById(userId);
    const { data: profile } = await admin.from("profiles").select("*").eq("user_id", userId).maybeSingle();
    const orgId = profile?.organization_id ?? null;

    const [
      org, roles, ban, blocked, apiKeys, funnel, payments, pix, emails,
      waConvs, units, planLog, deletions, memberships, contasPagar, contasReceber,
    ] = await Promise.all([
      orgId ? admin.from("organizations").select("id, name, type, plan_status, trial_expires_at, payment_provider, created_at").eq("id", orgId).maybeSingle() : Promise.resolve({ data: null }),
      admin.from("user_roles").select("role").eq("user_id", userId),
      admin.from("user_bans").select("banned, reason, created_at, updated_at").eq("user_id", userId).maybeSingle(),
      admin.from("blocked_identifiers").select("kind, value, reason, created_at")
        .or([
          authUser?.user?.email ? `and(kind.eq.email,value.eq.${authUser.user.email.toLowerCase()})` : "kind.eq.__none__",
          profile?.phone_normalized ? `and(kind.eq.phone,value.eq.${String(profile.phone_normalized).replace(/\D/g, "")})` : "kind.eq.__none__",
        ].join(",")),
      admin.from("api_keys").select("id, name, key_prefix, is_active, created_at, last_used_at").eq("user_id", userId),
      admin.from("funnel_events").select("event_type, metadata, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(100),
      admin.from("payment_history").select("amount, status, payment_method, paid_at, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(50),
      admin.from("pix_payments").select("amount, status, plan_key, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(50),
      admin.from("email_send_log").select("template_name, status, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(50),
      orgId ? admin.from("whatsapp_conversations").select("phone, user_message, bot_response, created_at").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(40) : Promise.resolve({ data: [] }),
      admin.from("units_debit_log").select("units, feature, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(50),
      orgId ? admin.from("admin_plan_change_log").select("from_plan, to_plan, reason, created_at").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(30) : Promise.resolve({ data: [] }),
      admin.from("deletion_audit_log").select("table_name, record_id, reason, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(50),
      admin.from("organization_memberships").select("organization_id, role, active, created_at").eq("user_id", userId),
      admin.from("contas_pagar").select("id", { count: "exact", head: true }).eq("user_id", userId),
      admin.from("contas_receber").select("id", { count: "exact", head: true }).eq("user_id", userId),
    ]);

    const timeline: TimelineItem[] = [];
    const push = (ts: string | null | undefined, kind: string, title: string, detail?: string | null) => {
      if (ts) timeline.push({ ts, kind, title, detail: detail ?? null });
    };

    push(authUser?.user?.created_at, "conta", "Conta criada", authUser?.user?.email ?? null);
    push(authUser?.user?.last_sign_in_at, "conta", "Última entrada", null);
    for (const e of (funnel.data || []) as any[]) push(e.created_at, "uso", e.event_type, e.metadata?.plan_key ? `plano: ${e.metadata.plan_key}` : null);
    for (const p of (payments.data || []) as any[]) push(p.paid_at || p.created_at, "pagamento", `Pagamento ${p.payment_method || ""}`.trim(), `R$ ${p.amount} — ${p.status}`);
    for (const p of (pix.data || []) as any[]) push(p.created_at, "pagamento", `PIX ${p.plan_key || ""}`.trim(), `R$ ${p.amount} — ${p.status}`);
    for (const e of (emails.data || []) as any[]) push(e.created_at, "email", `E-mail: ${e.template_name}`, e.status);
    for (const c of (waConvs.data || []) as any[]) push(c.created_at, "whatsapp", `WhatsApp ${c.phone || ""}`.trim(), (c.user_message || "").slice(0, 140));
    for (const u of (units.data || []) as any[]) push(u.created_at, "ia", `IA: ${u.feature || "uso"}`, `${u.units} unidades`);
    for (const l of (planLog.data || []) as any[]) push(l.created_at, "plano", `Plano ${l.from_plan || "—"} → ${l.to_plan}`, l.reason);
    for (const d of (deletions.data || []) as any[]) push(d.created_at, "exclusao", `Exclusão em ${d.table_name}`, d.reason);
    if (ban.data) push(ban.data.updated_at || ban.data.created_at, "bloqueio", ban.data.banned ? "Conta bloqueada" : "Bloqueio arquivado", ban.data.reason);
    for (const b of (blocked.data || []) as any[]) push(b.created_at, "bloqueio", `Identificador selado (${b.kind})`, b.reason);

    timeline.sort((a, b) => (a.ts < b.ts ? 1 : -1));

    return json({
      account: {
        user_id: userId,
        email: authUser?.user?.email ?? null,
        phone: profile?.phone_normalized ?? authUser?.user?.phone ?? null,
        full_name: profile?.full_name ?? null,
        created_at: authUser?.user?.created_at ?? null,
        last_sign_in_at: authUser?.user?.last_sign_in_at ?? null,
        banned: !!ban.data?.banned,
        ban_reason: ban.data?.reason ?? null,
        roles: (roles.data || []).map((r: { role: string }) => r.role),
        ai_consent_at: profile?.ai_consent_at ?? null,
      },
      organization: org.data ?? null,
      memberships: memberships.data || [],
      blocked_identifiers: blocked.data || [],
      api_keys: apiKeys.data || [],
      counters: {
        contas_pagar: (contasPagar as any).count ?? 0,
        contas_receber: (contasReceber as any).count ?? 0,
        whatsapp: (waConvs.data || []).length,
        funnel_events: (funnel.data || []).length,
      },
      timeline: timeline.slice(0, 400),
    });
  } catch (err) {
    console.error("[ADMIN-USER-ACTIVITY]", (err as Error).message);
    return json({ error: "Falha ao carregar a ficha." }, 200);
  }
});
