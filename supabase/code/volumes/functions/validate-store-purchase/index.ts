/**
 * Conferência de compra feita na loja do aparelho (App Store / Google Play).
 *
 * O aplicativo NUNCA libera plano sozinho: ele manda o comprovante bruto e
 * este servidor pergunta à loja se a assinatura existe e está válida. Só
 * depois disso a organização recebe o plano.
 *
 * Nenhum caminho aqui inventa acesso: falta de credencial, comprovante que a
 * loja não reconhece ou assinatura vencida devolvem recusa honesta.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { parseStoreAddonProductId, parseStoreProductId } from '../_shared/storeProducts.ts';

import {
  appleConsumableLookup,
  appleLookup,
  googleConsumableLookup,
  googleLookup,
  storeKeysHealth,
} from '../_shared/storeLookup.ts';
import { grantCreditAddonIdempotent } from '../_shared/creditAddonFulfillment.ts';
import { processReferralReward } from '../_shared/referralReward.ts';
import { requireCronAuth } from '../_shared/cronAuth.ts';
import { safeEqual } from '../_shared/safeEqual.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

/** Resolução do ID vem da fonte única compartilhada (espelho do app). */
const parseProductId = parseStoreProductId;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));

    // Esteira de publicação: as chaves de conferência funcionam? Só sim/não,
    // nunca o valor. Sem elas a pessoa é cobrada e o plano não é liberado.
    // Exige token de CI (x-ci-token = ANDROID_CI_TOKEN) ou autenticação interna (cron/sys_admin).
    if (body?.healthcheck === true) {
      const ciSecret = Deno.env.get('ANDROID_CI_TOKEN') || '';
      const providedCi = req.headers.get('x-ci-token') || '';
      const ciOk = safeEqual(providedCi, ciSecret);
      if (!ciOk) {
        const authErr = await requireCronAuth(req, corsHeaders);
        if (authErr) return authErr;
      }
      const keys = await storeKeysHealth();
      return json({ ok: keys.apple && keys.google, ...keys });
    }

    const authHeader = req.headers.get('Authorization') ?? '';
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: userData } = await supabase.auth.getUser();
    const user = userData?.user;
    if (!user) return json({ ok: false, error: 'unauthorized' }, 401);

    const platform = body?.platform;
    const productId = String(body?.product_id ?? '');
    if (platform !== 'apple' && platform !== 'google') {
      return json({ ok: false, error: 'invalid_platform' });
    }
    const parsedAddon = parseStoreAddonProductId(productId);
    const parsed = parsedAddon ? null : parseProductId(productId);
    if (!parsedAddon && !parsed) return json({ ok: false, error: 'unknown_product' });

    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const { data: profile } = await admin
      .from('profiles')
      .select('organization_id')
      .eq('user_id', user.id)
      .maybeSingle();
    const orgId = profile?.organization_id;
    if (!orgId) return json({ ok: false, error: 'no_organization' });

    // Pacote extra consumível (compra avulsa na App Store ou Google Play).
    if (parsedAddon) {
      const txId = String(body?.transaction_id ?? '');
      const purchaseToken = String(body?.purchase_token ?? '');
      const lookup = platform === 'apple'
        ? await appleConsumableLookup(txId)
        : await googleConsumableLookup(purchaseToken, productId);

      if ('error' in lookup) return json({ ok: false, error: lookup.error });
      if (!lookup.valid) return json({ ok: false, error: 'purchase_not_valid' });
      if (lookup.productId && lookup.productId !== productId) {
        return json({ ok: false, error: 'product_mismatch' });
      }

      const paymentId = platform === 'apple'
        ? `apple:${(lookup as { transactionId: string }).transactionId}`
        : `google:${(lookup as { orderId: string | null }).orderId || purchaseToken}`;
      const amountPaidBrl = platform === 'apple'
        ? (lookup as { amountPaid: number | null }).amountPaid
        : null;

      const granted = await grantCreditAddonIdempotent(admin, {
        organizationId: orgId,
        userId: user.id,
        packKey: parsedAddon.packKey,
        paymentId,
        provider: platform,
        amountPaidBrl,
      });
      if (!granted.ok) return json({ ok: false, error: granted.error });

      return json({
        ok: true,
        kind: 'addon',
        pack_key: parsedAddon.packKey,
        units: granted.units,
        expires_at: granted.expiresAt,
        already_granted: granted.alreadyGranted,
      });
    }

    if (!parsed) return json({ ok: false, error: 'unknown_product' });

    const lookup = platform === 'apple'
      ? await appleLookup(String(body?.transaction_id ?? ''))
      : await googleLookup(String(body?.purchase_token ?? ''), productId);

    if ('error' in lookup) return json({ ok: false, error: lookup.error });
    if (!lookup.active) return json({ ok: false, error: 'subscription_not_active' });
    if (lookup.productId && lookup.productId !== productId) {
      return json({ ok: false, error: 'product_mismatch' });
    }

    await admin.from('store_subscriptions').upsert(
      {
        organization_id: orgId,
        user_id: user.id,
        platform,
        product_id: productId,
        plan_key: parsed.planKey,
        billing_cycle: parsed.cycle,
        original_transaction_id: platform === 'apple'
          ? (lookup as { originalTransactionId?: string }).originalTransactionId ?? null
          : null,
        purchase_token: platform === 'google' ? String(body?.purchase_token ?? '') : null,
        status: 'active',
        expires_at: lookup.expiresAt,
        auto_renewing: lookup.autoRenewing,
        raw_payload: lookup.raw,
        updated_at: new Date().toISOString(),
      },
      { onConflict: platform === 'apple' ? 'original_transaction_id' : 'purchase_token' },
    );

    await admin
      .from('organizations')
      .update({
        plan_status: parsed.planKey,
        payment_provider: platform,
        subscription_source: platform === 'apple' ? 'apple' : 'google_play',
        trial_expires_at: lookup.expiresAt,
        expired_at: null,
      })
      .eq('id', orgId);

    // Indicação: se o comprador entrou por convite, agenda liberação em 8 dias (idempotente).
    await processReferralReward(admin, orgId);

    return json({ ok: true, plan_key: parsed.planKey, expires_at: lookup.expiresAt });
  } catch (err) {
    console.error('[validate-store-purchase] falha', err);
    return json({ ok: false, error: 'unexpected_error' });
  }
});
