/**
 * App Store Server Notifications v2. URL a colar no App Store Connect
 * (Produção e Sandbox). O conteúdo é só pista: o estado vem da App Store Server API.
 */
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { verifyAppleJws } from '../_shared/appleJws.ts';
import { applyStoreNotification } from '../_shared/storeNotifications.ts';

const ok = (b: unknown) => new Response(JSON.stringify(b), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const body = await req.json().catch(() => ({}));
    // Só segue o que a Apple assinou de verdade (cadeia até a Apple Root CA G3).
    const outer = typeof body?.signedPayload === 'string' ? await verifyAppleJws(body.signedPayload) : null;
    if (!outer) {
      console.warn('[apple-store-notifications] assinatura recusada');
      return ok({ ok: true });
    }
    const data = (outer.data ?? {}) as Record<string, unknown>;
    const tx = typeof data.signedTransactionInfo === 'string' ? await verifyAppleJws(data.signedTransactionInfo) : null;
    const ref = String(tx?.originalTransactionId ?? tx?.transactionId ?? '');
    await applyStoreNotification({
      platform: 'apple',
      eventId: String(outer.notificationUUID ?? crypto.randomUUID()),
      notificationType: [outer.notificationType, outer.subtype].filter(Boolean).join(':') || null,
      ref,
    });
    // Resposta igual para todo caso: não revela se a assinatura existe.
    return ok({ ok: true });
  } catch (err) {
    console.error('[apple-store-notifications] falha', err);
    return ok({ ok: false, error: 'unexpected_error' });
  }
});
