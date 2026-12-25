/**
 * Consulta autoritativa às lojas (App Store Server API / Google Play Developer API).
 * Fonte única: compra no app e avisos das lojas perguntam à loja pelo MESMO caminho.
 * Payload recebido de fora nunca é confiado — só o identificador para consultar.
 */
const APPLE_ISSUER_ID = Deno.env.get('APPLE_IAP_ISSUER_ID');
const APPLE_KEY_ID = Deno.env.get('APPLE_IAP_KEY_ID');
const APPLE_PRIVATE_KEY = Deno.env.get('APPLE_IAP_PRIVATE_KEY');
const APPLE_BUNDLE_ID = Deno.env.get('APPLE_BUNDLE_ID') ?? 'br.com.app-axia';
const GOOGLE_SA_JSON = Deno.env.get('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON');
const ANDROID_PACKAGE = Deno.env.get('ANDROID_PACKAGE_NAME') ?? 'br.com.app_axia';


function b64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function pemToBytes(pem: string): ArrayBuffer {
  const body = pem.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  pem: string,
  algo: 'ES256' | 'RS256',
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToBytes(pem),
    algo === 'ES256'
      ? { name: 'ECDSA', namedCurve: 'P-256' }
      : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      algo === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' },
      key,
      new TextEncoder().encode(data),
    ),
  );
  return `${data}.${b64url(sig)}`;
}

/** Payload do JWS que a Apple devolve (assinado por ela, lido como fato). */
export function decodeJws(jws: string): Record<string, unknown> | null {
  try {
    const part = jws.split('.')[1];
    const padded = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)));
  } catch {
    return null;
  }
}

export async function appleLookup(transactionId: string) {
  if (!APPLE_ISSUER_ID || !APPLE_KEY_ID || !APPLE_PRIVATE_KEY) {
    return { error: 'apple_not_configured' as const };
  }
  const now = Math.floor(Date.now() / 1000);
  const token = await signJwt(
    { alg: 'ES256', kid: APPLE_KEY_ID, typ: 'JWT' },
    {
      iss: APPLE_ISSUER_ID,
      iat: now,
      exp: now + 600,
      aud: 'appstoreconnect-v1',
      bid: APPLE_BUNDLE_ID,
    },
    APPLE_PRIVATE_KEY,
    'ES256',
  );

  for (const host of ['api.storekit.itunes.apple.com', 'api.storekit-sandbox.itunes.apple.com']) {
    const resp = await fetch(`https://${host}/inApps/v1/subscriptions/${transactionId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) continue;
    const body = await resp.json();
    const item = body?.data?.[0]?.lastTransactions?.[0];
    const info = item?.signedTransactionInfo ? decodeJws(item.signedTransactionInfo) : null;
    const renewal = item?.signedRenewalInfo ? decodeJws(item.signedRenewalInfo) : null;
    if (!info) continue;
    const expiresMs = Number(info.expiresDate ?? 0);
    return {
      productId: String(info.productId ?? ''),
      originalTransactionId: String(info.originalTransactionId ?? transactionId),
      expiresAt: expiresMs ? new Date(expiresMs).toISOString() : null,
      active: expiresMs > Date.now(),
      autoRenewing: renewal?.autoRenewStatus === 1,
      raw: { info, renewal },
    };
  }
  return { error: 'apple_transaction_not_found' as const };
}

/**
 * Consulta transação avulsa (consumível) na App Store Server API.
 * Usa `/inApps/v1/transactions/{transactionId}` (assinaturas usam `/subscriptions/`).
 */
export async function appleConsumableLookup(transactionId: string) {
  if (!APPLE_ISSUER_ID || !APPLE_KEY_ID || !APPLE_PRIVATE_KEY) {
    return { error: 'apple_not_configured' as const };
  }
  if (!transactionId) return { error: 'missing_transaction_id' as const };
  const now = Math.floor(Date.now() / 1000);
  const token = await signJwt(
    { alg: 'ES256', kid: APPLE_KEY_ID, typ: 'JWT' },
    {
      iss: APPLE_ISSUER_ID,
      iat: now,
      exp: now + 600,
      aud: 'appstoreconnect-v1',
      bid: APPLE_BUNDLE_ID,
    },
    APPLE_PRIVATE_KEY,
    'ES256',
  );

  for (const host of ['api.storekit.itunes.apple.com', 'api.storekit-sandbox.itunes.apple.com']) {
    const resp = await fetch(
      `https://${host}/inApps/v1/transactions/${encodeURIComponent(transactionId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!resp.ok) continue;
    const body = await resp.json();
    const info = body?.signedTransactionInfo ? decodeJws(body.signedTransactionInfo) : null;
    if (!info) continue;
    const revoked = Boolean(info.revocationDate);
    const priceMillis = Number(info.price ?? 0);
    return {
      productId: String(info.productId ?? ''),
      transactionId: String(info.transactionId ?? transactionId),
      valid: !revoked && Boolean(info.productId),
      amountPaid: priceMillis > 0 ? priceMillis / 1000 : null,
      raw: info,
    };
  }
  return { error: 'apple_transaction_not_found' as const };
}

async function googleAccessToken(): Promise<string | null> {
  if (!GOOGLE_SA_JSON) return null;
  const sa = JSON.parse(GOOGLE_SA_JSON);
  const now = Math.floor(Date.now() / 1000);
  const assertion = await signJwt(
    { alg: 'RS256', typ: 'JWT' },
    {
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    sa.private_key,
    'RS256',
  );
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!resp.ok) return null;
  return (await resp.json())?.access_token ?? null;
}

export async function googleLookup(purchaseToken: string, productId: string) {
  const token = await googleAccessToken();
  if (!token) return { error: 'google_not_configured' as const };
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}` +
    `/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) return { error: 'google_purchase_not_found' as const };
  const body = await resp.json();
  const line = body?.lineItems?.[0];
  const expiry = line?.expiryTime ?? null;
  return {
    productId: line?.productId ?? productId,
    expiresAt: expiry,
    active: body?.subscriptionState === 'SUBSCRIPTION_STATE_ACTIVE' ||
      body?.subscriptionState === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
    autoRenewing: Boolean(line?.autoRenewingPlan?.autoRenewEnabled),
    raw: body,
  };
}

/**
 * Consulta compra avulsa (consumível) no Google Play Developer API v3.
 * `purchaseState === 0` confirma compra concluída (1 = cancelada, 2 = pendente).
 */
export async function googleConsumableLookup(purchaseToken: string, productId: string) {
  const token = await googleAccessToken();
  if (!token) return { error: 'google_not_configured' as const };
  if (!purchaseToken) return { error: 'missing_purchase_token' as const };
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}` +
    `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) return { error: 'google_purchase_not_found' as const };
  const body = await resp.json();
  return {
    productId,
    orderId: body?.orderId ? String(body.orderId) : null,
    valid: body?.purchaseState === 0,
    consumed: body?.consumptionState === 1,
    raw: body,
  };
}

/**
 * Estende a data de renovação na App Store Server API (máx. 2 chamadas/ano, até 90 dias cada).
 * `extendReasonCode: 1` = satisfação do cliente / benefício comercial.
 */
export async function appleExtendSubscription(
  originalTransactionId: string,
  extendByDays: number,
  requestIdentifier: string,
): Promise<{ ok: true; effectiveDate: string | null } | { ok: false; error: string }> {
  if (!APPLE_ISSUER_ID || !APPLE_KEY_ID || !APPLE_PRIVATE_KEY) {
    return { ok: false, error: 'apple_not_configured' };
  }
  if (!originalTransactionId || extendByDays <= 0 || extendByDays > 90) {
    return { ok: false, error: 'invalid_extend_params' };
  }
  const now = Math.floor(Date.now() / 1000);
  const token = await signJwt(
    { alg: 'ES256', kid: APPLE_KEY_ID, typ: 'JWT' },
    {
      iss: APPLE_ISSUER_ID,
      iat: now,
      exp: now + 600,
      aud: 'appstoreconnect-v1',
      bid: APPLE_BUNDLE_ID,
    },
    APPLE_PRIVATE_KEY,
    'ES256',
  );
  const payload = JSON.stringify({
    extendByDays,
    extendReasonCode: 1,
    requestIdentifier: requestIdentifier.slice(0, 128),
  });
  let lastErr = 'apple_extend_failed';
  for (const host of ['api.storekit.itunes.apple.com', 'api.storekit-sandbox.itunes.apple.com']) {
    const resp = await fetch(
      `https://${host}/inApps/v1/subscriptions/extend/${encodeURIComponent(originalTransactionId)}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: payload,
      },
    );
    if (resp.ok) {
      const body = await resp.json().catch(() => ({}));
      const ms = Number(body?.effectiveDate ?? 0);
      return { ok: true, effectiveDate: ms > 0 ? new Date(ms).toISOString() : null };
    }
    const errBody = await resp.text().catch(() => '');
    lastErr = `apple_http_${resp.status}:${errBody.slice(0, 120)}`;
  }
  return { ok: false, error: lastErr };
}

/**
 * Adia a próxima cobrança da assinatura no Google Play via subscriptionsv2:defer
 * (usa o etag retornado por googleLookup; cai para v3 purchases/subscriptions:defer se sem etag).
 */
export async function googleDeferSubscription(
  purchaseToken: string,
  productId: string,
  extendByDays: number,
): Promise<{ ok: true; newExpiryTime: string | null } | { ok: false; error: string }> {
  const token = await googleAccessToken();
  if (!token) return { ok: false, error: 'google_not_configured' };
  if (!purchaseToken || extendByDays <= 0) {
    return { ok: false, error: 'invalid_defer_params' };
  }

  const current = await googleLookup(purchaseToken, productId);
  if ('error' in current && current.error) return { ok: false, error: current.error };

  const etag = (current.raw as { etag?: string } | null)?.etag;
  if (etag) {
    const url =
      `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}` +
      `/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}:defer`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        deferralContext: {
          etag,
          deferDuration: `${extendByDays * 86400}s`,
        },
      }),
    });
    if (resp.ok) {
      const body = await resp.json().catch(() => ({}));
      const expiry = body?.itemExpiryTimeDetails?.[0]?.expiryTime ?? null;
      return { ok: true, newExpiryTime: expiry };
    }
  }

  if (!current.expiresAt) return { ok: false, error: 'google_missing_expiry' };
  const expectedMs = new Date(current.expiresAt).getTime();
  const desiredMs = expectedMs + extendByDays * 86400_000;
  const fallbackUrl =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}` +
    `/purchases/subscriptions/${encodeURIComponent(current.productId || productId)}` +
    `/tokens/${encodeURIComponent(purchaseToken)}:defer`;
  const resp = await fetch(fallbackUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      deferralInfo: {
        expectedExpiryTimeMillis: String(expectedMs),
        desiredExpiryTimeMillis: String(desiredMs),
      },
    }),
  });
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    return { ok: false, error: `google_http_${resp.status}:${errBody.slice(0, 120)}` };
  }
  const body = await resp.json().catch(() => ({}));
  const ms = Number(body?.newExpiryTimeMillis ?? 0);
  return { ok: true, newExpiryTime: ms > 0 ? new Date(ms).toISOString() : null };
}
/**
 * As chaves de conferência de compra funcionam? Só booleanos — nunca o valor.
 * Apple: a chave assina o token. Google: a conta de serviço recebe um acesso.
 * Usado pela esteira antes de montar (sem chave = cobrado e plano não liberado).
 */
export async function storeKeysHealth(): Promise<{ apple: boolean; google: boolean }> {
  let apple = false;
  if (APPLE_ISSUER_ID && APPLE_KEY_ID && APPLE_PRIVATE_KEY) {
    try {
      const now = Math.floor(Date.now() / 1000);
      await signJwt({ alg: 'ES256', kid: APPLE_KEY_ID, typ: 'JWT' },
        { iss: APPLE_ISSUER_ID, iat: now, exp: now + 60, aud: 'appstoreconnect-v1', bid: APPLE_BUNDLE_ID },
        APPLE_PRIVATE_KEY, 'ES256');
      apple = true;
    } catch { apple = false; }
  }
  let google = false;
  try { google = Boolean(await googleAccessToken()); } catch { google = false; }
  return { apple, google };
}
