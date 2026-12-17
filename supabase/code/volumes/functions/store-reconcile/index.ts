/**
 * Regra 28 (skill de lojas) — assinatura nunca presa.
 *
 * Avisos da Apple/Google podem se perder. Esta função pergunta à loja e grava
 * o fato pela MESMA porta dos avisos (`refreshStoreSubscription`). Sem resposta
 * da loja, nada muda (nunca rebaixa no escuro).
 *
 * Dois modos:
 *   - rotina (cron diário 07h BRT, só acorda se houver linha vencida):
 *     assinaturas "ativas" com data vencida há mais de 6h;
 *   - `{ mode: 'mine' }` com login: a tela de planos revalida sozinha ao abrir
 *     as assinaturas dos espaços da pessoa que já passaram da data — sem
 *     depender de "Já assinei — recuperar compra".
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { requireCronAuth } from '../_shared/cronAuth.ts';
import { refreshStoreSubscription, STORE_SUB_COLUMNS, type StoreSubRow } from '../_shared/storeNotifications.ts';

// Tolerância na virada da renovação: a loja pode levar algumas horas para cobrar.
const GRACE_HOURS = 6;
// Na tela: não perguntar de novo à loja a mesma linha em menos de 10 minutos.
const SCREEN_COOLDOWN_MIN = 10;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

// deno-lint-ignore no-explicit-any
async function refreshAll(admin: any, rows: StoreSubRow[]) {
  let renewed = 0, expired = 0, skipped = 0;
  for (const row of rows) {
    try {
      const outcome = await refreshStoreSubscription(admin, row);
      if (outcome === 'active') renewed++;
      else if (outcome === 'expired') expired++;
      else skipped++;
    } catch (e) {
      console.error('[store-reconcile]', row.id, e);
      skipped++;
    }
  }
  return { checked: rows.length, renewed, expired, skipped };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const url = Deno.env.get('SUPABASE_URL')!;
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const body = await req.json().catch(() => ({}));

  try {
    if (body?.mode === 'mine') {
      const userClient = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
        global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
      });
      const { data: u } = await userClient.auth.getUser();
      if (!u?.user) return json({ ok: false, error: 'unauthorized' }, 401);

      // Pertencer é vínculo: espaços vêm de organization_memberships.
      const { data: memberships } = await admin.from('organization_memberships')
        .select('organization_id').eq('user_id', u.user.id).eq('active', true);
      const orgIds = (memberships ?? []).map((m: { organization_id: string }) => m.organization_id);
      if (orgIds.length === 0) return json({ ok: true, checked: 0, renewed: 0, expired: 0, skipped: 0 });

      const now = new Date();
      const cooldown = new Date(now.getTime() - SCREEN_COOLDOWN_MIN * 60_000).toISOString();
      const { data: rows } = await admin.from('store_subscriptions')
        .select(STORE_SUB_COLUMNS)
        .in('organization_id', orgIds)
        .lt('expires_at', now.toISOString())
        .lt('updated_at', cooldown)
        .order('expires_at', { ascending: false })
        .limit(5);
      return json({ ok: true, ...(await refreshAll(admin, (rows ?? []) as StoreSubRow[])) });
    }

    const unauth = await requireCronAuth(req, corsHeaders);
    if (unauth) return unauth;

    const cutoff = new Date(Date.now() - GRACE_HOURS * 3600_000).toISOString();
    const { data: rows, error } = await admin.from('store_subscriptions')
      .select(STORE_SUB_COLUMNS)
      .in('status', ['active', 'grace'])
      .lt('expires_at', cutoff)
      .limit(200);
    if (error) return json({ ok: false, error: 'db_error' });
    const result = await refreshAll(admin, (rows ?? []) as StoreSubRow[]);
    console.log('[store-reconcile] daily', JSON.stringify(result));
    return json({ ok: true, ...result });
  } catch (e) {
    console.error('[store-reconcile] falha', e);
    return json({ ok: false, error: 'unexpected_error' });
  }
});
