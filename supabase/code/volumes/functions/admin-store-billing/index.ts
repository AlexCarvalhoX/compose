/**
 * Situação das compras pelas lojas, por loja. Apenas sys_admin.
 * Mostra quais chaves existem (nunca o valor), os endereços de aviso a colar
 * em cada loja e os últimos avisos/compras conferidas.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';

const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
const has = (k: string) => Boolean(Deno.env.get(k));

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const auth = req.headers.get('Authorization') ?? '';
  const url = Deno.env.get('SUPABASE_URL')!;
  const userClient = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } });
  const { data: u } = await userClient.auth.getUser();
  if (!u?.user) return json({ ok: false, error: 'unauthorized' });
  const { data: isAdmin } = await userClient.rpc('has_role', { _user_id: u.user.id, _role: 'sys_admin' });
  if (!isAdmin) return json({ ok: false, error: 'forbidden' });

  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const [events, subs] = await Promise.all([
    admin.from('store_notification_events').select('platform, notification_type, outcome, received_at').order('received_at', { ascending: false }).limit(20),
    admin.from('store_subscriptions').select('platform, status, updated_at').gte('updated_at', since),
  ]);
  const count = (p: string, s?: string) => (subs.data ?? []).filter((r) => r.platform === p && (!s || r.status === s)).length;
  const rtdn = Deno.env.get('GOOGLE_PLAY_RTDN_TOKEN');

  return json({
    ok: true,
    apple: {
      keys: { APPLE_IAP_ISSUER_ID: has('APPLE_IAP_ISSUER_ID'), APPLE_IAP_KEY_ID: has('APPLE_IAP_KEY_ID'), APPLE_IAP_PRIVATE_KEY: has('APPLE_IAP_PRIVATE_KEY') },
      notificationsUrl: `${url}/functions/v1/apple-store-notifications`,
      verified30d: count('apple'), active30d: count('apple', 'active'),
    },
    google: {
      keys: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: has('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'), GOOGLE_PLAY_RTDN_TOKEN: Boolean(rtdn) },
      notificationsUrl: rtdn ? `${url}/functions/v1/google-play-notifications?token=${rtdn}` : null,
      verified30d: count('google'), active30d: count('google', 'active'),
    },
    events: events.data ?? [],
  });
});
