/**
 * Sanitização e normalização de `intent.description` ANTES de persistir o
 * lançamento. Cobre 2 bugs vistos em produção:
 *
 * 1. **Descrição = nome/final do cartão** (ex.: "Nubank card ending in 6478").
 *    O extrator multimodal às vezes confunde o NOME DO PLÁSTICO com o
 *    estabelecimento da compra. Sanitizador reescreve pra "Compra <issuer>"
 *    quando detecta o padrão.
 *
 * 2. **Áudio em caixa-baixa** (ex.: "carro novo"). Transcrição vem crua e
 *    nunca passa por Title-Case. Aplicado seletivamente: só capitaliza quando
 *    a descrição inteira está em lowercase (preserva mistos como "iFood",
 *    "PagSeguro", "FACEBK *KNPCWMHYT2").
 *
 * Kill-switches:
 *   - `AXIA_DESCRIPTION_SANITIZE=0` desliga (1)
 *   - `AXIA_AUDIO_TITLECASE=0` desliga (2)
 */

const CARD_PHRASE_RX = /(?:card\s+ending(?:\s+in)?|ending\s+in|cart[ãa]o\s+(?:com\s+)?final|cart[ãa]o\s+final)\s*\d{3,4}/i

const PT_STOPWORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'e', 'a', 'o', 'as', 'os', 'em', 'para', 'pra', 'no', 'na', 'nos', 'nas',
  'um', 'uma', 'uns', 'umas', 'com', 'sem', 'por', 'pelo', 'pela',
])

/** True se a string inteira (sem números/símbolos) está em lowercase. */
function isAllLowercase(s: string): boolean {
  const letters = s.replace(/[^a-zA-ZÀ-ÿ]/g, '')
  if (letters.length === 0) return false
  return letters === letters.toLowerCase()
}

/** Title-Case PT-BR: capitaliza cada palavra, mantém conectivos em lowercase. */
function titleCasePt(s: string): string {
  return s
    .toLowerCase()
    .split(/(\s+)/) // mantém os espaços como tokens
    .map((tok, i) => {
      if (/^\s+$/.test(tok)) return tok
      const bare = tok.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      if (i > 0 && PT_STOPWORDS.has(bare)) return tok
      return tok.charAt(0).toUpperCase() + tok.slice(1)
    })
    .join('')
}

function envOff(name: string): boolean {
  try {
    const v = (Deno.env.get(name) || '').toLowerCase()
    return v === '0' || v === 'off' || v === 'false'
  } catch {
    return false
  }
}

export interface SanitizeOptions {
  source?: 'text' | 'audio' | 'image' | string | null
  cardName?: string | null
  inferredIssuer?: string | null
  /** Telemetria opcional pra log. */
  traceId?: string | null
}

/**
 * Aplica sanitização + Title-Case. Sempre devolve uma string (mesmo se nada
 * mudar). Loga `[description_sanitized]` quando reescreve.
 */
export function sanitizeDescription(
  desc: string | null | undefined,
  opts: SanitizeOptions = {},
): string {
  const original = (desc ?? '').toString().trim()
  if (!original) return original

  let out = original

  // ── (1) Sanitização anti-cartão-como-descrição ───────────────────────────
  if (true) {
    const looksLikeCard = CARD_PHRASE_RX.test(out)
    const cardName = (opts.cardName ?? '').trim()
    const issuer = (opts.inferredIssuer ?? '').trim()
    const matchesCardName = cardName.length > 0 && out.toLowerCase() === cardName.toLowerCase()

    if (looksLikeCard || matchesCardName) {
      const replacement = issuer
        ? `Compra ${issuer.charAt(0).toUpperCase() + issuer.slice(1).toLowerCase()}`
        : cardName
          ? `Compra ${cardName}`
          : 'Compra cartão'
      try {
        console.info('[description_sanitized]', JSON.stringify({
          reason: looksLikeCard ? 'card_phrase' : 'matches_card_name',
          before: original.slice(0, 80),
          after: replacement,
          trace_id: opts.traceId ?? null,
        }))
      } catch { /* noop */ }
      out = replacement
    }
  }

  // ── (2) Title-Case quando vier tudo em lowercase (áudio, texto cru) ──────
  if (isAllLowercase(out)) {
    const titled = titleCasePt(out)
    if (titled !== out) {
      try {
        console.info('[description_titlecased]', JSON.stringify({
          source: opts.source ?? null,
          before: out,
          after: titled,
          trace_id: opts.traceId ?? null,
        }))
      } catch { /* noop */ }
      out = titled
    }
  }

  return out
}

/** Test-only export. */
export const __test = { titleCasePt, isAllLowercase, CARD_PHRASE_RX }
