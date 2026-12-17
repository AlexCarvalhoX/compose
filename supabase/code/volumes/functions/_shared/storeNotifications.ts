/**
 * Aplica o estado ATUAL de uma assinatura de loja (Apple/Google) ao banco.
 * Nunca confia no conteúdo do aviso: pergunta à loja e grava esse fato.
 * Repetir dá o mesmo resultado (idempotente).
 *
 * Caminhos que usam esta MESMA porta:
 *   - aviso da loja (apple-store-notifications / google-play-notifications);
 *   - conferência diária e revalidação ao abrir os planos (store-reconcile).
 *
 * Regra 28 da skill de lojas — assinatura nunca presa:
 *   - a data de fim vem da loja e é gravada a cada consulta;
 *   - troca de plano feita na loja (upgrade/downgrade) atualiza o plano;
 *   - sem resposta da loja, nada é rebaixado no escuro;
 *   - só mexe no espaço se quem cobra ainda é esta loja (cortesia, Stripe e
 *     PIX nunca são sobrescritos).
 * Qualquer espaço sem acesso vira Gratuito pela regra derivada (`org_is_free`).
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';
import { appleLookup, googleLookup } from './storeLookup.ts';
import { parseStoreProductId } from './storeProducts.ts';

type Platform = 'apple' | 'google';

export interface StoreSubRow {
  id: string;
  organization_id: string;
  platform: Platform;
  product_id: string;
  original_transaction_id: string | null;
  purchase_token: string | null;
}

export const STORE_SUB_COLUMNS =
  'id, organization_id, platform, product_id, original_transaction_id, purchase_token';

/** Consulta a loja e grava o fato. Devolve 'active' | 'expired' | 'lookup_failed:<motivo>'. */
// deno-lint-ignore no-explicit-any
export async function refreshStoreSubscription(admin: any, sub: StoreSubRow): Promise<string> {
  const ref = sub.platform === 'apple' ? sub.original_transaction_id : sub.purchase_token;
  if (!ref) return 'lookup_failed:missing_reference';

  const lookup = sub.platform === 'apple'
    ? await appleLookup(ref)
    : await googleLookup(ref, sub.product_id);
  if ('error' in lookup) return `lookup_failed:${lookup.error}`;

  const status = lookup.active ? 'active' : 'expired';
  // Troca de plano feita na loja: o produto vigente é o que a loja diz.
  const changed = lookup.productId && lookup.productId !== sub.product_id
    ? parseStoreProductId(lookup.productId)
    : null;

  await admin.from('store_subscriptions').update({
    status, expires_at: lookup.expiresAt, auto_renewing: lookup.autoRenewing,
    raw_payload: lookup.raw, updated_at: new Date().toISOString(),
    ...(changed ? { product_id: lookup.productId, plan_key: changed.planKey, billing_cycle: changed.cycle } : {}),
  }).eq('id', sub.id);

  await admin.from('organizations')
    .update({
      trial_expires_at: lookup.expiresAt,
      ...(lookup.active ? { expired_at: null } : {}),
      ...(lookup.active && changed ? { plan_status: changed.planKey } : {}),
    })
    .eq('id', sub.organization_id).eq('payment_provider', sub.platform);

  return status;
}

export async function applyStoreNotification(args: {
  platform: Platform;
  eventId: string;
  notificationType: string | null;
  ref: string; // Apple: transactionId/originalTransactionId · Google: purchaseToken
  productId?: string;
}): Promise<{ outcome: string }> {
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const log = async (outcome: string, orgId: string | null = null) => {
    await admin.from('store_notification_events').upsert(
      { platform: args.platform, event_id: args.eventId, notification_type: args.notificationType,
        subscription_ref: args.ref.slice(0, 40), organization_id: orgId, outcome },
      { onConflict: 'platform,event_id' },
    );
    return { outcome };
  };

  if (!args.ref) return log('missing_reference');

  const refCol = args.platform === 'apple' ? 'original_transaction_id' : 'purchase_token';
  const { data: sub } = await admin.from('store_subscriptions')
    .select(STORE_SUB_COLUMNS).eq('platform', args.platform).eq(refCol, args.ref).maybeSingle();
  if (!sub) return log('unknown_subscription');

  const outcome = await refreshStoreSubscription(admin, sub as StoreSubRow);
  return log(outcome, sub.organization_id);
}
