/**
 * Lazy compute dos fatos derivados (dimensões B/C — perfil e sinais).
 *
 * Fluxo:
 *   1. Checa user_facts_dirty pra org.
 *   2. Se dirty OU cache >24h: recalcula APENAS as dimensões marcadas, upserta em
 *      whatsapp_user_facts e limpa a flag.
 *   3. Se limpo: devolve cache direto.
 *
 * Chamado pelo hook useUserFacts (frontend) quando o usuário abre a aba
 * "Mensagens da Axia" e pela IA do WhatsApp quando ela precisa do perfil.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return jsonResp({ error: 'unauthorized' }, 401);
    }

    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const userClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } },
    );

    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) return jsonResp({ error: 'invalid_token' }, 401);

    const userId = userData.user.id;
    const { data: profile } = await admin
      .from('profiles')
      .select('organization_id, phone, phone_normalized, birth_date, created_at, last_active_at')
      .eq('user_id', userId)
      .maybeSingle();

    if (!profile?.organization_id) return jsonResp({ facts: [] });
    const orgId = profile.organization_id as string;
    const phone = (profile.phone_normalized || profile.phone || '') as string;

    // 1. Cache decision
    const { data: dirty } = await admin
      .from('user_facts_dirty')
      .select('dimensions, marked_at')
      .eq('organization_id', orgId)
      .maybeSingle();

    const CACHE_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const needsCompute = !!dirty || (await isCacheStale(admin, orgId, phone, CACHE_MS, now));
    const dimsToCompute: string[] = dirty?.dimensions ?? ['financial', 'signals', 'behavior'];

    if (needsCompute && phone) {
      await computeAndUpsert(admin, userClient, orgId, phone, dimsToCompute, profile);
      await admin.from('user_facts_dirty').delete().eq('organization_id', orgId);
    }

    // 2. Return current facts
    const { data: facts } = await admin
      .from('whatsapp_user_facts')
      .select('id, fact_key, fact_value, confidence, source, occurrences, last_seen_at, dimension')
      .eq('organization_id', orgId)
      .eq('phone', phone)
      .order('dimension', { ascending: true })
      .order('last_seen_at', { ascending: false });

    // `notice:*` é relógio interno de cadência de aviso, não memória da pessoa.
    // Nunca aparece na tela — e apagar essas linhas reabriria avisos repetidos.
    const visible = (facts ?? []).filter((f: any) => !String(f?.fact_key ?? '').startsWith('notice:'));

    return jsonResp({ facts: visible });
  } catch (e) {
    console.error('[compute-user-facts] error:', e);
    return jsonResp({ error: String(e) }, 500);
  }
});

async function isCacheStale(admin: any, orgId: string, phone: string, cacheMs: number, now: number) {
  const { data } = await admin
    .from('whatsapp_user_facts')
    .select('last_seen_at')
    .eq('organization_id', orgId)
    .eq('phone', phone)
    .eq('dimension', 'financial')
    .order('last_seen_at', { ascending: false })
    .limit(1);
  const last = data?.[0]?.last_seen_at;
  if (!last) return true;
  return now - new Date(last).getTime() > cacheMs;
}

async function computeAndUpsert(
  admin: any,
  // Leituras financeiras usam a sessão da pessoa: membro só soma o que pode ver.
  reader: any,
  orgId: string,
  phone: string,
  dims: string[],
  profile: any,
) {
  const facts: Array<{ key: string; value: string; dim: string; confidence?: number }> = [];

  // ============ Dimension: behavior (sempre barato) ============
  if (dims.includes('behavior')) {
    if (profile.created_at) {
      facts.push({
        key: 'first_seen_at',
        value: new Date(profile.created_at).toISOString().slice(0, 10),
        dim: 'behavior',
        confidence: 1,
      });
    }
    if (profile.last_active_at) {
      facts.push({
        key: 'last_active_at',
        value: new Date(profile.last_active_at).toISOString().slice(0, 10),
        dim: 'behavior',
        confidence: 1,
      });
    }
  }

  // ============ Dimension: financial ============
  if (dims.includes('financial')) {
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    // Top expense category (últimos 90d)
    const { data: pagos } = await reader
      .from('contas_pagar')
      .select('valor, categoria, data_pagamento')
      .eq('organization_id', orgId)
      .eq('status', 'pago')
      .gte('data_pagamento', since);

    const catMap = new Map<string, number>();
    let totalExpense = 0;
    for (const p of pagos ?? []) {
      const v = Number(p.valor) || 0;
      totalExpense += v;
      if (p.categoria) catMap.set(p.categoria, (catMap.get(p.categoria) ?? 0) + v);
    }
    if (catMap.size > 0) {
      const top = [...catMap.entries()].sort((a, b) => b[1] - a[1])[0];
      const { data: catRow } = await admin
        .from('categorias')
        .select('nome')
        .eq('slug', top[0])
        .or(`organization_id.eq.${orgId},is_native.eq.true`)
        .limit(1)
        .maybeSingle();
      if (catRow?.nome) {
        facts.push({ key: 'top_expense_category', value: catRow.nome, dim: 'financial', confidence: 0.9 });
      }
    }
    if (totalExpense > 0) {
      facts.push({
        key: 'avg_monthly_expense',
        value: (totalExpense / 3).toFixed(2),
        dim: 'financial',
        confidence: 0.85,
      });
    }

    const { data: recebidos } = await reader
      .from('contas_receber')
      .select('valor, categoria, data_recebimento')
      .eq('organization_id', orgId)
      .eq('status', 'recebido')
      .gte('data_recebimento', since);

    const incomeMap = new Map<string, number>();
    let totalIncome = 0;
    for (const r of recebidos ?? []) {
      const v = Number(r.valor) || 0;
      totalIncome += v;
      if (r.categoria) incomeMap.set(r.categoria, (incomeMap.get(r.categoria) ?? 0) + v);
    }
    if (incomeMap.size > 0) {
      const top = [...incomeMap.entries()].sort((a, b) => b[1] - a[1])[0];
      const { data: catRow } = await admin
        .from('categorias')
        .select('nome')
        .eq('slug', top[0])
        .or(`organization_id.eq.${orgId},is_native.eq.true`)
        .limit(1)
        .maybeSingle();
      if (catRow?.nome) {
        facts.push({ key: 'top_income_source', value: catRow.nome, dim: 'financial', confidence: 0.9 });
      }
    }
    if (totalIncome > 0) {
      facts.push({
        key: 'avg_monthly_income',
        value: (totalIncome / 3).toFixed(2),
        dim: 'financial',
        confidence: 0.85,
      });
    }
    if (totalIncome > 0) {
      const rate = Math.max(0, Math.min(1, (totalIncome - totalExpense) / totalIncome));
      facts.push({
        key: 'savings_rate',
        value: (rate * 100).toFixed(1) + '%',
        dim: 'financial',
        confidence: 0.8,
      });
    }
  }

  // ============ Dimension: signals ============
  if (dims.includes('signals')) {
    const { count: goalCount } = await admin
      .from('goals')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('is_completed', false);
    facts.push({
      key: 'active_goal_count',
      value: String(goalCount ?? 0),
      dim: 'signals',
      confidence: 1,
    });

    const { data: topGoal } = await admin
      .from('goals')
      .select('nome:title, valor_atual:current_amount, valor_meta:target_amount')
      .eq('organization_id', orgId)
      .eq('is_completed', false)
      .order('current_amount', { ascending: false })
      .limit(1);
    if (topGoal?.[0]?.nome) {
      facts.push({
        key: 'active_goal_top',
        value: topGoal[0].nome,
        dim: 'signals',
        confidence: 1,
      });
    }

    const { data: profileInv } = await admin
      .from('investor_profiles')
      .select('profile_type')
      .eq('organization_id', orgId)
      .maybeSingle();
    if (profileInv?.profile_type) {
      facts.push({
        key: 'investor_profile',
        value: profileInv.profile_type,
        dim: 'signals',
        confidence: 1,
      });
    }
  }

  if (facts.length === 0) return;

  const rows = facts.map((f) => ({
    organization_id: orgId,
    phone,
    fact_key: f.key,
    fact_value: f.value,
    dimension: f.dim,
    confidence: f.confidence ?? 0.8,
    source: 'compute',
    occurrences: 1,
    last_seen_at: new Date().toISOString(),
  }));

  await admin
    .from('whatsapp_user_facts')
    .upsert(rows, { onConflict: 'organization_id,phone,fact_key' });
}

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
