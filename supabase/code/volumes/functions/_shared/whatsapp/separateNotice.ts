/**
 * Move I.46 — Aviso de ação em mensagem própria (nunca escondido no "Ler mais").
 *
 * Recibos longos (ex.: 8 gastos de um print) são cortados pelo WhatsApp no
 * "Ler mais". Quando existe um aviso que pede ação da pessoa — diferença no
 * total impresso do print ou leitura incompleta de parte da mensagem — ele sai
 * como segunda mensagem curta logo após o recibo, na ordem garantida.
 *
 * Contrato:
 *   1. No máximo 1 aviso separado por turno (`MAX_SEPARATE_NOTICES = 1`),
 *      limitando o turno a no máximo 2 mensagens.
 *   2. Se o recibo principal não foi entregue, o aviso separado NÃO é enviado.
 *   3. O aviso continua ocupando a vaga única do rodapé (`footer.markBusy()`),
 *      então nenhuma dica educativa entra junto no recibo.
 *   4. Zero decisão semântica aqui: apenas entrega ordenada de fato já apurado.
 */
export const MAX_SEPARATE_NOTICES = 1

export interface SeparateNoticeSlot {
  /** Tenta reservar a vaga única de aviso separado. Retorna true se aceito. */
  add(text: string | null | undefined): boolean
  /** Há pelo menos um aviso separado reservado? */
  hasAny(): boolean
  /** Lista imutável dos avisos (0 ou 1 item). */
  list(): string[]
}

export function createSeparateNoticeSlot(): SeparateNoticeSlot {
  const notices: string[] = []
  return {
    add(text) {
      const clean = (text ?? '').trim()
      if (!clean || notices.length >= MAX_SEPARATE_NOTICES) return false
      notices.push(clean)
      return true
    },
    hasAny() {
      return notices.length > 0
    },
    list() {
      return notices.slice(0, MAX_SEPARATE_NOTICES)
    },
  }
}

export interface DeliveredSeparateNotice {
  text: string
  delivered: boolean
  failureReason?: string
}

/**
 * Envia os avisos separados em ordem estrita, somente depois que o recibo
 * principal foi entregue com sucesso.
 */
export async function deliverSeparateNoticesInOrder(args: {
  primaryDelivered: boolean
  primaryReply: string
  notices?: string[] | null
  send: (text: string) => Promise<{ ok: boolean; reason?: string }>
}): Promise<DeliveredSeparateNotice[]> {
  if (!args.primaryDelivered) return []
  const primaryTrimmed = (args.primaryReply ?? '').trim()
  const queue = (args.notices ?? [])
    .map((n) => (n ?? '').trim())
    .filter((n) => n.length > 0 && n !== primaryTrimmed)
    .slice(0, MAX_SEPARATE_NOTICES)

  const results: DeliveredSeparateNotice[] = []
  for (const text of queue) {
    try {
      const res = await args.send(text)
      results.push({
        text,
        delivered: !!res?.ok,
        ...(res?.ok ? {} : { failureReason: res?.reason ?? 'send_failed' }),
      })
    } catch (error) {
      results.push({
        text,
        delivered: false,
        failureReason: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}