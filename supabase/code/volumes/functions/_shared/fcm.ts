/**
 * FCM v1 HTTP helper para envio de push notifications.
 *
 * Requer env vars:
 *   FCM_SERVICE_ACCOUNT_JSON  — JSON completo da service account Firebase
 *   FCM_PROJECT_ID            — opcional; se omitido, extrai do service account
 *
 * Fluxo:
 *   1. Gera JWT assinado com RS256 (Web Crypto API, service account private key)
 *   2. Troca por access token no oauth2.googleapis.com/token
 *   3. POST no fcm.googleapis.com/v1/projects/<pid>/messages:send
 *
 * Tudo é fail-open: erro de infra não quebra o chamador.
 */

interface ServiceAccount {
  project_id?: string
  client_email?: string
  private_key?: string
  type?: string
}

interface FcmTokenResponse {
  access_token?: string
  expires_in?: number
  token_type?: string
}

export interface FcmSendResult {
  success: boolean
  fcmMessageId?: string | null
  error?: string
  code?: number
}

function parseServiceAccount(): ServiceAccount | null {
  const raw = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON')
  if (!raw) return null
  try {
    return JSON.parse(raw) as ServiceAccount
  } catch {
    return null
  }
}

function getProjectId(): string | null {
  const envPid = Deno.env.get('FCM_PROJECT_ID')
  if (envPid) return envPid
  return parseServiceAccount()?.project_id ?? null
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const base64 = pem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '')
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

function base64UrlEncode(input: Uint8Array): string {
  return btoa(String.fromCharCode(...input))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function stringToBytes(input: string): Uint8Array {
  return new TextEncoder().encode(input)
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const keyData = pemToArrayBuffer(pem)
  return await crypto.subtle.importKey(
    'pkcs8',
    keyData,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

async function signJwt(key: CryptoKey, header: string, payload: string): Promise<string> {
  const signingInput = `${header}.${payload}`
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    stringToBytes(signingInput) as unknown as BufferSource,
  )
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`
}

let cachedKey: CryptoKey | null = null
let cachedToken: { token: string; expiresAt: number } | null = null

async function getAccessToken(): Promise<string | null> {
  const sa = parseServiceAccount()
  if (!sa?.private_key || !sa.client_email) {
    console.warn('[fcm] service account missing private_key or client_email')
    return null
  }

  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token
  }

  try {
    if (!cachedKey) {
      cachedKey = await importPrivateKey(sa.private_key)
    }
    const now = Math.floor(Date.now() / 1000)
    const header = base64UrlEncode(stringToBytes(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
    const payload = base64UrlEncode(
      stringToBytes(
        JSON.stringify({
          iss: sa.client_email,
          sub: sa.client_email,
          scope: 'https://www.googleapis.com/auth/firebase.messaging',
          aud: 'https://oauth2.googleapis.com/token',
          iat: now,
          exp: now + 3600,
        }),
      ),
    )
    const jwt = await signJwt(cachedKey, header, payload)

    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    })
    const body = (await resp.json()) as FcmTokenResponse
    if (!resp.ok || !body.access_token) {
      console.warn('[fcm] token exchange failed:', resp.status, JSON.stringify(body))
      return null
    }
    cachedToken = {
      token: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    }
    return body.access_token
  } catch (e) {
    console.warn('[fcm] getAccessToken error:', e instanceof Error ? e.message : e)
    return null
  }
}

export async function sendFcmMessage(
  token: string,
  payload: {
    title: string
    body: string
    data?: Record<string, string>
    channelId?: string
  },
): Promise<FcmSendResult> {
  const projectId = getProjectId()
  if (!projectId) {
    return { success: false, error: 'FCM_PROJECT_ID missing' }
  }

  const accessToken = await getAccessToken()
  if (!accessToken) {
    return { success: false, error: 'fcm_access_token_failed' }
  }

  const message: Record<string, unknown> = {
    token,
    notification: { title: payload.title, body: payload.body },
    data: payload.data ?? {},
    android: {
      notification: {
        channel_id: payload.channelId ?? 'default',
        color: '#F97316',
        icon: 'ic_notification',
        sound: 'default',
      },
      priority: 'high',
    },
  }

  try {
    const resp = await fetch(
      `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ message }),
      },
    )
    const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>
    if (!resp.ok) {
      const err = JSON.stringify(body)
      console.warn('[fcm] send failed:', resp.status, err)
      return { success: false, error: err, code: resp.status }
    }
    return {
      success: true,
      fcmMessageId: (body?.name as string) ?? null,
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn('[fcm] send error:', msg)
    return { success: false, error: msg }
  }
}
