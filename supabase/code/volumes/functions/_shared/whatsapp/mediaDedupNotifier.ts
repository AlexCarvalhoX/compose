/**
 * Media Dedup Notifier — Fix 43.12 Bloco 1
 *
 * Action sheet 1️⃣/2️⃣ enviada quando o sistema detecta reenvio do mesmo
 * conteúdo (mesma `content_hash`) em até 5 minutos. Antes do Fix 43.12, o
 * sistema descartava silenciosamente; agora oferece ao usuário a opção de
 * forçar o registro caso tenha sido proposital ("comprei 2x").
 *
 * Fluxo:
 *   1. `buildMediaDedupMenu(...)` envia o menu e persiste o estado em
 *      `whatsapp_conversation_state.menu_payload` com TTL de 5min.
 *   2. Quando o usuário responde "1" ou "2", `consumeMediaDedupMenu` é
 *      chamado de dentro do `resolveMenuChoice` (pipeline-v2).
 *   3. Resposta "2" → orquestrador reentra no pipeline com `forceDuplicates`
 *      ligado (mesmo flag já consumido pelo `commitReviewBatchDraft` do
 *      Bloco 2 — Fix 43.12).
 *
 * @see docs/whatsapp-system-map.md — Changelog 2026-04-27-v22-dedup-confirm-menu
 * @see mem://features/whatsapp-dedup-unified
 */

import { writeState, readState } from '../whatsappInterceptor.ts'
import { maskPhone } from '../logMask.ts'

const TTL_MS = 5 * 60_000

export type MediaDedupMessageType = 'audio' | 'image' | 'text'

export interface MediaDedupPayload {
  kind: 'media_dedup_force'
  content_hash: string
  original_message_id: string | null
  message_type: MediaDedupMessageType
  created_at: string
}

export interface BuildMediaDedupMenuArgs {
  supabase: any
  phone: string
  organizationId: string | null
  messageType: MediaDedupMessageType
  contentHash: string
  originalMessageId: string | null
}

/**
 * Monta o texto do menu 1️⃣/2️⃣ pra hash-dup de mídia.
 * Variantes pelo tipo de mensagem.
 */
export function buildMediaDedupMenuText(messageType: MediaDedupMessageType): string {
  const baseLabel =
    messageType === 'audio'
      ? 'esse mesmo áudio'
      : messageType === 'image'
        ? 'essa mesma imagem'
        : 'essa mesma mensagem'

  return (
    `👀 *Já anotei ${baseLabel} agorinha.*\n\n` +
    `Quer lançar de novo?\n` +
    `1️⃣ Não, foi sem querer\n` +
    `2️⃣ Sim, registrar de novo`
  )
}

/**
 * Persiste o estado do menu de dedup-confirm na conversation_state.
 * NÃO envia a mensagem — caller envia via sendTextMessage (paridade com
 * outros menus de hash-dup, que precisam de instance/sendTextMessage do
 * `process-whatsapp/index.ts`).
 *
 * Retorna o payload persistido pra logging.
 */
export async function persistMediaDedupMenuState(
  args: BuildMediaDedupMenuArgs,
): Promise<MediaDedupPayload | null> {
  if (!args.organizationId) {
    // Sem org não dá pra persistir — caller cai pro texto antigo.
    return null
  }

  const payload: MediaDedupPayload = {
    kind: 'media_dedup_force',
    content_hash: args.contentHash,
    original_message_id: args.originalMessageId,
    message_type: args.messageType,
    created_at: new Date().toISOString(),
  }

  try {
    const baseState = await readState(args.supabase, args.phone)
    await writeState(args.supabase, args.phone, args.organizationId, {
      last_entry_id: baseState?.last_entry_id ?? null,
      last_entry_table: baseState?.last_entry_table ?? null,
      last_entry_snapshot: baseState?.last_entry_snapshot ?? null,
      menu_state: 'awaiting_media_dedup_choice' as any,
      menu_payload: {
        ...(baseState?.menu_payload && typeof baseState.menu_payload === 'object'
          ? baseState.menu_payload
          : {}),
        media_dedup: payload,
      },
    })
    return payload
  } catch (e) {
    console.warn('[media_dedup_persist_failed]', (e as Error).message)
    return null
  }
}

/**
 * Tenta consumir uma escolha "1" ou "2" pendente em menu_payload.media_dedup.
 * Retorna acted='ignored' (1), 'force' (2) ou null se nada aplicável.
 *
 * Limpa o slot media_dedup do payload em qualquer caso de match (1 ou 2),
 * preservando o resto do menu_payload.
 */
export async function consumeMediaDedupMenu(
  supabase: any,
  phone: string,
  organizationId: string | null,
  choice: 1 | 2,
): Promise<
  | { acted: 'ignored'; payload: MediaDedupPayload }
  | { acted: 'force'; payload: MediaDedupPayload }
  | null
> {
  if (!organizationId) return null
  try {
    const state = await readState(supabase, phone)
    const slot = state?.menu_payload?.media_dedup as MediaDedupPayload | undefined
    if (!slot || slot.kind !== 'media_dedup_force') return null

    const ageMs = Date.now() - new Date(slot.created_at).getTime()
    if (!Number.isFinite(ageMs) || ageMs > TTL_MS) {
      // TTL expirou — não age, mas limpa o slot pra não vazar.
      await clearSlot(supabase, phone, organizationId, state)
      return null
    }

    await clearSlot(supabase, phone, organizationId, state)

    return choice === 2
      ? { acted: 'force', payload: slot }
      : { acted: 'ignored', payload: slot }
  } catch (e) {
    console.warn('[media_dedup_consume_failed]', (e as Error).message)
    return null
  }
}

async function clearSlot(supabase: any, phone: string, organizationId: string, state: any) {
  const nextPayload = { ...(state?.menu_payload && typeof state.menu_payload === 'object' ? state.menu_payload : {}) }
  delete nextPayload.media_dedup
  await writeState(supabase, phone, organizationId, {
    last_entry_id: state?.last_entry_id ?? null,
    last_entry_table: state?.last_entry_table ?? null,
    last_entry_snapshot: state?.last_entry_snapshot ?? null,
    menu_state: state?.menu_state === 'awaiting_media_dedup_choice' ? null : state?.menu_state ?? null,
    menu_payload: nextPayload,
  })
}

/** Rótulo humano do conteúdo repetido, pra usar na resposta. */
export function mediaDedupLabel(messageType: MediaDedupMessageType): string {
  return messageType === 'audio' ? 'o áudio' : messageType === 'image' ? 'a imagem' : 'a mensagem'
}

/**
 * Concede o bypass de dedup e re-enfileira a mensagem original, pra que o
 * usuário não precise reenviar nada. Usado quando a escolha do menu foi
 * "registrar mesmo assim".
 *
 * Retorna `replayed=true` quando o job original foi re-enfileirado.
 */
export async function grantForceBypassAndReplay(
  supabase: any,
  phone: string,
  organizationId: string,
  payload: MediaDedupPayload,
): Promise<{ replayed: boolean }> {
  try {
    const stateNow = await readState(supabase, phone)
    const basePayload = stateNow?.menu_payload && typeof stateNow.menu_payload === 'object'
      ? stateNow.menu_payload
      : {}
    await writeState(supabase, phone, organizationId, {
      last_entry_id: stateNow?.last_entry_id ?? null,
      last_entry_table: stateNow?.last_entry_table ?? null,
      last_entry_snapshot: stateNow?.last_entry_snapshot ?? null,
      menu_state: stateNow?.menu_state ?? null,
      menu_payload: {
        ...basePayload,
        force_dedup_bypass: {
          content_hash: payload.content_hash,
          granted_at: new Date().toISOString(),
          ttl_ms: 10 * 60_000,
        },
      },
    })
  } catch (e) {
    console.warn('[dedup_force_bypass_write_failed]', (e as Error).message)
  }

  const origMsgId = payload.original_message_id
  if (!origMsgId) return { replayed: false }

  try {
    let origJob: any = null
    for (const tbl of ['message_queue', 'message_queue_archive'] as const) {
      const { data } = await supabase
        .from(tbl)
        .select('organization_id, phone, instance_name, message_type, text_content, media_url, sender_name, caption, raw_payload, api_key_id')
        .eq('message_id', origMsgId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (data) { origJob = data; break }
    }
    if (!origJob) {
      console.warn('[dedup_force_replay_orig_not_found]', JSON.stringify({ original_message_id: origMsgId }))
      return { replayed: false }
    }
    const { error: insErr } = await supabase.from('message_queue').insert({
      organization_id: origJob.organization_id,
      phone: origJob.phone,
      instance_name: origJob.instance_name,
      message_id: `replay_${origMsgId}_${Date.now()}`,
      message_type: origJob.message_type,
      text_content: origJob.text_content,
      media_url: origJob.media_url,
      sender_name: origJob.sender_name,
      caption: origJob.caption,
      raw_payload: {
        ...(origJob.raw_payload && typeof origJob.raw_payload === 'object' ? origJob.raw_payload : {}),
        force_dedup_bypass: true,
        replayed_from_message_id: origMsgId,
        replayed_at: new Date().toISOString(),
      },
      api_key_id: origJob.api_key_id,
      status: 'pending',
    })
    if (insErr) {
      console.warn('[dedup_force_replay_insert_failed]', insErr.message)
      return { replayed: false }
    }
    console.info('[dedup_force_replay_enqueued]', JSON.stringify({ phone: maskPhone(phone), original_message_id: origMsgId }))
    // Acorda o worker imediatamente para o replay não esperar o vigia (Move I.70).
    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL')
      const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
      if (supabaseUrl && serviceKey) {
        fetch(`${supabaseUrl}/functions/v1/queue-worker`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${serviceKey}`,
          },
          body: JSON.stringify({ trigger: 'dedup_force_replay' }),
          signal: AbortSignal.timeout(2000),
        }).catch(() => {})
      }
    } catch { /* non-blocking wake */ }
    return { replayed: true }
  } catch (e) {
    console.warn('[dedup_force_replay_error]', (e as Error).message)
    return { replayed: false }
  }
}

