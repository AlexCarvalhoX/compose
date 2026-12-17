/**
 * mediaCompanion — um turno humano pode chegar em duas mensagens.
 *
 * Caso real (05/08/2026): o usuário manda o comprovante em imagem e, logo
 * depois, CITA a própria imagem escrevendo "Pagamento assinatura TV". Hoje o
 * segundo turno chega sem valor nenhum, o modelo não tem o que ancorar e o
 * sistema responde falha genérica — mesmo tendo lido a imagem segundos antes.
 *
 * Aqui o código entrega apenas o FATO: "a mensagem citada é uma mídia sua e a
 * leitura dela foi esta". Quem decide se o texto é legenda, correção ou assunto
 * novo continua sendo o modelo (NLP-first). A leitura recuperada também serve
 * de ancoragem de valor, então o guard anti-alucinação segue valendo — o valor
 * precisa existir na leitura da mídia ou no texto.
 *
 * Trace `ea3878b3` (05/08, 15:02Z) provou dois buracos: a leitura salva era o
 * placeholder "(imagem em anexo)" e todo o resgate dependia de o WhatsApp
 * entregar a citação. Por isso existem agora duas portas — citação e janela
 * recente — e um filtro que recusa sentinela como leitura.
 *
 * Custo: uma consulta ao artefato já persistido. A mídia NUNCA é relida.
 *
 * Kill switches: AXIA_MEDIA_COMPANION=0 (citação) e AXIA_RECENT_MEDIA=0 (janela).
 */

export interface MediaCompanion {
  source: 'audio' | 'image'
  reading: string
  media_url: string | null
  inbound_message_id: string
  /** O turno da mídia chegou a gravar lançamento? */
  had_entry: boolean
  /**
   * IDs dos lançamentos que ESSA mídia gerou. Sem eles o modelo só sabia que
   * "já virou lançamento" e tinha de adivinhar o alvo (trace 6da9dba9).
   */
  entry_refs: string[]
  /** Minutos decorridos desde a mídia (só no caminho por janela recente). */
  minutes_ago?: number
}

/** Artefato guarda `entry_refs` ora como string, ora como `{ id }`. */
export function normalizeEntryRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const ref of value) {
    const id = typeof ref === 'string'
      ? ref
      : String((ref as any)?.id ?? (ref as any)?.entry_id ?? '')
    const trimmed = id.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}


/** Janela padrão do caminho sem citação. Curta de propósito. */
const RECENT_WINDOW_MINUTES = 10

// Higienização de flags: companion de mídia e pista de mídia recente são
// comportamento fixo (switches nunca acionados).
function killed(): boolean {
  return false
}

function recentKilled(): boolean {
  return false
}

/**
 * Sentinela NÃO é leitura. "(imagem em anexo)" existe só para o turno de mídia
 * ter um texto; usá-la como leitura entrega ruído ao modelo e derruba a
 * ancoragem de valor.
 */
const PLACEHOLDERS = new Set([
  '(imagem em anexo)',
  '(áudio em anexo)',
  '(audio em anexo)',
  '__processing__',
])

export function isPlaceholderReading(value: unknown): boolean {
  const v = String(value ?? '').trim().toLowerCase()
  if (!v || v.length < 3) return true
  return PLACEHOLDERS.has(v)
}

/**
 * A leitura canônica de um turno de mídia. Quando o modelo não devolve
 * `reading`, ela é COMPOSTA do que ele já devolveu (citação do valor,
 * observação, descrição) — nunca inventada e nunca uma segunda chamada de IA.
 */
export function synthesizeReading(plan: unknown, transcript?: string | null): string {
  const direct = String((plan as any)?.reading ?? '').trim()
  if (direct && !isPlaceholderReading(direct)) return direct

  const t = String(transcript ?? '').trim()
  if (t && !isPlaceholderReading(t)) return t

  // O plano validado tem UM nome de campo: `operations` (plano mestre, Parte I
  // §1 — o alias `items` não existe mais). Ler o nome antigo era ler nada.
  const items = Array.isArray((plan as any)?.operations) ? (plan as any).operations : []
  const lines: string[] = []
  for (const it of items) {
    const parts = [
      String(it?.description ?? '').trim(),
      String(it?.amount_quote ?? '').trim(),
      String(it?.observation ?? '').trim(),
      String(it?.source_quote ?? '').trim(),
    ].filter((p) => p && !isPlaceholderReading(p))
    if (parts.length) lines.push(Array.from(new Set(parts)).join(' · '))
  }
  const quote = String((plan as any)?.reasoning_quote ?? '').trim()
  if (!lines.length && quote && !isPlaceholderReading(quote)) lines.push(quote)
  return lines.join('\n').slice(0, 1500)
}

function readingFrom(row: Record<string, unknown>): string {
  const extracted = (row?.extracted ?? {}) as Record<string, any>
  const candidates = [
    extracted?.reading,
    extracted?.plan?.reading,
    row?.transcript,
    row?.raw_text,
  ]
  for (const c of candidates) {
    const v = String(c ?? '').trim()
    if (v && !isPlaceholderReading(v)) return v
  }
  // Última porta: compõe da leitura estruturada que o plano já guardou.
  return synthesizeReading(extracted?.plan, null)
}

function toCompanion(row: Record<string, unknown>): MediaCompanion | null {
  const source = String(row.source ?? '')
  if (source !== 'audio' && source !== 'image') return null
  const reading = readingFrom(row)
  if (!reading) return null
  const entryRefs = normalizeEntryRefs(row.entry_refs)
  return {
    source,
    reading,
    media_url: (row.media_url as string | null) ?? null,
    inbound_message_id: String(row.inbound_message_id ?? ''),
    had_entry: entryRefs.length > 0,
    entry_refs: entryRefs,
  }
}

/**
 * A mensagem citada é uma mídia que EU mesmo (usuário) mandei e que já foi
 * lida neste histórico? Devolve a leitura salva, sem custo de IA.
 */
export async function resolveQuotedMedia(args: {
  supabase: any
  phone: string
  organizationId: string
  quotedStanzaId?: string | null
}): Promise<MediaCompanion | null> {
  const stanzaId = (args.quotedStanzaId ?? '').trim()
  if (!stanzaId || killed() || !args.supabase) return null

  try {
    const { data, error } = await args.supabase
      .from('whatsapp_turn_artifacts')
      .select('turn_id, source, media_url, transcript, raw_text, extracted, entry_refs, inbound_message_id, created_at')
      .eq('organization_id', args.organizationId)
      .or(`inbound_message_id.eq.${stanzaId},turn_id.eq.msg:${stanzaId}`)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error || !data) return null

    const companion = toCompanion(data as Record<string, unknown>)
    if (!companion) return null
    return { ...companion, inbound_message_id: stanzaId }
  } catch {
    return null
  }
}

/**
 * Sem citação: a última mídia lida deste telefone dentro de uma janela curta
 * entra como PISTA. O modelo decide se o texto de agora fala dela.
 */
export async function resolveRecentMedia(args: {
  supabase: any
  phone: string
  organizationId: string
  windowMinutes?: number
  excludeMessageId?: string | null
}): Promise<MediaCompanion | null> {
  if (recentKilled() || killed() || !args.supabase || !args.organizationId) return null
  const windowMinutes = args.windowMinutes ?? RECENT_WINDOW_MINUTES
  const since = new Date(Date.now() - windowMinutes * 60_000).toISOString()

  try {
    const { data, error } = await args.supabase
      .from('whatsapp_turn_artifacts')
      .select('turn_id, source, media_url, transcript, raw_text, extracted, entry_refs, inbound_message_id, created_at')
      .eq('organization_id', args.organizationId)
      .eq('phone', args.phone)
      .in('source', ['audio', 'image'])
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(3)
    if (error || !Array.isArray(data) || !data.length) return null

    for (const row of data) {
      const id = String((row as any).inbound_message_id ?? '')
      if (args.excludeMessageId && id && id === args.excludeMessageId) continue
      const companion = toCompanion(row as Record<string, unknown>)
      if (!companion) continue
      const createdAt = Date.parse(String((row as any).created_at ?? '')) || Date.now()
      return {
        ...companion,
        minutes_ago: Math.max(0, Math.round((Date.now() - createdAt) / 60_000)),
      }
    }
    return null
  } catch {
    return null
  }
}
