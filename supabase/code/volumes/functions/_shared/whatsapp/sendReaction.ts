// PR-C — Reações de Comando via Evolution API (Layer C do plano)
//
// AXIA sinaliza presença/conclusão sem texto:
//   - 👀 ao começar o turno (≤300ms)
//   - ✅ ao terminar (substitui o 👀)
//
// Custo: 0 tokens + 1 HTTP call.
// Falhas NUNCA travam o turno (fire-and-forget com log).
// Kill switch: AXIA_REACTIONS=1 (default OFF).

import { buildEvolutionEndpoint } from '../evolutionUrl.ts'
import { maskPhone } from '../logMask.ts'

export type ReactionEmoji = '👀' | '✅' | '⏳' | '🧡' | string

export type ReactionTarget = {
  instance: string
  phone: string
  messageId: string
  fromMe?: boolean
  /** PR-5: quando o webhook trouxer o remoteJid original, passa aqui — evita
   *  reconstruir `${phone}@s.whatsapp.net` que às vezes bate 404 no Evolution
   *  (sufixos alternativos tipo @lid, grupos, número portado). */
  remoteJid?: string
}

/**
 * Lê o switch `whatsapp.reactions` da tabela `app_settings`.
 * Default OFF (false) — só liga depois que o wiring no pipeline existir.
 * Env `AXIA_REACTIONS=off` força desligar (botão de pânico).
 */
export async function isReactionsEnabled(): Promise<boolean> {
  const { getBooleanFlag } = await import('../featureFlags.ts')
  return getBooleanFlag('whatsapp.reactions', {
    defaultValue: false,
    envOverride: 'AXIA_REACTIONS',
  })
}

/**
 * Envia uma reação via Evolution API. Fire-and-forget: nunca lança.
 * Retorna {ok, reason} pra telemetria, mas o caller deve ignorar erro.
 */
export async function sendReaction(
  target: ReactionTarget,
  emoji: ReactionEmoji,
): Promise<{ ok: boolean; reason?: string; status?: number }> {
  try {
    if (!(await isReactionsEnabled())) {
      return { ok: false, reason: 'killswitch_off' }
    }
    const baseRaw = Deno.env.get('EVOLUTION_API_URL')
    const apiKey = Deno.env.get('EVOLUTION_API_KEY')
    if (!baseRaw || !apiKey) return { ok: false, reason: 'missing_credentials' }
    if (!target.instance || !target.phone || !target.messageId) {
      return { ok: false, reason: 'missing_target' }
    }

    const url = buildEvolutionEndpoint(baseRaw, 'message/sendReaction', target.instance)
    if (!url) return { ok: false, reason: 'invalid_evolution_url' }

    const body = {
      key: {
        remoteJid: target.remoteJid || `${target.phone.replace(/\D/g, '')}@s.whatsapp.net`,
        fromMe: target.fromMe ?? false,
        id: target.messageId,
      },
      reaction: emoji,
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3_000),
    })

    console.info('[reaction_result]', JSON.stringify({ path: 'legacy', message_id: target.messageId, emoji, status: resp.status, from_me: target.fromMe ?? false, jid_kind: target.remoteJid?.endsWith('@lid') ? 'lid' : target.remoteJid?.endsWith('@g.us') ? 'group' : 'phone' }))
    if (!resp.ok) {
      console.warn('[reaction_failed]', JSON.stringify({
        phone: maskPhone(target.phone),
        emoji,
        status: resp.status,
      }))
      return { ok: false, reason: `http_${resp.status}`, status: resp.status }
    }
    return { ok: true, status: resp.status }
  } catch (err) {
    console.warn('[reaction_exception]', JSON.stringify({
      phone: maskPhone(target.phone),
      emoji,
      error: String((err as Error)?.message || err),
    }))
    return { ok: false, reason: 'exception' }
  }
}

/** Helpers semânticos */
export const ackReceived = (t: ReactionTarget) => sendReaction(t, '👀')
export const ackDone = (t: ReactionTarget) => sendReaction(t, '✅')
export const ackThinking = (t: ReactionTarget) => sendReaction(t, '⏳')

/**
 * Ack INSTANTÂNEO (Fix 62 — 27/06/2026).
 * Diferente de `sendReaction`, NÃO respeita o killswitch `whatsapp.reactions`
 * (que era opt-in pra Layer C). Aqui o objetivo é puramente "vi sua mensagem"
 * em <1s, antes de qualquer processamento — substitui o silêncio dos
 * primeiros 1-3s em turnos rápidos (ex.: "30 gasolina").
 *
 * Killswitch próprio: `AXIA_INSTANT_ACK=0` desliga. Default ON.
 * Fire-and-forget: nunca lança, nunca trava o turno.
 */
/**
 * Regra ÚNICA do ciclo ⏳ → ✅ (Move I.55, 07/12/2026). O ⏳ sai sempre
 * (`sendInstantAck`); quem fecha precisa seguir a MESMA regra, nunca o
 * interruptor antigo `whatsapp.reactions` (desligado em produção: o ✅ nunca
 * saía e o ⏳ ficava preso em todas as mensagens). Botão de pânico único:
 * `AXIA_INSTANT_ACK=0`.
 */
export function isInstantAckEnabled(): boolean {
  return (Deno.env.get('AXIA_INSTANT_ACK') ?? '1').trim() !== '0'
}

/** Fecha o ⏳: ✅ quando respondeu; '' remove a reação quando o turno falhou. */
export async function closeInstantAck(
  target: ReactionTarget,
  outcome: 'done' | 'failed',
): Promise<{ ok: boolean; reason?: string; status?: number }> {
  if (!isInstantAckEnabled()) return { ok: false, reason: 'instant_ack_disabled' }
  return sendInstantAck(target, (outcome === 'done' ? '✅' : '') as ReactionEmoji)
}

export async function sendInstantAck(
  target: ReactionTarget,
  emoji: ReactionEmoji = '⏳',
): Promise<{ ok: boolean; reason?: string; status?: number }> {
  try {
    if (!isInstantAckEnabled()) return { ok: false, reason: 'instant_ack_disabled' }
    const baseRaw = Deno.env.get('EVOLUTION_API_URL')
    const apiKey = Deno.env.get('EVOLUTION_API_KEY')
    if (!baseRaw || !apiKey) return { ok: false, reason: 'missing_credentials' }
    if (!target.instance || !target.phone || !target.messageId) {
      return { ok: false, reason: 'missing_target' }
    }
    const url = buildEvolutionEndpoint(baseRaw, 'message/sendReaction', target.instance)
    if (!url) return { ok: false, reason: 'invalid_evolution_url' }
    const body = {
      key: {
        remoteJid: target.remoteJid || `${target.phone.replace(/\D/g, '')}@s.whatsapp.net`,
        fromMe: target.fromMe ?? false,
        id: target.messageId,
      },
      reaction: emoji,
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2_000),
    })
    console.info('[reaction_result]', JSON.stringify({ path: 'instant', message_id: target.messageId, emoji, status: resp.status, from_me: target.fromMe ?? false, jid_kind: target.remoteJid?.endsWith('@lid') ? 'lid' : target.remoteJid?.endsWith('@g.us') ? 'group' : 'phone' }))
    if (!resp.ok) {
      // PR-5: 404 = messageId/remoteJid não bate no cache do Evolution. Não é bug
      // funcional (é ack de reação, não bloqueia o turno). Baixa severidade pra
      // info e mantém sinal em telemetria.
      const level = resp.status === 404 ? console.info : console.warn
      level('[instant_ack_failed]', JSON.stringify({
        phone: maskPhone(target.phone), emoji, status: resp.status,
        used_remote_jid: !!target.remoteJid,
      }))
      return { ok: false, reason: `http_${resp.status}`, status: resp.status }
    }
    return { ok: true, status: resp.status }
  } catch (err) {
    console.warn('[instant_ack_exception]', JSON.stringify({
      phone: maskPhone(target.phone), emoji, error: String((err as Error)?.message || err),
    }))
    return { ok: false, reason: 'exception' }
  }
}
