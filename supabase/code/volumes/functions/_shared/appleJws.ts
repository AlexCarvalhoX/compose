/**
 * Confere um JWS assinado pela Apple (App Store Server Notifications v2):
 * cadeia x5c folha → intermediário → raiz, raiz idêntica à Apple Root CA G3
 * baixada de apple.com, e assinatura ES256 da folha. Falha = null (fail-closed).
 */
import * as x509 from 'npm:@peculiar/x509@1.12.3';

const APPLE_ROOT_URL = 'https://www.apple.com/certificateauthority/AppleRootCA-G3.cer';
let rootDerPromise: Promise<Uint8Array | null> | null = null;

function loadAppleRoot(): Promise<Uint8Array | null> {
  if (!rootDerPromise) {
    rootDerPromise = fetch(APPLE_ROOT_URL, { signal: AbortSignal.timeout(5000) })
      .then(async (r) => (r.ok ? new Uint8Array(await r.arrayBuffer()) : null))
      .catch(() => null)
      .then((v) => { if (!v) rootDerPromise = null; return v; });
  }
  return rootDerPromise;
}

function b64urlToBytes(s: string): Uint8Array {
  const p = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(p + '='.repeat((4 - (p.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64ToBytes(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export async function verifyAppleJws(jws: string, rootOverride?: Uint8Array): Promise<Record<string, unknown> | null> {
  try {
    const parts = jws.split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    if (header?.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length < 3) return null;
    const ders = (header.x5c as string[]).map(b64ToBytes);
    const root = rootOverride ?? await loadAppleRoot();
    if (!root || !sameBytes(ders[ders.length - 1], root)) return null;
    const certs = ders.map((d) => new x509.X509Certificate(d));
    const now = new Date();
    for (let i = 0; i < certs.length; i++) {
      const c = certs[i];
      if (c.notBefore > now || c.notAfter < now) return null;
      const issuer = certs[Math.min(i + 1, certs.length - 1)];
      if (!(await c.verify({ publicKey: await issuer.publicKey.export(), signatureOnly: true }))) return null;
    }
    const leafKey = await certs[0].publicKey.export({ name: 'ECDSA', namedCurve: 'P-256' } as any, ['verify']);
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      leafKey,
      b64urlToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return null;
    return JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch {
    return null;
  }
}
