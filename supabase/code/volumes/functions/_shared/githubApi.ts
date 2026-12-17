/**
 * Direct GitHub REST API client (`https://api.github.com`).
 *
 * Replaces `connector-gateway.lovable.dev/github` for release preview & workflow dispatch.
 * Retries transient errors only on read (GET) calls; never retries POST dispatches.
 */

const GITHUB_API_BASE = 'https://api.github.com'
const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504])

export interface GitHubApiOptions {
  attempts?: number
  logPrefix?: string
}

export async function githubApi(
  path: string,
  init: RequestInit = {},
  opts: GitHubApiOptions = {},
): Promise<Response> {
  const token = (Deno.env.get('GITHUB_TOKEN') || Deno.env.get('GITHUB_API_KEY') || '').trim()
  if (!token) {
    throw new Error('missing_github_token')
  }

  const method = (init.method || 'GET').toUpperCase()
  const isRead = method === 'GET' || method === 'HEAD'
  const attempts = isRead ? (opts.attempts ?? 4) : 1
  const url = path.startsWith('http') ? path : `${GITHUB_API_BASE}${path}`
  const logPrefix = opts.logPrefix ?? '[githubApi]'

  let lastRes: Response | null = null
  let lastErr: unknown = null

  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 600 * 2 ** (i - 1)))
    try {
      const res = await fetch(url, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'axia-release-bot',
          ...(init.headers || {}),
        },
      })
      if (res.ok || !RETRYABLE.has(res.status) || !isRead) return res
      if (lastRes) await lastRes.body?.cancel().catch(() => {})
      lastRes = res
      console.warn(`${logPrefix} retry ${i + 1}/${attempts} ${path} status=${res.status}`)
    } catch (e) {
      lastErr = e
      if (!isRead) throw e
      console.warn(`${logPrefix} retry ${i + 1}/${attempts} ${path} network=${(e as Error).message}`)
    }
  }

  if (lastRes) return lastRes
  throw lastErr ?? new Error('github_api_unreachable')
}
