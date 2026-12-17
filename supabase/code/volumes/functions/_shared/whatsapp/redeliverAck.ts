// deno-lint-ignore-file no-explicit-any
import { closeInstantAck, isInstantAckEnabled, type ReactionTarget } from './sendReaction.ts'

export function collectInboundReactionIds(metadata: Record<string, unknown> | null | undefined): string[] {
  if (!metadata || typeof metadata !== 'object') return []
  const out: string[] = []
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) out.push(v.trim())
  }
  push(metadata.inbound_message_id)
  if (Array.isArray(metadata.merged_message_ids)) {
    for (const id of metadata.merged_message_ids) push(id)
  }
  return Array.from(new Set(out))
}

export async function ackRedeliveredMessages(args: {
  instance: string | null | undefined
  phone: string
  metadata: Record<string, unknown> | null | undefined
  /** @deprecated ignorado: o fechamento segue a regra do ⏳ (I.55). */
  isReactionsEnabled?: () => Promise<boolean>
  ackFn?: (target: ReactionTarget) => Promise<unknown>
}): Promise<string[]> {
  if (!args.instance || !args.phone) return []
  const ids = collectInboundReactionIds(args.metadata)
  if (ids.length === 0) return []
  if (!args.ackFn && !isInstantAckEnabled()) return []
  const ack = args.ackFn ?? ((t: ReactionTarget) => closeInstantAck(t, 'done'))
  const fromMe = Boolean(args.metadata?.inbound_from_me)
  const remoteJid = typeof args.metadata?.inbound_remote_jid === 'string'
    ? args.metadata.inbound_remote_jid
    : undefined
  for (const messageId of ids) {
    ack({
      instance: args.instance,
      phone: args.phone,
      messageId,
      fromMe,
      ...(remoteJid ? { remoteJid } : {}),
    }).catch(() => {})
  }
  return ids
}