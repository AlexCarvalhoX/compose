/**
 * Middleware Gemini-livre para estados NÃO-ATIVOS do WhatsApp.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Substitui templates frios (getWelcomingMessage / blockedPlanLimit / etc.)
 * por uma resposta gerada pela mesma infra Gemini-livre que atende usuário
 * ativo (freeChatRenderer + persona pack + boundaries + hooks whitelist).
 *
 * Princípio: ADITIVO. Em qualquer falha (timeout, kill-switch, validação,
 * erro de rede, persona bloqueada) cai automaticamente no fallback recebido
 * via parâmetro — que é a mensagem-template que esse usuário receberia hoje,
 * sem mudança nenhuma. Logo, no pior caso, comportamento idêntico ao atual.
 *
 * Kill switch: AXIA_FREE_CHAT=off → renderFreeChatReply já retorna
 * source='fallback_killswitch'. Aqui só observamos e tratamos como falha,
 * deixando o fallback do caller assumir.
 */

import { OFFER } from '../_shared/offerCopy.ts'
import { renderFreeChatReply } from '../_shared/whatsapp/freeChatRenderer.ts'


export type BlockedReason =
  | 'phone_not_found'
  | 'inactive_plan'
  | 'plan_limit'
  | 'usage_warning'

export interface BlockedFreeChatInput {
  user_message: string
  user_first_name?: string | null
  blocked_reason: BlockedReason
  /** Sub-motivo pra inactive_plan: expired_trial / expired_paid / suspended / unknown */
  inactive_sub_reason?: string | null
  /** Plano atual (free / mensal / casal / etc) — quando aplicável */
  plan_label?: string | null
  /** Quantas mensagens esse telefone já mandou (lead capture) */
  message_count?: number
  /** Fallback estático: a string-template que esse usuário receberia hoje. */
  fallback_text: string
  /** Telemetria obrigatória para fechar rastreio de custo em ai_call_log. */
  supabase?: any
  organization_id?: string | null
  phone?: string | null
  trace_id?: string | null
}

export interface BlockedFreeChatResult {
  text: string
  source: 'ai' | 'ai_retry' | 'fallback'
  /** Quando source='fallback', motivo da queda. */
  fallback_reason?: 'killswitch' | 'error' | 'validation' | 'exception'
  latency_ms: number
}

/** Constrói uma pista narrativa curta pro Gemini — sem regex de tema. */
function buildContextHint(input: BlockedFreeChatInput): string {
  const parts: string[] = []
  switch (input.blocked_reason) {
    case 'phone_not_found':
      parts.push('usuário sem cadastro vinculado a esse telefone — pode ser lead novo OU cliente Axia usando outro chip')
      parts.push('IMPORTANTE: NUNCA prometa vincular telefone, alterar conta ou enviar magic-link. A IA não pode mutar dado de identidade. Sempre instrua: se já é cliente, abrir app-axia.com.br/configuracoes (logado) e cadastrar o WhatsApp lá. Se não tem conta, oferecer ' + OFFER.modelOffer + ' em app-axia.com.br/auth?signup=true')
      if ((input.message_count ?? 1) >= 3) parts.push('já mandou algumas mensagens, está retornando')
      // Intenção declarada (04/08/2026): responder a PERGUNTA, não repetir a oferta.
      if (input.inactive_sub_reason === 'how_to_link') {
        parts.push('a pessoa perguntou EXPLICITAMENTE como vincular o WhatsApp à conta. Responda a pergunta em 2 passos curtos (entrar em app-axia.com.br/configuracoes logado → salvar este número no perfil). NÃO abra com oferta de trial.')
      } else if (input.inactive_sub_reason === 'already_registered') {
        parts.push('a pessoa afirma que JÁ tem cadastro. Acredite nela: explique que ESTE número ainda não está no perfil, por isso não é reconhecido. Ofereça dois caminhos: entrar pelo número em app-axia.com.br/auth?login=phone (recebe um código aqui no WhatsApp) ou cadastrar o número em app-axia.com.br/configuracoes. NUNCA repita a oferta de trial nesse caso, e nunca diga que não existe conta.')
      }
      break

    case 'inactive_plan': {
      const sub = input.inactive_sub_reason || 'unknown'
      const map: Record<string, string> = {
        expired_trial: 'já passou pelo trial e não converteu',
        expired_paid: 'plano pago expirou (provável falha de pagamento)',
        suspended: 'plano suspenso por inadimplência',
        unknown: 'plano inativo (motivo não identificado)',
      }
      parts.push(`ex-cliente, ${map[sub] || map.unknown}`)
      if ((input.message_count ?? 1) >= 3) parts.push('continua engajando mesmo bloqueado')
      break
    }
    case 'plan_limit':
      parts.push(
        `usuário ATIVO mas estourou a cota mensal de mensagens do plano${input.plan_label ? ` ${input.plan_label}` : ''}`,
      )
      break
    case 'usage_warning':
      parts.push('usuário ativo perto do limite mensal de mensagens')
      break
  }
  return parts.join('; ')
}

/**
 * Tenta gerar resposta livre via Gemini. Em qualquer falha, retorna o
 * fallback-template sem propagar erro pro caller.
 */
export async function runBlockedFreeChat(
  input: BlockedFreeChatInput,
): Promise<BlockedFreeChatResult> {
  const t0 = Date.now()

  // Mensagem vazia (mídia sem texto) → não vale chamar IA, devolve template.
  const userText = (input.user_message || '').trim()
  if (!userText) {
    return {
      text: input.fallback_text,
      source: 'fallback',
      fallback_reason: 'error',
      latency_ms: Date.now() - t0,
    }
  }

  try {
    const out = await renderFreeChatReply({
      user_message: userText,
      user_first_name: input.user_first_name || undefined,
      context_hint: buildContextHint(input),
      cta_vars: {},
      account_state: 'blocked',
      supabase: input.supabase,
      organization_id: input.organization_id || undefined,
      phone: input.phone || undefined,
      trace_id: input.trace_id || crypto.randomUUID(),
    })

    // O renderFreeChatReply já tem fallback interno por killswitch/validação
    // e devolve source distinto. Tratamos qualquer source que não seja IA pura
    // como sinal de degradação — preferimos o template estático do caller,
    // que é mais consistente com o tom já validado dos blocked-states.
    if (out.source === 'ai' || out.source === 'ai_retry') {
      return {
        text: out.text,
        source: out.source,
        latency_ms: Date.now() - t0,
      }
    }

    // Renderer caiu no próprio fallback → preferimos o template do caller.
    const reason: BlockedFreeChatResult['fallback_reason'] =
      out.source === 'fallback_killswitch'
        ? 'killswitch'
        : out.source === 'fallback_template'
          ? 'validation'
          : 'error'

    console.log('[blocked_free_chat]', JSON.stringify({
      blocked_reason: input.blocked_reason,
      degraded_to_template: true,
      renderer_source: out.source,
    }))

    return {
      text: input.fallback_text,
      source: 'fallback',
      fallback_reason: reason,
      latency_ms: Date.now() - t0,
    }
  } catch (e) {
    console.error('[blocked_free_chat] exception:', e instanceof Error ? e.message : e)
    return {
      text: input.fallback_text,
      source: 'fallback',
      fallback_reason: 'exception',
      latency_ms: Date.now() - t0,
    }
  }
}
