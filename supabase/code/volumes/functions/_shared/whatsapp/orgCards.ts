/**
 * Helpers de cartões da organização para injeção no prompt do Intent
 * e fallback determinístico no estágio Execute.
 *
 * Fix 56.14 — match por emissor com preferência single-card.
 *
 * Cascata de resolução (do mais específico pro mais "óbvio"):
 *   1. last_four_digits exato                                → match direto
 *   2. nome do cartão como token (\bInter\b)                 → match direto
 *   3. emissor inferido do texto E só 1 cartão desse emissor → match com aviso
 *   4. emissor inferido E 2+ cartões                         → ambíguo, devolve null
 *   5. nada                                                  → null
 *
 * Justificativa: se o usuário só tem 1 Inter cadastrado, é óbvio que uma
 * notificação Inter é desse cartão — mesmo que o last4 da notificação não
 * bata com o last4 cadastrado (pode ser cartão virtual, físico vs cartão
 * adicional, ou last4 desatualizado).
 */

export interface OrgCardLite {
  id: string
  name: string
  brand: string | null
  last_four_digits: string | null
}

export type CardMatchReason =
  | 'by_last4'
  | 'by_name_token'
  | 'by_issuer_unique'
  | 'by_issuer_ambiguous'
  /** Só a BANDEIRA apareceu no texto (Mastercard/Visa/Elo). Nunca vincula. */
  | 'brand_only'
  | 'miss'

export interface CardMatchResult {
  card: OrgCardLite | null
  reason: CardMatchReason
  /** Quando reason='by_issuer_ambiguous' | 'brand_only', lista candidatos pra microergunta. */
  candidates?: OrgCardLite[]
  /** Emissor inferido do texto, quando aplicável (ex: "inter"). */
  inferredIssuer?: string | null
  /** Bandeira detectada no texto (ex: "Mastercard") quando reason='brand_only'. */
  detectedBrand?: string | null
  /** Last4 mencionado no texto que NÃO bateu (pra recibo de transparência). */
  mentionedLast4MissingMatch?: string | null
}

/** Carrega cartões ativos do org. Cache em memória do request. */
export async function getOrgCards(supabase: any, organizationId: string): Promise<OrgCardLite[]> {
  if (!supabase || !organizationId) return []
  try {
    const { data, error } = await supabase
      .from('credit_cards')
      .select('id, name, brand, last_four_digits')
      .eq('organization_id', organizationId)
      .eq('is_active', true)
      .order('name', { ascending: true })
      .limit(20)
    if (error) {
      console.warn('[orgCards] load failed:', error.message)
      return []
    }
    return (data ?? []) as OrgCardLite[]
  } catch (e) {
    console.warn('[orgCards] load exception:', (e as Error).message)
    return []
  }
}

/**
 * Bloco enxuto pra injetar no system prompt do Intent.
 */
export function formatOrgCardsBlock(cards: OrgCardLite[]): string {
  if (!cards || cards.length === 0) return ''
  const lines = cards.map((c) => {
    const parts: string[] = [c.name]
    const meta: string[] = []
    if (c.brand) meta.push(c.brand)
    if (c.last_four_digits) meta.push(`final ${c.last_four_digits}`)
    if (meta.length > 0) parts.push(`(${meta.join(', ')})`)
    return parts.join(' ')
  })
  return [
    '<CARTÕES_DO_ORG>',
    lines.join(' | '),
    '</CARTÕES_DO_ORG>',
    'Quando o texto da mensagem (incluindo OCR de imagem bancária ou transcrição de áudio) mencionar o NOME de um destes cartões — ou os 4 últimos dígitos — preencha `card` com o nome exato como aparece acima. Sinais comuns de OCR bancário: "no crédito", "no débito", "cartão final XXXX", nome do banco/emissor (Inter, Nubank, Itaú, Bradesco, BB, C6, XP, Will, PicPay, Caixa). Nesses casos a transação é SEMPRE despesa de cartão — preencha `category` com a melhor pista da descrição (ex: "GOOGLE ADS" → Marketing/Serviços; "UBER" → Transporte; "IFOOD" → Alimentação). Se nenhuma pista clara, use "Outros" — NUNCA deixe category vazio.',
    'IMPORTANTE: se o texto mencionar um cartão final XXXX que NÃO está na lista acima, ainda assim preencha `card` com o emissor detectado (ex: "Inter") — o backend desempata via single-card preference quando há só 1 cartão desse emissor cadastrado.',
  ].join('\n')
}

// ────────────────────────────────────────────────────────────────────────────
// Detector de emissor — reconhece bancos típicos em notificações/OCR
// ────────────────────────────────────────────────────────────────────────────

/**
 * Lista de emissores conhecidos no Brasil. Cada chave é o "issuer canônico"
 * e o array contém aliases que podem aparecer no texto bruto (header de
 * notificação, footer de SMS, transcrição de áudio).
 *
 * Boundaries são aplicadas com \b — "Internet" não bate com "Inter".
 */
const KNOWN_ISSUERS: Record<string, string[]> = {
  inter: ['inter', 'banco inter'],
  nubank: ['nubank', 'nu pagamentos', 'roxinho'],
  itau: ['itau', 'itaú', 'itaucard', 'itaú uniclass'],
  bradesco: ['bradesco', 'bradescard'],
  santander: ['santander'],
  bb: ['banco do brasil', 'bb cartoes', 'bb cartões'],
  caixa: ['caixa', 'caixa economica', 'caixa econômica'],
  c6: ['c6 bank', 'c6bank'],
  xp: ['xp investimentos', 'xp visa'],
  picpay: ['picpay'],
  will: ['will bank', 'willbank'],
  mercadopago: ['mercado pago', 'mercadopago'],
  neon: ['neon'],
  digio: ['digio'],
  sicoob: ['sicoob'],
  sicredi: ['sicredi'],
  next: ['next'],
  pan: ['banco pan', 'banco-pan'],
  safra: ['banco safra', 'safra'],
  btg: ['btg pactual'],
}

function stripAccentsLower(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

/**
 * Detecta o emissor canônico mencionado no texto.
 * Retorna a chave de KNOWN_ISSUERS (ex: 'inter', 'nubank') ou null.
 *
 * Estratégia: para cada emissor, testa cada alias com \bword\b boundary
 * sobre o texto sem acentos.
 */
export function detectIssuer(text: string | null | undefined): string | null {
  if (!text) return null
  const haystack = stripAccentsLower(text)
  for (const [issuerKey, aliases] of Object.entries(KNOWN_ISSUERS)) {
    for (const alias of aliases) {
      const a = stripAccentsLower(alias)
      const escaped = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(`\\b${escaped}\\b`, 'i')
      if (re.test(haystack)) return issuerKey
    }
  }
  return null
}

// ────────────────────────────────────────────────────────────────────────────
// Bandeira ≠ emissor (auditoria 30/07 — cupom da Farmácia São João)
// ────────────────────────────────────────────────────────────────────────────
//
// Cupom fiscal e maquininha imprimem a BANDEIRA ("MASTERCARD", "VISA") e o
// ADQUIRENTE ("CIELO", "REDE"). Nada disso identifica QUAL cartão do usuário
// foi usado — uma org pode ter 7 cartões Mastercard. Bandeira sozinha JAMAIS
// vincula cartão; ela só serve pra dizer, com honestidade, que o lançamento
// ficou sem vínculo e oferecer a lista curta de candidatos.
const CARD_BRANDS: Record<string, string[]> = {
  Mastercard: ['mastercard', 'master card', 'mastercad'],
  Visa: ['visa'],
  Elo: ['elo'],
  Hipercard: ['hipercard'],
  Amex: ['amex', 'american express'],
}

/** Detecta a bandeira citada no texto. Retorna o nome canônico ou null. */
export function detectBrand(text: string | null | undefined): string | null {
  if (!text) return null
  const haystack = stripAccentsLower(text)
  for (const [brand, aliases] of Object.entries(CARD_BRANDS)) {
    for (const alias of aliases) {
      const escaped = stripAccentsLower(alias).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(haystack)) return brand
    }
  }
  return null
}

function filterCardsByBrand(cards: OrgCardLite[], brand: string): OrgCardLite[] {
  const target = stripAccentsLower(brand)
  return cards.filter((c) => stripAccentsLower(c.brand || '') === target)
}



/** Extrai um "final XXXX" mencionado no texto (notificações bancárias). */
export function extractMentionedLast4(text: string | null | undefined): string | null {
  if (!text) return null
  const m = text.match(/\b(?:final|finais?|term[oa]?)\s*(\d{4})\b/i)
  if (m) return m[1]
  // fallback: 4 dígitos isolados após "cartão"
  const m2 = text.match(/cart[ãa]o\s+(?:com\s+)?(?:final\s+)?(\d{4})\b/i)
  return m2 ? m2[1] : null
}

/**
 * Filtra cartões cujo nome OU brand contenha um dos aliases do emissor.
 * Ex: issuer='inter' → cartões cujo name/brand bate "inter" ou "banco inter".
 */
function filterCardsByIssuer(cards: OrgCardLite[], issuer: string): OrgCardLite[] {
  const aliases = KNOWN_ISSUERS[issuer] || [issuer]
  return cards.filter((c) => {
    const name = stripAccentsLower(c.name || '')
    const brand = stripAccentsLower(c.brand || '')
    return aliases.some((a) => {
      const an = stripAccentsLower(a)
      return name.includes(an) || brand.includes(an)
    })
  })
}

/**
 * Resolução RICA com single-card preference.
 *
 * Use esta função em novos call sites; `findCardInText` permanece como
 * wrapper retrocompatível pra não quebrar quem já chama.
 *
 * @param text Texto bruto (descrição, raw_message, OCR concatenado)
 * @param cards Cartões ativos da org
 */
export function resolveCardFromText(
  text: string | null | undefined,
  cards: OrgCardLite[],
): CardMatchResult {
  if (!text || !cards || cards.length === 0) {
    return { card: null, reason: 'miss' }
  }
  const haystack = stripAccentsLower(text)
  const mentionedLast4 = extractMentionedLast4(text)

  // 1) Match exato por last_four_digits
  for (const c of cards) {
    if (c.last_four_digits && c.last_four_digits.length === 4) {
      if (haystack.includes(c.last_four_digits)) {
        return { card: c, reason: 'by_last4' }
      }
    }
  }

  // 2) Match por nome do cartão como token completo
  for (const c of cards) {
    const name = stripAccentsLower(c.name || '').trim()
    if (!name || name.length < 2) continue
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`\\b${escaped}\\b`, 'i')
    if (re.test(haystack)) {
      return { card: c, reason: 'by_name_token' }
    }
  }

  // 3) Detector de emissor + single-card preference
  const issuer = detectIssuer(text)
  if (issuer) {
    const candidates = filterCardsByIssuer(cards, issuer)
    if (candidates.length === 1) {
      return {
        card: candidates[0],
        reason: 'by_issuer_unique',
        inferredIssuer: issuer,
        mentionedLast4MissingMatch: mentionedLast4 && mentionedLast4 !== candidates[0].last_four_digits ? mentionedLast4 : null,
      }
    }
    if (candidates.length >= 2) {
      return {
        card: null,
        reason: 'by_issuer_ambiguous',
        candidates,
        inferredIssuer: issuer,
        mentionedLast4MissingMatch: mentionedLast4,
      }
    }
  }

  // 4) Bandeira sozinha (cupom fiscal / maquininha) — NUNCA vincula.
  //    Devolve os candidatos daquela bandeira só pra recibo honesto.
  const brand = detectBrand(text)
  if (brand) {
    return {
      card: null,
      reason: 'brand_only',
      detectedBrand: brand,
      candidates: filterCardsByBrand(cards, brand).slice(0, 4),
      inferredIssuer: issuer || null,
      mentionedLast4MissingMatch: mentionedLast4,
    }
  }

  return {
    card: null,
    reason: 'miss',
    inferredIssuer: issuer || null,
    mentionedLast4MissingMatch: mentionedLast4,
  }
}

/**
 * Wrapper retrocompatível. Devolve apenas o cartão (ou null) sem metadata.
 * Mantém caller existente funcionando enquanto migra gradualmente.
 *
 * Inclui agora também o caso `by_issuer_unique` (single-card preference) —
 * ou seja, callers existentes JÁ se beneficiam do fix sem mudar uma linha.
 */
export function findCardInText(
  text: string | null | undefined,
  cards: OrgCardLite[],
): OrgCardLite | null {
  return resolveCardFromText(text, cards).card
}
