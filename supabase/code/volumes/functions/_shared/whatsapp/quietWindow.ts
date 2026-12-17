// PR-A — Quiet Window Universal (Layer A do plano "AXIA dominando a bola")
import { FLAG_REGISTRY, flagEnv } from '../flags/registry.ts'
//
// Decisão: o Worker NÃO entrega um job assim que ele entra. Espera um curto
// período de silêncio do telefone (default 800ms). Se outra mensagem chega
// dentro da janela, o timer reinicia. Quando o silêncio bate, todas as
// mensagens viram UM único turno conversacional (com `turn_inputs[]`).
//
// Por que aqui (módulo isolado) e não inline no worker:
//   - permite testes Deno puros sem subir o worker
//   - kill switch único (AXIA_QUIET_WINDOW=1) — default OFF, zero regressão
//   - aplicável a qualquer kind (text/audio/image/mix)
//
// IMPORTANTE: este módulo é PURO (não toca DB). O worker decide o que
// persistir baseado no resultado: defer vs flush.

export type AnyJob = {
  id: string
  phone: string
  message_type?: string | null
  created_at: string
  /**
   * Estado real na fila. Job que já saiu de `pending` foi assumido por outro
   * ciclo do worker — ele NÃO pode voltar a ser vencedor de fusão, senão a
   * segunda tentativa bate em `no_row` e vira falsa anomalia (Move Q.2).
   */
  status?: string | null
  raw_payload?: any
}


export type QuietWindowDecision =
  | { action: 'defer'; reason: 'awaiting_quiet_window'; oldestAgeMs: number; jobIds: string[] }
  | {
      action: 'flush'
      turnInputs: TurnInput[]
      winnerId: string
      mergedIds: string[]
      reason: 'silence_observed' | 'max_wait_reached' | 'max_size_reached'
      /**
       * Hint pro worker: quando true, NÃO mergear — cada job vira seu próprio
       * turno (fan-out). Ativa quando há kinds mistos (text+audio+image) ou
       * algum texto é uma pergunta/comando independente (termina em ?/! ou é
       * uma query clara). Engolir essas mensagens num turno único = perda de
       * resposta pro usuário.
       */
      shouldFanOut: boolean
    }
  | { action: 'passthrough'; reason: 'killswitch_off' | 'single_job_outside_window' | 'no_pending_jobs' }

export type TurnInput = {
  seq: number
  job_id: string
  kind: 'text' | 'audio' | 'image' | 'document' | 'other'
  text?: string
  media_url?: string
  created_at: string
  /** Mensagem responde/cita outra: ação isolada, nunca funde com vizinhas. */
  cited?: boolean
  /**
   * Chave da mensagem no WhatsApp. É o que permite BAIXAR a mídia de cada
   * input da rajada — sem ela, o turno vencedor ouvia só o próprio áudio e os
   * demais eram encerrados sem nunca chegar ao modelo.
   */
  message_key?: unknown
  message_id?: string
  instance?: string
}


export type QuietWindowConfig = {
  enabled: boolean
  quietWindowMs: number
  maxTurnWaitMs: number
  maxTurnSize: number
}

export function loadQuietWindowConfig(env: { get(k: string): string | undefined }): QuietWindowConfig {
  const enabled = (env.get(flagEnv('AXIA_QUIET_WINDOW')) ?? '').trim() === '1'
  return { enabled, ...loadQuietWindowParams(env) }
}

/** Params numéricos (apenas via env, tuning operacional). */
export function loadQuietWindowParams(env: { get(k: string): string | undefined }): Omit<QuietWindowConfig, 'enabled'> {
  const num = (k: string, d: number): number => {
    const raw = env.get(k)
    if (!raw) return d
    const n = parseInt(raw, 10)
    return Number.isFinite(n) && n > 0 ? n : d
  }
  return {
    quietWindowMs: num('AXIA_QUIET_WINDOW_MS', FLAG_REGISTRY.AXIA_QUIET_WINDOW_MS.default),
    maxTurnWaitMs: num('AXIA_QUIET_WINDOW_MAX_WAIT_MS', FLAG_REGISTRY.AXIA_QUIET_WINDOW_MAX_WAIT_MS.default),
    maxTurnSize: num('AXIA_QUIET_WINDOW_MAX_SIZE', FLAG_REGISTRY.AXIA_QUIET_WINDOW_MAX_SIZE.default),
  }
}

/**
 * Lê o switch `whatsapp.quiet_window` da tabela `app_settings`.
 * Default ON (true). Env `AXIA_QUIET_WINDOW=off` força desligar (botão de pânico).
 */
export async function isQuietWindowEnabled(): Promise<boolean> {
  const { getBooleanFlag } = await import('../featureFlags.ts')
  return getBooleanFlag('whatsapp.quiet_window', {
    defaultValue: true,
    envOverride: 'AXIA_QUIET_WINDOW',
  })
}


function detectKind(job: AnyJob): TurnInput['kind'] {
  const t = String(job.message_type || '').toLowerCase()
  if (t === 'text') return 'text'
  if (t === 'audio') return 'audio'
  if (t === 'image' || t === 'photo') return 'image'
  if (t === 'document') return 'document'
  return 'other'
}

function extractText(job: AnyJob): string | undefined {
  const msg = job?.raw_payload?.data?.message
  const conv = msg?.conversation
  const ext = msg?.extendedTextMessage?.text
  if (typeof conv === 'string' && conv.length > 0) return conv
  if (typeof ext === 'string' && ext.length > 0) return ext
  // Legenda da mídia é texto do usuário: sem ela, a fusão com um texto
  // vizinho apagava a legenda original.
  const cap = msg?.imageMessage?.caption ?? msg?.documentMessage?.caption
  if (typeof cap === 'string' && cap.length > 0) return cap
  return undefined
}

function extractMediaUrl(job: AnyJob): string | undefined {
  const msg = job?.raw_payload?.data?.message
  return msg?.audioMessage?.url
    || msg?.imageMessage?.url
    || msg?.documentMessage?.url
    || undefined
}

/**
 * Citação (reply do WhatsApp) em QUALQUER tipo: texto, áudio ou imagem.
 * O id da mensagem apontada mora no `contextInfo` de cada variante.
 */
function detectCited(job: AnyJob): boolean {
  const msg = job?.raw_payload?.data?.message ?? {}
  const ctxs = [
    msg?.extendedTextMessage?.contextInfo,
    msg?.audioMessage?.contextInfo,
    msg?.imageMessage?.contextInfo,
    msg?.documentMessage?.contextInfo,
    msg?.contextInfo,
    job?.raw_payload?.data?.contextInfo,
  ]
  return ctxs.some((c) => !!(c?.stanzaId || c?.quotedMessage))
}


/**
 * Decide o que fazer com o conjunto de jobs PENDENTES de UM telefone.
 * Entrada: jobs já filtrados (fresh, não stale, não deferidos por outro motivo).
 */
export function evaluateQuietWindow(
  jobs: AnyJob[],
  nowMs: number,
  config: QuietWindowConfig,
): QuietWindowDecision {
  if (!config.enabled) {
    return { action: 'passthrough', reason: 'killswitch_off' }
  }
  if (jobs.length === 0) {
    return { action: 'passthrough', reason: 'single_job_outside_window' }
  }

  // Move Q.2 — só decide sobre trabalho que ainda é da fila. Job já assumido
  // por outro ciclo (status ≠ pending) sai da avaliação: refundi-lo produzia
  // um segundo flush do MESMO vencedor, rejeitado pelo banco.
  const pending = jobs.filter((j) => {
    const s = j.status == null ? 'pending' : String(j.status)
    return s === 'pending'
  })
  if (pending.length === 0) {
    return { action: 'passthrough', reason: 'no_pending_jobs' }
  }

  const sorted = [...pending].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
  )

  const oldest = sorted[0]
  const newest = sorted[sorted.length - 1]
  const oldestAgeMs = nowMs - new Date(oldest.created_at).getTime()
  const newestAgeMs = nowMs - new Date(newest.created_at).getTime()

  // Cap por tamanho: estourou MAX_SIZE → flush imediato
  if (sorted.length >= config.maxTurnSize) {
    return buildFlush(sorted, 'max_size_reached')
  }

  // Cap por tempo: o turno como um todo já passou do limite → flush
  if (oldestAgeMs >= config.maxTurnWaitMs) {
    return buildFlush(sorted, 'max_wait_reached')
  }

  // Álbum do WhatsApp anuncia quantas fotos vêm (`albumMessage.expectedImageCount`).
  // Enquanto faltar alguma, o turno espera até o teto — as fotos do mesmo
  // envio são UMA leitura, nunca turnos separados (24/11/2026: 2 fotos viraram
  // 2 turnos e 3 ampulhetas). Fato estrutural do protocolo, sem palavras.
  if (albumMissingParts(sorted)) {
    return { action: 'defer', reason: 'awaiting_quiet_window', oldestAgeMs, jobIds: sorted.map((j) => j.id) }
  }

  // Comprovante e texto chegam em mensagens separadas e em qualquer ordem
  // (foto encaminhada costuma chegar DEPOIS do texto digitado — 20/10/2026,
  // Henrique: "Parcela telefone" 0,7s antes do Pix). Enquanto a outra metade
  // pode estar a caminho, a janela estica até o teto que já existe. Critério
  // estrutural: tipo da mensagem, legenda e tamanho — nunca lista de palavras.
  const window = awaitsCompanion(sorted)
    ? Math.max(config.quietWindowMs, config.maxTurnWaitMs)
    : config.quietWindowMs

  // Silêncio observado: última msg já passou da janela → flush
  if (newestAgeMs >= window) {
    // Caso especial: 1 job único que já está fora da janela
    // (não é turbulência, é só mensagem normal solta) → passthrough
    if (sorted.length === 1) {
      return { action: 'passthrough', reason: 'single_job_outside_window' }
    }
    return buildFlush(sorted, 'silence_observed')
  }

  // Ainda dentro da janela de silêncio: defer
  return {
    action: 'defer',
    reason: 'awaiting_quiet_window',
    oldestAgeMs,
    jobIds: sorted.map((j) => j.id),
  }
}

/**
 * Expande fusões anteriores antes de criar uma nova. Um job ainda pendente pode
 * já carregar `turn_inputs[]` porque outro worker o escolheu como vencedor.
 * Tratar esse job como uma folha apagava os descendentes na fusão seguinte.
 */
export function flattenTurnInputs(sorted: AnyJob[]): TurnInput[] {
  const candidates: TurnInput[] = []
  for (const job of sorted) {
    const nested = Array.isArray(job?.raw_payload?.turn_inputs)
      ? job.raw_payload.turn_inputs as TurnInput[]
      : []
    if (nested.length) {
      candidates.push(...nested)
      continue
    }
    candidates.push({
      seq: 0,
      job_id: job.id,
      kind: detectKind(job),
      text: extractText(job),
      media_url: extractMediaUrl(job),
      created_at: job.created_at,
      cited: detectCited(job),
      message_key: job?.raw_payload?.data?.key ?? undefined,
      message_id: job?.raw_payload?.data?.key?.id ?? undefined,
      instance: job?.raw_payload?.instance ?? undefined,
    })
  }

  const unique = new Map<string, TurnInput>()
  for (const input of candidates) {
    const identity = String(input.job_id || input.message_id || '')
    if (!identity || unique.has(identity)) continue
    unique.set(identity, input)
  }
  return [...unique.values()]
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    .map((input, index) => ({ ...input, seq: index + 1 }))
}

/**
 * A janela só estica quando o turno ainda está "pela metade": uma mídia
 * sozinha sem legenda, ou um texto curto sozinho sem valor e sem pergunta
 * (cara de legenda: "Parcela telefone"). Texto completo responde na hora.
 */
export function awaitsCompanion(sorted: AnyJob[]): boolean {
  if (sorted.length !== 1) return false
  const job = sorted[0]
  const kind = detectKind(job)
  const text = (extractText(job) || '').trim()
  if (kind === 'image' || kind === 'document') return !text
  if (kind !== 'text' || !text) return false
  if (detectCited(job)) return false
  if (/[?!]$/.test(text) || /\d/.test(text)) return false
  return text.split(/\s+/).filter(Boolean).length <= 4
}

/** Exatamente UMA imagem/documento + textos, sem citação: comprovante e legenda. */
export function isMediaWithCompanionText(inputs: TurnInput[]): boolean {
  if (inputs.length < 2 || inputs.some((i) => i.cited)) return false
  const media = inputs.filter((i) => i.kind === 'image' || i.kind === 'document')
  const texts = inputs.filter((i) => i.kind === 'text')
  if (media.length !== 1 || media.length + texts.length !== inputs.length) return false
  return texts.every((t) => !/\?$/.test((t.text || '').trim()))
}

function buildFlush(
  sorted: AnyJob[],
  reason: 'silence_observed' | 'max_wait_reached' | 'max_size_reached',
): QuietWindowDecision {
  const turnInputs = flattenTurnInputs(sorted)
  // Comprovante + texto: a MÍDIA é o turno (o texto sobe como legenda).
  const mediaInput = isMediaWithCompanionText(turnInputs)
    ? turnInputs.find((i) => i.kind === 'image' || i.kind === 'document')
    : undefined
  const winnerId = mediaInput && sorted.some((j) => j.id === mediaInput.job_id)
    ? mediaInput.job_id
    : sorted[0].id

  return {
    action: 'flush',
    turnInputs,
    winnerId,
    mergedIds: sorted.filter((j) => j.id !== winnerId).map((j) => j.id),
    reason,
    shouldFanOut: shouldFanOut(turnInputs),
  }
}

/**
 * Decide se um conjunto de turn_inputs deve sofrer fan-out (cada um vira
 * turno próprio) em vez de coalesce (1 turno só).
 *
 * Regra: SÓ coalesce quando todos os inputs são fragmentos de texto curtos
 * sem pontuação terminal (cenário "tô escrevendo aos pedaços"). Qualquer
 * coisa diferente — áudio, imagem, pergunta com '?', exclamação, comando
 * claro tipo "quanto gastei" — vira fan-out pra cada mensagem ser
 * processada e respondida individualmente.
 */
export function shouldFanOut(inputs: TurnInput[]): boolean {
  if (inputs.length <= 1) return false
  // Citação é ação isolada: quem aponta uma mensagem quer mexer NAQUELA.
  // Fundir com vizinhas apagava o alvo (imagem/áudio/texto, mesma regra).
  if (inputs.some((i) => i.cited)) return true
  // Plano mestre (Parte I): imagem seguida de texto é UMA decisão.
  if (isMediaWithCompanionText(inputs)) return false
  // Heterogêneo de kinds → sempre fan-out
  const kinds = new Set(inputs.map((i) => i.kind))
  if (kinds.size > 1) return true
  // Rajada de ÁUDIO homogênea é UM ditado só: a pessoa fala, respira, fala
  // de novo. Estourar em turnos cegos fazia a Axia perder o contexto e
  // responder pergunta desconexa (19/08/2026, 51997804800: 4 turnos cegos).
  if (kinds.has('audio')) return false
  // Demais kinds não-texto (imagem, documento) → fan-out: cada comprovante
  // é um documento completo, com leitura e recibo próprios.
  if (!kinds.has('text')) return true
  // Todos texto: se algum termina em ?/! ou é "comando independente",
  // não dá pra concatenar como fragmento — fan-out.
  for (const inp of inputs) {
    const t = (inp.text || '').trim()
    if (!t) continue
    if (/[?!]$/.test(t)) return true
    // Comandos/queries reconhecíveis em qualquer parte
    if (/^(quanto|como|onde|quando|qual|quais|por que|porque|me mostra|mostra|lista|listar|relat[óo]rio|saldo|extrato|oi|ol[áa]|bom dia|boa tarde|boa noite|tudo bem|que dia|muda|troca|altera|corrige|vence|vencimento|cart[aã]o|categoria|subcategoria)/i.test(t)) {
      return true
    }
    // Texto longo (>80 chars) provavelmente é enunciado completo
    if (t.length > 80) return true
  }
  // Dois ou mais lançamentos auto-contidos (descrição + valor na MESMA
  // mensagem) nunca são fragmentos de uma frase — cada um é uma intenção
  // completa e precisa de turno e resposta próprios. Sem isso, "Transferência
  // 30.00" + "Pagamento seguro da casa 10x 99,38" viravam um turno só e a
  // segunda mensagem sumia (nem resposta, nem lançamento).
  if (inputs.filter((i) => isSelfContainedEntry(i.text)).length >= 2) return true
  return false
}

/** Descrição + valor na mesma mensagem = intenção completa, não fragmento. */
export function isSelfContainedEntry(text: string | undefined): boolean {
  const t = (text || '').trim()
  if (!t) return false
  const hasAmount = /(?:r\$\s*)?\d+(?:[.,]\d+)*/i.test(t)
  const hasWord = /[a-zà-ú]{3,}/i.test(t)
  return hasAmount && hasWord
}


/** Envelope de álbum do WhatsApp: não é mensagem do usuário, só o anúncio das fotos. */
export function isAlbumEnvelope(job: AnyJob): boolean {
  return !!job?.raw_payload?.data?.message?.albumMessage
}

/** Há álbum anunciado com menos mídias pendentes do que o esperado. */
export function albumMissingParts(sorted: AnyJob[]): boolean {
  const envelopes = sorted.filter(isAlbumEnvelope)
  if (envelopes.length === 0) return false
  const expected = envelopes.reduce((acc, j) => {
    const a = j.raw_payload.data.message.albumMessage
    return acc + Number(a?.expectedImageCount ?? 0) + Number(a?.expectedVideoCount ?? 0)
  }, 0)
  const media = sorted.filter((j) => !isAlbumEnvelope(j) && detectKind(j) !== 'text' && detectKind(j) !== 'audio').length
  return expected > 0 && media < expected
}
