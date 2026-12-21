/**
 * Bancada de provas — captura durável de casos reais.
 *
 * NÃO participa da decisão do turno: roda depois de `persistTrace`, best-effort,
 * e só arquiva o material (mensagem, mídia, envelope, decisão da IA) para que o
 * replay possa reproduzir o caso mais tarde. Nada daqui volta pro prompt nem
 * pro contrato.
 *
 * Captura é SELETIVA: turno que falhou, turno que o usuário corrigiu e turno
 * marcado à mão no admin. `whatsapp_turn_artifacts` expira em 7 dias e a URL da
 * Evolution morre antes disso — sem esta cópia não existe corpus de áudio/imagem.
 */

export type CaseFamily =
  | 'texto_simples'
  | 'lote'
  | 'parcelamento'
  | 'audio'
  | 'imagem'
  | 'imagem_com_legenda'
  | 'complemento_pos_midia'
  | 'edicao'
  | 'menu'
  | 'consulta'
  | 'conversa'

export interface CaseCaptureInput {
  supabase: any
  trace_id: string
  organization_id?: string | null
  phone: string
  source: 'text' | 'audio' | 'image'
  raw_message: string | null
  transcript: string | null
  /** Data URI da mídia recebida no turno (áudio/imagem). */
  media_data_uri?: string | null
  /** Todas as mídias da rajada, na mesma ordem entregue ao modelo. */
  media_data_uris?: string[] | null
  media_inputs?: Array<{ seq: number; message_id: string }> | null
  /** Texto enviado em mensagem separada da mídia, no mesmo turno (I.12d). */
  separate_texts?: Array<{ seq: number; text: string }> | null
  /** Legenda escrita na própria mídia (vazia quando não houve). */
  original_caption?: string | null
  quoted_message_id?: string | null
  envelope: unknown
  plan: unknown
  action: string | null
  final_status: string
  final_stage: string
  latency_ms: number
  tokens_in?: number | null
  tokens_out?: number | null
  /** Havia mídia recente/citada vinculada a este turno de texto. */
  linked_media?: boolean
  pending_menu?: boolean
  /** Resposta que a Axia enviou neste turno (para medir a VOZ, não só o plano). */
  axia_reply?: string | null
  /** Janela de coleta ligada no admin para este telefone. */
  collect_session?: boolean
}

const FAILURE_STAGES = /fail|error|empty_plan|exception|degraded|unsupported|no_items|no_tool_call|malformed|invalid|missing|blocked/i

/**
 * Item que chegou sem identidade de catálogo e caiu na genérica técnica.
 * Com o contrato exigindo um id REAL do catálogo, esse caminho deve ficar
 * vazio: se disparar, é bug com prova (13/08/2026, trace 2107cbcf).
 */
export function planHasDegradedClassification(plan: unknown): boolean {
  const operations = (plan as any)?.operations
  if (!Array.isArray(operations)) return false
  return operations.some((item: any) => item?.subcategory_estimated === true)
}



/** Chave em `app_settings` com a janela de coleta ligada no admin. */
export const COLLECT_SESSION_KEY = 'wa_case_collect_session'

const digitsOf = (phone: string) => (phone ?? '').replace(/\D/g, '')

/**
 * Janela de coleta: enquanto ligada no admin para um telefone, TODO turno dele
 * vira caso — inclusive o que deu certo. É o único jeito de ter gabarito de
 * conversa boa; sem isso o acervo só guarda falha.
 *
 * Nunca lança e nunca bloqueia: erro aqui significa "janela desligada".
 */
export async function isCollectSessionActive(supabase: any, phone: string): Promise<boolean> {
  try {
    const { data } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', COLLECT_SESSION_KEY)
      .maybeSingle()
    const phones = (data?.value as any)?.phones
    if (!phones || typeof phones !== 'object') return false
    const target = digitsOf(phone)
    if (target.length < 8) return false
    for (const [candidate, until] of Object.entries(phones)) {
      const raw = digitsOf(candidate)
      if (raw.length < 8) continue
      const same = target.endsWith(raw.slice(-8))
      if (!same) continue
      const deadline = Date.parse(String(until))
      if (Number.isFinite(deadline) && deadline > Date.now()) return true
    }
    return false
  } catch {
    return false
  }
}

/** Decide se o turno vira caso — e por quê. `null` = não arquiva. */
export function captureReasonFor(input: CaseCaptureInput): string | null {
  if (input.final_status !== 'success') return `falha:${input.final_stage}`
  if (FAILURE_STAGES.test(input.final_stage)) return `falha:${input.final_stage}`
  if (planHasDegradedClassification(input.plan)) return 'regressao:catalog_id_degraded'
  if ((input.plan as any)?.operations?.some((o: any) => Number(o.possible_duplicate_of) > 0)) return 'auditoria:possible_duplicate'
  // Edição logo depois de um lançamento é o sinal mais honesto de que a Axia
  // errou no turno anterior: o usuário teve que corrigir.
  if (input.action === 'editar') return 'correcao_do_usuario'
  // Sessão de teste: o turno deu certo, mas queremos medir a VOZ dele.
  if (input.collect_session) return 'sessao_de_teste'
  return null
}


export function classifyFamily(input: CaseCaptureInput): CaseFamily {
  const text = (input.raw_message ?? '').trim()
  const hasCaption = text.length > 0 && !/^\((?:imagem|áudio|audio|documento) em anexo\)$/i.test(text)

  if (input.source === 'audio') return 'audio'
  if (input.source === 'image') return hasCaption ? 'imagem_com_legenda' : 'imagem'
  if (input.pending_menu && /^\s*\d\s*$/.test(text)) return 'menu'
  if (input.linked_media) return 'complemento_pos_midia'
  if (input.action === 'editar') return 'edicao'
  if (input.action === 'consultar') return 'consulta'
  if (/\b\d+\s*x\s*\d/i.test(text)) return 'parcelamento'
  if (text.split('\n').filter((line) => line.trim()).length > 1) return 'lote'
  if (/\d/.test(text)) return 'texto_simples'
  return 'conversa'
}

/** Nenhum dado pessoal entra no acervo. */
export function anonymize(text: string | null): string | null {
  if (!text) return text
  return text
    .replace(/\+?\d{2}\s?\(?\d{2}\)?\s?9?\d{4}-?\d{4}/g, '<telefone>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>')
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '<cpf>')
}

async function hashPhone(phone: string): Promise<string> {
  const bytes = new TextEncoder().encode(`axia:${phone}`)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function decodeDataUri(dataUri: string): { bytes: Uint8Array; mime: string } | null {
  // O WhatsApp entrega áudio como `data:audio/ogg; codecs=opus;base64,…`. A
  // forma antiga só aceitava `data:tipo;base64,` e recusava TODO áudio em
  // silêncio (16/12/2026: 8 de 54 casos de áudio com mídia, o último em 25/08).
  const match = /^data:([^;,]+)(?:;[^;,]*)*;base64,(.+)$/s.exec(dataUri)
  if (!match) return null
  try {
    const binary = atob(match[2])
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return { bytes, mime: match[1] }
  } catch {
    return null
  }
}

function extensionFor(mime: string): string {
  if (mime.includes('ogg')) return 'ogg'
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3'
  if (mime.includes('wav')) return 'wav'
  if (mime.includes('png')) return 'png'
  if (mime.includes('webp')) return 'webp'
  if (mime.includes('pdf')) return 'pdf'
  return mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : 'bin'
}

/**
 * Arquiva o turno como caso quando ele se qualifica. Nunca lança: bancada de
 * prova não pode derrubar conversa de usuário.
 */
export { decodeDataUri as decodeCaseMediaDataUri }

export async function captureCaseIfNeeded(input: CaseCaptureInput): Promise<void> {
  try {
    const collecting = input.collect_session ?? await isCollectSessionActive(input.supabase, input.phone)
    const reason = captureReasonFor({ ...input, collect_session: collecting })
    if (!reason) return


    let mediaPath: string | null = null
    let mediaMime: string | null = null
    const archivedInputs: Array<Record<string, unknown>> = []
    const mediaUris = input.media_data_uris?.length
      ? input.media_data_uris
      : (input.media_data_uri ? [input.media_data_uri] : [])
    for (let index = 0; index < mediaUris.length; index++) {
      const decoded = decodeDataUri(mediaUris[index])
      if (decoded && decoded.bytes.byteLength <= 8 * 1024 * 1024) {
        const seq = input.media_inputs?.[index]?.seq ?? index + 1
        const path = `${input.source}/${input.trace_id}-${seq}.${extensionFor(decoded.mime)}`
        const { error } = await input.supabase.storage
          .from('wa-cases')
          .upload(path, decoded.bytes, { contentType: decoded.mime, upsert: true })
        if (error) {
          console.warn('[case_media_upload_failed]', error.message ?? String(error))
        } else {
          if (!mediaPath) {
            mediaPath = path
            mediaMime = decoded.mime
          }
          archivedInputs.push({
            seq,
            message_id: input.media_inputs?.[index]?.message_id ?? `media-${seq}`,
            kind: input.source,
            ...(index === 0 && input.separate_texts?.length
              ? { text: anonymize(input.original_caption ?? '')?.slice(0, 4000) ?? '' }
              : {}),
            media_path: path,
            media_mime: decoded.mime,
            quoted_message_id: index === 0 ? input.quoted_message_id ?? null : null,
          })
        }
      }
    }
    if (mediaUris.length && !archivedInputs.length) {
      // Mídia que não pôde ser guardada nunca mais some em silêncio.
      console.error('[case_media_not_archived]', JSON.stringify({
        trace_id: input.trace_id,
        source: input.source,
        inputs: mediaUris.length,
        head: String(mediaUris[0] ?? '').slice(0, 40),
      }))
    }
    // Texto separado da mídia é FATO próprio do turno: sem ele a bancada
    // reproduz como legenda e não prova o caminho real (I.12d).
    if (archivedInputs.length) {
      for (const t of input.separate_texts ?? []) {
        if (!String(t.text ?? '').trim()) continue
        archivedInputs.push({
          seq: Number(t.seq),
          message_id: `text-${t.seq}`,
          kind: 'text',
          text: anonymize(t.text)?.slice(0, 4000) ?? '',
          quoted_message_id: null,
        })
      }
    }
    if (!archivedInputs.length) {
      archivedInputs.push({
        seq: 1,
        message_id: 'text-1',
        kind: 'text',
        text: anonymize(input.raw_message)?.slice(0, 4000) ?? '',
        quoted_message_id: input.quoted_message_id ?? null,
      })
    }

    const { error } = await input.supabase.from('wa_case_library').upsert({
      trace_id: input.trace_id,
      organization_id: input.organization_id ?? null,
      phone_hash: await hashPhone(input.phone),
      family: classifyFamily(input),
      source: input.source,
      message: anonymize(input.raw_message)?.slice(0, 4000) ?? null,
      transcript: anonymize(input.transcript)?.slice(0, 8000) ?? null,
      media_path: mediaPath,
      media_mime: mediaMime,
      turn_inputs: archivedInputs,
      envelope: input.envelope ?? {},
      ai_decision: { action: input.action, plan: input.plan },
      axia_reply: anonymize(input.axia_reply ?? null)?.slice(0, 4000) ?? null,

      final_status: input.final_status,
      final_stage: input.final_stage,
      tokens_in: input.tokens_in ?? null,
      tokens_out: input.tokens_out ?? null,
      latency_ms: input.latency_ms,
      capture_reason: reason,
      status: reason.startsWith('regressao:') ? 'regressao' : 'novo',
    }, { onConflict: 'trace_id' })

    if (error) {
      console.warn('[case_capture_failed]', error.message ?? String(error))
      return
    }
    console.info('[case_captured]', JSON.stringify({
      trace_id: input.trace_id,
      reason,
      source: input.source,
      media: !!mediaPath,
    }))
  } catch (error) {
    console.warn('[case_capture_threw]', error instanceof Error ? error.message : String(error))
  }
}
