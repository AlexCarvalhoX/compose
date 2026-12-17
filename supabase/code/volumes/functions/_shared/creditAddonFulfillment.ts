import { addonExpiresAt, findCreditAddonPack, type CreditAddonKey } from './pricing.ts';

export type CreditAddonProvider = 'pix' | 'stripe' | 'apple' | 'google' | 'gift' | 'referral';

export interface GrantCreditAddonParams {
  organizationId: string;
  userId: string;
  packKey: CreditAddonKey | string;
  paymentId: string;
  provider: CreditAddonProvider;
  /** Valor efetivamente pago em BRL; se omitido usa o preço da fonte única. */
  amountPaidBrl?: number | null;
  now?: Date;
}

export type GrantCreditAddonResult =
  | { ok: true; alreadyGranted: boolean; units: number; expiresAt: string; paymentId: string }
  | { ok: false; error: string };

/**
 * Credita um pacote extra de unidades em `credit_addons` de forma idempotente.
 *
 * Mesmo `paymentId` NUNCA credita duas vezes (proteção dupla: leitura prévia +
 * índice único parcial `uidx_credit_addons_payment_id` para corridas concorrentes).
 * Validade sempre calculada por `addonExpiresAt()` (30 dias corridos).
 */
export async function grantCreditAddonIdempotent(
  admin: any,
  params: GrantCreditAddonParams,
): Promise<GrantCreditAddonResult> {
  const pack = findCreditAddonPack(params.packKey);
  if (!pack) return { ok: false, error: 'invalid_pack_key' };

  const paymentId = String(params.paymentId ?? '').trim();
  if (!paymentId) return { ok: false, error: 'missing_payment_id' };

  const { data: existing, error: readErr } = await admin
    .from('credit_addons')
    .select('id, credits_purchased, expires_at, status')
    .eq('payment_id', paymentId)
    .maybeSingle();

  if (readErr) return { ok: false, error: readErr.message || 'read_failed' };
  if (existing) {
    return {
      ok: true,
      alreadyGranted: true,
      units: Number(existing.credits_purchased ?? pack.units),
      expiresAt: String(existing.expires_at ?? addonExpiresAt(params.now).toISOString()),
      paymentId,
    };
  }

  const expiresAt = addonExpiresAt(params.now).toISOString();
  const amountPaid =
    typeof params.amountPaidBrl === 'number' && Number.isFinite(params.amountPaidBrl) && params.amountPaidBrl >= 0
      ? Math.round(params.amountPaidBrl * 100) / 100
      : pack.priceBrl;

  const { error: insertErr } = await admin.from('credit_addons').insert({
    organization_id: params.organizationId,
    user_id: params.userId,
    credits_purchased: pack.units,
    credits_remaining: pack.units,
    amount_paid: amountPaid,
    payment_id: paymentId,
    provider: params.provider,
    status: 'active',
    expires_at: expiresAt,
  });

  if (insertErr) {
    // Corrida concorrente: outro worker/webhook gravou o mesmo payment_id primeiro.
    if (insertErr.code === '23505' || /duplicate key/i.test(String(insertErr.message ?? ''))) {
      const { data: winner } = await admin
        .from('credit_addons')
        .select('credits_purchased, expires_at')
        .eq('payment_id', paymentId)
        .maybeSingle();
      return {
        ok: true,
        alreadyGranted: true,
        units: Number(winner?.credits_purchased ?? pack.units),
        expiresAt: String(winner?.expires_at ?? expiresAt),
        paymentId,
      };
    }
    return { ok: false, error: insertErr.message || 'insert_failed' };
  }

  // Registra no livro-razão unificado de pagamentos (idempotente por chave composta).
  try {
    await admin.from('payment_history').upsert(
      {
        organization_id: params.organizationId,
        user_id: params.userId || '00000000-0000-0000-0000-000000000000',
        payment_method: params.provider,
        payment_type: 'addon_credits',
        amount: amountPaid,
        external_payment_id: paymentId,
      },
      { onConflict: 'external_payment_id,payment_type', ignoreDuplicates: true },
    );
  } catch (err) {
    console.error('[creditAddonFulfillment] payment_history log failed (non-blocking):', err);
  }

  return { ok: true, alreadyGranted: false, units: pack.units, expiresAt, paymentId };
}