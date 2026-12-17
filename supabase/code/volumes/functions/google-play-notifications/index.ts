/**
 * Google Play Real-time Developer Notifications (Pub/Sub push).
 * Endpoint de push: .../google-play-notifications?token=<GOOGLE_PLAY_RTDN_TOKEN>.
 * O conteúdo é só pista: o estado vem da Google Play Developer API.
 */
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { applyStoreNotification } from '../_shared/storeNotifications.ts';
import { safeEqual } from '../_shared/safeEqual.ts';

const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const expected = Deno.env.get('GOOGLE_PLAY_RTDN_TOKEN');
  const token = new URL(req.url).searchParams.get('token');
  if (!safeEqual(token, expected)) return ok({ ok: false, error: 'unauthorized' }, 401);
  try {
    const body = await req.json().catch(() => ({}));
    const raw = body?.message?.data;
    if (typeof raw !== 'string') return ok({ ok: false, error: 'invalid_payload' });
    const msg = JSON.parse(atob(raw));
    const sub = msg?.subscriptionNotification;
    if (!sub) return ok({ ok: true, outcome: msg?.testNotification ? 'test' : 'ignored' });
    const result = await applyStoreNotification({
      platform: 'google',
      eventId: String(body?.message?.messageId ?? crypto.randomUUID()),
      notificationType: String(sub.notificationType ?? ''),
      ref: String(sub.purchaseToken ?? ''),
      productId: sub.subscriptionId ? String(sub.subscriptionId) : undefined,
    });
    return ok({ ok: true, ...result });
  } catch (err) {
    console.error('[google-play-notifications] falha', err);
    return ok({ ok: false, error: 'unexpected_error' });
  }
});
