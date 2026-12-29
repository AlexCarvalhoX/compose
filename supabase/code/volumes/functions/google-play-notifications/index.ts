/**
 * Google Play Real-time Developer Notifications (Pub/Sub push).
 *
 * Autenticação (ordem de preferência):
 *  1. JWT OIDC do Google Pub/Sub (`Authorization: Bearer <id_token>`), validado
 *     contra as chaves públicas RS256 oficiais do Google (JWKS com cache 1h).
 *  2. Header `x-play-rtdn-token` validado em tempo constante contra `GOOGLE_PLAY_RTDN_TOKEN`.
 *  3. Fallback temporário de transição via `?token=` (logado como legado) até a
 *     assinatura Push no Google Cloud Pub/Sub migrar para OIDC.
 *
 * O conteúdo é só pista: o estado real vem sempre da Google Play Developer API.
 */
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { applyStoreNotification } from '../_shared/storeNotifications.ts';
import { extractBearer, safeEqual } from '../_shared/safeEqual.ts';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const JWKS_TTL_MS = 60 * 60 * 1000;

interface CachedJwks {
  fetchedAt: number;
  keys: JsonWebKey[];
}

let jwksCache: CachedJwks | null = null;

const ok = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function fetchGoogleJwks(forceRefresh = false): Promise<JsonWebKey[]> {
  if (!forceRefresh && jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }
  const res = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`jwks_http_${res.status}`);
  const data = await res.json();
  const keys = Array.isArray(data?.keys) ? (data.keys as JsonWebKey[]) : [];
  jwksCache = { fetchedAt: Date.now(), keys };
  return keys;
}

function expectedOidcAudience(): string {
  const explicit = Deno.env.get('GOOGLE_PLAY_PUBSUB_AUDIENCE')?.trim();
  if (explicit) return explicit;
  const base = (Deno.env.get('PUBLIC_SUPABASE_URL') || Deno.env.get('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  return `${base}/functions/v1/google-play-notifications`;
}

async function verifyGoogleOidcJwt(token: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_jwt' };
  const [headerB64, payloadB64, sigB64] = parts;

  let header: { alg?: string; kid?: string };
  let payload: { iss?: string; aud?: string; exp?: number; email?: string; email_verified?: boolean };
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64)));
  } catch {
    return { ok: false, reason: 'invalid_jwt_json' };
  }

  if (header.alg !== 'RS256' || !header.kid) return { ok: false, reason: 'invalid_jwt_alg' };
  if (!payload.iss || !GOOGLE_ISSUERS.has(payload.iss)) return { ok: false, reason: 'invalid_iss' };
  if (typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) {
    return { ok: false, reason: 'expired_jwt' };
  }
  if (payload.email_verified !== true) return { ok: false, reason: 'email_not_verified' };

  const expectedAud = expectedOidcAudience();
  const actualAud = String(payload.aud ?? '').split('?')[0];
  if (!expectedAud || actualAud !== expectedAud) return { ok: false, reason: 'invalid_aud' };

  const expectedEmail = Deno.env.get('GOOGLE_PLAY_PUBSUB_SA_EMAIL')?.trim().toLowerCase();
  if (expectedEmail && String(payload.email ?? '').trim().toLowerCase() !== expectedEmail) {
    return { ok: false, reason: 'invalid_sa_email' };
  }

  let keys = await fetchGoogleJwks(false);
  let jwk = keys.find((k) => (k as { kid?: string }).kid === header.kid);
  if (!jwk) {
    keys = await fetchGoogleJwks(true);
    jwk = keys.find((k) => (k as { kid?: string }).kid === header.kid);
  }
  if (!jwk) return { ok: false, reason: 'unknown_kid' };

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlToBytes(sigB64);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signature as BufferSource,
    signedData as BufferSource,
  );
  return valid ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}

async function authenticateRequest(req: Request): Promise<boolean> {
  const bearer = extractBearer(req);
  if (bearer) {
    const res = await verifyGoogleOidcJwt(bearer).catch((err) => {
      console.warn('[google-play-notifications] oidc_verify_error', (err as Error)?.message ?? String(err));
      return { ok: false as const, reason: 'verify_exception' };
    });
    if (!res.ok) console.warn('[google-play-notifications] oidc_rejected', res.reason);
    return res.ok;
  }

  const expected = Deno.env.get('GOOGLE_PLAY_RTDN_TOKEN');
  const headerToken = req.headers.get('x-play-rtdn-token');
  if (headerToken) {
    return safeEqual(headerToken, expected);
  }

  // Transição controlada: remover após habilitar OIDC no Google Cloud Pub/Sub.
  const queryToken = new URL(req.url).searchParams.get('token');
  if (queryToken && safeEqual(queryToken, expected)) {
    console.warn('[google-play-notifications] legacy_query_token_used');
    return true;
  }
  return false;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (!(await authenticateRequest(req))) return ok({ ok: false, error: 'unauthorized' }, 401);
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
