// PR-A3 — sync-plan-prices
// Cria um novo `stripe.prices.create()`, desativa o anterior no Stripe,
// e flipa o snapshot em `plan_price_snapshots` (antigo is_current=false,
// novo is_current=true). Chamável só por sys_admin.
//
// Body: { plan_key, price_cents?, seats?, units_pool?, display_name?, change_reason }
// Se nenhum campo comercial mudar → 400 (não abre snapshot inútil).
// Stripe: sempre cria price novo quando price_cents muda; caso contrário,
// só faz "snapshot administrativo" (ex.: mexeu no pool sem mexer no preço).

import 'https://deno.land/std@0.224.0/dotenv/load.ts';
import { serve } from 'https://deno.land/std@0.190.0/http/server.ts';
import Stripe from 'https://esm.sh/stripe@18.5.0';
import { createClient } from 'npm:@supabase/supabase-js@2.95.3';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` ${JSON.stringify(details)}` : '';
  console.log(`[sync-plan-prices] ${step}${d}`);
};

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeKey) throw new Error('STRIPE_SECRET_KEY não configurado');

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

    // ------- auth: sys_admin obrigatório -------
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Sem authorization header');
    const token = authHeader.replace('Bearer ', '');
    const authClient = createClient(supabaseUrl, anonKey);
    const { data: userData, error: userErr } = await authClient.auth.getUser(token);
    if (userErr || !userData.user) throw new Error(`Auth falhou: ${userErr?.message ?? 'sem user'}`);
    const userId = userData.user.id;

    const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
    const { data: isAdmin } = await admin.rpc('has_role', {
      _user_id: userId,
      _role: 'sys_admin',
    });
    if (!isAdmin) {
      return new Response(JSON.stringify({ error: 'forbidden: sys_admin only' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // ------- input -------
    const body = await req.json().catch(() => ({}));
    const {
      billing_period,
      plan_key,
      price_cents,
      seats,
      units_pool,
      display_name,
      change_reason,
      sync_mercadopago,
      margin_override,
      margin_override_reason,
    }: {
      billing_period?: 'monthly' | 'annual';
      plan_key?: string;
      price_cents?: number;
      seats?: number;
      units_pool?: number;
      display_name?: string;
      change_reason?: string;
      sync_mercadopago?: boolean;
      margin_override?: boolean;
      margin_override_reason?: string;
    } = body ?? {};
    const period: 'monthly' | 'annual' = billing_period === 'annual' ? 'annual' : 'monthly';

    if (!plan_key || typeof plan_key !== 'string') {
      return json(400, { error: 'plan_key obrigatório' });
    }
    if (!change_reason || typeof change_reason !== 'string' || change_reason.trim().length < 4) {
      return json(400, { error: 'change_reason obrigatório (mínimo 4 caracteres)' });
    }

    // ------- snapshot atual -------
    const { data: current, error: curErr } = await admin
      .from('plan_price_snapshots')
      .select('*')
      .eq('plan_key', plan_key)
      .eq('billing_period', period)
      .eq('is_current', true)
      .maybeSingle();
    if (curErr) throw new Error(`Leitura snapshot atual falhou: ${curErr.message}`);
    if (!current) return json(404, { error: `plan_key desconhecido: ${plan_key}` });

    // Merge: campos não fornecidos herdam do snapshot atual
    const nextPriceCents = Number.isInteger(price_cents) ? price_cents! : current.price_cents;
    const nextSeats = Number.isInteger(seats) ? seats! : current.seats;
    const nextUnitsPool = Number.isInteger(units_pool) ? units_pool! : current.units_pool;
    const nextDisplayName = display_name ?? current.display_name;

    if (nextPriceCents < 0 || nextSeats < 1 || nextUnitsPool < 0) {
      return json(400, { error: 'valores inválidos (price_cents≥0, seats≥1, units_pool≥0)' });
    }

    const priceChanged = nextPriceCents !== current.price_cents;
    const commercialChanged =
      priceChanged ||
      nextSeats !== current.seats ||
      nextUnitsPool !== current.units_pool ||
      nextDisplayName !== current.display_name;

    if (!commercialChanged) {
      return json(400, {
        error: 'nenhum campo comercial mudou (price_cents/seats/units_pool/display_name)',
      });
    }

    // ------- PR-C2: guard-rail de margem ≥ min_margin_pct (default 0.70) -------
    const settingsRes = await admin
      .from('app_settings')
      .select('key, value')
      .in('key', ['pricing.usd_per_unit', 'pricing.brl_per_usd', 'pricing.min_margin_pct', 'finance_settings']);
    const settings = new Map<string, number>();
    let finSettings: Record<string, unknown> | null = null;
    for (const row of settingsRes.data ?? []) {
      if (row.key === 'finance_settings' && row.value && typeof row.value === 'object') {
        finSettings = row.value as Record<string, unknown>;
        continue;
      }
      const v = (row.value as { value?: number } | null)?.value;
      if (typeof v === 'number' && Number.isFinite(v)) settings.set(row.key, v);
    }
    const usdPerUnit = settings.get('pricing.usd_per_unit') ?? 0.000596;
    const brlPerUsd = Number(finSettings?.usd_brl ?? settings.get('pricing.brl_per_usd') ?? 5.59) || 5.59;
    const aiMultiplier = Number(finSettings?.ai_multiplier ?? 1.5) || 1.5;
    const unitCostBrl = Number(finSettings?.unit_cost_brl ?? 0) || (usdPerUnit * brlPerUsd * aiMultiplier);
    const minMarginPct = settings.get('pricing.min_margin_pct') ?? 0.70;

    const priceBrl = nextPriceCents / 100;
    const feePct = priceBrl > 0 ? 0.029 + 0.39 / priceBrl : 0.029; // Stripe pior caso
    const netBrl = priceBrl - priceBrl * feePct;
    // No ciclo anual o preço é o TOTAL do ano; o custo do pool escala ×12
    const cycleMonths = period === 'annual' ? 12 : 1;
    const costBrl = nextUnitsPool * unitCostBrl * cycleMonths;
    const marginPct = netBrl > 0 ? (netBrl - costBrl) / netBrl : -1;

    log('margin check', {
      plan_key,
      priceBrl,
      units_pool: nextUnitsPool,
      marginPct: Number(marginPct.toFixed(4)),
      minMarginPct,
      override: !!margin_override,
    });

    if (marginPct < minMarginPct) {
      if (!margin_override) {
        return json(400, {
          error: 'margin_below_floor',
          message: `Margem projetada ${(marginPct * 100).toFixed(1)}% < piso ${(minMarginPct * 100).toFixed(0)}%. Envie margin_override=true + margin_override_reason.`,
          margin_pct: marginPct,
          min_margin_pct: minMarginPct,
        });
      }
      if (!margin_override_reason || margin_override_reason.trim().length < 8) {
        return json(400, {
          error: 'margin_override_reason obrigatório (mínimo 8 caracteres) quando margin_override=true',
        });
      }
    }

    // ------- Stripe: cria novo price se preço mudou -------
    const stripe = new Stripe(stripeKey, { apiVersion: '2025-08-27.basil' });
    let newStripePriceId: string | null = current.stripe_price_id;

    if (priceChanged) {
      log('creating stripe price', { plan_key, price_cents: nextPriceCents });

      // Precisamos de um product_id no Stripe. Se o preço atual já tem stripe_price_id,
      // pegamos o product de lá. Caso contrário, criamos product novo.
      let productId: string | null = null;
      if (current.stripe_price_id) {
        try {
          const oldPrice = await stripe.prices.retrieve(current.stripe_price_id);
          productId = typeof oldPrice.product === 'string' ? oldPrice.product : oldPrice.product.id;
        } catch (e) {
          log('retrieve old price failed, will create product', { msg: (e as Error).message });
        }
      }
      if (!productId) {
        const product = await stripe.products.create({
          name: nextDisplayName,
          metadata: { plan_key, source: 'sync-plan-prices' },
        });
        productId = product.id;
        log('created stripe product', { productId });
      }

      const newPrice = await stripe.prices.create({
        product: productId,
        unit_amount: nextPriceCents,
        currency: (current.currency || 'BRL').toLowerCase(),
        recurring: { interval: period === 'annual' ? 'year' : 'month' },
        metadata: { plan_key, billing_period: period, change_reason },
      });
      newStripePriceId = newPrice.id;
      log('created stripe price', { newStripePriceId });

      // Desativa preço antigo (assinantes existentes continuam nele — Stripe permite)
      if (current.stripe_price_id) {
        try {
          await stripe.prices.update(current.stripe_price_id, { active: false });
          log('deactivated old stripe price', { old: current.stripe_price_id });
        } catch (e) {
          log('deactivate old price failed (non-fatal)', { msg: (e as Error).message });
        }
      }
    }

    // ------- flip snapshot: atual → is_current=false + effective_to; cria novo com is_current=true -------
    // Precisa ser transacional. Como Supabase JS não expõe transação, usamos update+insert
    // e a unique constraint parcial `plan_price_snapshots_one_current_per_plan` nos protege
    // (se algo colidir, o insert falha antes de perder integridade).
    const nowIso = new Date().toISOString();

    const { error: closeErr } = await admin
      .from('plan_price_snapshots')
      .update({ is_current: false, effective_to: nowIso })
      .eq('id', current.id);
    if (closeErr) {
      log('fechar snapshot antigo falhou', { msg: closeErr.message });
      return json(500, { error: `fechar snapshot antigo: ${closeErr.message}` });
    }

    const { data: inserted, error: insErr } = await admin
      .from('plan_price_snapshots')
      .insert({
        plan_key,
        display_name: nextDisplayName,
        price_cents: nextPriceCents,
        currency: current.currency,
        seats: nextSeats,
        units_pool: nextUnitsPool,
        stripe_price_id: newStripePriceId,
        billing_period: period,
        is_current: true,
        effective_from: nowIso,
        change_reason: margin_override
          ? `${change_reason} [MARGIN_OVERRIDE: ${margin_override_reason}]`
          : change_reason,
        changed_by: userId,
      })
      .select('id')
      .single();

    if (insErr) {
      // Rollback do fechamento pra não deixar plano sem snapshot atual
      log('insert novo snapshot falhou, tentando rollback', { msg: insErr.message });
      await admin
        .from('plan_price_snapshots')
        .update({ is_current: true, effective_to: null })
        .eq('id', current.id);
      return json(500, { error: `insert novo snapshot: ${insErr.message}` });
    }

    log('sync ok', {
      plan_key,
      new_snapshot_id: inserted.id,
      price_changed: priceChanged,
      stripe_price_id: newStripePriceId,
    });

    // Encadeamento opcional: sincroniza também Mercado Pago
    let mercadopago_result: unknown = null;
    if (sync_mercadopago && priceChanged) {
      try {
        const mpRes = await fetch(`${supabaseUrl}/functions/v1/sync-mercadopago-prices`, {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ plan_key, billing_period: period, change_reason }),
        });
        mercadopago_result = await mpRes.json().catch(() => ({ ok: false, error: 'invalid json' }));
        log('mp chained', { plan_key, mercadopago_result });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log('mp chained failed (non-fatal)', { msg });
        mercadopago_result = { ok: false, error: msg };
      }
    }

    return json(200, {
      ok: true,
      plan_key,
      new_snapshot_id: inserted.id,
      previous_snapshot_id: current.id,
      price_changed: priceChanged,
      stripe_price_id: newStripePriceId,
      mercadopago_result,
      diff: {
        price_cents: { from: current.price_cents, to: nextPriceCents },
        seats: { from: current.seats, to: nextSeats },
        units_pool: { from: current.units_pool, to: nextUnitsPool },
        display_name: { from: current.display_name, to: nextDisplayName },
      },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log('ERROR', { msg });
    return json(500, { error: msg });
  }
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
