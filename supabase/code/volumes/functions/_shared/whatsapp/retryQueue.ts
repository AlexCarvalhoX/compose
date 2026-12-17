/**
 * Fix 46 — NLP-First Resilience: Retry Queue Helpers
 *
 * Classifica falhas da IA, decide se vale esperar, e enfileira pra retry com
 * janela de até 30s. Toda decisão é anotada na tabela whatsapp_pending_retry
 * pra observabilidade.
 *
 * Princípios:
 * - 402 (sem créditos) NÃO entra em retry — fala direto pro user
 * - 429 (rate limit) entra com backoff de 30s, 1 tentativa
 * - timeout/5xx/zod_invalid entram com backoff exponencial 5s/15s, 2 tentativas
 * - Janela hard de 30s (expires_at) — depois cai em modo simplificado
 */

export type ErrorClassification =
  | 'timeout'
  | 'http_5xx'
  | 'rate_limit_429'
  | 'no_credits_402'
  | 'zod_invalid'
  | 'unknown'

export interface RetryDecision {
  /** Se true, vale enfileirar e mandar mensagem de espera. Se false, cair direto pro offline acolhedor. */
  shouldRetry: boolean
  /** Classificação determinística da falha. */
  classification: ErrorClassification
  /** Backoff inicial pra próxima tentativa (ms). */
  initialBackoffMs: number
  /** Janela total até cair em simplified_mode (ms). Default 30000. */
  windowMs: number
  /** Estado de copy a usar pra primeira mensagem. */
  initialCopyState: 'wait_initial' | 'wait_429' | 'credits_exhausted'
}

const HARD_WINDOW_MS = 30_000

/**
 * Classifica uma falha vinda do AI Gateway.
 * Inputs aceitos:
 *   - error string vinda do callAIGateway: "gateway_5xx", "gateway_429",
 *     "gateway_402", "timeout", "zod: ...", "no_tool_call", "invalid_json_args"
 *   - HTTP status (opcional)
 */
export function classifyAiFailure(args: {
  error?: string | null
  httpStatus?: number | null
}): ErrorClassification {
  const err = (args.error || '').toLowerCase()
  const status = args.httpStatus ?? null

  if (status === 402 || err.includes('402')) return 'no_credits_402'
  if (status === 429 || err.includes('429')) return 'rate_limit_429'
  if (err.includes('timeout') || err.includes('aborterror')) return 'timeout'
  if (status && status >= 500) return 'http_5xx'
  if (err.startsWith('gateway_5')) return 'http_5xx'
  if (err.startsWith('zod')) return 'zod_invalid'
  if (err === 'no_tool_call' || err === 'invalid_json_args') return 'zod_invalid'
  return 'unknown'
}

/**
 * Decide se vale segurar a mensagem pra retry, e como.
 */
export function decideRetry(args: {
  error?: string | null
  httpStatus?: number | null
}): RetryDecision {
  const classification = classifyAiFailure(args)

  switch (classification) {
    case 'no_credits_402':
      return {
        shouldRetry: false,
        classification,
        initialBackoffMs: 0,
        windowMs: 0,
        initialCopyState: 'credits_exhausted',
      }
    case 'rate_limit_429':
      return {
        shouldRetry: true,
        classification,
        initialBackoffMs: 30_000,
        windowMs: HARD_WINDOW_MS,
        initialCopyState: 'wait_429',
      }
    case 'timeout':
    case 'http_5xx':
      return {
        shouldRetry: true,
        classification,
        initialBackoffMs: 5_000,
        windowMs: HARD_WINDOW_MS,
        initialCopyState: 'wait_initial',
      }
    case 'zod_invalid':
      // Zod failure é semântico, não infra. Vale UMA retentativa rápida
      // (pode ser flutuação do modelo gerando JSON quebrado), mas backoff
      // mais curto pra não deixar o usuário esperando à toa.
      return {
        shouldRetry: true,
        classification,
        initialBackoffMs: 3_000,
        windowMs: 15_000,
        initialCopyState: 'wait_initial',
      }
    default:
      return {
        shouldRetry: true,
        classification,
        initialBackoffMs: 5_000,
        windowMs: HARD_WINDOW_MS,
        initialCopyState: 'wait_initial',
      }
  }
}

/**
 * Calcula próximo backoff exponencial dado attempts já feitos.
 * 5s → 15s → 30s (cap).
 */
export function nextBackoffMs(attempts: number): number {
  if (attempts <= 0) return 5_000
  if (attempts === 1) return 15_000
  return 30_000
}

export interface EnqueueRetryArgs {
  supabase: any
  phone: string
  organization_id?: string | null
  original_message_id?: string | null
  payload: Record<string, unknown>
  decision: RetryDecision
  lastError?: string | null
}

/**
 * Insere uma linha em whatsapp_pending_retry. Idempotente por (phone, original_message_id, status='pending').
 */
export async function enqueueRetry(args: EnqueueRetryArgs): Promise<{ ok: boolean; id?: string; error?: string }> {
  try {
    if (!args.decision.shouldRetry) return { ok: false, error: 'decision_says_no_retry' }
    const expiresAt = new Date(Date.now() + args.decision.windowMs).toISOString()
    const nextAttemptAt = new Date(Date.now() + args.decision.initialBackoffMs).toISOString()

    // Defesa: se já existe pending pra mesma mensagem, não duplica
    if (args.original_message_id) {
      const { data: existing } = await args.supabase
        .from('whatsapp_pending_retry')
        .select('id')
        .eq('phone', args.phone)
        .eq('original_message_id', args.original_message_id)
        .eq('status', 'pending')
        .maybeSingle()
      if (existing?.id) {
        return { ok: true, id: existing.id }
      }
    }

    const { data, error } = await args.supabase
      .from('whatsapp_pending_retry')
      .insert({
        phone: args.phone,
        organization_id: args.organization_id ?? null,
        original_message_id: args.original_message_id ?? null,
        payload: args.payload,
        attempts: 0,
        next_attempt_at: nextAttemptAt,
        expires_at: expiresAt,
        status: 'pending',
        error_classification: args.decision.classification,
        last_error: args.lastError ?? null,
      })
      .select('id')
      .maybeSingle()
    if (error) {
      console.error('[retryQueue] enqueue insert failed:', error.message)
      return { ok: false, error: error.message }
    }
    return { ok: true, id: data?.id }
  } catch (e) {
    console.error('[retryQueue] enqueue threw:', (e as Error).message)
    return { ok: false, error: (e as Error).message }
  }
}

/**
 * Cancela retries pendentes pra um telefone (chamado quando usuário manda nova mensagem).
 * Evita "bot travado" — o pipeline novo processa naturalmente.
 */
export async function cancelPendingRetries(
  supabase: any,
  phone: string,
  reason = 'new_message_arrived',
): Promise<number> {
  try {
    const { data, error } = await supabase
      .from('whatsapp_pending_retry')
      .update({ status: 'cancelled', last_error: `cancelled: ${reason}` })
      .eq('phone', phone)
      .eq('status', 'pending')
      .select('id')
    if (error) {
      console.warn('[retryQueue] cancel failed:', error.message)
      return 0
    }
    return Array.isArray(data) ? data.length : 0
  } catch (e) {
    console.warn('[retryQueue] cancel threw:', (e as Error).message)
    return 0
  }
}

/**
 * Marca um retry como recovered (IA voltou e produziu resposta válida).
 */
export async function markRecovered(supabase: any, retryId: string): Promise<void> {
  try {
    await supabase
      .from('whatsapp_pending_retry')
      .update({ status: 'recovered', recovered_at: new Date().toISOString() })
      .eq('id', retryId)
  } catch (e) {
    console.warn('[retryQueue] markRecovered failed:', (e as Error).message)
  }
}

/**
 * Marca um retry como expired (janela de 30s acabou sem sucesso).
 */
export async function markExpired(supabase: any, retryId: string, lastError?: string): Promise<void> {
  try {
    await supabase
      .from('whatsapp_pending_retry')
      .update({ status: 'expired', last_error: lastError ?? 'window_expired' })
      .eq('id', retryId)
  } catch (e) {
    console.warn('[retryQueue] markExpired failed:', (e as Error).message)
  }
}
