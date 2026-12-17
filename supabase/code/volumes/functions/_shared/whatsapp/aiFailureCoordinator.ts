/**
 * Fase 3 — Coordenador de Falhas/Replies
 *
 * Problema observado na auditoria 51997804800:
 *   Quando a IA travava (timeout) o pipeline disparava 2-3 mensagens diferentes
 *   no mesmo turno: deterministic fallback → Zod failure → orphan recovery (cron).
 *   Resultado: usuário recebia 2 cópias do recibo + "Não consegui montar essa
 *   lista direitinho" + "Pode mandar de novo".
 *
 * Solução: lock por telefone por turno (in-memory + DB recency check).
 *   - acquireReplyLock(phone): true = pode enviar / false = já enviou
 *   - hasRecentAssistantReply(supabase, phone, sinceSeconds): camada DB pra
 *     redeliver-whatsapp (cron) e queue-worker (retry).
 *
 * Filosofia:
 *   - Defensivo: se o lock falhar, NÃO bloqueia envio (fail-open). Pior cenário
 *     volta ao comportamento atual.
 *   - Sem migration: usa whatsapp_conversations existente.
 *   - Sem dependência cross-invoke: in-memory cobre o invoke; DB cobre cron.
 */

const TURN_TTL_MS = 60_000 // 60s — janela de "mesmo turno"

// Map phone → timestamp do último envio nesse processo
const replyLocks = new Map<string, number>()

function purge(): void {
  const now = Date.now()
  for (const [phone, ts] of replyLocks.entries()) {
    if (now - ts > TURN_TTL_MS) replyLocks.delete(phone)
  }
}

/**
 * Tenta adquirir o lock pra enviar resposta nesse turno.
 * Retorna `true` se pode enviar; `false` se outro caminho do mesmo invoke já enviou.
 *
 * IMPORTANTE: chame DEPOIS de validar que vai realmente enviar
 * (ex: dentro do try/catch de `deliverReplyWithFallback`).
 */
function lockKey(phone: string, turnKey?: string | null): string {
  return turnKey ? `${phone}:${turnKey}` : phone
}

// I.59 — a trava é do TURNO (telefone + mensagem), nunca do telefone inteiro:
// mensagem nova do mesmo número responde na hora (caso trace e9719dcd).
export function acquireReplyLock(phone: string | null | undefined, turnKey?: string | null): boolean {
  if (!phone) return true // sem phone → não dá pra coordenar; fail-open
  purge()
  const key = lockKey(phone, turnKey)
  const last = replyLocks.get(key)
  if (last && Date.now() - last < TURN_TTL_MS) {
    return false
  }
  replyLocks.set(key, Date.now())
  return true
}

/**
 * Libera o lock manualmente (raro — usado quando o envio falhou e queremos
 * permitir retry imediato no mesmo turno).
 */
export function releaseReplyLock(phone: string | null | undefined, turnKey?: string | null): void {
  if (!phone) return
  replyLocks.delete(lockKey(phone, turnKey))
}

/**
 * Camada DB: já houve resposta assistant pro telefone nos últimos N segundos?
 * Usado pelo redeliver-whatsapp (cron orphan recovery) e queue-worker pra
 * evitar reentrega quando outro caminho já respondeu.
 *
 * Tolerante a falhas: se a query quebrar, devolve `false` (fail-open).
 */
export async function hasRecentAssistantReply(
  supabase: any,
  phone: string,
  sinceSeconds: number,
): Promise<boolean> {
  if (!supabase || !phone) return false
  try {
    const cutoff = new Date(Date.now() - sinceSeconds * 1000).toISOString()
    const { data, error } = await supabase
      .from('whatsapp_conversations')
      .select('id')
      .eq('phone', phone)
      .eq('role', 'assistant')
      .gte('created_at', cutoff)
      .limit(1)
      .maybeSingle()
    if (error) {
      console.warn('[ai_failure_coordinator_db_check_failed]', error.message)
      return false
    }
    return !!data?.id
  } catch (e) {
    console.warn('[ai_failure_coordinator_db_check_threw]', (e as Error).message)
    return false
  }
}

/**
 * Variação usada pelo retry assíncrono de IA.
 *
 * O retry só deve ser suprimido quando já houve uma resposta REAL ao usuário.
 * Mensagens técnicas de espera/instabilidade (`v3_ai_queued_for_retry`,
 * `ai_queued=true`) são justamente a promessa de que o retry vai acontecer;
 * contar essas mensagens como "recent reply" transforma a promessa em mentira.
 */
export async function hasRecentFinalAssistantReply(
  supabase: any,
  phone: string,
  sinceSeconds: number,
): Promise<boolean> {
  if (!supabase || !phone) return false
  try {
    const cutoff = new Date(Date.now() - sinceSeconds * 1000).toISOString()
    const { data, error } = await supabase
      .from('whatsapp_conversations')
      .select('id, metadata, content')
      .eq('phone', phone)
      .eq('role', 'assistant')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(10)

    if (error) {
      console.warn('[ai_failure_coordinator_final_db_check_failed]', error.message)
      return false
    }

    for (const row of data ?? []) {
      const meta = (row as any)?.metadata || {}
      const stage = String(meta.stage ?? meta.short_circuit_stage ?? '')
      const action = String(meta.action ?? '')
      const content = String((row as any)?.content ?? '').toLowerCase()
      const isQueuedStatus =
        meta.ai_queued === true ||
        meta.v3_ai_queued === true ||
        stage === 'v3_ai_queued_for_retry' ||
        action === 'v3_ai_queued_for_retry' ||
        /instabilidade\s+pra\s+entender|não precisa reenviar|nao precisa reenviar/.test(content)

      if (isQueuedStatus) continue
      return true
    }

    return false
  } catch (e) {
    console.warn('[ai_failure_coordinator_final_db_check_threw]', (e as Error).message)
    return false
  }
}

/**
 * Reset (apenas pra testes).
 */
export function _resetReplyLocksForTests(): void {
  replyLocks.clear()
}
