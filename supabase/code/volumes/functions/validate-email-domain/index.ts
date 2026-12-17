/**
 * validate-email-domain — o domínio digitado recebe e-mail de verdade?
 *
 * Endereço com domínio inexistente (`teste01.com`) vira devolução permanente,
 * entra na lista de bloqueio e derruba a reputação do nosso remetente. Barrar
 * na hora do cadastro é a única correção que não custa reputação.
 *
 * Consulta DNS por HTTPS (Cloudflare, com Google como segunda opinião):
 *  - tem MX  → recebe e-mail
 *  - sem MX mas com A/AAAA → aceita (fallback legítimo do SMTP)
 *  - domínio não existe (NXDOMAIN) → barra
 *  - erro de rede/consulta → LIBERA (fail-open: nunca travar cadastro real)
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

const cache = new Map<string, { ok: boolean; reason: string; at: number }>()
const CACHE_TTL_MS = 10 * 60 * 1000

interface DohAnswer {
  Status?: number
  Answer?: Array<{ type: number; data: string }>
}

async function query(resolver: string, name: string, type: 'MX' | 'A'): Promise<DohAnswer | null> {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 3500)
    const res = await fetch(`${resolver}?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
      signal: ctrl.signal,
    })
    clearTimeout(t)
    if (!res.ok) return null
    return (await res.json()) as DohAnswer
  } catch {
    return null
  }
}

const RESOLVERS = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve']

async function domainAcceptsEmail(domain: string): Promise<{ ok: boolean; reason: string }> {
  for (const resolver of RESOLVERS) {
    const mx = await query(resolver, domain, 'MX')
    if (!mx) continue

    // NXDOMAIN = o domínio simplesmente não existe.
    if (mx.Status === 3) return { ok: false, reason: 'domain_not_found' }

    const hasMx = (mx.Answer ?? []).some((a) => a.type === 15)
    if (hasMx) return { ok: true, reason: 'mx' }

    const a = await query(resolver, domain, 'A')
    if (a?.Status === 3) return { ok: false, reason: 'domain_not_found' }
    const hasA = (a?.Answer ?? []).some((r) => r.type === 1 || r.type === 28)
    if (hasA) return { ok: true, reason: 'a_record_fallback' }

    return { ok: false, reason: 'no_mail_server' }
  }
  // Nenhum resolvedor respondeu: liberar. Nunca punir o usuário por falha nossa.
  return { ok: true, reason: 'dns_unavailable' }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  try {
    const body = await req.json().catch(() => ({}))
    const email = String(body?.email ?? '').trim().toLowerCase()
    const domain = email.includes('@') ? email.split('@')[1] : ''

    if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
      return json({ deliverable: false, reason: 'invalid_syntax' })
    }

    const cached = cache.get(domain)
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return json({ deliverable: cached.ok, reason: cached.reason, cached: true })
    }

    const result = await domainAcceptsEmail(domain)
    cache.set(domain, { ...result, at: Date.now() })

    return json({ deliverable: result.ok, reason: result.reason })
  } catch (e) {
    console.error('[validate-email-domain] erro inesperado', (e as Error).message)
    // Fail-open sempre.
    return json({ deliverable: true, reason: 'error_fail_open' })
  }
})
