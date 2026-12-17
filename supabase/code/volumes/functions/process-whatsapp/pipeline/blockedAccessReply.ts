/** Acesso é autorização factual; só a decisão canônica interpreta a fala. */
import { resolveTurn } from './turnResolver.ts'
import type { ContextEnvelope } from './contextEnvelope.ts'
import type { AccessGateResult } from '../contracts/types.ts'
import { isAccountExitCapability, type AccountExitCapability } from '../../_shared/whatsapp/turnContract.ts'
import { renderAccountExitReply, URLS } from './render.ts'

export async function resolveBlockedAccessReply(args: {
  supabase: any
  phone: string
  organizationId: string
  rawMessage: string
  userName?: string | null
  gate: AccessGateResult
  traceId?: string | null
  messageType?: 'text' | 'audio' | 'image'
  mediaDataUri?: string | null
  /**
   * Modo Gratuito (Move I.52): só intercepta pedidos de exclusão de conta ou
   * pausa de mensagens. Qualquer outra mensagem devolve `exitRedirect: false`
   * para o chamador seguir com o aviso fixo de plano Gratuito sem gastar IA à toa.
   */
  exitOnly?: boolean
}): Promise<{
  text: string
  source: 'canonical' | 'technical_fallback' | 'not_exit_request'
  exitRedirect?: boolean
  error?: string
}> {
  const reason = args.gate.reason ?? 'inactive_plan'
  const url = reason === 'expired_trial' ? URLS.upgrade : URLS.reactivate
  // Reserva técnica ainda carrega o fato útil: onde o acesso é resolvido.
  const accessLine = reason === 'expired_trial'
    ? `Para escolher um plano, acesse ${url}.`
    : `Para reativar o acesso, acesse ${url}.`
  if (args.messageType && args.messageType !== 'text' && !args.mediaDataUri) {
    if (args.exitOnly) {
      return { text: '', source: 'not_exit_request', exitRedirect: false, error: 'blocked_media_unavailable' }
    }
    return {
      text: `Não consegui ler sua mensagem agora. O acesso a este espaço está indisponível e nenhuma alteração foi feita. ${accessLine}`,
      source: 'technical_fallback', error: 'blocked_media_unavailable',
    }
  }
  // Nenhum catálogo, cartão, lançamento ou menu é oferecido quando a conta não
  // pode operar. O diálogo recente só evita repetir o convite desnecessariamente.
  let recent: any[] = []
  let historyError: unknown = null
  try {
    const history = await args.supabase.from('whatsapp_conversations')
      .select('role, content, created_at')
      .eq('phone', args.phone)
      .eq('organization_id', args.organizationId)
      .order('created_at', { ascending: false })
      .limit(8)
    recent = history.data ?? []
    historyError = history.error
  } catch (error) { historyError = error }
  const recentDialog = historyError ? [] : (recent ?? []).reverse()
    .filter((row: any) => (row.role === 'user' || row.role === 'assistant') && typeof row.content === 'string')
    .map((row: any) => ({ role: row.role as 'user' | 'assistant', content: row.content, created_at: row.created_at }))
  const envelope: ContextEnvelope = {
    organization_id: args.organizationId, phone: args.phone,
    categories: {}, category_types: {}, category_labels: {}, subcategory_labels: {},
    cards: [], recent_entries: [], last_entry: null, status_preference: null,
    recent_bot_lines: [], recent_dialog: recentDialog, learned_rules: [],
    turn_memory: [], pending_menu: null, degraded: false,
  }
  const resolved = await resolveTurn({
    envelope, rawMessage: args.rawMessage,
    messageType: args.messageType ?? 'text', mediaDataUri: args.mediaDataUri ?? null,
    userName: args.userName, supabase: args.supabase, phone: args.phone,
    trace_id: args.traceId,
    blockedAccess: { reason, url },
  })
  const exitCaps: AccountExitCapability[] = (resolved.plan?.app_only_requests ?? [])
    .map((req) => req.capability)
    .filter((cap): cap is AccountExitCapability => isAccountExitCapability(cap))
  if (resolved.ok && exitCaps.length > 0) {
    return {
      text: renderAccountExitReply({ capabilities: exitCaps, aiReply: resolved.plan?.reply }),
      source: 'canonical',
      exitRedirect: true,
    }
  }
  if (args.exitOnly) {
    return {
      text: '',
      source: 'not_exit_request',
      exitRedirect: false,
      error: resolved.ok ? undefined : (resolved.error ?? 'blocked_reply_missing'),
    }
  }
  if (resolved.ok && resolved.plan?.action === 'conversar' && resolved.plan.reply?.trim()) {
    return { text: resolved.plan.reply.trim(), source: 'canonical' }
  }
  // Falha não vira classificação adivinhada: nenhum verbo de registro, oferta
  // comercial ou promessa de operação automática pode nascer do fallback.
  return {
    text: `Não consegui responder sua mensagem agora. O acesso a este espaço está indisponível; nenhuma alteração foi feita. ${accessLine}`,
    source: 'technical_fallback', error: resolved.error ?? 'blocked_reply_missing',
  }
}