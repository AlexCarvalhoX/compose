// PR-B1 — sync-mercadopago-prices
// Complemento do PR-A3: sincroniza o snapshot atual de `plan_price_snapshots`
// com o Mercado Pago (preapproval_plan). Só sys_admin dispara.
//
// Body: { plan_key: string | "all", change_reason?: string }
// Retorna: { ok, synced: [...], skipped: [...], errors: [...] }
//
// Grandfathering: cria/atualiza preapproval_plan e grava o mp_id no snapshot atual.
// Assinantes ativos continuam no plano MP anterior até renovar.

import 'https://deno.land/std@0.224.0/dotenv/load.ts';
import { serve } from 'https://deno.land/std@0.190.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.95.3';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` ${JSON.stringify(details)}` : '';
  console.log(`[mp_sync] ${step}${d}`);
};

const MP_BASE = 'https://api.mercadopago.com';

type Snapshot = {
  id: string;
  plan_key: string;
  display_name: string;
  price_cents: number;
  currency: string;
  billing_period: string;
  mercadopago_plan_id: string | null;
};

/**
 * Mensal cobra o valor do mês; anual cobra o TOTAL do ano (guardado em
 * price_cents) numa única recorrência a cada 12 meses — mesma convenção
 * do Stripe (interval 'year').
 */
function recurringFor(snap: Snapshot) {
  const isAnnual = snap.billing_period === 'annual';
  return {
    frequency: isAnnual ? 12 : 1,
    frequency_type: 'months' as const,
    transaction_amount: snap.price_cents / 100, // anual já guarda o TOTAL do ano
    currency_id: (snap.currency || 'BRL').toUpperCase(),
  };
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const mpToken = Deno.env.get('MERCADOPAGO_ACCESS_TOKEN');
    if (!mpToken) return json(200, { ok: false, error: 'MERCADOPAGO_ACCESS_TOKEN não configurado' });

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

    // auth sys_admin
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json(200, { ok: false, error: 'sem authorization header' });
    const token = authHeader.replace('Bearer ', '');
    const authClient = createClient(supabaseUrl, anonKey);
    const { data: userData, error: userErr } = await authClient.auth.getUser(token);
    if (userErr || !userData.user) {
      return json(200, { ok: false, error: `auth falhou: ${userErr?.message ?? 'sem user'}` });
    }

    const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
    const { data: isAdmin } = await admin.rpc('has_role', {
      _user_id: userData.user.id,
      _role: 'sys_admin',
    });
    if (!isAdmin) return json(200, { ok: false, error: 'forbidden: sys_admin only' });

    const body = await req.json().catch(() => ({}));
    const { plan_key, change_reason }: { plan_key?: string; change_reason?: string } = body ?? {};

    if (!plan_key || typeof plan_key !== 'string') {
      return json(200, { ok: false, error: 'plan_key obrigatório (use "all" pra todos)' });
    }

    // carrega snapshots atuais
    let query = admin
      .from('plan_price_snapshots')
      .select('id, plan_key, display_name, price_cents, currency, billing_period, mercadopago_plan_id')
      .eq('is_current', true);
    if (plan_key !== 'all') query = query.eq('plan_key', plan_key);

    const { data: snapshots, error: snapErr } = await query;
    if (snapErr) return json(200, { ok: false, error: `leitura snapshots: ${snapErr.message}` });
    if (!snapshots || snapshots.length === 0) {
      return json(200, { ok: false, error: `nenhum snapshot atual para plan_key=${plan_key}` });
    }

    const synced: unknown[] = [];
    const skipped: unknown[] = [];
    const errors: unknown[] = [];

    for (const snap of snapshots as Snapshot[]) {
      try {
        const recurring = recurringFor(snap);
        const amount = recurring.transaction_amount;
        const planLabel = `${snap.display_name}${snap.billing_period === 'annual' ? ' (anual)' : ''}`;
        if (amount <= 0) {
          skipped.push({ plan_key: snap.plan_key, reason: 'price_cents=0 (plano gratuito)' });
          continue;
        }

        if (snap.mercadopago_plan_id) {
          // update existente
          const res = await mpFetch(
            `${MP_BASE}/preapproval_plan/${snap.mercadopago_plan_id}`,
            'PUT',
            mpToken,
            {
              reason: planLabel,
              auto_recurring: recurring,
            },
          );
          if (!res.ok) throw new Error(`PUT ${snap.mercadopago_plan_id}: ${res.status} ${res.text}`);
          log('updated', {
            plan_key: snap.plan_key,
            mp_id: snap.mercadopago_plan_id,
            new_amount: amount,
          });
          synced.push({
            plan_key: snap.plan_key,
            billing_period: snap.billing_period,
            action: 'update',
            mp_id: snap.mercadopago_plan_id,
            amount,
          });
        } else {
          // create novo
          const res = await mpFetch(`${MP_BASE}/preapproval_plan`, 'POST', mpToken, {
            reason: planLabel,
            auto_recurring: recurring,
            back_url: 'https://app-axia.com.br/planos',
          });
          if (!res.ok || !res.data?.id) {
            throw new Error(`POST preapproval_plan: ${res.status} ${res.text}`);
          }
          const mpId = res.data.id as string;
          const { error: updErr } = await admin
            .from('plan_price_snapshots')
            .update({ mercadopago_plan_id: mpId })
            .eq('id', snap.id);
          if (updErr) throw new Error(`persistir mp_id: ${updErr.message}`);
          log('created', { plan_key: snap.plan_key, mp_id: mpId, amount });
          synced.push({ plan_key: snap.plan_key, billing_period: snap.billing_period, action: 'create', mp_id: mpId, amount });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log('ERROR plan', { plan_key: snap.plan_key, msg });
        errors.push({ plan_key: snap.plan_key, error: msg });
      }
    }

    return json(200, {
      ok: errors.length === 0,
      change_reason: change_reason ?? null,
      synced,
      skipped,
      errors,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log('FATAL', { msg });
    return json(200, { ok: false, error: msg });
  }
});

async function mpFetch(
  url: string,
  method: 'POST' | 'PUT',
  token: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; data: any; text: string }> {
  const r = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  return { ok: r.ok, status: r.status, data, text: text.slice(0, 500) };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
