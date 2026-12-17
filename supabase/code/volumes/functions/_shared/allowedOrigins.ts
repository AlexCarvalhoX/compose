/**
 * Lista única de origens oficiais permitidas para redirecionamento pós-OAuth,
 * checkout Stripe e Billing Portal.
 *
 * Qualquer origem fora desta lista cai silenciosamente no domínio oficial
 * (`DEFAULT_APP_ORIGIN`), evitando open redirect sem gerar erro para o cliente.
 */
export const DEFAULT_APP_ORIGIN = "https://app-axia.com.br";

export const ALLOWED_APP_ORIGINS: readonly string[] = [
  "https://app-axia.com.br",
  "https://www.app-axia.com.br",
  "https://teste.app-axia.com.br",
  "https://axiagestao.lovable.app",
  "https://id-preview--e7ca05b7-6eec-4994-a4a9-dda671f324f6.lovable.app",
];

const ALLOWED_SET = new Set(ALLOWED_APP_ORIGINS);

export function isAllowedOrigin(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const origin = new URL(raw).origin;
    return ALLOWED_SET.has(origin);
  } catch {
    return false;
  }
}

/** Devolve apenas a origin limpa se estiver na whitelist; senão o domínio oficial. */
export function resolveAllowedOrigin(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return DEFAULT_APP_ORIGIN;
  try {
    const origin = new URL(raw).origin;
    return ALLOWED_SET.has(origin) ? origin : DEFAULT_APP_ORIGIN;
  } catch {
    return DEFAULT_APP_ORIGIN;
  }
}

/**
 * Valida uma URL completa de retorno (ex.: success_url, cancel_url, return_url).
 * - Se `rawUrl` tiver origin permitida, devolve `origin + pathname + search` limpos.
 * - Caso contrário, usa `resolveAllowedOrigin(originHeader) + defaultPath`.
 */
export function resolveAllowedRedirectUrl(
  rawUrl: string | null | undefined,
  originHeader: string | null | undefined,
  defaultPath: string,
): string {
  const safeDefaultPath = defaultPath.startsWith("/") ? defaultPath : `/${defaultPath}`;
  if (rawUrl && typeof rawUrl === "string") {
    try {
      const parsed = new URL(rawUrl);
      if (ALLOWED_SET.has(parsed.origin)) {
        const path = parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`;
        return `${parsed.origin}${path}${parsed.search}`;
      }
    } catch {
      // Cai no fallback abaixo
    }
  }
  return `${resolveAllowedOrigin(originHeader)}${safeDefaultPath}`;
}