/**
 * Comparação de segredos e hashes em tempo constante.
 *
 * Evita atalhos de curto-circuito (`===`, `!==`, `.includes`) na conferência de
 * chaves de serviço, segredos de cron/webhook e hashes SHA-256 de OTP.
 * Retorna `false` se qualquer um dos valores estiver vazio.
 */
const encoder = new TextEncoder();

export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length === 0 || b.length === 0) return false;

  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);

  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const ba = i < bytesA.length ? bytesA[i] : 0;
    const bb = i < bytesB.length ? bytesB[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

/** Extrai o token Bearer do cabeçalho Authorization (vazio se ausente/malformado). */
export function extractBearer(req: Request): string {
  const auth = req.headers.get("authorization") || "";
  return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
}

/** Confere em tempo constante se o Bearer bate exatamente com um segredo esperado. */
export function isBearerEqual(req: Request, expectedSecret: string | null | undefined): boolean {
  return safeEqual(extractBearer(req), expectedSecret);
}